use super::model::*;
use super::path_safety::{
    ensure_existing_workspace_tree_safe, ensure_parent_directories, reject_link_or_reparse,
    resolve_under, validate_case_insensitive_unique, validate_new_workspace_root,
    validate_portable_relative,
};
use super::{
    assert_sha256, create_layout_directories, read_revision_records, read_workspace_index,
    sha256_bytes, utc_now, validate_workspace_index, verify_workspace, write_json_file,
    WorkspaceError, WorkspaceResult, CACHE_INDEX_PATH, REVISION_REFS_PATH, SOURCE_INVENTORY_PATH,
    SOURCE_ROOT_IDENTITY_PATH, WORKSPACE_INDEX_PATH,
};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

const PORTABLE_MANIFEST_PATH: &str = "portable-workspace-manifest.json";
const MAX_ARCHIVE_ENTRY_BYTES: u64 = 64 * 1024 * 1024;
const MAX_ARCHIVE_TOTAL_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES: usize = 100_000;
static PORTABLE_COUNTER: AtomicU64 = AtomicU64::new(1);

fn is_portable_workspace_file(path: &str) -> bool {
    path.ends_with(".json")
        && (path == WORKSPACE_INDEX_PATH
            || path == REVISION_REFS_PATH
            || path.starts_with("source/")
            || path.starts_with("revisions/records/")
            || path.starts_with("revisions/objects/sha256/")
            || path.starts_with("builds/records/")
            || path.starts_with("builds/publications/"))
}

fn collect_portable_files(root: &Path) -> WorkspaceResult<Vec<String>> {
    let inventory: SourceInventory =
        super::read_json(&resolve_under(root, SOURCE_INVENTORY_PATH)?)?;
    let live_sources: BTreeSet<_> = inventory
        .entries
        .iter()
        .map(|entry| entry.source_path.as_str())
        .chain([SOURCE_INVENTORY_PATH, SOURCE_ROOT_IDENTITY_PATH])
        .collect();
    let mut output = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(directory) = stack.pop() {
        for entry in fs::read_dir(&directory)
            .map_err(|error| WorkspaceError::io("PORTABLE_SCAN_FAILED", &directory, error))?
        {
            let entry = entry
                .map_err(|error| WorkspaceError::io("PORTABLE_ENTRY_FAILED", &directory, error))?;
            let path = entry.path();
            reject_link_or_reparse(&path, true)?;
            let relative = path
                .strip_prefix(root)
                .map_err(|_| {
                    WorkspaceError::path(
                        "PATH_ESCAPE",
                        "Portable source escaped workspace root.",
                        &path.display().to_string(),
                    )
                })?
                .to_string_lossy()
                .replace('\\', "/");
            validate_portable_relative(&relative)?;
            let kind = entry
                .file_type()
                .map_err(|error| WorkspaceError::io("PORTABLE_TYPE_FAILED", &path, error))?;
            if kind.is_dir() {
                if relative == ".assetforge" {
                    continue;
                }
                stack.push(path);
            } else if kind.is_file() && is_portable_workspace_file(&relative) {
                // Removed live sources survive only as immutable revision objects.
                if relative.starts_with("source/") && !live_sources.contains(relative.as_str()) {
                    continue;
                }
                if !relative.ends_with(".json") {
                    return Err(WorkspaceError::path(
                        "PORTABLE_EXECUTABLE_REJECTED",
                        "Portable workspaces contain JSON contracts only.",
                        &relative,
                    ));
                }
                output.push(relative);
            }
        }
    }
    output.sort();
    validate_case_insensitive_unique(output.iter().map(String::as_str))?;
    for required in [
        WORKSPACE_INDEX_PATH,
        SOURCE_INVENTORY_PATH,
        SOURCE_ROOT_IDENTITY_PATH,
        REVISION_REFS_PATH,
    ] {
        if !output.iter().any(|path| path == required) {
            return Err(WorkspaceError::path(
                "PORTABLE_REQUIRED_RECORD_MISSING",
                "Portable workspace is missing a required record.",
                required,
            ));
        }
    }
    if !output
        .iter()
        .any(|path| path.starts_with("revisions/records/"))
    {
        return Err(WorkspaceError::new(
            "PORTABLE_REVISION_MISSING",
            "Portable workspace requires at least one immutable revision.",
            false,
            None,
        ));
    }
    Ok(output)
}

