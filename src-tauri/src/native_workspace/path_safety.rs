use crate::native_workspace::{WorkspaceError, WorkspaceResult};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;

fn reserved_windows_stem(segment: &str) -> bool {
    let stem = segment
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
        || (stem.len() == 4
            && (stem.starts_with("com") || stem.starts_with("lpt"))
            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
}

pub fn validate_portable_relative(path: &str) -> WorkspaceResult<()> {
    if path.is_empty() || path.len() > 1024 {
        return Err(WorkspaceError::path(
            "INVALID_PORTABLE_PATH",
            "Portable path must contain 1-1024 characters.",
            path,
        ));
    }
    if path.contains('\\') {
        return Err(WorkspaceError::path(
            "BACKSLASH_REJECTED",
            "Portable paths must use forward slashes.",
            path,
        ));
    }
    if path.starts_with('/') || path.contains(':') {
        return Err(WorkspaceError::path(
            "ABSOLUTE_OR_ADS_PATH_REJECTED",
            "Portable paths cannot be absolute or contain alternate data streams.",
            path,
        ));
    }
    for segment in path.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(WorkspaceError::path(
                "TRAVERSAL_REJECTED",
                "Portable path contains traversal or an empty segment.",
                path,
            ));
        }
        if segment.ends_with('.') || segment.ends_with(' ') {
            return Err(WorkspaceError::path(
                "WINDOWS_ALIAS_REJECTED",
                "Portable path contains a trailing-dot or trailing-space alias.",
                path,
            ));
        }
        if !segment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        {
            return Err(WorkspaceError::path(
                "PORTABLE_CHARACTER_REJECTED",
                "Portable path contains an unsupported character.",
                path,
            ));
        }
        if reserved_windows_stem(segment) {
            return Err(WorkspaceError::path(
                "WINDOWS_DEVICE_REJECTED",
                "Portable path contains a reserved Windows device name.",
                path,
            ));
        }
    }
    Ok(())
}

pub fn validate_case_insensitive_unique<'a>(
    paths: impl IntoIterator<Item = &'a str>,
) -> WorkspaceResult<()> {
    let mut observed = HashSet::new();
    for path in paths {
        validate_portable_relative(path)?;
        if !observed.insert(path.to_ascii_lowercase()) {
            return Err(WorkspaceError::path(
                "CASE_COLLISION",
                "Paths collide under case-insensitive filesystem rules.",
                path,
            ));
        }
    }
    Ok(())
}

pub fn resolve_under(root: &Path, portable: &str) -> WorkspaceResult<PathBuf> {
    validate_portable_relative(portable)?;
    if !root.is_absolute() {
        return Err(WorkspaceError::path(
            "WORKSPACE_ROOT_NOT_ABSOLUTE",
            "Workspace path resolution requires an absolute root.",
            &root.display().to_string(),
        ));
    }
    let mut target = root.to_path_buf();
    for segment in portable.split('/') {
        target.push(segment);
    }
    if target == root || !target.starts_with(root) {
        return Err(WorkspaceError::path(
            "PATH_ESCAPE",
            "Resolved path escaped the workspace root.",
            portable,
        ));
    }
    Ok(target)
}

#[cfg(windows)]
fn is_reparse(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_reparse(_metadata: &fs::Metadata) -> bool {
    false
}

#[cfg(windows)]
fn link_count(path: &Path, _metadata: &fs::Metadata) -> WorkspaceResult<u64> {
    use std::ffi::c_void;
    use std::fs::File;
    use std::mem::MaybeUninit;
    use std::os::windows::io::AsRawHandle;

    #[repr(C)]
    struct FileTime {
        low_date_time: u32,
        high_date_time: u32,
    }

    #[repr(C)]
    struct ByHandleFileInformation {
        file_attributes: u32,
        creation_time: FileTime,
        last_access_time: FileTime,
        last_write_time: FileTime,
        volume_serial_number: u32,
        file_size_high: u32,
        file_size_low: u32,
        number_of_links: u32,
        file_index_high: u32,
        file_index_low: u32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFileInformationByHandle(
            file: *mut c_void,
            information: *mut ByHandleFileInformation,
        ) -> i32;
    }

    let file = File::open(path)
        .map_err(|error| WorkspaceError::io("LINK_COUNT_OPEN_FAILED", path, error))?;
    let mut information = MaybeUninit::<ByHandleFileInformation>::uninit();
    let succeeded = unsafe {
        GetFileInformationByHandle(file.as_raw_handle().cast(), information.as_mut_ptr())
    };
    if succeeded == 0 {
        return Err(WorkspaceError::io(
            "LINK_COUNT_QUERY_FAILED",
            path,
            std::io::Error::last_os_error(),
        ));
    }
    Ok(unsafe { information.assume_init() }.number_of_links as u64)
}

#[cfg(unix)]
fn link_count(_path: &Path, metadata: &fs::Metadata) -> WorkspaceResult<u64> {
    use std::os::unix::fs::MetadataExt;
    Ok(metadata.nlink())
}

#[cfg(not(any(windows, unix)))]
fn link_count(_path: &Path, _metadata: &fs::Metadata) -> WorkspaceResult<u64> {
    Ok(1)
}

pub fn reject_link_or_reparse(
    path: &Path,
    allow_directory_multiple_links: bool,
) -> WorkspaceResult<()> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|error| WorkspaceError::io("PATH_METADATA_FAILED", path, error))?;
    if metadata.file_type().is_symlink() || is_reparse(&metadata) {
        return Err(WorkspaceError::path(
            "LINK_OR_REPARSE_REJECTED",
            "Symlinks, junctions, and reparse points are not accepted in native workspaces.",
            &path.display().to_string(),
        ));
    }
    if metadata.is_file() && link_count(path, &metadata)? > 1 {
        return Err(WorkspaceError::path(
            "HARD_LINK_REJECTED",
            "Hard-linked workspace files are rejected.",
            &path.display().to_string(),
        ));
    }
    if !allow_directory_multiple_links && metadata.is_dir() && link_count(path, &metadata)? > 1 {
        return Err(WorkspaceError::path(
            "HARD_LINK_REJECTED",
            "Multiply linked workspace path is rejected.",
            &path.display().to_string(),
        ));
    }
    Ok(())
}

