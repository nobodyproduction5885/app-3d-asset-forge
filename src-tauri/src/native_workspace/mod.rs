mod cache;
pub mod model;
mod path_safety;
mod portable;
mod transaction;

use cache::CacheRuntime;
use fs2::FileExt;
use model::*;
use path_safety::{
    canonical_workspace_root, ensure_existing_workspace_tree_safe, resolve_under,
    validate_case_insensitive_unique, validate_new_workspace_root,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap};
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use transaction::{
    execute_transaction, read_file_hash, repair_transaction, scan_recovery, FaultPoint,
    PendingDocument,
};

const WORKSPACE_INDEX_PATH: &str = "workspace.forgeworkspace.json";
const SOURCE_INVENTORY_PATH: &str = "source/inventory.json";
const SOURCE_ROOT_IDENTITY_PATH: &str = "source/root-identity.json";
const REVISION_REFS_PATH: &str = "revisions/refs.json";
const CACHE_INDEX_PATH: &str = ".assetforge/cache/index.json";
const DEFAULT_CACHE_LIMIT_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_CANONICAL_DOCUMENT_BYTES: u64 = 64 * 1024 * 1024;
const SHA256_LENGTH: usize = 64;

static SESSION_COUNTER: AtomicU64 = AtomicU64::new(1);

pub type WorkspaceResult<T> = Result<T, WorkspaceError>;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceError {
    pub code: String,
    pub message: String,
    pub recoverable: bool,
    pub path: Option<String>,
}

impl WorkspaceError {
    pub fn new(
        code: impl Into<String>,
        message: impl Into<String>,
        recoverable: bool,
        path: Option<String>,
    ) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            recoverable,
            path,
        }
    }

    pub fn path(code: impl Into<String>, message: impl Into<String>, path: &str) -> Self {
        Self::new(code, message, false, Some(path.to_owned()))
    }

    pub fn io(code: impl Into<String>, path: &Path, error: std::io::Error) -> Self {
        Self::new(
            code,
            format!("{}: {error}", path.display()),
            error.kind() == std::io::ErrorKind::Interrupted,
            Some(path.display().to_string()),
        )
    }

    pub fn serialization(code: impl Into<String>, error: impl fmt::Display) -> Self {
        Self::new(code, error.to_string(), false, None)
    }
}

impl fmt::Display for WorkspaceError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for WorkspaceError {}

pub fn sha256_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

pub(crate) fn utc_now() -> String {
    let duration = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let seconds = duration.as_secs();
    let days = (seconds / 86_400) as i64;
    let second_of_day = seconds % 86_400;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let day_of_era = z - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let mut year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = month_prime + if month_prime < 10 { 3 } else { -9 };
    year += if month <= 2 { 1 } else { 0 };
    let hour = second_of_day / 3_600;
    let minute = second_of_day % 3_600 / 60;
    let second = second_of_day % 60;
    format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{:03}Z",
        duration.subsec_millis()
    )
}

fn assert_sha256(value: &str, label: &str) -> WorkspaceResult<()> {
    if value.len() != SHA256_LENGTH
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err(WorkspaceError::new(
            "INVALID_SHA256",
            format!("{label} must be a 64-character lowercase SHA-256."),
            false,
            None,
        ));
    }
    Ok(())
}

fn parse_document<T: DeserializeOwned>(
    document: &CanonicalDocument,
    expected_path: &str,
    expected_kind: &str,
) -> WorkspaceResult<T> {
    if document.path != expected_path || document.kind != expected_kind {
        return Err(WorkspaceError::path(
            "DOCUMENT_IDENTITY_MISMATCH",
            format!("Expected {expected_kind} at {expected_path}."),
            &document.path,
        ));
    }
    validate_document(document)?;
    serde_json::from_str(&document.canonical_json)
        .map_err(|error| WorkspaceError::serialization("DOCUMENT_SCHEMA_REJECTED", error))
}

fn validate_document(document: &CanonicalDocument) -> WorkspaceResult<()> {
    path_safety::validate_portable_relative(&document.path)?;
    assert_sha256(&document.sha256, "Document checksum")?;
    let bytes = document.canonical_json.as_bytes();
    if bytes.len() as u64 != document.byte_length {
        return Err(WorkspaceError::path(
            "DOCUMENT_LENGTH_MISMATCH",
            "Canonical document byte length differs from its inventory.",
            &document.path,
        ));
    }
    if document.byte_length > MAX_CANONICAL_DOCUMENT_BYTES {
        return Err(WorkspaceError::path(
            "DOCUMENT_TOO_LARGE",
            "Canonical JSON document exceeds the 64 MiB bound.",
            &document.path,
        ));
    }
    if sha256_bytes(bytes) != document.sha256 {
        return Err(WorkspaceError::path(
            "DOCUMENT_HASH_MISMATCH",
            "Canonical document bytes differ from their SHA-256.",
            &document.path,
        ));
    }
    let _: Value = serde_json::from_str(&document.canonical_json)
        .map_err(|error| WorkspaceError::serialization("DOCUMENT_JSON_REJECTED", error))?;
    Ok(())
}

fn validate_build_binding(binding: &BuildBinding) -> WorkspaceResult<()> {
    if binding.schema_version != "1.0"
        || !matches!(binding.record_kind.as_str(), "build" | "publication")
    {
        return Err(WorkspaceError::new(
            "BUILD_BINDING_VERSION_UNSUPPORTED",
            "Build/publication binding schema or kind is unsupported.",
            false,
            None,
        ));
    }
    for value in [
        &binding.workspace_id,
        &binding.revision_id,
        &binding.source_root_hash,
        &binding.cache_key,
        &binding.recipe_checksum,
        &binding.manifest_checksum,
        &binding.package_checksum,
    ] {
        assert_sha256(value, "Build binding identity")?;
    }
    let mut dependency_keys = BTreeSet::new();
    let mut prior_dependency: Option<&str> = None;
    for dependency in &binding.dependency_keys {
        assert_sha256(dependency, "Build dependency key")?;
        if !dependency_keys.insert(dependency.as_str()) {
            return Err(WorkspaceError::new(
                "BUILD_DEPENDENCY_DUPLICATE",
                "Build dependency keys must be unique.",
                false,
                None,
            ));
        }
        if prior_dependency.is_some_and(|prior| prior >= dependency.as_str()) {
            return Err(WorkspaceError::new(
                "BUILD_DEPENDENCY_ORDER_INVALID",
                "Build dependency keys must be strictly sorted.",
                false,
                None,
            ));
        }
        prior_dependency = Some(dependency);
    }
    for (label, value) in [
        ("build ID", &binding.build_id),
        ("target", &binding.target),
        ("quality", &binding.quality),
    ] {
        if value.trim().is_empty() || value.len() > 256 {
            return Err(WorkspaceError::new(
                "BUILD_BINDING_TEXT_INVALID",
                format!("Build binding {label} must contain 1-256 characters."),
                false,
                None,
            ));
        }
    }
    path_safety::validate_portable_relative(&format!("builds/records/{}.json", binding.build_id))?;
    if !matches!(binding.technical_eligibility.as_str(), "passed" | "blocked")
        || !matches!(
            binding.human_approval.as_str(),
            "pending-human-review" | "approved" | "rejected"
        )
        || !matches!(
            binding.engine_acceptance.as_str(),
            "pending" | "accepted" | "rejected"
        )
        || !matches!(
            binding.project_acceptance.as_str(),
            "pending" | "accepted" | "rejected"
        )
    {
        return Err(WorkspaceError::new(
            "BUILD_ACCEPTANCE_INVALID",
            "Build acceptance fields contain an unsupported value.",
            false,
            None,
        ));
    }
    if binding.created_at.len() < 20
        || !binding.created_at.ends_with('Z')
        || binding.created_at.as_bytes().get(10) != Some(&b'T')
    {
        return Err(WorkspaceError::new(
            "BUILD_TIMESTAMP_INVALID",
            "Build createdAt must be an ISO-8601 UTC timestamp.",
            false,
            None,
        ));
    }
    Ok(())
}

fn valid_portable_name(value: &str, allow_spaces: bool) -> bool {
    let mut characters = value.chars();
    characters
        .next()
        .is_some_and(|character| character.is_ascii_alphanumeric())
        && value.len() <= 64
        && characters.all(|character| {
            character.is_ascii_alphanumeric()
                || matches!(character, '.' | '_' | '-')
                || (allow_spaces && character == ' ')
        })
}

fn validate_version_set(versions: &VersionSet) -> WorkspaceResult<()> {
    if versions.workspace_format != "1.0.0"
        || versions.canonical_json != "asset-forge-canonical-json-v1"
        || versions.cache_key_contract != "1.0.0"
    {
        return Err(WorkspaceError::new(
            "REVISION_VERSION_UNSUPPORTED",
            "Revision canonical/workspace/cache contract versions are unsupported.",
            false,
            None,
        ));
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
        if value.is_empty() || value.len() > 512 {
            return Err(WorkspaceError::new(
                "REVISION_VERSION_INVALID",
                "Revision version fields must contain 1-512 characters.",
                false,
                None,
            ));
        }
    }
    Ok(())
}

fn validate_content_objects(
    entries: &[ContentObject],
    schema_version: &str,
) -> WorkspaceResult<()> {
    if !(4..=10_000).contains(&entries.len()) {
        return Err(WorkspaceError::new(
            "SOURCE_INVENTORY_COUNT_INVALID",
            "Native source inventories require 4-10000 entries.",
            false,
            None,
        ));
    }
    validate_case_insensitive_unique(entries.iter().map(|entry| entry.source_path.as_str()))?;
    validate_case_insensitive_unique(entries.iter().map(|entry| entry.object_path.as_str()))?;
    let mut previous: Option<&str> = None;
    for entry in entries {
        path_safety::validate_portable_relative(&entry.source_path)?;
        path_safety::validate_portable_relative(&entry.object_path)?;
        if previous.is_some_and(|prior| prior >= entry.source_path.as_str()) {
            return Err(WorkspaceError::new(
                "SOURCE_ORDER_REJECTED",
                "Source inventory entries must be strictly ordered by portable path.",
                false,
                None,
            ));
        }
        previous = Some(&entry.source_path);
        if !matches!(
            entry.kind.as_str(),
            "family" | "catalog" | "preferences" | "project-settings" | "feedback"
        ) && !(schema_version == "2.0" && entry.kind == "collection")
        {
            return Err(WorkspaceError::path(
                "SOURCE_KIND_UNSUPPORTED",
                "Source inventory contains an unsupported document kind.",
                &entry.source_path,
            ));
        }
        assert_sha256(&entry.sha256, "Source object checksum")?;
        if !(2..=MAX_CANONICAL_DOCUMENT_BYTES).contains(&entry.byte_length) {
            return Err(WorkspaceError::path(
                "SOURCE_OBJECT_SIZE_INVALID",
                "Source object byte length is outside the canonical document bound.",
                &entry.source_path,
            ));
        }
        let expected_object = format!(
            "revisions/objects/sha256/{}/{}.json",
            &entry.sha256[..2],
            entry.sha256
        );
        if entry.object_path != expected_object {
            return Err(WorkspaceError::path(
                "CONTENT_OBJECT_PATH_MISMATCH",
                "Content object path does not derive from its SHA-256.",
                &entry.object_path,
            ));
        }
    }
    Ok(())
}

fn validate_revision_contract(revision: &RevisionRecord) -> WorkspaceResult<()> {
    if !matches!(revision.schema_version.as_str(), "1.0" | "2.0")
        || revision.identity_canonical_sha256 != revision.revision_id
    {
        return Err(WorkspaceError::new(
            "REVISION_VERSION_UNSUPPORTED",
            "Revision schema or canonical identity field is unsupported.",
            false,
            None,
        ));
    }
    assert_sha256(&revision.revision_id, "Revision ID")?;
    assert_sha256(&revision.source_root_hash, "Revision source-root hash")?;
    if revision.parent_revision_ids.len() > 8 {
        return Err(WorkspaceError::new(
            "REVISION_PARENT_LIMIT",
            "Revision parent count exceeds eight.",
            false,
            None,
        ));
    }
    let mut parents = BTreeSet::new();
    for parent in &revision.parent_revision_ids {
        assert_sha256(parent, "Parent revision ID")?;
        if !parents.insert(parent) {
            return Err(WorkspaceError::new(
                "REVISION_PARENT_DUPLICATE",
                "Revision parents must be unique.",
                false,
                None,
            ));
        }
    }
    if revision.parent_revision_ids.contains(&revision.revision_id) {
        return Err(WorkspaceError::new(
            "REVISION_SELF_PARENT",
            "A revision cannot parent itself.",
            false,
            None,
        ));
    }
    if !valid_portable_name(&revision.active_line, false)
        || revision.reason.is_empty()
        || revision.reason.len() > 512
    {
        return Err(WorkspaceError::new(
            "REVISION_TEXT_INVALID",
            "Revision active line or reason is invalid.",
            false,
            None,
        ));
    }
    if revision.created_at.len() < 20
        || !revision.created_at.ends_with('Z')
        || revision.created_at.as_bytes().get(10) != Some(&b'T')
    {
        return Err(WorkspaceError::new(
            "REVISION_TIMESTAMP_INVALID",
            "Revision createdAt must be an ISO-8601 UTC timestamp.",
            false,
            None,
        ));
    }
    validate_content_objects(&revision.content_objects, &revision.schema_version)?;
    validate_version_set(&revision.versions)?;
    if revision.labels.len() > 32
        || revision
            .labels
            .iter()
            .any(|label| !valid_portable_name(label, true))
        || revision.labels.iter().collect::<BTreeSet<_>>().len() != revision.labels.len()
    {
        return Err(WorkspaceError::new(
            "REVISION_LABEL_INVALID",
            "Revision labels must be unique portable names.",
            false,
            None,
        ));
    }
    if !matches!(
        revision.author_kind.as_str(),
        "user" | "migration" | "system-pre-build" | "restore" | "fork"
    ) {
        return Err(WorkspaceError::new(
            "REVISION_AUTHOR_UNSUPPORTED",
            "Revision author kind is unsupported.",
            false,
            None,
        ));
    }
    if (revision.author_kind == "migration") != revision.migration.is_some()
        || (revision.author_kind == "restore") != revision.restored_from_revision_id.is_some()
        || (revision.author_kind == "fork") != revision.forked_from.is_some()
    {
        return Err(WorkspaceError::new(
            "REVISION_PROVENANCE_MISMATCH",
            "Revision author kind and provenance fields disagree.",
            false,
            None,
        ));
    }
    if let Some(restored) = &revision.restored_from_revision_id {
        assert_sha256(restored, "Restored revision ID")?;
    }
    if let Some(forked) = &revision.forked_from {
        assert_sha256(&forked.workspace_id, "Fork source workspace ID")?;
        assert_sha256(&forked.revision_id, "Fork source revision ID")?;
    }
    if let Some(migration) = &revision.migration {
        let supported_browser_version = migration.legacy_schema_version == 1
            || (revision.schema_version == "2.0" && migration.legacy_schema_version == 2);
        if !supported_browser_version || !migration.browser_recovery_retained {
            return Err(WorkspaceError::new(
                "MIGRATION_PROVENANCE_INVALID",
                "Migration provenance must retain recovery for a compatible browser schema version.",
                false,
                None,
            ));
        }
        assert_sha256(&migration.legacy_source_hash, "Legacy browser source hash")?;
    }
    Ok(())
}

fn verify_stored_revision_identity(revision: &RevisionRecord) -> WorkspaceResult<()> {
    validate_revision_contract(revision)?;
    let identity = RevisionIdentity {
        schema_version: revision.schema_version.clone(),
        parent_revision_ids: revision.parent_revision_ids.clone(),
        active_line: revision.active_line.clone(),
        source_root_hash: revision.source_root_hash.clone(),
        content_objects: revision.content_objects.clone(),
        author_kind: revision.author_kind.clone(),
        reason: revision.reason.clone(),
        versions: revision.versions.clone(),
        labels: revision.labels.clone(),
        restored_from_revision_id: revision.restored_from_revision_id.clone(),
        forked_from: revision.forked_from.clone(),
        migration: revision.migration.clone(),
    };
    let value = serde_json::to_value(identity).map_err(|error| {
        WorkspaceError::serialization("REVISION_IDENTITY_SERIALIZE_FAILED", error)
    })?;
    let mut canonical = String::new();
    cache::canonical_json(&value, &mut canonical)?;
    if sha256_bytes(canonical.as_bytes()) != revision.revision_id {
        return Err(WorkspaceError::new(
            "REVISION_IDENTITY_MISMATCH",
            "Stored revision ID does not match its reconstructed canonical identity.",
            false,
            None,
        ));
    }
    Ok(())
}