fn validate_archive_target(path: &Path, workspace_root: &Path) -> WorkspaceResult<()> {
    if !path.is_absolute()
        || !path
            .to_string_lossy()
            .to_ascii_lowercase()
            .ends_with(".forgeworkspace.zip")
    {
        return Err(WorkspaceError::path(
            "PORTABLE_ARCHIVE_SUFFIX_REQUIRED",
            "Portable archive path must be absolute and end with .forgeworkspace.zip.",
            &path.display().to_string(),
        ));
    }
    if path.exists() {
        return Err(WorkspaceError::path(
            "PORTABLE_ARCHIVE_EXISTS",
            "Portable export never overwrites an existing archive.",
            &path.display().to_string(),
        ));
    }
    let parent = path.parent().ok_or_else(|| {
        WorkspaceError::path(
            "PORTABLE_ARCHIVE_PARENT_MISSING",
            "Portable archive has no parent.",
            &path.display().to_string(),
        )
    })?;
    let parent = fs::canonicalize(parent)
        .map_err(|error| WorkspaceError::io("PORTABLE_ARCHIVE_PARENT_INVALID", parent, error))?;
    reject_link_or_reparse(&parent, true)?;
    if parent.starts_with(workspace_root) {
        return Err(WorkspaceError::path(
            "PORTABLE_ARCHIVE_INSIDE_WORKSPACE",
            "Portable exports must be written outside the workspace.",
            &path.display().to_string(),
        ));
    }
    Ok(())
}

pub fn export_workspace(
    root: &Path,
    request: &PortableExportRequest,
) -> WorkspaceResult<PortableExportResult> {
    let verification = verify_workspace(root)?;
    if verification.status != "verified" || !verification.errors.is_empty() {
        return Err(WorkspaceError::new(
            "PORTABLE_SOURCE_NOT_VERIFIED",
            "Workspace must verify before portable export.",
            true,
            None,
        ));
    }
    let archive_path = PathBuf::from(&request.archive_path);
    validate_archive_target(&archive_path, root)?;
    let index = read_workspace_index(root)?;
    let files = collect_portable_files(root)?;
    let mut entries = Vec::with_capacity(files.len());
    for portable in &files {
        let path = resolve_under(root, portable)?;
        let bytes = fs::read(&path)
            .map_err(|error| WorkspaceError::io("PORTABLE_SOURCE_READ_FAILED", &path, error))?;
        entries.push(PortableManifestEntry {
            path: portable.clone(),
            sha256: sha256_bytes(&bytes),
            byte_length: bytes.len() as u64,
        });
    }
    let manifest = PortableManifest {
        schema_version: index.schema_version.clone(),
        format: "asset-forge-portable-workspace".into(),
        workspace_id: index.workspace_id,
        source_root_hash: index.source_root_hash,
        head_revision_id: index.head_revision_id.ok_or_else(|| {
            WorkspaceError::new(
                "PORTABLE_HEAD_MISSING",
                "Portable workspace requires a head revision.",
                false,
                None,
            )
        })?,
        created_at: utc_now(),
        entries,
        excluded_classes: vec![
            "cache".into(),
            "journal".into(),
            "lock".into(),
            "session".into(),
            "recent-paths".into(),
            "credentials".into(),
            "engine-projects".into(),
            "logs".into(),
            "installers".into(),
            "temporary-output".into(),
        ],
    };
    let manifest_bytes = serde_json::to_vec_pretty(&manifest).map_err(|error| {
        WorkspaceError::serialization("PORTABLE_MANIFEST_SERIALIZE_FAILED", error)
    })?;
    let file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&archive_path)
        .map_err(|error| {
            WorkspaceError::io("PORTABLE_ARCHIVE_CREATE_FAILED", &archive_path, error)
        })?;
    let mut writer = ZipWriter::new(file);
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Stored)
        .unix_permissions(0o644);
    for portable in &files {
        writer
            .start_file(portable, options)
            .map_err(|error| WorkspaceError::serialization("PORTABLE_ZIP_ENTRY_FAILED", error))?;
        let bytes = fs::read(resolve_under(root, portable)?)
            .map_err(|error| WorkspaceError::io("PORTABLE_SOURCE_READ_FAILED", root, error))?;
        writer.write_all(&bytes).map_err(|error| {
            WorkspaceError::io("PORTABLE_ZIP_WRITE_FAILED", &archive_path, error)
        })?;
    }
    writer
        .start_file(PORTABLE_MANIFEST_PATH, options)
        .map_err(|error| WorkspaceError::serialization("PORTABLE_ZIP_MANIFEST_FAILED", error))?;
    writer
        .write_all(&manifest_bytes)
        .map_err(|error| WorkspaceError::io("PORTABLE_ZIP_WRITE_FAILED", &archive_path, error))?;
    let file = writer
        .finish()
        .map_err(|error| WorkspaceError::serialization("PORTABLE_ZIP_FINISH_FAILED", error))?;
    file.sync_all()
        .map_err(|error| WorkspaceError::io("PORTABLE_ZIP_SYNC_FAILED", &archive_path, error))?;
    let bytes = fs::read(&archive_path).map_err(|error| {
        WorkspaceError::io("PORTABLE_ZIP_VERIFY_READ_FAILED", &archive_path, error)
    })?;
    Ok(PortableExportResult {
        schema_version: "1.0".into(),
        archive_path_display: archive_path.display().to_string(),
        archive_sha256: sha256_bytes(&bytes),
        byte_length: bytes.len() as u64,
        entry_count: (files.len() + 1) as u64,
    })
}