pub fn canonical_workspace_root(root: &Path) -> WorkspaceResult<PathBuf> {
    if !root.is_absolute() {
        return Err(WorkspaceError::path(
            "WORKSPACE_ROOT_NOT_ABSOLUTE",
            "Native workspace roots must be absolute.",
            &root.display().to_string(),
        ));
    }
    reject_link_or_reparse(root, true)?;
    let canonical = fs::canonicalize(root)
        .map_err(|error| WorkspaceError::io("WORKSPACE_ROOT_CANONICALIZE_FAILED", root, error))?;
    if !canonical
        .file_name()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase().ends_with(".forgeworkspace"))
        .unwrap_or(false)
    {
        return Err(WorkspaceError::path(
            "WORKSPACE_SUFFIX_REQUIRED",
            "Native workspace roots must end with .forgeworkspace.",
            &canonical.display().to_string(),
        ));
    }
    Ok(canonical)
}

pub fn validate_new_workspace_root(root: &Path) -> WorkspaceResult<()> {
    if !root.is_absolute() {
        return Err(WorkspaceError::path(
            "WORKSPACE_ROOT_NOT_ABSOLUTE",
            "Native workspace roots must be absolute.",
            &root.display().to_string(),
        ));
    }
    if root.exists() {
        return Err(WorkspaceError::path(
            "WORKSPACE_EXISTS",
            "Native workspace creation never overwrites an existing path.",
            &root.display().to_string(),
        ));
    }
    let name = root
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    if !name.to_ascii_lowercase().ends_with(".forgeworkspace") {
        return Err(WorkspaceError::path(
            "WORKSPACE_SUFFIX_REQUIRED",
            "Native workspace roots must end with .forgeworkspace.",
            &root.display().to_string(),
        ));
    }
    let parent = root.parent().ok_or_else(|| {
        WorkspaceError::path(
            "WORKSPACE_PARENT_MISSING",
            "Workspace root has no parent directory.",
            &root.display().to_string(),
        )
    })?;
    let canonical_parent = fs::canonicalize(parent).map_err(|error| {
        WorkspaceError::io("WORKSPACE_PARENT_CANONICALIZE_FAILED", parent, error)
    })?;
    reject_link_or_reparse(&canonical_parent, true)?;
    Ok(())
}

pub fn ensure_existing_workspace_tree_safe(root: &Path) -> WorkspaceResult<()> {
    let canonical_root = canonical_workspace_root(root)?;
    let mut stack = vec![canonical_root.clone()];
    while let Some(directory) = stack.pop() {
        reject_link_or_reparse(&directory, true)?;
        for entry in fs::read_dir(&directory)
            .map_err(|error| WorkspaceError::io("WORKSPACE_READ_DIR_FAILED", &directory, error))?
        {
            let entry = entry
                .map_err(|error| WorkspaceError::io("WORKSPACE_ENTRY_FAILED", &directory, error))?;
            let path = entry.path();
            reject_link_or_reparse(&path, true)?;
            let relative = path.strip_prefix(&canonical_root).map_err(|_| {
                WorkspaceError::path(
                    "PATH_ESCAPE",
                    "Workspace entry escaped canonical root.",
                    &path.display().to_string(),
                )
            })?;
            let portable = relative.to_string_lossy().replace('\\', "/");
            validate_portable_relative(&portable)?;
            if entry
                .file_type()
                .map_err(|error| WorkspaceError::io("WORKSPACE_FILE_TYPE_FAILED", &path, error))?
                .is_dir()
            {
                stack.push(path);
            }
        }
    }
    Ok(())
}

