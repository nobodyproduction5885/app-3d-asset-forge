use super::model::*;
use super::path_safety::{
    cache_root_revalidated, ensure_parent_directories, resolve_under,
    validate_case_insensitive_unique, validate_portable_relative,
};
use super::transaction::{execute_transaction, read_file_hash, FaultPoint, PendingDocument};
use super::{
    assert_sha256, sha256_bytes, utc_now, validate_document, WorkspaceError, WorkspaceResult,
    CACHE_INDEX_PATH,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

const MAX_CHUNK_BYTES: u64 = 512 * 1024;
static CACHE_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug)]
struct CacheTransfer {
    session_id: String,
    root: PathBuf,
    transfer_root: PathBuf,
    entry: CacheEntry,
    received: HashMap<String, u64>,
}

#[derive(Debug)]
struct StoredPreview {
    session_id: String,
    key_hashes: Vec<String>,
    preview: CachePrunePreview,
}

#[derive(Default)]
pub struct CacheRuntime {
    transfers: HashMap<String, CacheTransfer>,
    previews: HashMap<String, StoredPreview>,
}

pub(crate) fn canonical_json(value: &Value, output: &mut String) -> WorkspaceResult<()> {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => output.push_str(
            &serde_json::to_string(value)
                .map_err(|error| WorkspaceError::serialization("CANONICAL_JSON_FAILED", error))?,
        ),
        Value::Array(values) => {
            output.push('[');
            for (index, value) in values.iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                canonical_json(value, output)?;
            }
            output.push(']');
        }
        Value::Object(values) => {
            output.push('{');
            let mut keys = values.keys().collect::<Vec<_>>();
            keys.sort();
            for (index, key) in keys.into_iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                output.push_str(&serde_json::to_string(key).map_err(|error| {
                    WorkspaceError::serialization("CANONICAL_JSON_FAILED", error)
                })?);
                output.push(':');
                canonical_json(&values[key], output)?;
            }
            output.push('}');
        }
    }
    Ok(())
}

fn key_hash(key: &CacheKey) -> WorkspaceResult<String> {
    let value = serde_json::to_value(key)
        .map_err(|error| WorkspaceError::serialization("CACHE_KEY_SERIALIZE_FAILED", error))?;
    let mut canonical = String::new();
    canonical_json(&value, &mut canonical)?;
    Ok(sha256_bytes(canonical.as_bytes()))
}

fn validate_versions(versions: &VersionSet) -> WorkspaceResult<()> {
    if versions.workspace_format != "1.0.0"
        || versions.canonical_json != "asset-forge-canonical-json-v1"
        || versions.cache_key_contract != "1.0.0"
    {
        return Err(WorkspaceError::new("CACHE_VERSION_UNSUPPORTED", "Cache identity uses an unsupported workspace, canonical JSON, or key-contract version.", false, None));
    }
    for value in [
        &versions.compiler,
        &versions.generator,
        &versions.generator_capability,
        &versions.lod_policy,
        &versions.detail_policy,
        &versions.material_recipe,
        &versions.texture_recipe,
        &versions.presentation,
        &versions.render_profile,
        &versions.family_board,
        &versions.evidence_signature,
        &versions.manifest,
        &versions.package,
        &versions.unreal_adapter,
    ] {
        if value.is_empty() {
            return Err(WorkspaceError::new(
                "CACHE_VERSION_MISSING",
                "Every cache-affecting version must be explicit.",
                false,
                None,
            ));
        }
    }
    Ok(())
}

fn validate_key(key: &CacheKey, expected_hash: &str) -> WorkspaceResult<()> {
    assert_sha256(expected_hash, "Cache key hash")?;
    for (label, value) in [
        ("source revision", key.source_revision_id.as_str()),
        ("source root", key.source_root_hash.as_str()),
        (
            "candidate parameters",
            key.candidate_parameters_hash.as_str(),
        ),
        ("selections", key.selections_hash.as_str()),
    ] {
        assert_sha256(value, label)?;
    }
    if key.schema_version != "1.0" || key.contract != "asset-forge-cache-key" {
        return Err(WorkspaceError::new(
            "CACHE_KEY_VERSION_UNSUPPORTED",
            "Cache key schema or contract is unsupported.",
            false,
            None,
        ));
    }
    if !matches!(
        key.scope.as_str(),
        "geometry-material" | "visual-evidence" | "target-adapter" | "package-assembly"
    ) {
        return Err(WorkspaceError::new(
            "CACHE_SCOPE_UNSUPPORTED",
            "Cache key has an unknown artifact scope.",
            false,
            None,
        ));
    }
    if matches!(key.scope.as_str(), "visual-evidence" | "package-assembly") {
        let fingerprint = key
            .render_environment_fingerprint
            .as_deref()
            .ok_or_else(|| {
                WorkspaceError::new(
                    "CACHE_ENVIRONMENT_REQUIRED",
                    "Visual-evidence cache keys require an exact render-environment fingerprint.",
                    false,
                    None,
                )
            })?;
        assert_sha256(fingerprint, "Render-environment fingerprint")?;
    } else if key.render_environment_fingerprint.is_some() {
        return Err(WorkspaceError::new("CACHE_ENVIRONMENT_SCOPE_MISMATCH", "Only visual-evidence and package-assembly cache keys may contain a render-environment fingerprint.", false, None));
    }
    validate_versions(&key.versions)?;
    if key_hash(key)? != expected_hash {
        return Err(WorkspaceError::new(
            "CACHE_KEY_HASH_MISMATCH",
            "Cache key hash differs from the canonical embedded key.",
            false,
            None,
        ));
    }
    Ok(())
}

fn entry_root(key_hash: &str) -> String {
    format!(
        ".assetforge/cache/objects/sha256/{}/{key_hash}",
        &key_hash[..2]
    )
}
fn entry_path(key_hash: &str) -> String {
    format!("{}/entry.json", entry_root(key_hash))
}

fn validate_entry(entry: &CacheEntry) -> WorkspaceResult<()> {
    validate_key(&entry.cache_key, &entry.cache_key_hash)?;
    if entry.schema_version != "1.0"
        || entry.artifact_kind != entry.cache_key.scope
        || entry.source_revision_id != entry.cache_key.source_revision_id
        || entry.source_root_hash != entry.cache_key.source_root_hash
        || entry.versions != entry.cache_key.versions
    {
        return Err(WorkspaceError::new(
            "CACHE_ENTRY_RELATIONSHIP_MISMATCH",
            "Cache entry identity does not agree with its embedded key and version set.",
            false,
            None,
        ));
    }
    if !matches!(
        entry.validation_disposition.as_str(),
        "technically-eligible" | "blocked-diagnostic" | "not-cacheable"
    ) || !matches!(
        entry.status.as_str(),
        "verified" | "stale" | "corrupt" | "orphan"
    ) {
        return Err(WorkspaceError::new(
            "CACHE_ENTRY_DISPOSITION_UNSUPPORTED",
            "Cache entry disposition or status is unsupported.",
            false,
            None,
        ));
    }
    if entry.payloads.is_empty() {
        return Err(WorkspaceError::new(
            "CACHE_PAYLOADS_EMPTY",
            "A cache entry must contain at least one payload.",
            false,
            None,
        ));
    }
    validate_case_insensitive_unique(entry.payloads.iter().map(|payload| payload.path.as_str()))?;
    let mut total = 0_u64;
    for payload in &entry.payloads {
        assert_sha256(&payload.sha256, "Cache payload hash")?;
        total = total.checked_add(payload.byte_length).ok_or_else(|| {
            WorkspaceError::new(
                "CACHE_SIZE_OVERFLOW",
                "Cache payload size overflowed u64.",
                false,
                None,
            )
        })?;
    }
    if total != entry.byte_size {
        return Err(WorkspaceError::new(
            "CACHE_SIZE_MISMATCH",
            "Cache entry byte size differs from its payload inventory.",
            false,
            None,
        ));
    }
    for dependency in &entry.dependency_keys {
        assert_sha256(dependency, "Cache dependency key")?;
    }
    Ok(())
}