fn inspect_archive(
    archive_path: &Path,
) -> WorkspaceResult<(PortableManifest, BTreeMap<String, Vec<u8>>)> {
    if !archive_path.is_absolute() || !archive_path.exists() {
        return Err(WorkspaceError::path(
            "PORTABLE_ARCHIVE_NOT_FOUND",
            "Portable import path must be an existing absolute path.",
            &archive_path.display().to_string(),
        ));
    }
    let file = File::open(archive_path)
        .map_err(|error| WorkspaceError::io("PORTABLE_ARCHIVE_OPEN_FAILED", archive_path, error))?;
    let mut archive = ZipArchive::new(file)
        .map_err(|error| WorkspaceError::serialization("PORTABLE_ARCHIVE_INVALID", error))?;
    if archive.len() == 0 || archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err(WorkspaceError::new(
            "PORTABLE_ENTRY_COUNT_INVALID",
            "Portable archive entry count is outside the accepted limit.",
            false,
            None,
        ));
    }
    let mut contents = BTreeMap::new();
    let mut names = Vec::with_capacity(archive.len());
    let mut casefolded_names = BTreeMap::<String, String>::new();
    let mut total = 0_u64;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| WorkspaceError::serialization("PORTABLE_ENTRY_OPEN_FAILED", error))?;
        let name = entry.name().to_owned();
        validate_portable_relative(&name)?;
        let casefolded = name.to_ascii_lowercase();
        if let Some(existing) = casefolded_names.insert(casefolded, name.clone()) {
            let code = if existing == name {
                "PORTABLE_DUPLICATE_ENTRY"
            } else {
                "CASE_COLLISION"
            };
            return Err(WorkspaceError::path(
                code,
                "Portable archive entry names must be unique without case aliases.",
                &name,
            ));
        }
        if entry.is_dir() {
            return Err(WorkspaceError::path(
                "PORTABLE_DIRECTORY_ENTRY_REJECTED",
                "Portable archives use file entries only.",
                &name,
            ));
        }
        if entry.encrypted() {
            return Err(WorkspaceError::path(
                "PORTABLE_ENCRYPTED_ENTRY_REJECTED",
                "Encrypted ZIP entries are not accepted.",
                &name,
            ));
        }
        if entry.compression() != CompressionMethod::Stored {
            return Err(WorkspaceError::path(
                "PORTABLE_COMPRESSION_REJECTED",
                "Portable workspaces use Stored ZIP entries only.",
                &name,
            ));
        }
        if entry
            .unix_mode()
            .is_some_and(|mode| mode & 0o170000 == 0o120000)
        {
            return Err(WorkspaceError::path(
                "PORTABLE_LINK_ENTRY_REJECTED",
                "ZIP symlink entries are not accepted.",
                &name,
            ));
        }
        if name != PORTABLE_MANIFEST_PATH
            && (!is_portable_workspace_file(&name) || !name.ends_with(".json"))
        {
            return Err(WorkspaceError::path(
                "PORTABLE_UNDECLARED_ENTRY_REJECTED",
                "Archive contains an undeclared or executable-capable path.",
                &name,
            ));
        }
        if entry.size() > MAX_ARCHIVE_ENTRY_BYTES {
            return Err(WorkspaceError::path(
                "PORTABLE_ENTRY_TOO_LARGE",
                "Portable entry exceeds the per-entry limit.",
                &name,
            ));
        }
        total = total.checked_add(entry.size()).ok_or_else(|| {
            WorkspaceError::new(
                "PORTABLE_SIZE_OVERFLOW",
                "Portable archive size overflowed u64.",
                false,
                None,
            )
        })?;
        if total > MAX_ARCHIVE_TOTAL_BYTES {
            return Err(WorkspaceError::new(
                "PORTABLE_ARCHIVE_TOO_LARGE",
                "Portable archive exceeds the total uncompressed limit.",
                false,
                None,
            ));
        }
        let mut bytes = Vec::with_capacity(entry.size() as usize);
        entry.read_to_end(&mut bytes).map_err(|error| {
            WorkspaceError::io("PORTABLE_ENTRY_READ_FAILED", archive_path, error)
        })?;
        if bytes.len() as u64 != entry.size() {
            return Err(WorkspaceError::path(
                "PORTABLE_ENTRY_LENGTH_MISMATCH",
                "ZIP entry length changed while reading.",
                &name,
            ));
        }
        names.push(name.clone());
        if contents.insert(name.clone(), bytes).is_some() {
            return Err(WorkspaceError::path(
                "PORTABLE_DUPLICATE_ENTRY",
                "Portable archive contains a duplicate entry.",
                &name,
            ));
        }
    }
    validate_case_insensitive_unique(names.iter().map(String::as_str))?;
    let manifest_bytes = contents.remove(PORTABLE_MANIFEST_PATH).ok_or_else(|| {
        WorkspaceError::path(
            "PORTABLE_MANIFEST_MISSING",
            "Portable archive lacks its required manifest.",
            PORTABLE_MANIFEST_PATH,
        )
    })?;
    let manifest: PortableManifest = serde_json::from_slice(&manifest_bytes).map_err(|error| {
        WorkspaceError::serialization("PORTABLE_MANIFEST_SCHEMA_REJECTED", error)
    })?;
    if !matches!(manifest.schema_version.as_str(), "1.0" | "2.0")
        || manifest.format != "asset-forge-portable-workspace"
    {
        return Err(WorkspaceError::new(
            "PORTABLE_VERSION_UNSUPPORTED",
            "Portable workspace schema or format is unsupported.",
            false,
            None,
        ));
    }
    for value in [
        &manifest.workspace_id,
        &manifest.source_root_hash,
        &manifest.head_revision_id,
    ] {
        assert_sha256(value, "Portable identity")?;
    }
    let expected_exclusions = [
        "cache",
        "journal",
        "lock",
        "session",
        "recent-paths",
        "credentials",
        "engine-projects",
        "logs",
        "installers",
        "temporary-output",
    ];
    if manifest
        .excluded_classes
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        != expected_exclusions
    {
        return Err(WorkspaceError::new(
            "PORTABLE_EXCLUSION_CONTRACT_MISMATCH",
            "Portable manifest exclusion classes are incomplete or reordered.",
            false,
            None,
        ));
    }
    validate_case_insensitive_unique(manifest.entries.iter().map(|entry| entry.path.as_str()))?;
    if manifest
        .entries
        .windows(2)
        .any(|pair| pair[0].path >= pair[1].path)
    {
        return Err(WorkspaceError::new(
            "PORTABLE_MANIFEST_ORDER_INVALID",
            "Portable manifest entries must be strictly path-sorted.",
            false,
            None,
        ));
    }
    let manifest_paths = manifest
        .entries
        .iter()
        .map(|entry| entry.path.as_str())
        .collect::<BTreeSet<_>>();
    let content_paths = contents.keys().map(String::as_str).collect::<BTreeSet<_>>();
    if manifest_paths != content_paths {
        return Err(WorkspaceError::new(
            "PORTABLE_MANIFEST_INVENTORY_MISMATCH",
            "Portable manifest and ZIP entry inventory differ.",
            false,
            None,
        ));
    }
    for declared in &manifest.entries {
        let bytes = &contents[&declared.path];
        if bytes.len() as u64 != declared.byte_length || sha256_bytes(bytes) != declared.sha256 {
            return Err(WorkspaceError::path(
                "PORTABLE_ENTRY_HASH_MISMATCH",
                "Portable entry bytes differ from the manifest.",
                &declared.path,
            ));
        }
    }
    for required in [
        WORKSPACE_INDEX_PATH,
        SOURCE_INVENTORY_PATH,
        SOURCE_ROOT_IDENTITY_PATH,
        REVISION_REFS_PATH,
    ] {
        if !contents.contains_key(required) {
            return Err(WorkspaceError::path(
                "PORTABLE_REQUIRED_RECORD_MISSING",
                "Portable workspace is missing a required record.",
                required,
            ));
        }
    }
    if !contents
        .keys()
        .any(|path| path.starts_with("revisions/records/"))
    {
        return Err(WorkspaceError::new(
            "PORTABLE_REVISION_MISSING",
            "Portable workspace requires at least one immutable revision.",
            false,
            None,
        ));
    }
    let index: WorkspaceIndex = serde_json::from_slice(&contents[WORKSPACE_INDEX_PATH])
        .map_err(|error| WorkspaceError::serialization("PORTABLE_INDEX_SCHEMA_REJECTED", error))?;
    validate_workspace_index(&index)?;
    if index.schema_version != manifest.schema_version
        || index.workspace_id != manifest.workspace_id
        || index.source_root_hash != manifest.source_root_hash
        || index.head_revision_id.as_deref() != Some(manifest.head_revision_id.as_str())
    {
        return Err(WorkspaceError::new(
            "PORTABLE_IDENTITY_MISMATCH",
            "Portable manifest and workspace index identities differ.",
            false,
            None,
        ));
    }
    Ok((manifest, contents))
}