fn pending(document: &CanonicalDocument) -> PendingDocument {
    PendingDocument {
        path: document.path.clone(),
        bytes: document.canonical_json.as_bytes().to_vec(),
        intended_sha256: document.sha256.clone(),
    }
}

fn validate_source_documents(
    source_documents: &[CanonicalDocument],
    inventory_document: &CanonicalDocument,
    source_identity_canonical_json: &str,
) -> WorkspaceResult<SourceInventory> {
    let inventory: SourceInventory = parse_document(
        inventory_document,
        SOURCE_INVENTORY_PATH,
        "source-inventory",
    )?;
    if !matches!(inventory.schema_version.as_str(), "1.0" | "2.0")
        || inventory.canonicalization != "asset-forge-canonical-json-v1"
    {
        return Err(WorkspaceError::new(
            "UNSUPPORTED_SOURCE_INVENTORY",
            "Only native source inventory 1.0 or 2.0 with canonical JSON v1 is accepted.",
            false,
            None,
        ));
    }
    assert_sha256(&inventory.source_root_hash, "Source root hash")?;
    validate_content_objects(&inventory.entries, &inventory.schema_version)?;
    if sha256_bytes(source_identity_canonical_json.as_bytes()) != inventory.source_root_hash {
        return Err(WorkspaceError::new(
            "SOURCE_ROOT_HASH_MISMATCH",
            "Source-root identity bytes do not match the inventory sourceRootHash.",
            false,
            None,
        ));
    }
    let identity: SourceRootIdentity = serde_json::from_str(source_identity_canonical_json)
        .map_err(|error| WorkspaceError::serialization("SOURCE_ROOT_IDENTITY_REJECTED", error))?;
    if identity.schema_version != inventory.schema_version
        || identity.canonicalization != "asset-forge-canonical-json-v1"
        || identity.entries != inventory.entries
    {
        return Err(WorkspaceError::new(
            "SOURCE_ROOT_RELATIONSHIP_MISMATCH",
            "Source-root identity does not exactly match the source inventory.",
            false,
            None,
        ));
    }
    validate_case_insensitive_unique(
        source_documents
            .iter()
            .map(|document| document.path.as_str()),
    )?;
    if source_documents.len() != inventory.entries.len() {
        return Err(WorkspaceError::new(
            "SOURCE_DOCUMENT_COUNT_MISMATCH",
            "Source document count differs from the source inventory.",
            false,
            None,
        ));
    }
    let mut previous: Option<&str> = None;
    for entry in &inventory.entries {
        if previous.is_some_and(|prior| prior >= entry.source_path.as_str()) {
            return Err(WorkspaceError::new(
                "SOURCE_ORDER_REJECTED",
                "Source inventory entries must be strictly ordered by portable path.",
                false,
                None,
            ));
        }
        previous = Some(&entry.source_path);
        assert_sha256(&entry.sha256, "Source object checksum")?;
        let expected_object = format!(
            "revisions/objects/sha256/{}/{}.json",
            &entry.sha256[..2],
            entry.sha256
        );
        if entry.object_path != expected_object {
            return Err(WorkspaceError::path(
                "CONTENT_OBJECT_PATH_MISMATCH",
                "Content object path does not derive from its SHA-256.",
                &entry.object_path,
            ));
        }
        let document = source_documents
            .iter()
            .find(|document| document.path == entry.source_path)
            .ok_or_else(|| {
                WorkspaceError::path(
                    "SOURCE_DOCUMENT_MISSING",
                    "Source inventory entry has no matching canonical document.",
                    &entry.source_path,
                )
            })?;
        validate_document(document)?;
        if document.sha256 != entry.sha256
            || document.byte_length != entry.byte_length
            || document.kind != entry.kind
        {
            return Err(WorkspaceError::path(
                "SOURCE_DOCUMENT_IDENTITY_MISMATCH",
                "Source document hash, length, or kind differs from its inventory.",
                &entry.source_path,
            ));
        }
    }
    Ok(inventory)
}

fn validate_revision(
    revision_document: &CanonicalDocument,
    identity_canonical_json: &str,
    inventory: &SourceInventory,
) -> WorkspaceResult<RevisionRecord> {
    validate_document(revision_document)?;
    let revision: RevisionRecord = serde_json::from_str(&revision_document.canonical_json)
        .map_err(|error| WorkspaceError::serialization("REVISION_SCHEMA_REJECTED", error))?;
    validate_revision_contract(&revision)?;
    let expected_path = format!("revisions/records/{}.json", revision.revision_id);
    if revision_document.path != expected_path || revision_document.kind != "revision-record" {
        return Err(WorkspaceError::path(
            "REVISION_PATH_MISMATCH",
            "Revision record path must derive from its full revision ID.",
            &revision_document.path,
        ));
    }
    assert_sha256(&revision.revision_id, "Revision ID")?;
    let identity_hash = sha256_bytes(identity_canonical_json.as_bytes());
    if revision.revision_id != identity_hash || revision.identity_canonical_sha256 != identity_hash
    {
        return Err(WorkspaceError::new(
            "REVISION_IDENTITY_MISMATCH",
            "Revision ID does not match the exact supplied canonical identity bytes.",
            false,
            None,
        ));
    }
    let identity: RevisionIdentity = serde_json::from_str(identity_canonical_json)
        .map_err(|error| WorkspaceError::serialization("REVISION_IDENTITY_REJECTED", error))?;
    if identity.schema_version != revision.schema_version
        || revision.schema_version != inventory.schema_version
        || identity.parent_revision_ids != revision.parent_revision_ids
        || identity.active_line != revision.active_line
        || identity.source_root_hash != revision.source_root_hash
        || identity.content_objects != revision.content_objects
        || identity.author_kind != revision.author_kind
        || identity.reason != revision.reason
        || identity.versions != revision.versions
        || identity.labels != revision.labels
        || identity.restored_from_revision_id != revision.restored_from_revision_id
        || identity.forked_from != revision.forked_from
        || identity.migration != revision.migration
    {
        return Err(WorkspaceError::new(
            "REVISION_IDENTITY_RELATIONSHIP_MISMATCH",
            "Revision fields differ from the exact supplied canonical identity.",
            false,
            None,
        ));
    }
    if revision.source_root_hash != inventory.source_root_hash
        || revision.content_objects != inventory.entries
    {
        return Err(WorkspaceError::new(
            "REVISION_SOURCE_MISMATCH",
            "Revision source root or content objects differ from the working source inventory.",
            false,
            None,
        ));
    }
    if revision.parent_revision_ids.contains(&revision.revision_id) {
        return Err(WorkspaceError::new(
            "REVISION_SELF_PARENT",
            "A revision cannot parent itself.",
            false,
            None,
        ));
    }
    Ok(revision)
}

fn validate_refs(
    refs_document: &CanonicalDocument,
    expected_line: &str,
    expected_head: Option<&str>,
) -> WorkspaceResult<RevisionRefs> {
    let refs: RevisionRefs = parse_document(refs_document, REVISION_REFS_PATH, "revision-refs")?;
    if refs.schema_version != "1.0" || refs.active_line != expected_line {
        return Err(WorkspaceError::new(
            "REVISION_REFS_MISMATCH",
            "Revision refs version or active line differs from the workspace index.",
            false,
            None,
        ));
    }
    if !valid_portable_name(&refs.active_line, false)
        || refs.lines.is_empty()
        || refs.lines.len() > 256
        || refs.labels.len() > 1024
    {
        return Err(WorkspaceError::new(
            "REVISION_REFS_SHAPE_INVALID",
            "Revision refs line/label counts or active line are invalid.",
            false,
            None,
        ));
    }
    let mut names = BTreeSet::new();
    for line in &refs.lines {
        if !valid_portable_name(&line.name, false) {
            return Err(WorkspaceError::new(
                "REVISION_LINE_INVALID",
                "Named revision line is not portable.",
                false,
                None,
            ));
        }
        if let Some(head) = &line.head_revision_id {
            assert_sha256(head, "Named line head")?;
        }
        if !names.insert(line.name.to_ascii_lowercase()) {
            return Err(WorkspaceError::new(
                "REVISION_LINE_COLLISION",
                "Named lines collide case-insensitively.",
                false,
                None,
            ));
        }
    }
    let active = refs
        .lines
        .iter()
        .find(|line| line.name == refs.active_line)
        .ok_or_else(|| {
            WorkspaceError::new(
                "ACTIVE_REVISION_LINE_MISSING",
                "Active named line is missing.",
                false,
                None,
            )
        })?;
    if active.head_revision_id.as_deref() != expected_head {
        return Err(WorkspaceError::new(
            "REVISION_HEAD_MISMATCH",
            "Active line head differs from the workspace index.",
            false,
            None,
        ));
    }
    let mut labels = BTreeSet::new();
    for label in &refs.labels {
        if !valid_portable_name(&label.label, true) {
            return Err(WorkspaceError::new(
                "REVISION_LABEL_INVALID",
                "Revision label is not portable.",
                false,
                None,
            ));
        }
        assert_sha256(&label.revision_id, "Revision label target")?;
        if !labels.insert(label.label.to_ascii_lowercase()) {
            return Err(WorkspaceError::new(
                "REVISION_LABEL_COLLISION",
                "Revision labels collide case-insensitively.",
                false,
                None,
            ));
        }
    }
    Ok(refs)
}

struct WorkspaceSession {
    root: PathBuf,
    access: String,
    lock_file: Option<File>,
}

pub struct WorkspaceManager {
    sessions: HashMap<String, WorkspaceSession>,
    recent_file: PathBuf,
    cache: CacheRuntime,
}

impl WorkspaceManager {
    pub fn new(recent_file: PathBuf) -> Self {
        Self {
            sessions: HashMap::new(),
            recent_file,
            cache: CacheRuntime::default(),
        }
    }

    fn session(&self, session_id: &str) -> WorkspaceResult<&WorkspaceSession> {
        self.sessions.get(session_id).ok_or_else(|| {
            WorkspaceError::new(
                "WORKSPACE_SESSION_NOT_FOUND",
                "Workspace session is closed or unknown.",
                true,
                None,
            )
        })
    }

    fn writer_session(&self, session_id: &str) -> WorkspaceResult<&WorkspaceSession> {
        let session = self.session(session_id)?;
        if session.access != "writer" {
            return Err(WorkspaceError::new(
                "WORKSPACE_READ_ONLY",
                "The workspace session is read-only.",
                true,
                None,
            ));
        }
        if !scan_recovery(&session.root)?.is_empty() {
            return Err(WorkspaceError::new(
                "RECOVERY_REQUIRED",
                "Resolve interrupted transactions before mutating the workspace.",
                true,
                None,
            ));
        }
        Ok(session)
    }

    pub fn create(
        &mut self,
        request: WorkspaceCreateRequest,
    ) -> WorkspaceResult<WorkspaceOpenSnapshot> {
        let requested_root = PathBuf::from(&request.root_path);
        validate_new_workspace_root(&requested_root)?;
        let index: WorkspaceIndex = parse_document(
            &request.index_document,
            WORKSPACE_INDEX_PATH,
            "workspace-index",
        )?;
        validate_workspace_index(&index)?;
        let inventory = validate_source_documents(
            &request.source_documents,
            &request.inventory_document,
            &request.source_root_identity_canonical_json,
        )?;
        let revision = validate_revision(
            &request.initial_revision_document,
            &request.revision_identity_canonical_json,
            &inventory,
        )?;
        if !revision.parent_revision_ids.is_empty() {
            return Err(WorkspaceError::new(
                "INITIAL_REVISION_HAS_PARENT",
                "A newly created workspace revision cannot have a parent.",
                false,
                None,
            ));
        }
        validate_workspace_schema_boundary(&index, None, &inventory.schema_version)?;
        if index.source_root_hash != inventory.source_root_hash
            || index.head_revision_id.as_deref() != Some(revision.revision_id.as_str())
        {
            return Err(WorkspaceError::new(
                "WORKSPACE_SOURCE_RELATIONSHIP_MISMATCH",
                "Workspace index, source inventory, and initial revision differ.",
                false,
                None,
            ));
        }
        let _refs = validate_refs(
            &request.refs_document,
            &index.active_line,
            index.head_revision_id.as_deref(),
        )?;
        if let Some(marker) = &request.browser_migration_marker {
            if revision.author_kind != "migration"
                || revision.migration.as_ref() != Some(marker)
                || !marker.browser_recovery_retained
            {
                return Err(WorkspaceError::new(
                    "MIGRATION_PROVENANCE_MISMATCH",
                    "Browser migration marker and initial revision provenance differ.",
                    false,
                    None,
                ));
            }
        } else if revision.author_kind == "migration" || revision.migration.is_some() {
            return Err(WorkspaceError::new(
                "MIGRATION_PROVENANCE_MISSING",
                "Migration revision requires an explicit retained-browser marker.",
                false,
                None,
            ));
        }

        fs::create_dir(&requested_root).map_err(|error| {
            WorkspaceError::io("WORKSPACE_CREATE_FAILED", &requested_root, error)
        })?;
        create_layout_directories(&requested_root)?;
        let root = canonical_workspace_root(&requested_root)?;
        let (lock_file, access) = acquire_writer_lock(&root, false)?;
        if access != "writer" {
            return Err(WorkspaceError::new(
                "WORKSPACE_LOCK_FAILED",
                "A newly created workspace must acquire its writer lock.",
                false,
                None,
            ));
        }
        write_lock_metadata(&root, &index.workspace_id)?;

        let cache_index = CacheIndex {
            schema_version: "1.0".into(),
            configured_limit_bytes: DEFAULT_CACHE_LIMIT_BYTES,
            entries: Vec::new(),
        };
        let cache_bytes = serde_json::to_vec_pretty(&cache_index).map_err(|error| {
            WorkspaceError::serialization("CACHE_INDEX_SERIALIZE_FAILED", error)
        })?;
        let mut documents = vec![
            pending(&request.index_document),
            pending(&request.inventory_document),
            PendingDocument {
                path: SOURCE_ROOT_IDENTITY_PATH.into(),
                intended_sha256: inventory.source_root_hash.clone(),
                bytes: request
                    .source_root_identity_canonical_json
                    .as_bytes()
                    .to_vec(),
            },
            pending(&request.refs_document),
            pending(&request.initial_revision_document),
            PendingDocument {
                path: CACHE_INDEX_PATH.into(),
                intended_sha256: sha256_bytes(&cache_bytes),
                bytes: cache_bytes,
            },
        ];
        for document in &request.source_documents {
            documents.push(pending(document));
            let entry = inventory
                .entries
                .iter()
                .find(|entry| entry.source_path == document.path)
                .expect("validated source inventory");
            documents.push(PendingDocument {
                path: entry.object_path.clone(),
                bytes: document.canonical_json.as_bytes().to_vec(),
                intended_sha256: document.sha256.clone(),
            });
        }
        let written = execute_transaction(
            &root,
            &index.workspace_id,
            "create",
            &index.created_at,
            documents,
            Some(WORKSPACE_INDEX_PATH),
            FaultPoint::None,
        )?;
        if written.is_empty() {
            return Err(WorkspaceError::new(
                "WORKSPACE_CREATE_NO_WRITE",
                "New workspace transaction unexpectedly wrote no files.",
                false,
                None,
            ));
        }
        if let Some(marker) = &request.browser_migration_marker {
            let marker_path = resolve_under(&root, ".assetforge/migration.json")?;
            write_json_file(&marker_path, marker)?;
        }

        let session_id = create_session_id(&root, &index.workspace_id);
        self.sessions.insert(
            session_id.clone(),
            WorkspaceSession {
                root: root.clone(),
                access: access.clone(),
                lock_file,
            },
        );
        if access == "writer" {
            write_session_metadata(&root, &session_id)?;
        }
        self.record_recent(&root, &index)?;
        self.snapshot(&session_id, None)
    }