pub fn ensure_parent_directories(root: &Path, portable: &str) -> WorkspaceResult<PathBuf> {
    let target = resolve_under(root, portable)?;
    let parent = target.parent().ok_or_else(|| {
        WorkspaceError::path("PARENT_MISSING", "Target path has no parent.", portable)
    })?;
    let relative_parent = parent.strip_prefix(root).map_err(|_| {
        WorkspaceError::path(
            "PATH_ESCAPE",
            "Target parent escaped workspace root.",
            portable,
        )
    })?;
    let mut current = root.to_path_buf();
    for component in relative_parent.components() {
        current.push(component.as_os_str());
        if current.exists() {
            reject_link_or_reparse(&current, true)?;
        } else {
            fs::create_dir(&current)
                .map_err(|error| WorkspaceError::io("CREATE_DIRECTORY_FAILED", &current, error))?;
        }
    }
    Ok(target)
}

pub fn cache_root_revalidated(root: &Path) -> WorkspaceResult<PathBuf> {
    let canonical_root = canonical_workspace_root(root)?;
    let cache = resolve_under(&canonical_root, ".assetforge/cache")?;
    if !cache.exists() {
        return Err(WorkspaceError::path(
            "CACHE_ROOT_MISSING",
            "Cache root does not exist.",
            &cache.display().to_string(),
        ));
    }
    reject_link_or_reparse(&cache, true)?;
    let canonical_cache = fs::canonicalize(&cache)
        .map_err(|error| WorkspaceError::io("CACHE_ROOT_CANONICALIZE_FAILED", &cache, error))?;
    if !canonical_cache.starts_with(&canonical_root) || canonical_cache == canonical_root {
        return Err(WorkspaceError::path(
            "CACHE_ROOT_ESCAPE",
            "Cache root failed canonical containment revalidation.",
            &canonical_cache.display().to_string(),
        ));
    }
    Ok(canonical_cache)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_workspace::tests_support::{create_test_root, remove_test_root};

    #[test]
    fn rejects_portable_path_attacks_and_aliases() {
        for path in [
            "../escape.json",
            "/absolute.json",
            "C:/absolute.json",
            "source\\family.json",
            "source/../escape.json",
            "source/NUL.json",
            "source/name.",
            "source/name ",
            "source/data.json:stream",
            "source//double.json",
        ] {
            assert!(validate_portable_relative(path).is_err(), "{path}");
        }
        assert!(validate_portable_relative("source/families/fam_1.forgeasset.json").is_ok());
    }

    #[test]
    fn rejects_case_collisions() {
        let result = validate_case_insensitive_unique(["source/Foo.json", "source/foo.json"]);
        assert!(result.is_err());
    }

    #[test]
    fn resolves_valid_paths_beneath_an_absolute_workspace_root() {
        let root = std::env::temp_dir().join("asset-forge-resolve-test.forgeworkspace");
        let resolved = resolve_under(&root, "source/families/axe.json").unwrap();
        assert!(resolved.starts_with(&root));
        assert_eq!(
            resolved.file_name().and_then(|value| value.to_str()),
            Some("axe.json")
        );
        assert!(resolve_under(Path::new("relative.forgeworkspace"), "source/a.json").is_err());
    }

    #[test]
    fn rejects_hard_link_confusion_inside_workspace() {
        let root = create_test_root("path-hard-link");
        let original = root.join("source.json");
        let alias = root.join("alias.json");
        fs::write(&original, b"source").unwrap();
        fs::hard_link(&original, &alias).unwrap();
        let error = ensure_existing_workspace_tree_safe(&root).unwrap_err();
        assert_eq!(error.code, "HARD_LINK_REJECTED");
        remove_test_root(&root);
    }

    #[cfg(windows)]
    #[test]
    fn rejects_symlink_or_junction_reparse_points_when_host_can_create_them() {
        use std::os::windows::fs::{symlink_dir, symlink_file};
        let root = create_test_root("path-reparse");
        let outside = root.with_extension("reparse-target");
        fs::create_dir_all(&outside).unwrap();
        let source_file = outside.join("source.json");
        fs::write(&source_file, b"source").unwrap();
        let mut created = false;
        if symlink_file(&source_file, root.join("link.json")).is_ok() {
            created = true;
        }
        if symlink_dir(&outside, root.join("junction")).is_ok() {
            created = true;
        }
        if created {
            assert_eq!(
                ensure_existing_workspace_tree_safe(&root).unwrap_err().code,
                "LINK_OR_REPARSE_REJECTED"
            );
        }
        remove_test_root(&root);
        fs::remove_dir_all(&outside).unwrap();
    }
}
