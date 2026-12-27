use serde::Deserialize;
use std::sync::{atomic::AtomicBool, Arc};

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WorkspacePickerKind {
    Parent,
    Workspace,
    Archive,
}

#[derive(Default)]
pub struct WorkspacePickerState(pub Arc<AtomicBool>);

#[cfg(windows)]
struct PickerReservation(Arc<AtomicBool>);

#[cfg(windows)]
impl Drop for PickerReservation {
    fn drop(&mut self) {
        self.0.store(false, std::sync::atomic::Ordering::Release);
    }
}

#[cfg(any(windows, test))]
fn validate_selection(kind: WorkspacePickerKind, path: &std::path::Path) -> Result<String, String> {
    if !path.is_absolute() {
        return Err("Choose an absolute local or network location.".into());
    }
    let metadata = std::fs::metadata(path)
        .map_err(|_| "The selected location cannot be accessed. Choose it again.".to_string())?;
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("");
    match kind {
        WorkspacePickerKind::Parent if !metadata.is_dir() => {
            return Err("Choose a parent folder.".into());
        }
        WorkspacePickerKind::Workspace
            if !metadata.is_dir() || !name.to_lowercase().ends_with(".forgeworkspace") =>
        {
            return Err("Choose the workspace folder ending in .forgeworkspace.".into());
        }
        WorkspacePickerKind::Archive
            if !metadata.is_file() || !name.to_lowercase().ends_with(".zip") =>
        {
            return Err("Choose a portable workspace ZIP archive.".into());
        }
        _ => {}
    }
    path.to_str()
        .filter(|value| value.len() <= 32_768)
        .map(str::to_owned)
        .ok_or_else(|| "The selected location cannot be represented safely.".into())
}

/// Selection only: no filesystem/asset scope grant, mkdir, import, or workspace mutation.
#[tauri::command]
pub async fn workspace_pick_location(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, WorkspacePickerState>,
    kind: WorkspacePickerKind,
) -> Result<Option<String>, String> {
    if window.label() != "main" {
        return Err("Workspace browsing is only available in the main window.".into());
    }
    #[cfg(windows)]
    {
        use std::sync::atomic::Ordering;
        state
            .inner()
            .0
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| "A workspace picker is already open.".to_string())?;
        let reservation = PickerReservation(Arc::clone(&state.inner().0));
        // The Windows dialog blocks a worker, never the UI thread or workspace manager lock.
        return tauri::async_runtime::spawn_blocking(move || {
            let _reservation = reservation;
            let dialog = rfd::FileDialog::new().set_parent(&window);
            let selected = match kind {
                WorkspacePickerKind::Parent => dialog
                    .set_title("Choose where to save your workspace")
                    .pick_folder(),
                WorkspacePickerKind::Workspace => dialog
                    .set_title("Open a .forgeworkspace folder")
                    .pick_folder(),
                WorkspacePickerKind::Archive => dialog
                    .set_title("Choose a portable workspace archive")
                    .add_filter("Portable workspace ZIP", &["zip"])
                    .pick_file(),
            };
            selected
                .map(|path| validate_selection(kind, &path))
                .transpose()
        })
        .await
        .map_err(|_| {
            "The native picker could not complete. Use Advanced to enter a location.".to_string()
        })?;
    }
    #[cfg(not(windows))]
    {
        let _ = (state, kind);
        Err("Native folder browsing in this increment is Windows-only. Use Advanced to enter a location.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let nonce = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root =
                std::env::temp_dir().join(format!("forge-picker-{}-{nonce}", std::process::id()));
            std::fs::create_dir(&root).unwrap();
            Self(root)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn picker_kinds_are_closed() {
        assert!(serde_json::from_str::<WorkspacePickerKind>("\"arbitrary-file\"").is_err());
        for value in ["parent", "workspace", "archive"] {
            assert!(serde_json::from_str::<WorkspacePickerKind>(&format!("\"{value}\"")).is_ok());
        }
    }

    #[test]
    fn selections_are_checked_without_creating_workspace_files() {
        let fixture = Fixture::new();
        let workspace = fixture.0.join("Example.forgeworkspace");
        std::fs::create_dir(&workspace).unwrap();
        let archive = fixture.0.join("example.zip");
        std::fs::write(&archive, b"not a validated archive").unwrap();
        assert!(validate_selection(WorkspacePickerKind::Parent, &fixture.0).is_ok());
        assert!(validate_selection(WorkspacePickerKind::Workspace, &workspace).is_ok());
        assert!(validate_selection(WorkspacePickerKind::Workspace, &fixture.0).is_err());
        assert!(validate_selection(WorkspacePickerKind::Parent, &archive).is_err());
        // Picker checks file kind only; the existing portable importer must validate bytes.
        assert!(validate_selection(WorkspacePickerKind::Archive, &archive).is_ok());
        assert!(validate_selection(WorkspacePickerKind::Archive, &workspace).is_err());
        assert!(
            validate_selection(WorkspacePickerKind::Parent, &fixture.0.join("missing")).is_err()
        );
        assert_eq!(std::fs::read_dir(workspace).unwrap().count(), 0);
        assert_eq!(std::fs::read_dir(&fixture.0).unwrap().count(), 2);
    }
}