    pub fn open(
        &mut self,
        request: WorkspaceOpenRequest,
    ) -> WorkspaceResult<WorkspaceOpenSnapshot> {
        let root = canonical_workspace_root(Path::new(&request.root_path))?;
        ensure_existing_workspace_tree_safe(&root)?;
        let index = read_workspace_index(&root)?;
        validate_workspace_index(&index)?;
        let verification = verify_workspace(&root)?;
        if verification.status == "corrupt" {
            return Err(verification.errors.into_iter().next().unwrap_or_else(|| {
                WorkspaceError::new(
                    "WORKSPACE_CORRUPT",
                    "Workspace verification failed before the workspace could be opened.",
                    false,
                    Some(root.display().to_string()),
                )
            }));
        }

        let already_open = self.sessions.values().any(|session| session.root == root);
        let (lock_file, access) = if already_open {
            if request.allow_read_only {
                (None, "read-only".to_owned())
            } else {
                return Err(WorkspaceError::new(
                    "WORKSPACE_LOCKED",
                    "This process already has the workspace open.",
                    true,
                    Some(root.display().to_string()),
                ));
            }
        } else {
            acquire_writer_lock(&root, request.allow_read_only)?
        };
        if access == "writer" {
            write_lock_metadata(&root, &index.workspace_id)?;
        }
        let session_id = create_session_id(&root, &index.workspace_id);
        self.sessions.insert(
            session_id.clone(),
            WorkspaceSession {
                root: root.clone(),
                access: access.clone(),
                lock_file,
            },
        );
        if access == "writer" {
            write_session_metadata(&root, &session_id)?;
        }
        self.record_recent(&root, &index)?;
        self.snapshot(&session_id, None)
    }

    pub fn read(&self, request: WorkspaceReadRequest) -> WorkspaceResult<WorkspaceOpenSnapshot> {
        self.snapshot(&request.session_id, request.revision_id.as_deref())
    }

    fn snapshot(
        &self,
        session_id: &str,
        revision_id: Option<&str>,
    ) -> WorkspaceResult<WorkspaceOpenSnapshot> {
        let session = self.session(session_id)?;
        let root = &session.root;
        let mut index = read_workspace_index(root)?;
        let index_sha256 = read_file_hash(&resolve_under(root, WORKSPACE_INDEX_PATH)?)?;
        let refs = read_json::<RevisionRefs>(&resolve_under(root, REVISION_REFS_PATH)?)?;
        let revisions = read_revision_records(root)?;
        let inventory = if let Some(revision_id) = revision_id {
            let revision = revisions
                .iter()
                .find(|revision| revision.revision_id == revision_id)
                .ok_or_else(|| {
                    WorkspaceError::new(
                        "REVISION_NOT_FOUND",
                        format!("Revision {revision_id} does not exist."),
                        true,
                        None,
                    )
                })?;
            index.source_root_hash = revision.source_root_hash.clone();
            index.head_revision_id = Some(revision.revision_id.clone());
            SourceInventory {
                schema_version: revision.schema_version.clone(),
                canonicalization: "asset-forge-canonical-json-v1".into(),
                source_root_hash: revision.source_root_hash.clone(),
                entries: revision.content_objects.clone(),
            }
        } else {
            read_json::<SourceInventory>(&resolve_under(root, SOURCE_INVENTORY_PATH)?)?
        };
        let documents = read_source_documents(root, &inventory, revision_id.is_some())?;
        let build_records = read_build_records(root, &revisions, revision_id)?;
        Ok(WorkspaceOpenSnapshot {
            schema_version: "1.0".into(),
            backend_kind: "native".into(),
            session_id: session_id.into(),
            workspace_root_display: Some(root.display().to_string()),
            access: session.access.clone(),
            index,
            index_sha256,
            inventory,
            refs,
            documents,
            build_records,
            revisions,
            recovery: scan_recovery(root)?,
        })
    }

    pub fn save_working_copy(
        &mut self,
        request: SaveWorkingCopyRequest,
    ) -> WorkspaceResult<WorkspaceMutationResult> {
        let session = self.writer_session(&request.session_id)?;
        let root = session.root.clone();
        verify_index_compare_and_swap(&root, &request.expected_index_sha256)?;
        let current_index = read_workspace_index(&root)?;
        let next_index: WorkspaceIndex = parse_document(
            &request.index_document,
            WORKSPACE_INDEX_PATH,
            "workspace-index",
        )?;
        validate_workspace_index(&next_index)?;
        if next_index.workspace_id != current_index.workspace_id
            || next_index.head_revision_id != current_index.head_revision_id
            || next_index.active_line != current_index.active_line
        {
            return Err(WorkspaceError::new(
                "WORKING_COPY_INDEX_MUTATION_REJECTED",
                "Working-copy save cannot change workspace, revision, or named-line identity.",
                false,
                None,
            ));
        }
        let inventory = validate_source_documents(
            &request.source_documents,
            &request.inventory_document,
            &request.source_root_identity_canonical_json,
        )?;
        validate_workspace_schema_boundary(
            &next_index,
            Some(&current_index),
            &inventory.schema_version,
        )?;
        if next_index.source_root_hash != inventory.source_root_hash {
            return Err(WorkspaceError::new(
                "WORKING_COPY_SOURCE_MISMATCH",
                "Workspace index source root differs from the intended working copy.",
                false,
                None,
            ));
        }
        let documents = mutation_documents(
            &request.source_documents,
            &request.inventory_document,
            &inventory,
            &request.source_root_identity_canonical_json,
            &request.index_document,
            None,
            None,
        );
        let written = execute_transaction(
            &root,
            &current_index.workspace_id,
            "working-copy-save",
            &next_index.updated_at,
            documents,
            Some(WORKSPACE_INDEX_PATH),
            FaultPoint::None,
        )?;
        mutation_result(&request.session_id, &root, &next_index, written)
    }

    pub fn checkpoint(
        &mut self,
        request: CheckpointRequest,
    ) -> WorkspaceResult<WorkspaceMutationResult> {
        self.checkpoint_internal(
            &request.session_id,
            &request.expected_index_sha256,
            &request.index_document,
            &request.inventory_document,
            &request.source_documents,
            &request.source_root_identity_canonical_json,
            &request.revision_document,
            &request.revision_identity_canonical_json,
            &request.refs_document,
            "checkpoint",
            None,
        )
    }

    pub fn restore_revision(
        &mut self,
        request: RestoreRevisionRequest,
    ) -> WorkspaceResult<WorkspaceMutationResult> {
        self.checkpoint_internal(
            &request.session_id,
            &request.expected_index_sha256,
            &request.index_document,
            &request.inventory_document,
            &request.source_documents,
            &request.source_root_identity_canonical_json,
            &request.revision_document,
            &request.revision_identity_canonical_json,
            &request.refs_document,
            "restore",
            Some(&request.source_revision_id),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn checkpoint_internal(
        &mut self,
        session_id: &str,
        expected_index_sha256: &str,
        index_document: &CanonicalDocument,
        inventory_document: &CanonicalDocument,
        source_documents: &[CanonicalDocument],
        source_root_identity_canonical_json: &str,
        revision_document: &CanonicalDocument,
        revision_identity_canonical_json: &str,
        refs_document: &CanonicalDocument,
        operation: &str,
        restored_from: Option<&str>,
    ) -> WorkspaceResult<WorkspaceMutationResult> {
        let session = self.writer_session(session_id)?;
        let root = session.root.clone();
        verify_index_compare_and_swap(&root, expected_index_sha256)?;
        let current_index = read_workspace_index(&root)?;
        let inventory = validate_source_documents(
            source_documents,
            inventory_document,
            source_root_identity_canonical_json,
        )?;
        let revision = validate_revision(
            revision_document,
            revision_identity_canonical_json,
            &inventory,
        )?;
        if revision.parent_revision_ids
            != current_index
                .head_revision_id
                .clone()
                .into_iter()
                .collect::<Vec<_>>()
        {
            return Err(WorkspaceError::new(
                "REVISION_PARENT_MISMATCH",
                "New revision must parent the current head without rewriting history.",
                false,
                None,
            ));
        }
        if operation == "restore" && revision.restored_from_revision_id.as_deref() != restored_from
        {
            return Err(WorkspaceError::new(
                "RESTORE_PROVENANCE_MISMATCH",
                "Restore revision must identify the historical source revision.",
                false,
                None,
            ));
        }
        if let Some(source_revision) = restored_from {
            let source_path =
                resolve_under(&root, &format!("revisions/records/{source_revision}.json"))?;
            if !source_path.exists() {
                return Err(WorkspaceError::path(
                    "RESTORE_SOURCE_MISSING",
                    "Restore source revision does not exist.",
                    source_revision,
                ));
            }
        }
        let next_index: WorkspaceIndex =
            parse_document(index_document, WORKSPACE_INDEX_PATH, "workspace-index")?;
        validate_workspace_index(&next_index)?;
        validate_workspace_schema_boundary(
            &next_index,
            Some(&current_index),
            &inventory.schema_version,
        )?;
        if next_index.workspace_id != current_index.workspace_id
            || next_index.head_revision_id.as_deref() != Some(revision.revision_id.as_str())
            || next_index.source_root_hash != revision.source_root_hash
            || next_index.active_line != revision.active_line
        {
            return Err(WorkspaceError::new(
                "CHECKPOINT_INDEX_MISMATCH",
                "Checkpoint index does not bind the new revision and source root.",
                false,
                None,
            ));
        }
        let _refs = validate_refs(
            refs_document,
            &next_index.active_line,
            next_index.head_revision_id.as_deref(),
        )?;
        let documents = mutation_documents(
            source_documents,
            inventory_document,
            &inventory,
            source_root_identity_canonical_json,
            index_document,
            Some(revision_document),
            Some(refs_document),
        );
        let written = execute_transaction(
            &root,
            &current_index.workspace_id,
            operation,
            &next_index.updated_at,
            documents,
            Some(WORKSPACE_INDEX_PATH),
            FaultPoint::None,
        )?;
        mutation_result(session_id, &root, &next_index, written)
    }

    pub fn update_revision_refs(
        &mut self,
        request: UpdateRevisionRefsRequest,
    ) -> WorkspaceResult<WorkspaceMutationResult> {
        let session = self.writer_session(&request.session_id)?;
        let root = session.root.clone();
        verify_index_compare_and_swap(&root, &request.expected_index_sha256)?;
        let current = read_workspace_index(&root)?;
        let next: WorkspaceIndex = parse_document(
            &request.index_document,
            WORKSPACE_INDEX_PATH,
            "workspace-index",
        )?;
        validate_workspace_index(&next)?;
        validate_workspace_schema_boundary(&next, Some(&current), &current.schema_version)?;
        if next.workspace_id != current.workspace_id
            || next.source_root_hash != current.source_root_hash
        {
            return Err(WorkspaceError::new(
                "REF_UPDATE_SOURCE_MUTATION_REJECTED",
                "Revision-ref update cannot change workspace or source identity.",
                false,
                None,
            ));
        }
        let _refs = validate_refs(
            &request.refs_document,
            &next.active_line,
            next.head_revision_id.as_deref(),
        )?;
        if let Some(head) = &next.head_revision_id {
            let head_path = resolve_under(&root, &format!("revisions/records/{head}.json"))?;
            if !head_path.exists() {
                return Err(WorkspaceError::path(
                    "REVISION_HEAD_MISSING",
                    "Revision-ref update points to a missing revision.",
                    head,
                ));
            }
        }
        let written = execute_transaction(
            &root,
            &current.workspace_id,
            "checkpoint",
            &next.updated_at,
            vec![
                pending(&request.refs_document),
                pending(&request.index_document),
            ],
            Some(WORKSPACE_INDEX_PATH),
            FaultPoint::None,
        )?;
        mutation_result(&request.session_id, &root, &next, written)
    }

    pub fn switch_revision_line(
        &mut self,
        request: SwitchRevisionLineRequest,
    ) -> WorkspaceResult<WorkspaceMutationResult> {
        let session = self.writer_session(&request.session_id)?;
        let root = session.root.clone();
        verify_index_compare_and_swap(&root, &request.expected_index_sha256)?;
        let current = read_workspace_index(&root)?;
        let next: WorkspaceIndex = parse_document(
            &request.index_document,
            WORKSPACE_INDEX_PATH,
            "workspace-index",
        )?;
        validate_workspace_index(&next)?;
        if next.workspace_id != current.workspace_id
            || next.created_at != current.created_at
            || next.workspace_name != current.workspace_name
        {
            return Err(WorkspaceError::new(
                "LINE_SWITCH_WORKSPACE_MUTATION_REJECTED",
                "Named-line switching cannot change workspace identity or metadata.",
                false,
                None,
            ));
        }
        let inventory = validate_source_documents(
            &request.source_documents,
            &request.inventory_document,
            &request.source_root_identity_canonical_json,
        )?;
        validate_workspace_schema_boundary(&next, Some(&current), &inventory.schema_version)?;
        if next.source_root_hash != inventory.source_root_hash {
            return Err(WorkspaceError::new(
                "LINE_SWITCH_SOURCE_MISMATCH",
                "Named-line source does not match the next workspace index.",
                false,
                None,
            ));
        }
        let _refs = validate_refs(
            &request.refs_document,
            &next.active_line,
            next.head_revision_id.as_deref(),
        )?;
        let head = next.head_revision_id.as_ref().ok_or_else(|| {
            WorkspaceError::new(
                "LINE_SWITCH_HEAD_MISSING",
                "A named line must point to an immutable revision.",
                false,
                None,
            )
        })?;
        let revision: RevisionRecord = read_json(&resolve_under(
            &root,
            &format!("revisions/records/{head}.json"),
        )?)?;
        if revision.source_root_hash != inventory.source_root_hash
            || revision.content_objects != inventory.entries
        {
            return Err(WorkspaceError::new(
                "LINE_SWITCH_REVISION_MISMATCH",
                "Named-line source does not exactly match its immutable head revision.",
                false,
                None,
            ));
        }
        let documents = mutation_documents(
            &request.source_documents,
            &request.inventory_document,
            &inventory,
            &request.source_root_identity_canonical_json,
            &request.index_document,
            None,
            Some(&request.refs_document),
        );
        let written = execute_transaction(
            &root,
            &current.workspace_id,
            "switch-line",
            &next.updated_at,
            documents,
            Some(WORKSPACE_INDEX_PATH),
            FaultPoint::None,
        )?;
        mutation_result(&request.session_id, &root, &next, written)
    }

    pub fn cache_lookup(
        &mut self,
        request: CacheLookupRequest,
    ) -> WorkspaceResult<CacheLookupResult> {
        let root = self.writer_session(&request.session_id)?.root.clone();
        let workspace_id = read_workspace_index(&root)?.workspace_id;
        self.cache.lookup(&root, &workspace_id, &request)
    }

    pub fn cache_quarantine(
        &mut self,
        request: CacheQuarantineRequest,
    ) -> WorkspaceResult<CacheQuarantineResult> {
        let root = self.writer_session(&request.session_id)?.root.clone();
        let workspace_id = read_workspace_index(&root)?.workspace_id;
        self.cache.quarantine_entry(&root, &workspace_id, &request)
    }

    pub fn cache_write_begin(
        &mut self,
        request: CacheWriteBeginRequest,
    ) -> WorkspaceResult<CacheWriteBeginResult> {
        let root = self.writer_session(&request.session_id)?.root.clone();
        self.cache.begin(&root, &request)
    }

    pub fn cache_write_chunk(&mut self, request: CacheWriteChunkRequest) -> WorkspaceResult<()> {
        self.writer_session(&request.session_id)?;
        self.cache.write_chunk(&request)
    }

    pub fn cache_write_commit(
        &mut self,
        request: CacheWriteCommitRequest,
    ) -> WorkspaceResult<CacheLookupResult> {
        let root = self.writer_session(&request.session_id)?.root.clone();
        let workspace_id = read_workspace_index(&root)?.workspace_id;
        self.cache.commit(&root, &workspace_id, &request)
    }

    pub fn cache_read_chunk(
        &self,
        request: CacheReadChunkRequest,
    ) -> WorkspaceResult<CacheReadChunkResult> {
        let root = self.session(&request.session_id)?.root.clone();
        self.cache.read_chunk(&root, &request)
    }

    pub fn cache_stats(&self, request: SessionRequest) -> WorkspaceResult<CacheStats> {
        let root = self.session(&request.session_id)?.root.clone();
        self.cache.stats(&root)
    }

    pub fn cache_prune_preview(
        &mut self,
        request: CachePruneRequest,
    ) -> WorkspaceResult<CachePrunePreview> {
        let root = self.writer_session(&request.session_id)?.root.clone();
        self.cache
            .prune_preview(&root, &request.session_id, request.limit_bytes)
    }

    pub fn cache_prune_apply(
        &mut self,
        request: CachePruneApplyRequest,
    ) -> WorkspaceResult<CachePruneResult> {
        let root = self.writer_session(&request.session_id)?.root.clone();
        let workspace_id = read_workspace_index(&root)?.workspace_id;
        self.cache.prune_apply(&root, &workspace_id, &request)
    }

    pub fn cache_verify_repair(
        &mut self,
        request: SessionRequest,
    ) -> WorkspaceResult<CacheRepairResult> {
        let root = self.writer_session(&request.session_id)?.root.clone();
        let workspace_id = read_workspace_index(&root)?.workspace_id;
        self.cache.repair(&root, &workspace_id)
    }

    pub fn record_build(
        &mut self,
        request: RecordBuildRequest,
    ) -> WorkspaceResult<WorkspaceMutationResult> {
        let root = self.writer_session(&request.session_id)?.root.clone();
        validate_document(&request.build_record_document)?;
        let index = read_workspace_index(&root)?;
        let binding = &request.binding;
        validate_build_binding(binding)?;
        if binding.workspace_id != index.workspace_id {
            return Err(WorkspaceError::new(
                "BUILD_WORKSPACE_MISMATCH",
                "Build binding belongs to another workspace.",
                false,
                None,
            ));
        }
        let revision_path = resolve_under(
            &root,
            &format!("revisions/records/{}.json", binding.revision_id),
        )?;
        let revision: RevisionRecord = read_json(&revision_path)?;
        if revision.source_root_hash != binding.source_root_hash {
            return Err(WorkspaceError::new(
                "BUILD_REVISION_SOURCE_MISMATCH",
                "Build binding source root differs from its immutable revision.",
                false,
                None,
            ));
        }
        let directory = if binding.record_kind == "publication" {
            "builds/publications"
        } else {
            "builds/records"
        };
        let expected_path = format!("{directory}/{}.json", binding.build_id);
        path_safety::validate_portable_relative(&expected_path)?;
        let expected_kind = if binding.record_kind == "publication" {
            "publication-record"
        } else {
            "build-record"
        };
        if request.build_record_document.path != expected_path
            || request.build_record_document.kind != expected_kind
        {
            return Err(WorkspaceError::path(
                "BUILD_RECORD_PATH_MISMATCH",
                "Build record document path or kind differs from its immutable binding.",
                &request.build_record_document.path,
            ));
        }
        let wrapper: Value = serde_json::from_str(&request.build_record_document.canonical_json)
            .map_err(|error| {
                WorkspaceError::serialization("BUILD_RECORD_SCHEMA_REJECTED", error)
            })?;
        let embedded_binding: BuildBinding =
            serde_json::from_value(wrapper.get("binding").cloned().ok_or_else(|| {
                WorkspaceError::new(
                    "BUILD_BINDING_MISSING",
                    "Build record wrapper lacks its immutable binding.",
                    false,
                    None,
                )
            })?)
            .map_err(|error| {
                WorkspaceError::serialization("BUILD_BINDING_SCHEMA_REJECTED", error)
            })?;
        if serde_json::to_value(&embedded_binding).ok() != serde_json::to_value(binding).ok() {
            return Err(WorkspaceError::new(
                "BUILD_BINDING_MISMATCH",
                "Build record embedded binding differs from the command binding.",
                false,
                None,
            ));
        }
        let revisions = read_revision_records(&root)?;
        verify_record_wrapper(&wrapper, &expected_path, &binding.record_kind, &revisions)?;
        let target = resolve_under(&root, &expected_path)?;
        if target.exists() {
            let actual = read_file_hash(&target)?;
            if actual == request.build_record_document.sha256 {
                return mutation_result(&request.session_id, &root, &index, Vec::new());
            }
            let existing_wrapper: Value = read_json(&target)?;
            let (existing_record, existing_binding) = verify_record_wrapper(
                &existing_wrapper,
                &expected_path,
                &binding.record_kind,
                &revisions,
            )?;
            let requested_record = wrapper
                .get(if binding.record_kind == "publication" {
                    "publicationRecord"
                } else {
                    "buildRecord"
                })
                .cloned();
            let mut normalized_existing_binding =
                serde_json::to_value(existing_binding).map_err(|error| {
                    WorkspaceError::serialization("BUILD_BINDING_SCHEMA_REJECTED", error)
                })?;
            normalized_existing_binding["workspaceId"] = Value::String(index.workspace_id.clone());
            if requested_record.as_ref() == Some(&existing_record)
                && normalized_existing_binding
                    == serde_json::to_value(binding).unwrap_or(Value::Null)
            {
                return mutation_result(&request.session_id, &root, &index, Vec::new());
            }
            return Err(WorkspaceError::path(
                "IMMUTABLE_BUILD_CONFLICT",
                "An immutable build/publication record already exists with different bytes.",
                &expected_path,
            ));
        }
        let written = execute_transaction(
            &root,
            &index.workspace_id,
            "build-record",
            &binding.created_at,
            vec![pending(&request.build_record_document)],
            None,
            FaultPoint::None,
        )?;
        mutation_result(&request.session_id, &root, &index, written)
    }

    pub fn export_portable(
        &self,
        request: PortableExportRequest,
    ) -> WorkspaceResult<PortableExportResult> {
        let root = self.session(&request.session_id)?.root.clone();
        portable::export_workspace(&root, &request)
    }

    pub fn import_portable(
        &mut self,
        request: PortableImportRequest,
    ) -> WorkspaceResult<WorkspaceOpenSnapshot> {
        let root = portable::import_workspace(&request)?;
        self.open(WorkspaceOpenRequest {
            root_path: root.display().to_string(),
            allow_read_only: false,
        })
    }

    pub fn fork(&mut self, request: ForkRequest) -> WorkspaceResult<WorkspaceOpenSnapshot> {
        let source_root = self.session(&request.session_id)?.root.clone();
        let root = portable::fork_workspace(&source_root, &request)?;
        self.open(WorkspaceOpenRequest {
            root_path: root.display().to_string(),
            allow_read_only: false,
        })
    }

    pub fn verify(&self, request: SessionRequest) -> WorkspaceResult<WorkspaceVerificationResult> {
        let session = self.session(&request.session_id)?;
        verify_workspace(&session.root)
    }

    pub fn repair(
        &mut self,
        request: RepairRequest,
    ) -> WorkspaceResult<WorkspaceVerificationResult> {
        let session = self.session(&request.session_id)?;
        if session.access != "writer" {
            return Err(WorkspaceError::new(
                "WORKSPACE_READ_ONLY",
                "Recovery requires the active writer lock.",
                true,
                None,
            ));
        }
        repair_transaction(&session.root, &request.transaction_id, &request.action)?;
        verify_workspace(&session.root)
    }

    pub fn close(&mut self, request: SessionRequest) -> WorkspaceResult<()> {
        self.cache.discard_session(&request.session_id)?;
        let session = self.sessions.remove(&request.session_id).ok_or_else(|| {
            WorkspaceError::new(
                "WORKSPACE_SESSION_NOT_FOUND",
                "Workspace session is already closed.",
                true,
                None,
            )
        })?;
        let held_writer_lock = session.lock_file.is_some();
        if let Some(file) = session.lock_file {
            FileExt::unlock(&file).map_err(|error| {
                WorkspaceError::io(
                    "WORKSPACE_UNLOCK_FAILED",
                    &resolve_under(&session.root, ".assetforge/lock/workspace.lock")
                        .unwrap_or_else(|_| session.root.clone()),
                    error,
                )
            })?;
        }
        if held_writer_lock {
            for internal in [".assetforge/session.json", ".assetforge/lock/metadata.json"] {
                let path = resolve_under(&session.root, internal)?;
                if path.exists() {
                    fs::remove_file(&path).map_err(|error| {
                        WorkspaceError::io("SESSION_METADATA_REMOVE_FAILED", &path, error)
                    })?;
                }
            }
        }
        Ok(())
    }

    pub fn recent_list(&self) -> WorkspaceResult<Vec<RecentWorkspace>> {
        Ok(self.read_recent()?.entries)
    }

    pub fn recent_remove(&mut self, request: RecentRemoveRequest) -> WorkspaceResult<()> {
        let mut recent = self.read_recent()?;
        recent
            .entries
            .retain(|entry| entry.workspace_id != request.workspace_id);
        self.write_recent(&recent)
    }

    fn record_recent(&mut self, root: &Path, index: &WorkspaceIndex) -> WorkspaceResult<()> {
        let mut recent = self.read_recent()?;
        recent
            .entries
            .retain(|entry| entry.workspace_id != index.workspace_id);
        recent.entries.insert(
            0,
            RecentWorkspace {
                workspace_id: index.workspace_id.clone(),
                workspace_name: index.workspace_name.clone(),
                path_display: root.display().to_string(),
                last_opened_at: index.updated_at.clone(),
            },
        );
        recent.entries.truncate(12);
        self.write_recent(&recent)
    }

    fn read_recent(&self) -> WorkspaceResult<RecentWorkspaceFile> {
        if !self.recent_file.exists() {
            return Ok(RecentWorkspaceFile {
                schema_version: "1.0".into(),
                entries: Vec::new(),
            });
        }
        read_json(&self.recent_file)
    }

    fn write_recent(&self, recent: &RecentWorkspaceFile) -> WorkspaceResult<()> {
        if let Some(parent) = self.recent_file.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| WorkspaceError::io("RECENT_DIRECTORY_FAILED", parent, error))?;
        }
        let next = self.recent_file.with_extension("json.next");
        write_json_file(&next, recent)?;
        if self.recent_file.exists() {
            fs::remove_file(&self.recent_file).map_err(|error| {
                WorkspaceError::io("RECENT_REPLACE_FAILED", &self.recent_file, error)
            })?;
        }
        fs::rename(&next, &self.recent_file)
            .map_err(|error| WorkspaceError::io("RECENT_RENAME_FAILED", &self.recent_file, error))
    }
}