fn load_index(root: &Path) -> WorkspaceResult<CacheIndex> {
    let path = resolve_under(root, CACHE_INDEX_PATH)?;
    if !path.exists() {
        return Ok(CacheIndex {
            schema_version: "1.0".into(),
            configured_limit_bytes: super::DEFAULT_CACHE_LIMIT_BYTES,
            entries: Vec::new(),
        });
    }
    let index: CacheIndex = super::read_json(&path)?;
    if index.schema_version != "1.0" {
        return Err(WorkspaceError::new(
            "CACHE_INDEX_VERSION_UNSUPPORTED",
            "Cache index schema version is unsupported.",
            false,
            Some(path.display().to_string()),
        ));
    }
    let mut keys = BTreeSet::new();
    for entry in &index.entries {
        assert_sha256(&entry.key_hash, "Cache index key")?;
        if !keys.insert(entry.key_hash.clone()) {
            return Err(WorkspaceError::new(
                "CACHE_INDEX_DUPLICATE_KEY",
                "Cache index contains a duplicate key.",
                false,
                Some(path.display().to_string()),
            ));
        }
        if entry.entry_path != entry_path(&entry.key_hash) {
            return Err(WorkspaceError::path(
                "CACHE_INDEX_PATH_MISMATCH",
                "Cache index entry path does not match its content-addressed key.",
                &entry.entry_path,
            ));
        }
    }
    Ok(index)
}

fn write_index(
    root: &Path,
    workspace_id: &str,
    index: &CacheIndex,
    operation: &str,
) -> WorkspaceResult<()> {
    let bytes = serde_json::to_vec_pretty(index)
        .map_err(|error| WorkspaceError::serialization("CACHE_INDEX_SERIALIZE_FAILED", error))?;
    execute_transaction(
        root,
        workspace_id,
        operation,
        &utc_now(),
        vec![PendingDocument {
            path: CACHE_INDEX_PATH.into(),
            intended_sha256: sha256_bytes(&bytes),
            bytes,
        }],
        None,
        FaultPoint::None,
    )?;
    Ok(())
}

fn payload_file(root: &Path, key_hash: &str, payload_path: &str) -> WorkspaceResult<PathBuf> {
    validate_portable_relative(payload_path)?;
    resolve_under(
        root,
        &format!("{}/payloads/{payload_path}", entry_root(key_hash)),
    )
}

fn verify_entry(
    root: &Path,
    key_hash: &str,
) -> WorkspaceResult<(CacheEntry, Vec<CachePayloadHandle>)> {
    let path = resolve_under(root, &entry_path(key_hash))?;
    let entry: CacheEntry = super::read_json(&path)?;
    validate_entry(&entry)?;
    if entry.cache_key_hash != key_hash {
        return Err(WorkspaceError::path(
            "CACHE_DIRECTORY_KEY_MISMATCH",
            "Cache directory key does not match the embedded cache entry.",
            &path.display().to_string(),
        ));
    }
    let mut handles = Vec::with_capacity(entry.payloads.len());
    for payload in &entry.payloads {
        let path = payload_file(root, key_hash, &payload.path)?;
        let metadata = fs::metadata(&path)
            .map_err(|error| WorkspaceError::io("CACHE_PAYLOAD_MISSING", &path, error))?;
        if metadata.len() != payload.byte_length || read_file_hash(&path)? != payload.sha256 {
            return Err(WorkspaceError::path(
                "CACHE_PAYLOAD_CORRUPT",
                "Cache payload bytes differ from the entry inventory.",
                &payload.path,
            ));
        }
        handles.push(CachePayloadHandle {
            path: payload.path.clone(),
            byte_length: payload.byte_length,
            sha256: payload.sha256.clone(),
            media_type: payload.media_type.clone(),
        });
    }
    Ok((entry, handles))
}

fn failure(disposition: &str, key_hash: &str, error: WorkspaceError) -> CacheLookupResult {
    CacheLookupResult {
        schema_version: "1.0".into(),
        disposition: disposition.into(),
        key_hash: key_hash.into(),
        entry: None,
        payload_handles: Vec::new(),
        errors: vec![error],
    }
}

fn directory_size(path: &Path) -> WorkspaceResult<u64> {
    if !path.exists() {
        return Ok(0);
    }
    let mut size = 0_u64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(directory) = stack.pop() {
        for entry in fs::read_dir(&directory)
            .map_err(|error| WorkspaceError::io("CACHE_SIZE_SCAN_FAILED", &directory, error))?
        {
            let entry = entry.map_err(|error| {
                WorkspaceError::io("CACHE_SIZE_ENTRY_FAILED", &directory, error)
            })?;
            let kind = entry.file_type().map_err(|error| {
                WorkspaceError::io("CACHE_SIZE_TYPE_FAILED", &entry.path(), error)
            })?;
            if kind.is_symlink() {
                return Err(WorkspaceError::path(
                    "CACHE_LINK_REJECTED",
                    "Cache scan found a link.",
                    &entry.path().display().to_string(),
                ));
            }
            if kind.is_dir() {
                stack.push(entry.path());
            } else if kind.is_file() {
                size = size
                    .checked_add(
                        entry
                            .metadata()
                            .map_err(|error| {
                                WorkspaceError::io(
                                    "CACHE_SIZE_METADATA_FAILED",
                                    &entry.path(),
                                    error,
                                )
                            })?
                            .len(),
                    )
                    .ok_or_else(|| {
                        WorkspaceError::new(
                            "CACHE_SIZE_OVERFLOW",
                            "Cache size overflowed u64.",
                            false,
                            None,
                        )
                    })?;
            }
        }
    }
    Ok(size)
}

fn remove_entry(root: &Path, key_hash: &str) -> WorkspaceResult<u64> {
    assert_sha256(key_hash, "Cache key")?;
    let cache = cache_root_revalidated(root)?;
    let objects = fs::canonicalize(cache.join("objects/sha256"))
        .map_err(|error| WorkspaceError::io("CACHE_OBJECTS_CANONICALIZE_FAILED", &cache, error))?;
    let target = cache
        .join("objects/sha256")
        .join(&key_hash[..2])
        .join(key_hash);
    if !target.exists() {
        return Ok(0);
    }
    let target = fs::canonicalize(&target)
        .map_err(|error| WorkspaceError::io("CACHE_ENTRY_CANONICALIZE_FAILED", &target, error))?;
    if target == objects || !target.starts_with(&objects) {
        return Err(WorkspaceError::path(
            "CACHE_DELETE_ESCAPE",
            "Refusing to remove a cache path outside the exact objects root.",
            &target.display().to_string(),
        ));
    }
    let size = directory_size(&target)?;
    fs::remove_dir_all(&target)
        .map_err(|error| WorkspaceError::io("CACHE_ENTRY_REMOVE_FAILED", &target, error))?;
    Ok(size)
}