fn import_stage_path(target: &Path) -> WorkspaceResult<PathBuf> {
    let parent = target.parent().ok_or_else(|| {
        WorkspaceError::path(
            "WORKSPACE_PARENT_MISSING",
            "Import target has no parent.",
            &target.display().to_string(),
        )
    })?;
    let name = target
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
            WorkspaceError::path(
                "WORKSPACE_NAME_INVALID",
                "Import target name is not UTF-8.",
                &target.display().to_string(),
            )
        })?;
    Ok(parent.join(format!(
        ".{name}.importing-{}",
        PORTABLE_COUNTER.fetch_add(1, Ordering::Relaxed)
    )))
}

fn initialize_internal_layout(root: &Path) -> WorkspaceResult<()> {
    create_layout_directories(root)?;
    write_json_file(
        &resolve_under(root, CACHE_INDEX_PATH)?,
        &CacheIndex {
            schema_version: "1.0".into(),
            configured_limit_bytes: super::DEFAULT_CACHE_LIMIT_BYTES,
            entries: Vec::new(),
        },
    )
}

pub fn import_workspace(request: &PortableImportRequest) -> WorkspaceResult<PathBuf> {
    assert_sha256(&request.new_workspace_id, "New workspace ID")?;
    let archive_path = PathBuf::from(&request.archive_path);
    let (_manifest, mut contents) = inspect_archive(&archive_path)?;
    let target = PathBuf::from(&request.target_root_path);
    validate_new_workspace_root(&target)?;
    let stage = import_stage_path(&target)?;
    if stage.exists() {
        return Err(WorkspaceError::path(
            "PORTABLE_IMPORT_STAGE_EXISTS",
            "Portable import staging path already exists.",
            &stage.display().to_string(),
        ));
    }
    fs::create_dir(&stage).map_err(|error| {
        WorkspaceError::io("PORTABLE_IMPORT_STAGE_CREATE_FAILED", &stage, error)
    })?;
    let result = (|| {
        let mut index: WorkspaceIndex = serde_json::from_slice(&contents[WORKSPACE_INDEX_PATH])
            .map_err(|error| {
                WorkspaceError::serialization("PORTABLE_INDEX_SCHEMA_REJECTED", error)
            })?;
        index.workspace_id = request.new_workspace_id.clone();
        index.updated_at = utc_now();
        contents.insert(
            WORKSPACE_INDEX_PATH.into(),
            serde_json::to_vec_pretty(&index).map_err(|error| {
                WorkspaceError::serialization("PORTABLE_INDEX_SERIALIZE_FAILED", error)
            })?,
        );
        for (portable, bytes) in &contents {
            let path = ensure_parent_directories(&stage, portable)?;
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&path)
                .map_err(|error| {
                    WorkspaceError::io("PORTABLE_IMPORT_FILE_CREATE_FAILED", &path, error)
                })?;
            file.write_all(bytes).map_err(|error| {
                WorkspaceError::io("PORTABLE_IMPORT_FILE_WRITE_FAILED", &path, error)
            })?;
            file.sync_all().map_err(|error| {
                WorkspaceError::io("PORTABLE_IMPORT_FILE_SYNC_FAILED", &path, error)
            })?;
        }
        initialize_internal_layout(&stage)?;
        ensure_existing_workspace_tree_safe_untyped(&stage)?;
        fs::rename(&stage, &target).map_err(|error| {
            WorkspaceError::io("PORTABLE_IMPORT_PROMOTE_FAILED", &target, error)
        })?;
        let verification = verify_workspace(&target)?;
        if verification.status != "verified" || !verification.errors.is_empty() {
            return Err(WorkspaceError::new(
                "PORTABLE_IMPORT_VERIFY_FAILED",
                "Imported workspace failed verification.",
                false,
                Some(target.display().to_string()),
            ));
        }
        Ok(())
    })();
    if let Err(error) = result {
        for owned in [&stage, &target] {
            if owned.exists() && owned.parent() == target.parent() {
                let _ = fs::remove_dir_all(owned);
            }
        }
        return Err(error);
    }
    Ok(target)
}