fn validate_workspace_schema_boundary(
    index: &WorkspaceIndex,
    previous: Option<&WorkspaceIndex>,
    source_version: &str,
) -> WorkspaceResult<()> {
    if index.schema_version == "1.0"
        && (source_version == "2.0" || previous.is_some_and(|entry| entry.schema_version == "2.0"))
    {
        return Err(WorkspaceError::new("WORKSPACE_SCHEMA_DOWNGRADE_REJECTED", "Collection-capable workspaces retain their v2 index boundary, including when restoring historical v1 sources.", false, None));
    }
    Ok(())
}

fn validate_workspace_index(index: &WorkspaceIndex) -> WorkspaceResult<()> {
    if !matches!(index.schema_version.as_str(), "1.0" | "2.0")
        || index.format != "asset-forge-native-workspace"
        || index.source_inventory_path != SOURCE_INVENTORY_PATH
        || index.source_root_identity_path != SOURCE_ROOT_IDENTITY_PATH
        || index.revision_refs_path != REVISION_REFS_PATH
        || index.build_records_path != "builds/records"
        || index.publication_records_path != "builds/publications"
        || index.cache_index_path != CACHE_INDEX_PATH
    {
        return Err(WorkspaceError::new(
            "UNSUPPORTED_WORKSPACE_INDEX",
            "Workspace index version, format, or fixed layout path is unsupported.",
            false,
            None,
        ));
    }
    assert_sha256(&index.workspace_id, "Workspace ID")?;
    assert_sha256(&index.source_root_hash, "Source root hash")?;
    if let Some(revision) = &index.head_revision_id {
        assert_sha256(revision, "Head revision ID")?;
    }
    if index.workspace_name.is_empty()
        || index.workspace_name.len() > 160
        || !valid_portable_name(&index.active_line, false)
    {
        return Err(WorkspaceError::new(
            "WORKSPACE_INDEX_FIELD_MISSING",
            "Workspace name and active line are required.",
            false,
            None,
        ));
    }
    for timestamp in [&index.created_at, &index.updated_at] {
        if timestamp.len() < 20
            || !timestamp.ends_with('Z')
            || timestamp.as_bytes().get(10) != Some(&b'T')
        {
            return Err(WorkspaceError::new(
                "WORKSPACE_TIMESTAMP_INVALID",
                "Workspace timestamps must be ISO-8601 UTC values.",
                false,
                None,
            ));
        }
    }
    Ok(())
}

fn mutation_documents(
    source_documents: &[CanonicalDocument],
    inventory_document: &CanonicalDocument,
    inventory: &SourceInventory,
    source_root_identity_canonical_json: &str,
    index_document: &CanonicalDocument,
    revision_document: Option<&CanonicalDocument>,
    refs_document: Option<&CanonicalDocument>,
) -> Vec<PendingDocument> {
    let mut documents = vec![
        pending(inventory_document),
        PendingDocument {
            path: SOURCE_ROOT_IDENTITY_PATH.into(),
            bytes: source_root_identity_canonical_json.as_bytes().to_vec(),
            intended_sha256: inventory.source_root_hash.clone(),
        },
        pending(index_document),
    ];
    if let Some(revision) = revision_document {
        documents.push(pending(revision));
    }
    if let Some(refs) = refs_document {
        documents.push(pending(refs));
    }
    for source in source_documents {
        documents.push(pending(source));
        if let Some(entry) = inventory
            .entries
            .iter()
            .find(|entry| entry.source_path == source.path)
        {
            documents.push(PendingDocument {
                path: entry.object_path.clone(),
                bytes: source.canonical_json.as_bytes().to_vec(),
                intended_sha256: source.sha256.clone(),
            });
        }
    }
    documents
}

fn mutation_result(
    session_id: &str,
    root: &Path,
    index: &WorkspaceIndex,
    written_paths: Vec<String>,
) -> WorkspaceResult<WorkspaceMutationResult> {
    Ok(WorkspaceMutationResult {
        schema_version: "1.0".into(),
        status: "succeeded".into(),
        session_id: session_id.into(),
        workspace_id: index.workspace_id.clone(),
        index_sha256: read_file_hash(&resolve_under(root, WORKSPACE_INDEX_PATH)?)?,
        source_root_hash: index.source_root_hash.clone(),
        head_revision_id: index.head_revision_id.clone(),
        write_count: written_paths.len(),
        written_paths,
    })
}

fn verify_index_compare_and_swap(root: &Path, expected: &str) -> WorkspaceResult<()> {
    assert_sha256(expected, "Expected workspace index hash")?;
    let actual = read_file_hash(&resolve_under(root, WORKSPACE_INDEX_PATH)?)?;
    if actual != expected {
        return Err(WorkspaceError::new(
            "EXTERNAL_WORKSPACE_CONFLICT",
            format!("Workspace index changed externally; expected {expected}, found {actual}."),
            true,
            Some(root.display().to_string()),
        ));
    }
    Ok(())
}

fn create_layout_directories(root: &Path) -> WorkspaceResult<()> {
    for path in [
        "source/families",
        "revisions/records",
        "revisions/objects/sha256",
        "builds/records",
        "builds/publications",
        ".assetforge/journal",
        ".assetforge/cache/objects/sha256",
        ".assetforge/cache/quarantine",
        ".assetforge/lock",
        ".assetforge/transfers",
    ] {
        let target = resolve_under(root, path)?;
        fs::create_dir_all(&target).map_err(|error| {
            WorkspaceError::io("WORKSPACE_LAYOUT_CREATE_FAILED", &target, error)
        })?;
    }
    Ok(())
}

fn acquire_writer_lock(
    root: &Path,
    allow_read_only: bool,
) -> WorkspaceResult<(Option<File>, String)> {
    let lock_path = resolve_under(root, ".assetforge/lock/workspace.lock")?;
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(&lock_path)
        .map_err(|error| WorkspaceError::io("WORKSPACE_LOCK_OPEN_FAILED", &lock_path, error))?;
    match file.try_lock_exclusive() {
        Ok(()) => Ok((Some(file), "writer".into())),
        Err(_) if allow_read_only => Ok((None, "read-only".into())),
        Err(error) => Err(WorkspaceError::new(
            "WORKSPACE_LOCKED",
            format!("Another process holds the native writer lock: {error}"),
            true,
            Some(root.display().to_string()),
        )),
    }
}

fn create_session_id(root: &Path, workspace_id: &str) -> String {
    let counter = SESSION_COUNTER.fetch_add(1, Ordering::Relaxed);
    sha256_bytes(format!("{}\0{workspace_id}\0{counter}", root.display()).as_bytes())
}

fn write_lock_metadata(root: &Path, workspace_id: &str) -> WorkspaceResult<()> {
    let path = resolve_under(root, ".assetforge/lock/metadata.json")?;
    write_json_file(
        &path,
        &serde_json::json!({
            "schemaVersion": "1.0",
            "workspaceId": workspace_id,
            "processId": std::process::id(),
            "diagnosticOnly": true,
            "osFileLockAuthoritative": true
        }),
    )
}