fn quarantine(root: &Path, key_hash: &str) -> WorkspaceResult<Option<String>> {
    let source = resolve_under(root, &entry_root(key_hash))?;
    if !source.exists() {
        return Ok(None);
    }
    cache_root_revalidated(root)?;
    let portable = format!(
        ".assetforge/cache/quarantine/{key_hash}-{}",
        CACHE_COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let target = ensure_parent_directories(root, &portable)?;
    fs::rename(&source, &target)
        .map_err(|error| WorkspaceError::io("CACHE_QUARANTINE_FAILED", &source, error))?;
    Ok(Some(portable))
}

fn scan_keys(root: &Path) -> WorkspaceResult<Vec<String>> {
    let base = resolve_under(root, ".assetforge/cache/objects/sha256")?;
    let mut keys = Vec::new();
    if !base.exists() {
        return Ok(keys);
    }
    for prefix in fs::read_dir(&base)
        .map_err(|error| WorkspaceError::io("CACHE_OBJECT_SCAN_FAILED", &base, error))?
    {
        let prefix = prefix
            .map_err(|error| WorkspaceError::io("CACHE_PREFIX_ENTRY_FAILED", &base, error))?;
        if !prefix
            .file_type()
            .map_err(|error| WorkspaceError::io("CACHE_PREFIX_TYPE_FAILED", &prefix.path(), error))?
            .is_dir()
        {
            return Err(WorkspaceError::path(
                "CACHE_LAYOUT_INVALID",
                "Cache SHA-256 prefix entries must be directories.",
                &prefix.path().display().to_string(),
            ));
        }
        let prefix_name = prefix.file_name().to_string_lossy().to_string();
        for entry in fs::read_dir(prefix.path())
            .map_err(|error| WorkspaceError::io("CACHE_KEY_SCAN_FAILED", &prefix.path(), error))?
        {
            let entry = entry.map_err(|error| {
                WorkspaceError::io("CACHE_KEY_ENTRY_FAILED", &prefix.path(), error)
            })?;
            let key = entry.file_name().to_string_lossy().to_string();
            assert_sha256(&key, "Cache entry directory")?;
            if key[..2] != prefix_name {
                return Err(WorkspaceError::path(
                    "CACHE_PREFIX_MISMATCH",
                    "Cache key directory is under the wrong SHA-256 prefix.",
                    &entry.path().display().to_string(),
                ));
            }
            keys.push(key);
        }
    }
    keys.sort();
    let folded = keys
        .iter()
        .map(|key| key.to_ascii_lowercase())
        .collect::<Vec<_>>();
    if folded.iter().collect::<BTreeSet<_>>().len() != folded.len() {
        return Err(WorkspaceError::new(
            "CACHE_CASE_COLLISION",
            "Cache object directories collide case-insensitively.",
            false,
            Some(base.display().to_string()),
        ));
    }
    Ok(keys)
}

impl CacheRuntime {
    pub fn discard_session(&mut self, session_id: &str) -> WorkspaceResult<()> {
        let transfer_ids = self
            .transfers
            .iter()
            .filter_map(|(id, transfer)| (transfer.session_id == session_id).then_some(id.clone()))
            .collect::<Vec<_>>();
        for id in transfer_ids {
            if let Some(transfer) = self.transfers.remove(&id) {
                if transfer.transfer_root.exists() {
                    fs::remove_dir_all(&transfer.transfer_root).map_err(|error| {
                        WorkspaceError::io(
                            "CACHE_TRANSFER_REMOVE_FAILED",
                            &transfer.transfer_root,
                            error,
                        )
                    })?;
                }
            }
        }
        self.previews
            .retain(|_, preview| preview.session_id != session_id);
        Ok(())
    }

    pub fn lookup(
        &mut self,
        root: &Path,
        workspace_id: &str,
        request: &CacheLookupRequest,
    ) -> WorkspaceResult<CacheLookupResult> {
        validate_key(&request.key, &request.key_hash)?;
        let mut index = load_index(root)?;
        let Some(index_entry) = index
            .entries
            .iter()
            .find(|entry| entry.key_hash == request.key_hash)
        else {
            return Ok(CacheLookupResult {
                schema_version: "1.0".into(),
                disposition: "cache-miss".into(),
                key_hash: request.key_hash.clone(),
                entry: None,
                payload_handles: Vec::new(),
                errors: Vec::new(),
            });
        };
        if index_entry.status != "verified" {
            return Ok(failure(
                "stale-cache-entry",
                &request.key_hash,
                WorkspaceError::new(
                    "CACHE_ENTRY_NOT_VERIFIED",
                    format!("Cache index status is {}.", index_entry.status),
                    true,
                    Some(index_entry.entry_path.clone()),
                ),
            ));
        }
        match verify_entry(root, &request.key_hash) {
            Ok((entry, _handles)) if entry.cache_key != request.key => Ok(failure(
                "stale-cache-entry",
                &request.key_hash,
                WorkspaceError::new(
                    "CACHE_KEY_INPUT_MISMATCH",
                    "Stored cache key differs from the recomputed requested key.",
                    true,
                    Some(index_entry.entry_path.clone()),
                ),
            )),
            Ok((entry, _))
                if entry.status != "verified"
                    || entry.validation_disposition != "technically-eligible" =>
            {
                Ok(failure(
                    "stale-cache-entry",
                    &request.key_hash,
                    WorkspaceError::new(
                        "CACHE_RESULT_NOT_REUSABLE",
                        "Only verified, technically eligible cache output may be reused.",
                        true,
                        Some(index_entry.entry_path.clone()),
                    ),
                ))
            }
            Ok((mut entry, handles)) => {
                let accessed_at = utc_now();
                entry.last_verified_at = accessed_at.clone();
                entry.last_accessed_at = accessed_at.clone();
                for indexed in &mut index.entries {
                    if indexed.key_hash == request.key_hash {
                        indexed.status = "verified".into();
                        indexed.last_accessed_at = accessed_at.clone();
                    }
                }
                let entry_bytes = serde_json::to_vec_pretty(&entry).map_err(|error| {
                    WorkspaceError::serialization("CACHE_ENTRY_SERIALIZE_FAILED", error)
                })?;
                let index_bytes = serde_json::to_vec_pretty(&index).map_err(|error| {
                    WorkspaceError::serialization("CACHE_INDEX_SERIALIZE_FAILED", error)
                })?;
                execute_transaction(
                    root,
                    workspace_id,
                    "cache-write",
                    &accessed_at,
                    vec![
                        PendingDocument {
                            path: entry_path(&request.key_hash),
                            intended_sha256: sha256_bytes(&entry_bytes),
                            bytes: entry_bytes,
                        },
                        PendingDocument {
                            path: CACHE_INDEX_PATH.into(),
                            intended_sha256: sha256_bytes(&index_bytes),
                            bytes: index_bytes,
                        },
                    ],
                    None,
                    FaultPoint::None,
                )?;
                Ok(CacheLookupResult {
                    schema_version: "1.0".into(),
                    disposition: "verified-cache-hit".into(),
                    key_hash: request.key_hash.clone(),
                    entry: Some(entry),
                    payload_handles: handles,
                    errors: Vec::new(),
                })
            }
            Err(error) => Ok(failure("corrupt-cache-entry", &request.key_hash, error)),
        }
    }

    pub fn quarantine_entry(
        &mut self,
        root: &Path,
        workspace_id: &str,
        request: &CacheQuarantineRequest,
    ) -> WorkspaceResult<CacheQuarantineResult> {
        assert_sha256(&request.key_hash, "Cache quarantine key")?;
        if request.reason.trim().is_empty() || request.reason.len() > 512 {
            return Err(WorkspaceError::new(
                "CACHE_QUARANTINE_REASON_INVALID",
                "Cache quarantine requires a bounded reason.",
                false,
                None,
            ));
        }
        cache_root_revalidated(root)?;
        let quarantine_path = quarantine(root, &request.key_hash)?;
        let mut index = load_index(root)?;
        let before = index.entries.len();
        index
            .entries
            .retain(|entry| entry.key_hash != request.key_hash);
        let removed_from_index = before != index.entries.len();
        if removed_from_index {
            write_index(root, workspace_id, &index, "cache-repair")?;
        }
        Ok(CacheQuarantineResult {
            schema_version: "1.0".into(),
            key_hash: request.key_hash.clone(),
            quarantine_path,
            removed_from_index,
        })
    }

    pub fn begin(
        &mut self,
        root: &Path,
        request: &CacheWriteBeginRequest,
    ) -> WorkspaceResult<CacheWriteBeginResult> {
        validate_document(&request.entry_document)?;
        let entry: CacheEntry = serde_json::from_str(&request.entry_document.canonical_json)
            .map_err(|error| WorkspaceError::serialization("CACHE_ENTRY_SCHEMA_REJECTED", error))?;
        validate_entry(&entry)?;
        if request.entry_document.path != entry_path(&entry.cache_key_hash)
            || request.entry_document.kind != "cache-entry"
        {
            return Err(WorkspaceError::path(
                "CACHE_ENTRY_DOCUMENT_PATH_MISMATCH",
                "Cache entry document path must match its content-addressed key.",
                &request.entry_document.path,
            ));
        }
        if entry.status != "verified" || entry.validation_disposition != "technically-eligible" {
            return Err(WorkspaceError::new(
                "CACHE_ENTRY_NOT_STORABLE",
                "Only verified, technically eligible results may enter the reusable cache.",
                false,
                None,
            ));
        }
        let transfer_id = sha256_bytes(
            format!(
                "{}\0{}\0{}",
                request.session_id,
                entry.cache_key_hash,
                CACHE_COUNTER.fetch_add(1, Ordering::Relaxed)
            )
            .as_bytes(),
        );
        let transfer_root = resolve_under(root, &format!(".assetforge/transfers/{transfer_id}"))?;
        if transfer_root.exists() {
            return Err(WorkspaceError::path(
                "CACHE_TRANSFER_COLLISION",
                "Cache transfer identity already exists.",
                &transfer_root.display().to_string(),
            ));
        }
        fs::create_dir_all(transfer_root.join("entry/payloads")).map_err(|error| {
            WorkspaceError::io("CACHE_TRANSFER_CREATE_FAILED", &transfer_root, error)
        })?;
        fs::write(
            transfer_root.join("entry/entry.json"),
            request.entry_document.canonical_json.as_bytes(),
        )
        .map_err(|error| WorkspaceError::io("CACHE_ENTRY_STAGE_FAILED", &transfer_root, error))?;
        super::write_json_file(
            &transfer_root.join("transfer.json"),
            &serde_json::json!({"schemaVersion":"1.0","transferId":transfer_id,"sessionId":request.session_id,"keyHash":entry.cache_key_hash,"expectedBytes":entry.byte_size,"state":"receiving"}),
        )?;
        let received = entry
            .payloads
            .iter()
            .map(|payload| (payload.path.clone(), 0_u64))
            .collect();
        self.transfers.insert(
            transfer_id.clone(),
            CacheTransfer {
                session_id: request.session_id.clone(),
                root: root.to_path_buf(),
                transfer_root,
                entry: entry.clone(),
                received,
            },
        );
        Ok(CacheWriteBeginResult {
            transfer_id,
            key_hash: entry.cache_key_hash,
            max_chunk_bytes: MAX_CHUNK_BYTES,
        })
    }

    pub fn write_chunk(&mut self, request: &CacheWriteChunkRequest) -> WorkspaceResult<()> {
        let transfer = self
            .transfers
            .get_mut(&request.transfer_id)
            .ok_or_else(|| {
                WorkspaceError::new(
                    "CACHE_TRANSFER_NOT_FOUND",
                    "Cache transfer is closed, interrupted, or unknown.",
                    true,
                    None,
                )
            })?;
        if transfer.session_id != request.session_id {
            return Err(WorkspaceError::new(
                "CACHE_TRANSFER_SESSION_MISMATCH",
                "Cache transfer belongs to another workspace session.",
                false,
                None,
            ));
        }
        validate_portable_relative(&request.payload_path)?;
        let expected_offset = transfer
            .received
            .get_mut(&request.payload_path)
            .ok_or_else(|| {
                WorkspaceError::path(
                    "CACHE_PAYLOAD_UNDECLARED",
                    "Chunk path is not declared by the cache entry.",
                    &request.payload_path,
                )
            })?;
        if request.offset != *expected_offset {
            return Err(WorkspaceError::path(
                "CACHE_CHUNK_OFFSET_MISMATCH",
                format!(
                    "Expected offset {}, received {}.",
                    *expected_offset, request.offset
                ),
                &request.payload_path,
            ));
        }
        let bytes = BASE64.decode(&request.base64_data).map_err(|error| {
            WorkspaceError::new("CACHE_CHUNK_BASE64_INVALID", error.to_string(), false, None)
        })?;
        if bytes.is_empty() || bytes.len() as u64 > MAX_CHUNK_BYTES {
            return Err(WorkspaceError::new(
                "CACHE_CHUNK_SIZE_INVALID",
                format!("Cache chunks must contain 1-{MAX_CHUNK_BYTES} decoded bytes."),
                false,
                None,
            ));
        }
        let payload = transfer
            .entry
            .payloads
            .iter()
            .find(|payload| payload.path == request.payload_path)
            .expect("declared payload");
        if request.offset + bytes.len() as u64 > payload.byte_length {
            return Err(WorkspaceError::path(
                "CACHE_CHUNK_OVERFLOW",
                "Chunk exceeds the declared payload byte length.",
                &request.payload_path,
            ));
        }
        let path = ensure_parent_directories(
            &transfer.root,
            &format!(
                ".assetforge/transfers/{}/entry/payloads/{}",
                request.transfer_id, request.payload_path
            ),
        )?;
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .map_err(|error| WorkspaceError::io("CACHE_CHUNK_OPEN_FAILED", &path, error))?;
        file.write_all(&bytes)
            .map_err(|error| WorkspaceError::io("CACHE_CHUNK_WRITE_FAILED", &path, error))?;
        file.sync_data()
            .map_err(|error| WorkspaceError::io("CACHE_CHUNK_SYNC_FAILED", &path, error))?;
        *expected_offset += bytes.len() as u64;
        Ok(())
    }

    pub fn commit(
        &mut self,
        root: &Path,
        workspace_id: &str,
        request: &CacheWriteCommitRequest,
    ) -> WorkspaceResult<CacheLookupResult> {
        let transfer = self.transfers.remove(&request.transfer_id).ok_or_else(|| {
            WorkspaceError::new(
                "CACHE_TRANSFER_NOT_FOUND",
                "Cache transfer is unknown.",
                true,
                None,
            )
        })?;
        if transfer.session_id != request.session_id || transfer.root != root {
            return Err(WorkspaceError::new(
                "CACHE_TRANSFER_SESSION_MISMATCH",
                "Cache transfer belongs to another workspace session.",
                false,
                None,
            ));
        }
        for payload in &transfer.entry.payloads {
            let received = transfer.received.get(&payload.path).copied().unwrap_or(0);
            if received != payload.byte_length {
                return Err(WorkspaceError::path(
                    "CACHE_TRANSFER_INCOMPLETE",
                    format!("Received {received} of {} bytes.", payload.byte_length),
                    &payload.path,
                ));
            }
            let path = transfer
                .transfer_root
                .join("entry/payloads")
                .join(payload.path.replace('/', std::path::MAIN_SEPARATOR_STR));
            if read_file_hash(&path)? != payload.sha256 {
                return Err(WorkspaceError::path(
                    "CACHE_TRANSFER_HASH_MISMATCH",
                    "Completed cache payload failed SHA-256 verification.",
                    &payload.path,
                ));
            }
        }
        cache_root_revalidated(root)?;
        let target = ensure_parent_directories(root, &entry_root(&transfer.entry.cache_key_hash))?;
        if target.exists() {
            if let Ok((existing, handles)) = verify_entry(root, &transfer.entry.cache_key_hash) {
                if existing.cache_key == transfer.entry.cache_key {
                    fs::remove_dir_all(&transfer.transfer_root).map_err(|error| {
                        WorkspaceError::io(
                            "CACHE_TRANSFER_REMOVE_FAILED",
                            &transfer.transfer_root,
                            error,
                        )
                    })?;
                    return Ok(CacheLookupResult {
                        schema_version: "1.0".into(),
                        disposition: "verified-cache-hit".into(),
                        key_hash: transfer.entry.cache_key_hash,
                        entry: Some(existing),
                        payload_handles: handles,
                        errors: Vec::new(),
                    });
                }
            }
            quarantine(root, &transfer.entry.cache_key_hash)?;
        }
        fs::rename(transfer.transfer_root.join("entry"), &target)
            .map_err(|error| WorkspaceError::io("CACHE_PROMOTION_FAILED", &target, error))?;
        let mut index = load_index(root)?;
        index
            .entries
            .retain(|entry| entry.key_hash != transfer.entry.cache_key_hash);
        index.entries.push(CacheIndexEntry {
            key_hash: transfer.entry.cache_key_hash.clone(),
            artifact_kind: transfer.entry.artifact_kind.clone(),
            byte_size: transfer.entry.byte_size,
            status: "verified".into(),
            last_accessed_at: transfer.entry.last_accessed_at.clone(),
            entry_path: entry_path(&transfer.entry.cache_key_hash),
        });
        index
            .entries
            .sort_by(|left, right| left.key_hash.cmp(&right.key_hash));
        write_index(root, workspace_id, &index, "cache-write")?;
        if transfer.transfer_root.exists() {
            fs::remove_dir_all(&transfer.transfer_root).map_err(|error| {
                WorkspaceError::io(
                    "CACHE_TRANSFER_REMOVE_FAILED",
                    &transfer.transfer_root,
                    error,
                )
            })?;
        }
        let (entry, handles) = verify_entry(root, &transfer.entry.cache_key_hash)?;
        Ok(CacheLookupResult {
            schema_version: "1.0".into(),
            disposition: "verified-cache-hit".into(),
            key_hash: transfer.entry.cache_key_hash,
            entry: Some(entry),
            payload_handles: handles,
            errors: Vec::new(),
        })
    }

    pub fn read_chunk(
        &self,
        root: &Path,
        request: &CacheReadChunkRequest,
    ) -> WorkspaceResult<CacheReadChunkResult> {
        if request.length == 0 || request.length > MAX_CHUNK_BYTES {
            return Err(WorkspaceError::new(
                "CACHE_READ_LENGTH_INVALID",
                format!("Cache reads must request 1-{MAX_CHUNK_BYTES} bytes."),
                false,
                None,
            ));
        }
        let (entry, _) = verify_entry(root, &request.key_hash)?;
        let payload = entry
            .payloads
            .iter()
            .find(|payload| payload.path == request.payload_path)
            .ok_or_else(|| {
                WorkspaceError::path(
                    "CACHE_PAYLOAD_UNDECLARED",
                    "Payload is not declared by this cache entry.",
                    &request.payload_path,
                )
            })?;
        if request.offset > payload.byte_length {
            return Err(WorkspaceError::path(
                "CACHE_READ_OFFSET_INVALID",
                "Read offset exceeds the payload length.",
                &request.payload_path,
            ));
        }
        let path = payload_file(root, &request.key_hash, &request.payload_path)?;
        let mut file = OpenOptions::new()
            .read(true)
            .open(&path)
            .map_err(|error| WorkspaceError::io("CACHE_PAYLOAD_OPEN_FAILED", &path, error))?;
        file.seek(SeekFrom::Start(request.offset))
            .map_err(|error| WorkspaceError::io("CACHE_PAYLOAD_SEEK_FAILED", &path, error))?;
        let length = request.length.min(payload.byte_length - request.offset) as usize;
        let mut bytes = vec![0_u8; length];
        file.read_exact(&mut bytes)
            .map_err(|error| WorkspaceError::io("CACHE_PAYLOAD_READ_FAILED", &path, error))?;
        Ok(CacheReadChunkResult {
            offset: request.offset,
            byte_length: length as u64,
            total_byte_length: payload.byte_length,
            base64_data: BASE64.encode(bytes),
            eof: request.offset + length as u64 == payload.byte_length,
        })
    }

    pub fn stats(&self, root: &Path) -> WorkspaceResult<CacheStats> {
        let index = load_index(root)?;
        let indexed = index
            .entries
            .iter()
            .map(|entry| entry.key_hash.as_str())
            .collect::<BTreeSet<_>>();
        let actual = scan_keys(root)?;
        let mut bytes_by_kind = BTreeMap::new();
        let mut total_bytes = 0_u64;
        let (mut verified_count, mut stale_count, mut corrupt_count) = (0_u64, 0_u64, 0_u64);
        let (mut oldest, mut newest): (Option<String>, Option<String>) = (None, None);
        for entry in &index.entries {
            total_bytes = total_bytes.saturating_add(entry.byte_size);
            *bytes_by_kind
                .entry(entry.artifact_kind.clone())
                .or_insert(0) += entry.byte_size;
            match entry.status.as_str() {
                "verified" if verify_entry(root, &entry.key_hash).is_ok() => verified_count += 1,
                "verified" | "corrupt" => corrupt_count += 1,
                _ => stale_count += 1,
            }
            if oldest
                .as_ref()
                .is_none_or(|value| &entry.last_accessed_at < value)
            {
                oldest = Some(entry.last_accessed_at.clone());
            }
            if newest
                .as_ref()
                .is_none_or(|value| &entry.last_accessed_at > value)
            {
                newest = Some(entry.last_accessed_at.clone());
            }
        }
        let orphan_count = actual
            .iter()
            .filter(|key| !indexed.contains(key.as_str()))
            .count() as u64;
        Ok(CacheStats {
            schema_version: "1.0".into(),
            entry_count: index.entries.len() as u64,
            total_bytes,
            bytes_by_kind,
            configured_limit_bytes: index.configured_limit_bytes,
            verified_count,
            stale_count,
            corrupt_count,
            orphan_count,
            oldest_accessed_at: oldest,
            newest_accessed_at: newest,
        })
    }

    pub fn prune_preview(
        &mut self,
        root: &Path,
        session_id: &str,
        limit_bytes: u64,
    ) -> WorkspaceResult<CachePrunePreview> {
        let index = load_index(root)?;
        let current_bytes = index
            .entries
            .iter()
            .map(|entry| entry.byte_size)
            .sum::<u64>();
        let mut candidates = index.entries.clone();
        candidates.sort_by(|left, right| {
            left.last_accessed_at
                .cmp(&right.last_accessed_at)
                .then_with(|| left.key_hash.cmp(&right.key_hash))
        });
        let mut remaining = current_bytes;
        let mut entries = Vec::new();
        for entry in candidates {
            if remaining <= limit_bytes {
                break;
            }
            remaining = remaining.saturating_sub(entry.byte_size);
            entries.push(CachePrunePreviewEntry {
                key_hash: entry.key_hash,
                artifact_kind: entry.artifact_kind,
                byte_size: entry.byte_size,
                reason: "deterministic-lru-over-limit".into(),
                last_accessed_at: entry.last_accessed_at,
            });
        }
        let identity = serde_json::json!({"schemaVersion":"1.0","sessionId":session_id,"limitBytes":limit_bytes,"currentBytes":current_bytes,"keys":entries.iter().map(|entry| entry.key_hash.as_str()).collect::<Vec<_>>()});
        let mut canonical = String::new();
        canonical_json(&identity, &mut canonical)?;
        let preview_id = sha256_bytes(canonical.as_bytes());
        let preview = CachePrunePreview {
            schema_version: "1.0".into(),
            preview_id: preview_id.clone(),
            configured_limit_bytes: limit_bytes,
            current_bytes,
            expected_reclaimed_bytes: current_bytes.saturating_sub(remaining),
            entries,
        };
        self.previews.insert(
            preview_id,
            StoredPreview {
                session_id: session_id.into(),
                key_hashes: preview
                    .entries
                    .iter()
                    .map(|entry| entry.key_hash.clone())
                    .collect(),
                preview: preview.clone(),
            },
        );
        Ok(preview)
    }

    pub fn prune_apply(
        &mut self,
        root: &Path,
        workspace_id: &str,
        request: &CachePruneApplyRequest,
    ) -> WorkspaceResult<CachePruneResult> {
        let stored = self.previews.remove(&request.preview_id).ok_or_else(|| {
            WorkspaceError::new(
                "CACHE_PRUNE_PREVIEW_EXPIRED",
                "Prune requires an exact current dry-run preview.",
                true,
                None,
            )
        })?;
        if stored.session_id != request.session_id {
            return Err(WorkspaceError::new(
                "CACHE_PRUNE_SESSION_MISMATCH",
                "Prune preview belongs to another workspace session.",
                false,
                None,
            ));
        }
        cache_root_revalidated(root)?;
        let mut index = load_index(root)?;
        let fresh = self.prune_preview(
            root,
            &request.session_id,
            stored.preview.configured_limit_bytes,
        )?;
        self.previews.remove(&fresh.preview_id);
        let fresh_keys = fresh
            .entries
            .iter()
            .map(|entry| entry.key_hash.as_str())
            .collect::<Vec<_>>();
        let stored_keys = stored
            .key_hashes
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>();
        if fresh_keys != stored_keys {
            return Err(WorkspaceError::new(
                "CACHE_PRUNE_PREVIEW_STALE",
                "Cache changed after dry-run; create a new preview before applying.",
                true,
                None,
            ));
        }
        let cache = cache_root_revalidated(root)?;
        let before = directory_size(&cache.join("objects"))?;
        for key in &stored.key_hashes {
            remove_entry(root, key)?;
        }
        index
            .entries
            .retain(|entry| !stored.key_hashes.contains(&entry.key_hash));
        index.configured_limit_bytes = stored.preview.configured_limit_bytes;
        write_index(root, workspace_id, &index, "cache-repair")?;
        let after = directory_size(&cache_root_revalidated(root)?.join("objects"))?;
        Ok(CachePruneResult {
            schema_version: "1.0".into(),
            preview_id: request.preview_id.clone(),
            removed_keys: stored.key_hashes,
            expected_reclaimed_bytes: stored.preview.expected_reclaimed_bytes,
            actual_reclaimed_bytes: before.saturating_sub(after),
            remaining_bytes: index.entries.iter().map(|entry| entry.byte_size).sum(),
        })
    }

    pub fn repair(
        &mut self,
        root: &Path,
        workspace_id: &str,
    ) -> WorkspaceResult<CacheRepairResult> {
        cache_root_revalidated(root)?;
        let mut index = load_index(root)?;
        let (mut verified, mut quarantined, mut removed_index_entries, mut errors) =
            (Vec::new(), Vec::new(), Vec::new(), Vec::new());
        for key in index
            .entries
            .iter()
            .map(|entry| entry.key_hash.clone())
            .collect::<Vec<_>>()
        {
            match verify_entry(root, &key) {
                Ok(_) => verified.push(key),
                Err(error) => {
                    if let Some(path) = quarantine(root, &key)? {
                        quarantined.push(path);
                    }
                    index.entries.retain(|entry| entry.key_hash != key);
                    removed_index_entries.push(key);
                    errors.push(error);
                }
            }
        }
        let indexed = index
            .entries
            .iter()
            .map(|entry| entry.key_hash.clone())
            .collect::<BTreeSet<_>>();
        let mut indexed_orphans = Vec::new();
        for key in scan_keys(root)? {
            if indexed.contains(&key) {
                continue;
            }
            match verify_entry(root, &key) {
                Ok((entry, _)) => {
                    index.entries.push(CacheIndexEntry {
                        key_hash: key.clone(),
                        artifact_kind: entry.artifact_kind,
                        byte_size: entry.byte_size,
                        status: "verified".into(),
                        last_accessed_at: entry.last_accessed_at,
                        entry_path: entry_path(&key),
                    });
                    indexed_orphans.push(key);
                }
                Err(error) => {
                    if let Some(path) = quarantine(root, &key)? {
                        quarantined.push(path);
                    }
                    errors.push(error);
                }
            }
        }
        let transfers = resolve_under(root, ".assetforge/transfers")?;
        if transfers.exists() {
            for item in fs::read_dir(&transfers).map_err(|error| {
                WorkspaceError::io("CACHE_TRANSFER_SCAN_FAILED", &transfers, error)
            })? {
                let item = item.map_err(|error| {
                    WorkspaceError::io("CACHE_TRANSFER_ENTRY_FAILED", &transfers, error)
                })?;
                if item.path().is_dir() {
                    let portable = format!(
                        ".assetforge/cache/quarantine/incomplete-transfer-{}-{}",
                        item.file_name().to_string_lossy(),
                        CACHE_COUNTER.fetch_add(1, Ordering::Relaxed)
                    );
                    let target = ensure_parent_directories(root, &portable)?;
                    fs::rename(item.path(), &target).map_err(|error| {
                        WorkspaceError::io("CACHE_TRANSFER_QUARANTINE_FAILED", &target, error)
                    })?;
                    quarantined.push(portable);
                }
            }
        }
        index
            .entries
            .sort_by(|left, right| left.key_hash.cmp(&right.key_hash));
        write_index(root, workspace_id, &index, "cache-repair")?;
        Ok(CacheRepairResult {
            schema_version: "1.0".into(),
            verified,
            quarantined,
            removed_index_entries,
            indexed_orphans,
            errors,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_workspace::tests_support::{create_test_root, remove_test_root};

    fn versions() -> VersionSet {
        VersionSet {
            workspace_format: "1.0.0".into(),
            canonical_json: "asset-forge-canonical-json-v1".into(),
            compiler: "0.3.0".into(),
            generator: "0.3.0".into(),
            generator_capability: "3.0".into(),
            lod_policy: "2.0.0".into(),
            detail_policy: "1.0.0".into(),
            material_recipe: "1.0.0".into(),
            texture_recipe: "1.0.0".into(),
            presentation: "2.0.0".into(),
            render_profile: "2.0.0".into(),
            family_board: "1.0.0".into(),
            evidence_signature: "1.0.0".into(),
            manifest: "3.0.0".into(),
            package: "forgepack-v3".into(),
            unreal_adapter: "1.2.0".into(),
            cache_key_contract: "1.0.0".into(),
        }
    }

    fn cache_key(seed: u64) -> CacheKey {
        CacheKey {
            schema_version: "1.0".into(),
            contract: "asset-forge-cache-key".into(),
            scope: "package-assembly".into(),
            source_revision_id: "1".repeat(64),
            source_root_hash: "2".repeat(64),
            family_id: "axe".into(),
            candidate_id: format!("candidate-{seed}"),
            candidate_seed: seed,
            candidate_parameters_hash: "3".repeat(64),
            selections_hash: "4".repeat(64),
            target: "unreal".into(),
            quality: "game-ready".into(),
            versions: versions(),
            render_environment_fingerprint: Some("5".repeat(64)),
        }
    }

    fn initialize(root: &Path) {
        fs::create_dir_all(root.join(".assetforge/cache/objects/sha256")).unwrap();
        fs::create_dir_all(root.join(".assetforge/cache/quarantine")).unwrap();
        fs::create_dir_all(root.join(".assetforge/transfers")).unwrap();
        super::super::write_json_file(
            &root.join(CACHE_INDEX_PATH.replace('/', std::path::MAIN_SEPARATOR_STR)),
            &CacheIndex {
                schema_version: "1.0".into(),
                configured_limit_bytes: 1024,
                entries: Vec::new(),
            },
        )
        .unwrap();
    }

    fn store(
        runtime: &mut CacheRuntime,
        root: &Path,
        session: &str,
        seed: u64,
        bytes: &[u8],
    ) -> String {
        let key = cache_key(seed);
        let hash = key_hash(&key).unwrap();
        let entry = CacheEntry {
            schema_version: "1.0".into(),
            cache_key: key,
            cache_key_hash: hash.clone(),
            artifact_kind: "package-assembly".into(),
            dependency_keys: Vec::new(),
            source_revision_id: "1".repeat(64),
            source_root_hash: "2".repeat(64),
            created_at: format!("2026-01-0{}T00:00:00Z", seed + 1),
            last_verified_at: "2026-01-01T00:00:00Z".into(),
            last_accessed_at: format!("2026-01-0{}T00:00:00Z", seed + 1),
            byte_size: bytes.len() as u64,
            payloads: vec![CachePayload {
                path: "package.zip".into(),
                sha256: sha256_bytes(bytes),
                byte_length: bytes.len() as u64,
                media_type: "application/zip".into(),
            }],
            versions: versions(),
            validation_disposition: "technically-eligible".into(),
            status: "verified".into(),
        };
        let text = format!("{}\n", serde_json::to_string_pretty(&entry).unwrap());
        let begin = runtime
            .begin(
                root,
                &CacheWriteBeginRequest {
                    session_id: session.into(),
                    entry_document: CanonicalDocument {
                        path: entry_path(&hash),
                        kind: "cache-entry".into(),
                        sha256: sha256_bytes(text.as_bytes()),
                        byte_length: text.len() as u64,
                        canonical_json: text,
                    },
                },
            )
            .unwrap();
        let split = bytes.len().min(3);
        runtime
            .write_chunk(&CacheWriteChunkRequest {
                session_id: session.into(),
                transfer_id: begin.transfer_id.clone(),
                payload_path: "package.zip".into(),
                offset: 0,
                base64_data: BASE64.encode(&bytes[..split]),
            })
            .unwrap();
        if split < bytes.len() {
            assert_eq!(
                runtime
                    .write_chunk(&CacheWriteChunkRequest {
                        session_id: session.into(),
                        transfer_id: begin.transfer_id.clone(),
                        payload_path: "package.zip".into(),
                        offset: 0,
                        base64_data: BASE64.encode(&bytes[split..])
                    })
                    .unwrap_err()
                    .code,
                "CACHE_CHUNK_OFFSET_MISMATCH"
            );
            runtime
                .write_chunk(&CacheWriteChunkRequest {
                    session_id: session.into(),
                    transfer_id: begin.transfer_id.clone(),
                    payload_path: "package.zip".into(),
                    offset: split as u64,
                    base64_data: BASE64.encode(&bytes[split..]),
                })
                .unwrap();
        }
        runtime
            .commit(
                root,
                &"9".repeat(64),
                &CacheWriteCommitRequest {
                    session_id: session.into(),
                    transfer_id: begin.transfer_id,
                },
            )
            .unwrap();
        hash
    }

    #[test]
    fn key_scope_is_fail_closed() {
        let mut key = CacheKey {
            schema_version: "1.0".into(),
            contract: "asset-forge-cache-key".into(),
            scope: "geometry-material".into(),
            source_revision_id: "1".repeat(64),
            source_root_hash: "2".repeat(64),
            family_id: "axe".into(),
            candidate_id: "iron".into(),
            candidate_seed: 7,
            candidate_parameters_hash: "3".repeat(64),
            selections_hash: "4".repeat(64),
            target: "unreal".into(),
            quality: "production".into(),
            versions: versions(),
            render_environment_fingerprint: None,
        };
        let hash = key_hash(&key).unwrap();
        validate_key(&key, &hash).unwrap();
        key.render_environment_fingerprint = Some("5".repeat(64));
        assert_eq!(
            validate_key(&key, &hash).unwrap_err().code,
            "CACHE_ENVIRONMENT_SCOPE_MISMATCH"
        );
    }

    #[test]
    fn prune_preview_is_deterministic() {
        let root = create_test_root("cache-prune");
        fs::create_dir_all(root.join(".assetforge/cache/objects/sha256")).unwrap();
        super::super::write_json_file(
            &root.join(CACHE_INDEX_PATH.replace('/', std::path::MAIN_SEPARATOR_STR)),
            &CacheIndex {
                schema_version: "1.0".into(),
                configured_limit_bytes: 100,
                entries: vec![
                    CacheIndexEntry {
                        key_hash: "b".repeat(64),
                        artifact_kind: "package-assembly".into(),
                        byte_size: 60,
                        status: "verified".into(),
                        last_accessed_at: "2026-01-02T00:00:00Z".into(),
                        entry_path: entry_path(&"b".repeat(64)),
                    },
                    CacheIndexEntry {
                        key_hash: "a".repeat(64),
                        artifact_kind: "geometry-material".into(),
                        byte_size: 60,
                        status: "verified".into(),
                        last_accessed_at: "2026-01-01T00:00:00Z".into(),
                        entry_path: entry_path(&"a".repeat(64)),
                    },
                ],
            },
        )
        .unwrap();
        let mut runtime = CacheRuntime::default();
        let preview = runtime.prune_preview(&root, "session", 60).unwrap();
        assert_eq!(preview.entries[0].key_hash, "a".repeat(64));
        remove_test_root(&root);
    }

    #[test]
    fn bounded_transfer_hit_read_and_environment_miss_are_verified() {
        let root = create_test_root("cache-transfer");
        initialize(&root);
        let mut runtime = CacheRuntime::default();
        let hash = store(&mut runtime, &root, "session", 1, b"abcdef");
        let hit = runtime
            .lookup(
                &root,
                &"9".repeat(64),
                &CacheLookupRequest {
                    session_id: "session".into(),
                    key: cache_key(1),
                    key_hash: hash.clone(),
                },
            )
            .unwrap();
        assert_eq!(hit.disposition, "verified-cache-hit");
        let read = runtime
            .read_chunk(
                &root,
                &CacheReadChunkRequest {
                    session_id: "session".into(),
                    key_hash: hash,
                    payload_path: "package.zip".into(),
                    offset: 1,
                    length: 3,
                },
            )
            .unwrap();
        assert_eq!(BASE64.decode(read.base64_data).unwrap(), b"bcd");
        let changed = cache_key(1);
        let mut incompatible = changed.clone();
        incompatible.render_environment_fingerprint = Some("6".repeat(64));
        let incompatible_hash = key_hash(&incompatible).unwrap();
        let miss = runtime
            .lookup(
                &root,
                &"9".repeat(64),
                &CacheLookupRequest {
                    session_id: "session".into(),
                    key: incompatible,
                    key_hash: incompatible_hash,
                },
            )
            .unwrap();
        assert_eq!(miss.disposition, "cache-miss");
        remove_test_root(&root);
    }

    #[test]
    fn material_selection_target_quality_and_version_changes_are_cache_misses() {
        let root = create_test_root("cache-identity-miss-matrix");
        initialize(&root);
        let mut runtime = CacheRuntime::default();
        let _stored_hash = store(&mut runtime, &root, "session", 1, b"accepted");
        let mut variants = Vec::new();

        let mut material = cache_key(1);
        material.candidate_parameters_hash = "6".repeat(64);
        variants.push(material);
        let mut selections = cache_key(1);
        selections.selections_hash = "7".repeat(64);
        variants.push(selections);
        let mut target = cache_key(1);
        target.target = "engine-neutral-glb".into();
        variants.push(target);
        let mut quality = cache_key(1);
        quality.quality = "preview".into();
        variants.push(quality);
        let mut generator = cache_key(1);
        generator.versions.generator = "0.3.1".into();
        variants.push(generator);

        for key in variants {
            let key_hash = key_hash(&key).unwrap();
            let lookup = runtime
                .lookup(
                    &root,
                    &"9".repeat(64),
                    &CacheLookupRequest {
                        session_id: "session".into(),
                        key,
                        key_hash,
                    },
                )
                .unwrap();
            assert_eq!(lookup.disposition, "cache-miss");
            assert!(lookup.payload_handles.is_empty());
        }
        remove_test_root(&root);
    }

    #[test]
    fn corrupt_payload_fails_closed_and_repair_quarantines_cache_only() {
        let root = create_test_root("cache-corrupt");
        initialize(&root);
        let mut runtime = CacheRuntime::default();
        let hash = store(&mut runtime, &root, "session", 1, b"accepted");
        fs::write(
            root.join("source-marker.txt"),
            b"source-survives-cache-repair",
        )
        .unwrap();
        fs::write(
            payload_file(&root, &hash, "package.zip").unwrap(),
            b"tampered",
        )
        .unwrap();
        let lookup = runtime
            .lookup(
                &root,
                &"9".repeat(64),
                &CacheLookupRequest {
                    session_id: "session".into(),
                    key: cache_key(1),
                    key_hash: hash.clone(),
                },
            )
            .unwrap();
        assert_eq!(lookup.disposition, "corrupt-cache-entry");
        assert!(lookup.payload_handles.is_empty());
        let repair = runtime.repair(&root, &"9".repeat(64)).unwrap();
        assert!(!repair.quarantined.is_empty());
        assert_eq!(
            fs::read(root.join("source-marker.txt")).unwrap(),
            b"source-survives-cache-repair"
        );
        assert_eq!(runtime.stats(&root).unwrap().entry_count, 0);
        remove_test_root(&root);
    }

    #[test]
    fn prune_apply_uses_exact_preview_and_reports_measured_bytes() {
        let root = create_test_root("cache-prune-apply");
        initialize(&root);
        let mut runtime = CacheRuntime::default();
        let first = store(&mut runtime, &root, "session", 1, b"first-payload");
        let second = store(&mut runtime, &root, "session", 2, b"second-payload");
        let preview = runtime
            .prune_preview(&root, "session", b"second-payload".len() as u64)
            .unwrap();
        assert_eq!(preview.entries.len(), 1);
        assert_eq!(preview.entries[0].key_hash, first);
        let result = runtime
            .prune_apply(
                &root,
                &"9".repeat(64),
                &CachePruneApplyRequest {
                    session_id: "session".into(),
                    preview_id: preview.preview_id.clone(),
                },
            )
            .unwrap();
        assert_eq!(result.preview_id, preview.preview_id);
        assert_eq!(result.removed_keys, vec![first]);
        assert!(result.actual_reclaimed_bytes >= result.expected_reclaimed_bytes);
        assert!(resolve_under(&root, &entry_root(&second)).unwrap().exists());
        assert_eq!(
            runtime
                .prune_apply(
                    &root,
                    &"9".repeat(64),
                    &CachePruneApplyRequest {
                        session_id: "session".into(),
                        preview_id: preview.preview_id
                    }
                )
                .unwrap_err()
                .code,
            "CACHE_PRUNE_PREVIEW_EXPIRED"
        );
        remove_test_root(&root);
    }
}