fn ensure_existing_workspace_tree_safe_untyped(root: &Path) -> WorkspaceResult<()> {
    let mut stack = vec![root.to_path_buf()];
    while let Some(directory) = stack.pop() {
        reject_link_or_reparse(&directory, true)?;
        for entry in fs::read_dir(&directory)
            .map_err(|error| WorkspaceError::io("WORKSPACE_READ_DIR_FAILED", &directory, error))?
        {
            let entry = entry
                .map_err(|error| WorkspaceError::io("WORKSPACE_ENTRY_FAILED", &directory, error))?;
            reject_link_or_reparse(&entry.path(), true)?;
            if entry.path().is_dir() {
                stack.push(entry.path());
            }
        }
    }
    Ok(())
}

pub fn fork_workspace(source_root: &Path, request: &ForkRequest) -> WorkspaceResult<PathBuf> {
    assert_sha256(&request.revision_id, "Fork revision ID")?;
    assert_sha256(&request.new_workspace_id, "Fork workspace ID")?;
    ensure_existing_workspace_tree_safe(source_root)?;
    let revisions = read_revision_records(source_root)?;
    let revision = revisions
        .iter()
        .find(|revision| revision.revision_id == request.revision_id)
        .ok_or_else(|| {
            WorkspaceError::new(
                "FORK_REVISION_NOT_FOUND",
                "Fork source revision does not exist.",
                true,
                None,
            )
        })?;
    let target = PathBuf::from(&request.target_root_path);
    validate_new_workspace_root(&target)?;
    let stage = import_stage_path(&target)?;
    if stage.exists() {
        return Err(WorkspaceError::path(
            "FORK_STAGE_EXISTS",
            "Fork staging path already exists.",
            &stage.display().to_string(),
        ));
    }
    let result = (|| {
        fs::create_dir(&stage)
            .map_err(|error| WorkspaceError::io("FORK_STAGE_CREATE_FAILED", &stage, error))?;
        let mut contents = BTreeMap::new();
        for portable in collect_portable_files(source_root)? {
            contents.insert(
                portable.clone(),
                fs::read(resolve_under(source_root, &portable)?).map_err(|error| {
                    WorkspaceError::io("FORK_SOURCE_READ_FAILED", source_root, error)
                })?,
            );
        }
        contents.retain(|path, _| !path.starts_with("source/"));
        let inventory = SourceInventory {
            schema_version: revision.schema_version.clone(),
            canonicalization: "asset-forge-canonical-json-v1".into(),
            source_root_hash: revision.source_root_hash.clone(),
            entries: revision.content_objects.clone(),
        };
        let identity = SourceRootIdentity {
            schema_version: revision.schema_version.clone(),
            canonicalization: "asset-forge-canonical-json-v1".into(),
            entries: revision.content_objects.clone(),
        };
        let identity_value = serde_json::to_value(&identity).map_err(|error| {
            WorkspaceError::serialization("FORK_IDENTITY_SERIALIZE_FAILED", error)
        })?;
        let mut identity_json = String::new();
        super::cache::canonical_json(&identity_value, &mut identity_json)?;
        if sha256_bytes(identity_json.as_bytes()) != revision.source_root_hash {
            return Err(WorkspaceError::new(
                "FORK_SOURCE_ROOT_MISMATCH",
                "Fork revision content inventory does not reproduce its source-root identity.",
                false,
                None,
            ));
        }
        contents.insert(SOURCE_ROOT_IDENTITY_PATH.into(), identity_json.into_bytes());
        contents.insert(
            SOURCE_INVENTORY_PATH.into(),
            serde_json::to_vec_pretty(&inventory).map_err(|error| {
                WorkspaceError::serialization("FORK_INVENTORY_SERIALIZE_FAILED", error)
            })?,
        );
        for object in &revision.content_objects {
            let bytes =
                fs::read(resolve_under(source_root, &object.object_path)?).map_err(|error| {
                    WorkspaceError::io("FORK_OBJECT_READ_FAILED", source_root, error)
                })?;
            if sha256_bytes(&bytes) != object.sha256 {
                return Err(WorkspaceError::path(
                    "FORK_OBJECT_CORRUPT",
                    "Fork source object failed SHA-256 verification.",
                    &object.object_path,
                ));
            }
            contents.insert(object.source_path.clone(), bytes);
        }
        let mut index = read_workspace_index(source_root)?;
        let timestamp = utc_now();
        index.workspace_id = request.new_workspace_id.clone();
        index.workspace_name = format!("{} Fork", index.workspace_name);
        index.created_at = timestamp.clone();
        index.updated_at = timestamp;
        index.active_line = "main".into();
        index.head_revision_id = Some(revision.revision_id.clone());
        index.source_root_hash = revision.source_root_hash.clone();
        contents.insert(
            WORKSPACE_INDEX_PATH.into(),
            serde_json::to_vec_pretty(&index).map_err(|error| {
                WorkspaceError::serialization("FORK_INDEX_SERIALIZE_FAILED", error)
            })?,
        );
        let refs = RevisionRefs {
            schema_version: "1.0".into(),
            active_line: "main".into(),
            lines: vec![RevisionLine {
                name: "main".into(),
                head_revision_id: Some(revision.revision_id.clone()),
            }],
            labels: Vec::new(),
        };
        contents.insert(
            REVISION_REFS_PATH.into(),
            serde_json::to_vec_pretty(&refs).map_err(|error| {
                WorkspaceError::serialization("FORK_REFS_SERIALIZE_FAILED", error)
            })?,
        );
        for (portable, bytes) in &contents {
            let path = ensure_parent_directories(&stage, portable)?;
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&path)
                .map_err(|error| WorkspaceError::io("FORK_FILE_CREATE_FAILED", &path, error))?;
            file.write_all(bytes)
                .map_err(|error| WorkspaceError::io("FORK_FILE_WRITE_FAILED", &path, error))?;
            file.sync_all()
                .map_err(|error| WorkspaceError::io("FORK_FILE_SYNC_FAILED", &path, error))?;
        }
        initialize_internal_layout(&stage)?;
        ensure_existing_workspace_tree_safe_untyped(&stage)?;
        fs::rename(&stage, &target)
            .map_err(|error| WorkspaceError::io("FORK_PROMOTE_FAILED", &target, error))?;
        let verification = verify_workspace(&target)?;
        if verification.status != "verified" || !verification.errors.is_empty() {
            return Err(WorkspaceError::new(
                "FORK_VERIFY_FAILED",
                "Forked workspace failed verification.",
                false,
                Some(target.display().to_string()),
            ));
        }
        Ok(())
    })();
    if let Err(error) = result {
        for owned in [&stage, &target] {
            if owned.exists() && owned.parent() == target.parent() {
                let _ = fs::remove_dir_all(owned);
            }
        }
        return Err(error);
    }
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn archive_path(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "asset-forge-{label}-{}.forgeworkspace.zip",
            PORTABLE_COUNTER.fetch_add(1, Ordering::Relaxed)
        ))
    }

    fn write_archive(path: &Path, entries: &[(&str, &[u8])]) {
        let file = File::create(path).unwrap();
        let mut writer = ZipWriter::new(file);
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Stored)
            .unix_permissions(0o644);
        for (name, bytes) in entries {
            writer.start_file(*name, options).unwrap();
            writer.write_all(bytes).unwrap();
        }
        writer.finish().unwrap();
    }

    #[test]
    fn portable_allowlist_excludes_internal_and_executable_paths() {
        assert!(is_portable_workspace_file(
            "source/families/axe.forgeasset.json"
        ));
        assert!(is_portable_workspace_file("builds/records/build.json"));
        assert!(!is_portable_workspace_file(".assetforge/cache/index.json"));
        assert!(!is_portable_workspace_file("source/run.ps1"));
    }

    #[test]
    fn archive_limits_are_bounded() {
        assert_eq!(MAX_ARCHIVE_ENTRY_BYTES, 67_108_864);
        assert!(MAX_ARCHIVE_TOTAL_BYTES > MAX_ARCHIVE_ENTRY_BYTES);
        assert!(MAX_ARCHIVE_ENTRIES >= 10_000);
    }

    #[test]
    fn archive_inspection_rejects_traversal_backslashes_case_collisions_and_scripts() {
        for (label, entries, expected) in [
            (
                "traversal",
                vec![("../escape.json", b"{}".as_slice())],
                "TRAVERSAL_REJECTED",
            ),
            (
                "backslash",
                vec![("source\\escape.json", b"{}".as_slice())],
                "BACKSLASH_REJECTED",
            ),
            (
                "case",
                vec![
                    ("source/a.json", b"{}".as_slice()),
                    ("SOURCE/A.JSON", b"{}".as_slice()),
                ],
                "CASE_COLLISION",
            ),
            (
                "script",
                vec![("source/run.ps1", b"Write-Host bad".as_slice())],
                "PORTABLE_UNDECLARED_ENTRY_REJECTED",
            ),
        ] {
            let path = archive_path(label);
            write_archive(&path, &entries);
            assert_eq!(
                inspect_archive(&path).unwrap_err().code,
                expected,
                "{label}"
            );
            fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn archive_inspection_rejects_manifest_hash_tampering_before_import() {
        let contents = [
            (WORKSPACE_INDEX_PATH, b"{}".as_slice()),
            (SOURCE_INVENTORY_PATH, b"{}".as_slice()),
            (SOURCE_ROOT_IDENTITY_PATH, b"{}".as_slice()),
            (REVISION_REFS_PATH, b"{}".as_slice()),
            ("revisions/records/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json", b"{}".as_slice()),
        ];
        let mut entries = contents
            .iter()
            .map(|(path, bytes)| PortableManifestEntry {
                path: (*path).into(),
                sha256: if *path == WORKSPACE_INDEX_PATH {
                    "0".repeat(64)
                } else {
                    sha256_bytes(bytes)
                },
                byte_length: bytes.len() as u64,
            })
            .collect::<Vec<_>>();
        entries.sort_by(|left, right| left.path.cmp(&right.path));
        let manifest = PortableManifest {
            schema_version: "1.0".into(),
            format: "asset-forge-portable-workspace".into(),
            workspace_id: "1".repeat(64),
            source_root_hash: "2".repeat(64),
            head_revision_id: "a".repeat(64),
            created_at: "2026-01-01T00:00:00Z".into(),
            entries,
            excluded_classes: vec![
                "cache".into(),
                "journal".into(),
                "lock".into(),
                "session".into(),
                "recent-paths".into(),
                "credentials".into(),
                "engine-projects".into(),
                "logs".into(),
                "installers".into(),
                "temporary-output".into(),
            ],
        };
        let manifest_bytes = serde_json::to_vec_pretty(&manifest).unwrap();
        let path = archive_path("tampered");
        let mut archive_entries = contents.to_vec();
        archive_entries.push((PORTABLE_MANIFEST_PATH, manifest_bytes.as_slice()));
        write_archive(&path, &archive_entries);
        assert_eq!(
            inspect_archive(&path).unwrap_err().code,
            "PORTABLE_ENTRY_HASH_MISMATCH"
        );
        fs::remove_file(path).unwrap();
    }
}