fn write_session_metadata(root: &Path, session_id: &str) -> WorkspaceResult<()> {
    let path = resolve_under(root, ".assetforge/session.json")?;
    write_json_file(
        &path,
        &serde_json::json!({
            "schemaVersion": "1.0",
            "sessionId": session_id,
            "transient": true
        }),
    )
}

fn write_json_file<T: Serialize>(path: &Path, value: &T) -> WorkspaceResult<()> {
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|error| WorkspaceError::serialization("JSON_SERIALIZE_FAILED", error))?;
    let mut file = OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .open(path)
        .map_err(|error| WorkspaceError::io("JSON_FILE_OPEN_FAILED", path, error))?;
    file.write_all(&bytes)
        .map_err(|error| WorkspaceError::io("JSON_FILE_WRITE_FAILED", path, error))?;
    file.sync_all()
        .map_err(|error| WorkspaceError::io("JSON_FILE_SYNC_FAILED", path, error))
}

fn read_json<T: DeserializeOwned>(path: &Path) -> WorkspaceResult<T> {
    let bytes =
        fs::read(path).map_err(|error| WorkspaceError::io("JSON_FILE_READ_FAILED", path, error))?;
    serde_json::from_slice(&bytes)
        .map_err(|error| WorkspaceError::serialization("JSON_FILE_SCHEMA_REJECTED", error))
}

fn read_workspace_index(root: &Path) -> WorkspaceResult<WorkspaceIndex> {
    read_json(&resolve_under(root, WORKSPACE_INDEX_PATH)?)
}

fn read_revision_records(root: &Path) -> WorkspaceResult<Vec<RevisionRecord>> {
    let records_root = resolve_under(root, "revisions/records")?;
    let mut revisions = Vec::new();
    let mut paths = Vec::new();
    for entry in fs::read_dir(&records_root)
        .map_err(|error| WorkspaceError::io("REVISION_RECORDS_READ_FAILED", &records_root, error))?
    {
        let entry = entry.map_err(|error| {
            WorkspaceError::io("REVISION_RECORD_ENTRY_FAILED", &records_root, error)
        })?;
        if !entry
            .file_type()
            .map_err(|error| {
                WorkspaceError::io("REVISION_RECORD_TYPE_FAILED", &entry.path(), error)
            })?
            .is_file()
        {
            return Err(WorkspaceError::path(
                "REVISION_RECORD_TYPE_REJECTED",
                "Revision record directories may contain JSON files only.",
                &entry.path().display().to_string(),
            ));
        }
        let portable = entry
            .path()
            .strip_prefix(root)
            .map_err(|_| {
                WorkspaceError::path(
                    "PATH_ESCAPE",
                    "Revision record escaped workspace root.",
                    &entry.path().display().to_string(),
                )
            })?
            .to_string_lossy()
            .replace('\\', "/");
        path_safety::validate_portable_relative(&portable)?;
        paths.push(portable.clone());
        let revision: RevisionRecord = read_json(&entry.path())?;
        let expected = format!("revisions/records/{}.json", revision.revision_id);
        if portable != expected {
            return Err(WorkspaceError::path(
                "REVISION_RECORD_PATH_MISMATCH",
                "Revision record path must derive from its canonical identity.",
                &portable,
            ));
        }
        verify_stored_revision_identity(&revision)?;
        revisions.push(revision);
    }
    validate_case_insensitive_unique(paths.iter().map(String::as_str))?;
    revisions.sort_by(|left: &RevisionRecord, right: &RevisionRecord| {
        right
            .created_at
            .cmp(&left.created_at)
            .then_with(|| right.revision_id.cmp(&left.revision_id))
    });
    Ok(revisions)
}

fn read_source_documents(
    root: &Path,
    inventory: &SourceInventory,
    from_objects: bool,
) -> WorkspaceResult<Vec<CanonicalDocument>> {
    let mut documents = Vec::with_capacity(inventory.entries.len());
    for entry in &inventory.entries {
        let path = if from_objects {
            resolve_under(root, &entry.object_path)?
        } else {
            resolve_under(root, &entry.source_path)?
        };
        let bytes = fs::read(&path)
            .map_err(|error| WorkspaceError::io("SOURCE_DOCUMENT_READ_FAILED", &path, error))?;
        let actual = sha256_bytes(&bytes);
        if actual != entry.sha256 || bytes.len() as u64 != entry.byte_length {
            return Err(WorkspaceError::path(
                "SOURCE_DOCUMENT_VERIFY_FAILED",
                "Source document bytes differ from the immutable inventory.",
                &entry.source_path,
            ));
        }
        let canonical_json = String::from_utf8(bytes).map_err(|error| {
            WorkspaceError::new(
                "SOURCE_DOCUMENT_NOT_UTF8",
                error.to_string(),
                false,
                Some(entry.source_path.clone()),
            )
        })?;
        documents.push(CanonicalDocument {
            path: entry.source_path.clone(),
            kind: entry.kind.clone(),
            canonical_json,
            sha256: entry.sha256.clone(),
            byte_length: entry.byte_length,
        });
    }
    Ok(documents)
}

fn verify_record_wrapper(
    wrapper: &Value,
    portable_path: &str,
    expected_kind: &str,
    revisions: &[RevisionRecord],
) -> WorkspaceResult<(Value, BuildBinding)> {
    let object = wrapper.as_object().ok_or_else(|| {
        WorkspaceError::path(
            "BUILD_RECORD_WRAPPER_INVALID",
            "Immutable build/publication record must be an object.",
            portable_path,
        )
    })?;
    let payload_key = if expected_kind == "publication" {
        "publicationRecord"
    } else {
        "buildRecord"
    };
    let expected_keys = ["binding", payload_key, "schemaVersion"]
        .into_iter()
        .collect::<BTreeSet<_>>();
    let actual_keys = object.keys().map(String::as_str).collect::<BTreeSet<_>>();
    if actual_keys != expected_keys
        || object.get("schemaVersion").and_then(Value::as_str) != Some("1.0")
    {
        return Err(WorkspaceError::path(
            "BUILD_RECORD_WRAPPER_INVALID",
            "Immutable record wrapper fields or version are invalid.",
            portable_path,
        ));
    }
    let binding: BuildBinding =
        serde_json::from_value(object.get("binding").cloned().ok_or_else(|| {
            WorkspaceError::path(
                "BUILD_BINDING_MISSING",
                "Immutable record wrapper lacks its binding.",
                portable_path,
            )
        })?)
        .map_err(|error| WorkspaceError::serialization("BUILD_BINDING_SCHEMA_REJECTED", error))?;
    validate_build_binding(&binding)?;
    if binding.record_kind != expected_kind {
        return Err(WorkspaceError::path(
            "BUILD_RECORD_KIND_MISMATCH",
            "Record directory and embedded binding kind differ.",
            portable_path,
        ));
    }
    let expected_path = if expected_kind == "publication" {
        format!("builds/publications/{}.json", binding.build_id)
    } else {
        format!("builds/records/{}.json", binding.build_id)
    };
    if portable_path != expected_path {
        return Err(WorkspaceError::path(
            "BUILD_RECORD_PATH_MISMATCH",
            "Immutable record path must derive from its binding build ID.",
            portable_path,
        ));
    }
    let revision = revisions
        .iter()
        .find(|revision| revision.revision_id == binding.revision_id)
        .ok_or_else(|| {
            WorkspaceError::path(
                "BUILD_REVISION_MISSING",
                "Immutable build/publication binding points to a missing revision.",
                portable_path,
            )
        })?;
    if revision.source_root_hash != binding.source_root_hash {
        return Err(WorkspaceError::path(
            "BUILD_REVISION_SOURCE_MISMATCH",
            "Immutable record source root differs from its bound revision.",
            portable_path,
        ));
    }
    let record = object.get(payload_key).cloned().ok_or_else(|| {
        WorkspaceError::path(
            "BUILD_RECORD_PAYLOAD_MISSING",
            "Immutable record wrapper lacks its typed payload.",
            portable_path,
        )
    })?;
    if record.get("id").and_then(Value::as_str) != Some(binding.build_id.as_str()) {
        return Err(WorkspaceError::path(
            "BUILD_RECORD_ID_MISMATCH",
            "Immutable record payload ID differs from its binding.",
            portable_path,
        ));
    }
    if expected_kind == "build" {
        let manifest = record.get("manifest").ok_or_else(|| {
            WorkspaceError::path(
                "BUILD_MANIFEST_MISSING",
                "Build record lacks its manifest identity.",
                portable_path,
            )
        })?;
        let relationships = [
            (
                record.get("targetProfile").and_then(Value::as_str),
                binding.target.as_str(),
                "target",
            ),
            (
                record.get("quality").and_then(Value::as_str),
                binding.quality.as_str(),
                "quality",
            ),
            (
                record.get("createdAt").and_then(Value::as_str),
                binding.created_at.as_str(),
                "createdAt",
            ),
            (
                manifest.get("recipeChecksum").and_then(Value::as_str),
                binding.recipe_checksum.as_str(),
                "recipe checksum",
            ),
            (
                manifest.get("technicalEligibility").and_then(Value::as_str),
                binding.technical_eligibility.as_str(),
                "technical eligibility",
            ),
            (
                manifest.get("humanArtApproval").and_then(Value::as_str),
                binding.human_approval.as_str(),
                "human approval",
            ),
            (
                manifest
                    .get("nativeEngineAcceptance")
                    .and_then(Value::as_str),
                binding.engine_acceptance.as_str(),
                "engine acceptance",
            ),
            (
                manifest.get("projectAcceptance").and_then(Value::as_str),
                binding.project_acceptance.as_str(),
                "project acceptance",
            ),
        ];
        if let Some((_, _, label)) = relationships
            .into_iter()
            .find(|(actual, expected, _)| *actual != Some(*expected))
        {
            return Err(WorkspaceError::path(
                "BUILD_RECORD_BINDING_MISMATCH",
                format!("Build record {label} differs from its immutable binding."),
                portable_path,
            ));
        }
    }
    Ok((record, binding))
}

fn read_record_directory(
    root: &Path,
    directory: &str,
    expected_kind: &str,
    revisions: &[RevisionRecord],
) -> WorkspaceResult<(Vec<(Value, BuildBinding)>, u64)> {
    let records_root = resolve_under(root, directory)?;
    let mut paths = Vec::new();
    let mut records = Vec::new();
    let mut bytes = 0_u64;
    for entry in fs::read_dir(&records_root)
        .map_err(|error| WorkspaceError::io("BUILD_RECORDS_READ_FAILED", &records_root, error))?
    {
        let entry = entry.map_err(|error| {
            WorkspaceError::io("BUILD_RECORD_ENTRY_FAILED", &records_root, error)
        })?;
        let kind = entry.file_type().map_err(|error| {
            WorkspaceError::io("BUILD_RECORD_TYPE_FAILED", &entry.path(), error)
        })?;
        if !kind.is_file() {
            return Err(WorkspaceError::path(
                "BUILD_RECORD_TYPE_REJECTED",
                "Immutable record directories may contain JSON files only.",
                &entry.path().display().to_string(),
            ));
        }
        let portable = entry
            .path()
            .strip_prefix(root)
            .map_err(|_| {
                WorkspaceError::path(
                    "PATH_ESCAPE",
                    "Immutable record escaped workspace root.",
                    &entry.path().display().to_string(),
                )
            })?
            .to_string_lossy()
            .replace('\\', "/");
        path_safety::validate_portable_relative(&portable)?;
        if !portable.ends_with(".json") {
            return Err(WorkspaceError::path(
                "BUILD_RECORD_SUFFIX_REJECTED",
                "Immutable records must use the .json suffix.",
                &portable,
            ));
        }
        paths.push(portable.clone());
        bytes = bytes
            .checked_add(
                entry
                    .metadata()
                    .map_err(|error| {
                        WorkspaceError::io("BUILD_RECORD_METADATA_FAILED", &entry.path(), error)
                    })?
                    .len(),
            )
            .ok_or_else(|| {
                WorkspaceError::new(
                    "BUILD_RECORD_SIZE_OVERFLOW",
                    "Immutable record bytes overflowed u64.",
                    false,
                    None,
                )
            })?;
        let wrapper: Value = read_json(&entry.path())?;
        records.push(verify_record_wrapper(
            &wrapper,
            &portable,
            expected_kind,
            revisions,
        )?);
    }
    validate_case_insensitive_unique(paths.iter().map(String::as_str))?;
    records.sort_by(|left, right| {
        right
            .0
            .get("createdAt")
            .and_then(Value::as_str)
            .cmp(&left.0.get("createdAt").and_then(Value::as_str))
    });
    Ok((records, bytes))
}

fn read_build_records(
    root: &Path,
    revisions: &[RevisionRecord],
    revision_id: Option<&str>,
) -> WorkspaceResult<Vec<Value>> {
    read_record_directory(root, "builds/records", "build", revisions).map(|(records, _)| {
        records
            .into_iter()
            .filter(|(_, binding)| {
                revision_id.is_none_or(|revision_id| binding.revision_id == revision_id)
            })
            .map(|(record, _)| record)
            .collect()
    })
}

fn verify_workspace(root: &Path) -> WorkspaceResult<WorkspaceVerificationResult> {
    ensure_existing_workspace_tree_safe(root)?;
    let recovery = scan_recovery(root)?;
    let index = read_workspace_index(root)?;
    validate_workspace_index(&index)?;
    let inventory: SourceInventory = read_json(&resolve_under(root, SOURCE_INVENTORY_PATH)?)?;
    validate_content_objects(&inventory.entries, &inventory.schema_version)?;
    if !matches!(inventory.schema_version.as_str(), "1.0" | "2.0")
        || (index.schema_version == "1.0" && inventory.schema_version == "2.0")
    {
        return Err(WorkspaceError::new(
            "SOURCE_VERSION_MISMATCH",
            "Collection sources require a v2 workspace index.",
            false,
            None,
        ));
    }
    let source_identity_path = resolve_under(root, SOURCE_ROOT_IDENTITY_PATH)?;
    if read_file_hash(&source_identity_path)? != inventory.source_root_hash {
        return Err(WorkspaceError::path(
            "SOURCE_ROOT_IDENTITY_MISMATCH",
            "Persisted TypeScript canonical source-root identity failed SHA-256 verification.",
            SOURCE_ROOT_IDENTITY_PATH,
        ));
    }
    if inventory.source_root_hash != index.source_root_hash {
        return Ok(WorkspaceVerificationResult {
            schema_version: "1.0".into(),
            status: "corrupt".into(),
            workspace_id: index.workspace_id,
            verified_files: 1,
            verified_bytes: 0,
            reachable_revision_objects: 0,
            unreachable_revision_objects: Vec::new(),
            verified_build_records: 0,
            verified_publication_records: 0,
            errors: vec![WorkspaceError::new(
                "INDEX_SOURCE_ROOT_MISMATCH",
                "Workspace index and source inventory differ.",
                false,
                None,
            )],
            recovery,
        });
    }
    let documents = read_source_documents(root, &inventory, false)?;
    let refs: RevisionRefs = read_json(&resolve_under(root, REVISION_REFS_PATH)?)?;
    validate_refs(
        &CanonicalDocument {
            path: REVISION_REFS_PATH.into(),
            kind: "revision-refs".into(),
            canonical_json: fs::read_to_string(resolve_under(root, REVISION_REFS_PATH)?).map_err(
                |error| {
                    WorkspaceError::io(
                        "REFS_READ_FAILED",
                        &resolve_under(root, REVISION_REFS_PATH)
                            .unwrap_or_else(|_| root.to_path_buf()),
                        error,
                    )
                },
            )?,
            sha256: read_file_hash(&resolve_under(root, REVISION_REFS_PATH)?)?,
            byte_length: fs::metadata(resolve_under(root, REVISION_REFS_PATH)?)
                .map_err(|error| {
                    WorkspaceError::io(
                        "REFS_METADATA_FAILED",
                        &resolve_under(root, REVISION_REFS_PATH)
                            .unwrap_or_else(|_| root.to_path_buf()),
                        error,
                    )
                })?
                .len(),
        },
        &index.active_line,
        index.head_revision_id.as_deref(),
    )?;
    let revisions = read_revision_records(root)?;
    if index.schema_version == "1.0"
        && revisions
            .iter()
            .any(|revision| revision.schema_version == "2.0")
    {
        return Err(WorkspaceError::new(
            "WORKSPACE_SCHEMA_DOWNGRADE_REJECTED",
            "A workspace with collection-capable history requires its v2 index boundary.",
            false,
            None,
        ));
    }
    let revision_ids: BTreeSet<_> = revisions
        .iter()
        .map(|revision| revision.revision_id.as_str())
        .collect();
    for line in &refs.lines {
        if let Some(head) = &line.head_revision_id {
            if !revision_ids.contains(head.as_str()) {
                return Err(WorkspaceError::new(
                    "REVISION_REF_MISSING",
                    format!(
                        "Named line {} points to missing revision {head}.",
                        line.name
                    ),
                    false,
                    None,
                ));
            }
        }
    }
    let mut reachable = BTreeSet::new();
    for revision in &revisions {
        for parent in &revision.parent_revision_ids {
            if !revision_ids.contains(parent.as_str()) {
                return Err(WorkspaceError::new(
                    "REVISION_PARENT_MISSING",
                    format!(
                        "Revision {} points to missing parent {parent}.",
                        revision.revision_id
                    ),
                    false,
                    None,
                ));
            }
        }
        for object in &revision.content_objects {
            let path = resolve_under(root, &object.object_path)?;
            if read_file_hash(&path)? != object.sha256 {
                return Err(WorkspaceError::path(
                    "REVISION_OBJECT_CORRUPT",
                    "Reachable revision object failed SHA-256 verification.",
                    &object.object_path,
                ));
            }
            reachable.insert(object.object_path.clone());
        }
    }
    let object_root = resolve_under(root, "revisions/objects/sha256")?;
    let mut actual_objects = BTreeSet::new();
    collect_files(root, &object_root, &mut actual_objects)?;
    let unreachable_revision_objects = actual_objects
        .difference(&reachable)
        .cloned()
        .collect::<Vec<_>>();
    let (build_records, build_bytes) =
        read_record_directory(root, "builds/records", "build", &revisions)?;
    let (publication_records, publication_bytes) =
        read_record_directory(root, "builds/publications", "publication", &revisions)?;
    let verified_bytes = documents
        .iter()
        .map(|document| document.byte_length)
        .sum::<u64>()
        .saturating_add(build_bytes)
        .saturating_add(publication_bytes);
    Ok(WorkspaceVerificationResult {
        schema_version: "1.0".into(),
        status: if recovery.is_empty() {
            "verified".into()
        } else {
            "recovery-required".into()
        },
        workspace_id: index.workspace_id,
        verified_files: documents.len() as u64
            + revisions.len() as u64
            + build_records.len() as u64
            + publication_records.len() as u64
            + 3,
        verified_bytes,
        reachable_revision_objects: reachable.len() as u64,
        unreachable_revision_objects,
        verified_build_records: build_records.len() as u64,
        verified_publication_records: publication_records.len() as u64,
        errors: Vec::new(),
        recovery,
    })
}

