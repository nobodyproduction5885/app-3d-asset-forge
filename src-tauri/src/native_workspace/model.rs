use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CanonicalDocument {
    pub path: String,
    pub kind: String,
    pub canonical_json: String,
    pub sha256: String,
    pub byte_length: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContentObject {
    pub source_path: String,
    pub kind: String,
    pub sha256: String,
    pub byte_length: u64,
    pub object_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceInventory {
    pub schema_version: String,
    pub canonicalization: String,
    pub source_root_hash: String,
    pub entries: Vec<ContentObject>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceRootIdentity {
    pub schema_version: String,
    pub canonicalization: String,
    pub entries: Vec<ContentObject>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceIndex {
    pub schema_version: String,
    pub format: String,
    pub workspace_id: String,
    pub workspace_name: String,
    pub created_at: String,
    pub updated_at: String,
    pub active_line: String,
    pub head_revision_id: Option<String>,
    pub source_root_hash: String,
    pub source_inventory_path: String,
    pub source_root_identity_path: String,
    pub revision_refs_path: String,
    pub build_records_path: String,
    pub publication_records_path: String,
    pub cache_index_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VersionSet {
    pub workspace_format: String,
    pub canonical_json: String,
    pub compiler: String,
    pub generator: String,
    pub generator_capability: String,
    pub lod_policy: String,
    pub detail_policy: String,
    pub material_recipe: String,
    pub texture_recipe: String,
    pub presentation: String,
    pub render_profile: String,
    pub family_board: String,
    pub evidence_signature: String,
    pub manifest: String,
    pub package: String,
    pub unreal_adapter: String,
    pub cache_key_contract: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForkedFrom {
    pub workspace_id: String,
    pub revision_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MigrationProvenance {
    pub legacy_schema_version: u32,
    pub legacy_source_hash: String,
    pub browser_recovery_retained: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevisionRecord {
    pub schema_version: String,
    pub revision_id: String,
    pub identity_canonical_sha256: String,
    pub parent_revision_ids: Vec<String>,
    pub active_line: String,
    pub source_root_hash: String,
    pub content_objects: Vec<ContentObject>,
    pub created_at: String,
    pub author_kind: String,
    pub reason: String,
    pub versions: VersionSet,
    pub labels: Vec<String>,
    pub restored_from_revision_id: Option<String>,
    pub forked_from: Option<ForkedFrom>,
    pub migration: Option<MigrationProvenance>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevisionIdentity {
    pub schema_version: String,
    pub parent_revision_ids: Vec<String>,
    pub active_line: String,
    pub source_root_hash: String,
    pub content_objects: Vec<ContentObject>,
    pub author_kind: String,
    pub reason: String,
    pub versions: VersionSet,
    pub labels: Vec<String>,
    pub restored_from_revision_id: Option<String>,
    pub forked_from: Option<ForkedFrom>,
    pub migration: Option<MigrationProvenance>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevisionLine {
    pub name: String,
    pub head_revision_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevisionLabel {
    pub label: String,
    pub revision_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevisionRefs {
    pub schema_version: String,
    pub active_line: String,
    pub lines: Vec<RevisionLine>,
    pub labels: Vec<RevisionLabel>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheKey {
    pub schema_version: String,
    pub contract: String,
    pub scope: String,
    pub source_revision_id: String,
    pub source_root_hash: String,
    pub family_id: String,
    pub candidate_id: String,
    pub candidate_seed: u64,
    pub candidate_parameters_hash: String,
    pub selections_hash: String,
    pub target: String,
    pub quality: String,
    pub versions: VersionSet,
    pub render_environment_fingerprint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CachePayload {
    pub path: String,
    pub sha256: String,
    pub byte_length: u64,
    pub media_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheEntry {
    pub schema_version: String,
    pub cache_key: CacheKey,
    pub cache_key_hash: String,
    pub artifact_kind: String,
    pub dependency_keys: Vec<String>,
    pub source_revision_id: String,
    pub source_root_hash: String,
    pub created_at: String,
    pub last_verified_at: String,
    pub last_accessed_at: String,
    pub byte_size: u64,
    pub payloads: Vec<CachePayload>,
    pub versions: VersionSet,
    pub validation_disposition: String,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BuildBinding {
    pub schema_version: String,
    pub record_kind: String,
    pub workspace_id: String,
    pub revision_id: String,
    pub source_root_hash: String,
    pub cache_key: String,
    pub dependency_keys: Vec<String>,
    pub build_id: String,
    pub recipe_checksum: String,
    pub manifest_checksum: String,
    pub package_checksum: String,
    pub target: String,
    pub quality: String,
    pub technical_eligibility: String,
    pub human_approval: String,
    pub engine_acceptance: String,
    pub project_acceptance: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JournalOperation {
    pub sequence: u64,
    pub path: String,
    pub prior_sha256: Option<String>,
    pub intended_sha256: String,
    pub staged_path: String,
    pub backup_path: String,
    pub promoted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransactionJournal {
    pub schema_version: String,
    pub transaction_id: String,
    pub operation: String,
    pub phase: String,
    pub created_at: String,
    pub workspace_id: String,
    pub operations: Vec<JournalOperation>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecoveryRecord {
    pub transaction_id: String,
    pub operation: String,
    pub phase: String,
    pub classification: String,
    pub conflicting_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceOpenSnapshot {
    pub schema_version: String,
    pub backend_kind: String,
    pub session_id: String,
    pub workspace_root_display: Option<String>,
    pub access: String,
    pub index: WorkspaceIndex,
    pub index_sha256: String,
    pub inventory: SourceInventory,
    pub refs: RevisionRefs,
    pub documents: Vec<CanonicalDocument>,
    pub build_records: Vec<Value>,
    pub revisions: Vec<RevisionRecord>,
    pub recovery: Vec<RecoveryRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceCreateRequest {
    pub root_path: String,
    pub index_document: CanonicalDocument,
    pub inventory_document: CanonicalDocument,
    pub source_documents: Vec<CanonicalDocument>,
    pub source_root_identity_canonical_json: String,
    pub refs_document: CanonicalDocument,
    pub initial_revision_document: CanonicalDocument,
    pub revision_identity_canonical_json: String,
    pub browser_migration_marker: Option<MigrationProvenance>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceOpenRequest {
    pub root_path: String,
    pub allow_read_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceReadRequest {
    pub session_id: String,
    pub revision_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveWorkingCopyRequest {
    pub session_id: String,
    pub expected_index_sha256: String,
    pub index_document: CanonicalDocument,
    pub inventory_document: CanonicalDocument,
    pub source_documents: Vec<CanonicalDocument>,
    pub source_root_identity_canonical_json: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CheckpointRequest {
    pub session_id: String,
    pub expected_index_sha256: String,
    pub index_document: CanonicalDocument,
    pub inventory_document: CanonicalDocument,
    pub source_documents: Vec<CanonicalDocument>,
    pub source_root_identity_canonical_json: String,
    pub reason: String,
    pub revision_document: CanonicalDocument,
    pub revision_identity_canonical_json: String,
    pub refs_document: CanonicalDocument,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RestoreRevisionRequest {
    pub session_id: String,
    pub source_revision_id: String,
    pub expected_index_sha256: String,
    pub index_document: CanonicalDocument,
    pub inventory_document: CanonicalDocument,
    pub source_documents: Vec<CanonicalDocument>,
    pub source_root_identity_canonical_json: String,
    pub revision_document: CanonicalDocument,
    pub revision_identity_canonical_json: String,
    pub refs_document: CanonicalDocument,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateRevisionRefsRequest {
    pub session_id: String,
    pub expected_index_sha256: String,
    pub index_document: CanonicalDocument,
    pub refs_document: CanonicalDocument,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SwitchRevisionLineRequest {
    pub session_id: String,
    pub expected_index_sha256: String,
    pub index_document: CanonicalDocument,
    pub inventory_document: CanonicalDocument,
    pub source_documents: Vec<CanonicalDocument>,
    pub source_root_identity_canonical_json: String,
    pub refs_document: CanonicalDocument,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionRequest {
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RepairRequest {
    pub session_id: String,
    pub transaction_id: String,
    pub action: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceMutationResult {
    pub schema_version: String,
    pub status: String,
    pub session_id: String,
    pub workspace_id: String,
    pub index_sha256: String,
    pub source_root_hash: String,
    pub head_revision_id: Option<String>,
    pub write_count: usize,
    pub written_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceVerificationResult {
    pub schema_version: String,
    pub status: String,
    pub workspace_id: String,
    pub verified_files: u64,
    pub verified_bytes: u64,
    pub reachable_revision_objects: u64,
    pub unreachable_revision_objects: Vec<String>,
    pub verified_build_records: u64,
    pub verified_publication_records: u64,
    pub errors: Vec<crate::native_workspace::WorkspaceError>,
    pub recovery: Vec<RecoveryRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheLookupRequest {
    pub session_id: String,
    pub key: CacheKey,
    pub key_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheQuarantineRequest {
    pub session_id: String,
    pub key_hash: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheQuarantineResult {
    pub schema_version: String,
    pub key_hash: String,
    pub quarantine_path: Option<String>,
    pub removed_from_index: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CachePayloadHandle {
    pub path: String,
    pub byte_length: u64,
    pub sha256: String,
    pub media_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheLookupResult {
    pub schema_version: String,
    pub disposition: String,
    pub key_hash: String,
    pub entry: Option<CacheEntry>,
    pub payload_handles: Vec<CachePayloadHandle>,
    pub errors: Vec<crate::native_workspace::WorkspaceError>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheWriteBeginRequest {
    pub session_id: String,
    pub entry_document: CanonicalDocument,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheWriteBeginResult {
    pub transfer_id: String,
    pub key_hash: String,
    pub max_chunk_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheWriteChunkRequest {
    pub session_id: String,
    pub transfer_id: String,
    pub payload_path: String,
    pub offset: u64,
    pub base64_data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheWriteCommitRequest {
    pub session_id: String,
    pub transfer_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheReadChunkRequest {
    pub session_id: String,
    pub key_hash: String,
    pub payload_path: String,
    pub offset: u64,
    pub length: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheReadChunkResult {
    pub offset: u64,
    pub byte_length: u64,
    pub total_byte_length: u64,
    pub base64_data: String,
    pub eof: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheStats {
    pub schema_version: String,
    pub entry_count: u64,
    pub total_bytes: u64,
    pub bytes_by_kind: BTreeMap<String, u64>,
    pub configured_limit_bytes: u64,
    pub verified_count: u64,
    pub stale_count: u64,
    pub corrupt_count: u64,
    pub orphan_count: u64,
    pub oldest_accessed_at: Option<String>,
    pub newest_accessed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CachePrunePreviewEntry {
    pub key_hash: String,
    pub artifact_kind: String,
    pub byte_size: u64,
    pub reason: String,
    pub last_accessed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CachePrunePreview {
    pub schema_version: String,
    pub preview_id: String,
    pub configured_limit_bytes: u64,
    pub current_bytes: u64,
    pub expected_reclaimed_bytes: u64,
    pub entries: Vec<CachePrunePreviewEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CachePruneRequest {
    pub session_id: String,
    pub limit_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CachePruneApplyRequest {
    pub session_id: String,
    pub preview_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CachePruneResult {
    pub schema_version: String,
    pub preview_id: String,
    pub removed_keys: Vec<String>,
    pub expected_reclaimed_bytes: u64,
    pub actual_reclaimed_bytes: u64,
    pub remaining_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheRepairResult {
    pub schema_version: String,
    pub verified: Vec<String>,
    pub quarantined: Vec<String>,
    pub removed_index_entries: Vec<String>,
    pub indexed_orphans: Vec<String>,
    pub errors: Vec<crate::native_workspace::WorkspaceError>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordBuildRequest {
    pub session_id: String,
    pub binding: BuildBinding,
    pub build_record_document: CanonicalDocument,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableExportRequest {
    pub session_id: String,
    pub archive_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableExportResult {
    pub schema_version: String,
    pub archive_path_display: String,
    pub archive_sha256: String,
    pub byte_length: u64,
    pub entry_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableImportRequest {
    pub archive_path: String,
    pub target_root_path: String,
    pub new_workspace_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForkRequest {
    pub session_id: String,
    pub revision_id: String,
    pub target_root_path: String,
    pub new_workspace_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecentWorkspace {
    pub workspace_id: String,
    pub workspace_name: String,
    pub path_display: String,
    pub last_opened_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecentWorkspaceFile {
    pub schema_version: String,
    pub entries: Vec<RecentWorkspace>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecentRemoveRequest {
    pub workspace_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableManifestEntry {
    pub path: String,
    pub sha256: String,
    pub byte_length: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableManifest {
    pub schema_version: String,
    pub format: String,
    pub workspace_id: String,
    pub source_root_hash: String,
    pub head_revision_id: String,
    pub created_at: String,
    pub entries: Vec<PortableManifestEntry>,
    pub excluded_classes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheIndex {
    pub schema_version: String,
    pub configured_limit_bytes: u64,
    pub entries: Vec<CacheIndexEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheIndexEntry {
    pub key_hash: String,
    pub artifact_kind: String,
    pub byte_size: u64,
    pub status: String,
    pub last_accessed_at: String,
    pub entry_path: String,
}
