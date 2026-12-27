use crate::native_workspace::model::{JournalOperation, RecoveryRecord, TransactionJournal};
use crate::native_workspace::path_safety::{
    ensure_parent_directories, resolve_under, validate_case_insensitive_unique,
};
use crate::native_workspace::{sha256_bytes, WorkspaceError, WorkspaceResult};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static TRANSACTION_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone)]
pub struct PendingDocument {
    pub path: String,
    pub bytes: Vec<u8>,
    pub intended_sha256: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FaultPoint {
    None,
    BeforeStaging,
    AfterStagingOne,
    AfterStagingAll,
    AfterJournalCreation,
    DuringPromotion,
    AfterSourcePromotionBeforeIndex,
    AfterIndexBeforeCleanup,
}

fn write_synced(path: &Path, bytes: &[u8]) -> WorkspaceResult<()> {
    let mut file = OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .open(path)
        .map_err(|error| WorkspaceError::io("FILE_STAGE_OPEN_FAILED", path, error))?;
    file.write_all(bytes)
        .map_err(|error| WorkspaceError::io("FILE_STAGE_WRITE_FAILED", path, error))?;
    file.sync_all()
        .map_err(|error| WorkspaceError::io("FILE_STAGE_SYNC_FAILED", path, error))?;
    Ok(())
}

fn read_hash(path: &Path) -> WorkspaceResult<Option<String>> {
    if !path.exists() {
        return Ok(None);
    }
    let bytes =
        fs::read(path).map_err(|error| WorkspaceError::io("FILE_HASH_READ_FAILED", path, error))?;
    Ok(Some(sha256_bytes(&bytes)))
}

fn journal_file(root: &Path, transaction_id: &str) -> WorkspaceResult<PathBuf> {
    resolve_under(
        root,
        &format!(".assetforge/journal/{transaction_id}/journal.json"),
    )
}

fn write_journal(root: &Path, journal: &TransactionJournal) -> WorkspaceResult<()> {
    let path = journal_file(root, &journal.transaction_id)?;
    let temporary = path.with_extension("json.next");
    let bytes = serde_json::to_vec_pretty(journal)
        .map_err(|error| WorkspaceError::serialization("JOURNAL_SERIALIZE_FAILED", error))?;
    write_synced(&temporary, &bytes)?;
    if path.exists() {
        fs::remove_file(&path)
            .map_err(|error| WorkspaceError::io("JOURNAL_REPLACE_FAILED", &path, error))?;
    }
    fs::rename(&temporary, &path)
        .map_err(|error| WorkspaceError::io("JOURNAL_RENAME_FAILED", &path, error))?;
    Ok(())
}

fn injected<T>(point: FaultPoint) -> WorkspaceResult<T> {
    Err(WorkspaceError::new(
        "FAULT_INJECTED",
        format!("Rust test fault injected at {point:?}."),
        true,
        None,
    ))
}

fn remove_transaction_dir(root: &Path, transaction_id: &str) -> WorkspaceResult<()> {
    let journal_root = resolve_under(root, ".assetforge/journal")?;
    let target = resolve_under(root, &format!(".assetforge/journal/{transaction_id}"))?;
    if target.parent() != Some(journal_root.as_path()) || target == journal_root {
        return Err(WorkspaceError::path(
            "UNSAFE_JOURNAL_DELETE",
            "Refusing to delete a transaction path outside the exact journal root.",
            &target.display().to_string(),
        ));
    }
    if target.exists() {
        fs::remove_dir_all(&target)
            .map_err(|error| WorkspaceError::io("JOURNAL_DELETE_FAILED", &target, error))?;
    }
    Ok(())
}

pub fn execute_transaction(
    root: &Path,
    workspace_id: &str,
    operation: &str,
    created_at: &str,
    documents: Vec<PendingDocument>,
    index_last: Option<&str>,
    fault: FaultPoint,
) -> WorkspaceResult<Vec<String>> {
    if documents.is_empty() {
        return Err(WorkspaceError::new(
            "EMPTY_TRANSACTION",
            "A native transaction must contain at least one document.",
            false,
            None,
        ));
    }
    validate_case_insensitive_unique(documents.iter().map(|document| document.path.as_str()))?;
    for document in &documents {
        if sha256_bytes(&document.bytes) != document.intended_sha256 {
            return Err(WorkspaceError::path(
                "STAGED_HASH_MISMATCH",
                "Pending bytes do not match their intended SHA-256.",
                &document.path,
            ));
        }
    }
    if fault == FaultPoint::BeforeStaging {
        return injected(fault);
    }

    let counter = TRANSACTION_COUNTER.fetch_add(1, Ordering::Relaxed);
    let transaction_id =
        sha256_bytes(format!("{workspace_id}\0{operation}\0{created_at}\0{counter}").as_bytes());
    let transaction_root = resolve_under(root, &format!(".assetforge/journal/{transaction_id}"))?;
    fs::create_dir_all(transaction_root.join("staged"))
        .map_err(|error| WorkspaceError::io("JOURNAL_CREATE_FAILED", &transaction_root, error))?;
    fs::create_dir_all(transaction_root.join("backups"))
        .map_err(|error| WorkspaceError::io("JOURNAL_CREATE_FAILED", &transaction_root, error))?;

    let mut ordered = documents;
    if let Some(index_path) = index_last {
        ordered.sort_by(|left, right| {
            let left_index = left.path == index_path;
            let right_index = right.path == index_path;
            left_index
                .cmp(&right_index)
                .then_with(|| left.path.cmp(&right.path))
        });
        if ordered.last().map(|document| document.path.as_str()) != Some(index_path) {
            return Err(WorkspaceError::path(
                "INDEX_DOCUMENT_MISSING",
                "Transaction index-last path is absent.",
                index_path,
            ));
        }
    } else {
        ordered.sort_by(|left, right| left.path.cmp(&right.path));
    }

    let mut journal = TransactionJournal {
        schema_version: "1.0".into(),
        transaction_id: transaction_id.clone(),
        operation: operation.into(),
        phase: "journal-created".into(),
        created_at: created_at.into(),
        workspace_id: workspace_id.into(),
        operations: Vec::with_capacity(ordered.len()),
    };
    for (sequence, document) in ordered.iter().enumerate() {
        let destination = resolve_under(root, &document.path)?;
        journal.operations.push(JournalOperation {
            sequence: sequence as u64,
            path: document.path.clone(),
            prior_sha256: read_hash(&destination)?,
            intended_sha256: document.intended_sha256.clone(),
            staged_path: format!(".assetforge/journal/{transaction_id}/staged/{sequence}.bin"),
            backup_path: format!(".assetforge/journal/{transaction_id}/backups/{sequence}.bin"),
            promoted: false,
        });
    }
    write_journal(root, &journal)?;
    if fault == FaultPoint::AfterJournalCreation {
        return injected(fault);
    }

    journal.phase = "staging".into();
    write_journal(root, &journal)?;
    for (sequence, document) in ordered.iter().enumerate() {
        let staged = resolve_under(root, &journal.operations[sequence].staged_path)?;
        write_synced(&staged, &document.bytes)?;
        if sequence == 0 && fault == FaultPoint::AfterStagingOne {
            return injected(fault);
        }
    }
    journal.phase = "staged".into();
    write_journal(root, &journal)?;
    if fault == FaultPoint::AfterStagingAll {
        return injected(fault);
    }

    journal.phase = "promoting".into();
    write_journal(root, &journal)?;
    let mut written = Vec::new();
    for sequence in 0..ordered.len() {
        let operation_record = journal.operations[sequence].clone();
        let destination = ensure_parent_directories(root, &operation_record.path)?;
        let current_hash = read_hash(&destination)?;
        if current_hash.as_deref() == Some(operation_record.intended_sha256.as_str()) {
            journal.operations[sequence].promoted = true;
            write_journal(root, &journal)?;
            continue;
        }
        if current_hash != operation_record.prior_sha256 {
            return Err(WorkspaceError::path(
                "EXTERNAL_FILE_CONFLICT",
                "A destination changed after transaction validation.",
                &operation_record.path,
            ));
        }
        let backup = resolve_under(root, &operation_record.backup_path)?;
        if destination.exists() {
            fs::rename(&destination, &backup).map_err(|error| {
                WorkspaceError::io("TRANSACTION_BACKUP_FAILED", &destination, error)
            })?;
        }
        let staged = resolve_under(root, &operation_record.staged_path)?;
        fs::rename(&staged, &destination).map_err(|error| {
            WorkspaceError::io("TRANSACTION_PROMOTE_FAILED", &destination, error)
        })?;
        journal.operations[sequence].promoted = true;
        written.push(operation_record.path.clone());
        write_journal(root, &journal)?;
        if fault == FaultPoint::DuringPromotion {
            return injected(fault);
        }
        if let Some(index_path) = index_last {
            let next_is_index = ordered
                .get(sequence + 1)
                .map(|document| document.path.as_str())
                == Some(index_path);
            if next_is_index && fault == FaultPoint::AfterSourcePromotionBeforeIndex {
                return injected(fault);
            }
        }
    }

    if index_last.is_some() {
        journal.phase = "index-promoted".into();
        write_journal(root, &journal)?;
    }
    for operation_record in &journal.operations {
        let destination = resolve_under(root, &operation_record.path)?;
        if read_hash(&destination)?.as_deref() != Some(operation_record.intended_sha256.as_str()) {
            return Err(WorkspaceError::path(
                "TRANSACTION_VERIFY_FAILED",
                "Promoted file did not match its intended SHA-256.",
                &operation_record.path,
            ));
        }
    }
    journal.phase = "verified".into();
    write_journal(root, &journal)?;
    if fault == FaultPoint::AfterIndexBeforeCleanup {
        return injected(fault);
    }
    journal.phase = "committed".into();
    write_journal(root, &journal)?;
    remove_transaction_dir(root, &transaction_id)?;
    Ok(written)
}

pub fn scan_recovery(root: &Path) -> WorkspaceResult<Vec<RecoveryRecord>> {
    let journal_root = resolve_under(root, ".assetforge/journal")?;
    if !journal_root.exists() {
        return Ok(Vec::new());
    }
    let mut result = Vec::new();
    for entry in fs::read_dir(&journal_root)
        .map_err(|error| WorkspaceError::io("JOURNAL_SCAN_FAILED", &journal_root, error))?
    {
        let entry = entry
            .map_err(|error| WorkspaceError::io("JOURNAL_ENTRY_FAILED", &journal_root, error))?;
        if !entry
            .file_type()
            .map_err(|error| WorkspaceError::io("JOURNAL_FILE_TYPE_FAILED", &entry.path(), error))?
            .is_dir()
        {
            continue;
        }
        let journal_path = entry.path().join("journal.json");
        if !journal_path.exists() {
            result.push(RecoveryRecord {
                transaction_id: entry.file_name().to_string_lossy().into_owned(),
                operation: "unknown".into(),
                phase: "missing-journal".into(),
                classification: "manual-conflict".into(),
                conflicting_paths: vec![journal_path.display().to_string()],
            });
            continue;
        }
        let journal: TransactionJournal =
            serde_json::from_slice(&fs::read(&journal_path).map_err(|error| {
                WorkspaceError::io("JOURNAL_READ_FAILED", &journal_path, error)
            })?)
            .map_err(|error| WorkspaceError::serialization("JOURNAL_PARSE_FAILED", error))?;
        result.push(classify_recovery(root, &journal)?);
    }
    result.sort_by(|left, right| left.transaction_id.cmp(&right.transaction_id));
    Ok(result)
}

fn classify_recovery(root: &Path, journal: &TransactionJournal) -> WorkspaceResult<RecoveryRecord> {
    let mut all_intended = true;
    let mut all_prior = true;
    let mut recoverable_mixture = true;
    let mut conflicts = Vec::new();
    for operation in &journal.operations {
        let destination = resolve_under(root, &operation.path)?;
        let current = read_hash(&destination)?;
        let is_intended = current.as_deref() == Some(operation.intended_sha256.as_str());
        let is_prior = current == operation.prior_sha256;
        all_intended &= is_intended;
        all_prior &= is_prior;
        if !is_intended && !is_prior {
            recoverable_mixture = false;
            conflicts.push(operation.path.clone());
        }
        if !is_intended {
            let staged = resolve_under(root, &operation.staged_path)?;
            if !staged.exists() {
                recoverable_mixture = false;
                conflicts.push(operation.path.clone());
            }
        }
    }
    let classification = if all_intended || recoverable_mixture {
        "safe-to-complete"
    } else if all_prior {
        "safe-to-roll-back"
    } else {
        "manual-conflict"
    };
    conflicts.sort();
    conflicts.dedup();
    Ok(RecoveryRecord {
        transaction_id: journal.transaction_id.clone(),
        operation: journal.operation.clone(),
        phase: journal.phase.clone(),
        classification: classification.into(),
        conflicting_paths: conflicts,
    })
}

pub fn repair_transaction(root: &Path, transaction_id: &str, action: &str) -> WorkspaceResult<()> {
    let path = journal_file(root, transaction_id)?;
    let bytes =
        fs::read(&path).map_err(|error| WorkspaceError::io("JOURNAL_READ_FAILED", &path, error))?;
    let journal: TransactionJournal = serde_json::from_slice(&bytes)
        .map_err(|error| WorkspaceError::serialization("JOURNAL_PARSE_FAILED", error))?;
    let recovery = classify_recovery(root, &journal)?;
    match action {
        "complete" if recovery.classification == "safe-to-complete" => {
            for operation in &journal.operations {
                let destination = ensure_parent_directories(root, &operation.path)?;
                if read_hash(&destination)?.as_deref() == Some(operation.intended_sha256.as_str()) {
                    continue;
                }
                if read_hash(&destination)? != operation.prior_sha256 {
                    return Err(WorkspaceError::path(
                        "RECOVERY_CONFLICT",
                        "Destination no longer matches the transaction prior state.",
                        &operation.path,
                    ));
                }
                let backup = resolve_under(root, &operation.backup_path)?;
                if destination.exists() && !backup.exists() {
                    fs::rename(&destination, &backup).map_err(|error| {
                        WorkspaceError::io("RECOVERY_BACKUP_FAILED", &destination, error)
                    })?;
                }
                let staged = resolve_under(root, &operation.staged_path)?;
                fs::rename(&staged, &destination).map_err(|error| {
                    WorkspaceError::io("RECOVERY_PROMOTE_FAILED", &destination, error)
                })?;
            }
        }
        "roll-back" if recovery.classification != "manual-conflict" => {
            for operation in journal.operations.iter().rev() {
                let destination = resolve_under(root, &operation.path)?;
                let backup = resolve_under(root, &operation.backup_path)?;
                if let Some(prior) = &operation.prior_sha256 {
                    if read_hash(&destination)?.as_deref() == Some(prior.as_str()) {
                        continue;
                    }
                    if backup.exists() && read_hash(&backup)?.as_deref() == Some(prior.as_str()) {
                        if destination.exists() {
                            fs::remove_file(&destination).map_err(|error| {
                                WorkspaceError::io("RECOVERY_REMOVE_FAILED", &destination, error)
                            })?;
                        }
                        fs::rename(&backup, &destination).map_err(|error| {
                            WorkspaceError::io("RECOVERY_RESTORE_FAILED", &destination, error)
                        })?;
                    } else {
                        return Err(WorkspaceError::path(
                            "RECOVERY_CONFLICT",
                            "Prior bytes are unavailable for rollback.",
                            &operation.path,
                        ));
                    }
                } else if destination.exists() {
                    if read_hash(&destination)?.as_deref()
                        != Some(operation.intended_sha256.as_str())
                    {
                        return Err(WorkspaceError::path(
                            "RECOVERY_CONFLICT",
                            "New destination changed after the interrupted transaction.",
                            &operation.path,
                        ));
                    }
                    fs::remove_file(&destination).map_err(|error| {
                        WorkspaceError::io("RECOVERY_REMOVE_FAILED", &destination, error)
                    })?;
                }
            }
        }
        _ => {
            return Err(WorkspaceError::new(
                "RECOVERY_ACTION_REJECTED",
                format!(
                    "Recovery action {action} is unsafe for classification {}.",
                    recovery.classification
                ),
                true,
                Some(path.display().to_string()),
            ));
        }
    }
    remove_transaction_dir(root, transaction_id)
}

pub fn read_file_hash(path: &Path) -> WorkspaceResult<String> {
    read_hash(path)?.ok_or_else(|| {
        WorkspaceError::path(
            "FILE_MISSING",
            "Expected file is missing.",
            &path.display().to_string(),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_workspace::tests_support::{create_test_root, remove_test_root};

    fn docs() -> Vec<PendingDocument> {
        [
            ("source/a.json", b"{\"a\":1}\n".to_vec()),
            ("workspace.forgeworkspace.json", b"{\"index\":1}\n".to_vec()),
        ]
        .into_iter()
        .map(|(path, bytes)| PendingDocument {
            path: path.into(),
            intended_sha256: sha256_bytes(&bytes),
            bytes,
        })
        .collect()
    }

    #[test]
    fn commits_index_last_and_verifies_bytes() {
        let root = create_test_root("transaction-commit");
        let written = execute_transaction(
            &root,
            &"a".repeat(64),
            "working-copy-save",
            "2026-01-01T00:00:00Z",
            docs(),
            Some("workspace.forgeworkspace.json"),
            FaultPoint::None,
        )
        .unwrap();
        assert_eq!(written.last().unwrap(), "workspace.forgeworkspace.json");
        assert!(scan_recovery(&root).unwrap().is_empty());
        remove_test_root(&root);
    }

    #[test]
    fn classifies_and_completes_every_interruption_phase() {
        for fault in [
            FaultPoint::AfterJournalCreation,
            FaultPoint::AfterStagingOne,
            FaultPoint::AfterStagingAll,
            FaultPoint::DuringPromotion,
            FaultPoint::AfterSourcePromotionBeforeIndex,
            FaultPoint::AfterIndexBeforeCleanup,
        ] {
            let root = create_test_root(&format!("transaction-{fault:?}"));
            let result = execute_transaction(
                &root,
                &"b".repeat(64),
                "working-copy-save",
                "2026-01-01T00:00:00Z",
                docs(),
                Some("workspace.forgeworkspace.json"),
                fault,
            );
            assert!(result.is_err());
            let recovery = scan_recovery(&root).unwrap();
            assert_eq!(recovery.len(), 1);
            assert_ne!(recovery[0].classification, "manual-conflict");
            let action = if recovery[0].classification == "safe-to-complete" {
                "complete"
            } else {
                "roll-back"
            };
            repair_transaction(&root, &recovery[0].transaction_id, action).unwrap();
            assert!(scan_recovery(&root).unwrap().is_empty());
            remove_test_root(&root);
        }
    }

    #[test]
    fn external_change_is_a_manual_conflict() {
        let root = create_test_root("transaction-conflict");
        let _ = execute_transaction(
            &root,
            &"c".repeat(64),
            "working-copy-save",
            "2026-01-01T00:00:00Z",
            docs(),
            Some("workspace.forgeworkspace.json"),
            FaultPoint::AfterStagingAll,
        );
        fs::create_dir_all(root.join("source")).unwrap();
        fs::write(root.join("source/a.json"), b"external").unwrap();
        let recovery = scan_recovery(&root).unwrap();
        assert_eq!(recovery[0].classification, "manual-conflict");
        assert!(repair_transaction(&root, &recovery[0].transaction_id, "complete").is_err());
        remove_test_root(&root);
    }
}