fn collect_files(
    root: &Path,
    directory: &Path,
    output: &mut BTreeSet<String>,
) -> WorkspaceResult<()> {
    for entry in fs::read_dir(directory)
        .map_err(|error| WorkspaceError::io("OBJECT_SCAN_FAILED", directory, error))?
    {
        let entry =
            entry.map_err(|error| WorkspaceError::io("OBJECT_ENTRY_FAILED", directory, error))?;
        let path = entry.path();
        if entry
            .file_type()
            .map_err(|error| WorkspaceError::io("OBJECT_TYPE_FAILED", &path, error))?
            .is_dir()
        {
            collect_files(root, &path, output)?;
        } else {
            let relative = path
                .strip_prefix(root)
                .map_err(|_| {
                    WorkspaceError::path(
                        "PATH_ESCAPE",
                        "Object escaped workspace root.",
                        &path.display().to_string(),
                    )
                })?
                .to_string_lossy()
                .replace('\\', "/");
            output.insert(relative);
        }
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests_support {
    use super::*;

    pub fn create_test_root(label: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "asset-forge-{}-{}-{}.forgeworkspace",
            label.replace(|character: char| !character.is_ascii_alphanumeric(), "-"),
            std::process::id(),
            SESSION_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        if root.exists() {
            fs::remove_dir_all(&root).unwrap();
        }
        fs::create_dir_all(root.join(".assetforge/journal")).unwrap();
        root
    }

    pub fn remove_test_root(root: &Path) {
        let temporary = std::env::temp_dir();
        assert!(root.starts_with(&temporary));
        assert!(root
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.ends_with(".forgeworkspace")));
        if root.exists() {
            fs::remove_dir_all(root).unwrap();
        }
    }
}

#[cfg(test)]
mod integration_tests {
    use super::*;
    use crate::native_workspace::tests_support::{create_test_root, remove_test_root};

    #[derive(Clone)]
    struct Generation {
        index: WorkspaceIndex,
        index_document: CanonicalDocument,
        inventory_document: CanonicalDocument,
        source_documents: Vec<CanonicalDocument>,
        source_identity: String,
        refs_document: CanonicalDocument,
        revision: RevisionRecord,
        revision_document: CanonicalDocument,
        revision_identity: String,
    }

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

    fn document(path: &str, kind: &str, value: &impl Serialize) -> CanonicalDocument {
        let canonical_json = format!("{}\n", serde_json::to_string_pretty(value).unwrap());
        CanonicalDocument {
            path: path.into(),
            kind: kind.into(),
            sha256: sha256_bytes(canonical_json.as_bytes()),
            byte_length: canonical_json.len() as u64,
            canonical_json,
        }
    }

    fn generation(
        workspace_id: &str,
        number: u64,
        parent_revision_ids: Vec<String>,
        author_kind: &str,
        restored_from_revision_id: Option<String>,
        migration: Option<MigrationProvenance>,
    ) -> Generation {
        let source_documents = [
            ("source/catalog.json", "catalog"),
            ("source/feedback.json", "feedback"),
            ("source/preferences.json", "preferences"),
            ("source/project-settings.json", "project-settings"),
        ]
        .into_iter()
        .map(|(path, kind)| {
            document(
                path,
                kind,
                &serde_json::json!({
                    "schemaVersion": "1.0", "kind": kind, "generation": number
                }),
            )
        })
        .collect::<Vec<_>>();
        generation_from_documents(
            workspace_id,
            number,
            parent_revision_ids,
            author_kind,
            restored_from_revision_id,
            migration,
            source_documents,
        )
    }

    fn generation_from_documents(
        workspace_id: &str,
        number: u64,
        parent_revision_ids: Vec<String>,
        author_kind: &str,
        restored_from_revision_id: Option<String>,
        migration: Option<MigrationProvenance>,
        source_documents: Vec<CanonicalDocument>,
    ) -> Generation {
        let source_version = if source_documents
            .iter()
            .any(|entry| entry.kind == "collection")
        {
            "2.0"
        } else {
            "1.0"
        };
        let content_objects = source_documents
            .iter()
            .map(|source| ContentObject {
                source_path: source.path.clone(),
                kind: source.kind.clone(),
                sha256: source.sha256.clone(),
                byte_length: source.byte_length,
                object_path: format!(
                    "revisions/objects/sha256/{}/{}.json",
                    &source.sha256[..2],
                    source.sha256
                ),
            })
            .collect::<Vec<_>>();
        let source_identity_value = serde_json::to_value(SourceRootIdentity {
            schema_version: source_version.into(),
            canonicalization: "asset-forge-canonical-json-v1".into(),
            entries: content_objects.clone(),
        })
        .unwrap();
        let mut source_identity = String::new();
        cache::canonical_json(&source_identity_value, &mut source_identity).unwrap();
        let source_root_hash = sha256_bytes(source_identity.as_bytes());
        let inventory_document = document(
            "source/inventory.json",
            "source-inventory",
            &SourceInventory {
                schema_version: source_version.into(),
                canonicalization: "asset-forge-canonical-json-v1".into(),
                source_root_hash: source_root_hash.clone(),
                entries: content_objects.clone(),
            },
        );
        let reason = if author_kind == "restore" {
            "Restore historical source"
        } else if author_kind == "migration" {
            "Migrate versioned browser recovery"
        } else {
            "Native checkpoint"
        };
        let identity = RevisionIdentity {
            schema_version: source_version.into(),
            parent_revision_ids,
            active_line: "main".into(),
            source_root_hash: source_root_hash.clone(),
            content_objects,
            author_kind: author_kind.into(),
            reason: reason.into(),
            versions: versions(),
            labels: Vec::new(),
            restored_from_revision_id,
            forked_from: None,
            migration,
        };
        let identity_value = serde_json::to_value(&identity).unwrap();
        let mut revision_identity = String::new();
        cache::canonical_json(&identity_value, &mut revision_identity).unwrap();
        let revision_id = sha256_bytes(revision_identity.as_bytes());
        let revision = RevisionRecord {
            schema_version: source_version.into(),
            revision_id: revision_id.clone(),
            identity_canonical_sha256: revision_id.clone(),
            parent_revision_ids: identity.parent_revision_ids.clone(),
            active_line: "main".into(),
            source_root_hash: source_root_hash.clone(),
            content_objects: identity.content_objects.clone(),
            created_at: format!("2026-01-{:02}T00:00:00Z", number + 1),
            author_kind: identity.author_kind.clone(),
            reason: identity.reason.clone(),
            versions: identity.versions.clone(),
            labels: Vec::new(),
            restored_from_revision_id: identity.restored_from_revision_id.clone(),
            forked_from: None,
            migration: identity.migration.clone(),
        };
        let revision_document = document(
            &format!("revisions/records/{revision_id}.json"),
            "revision-record",
            &revision,
        );
        let refs_document = document(
            "revisions/refs.json",
            "revision-refs",
            &RevisionRefs {
                schema_version: "1.0".into(),
                active_line: "main".into(),
                lines: vec![RevisionLine {
                    name: "main".into(),
                    head_revision_id: Some(revision_id.clone()),
                }],
                labels: Vec::new(),
            },
        );
        let index = WorkspaceIndex {
            schema_version: source_version.into(),
            format: "asset-forge-native-workspace".into(),
            workspace_id: workspace_id.into(),
            workspace_name: "Rust integration fixture".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: format!("2026-01-{:02}T00:00:00Z", number + 1),
            active_line: "main".into(),
            head_revision_id: Some(revision_id),
            source_root_hash,
            source_inventory_path: SOURCE_INVENTORY_PATH.into(),
            source_root_identity_path: SOURCE_ROOT_IDENTITY_PATH.into(),
            revision_refs_path: REVISION_REFS_PATH.into(),
            build_records_path: "builds/records".into(),
            publication_records_path: "builds/publications".into(),
            cache_index_path: CACHE_INDEX_PATH.into(),
        };
        let index_document = document(WORKSPACE_INDEX_PATH, "workspace-index", &index);
        Generation {
            index,
            index_document,
            inventory_document,
            source_documents,
            source_identity,
            refs_document,
            revision,
            revision_document,
            revision_identity,
        }
    }

    fn create_fixture(
        label: &str,
        migration: Option<MigrationProvenance>,
    ) -> (
        PathBuf,
        PathBuf,
        WorkspaceManager,
        WorkspaceOpenSnapshot,
        Generation,
    ) {
        let root = create_test_root(label);
        remove_test_root(&root);
        let recent = std::env::temp_dir().join(format!(
            "asset-forge-recent-{label}-{}.json",
            SESSION_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let workspace_id = sha256_bytes(label.as_bytes());
        let first = generation(
            &workspace_id,
            0,
            Vec::new(),
            if migration.is_some() {
                "migration"
            } else {
                "user"
            },
            None,
            migration.clone(),
        );
        let mut manager = WorkspaceManager::new(recent.clone());
        let opened = manager
            .create(WorkspaceCreateRequest {
                root_path: root.display().to_string(),
                index_document: first.index_document.clone(),
                inventory_document: first.inventory_document.clone(),
                source_documents: first.source_documents.clone(),
                source_root_identity_canonical_json: first.source_identity.clone(),
                refs_document: first.refs_document.clone(),
                initial_revision_document: first.revision_document.clone(),
                revision_identity_canonical_json: first.revision_identity.clone(),
                browser_migration_marker: migration,
            })
            .unwrap();
        (root, recent, manager, opened, first)
    }

    fn cleanup(root: &Path, recent: &Path) {
        remove_test_root(root);
        if recent.exists() {
            fs::remove_file(recent).unwrap();
        }
    }

    fn build_binding(generation: &Generation, record_kind: &str, build_id: &str) -> BuildBinding {
        BuildBinding {
            schema_version: "1.0".into(),
            record_kind: record_kind.into(),
            workspace_id: generation.index.workspace_id.clone(),
            revision_id: generation.revision.revision_id.clone(),
            source_root_hash: generation.index.source_root_hash.clone(),
            cache_key: "c".repeat(64),
            dependency_keys: vec!["1".repeat(64), "2".repeat(64)],
            build_id: build_id.into(),
            recipe_checksum: "3".repeat(64),
            manifest_checksum: "4".repeat(64),
            package_checksum: "5".repeat(64),
            target: "unreal-realtime".into(),
            quality: "game-ready".into(),
            technical_eligibility: "passed".into(),
            human_approval: "pending-human-review".into(),
            engine_acceptance: "pending".into(),
            project_acceptance: "pending".into(),
            created_at: "2026-01-02T00:00:00Z".into(),
        }
    }

    fn immutable_record_document(binding: &BuildBinding) -> CanonicalDocument {
        let (directory, kind, payload_key, payload) = if binding.record_kind == "publication" {
            (
                "builds/publications",
                "publication-record",
                "publicationRecord",
                serde_json::json!({ "id": binding.build_id, "createdAt": binding.created_at, "packageChecksum": binding.package_checksum }),
            )
        } else {
            (
                "builds/records",
                "build-record",
                "buildRecord",
                serde_json::json!({
                    "id": binding.build_id, "targetProfile": binding.target, "quality": binding.quality, "createdAt": binding.created_at,
                    "manifest": { "recipeChecksum": binding.recipe_checksum, "technicalEligibility": binding.technical_eligibility,
                        "humanArtApproval": binding.human_approval, "nativeEngineAcceptance": binding.engine_acceptance,
                        "projectAcceptance": binding.project_acceptance }
                }),
            )
        };
        let mut wrapper = serde_json::Map::new();
        wrapper.insert("schemaVersion".into(), Value::String("1.0".into()));
        wrapper.insert("binding".into(), serde_json::to_value(binding).unwrap());
        wrapper.insert(payload_key.into(), payload);
        document(
            &format!("{directory}/{}.json", binding.build_id),
            kind,
            &Value::Object(wrapper),
        )
    }

    #[test]
    fn writer_lock_read_only_and_stale_metadata_are_os_lock_bounded() {
        let (root, recent, mut writer, opened, _) = create_fixture("manager-lock", None);
        assert_eq!(opened.access, "writer");
        let mut second = WorkspaceManager::new(recent.with_extension("second.json"));
        let reader = second
            .open(WorkspaceOpenRequest {
                root_path: root.display().to_string(),
                allow_read_only: true,
            })
            .unwrap();
        assert_eq!(reader.access, "read-only");
        assert_eq!(
            second
                .save_working_copy(SaveWorkingCopyRequest {
                    session_id: reader.session_id.clone(),
                    expected_index_sha256: hidden_hash_for_test(),
                    index_document: opened.documents.first().cloned().unwrap(),
                    inventory_document: opened.documents.first().cloned().unwrap(),
                    source_documents: Vec::new(),
                    source_root_identity_canonical_json: "{}".into(),
                    reason: "test".into(),
                })
                .unwrap_err()
                .code,
            "WORKSPACE_READ_ONLY"
        );
        write_json_file(
            &root.join(".assetforge/lock/metadata.json"),
            &serde_json::json!({"processId": 999999, "diagnosticOnly": true}),
        )
        .unwrap();
        let mut third = WorkspaceManager::new(recent.with_extension("third.json"));
        assert_eq!(
            third
                .open(WorkspaceOpenRequest {
                    root_path: root.display().to_string(),
                    allow_read_only: false
                })
                .unwrap_err()
                .code,
            "WORKSPACE_LOCKED"
        );
        second
            .close(SessionRequest {
                session_id: reader.session_id,
            })
            .unwrap();
        writer
            .close(SessionRequest {
                session_id: opened.session_id,
            })
            .unwrap();
        let reopened = third
            .open(WorkspaceOpenRequest {
                root_path: root.display().to_string(),
                allow_read_only: false,
            })
            .unwrap();
        assert_eq!(reopened.access, "writer");
        third
            .close(SessionRequest {
                session_id: reopened.session_id,
            })
            .unwrap();
        cleanup(&root, &recent);
        for extra in [
            recent.with_extension("second.json"),
            recent.with_extension("third.json"),
        ] {
            if extra.exists() {
                fs::remove_file(extra).unwrap();
            }
        }
    }

    fn hidden_hash_for_test() -> String {
        "0".repeat(64)
    }

    #[test]
    fn dropped_writer_releases_os_lock_even_when_metadata_remains() {
        let (root, recent, writer, opened, _) = create_fixture("manager-crash-release", None);
        assert!(root.join(".assetforge/session.json").exists());
        drop(writer);
        let mut recovered = WorkspaceManager::new(recent.with_extension("recovered.json"));
        let session = recovered
            .open(WorkspaceOpenRequest {
                root_path: root.display().to_string(),
                allow_read_only: false,
            })
            .unwrap();
        assert_eq!(session.access, "writer");
        recovered
            .close(SessionRequest {
                session_id: session.session_id,
            })
            .unwrap();
        assert!(!root.join(".assetforge/session.json").exists());
        cleanup(&root, &recent);
        let extra = recent.with_extension("recovered.json");
        if extra.exists() {
            fs::remove_file(extra).unwrap();
        }
        drop(opened);
    }

    #[test]
    fn checkpoint_and_restore_append_history_without_moving_backwards() {
        let (root, recent, mut manager, opened, first) = create_fixture("manager-revisions", None);
        let second = generation(
            &first.index.workspace_id,
            1,
            vec![first.revision.revision_id.clone()],
            "user",
            None,
            None,
        );
        let checkpoint = manager
            .checkpoint(CheckpointRequest {
                session_id: opened.session_id.clone(),
                expected_index_sha256: opened.index_sha256.clone(),
                index_document: second.index_document.clone(),
                inventory_document: second.inventory_document.clone(),
                source_documents: second.source_documents.clone(),
                source_root_identity_canonical_json: second.source_identity.clone(),
                reason: "parameter-change".into(),
                revision_document: second.revision_document.clone(),
                revision_identity_canonical_json: second.revision_identity.clone(),
                refs_document: second.refs_document.clone(),
            })
            .unwrap();
        let third = generation(
            &first.index.workspace_id,
            0,
            vec![second.revision.revision_id.clone()],
            "restore",
            Some(first.revision.revision_id.clone()),
            None,
        );
        let restored = manager
            .restore_revision(RestoreRevisionRequest {
                session_id: opened.session_id.clone(),
                source_revision_id: first.revision.revision_id.clone(),
                expected_index_sha256: checkpoint.index_sha256,
                index_document: third.index_document.clone(),
                inventory_document: third.inventory_document.clone(),
                source_documents: third.source_documents.clone(),
                source_root_identity_canonical_json: third.source_identity.clone(),
                revision_document: third.revision_document.clone(),
                revision_identity_canonical_json: third.revision_identity.clone(),
                refs_document: third.refs_document.clone(),
            })
            .unwrap();
        assert_eq!(
            restored.head_revision_id.as_deref(),
            Some(third.revision.revision_id.as_str())
        );
        let snapshot = manager
            .read(WorkspaceReadRequest {
                session_id: opened.session_id.clone(),
                revision_id: None,
            })
            .unwrap();
        assert_eq!(snapshot.revisions.len(), 3);
        assert!(snapshot
            .revisions
            .iter()
            .any(|record| record.revision_id == second.revision.revision_id));
        assert_eq!(
            snapshot
                .revisions
                .iter()
                .find(|record| record.revision_id == third.revision.revision_id)
                .unwrap()
                .restored_from_revision_id
                .as_deref(),
            Some(first.revision.revision_id.as_str())
        );
        manager
            .close(SessionRequest {
                session_id: opened.session_id,
            })
            .unwrap();
        cleanup(&root, &recent);
    }

    #[test]
    #[ignore = "requires freshly generated six-document ASSET_FORGE_NATIVE_CATALOG_FIXTURE"]
    fn corrected_catalog_real_native_lifecycle() {
        let fixture_path =
            std::env::var("ASSET_FORGE_NATIVE_CATALOG_FIXTURE").expect("fixture path");
        let fixture: Value = serde_json::from_slice(&fs::read(fixture_path).unwrap()).unwrap();
        let before_docs: Vec<CanonicalDocument> =
            serde_json::from_value(fixture["beforeDocuments"].clone()).unwrap();
        let after_docs: Vec<CanonicalDocument> =
            serde_json::from_value(fixture["afterDocuments"].clone()).unwrap();
        let catalog_doc = after_docs
            .iter()
            .find(|doc| doc.path == "source/catalog.json")
            .unwrap();
        let catalog: Value = serde_json::from_str(&catalog_doc.canonical_json).unwrap();
        assert_eq!(catalog["schemaVersion"], "3.0");
        assert!(catalog["ledgers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|ledger| ledger["decisions"]
                .as_array()
                .unwrap()
                .iter()
                .any(|decision| decision["disposition"] == "accepted")));
        let root = create_test_root("corrected-catalog-native");
        remove_test_root(&root);
        let fork_root = create_test_root("corrected-catalog-fork");
        remove_test_root(&fork_root);
        let imported_root = create_test_root("corrected-catalog-import");
        remove_test_root(&imported_root);
        let recent = root.with_extension("recent.json");
        let archive = root.with_extension("forgeworkspace.zip");
        let mut manager = WorkspaceManager::new(recent.clone());
        let workspace_id = sha256_bytes(b"corrected-catalog-native");
        let first =
            generation_from_documents(&workspace_id, 0, vec![], "user", None, None, before_docs);
        let opened = manager
            .create(WorkspaceCreateRequest {
                root_path: root.display().to_string(),
                index_document: first.index_document.clone(),
                inventory_document: first.inventory_document.clone(),
                source_documents: first.source_documents.clone(),
                source_root_identity_canonical_json: first.source_identity.clone(),
                refs_document: first.refs_document.clone(),
                initial_revision_document: first.revision_document.clone(),
                revision_identity_canonical_json: first.revision_identity.clone(),
                browser_migration_marker: None,
            })
            .unwrap();
        let second = generation_from_documents(
            &workspace_id,
            1,
            vec![first.revision.revision_id.clone()],
            "user",
            None,
            None,
            after_docs.clone(),
        );
        manager
            .checkpoint(CheckpointRequest {
                session_id: opened.session_id.clone(),
                expected_index_sha256: opened.index_sha256,
                index_document: second.index_document.clone(),
                inventory_document: second.inventory_document.clone(),
                source_documents: second.source_documents.clone(),
                source_root_identity_canonical_json: second.source_identity.clone(),
                reason: "mapping-accepted".into(),
                revision_document: second.revision_document.clone(),
                revision_identity_canonical_json: second.revision_identity.clone(),
                refs_document: second.refs_document.clone(),
            })
            .unwrap();
        manager
            .close(SessionRequest {
                session_id: opened.session_id,
            })
            .unwrap();
        let reopened = manager
            .open(WorkspaceOpenRequest {
                root_path: root.display().to_string(),
                allow_read_only: false,
            })
            .unwrap();
        assert_eq!(reopened.revisions.len(), 2);
        assert_eq!(
            serde_json::to_value(&reopened.documents).unwrap(),
            serde_json::to_value(&after_docs).unwrap()
        );
        let prior = manager
            .read(WorkspaceReadRequest {
                session_id: reopened.session_id.clone(),
                revision_id: Some(first.revision.revision_id.clone()),
            })
            .unwrap();
        assert_ne!(
            prior.inventory.source_root_hash,
            reopened.inventory.source_root_hash
        );
        assert_eq!(
            serde_json::to_value(&prior.documents).unwrap(),
            serde_json::to_value(&first.source_documents).unwrap()
        );
        let forked = manager
            .fork(ForkRequest {
                session_id: reopened.session_id.clone(),
                revision_id: second.revision.revision_id.clone(),
                target_root_path: fork_root.display().to_string(),
                new_workspace_id: "d".repeat(64),
            })
            .unwrap();
        assert_eq!(
            serde_json::to_value(&forked.documents).unwrap(),
            serde_json::to_value(&after_docs).unwrap()
        );
        // Export the original lineage so both pre-review and accepted checkpoints are retained.
        let exported = manager
            .export_portable(PortableExportRequest {
                session_id: reopened.session_id.clone(),
                archive_path: archive.display().to_string(),
            })
            .unwrap();
        assert_eq!(exported.archive_sha256, read_file_hash(&archive).unwrap());
        let imported = manager
            .import_portable(PortableImportRequest {
                archive_path: archive.display().to_string(),
                target_root_path: imported_root.display().to_string(),
                new_workspace_id: "e".repeat(64),
            })
            .unwrap();
        assert_eq!(imported.revisions.len(), 2);
        assert_eq!(
            serde_json::to_value(&imported.documents).unwrap(),
            serde_json::to_value(&after_docs).unwrap()
        );
        assert_eq!(
            manager
                .cache_stats(SessionRequest {
                    session_id: imported.session_id.clone()
                })
                .unwrap()
                .entry_count,
            0
        );
        assert!(manager
            .verify(SessionRequest {
                session_id: imported.session_id.clone()
            })
            .unwrap()
            .errors
            .is_empty());
        for session_id in [reopened.session_id, forked.session_id, imported.session_id] {
            manager.close(SessionRequest { session_id }).unwrap();
        }
        fs::remove_file(archive).unwrap();
        remove_test_root(&fork_root);
        remove_test_root(&imported_root);
        cleanup(&root, &recent);
    }

    #[test]
    #[ignore = "requires freshly generated collection ASSET_FORGE_COLLECTION_FIXTURE"]
    fn collection_real_native_lifecycle() {
        let fixture_path = std::env::var("ASSET_FORGE_COLLECTION_FIXTURE").expect("fixture path");
        let fixture: Value = serde_json::from_slice(&fs::read(fixture_path).unwrap()).unwrap();
        let before_docs: Vec<CanonicalDocument> =
            serde_json::from_value(fixture["beforeDocuments"].clone()).unwrap();
        let after_docs: Vec<CanonicalDocument> =
            serde_json::from_value(fixture["afterDocuments"].clone()).unwrap();
        let root = create_test_root("collection-native");
        remove_test_root(&root);
        let fork_root = create_test_root("collection-fork");
        remove_test_root(&fork_root);
        let imported_root = create_test_root("collection-import");
        remove_test_root(&imported_root);
        let recent = root.with_extension("recent.json");
        let archive = root.with_extension("forgeworkspace.zip");
        let mut manager = WorkspaceManager::new(recent.clone());
        let workspace_id = sha256_bytes(b"collection-native");
        let first =
            generation_from_documents(&workspace_id, 0, vec![], "user", None, None, before_docs);
        let opened = manager
            .create(WorkspaceCreateRequest {
                root_path: root.display().to_string(),
                index_document: first.index_document.clone(),
                inventory_document: first.inventory_document.clone(),
                source_documents: first.source_documents.clone(),
                source_root_identity_canonical_json: first.source_identity.clone(),
                refs_document: first.refs_document.clone(),
                initial_revision_document: first.revision_document.clone(),
                revision_identity_canonical_json: first.revision_identity.clone(),
                browser_migration_marker: None,
            })
            .unwrap();
        let second = generation_from_documents(
            &workspace_id,
            1,
            vec![first.revision.revision_id.clone()],
            "user",
            None,
            None,
            after_docs.clone(),
        );
        let saved = manager
            .save_working_copy(SaveWorkingCopyRequest {
                session_id: opened.session_id.clone(),
                expected_index_sha256: opened.index_sha256.clone(),
                index_document: {
                    let mut index = second.index.clone();
                    index.head_revision_id = first.index.head_revision_id.clone();
                    document(WORKSPACE_INDEX_PATH, "workspace-index", &index)
                },
                inventory_document: second.inventory_document.clone(),
                source_documents: second.source_documents.clone(),
                source_root_identity_canonical_json: second.source_identity.clone(),
                reason: "collection-save".into(),
            })
            .unwrap();
        assert!(saved.write_count > 0);
        manager
            .checkpoint(CheckpointRequest {
                session_id: opened.session_id.clone(),
                expected_index_sha256: saved.index_sha256,
                index_document: second.index_document.clone(),
                inventory_document: second.inventory_document.clone(),
                source_documents: second.source_documents.clone(),
                source_root_identity_canonical_json: second.source_identity.clone(),
                reason: "collection-saved".into(),
                revision_document: second.revision_document.clone(),
                revision_identity_canonical_json: second.revision_identity.clone(),
                refs_document: second.refs_document.clone(),
            })
            .unwrap();
        manager
            .close(SessionRequest {
                session_id: opened.session_id,
            })
            .unwrap();
        let reopened = manager
            .open(WorkspaceOpenRequest {
                root_path: root.display().to_string(),
                allow_read_only: false,
            })
            .unwrap();
        assert_eq!(reopened.revisions.len(), 2);
        assert_eq!(
            serde_json::to_value(&reopened.documents).unwrap(),
            serde_json::to_value(&after_docs).unwrap()
        );
        let prior = manager
            .read(WorkspaceReadRequest {
                session_id: reopened.session_id.clone(),
                revision_id: Some(first.revision.revision_id.clone()),
            })
            .unwrap();
        assert_ne!(
            prior.inventory.source_root_hash,
            reopened.inventory.source_root_hash
        );
        assert_eq!(
            serde_json::to_value(&prior.documents).unwrap(),
            serde_json::to_value(&first.source_documents).unwrap()
        );
        let mut restored = generation_from_documents(
            &workspace_id,
            2,
            vec![second.revision.revision_id.clone()],
            "restore",
            Some(first.revision.revision_id.clone()),
            None,
            first.source_documents.clone(),
        );
        let rejected = manager
            .restore_revision(RestoreRevisionRequest {
                session_id: reopened.session_id.clone(),
                source_revision_id: first.revision.revision_id.clone(),
                expected_index_sha256: reopened.index_sha256.clone(),
                index_document: restored.index_document.clone(),
                inventory_document: restored.inventory_document.clone(),
                source_documents: restored.source_documents.clone(),
                source_root_identity_canonical_json: restored.source_identity.clone(),
                revision_document: restored.revision_document.clone(),
                revision_identity_canonical_json: restored.revision_identity.clone(),
                refs_document: restored.refs_document.clone(),
            })
            .unwrap_err();
        assert_eq!(rejected.code, "WORKSPACE_SCHEMA_DOWNGRADE_REJECTED");
        assert_eq!(
            sha256_bytes(&fs::read(root.join(WORKSPACE_INDEX_PATH)).unwrap()),
            reopened.index_sha256
        );
        let mut restored_index: WorkspaceIndex =
            serde_json::from_str(&restored.index_document.canonical_json).unwrap();
        restored_index.schema_version = "2.0".into();
        restored.index_document =
            document(WORKSPACE_INDEX_PATH, "workspace-index", &restored_index);
        manager
            .restore_revision(RestoreRevisionRequest {
                session_id: reopened.session_id.clone(),
                source_revision_id: first.revision.revision_id.clone(),
                expected_index_sha256: reopened.index_sha256.clone(),
                index_document: restored.index_document.clone(),
                inventory_document: restored.inventory_document.clone(),
                source_documents: restored.source_documents.clone(),
                source_root_identity_canonical_json: restored.source_identity.clone(),
                revision_document: restored.revision_document.clone(),
                revision_identity_canonical_json: restored.revision_identity.clone(),
                refs_document: restored.refs_document.clone(),
            })
            .unwrap();
        let restored_open = manager
            .read(WorkspaceReadRequest {
                session_id: reopened.session_id.clone(),
                revision_id: None,
            })
            .unwrap();
        assert!(restored_open
            .documents
            .iter()
            .all(|entry| entry.kind != "collection"));
        let restored_collection = generation_from_documents(
            &workspace_id,
            3,
            vec![restored.revision.revision_id.clone()],
            "restore",
            Some(second.revision.revision_id.clone()),
            None,
            after_docs.clone(),
        );
        manager
            .restore_revision(RestoreRevisionRequest {
                session_id: reopened.session_id.clone(),
                source_revision_id: second.revision.revision_id.clone(),
                expected_index_sha256: restored_open.index_sha256,
                index_document: restored_collection.index_document.clone(),
                inventory_document: restored_collection.inventory_document.clone(),
                source_documents: restored_collection.source_documents.clone(),
                source_root_identity_canonical_json: restored_collection.source_identity.clone(),
                revision_document: restored_collection.revision_document.clone(),
                revision_identity_canonical_json: restored_collection.revision_identity.clone(),
                refs_document: restored_collection.refs_document.clone(),
            })
            .unwrap();
        let forked = manager
            .fork(ForkRequest {
                session_id: reopened.session_id.clone(),
                revision_id: second.revision.revision_id.clone(),
                target_root_path: fork_root.display().to_string(),
                new_workspace_id: "d".repeat(64),
            })
            .unwrap();
        assert_eq!(
            serde_json::to_value(&forked.documents).unwrap(),
            serde_json::to_value(&after_docs).unwrap()
        );
        // Export the original lineage so both pre-review and accepted checkpoints are retained.
        let exported = manager
            .export_portable(PortableExportRequest {
                session_id: reopened.session_id.clone(),
                archive_path: archive.display().to_string(),
            })
            .unwrap();
        assert_eq!(exported.archive_sha256, read_file_hash(&archive).unwrap());
        let imported = manager
            .import_portable(PortableImportRequest {
                archive_path: archive.display().to_string(),
                target_root_path: imported_root.display().to_string(),
                new_workspace_id: "e".repeat(64),
            })
            .unwrap();
        assert_eq!(imported.revisions.len(), 4);
        assert_eq!(
            serde_json::to_value(&imported.documents).unwrap(),
            serde_json::to_value(&after_docs).unwrap()
        );
        assert_eq!(
            manager
                .cache_stats(SessionRequest {
                    session_id: imported.session_id.clone()
                })
                .unwrap()
                .entry_count,
            0
        );
        assert!(manager
            .verify(SessionRequest {
                session_id: imported.session_id.clone()
            })
            .unwrap()
            .errors
            .is_empty());
        for session_id in [reopened.session_id, forked.session_id, imported.session_id] {
            manager.close(SessionRequest { session_id }).unwrap();
        }
        fs::remove_file(archive).unwrap();
        remove_test_root(&fork_root);
        remove_test_root(&imported_root);
        cleanup(&root, &recent);
        let migration_root = create_test_root("collection-browser-migration");
        remove_test_root(&migration_root);
        let migration_recent = migration_root.with_extension("recent.json");
        let provenance = MigrationProvenance {
            legacy_schema_version: 2,
            legacy_source_hash: sha256_bytes(
                serde_json::to_string(&fixture["state"]).unwrap().as_bytes(),
            ),
            browser_recovery_retained: true,
        };
        let migrated = generation_from_documents(
            &sha256_bytes(b"collection-browser-migration"),
            0,
            vec![],
            "migration",
            None,
            Some(provenance.clone()),
            after_docs.clone(),
        );
        let mut migration_manager = WorkspaceManager::new(migration_recent.clone());
        let migration_open = migration_manager
            .create(WorkspaceCreateRequest {
                root_path: migration_root.display().to_string(),
                index_document: migrated.index_document,
                inventory_document: migrated.inventory_document,
                source_documents: migrated.source_documents,
                source_root_identity_canonical_json: migrated.source_identity,
                refs_document: migrated.refs_document,
                initial_revision_document: migrated.revision_document,
                revision_identity_canonical_json: migrated.revision_identity,
                browser_migration_marker: Some(provenance.clone()),
            })
            .unwrap();
        migration_manager
            .close(SessionRequest {
                session_id: migration_open.session_id,
            })
            .unwrap();
        let migration_reopen = migration_manager
            .open(WorkspaceOpenRequest {
                root_path: migration_root.display().to_string(),
                allow_read_only: false,
            })
            .unwrap();
        assert_eq!(
            serde_json::to_value(&migration_reopen.documents).unwrap(),
            serde_json::to_value(&after_docs).unwrap()
        );
        let marker: MigrationProvenance =
            read_json(&migration_root.join(".assetforge/migration.json")).unwrap();
        assert_eq!(marker, provenance);
        assert_eq!(
            migration_reopen.revisions[0].migration.as_ref(),
            Some(&provenance)
        );
        migration_manager
            .close(SessionRequest {
                session_id: migration_reopen.session_id,
            })
            .unwrap();
        cleanup(&migration_root, &migration_recent);
    }

    #[test]
    fn named_line_switch_atomically_restores_its_head_without_new_revision() {
        let (root, recent, mut manager, opened, first) =
            create_fixture("manager-line-switch", None);
        let second = generation(
            &first.index.workspace_id,
            1,
            vec![first.revision.revision_id.clone()],
            "user",
            None,
            None,
        );
        let checkpoint = manager
            .checkpoint(CheckpointRequest {
                session_id: opened.session_id.clone(),
                expected_index_sha256: opened.index_sha256.clone(),
                index_document: second.index_document.clone(),
                inventory_document: second.inventory_document.clone(),
                source_documents: second.source_documents.clone(),
                source_root_identity_canonical_json: second.source_identity.clone(),
                reason: "parameter-change".into(),
                revision_document: second.revision_document.clone(),
                revision_identity_canonical_json: second.revision_identity.clone(),
                refs_document: second.refs_document.clone(),
            })
            .unwrap();
        let mut next_index = second.index.clone();
        next_index.updated_at = "2026-01-04T00:00:00Z".into();
        next_index.active_line = "baseline".into();
        next_index.head_revision_id = Some(first.revision.revision_id.clone());
        next_index.source_root_hash = first.index.source_root_hash.clone();
        let refs = RevisionRefs {
            schema_version: "1.0".into(),
            active_line: "baseline".into(),
            lines: vec![
                RevisionLine {
                    name: "baseline".into(),
                    head_revision_id: Some(first.revision.revision_id.clone()),
                },
                RevisionLine {
                    name: "main".into(),
                    head_revision_id: Some(second.revision.revision_id.clone()),
                },
            ],
            labels: Vec::new(),
        };
        let switched = manager
            .switch_revision_line(SwitchRevisionLineRequest {
                session_id: opened.session_id.clone(),
                expected_index_sha256: checkpoint.index_sha256,
                index_document: document(WORKSPACE_INDEX_PATH, "workspace-index", &next_index),
                inventory_document: first.inventory_document.clone(),
                source_documents: first.source_documents.clone(),
                source_root_identity_canonical_json: first.source_identity.clone(),
                refs_document: document(REVISION_REFS_PATH, "revision-refs", &refs),
            })
            .unwrap();
        assert_eq!(
            switched.head_revision_id.as_deref(),
            Some(first.revision.revision_id.as_str())
        );
        let snapshot = manager
            .read(WorkspaceReadRequest {
                session_id: opened.session_id.clone(),
                revision_id: None,
            })
            .unwrap();
        assert_eq!(snapshot.index.active_line, "baseline");
        assert_eq!(
            snapshot.index.source_root_hash,
            first.index.source_root_hash
        );
        assert_eq!(snapshot.revisions.len(), 2);
        manager
            .close(SessionRequest {
                session_id: opened.session_id,
            })
            .unwrap();
        cleanup(&root, &recent);
    }

    #[test]
    fn external_index_change_fails_compare_and_swap_before_mutation() {
        let (root, recent, mut manager, opened, first) = create_fixture("manager-cas", None);
        fs::write(root.join(WORKSPACE_INDEX_PATH), b"{\"external\":true}\n").unwrap();
        let second = generation(
            &first.index.workspace_id,
            1,
            vec![first.revision.revision_id.clone()],
            "user",
            None,
            None,
        );
        let error = manager
            .save_working_copy(SaveWorkingCopyRequest {
                session_id: opened.session_id.clone(),
                expected_index_sha256: opened.index_sha256,
                index_document: second.index_document,
                inventory_document: second.inventory_document,
                source_documents: second.source_documents,
                source_root_identity_canonical_json: second.source_identity,
                reason: "parameter-change".into(),
            })
            .unwrap_err();
        assert_eq!(error.code, "EXTERNAL_WORKSPACE_CONFLICT");
        drop(manager);
        cleanup(&root, &recent);
    }

    #[test]
    fn migration_provenance_is_required_and_browser_recovery_is_retained() {
        let marker = MigrationProvenance {
            legacy_schema_version: 1,
            legacy_source_hash: "a".repeat(64),
            browser_recovery_retained: true,
        };
        let (root, recent, mut manager, opened, first) =
            create_fixture("manager-migration", Some(marker.clone()));
        let persisted: MigrationProvenance =
            read_json(&root.join(".assetforge/migration.json")).unwrap();
        assert_eq!(persisted, marker);
        assert_eq!(first.revision.author_kind, "migration");
        manager
            .close(SessionRequest {
                session_id: opened.session_id,
            })
            .unwrap();
        cleanup(&root, &recent);
    }

    #[test]
    fn invalid_or_failed_migration_leaves_source_and_target_recoverable_for_retry() {
        let root = create_test_root("manager-migration-retry");
        remove_test_root(&root);
        let recent = root.with_extension("recent.json");
        let workspace_id = sha256_bytes(b"manager-migration-retry");
        let invalid_marker = MigrationProvenance {
            legacy_schema_version: 1,
            legacy_source_hash: "a".repeat(64),
            browser_recovery_retained: false,
        };
        let invalid = generation(
            &workspace_id,
            0,
            Vec::new(),
            "migration",
            None,
            Some(invalid_marker.clone()),
        );
        let mut manager = WorkspaceManager::new(recent.clone());
        let error = manager
            .create(WorkspaceCreateRequest {
                root_path: root.display().to_string(),
                index_document: invalid.index_document,
                inventory_document: invalid.inventory_document,
                source_documents: invalid.source_documents,
                source_root_identity_canonical_json: invalid.source_identity,
                refs_document: invalid.refs_document,
                initial_revision_document: invalid.revision_document,
                revision_identity_canonical_json: invalid.revision_identity,
                browser_migration_marker: Some(invalid_marker),
            })
            .unwrap_err();
        assert_eq!(error.code, "MIGRATION_PROVENANCE_INVALID");
        assert!(!root.exists());

        let retained_marker = MigrationProvenance {
            legacy_schema_version: 1,
            legacy_source_hash: "a".repeat(64),
            browser_recovery_retained: true,
        };
        let valid = generation(
            &workspace_id,
            0,
            Vec::new(),
            "migration",
            None,
            Some(retained_marker.clone()),
        );
        let opened = manager
            .create(WorkspaceCreateRequest {
                root_path: root.display().to_string(),
                index_document: valid.index_document,
                inventory_document: valid.inventory_document,
                source_documents: valid.source_documents,
                source_root_identity_canonical_json: valid.source_identity,
                refs_document: valid.refs_document,
                initial_revision_document: valid.revision_document,
                revision_identity_canonical_json: valid.revision_identity,
                browser_migration_marker: Some(retained_marker),
            })
            .unwrap();
        assert!(root.join(".assetforge/migration.json").exists());
        manager
            .close(SessionRequest {
                session_id: opened.session_id,
            })
            .unwrap();
        cleanup(&root, &recent);
    }

    #[test]
    fn open_rejects_corrupt_revision_objects_and_reports_unreachable_objects() {
        let (root, recent, mut manager, opened, first) =
            create_fixture("manager-open-verification", None);
        let orphan_path = root
            .join("revisions/objects/sha256/ff")
            .join(format!("{}.json", "f".repeat(64)));
        fs::create_dir_all(orphan_path.parent().unwrap()).unwrap();
        fs::write(&orphan_path, b"orphan\n").unwrap();
        let verification = manager
            .verify(SessionRequest {
                session_id: opened.session_id.clone(),
            })
            .unwrap();
        assert_eq!(verification.unreachable_revision_objects.len(), 1);
        manager
            .close(SessionRequest {
                session_id: opened.session_id,
            })
            .unwrap();
        fs::write(
            root.join(
                first
                    .revision
                    .content_objects
                    .first()
                    .unwrap()
                    .object_path
                    .replace('/', std::path::MAIN_SEPARATOR_STR),
            ),
            b"tampered\n",
        )
        .unwrap();
        let error = manager
            .open(WorkspaceOpenRequest {
                root_path: root.display().to_string(),
                allow_read_only: false,
            })
            .unwrap_err();
        assert_eq!(error.code, "REVISION_OBJECT_CORRUPT");
        cleanup(&root, &recent);
    }

    #[test]
    fn portable_round_trip_excludes_internal_state_and_creates_new_identity() {
        let (root, recent, mut manager, opened, first) = create_fixture("manager-portable", None);
        for (kind, id) in [
            ("build", "build_portable"),
            ("publication", "publication_portable"),
        ] {
            let binding = build_binding(&first, kind, id);
            manager
                .record_build(RecordBuildRequest {
                    session_id: opened.session_id.clone(),
                    build_record_document: immutable_record_document(&binding),
                    binding,
                })
                .unwrap();
        }
        let before = manager
            .verify(SessionRequest {
                session_id: opened.session_id.clone(),
            })
            .unwrap();
        assert_eq!(
            (
                before.verified_build_records,
                before.verified_publication_records
            ),
            (1, 1)
        );
        let archive = std::env::temp_dir().join(format!(
            "asset-forge-portable-{}.forgeworkspace.zip",
            SESSION_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let target = create_test_root("manager-portable-import");
        remove_test_root(&target);
        let exported = manager
            .export_portable(PortableExportRequest {
                session_id: opened.session_id.clone(),
                archive_path: archive.display().to_string(),
            })
            .unwrap();
        assert_eq!(exported.archive_sha256, read_file_hash(&archive).unwrap());
        let file = File::open(&archive).unwrap();
        let mut zip = zip::ZipArchive::new(file).unwrap();
        let names = (0..zip.len())
            .map(|index| zip.by_index(index).unwrap().name().to_string())
            .collect::<Vec<_>>();
        assert!(names.iter().all(|name| !name.starts_with(".assetforge/")));
        assert!(names.iter().all(|name| name.ends_with(".json")));
        assert!(names
            .iter()
            .any(|name| name == "builds/records/build_portable.json"));
        assert!(names
            .iter()
            .any(|name| name == "builds/publications/publication_portable.json"));
        let imported = manager
            .import_portable(PortableImportRequest {
                archive_path: archive.display().to_string(),
                target_root_path: target.display().to_string(),
                new_workspace_id: "f".repeat(64),
            })
            .unwrap();
        assert_eq!(imported.index.workspace_id, "f".repeat(64));
        assert_eq!(
            imported.index.source_root_hash,
            first.index.source_root_hash
        );
        assert_eq!(imported.revisions.len(), 1);
        assert_eq!(imported.build_records.len(), 1);
        let mut rebound = build_binding(&first, "build", "build_portable");
        rebound.workspace_id = imported.index.workspace_id.clone();
        let rebound_result = manager
            .record_build(RecordBuildRequest {
                session_id: imported.session_id.clone(),
                build_record_document: immutable_record_document(&rebound),
                binding: rebound,
            })
            .unwrap();
        assert!(rebound_result.written_paths.is_empty());
        assert_eq!(
            manager
                .cache_stats(SessionRequest {
                    session_id: imported.session_id.clone()
                })
                .unwrap()
                .entry_count,
            0
        );
        let imported_verification = manager
            .verify(SessionRequest {
                session_id: imported.session_id.clone(),
            })
            .unwrap();
        assert_eq!(
            (
                imported_verification.verified_build_records,
                imported_verification.verified_publication_records
            ),
            (1, 1)
        );
        manager
            .close(SessionRequest {
                session_id: imported.session_id,
            })
            .unwrap();
        manager
            .close(SessionRequest {
                session_id: opened.session_id,
            })
            .unwrap();
        cleanup(&root, &recent);
        remove_test_root(&target);
        fs::remove_file(archive).unwrap();
    }

    #[test]
    fn immutable_build_records_fail_closed_on_conflict_and_relationship_drift() {
        let (root, recent, mut manager, opened, first) =
            create_fixture("manager-build-binding", None);
        let binding = build_binding(&first, "build", "build_verified");
        let record = immutable_record_document(&binding);
        let first_write = manager
            .record_build(RecordBuildRequest {
                session_id: opened.session_id.clone(),
                binding: binding.clone(),
                build_record_document: record.clone(),
            })
            .unwrap();
        assert_eq!(first_write.write_count, 1);
        let second_write = manager
            .record_build(RecordBuildRequest {
                session_id: opened.session_id.clone(),
                binding: binding.clone(),
                build_record_document: record,
            })
            .unwrap();
        assert_eq!(second_write.write_count, 0);
        let path = root.join("builds/records/build_verified.json");
        let mut changed: Value = read_json(&path).unwrap();
        changed["buildRecord"]["targetProfile"] = Value::String("changed-target".into());
        fs::write(
            &path,
            format!("{}\n", serde_json::to_string_pretty(&changed).unwrap()),
        )
        .unwrap();
        assert_eq!(
            manager
                .verify(SessionRequest {
                    session_id: opened.session_id.clone()
                })
                .unwrap_err()
                .code,
            "BUILD_RECORD_BINDING_MISMATCH"
        );
        drop(manager);
        cleanup(&root, &recent);
    }
}
