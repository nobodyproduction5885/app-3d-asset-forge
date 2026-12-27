"""Asset Forge Unreal 5.3 adapter.

Run this file from an already-open disposable editor. It reads
Saved/AssetForge/import-request.json from the current project and writes a
structured result beside it. The request contains machine-local paths; neither
the request nor the result belongs in source control.
"""

from __future__ import annotations

import copy
import hashlib
import json
import math
import os
import re
import shutil
import sys
import traceback
import zipfile
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any, Dict, Iterable, List, Mapping, Optional, Tuple

# Unreal's Tools > Execute Python Script entry point does not add the selected
# script directory to sys.path. Keep sibling imports deterministic for that
# supported interactive-editor workflow without depending on editor state.
MODULE_DIRECTORY = Path(__file__).resolve().parent
if str(MODULE_DIRECTORY) not in sys.path:
    sys.path.insert(0, str(MODULE_DIRECTORY))

import unreal

from asset_forge_contracts import (
    CONTRACT_PACKAGE_PATHS,
    ContractViolation,
    PLAN_SCHEMA_ID,
    REQUEST_SCHEMA_ID,
    RESULT_SCHEMA_ID,
    classify_scoped_operation_disposition,
    register_schemas,
    scope_plan_for_request,
    validate_archive_inventory,
    validate_manifest_v3,
    validate_plan as validate_plan_contract,
    validate_plan_package_source_parity,
    validate_request as validate_request_contract,
    validate_result as validate_result_contract,
    stable_json,
)
from asset_forge_inspection import (
    ACTOR_TAG_PREFIX,
    GEOMETRY_TAG,
    METADATA_TAG,
    PACKAGE_HASH_TAG_PREFIX,
    SOURCE_METADATA_TAG,
    actor_identity_tag,
    actor_identity_value,
    actor_mesh_path,
    find_texture,
    identity_value,
    inspect_native_state,
    managed_asset_paths,
    native_material_property_bindings,
    native_material_graph_expression_count,
    mesh_geometry_fingerprint,
    package_file_sha256,
    package_hash_tag,
    texture_size,
)


ADAPTER_VERSION = "1.2.0"
REQUEST_RELATIVE_PATH = Path("Saved") / "AssetForge" / "import-request.json"
RESULT_SCHEMA = "asset-forge.unreal-result/1.2.0"
VALID_MODES = {"validate", "registry", "import", "placement", "save", "full"}
# Installed fixture copies keep their trusted contracts beside the adapter.
# Direct repository execution (including the deliberately unsupported
# commandlet boundary probe) resolves the same source-owned schemas without
# requiring a second generated copy inside adapters/unreal.
_FIXTURE_CONTRACT_DIRECTORY = MODULE_DIRECTORY / "contracts"
_REPOSITORY_CONTRACT_DIRECTORY = MODULE_DIRECTORY.parent.parent / "schemas"
LOCAL_CONTRACT_DIRECTORY = (
    _FIXTURE_CONTRACT_DIRECTORY
    if _FIXTURE_CONTRACT_DIRECTORY.is_dir()
    else _REPOSITORY_CONTRACT_DIRECTORY
)


class AdapterFailure(RuntimeError):
    def __init__(self, code: str, operation: str, message: str, asset: Optional[str] = None, category: str = "unexpected"):
        super().__init__(message)
        self.code = code
        self.operation = operation
        self.asset = asset
        self.category = category if category != "unexpected" else failure_category(code)


def failure_category(code: str) -> str:
    if "SCHEMA" in code or code.startswith("UNKNOWN_") or "VERSION" in code:
        return "schema"
    if "ELIGIB" in code or "PRODUCTION_EVIDENCE" in code:
        return "eligibility"
    if "CHECKSUM" in code or "PACKAGE" in code or "ARCHIVE" in code or "ZIP" in code or "MANIFEST" in code or "PLAN" in code:
        return "package"
    if "PATH" in code or "DESTINATION" in code:
        return "path"
    if "CAPABILITY" in code or "PLUGIN" in code:
        return "capability"
    if "CONFLICT" in code or "DRIFT" in code or "PREEXISTING" in code:
        return "conflict"
    if "IMPORT" in code:
        return "import"
    if "MATERIAL" in code or "TEXTURE" in code or "EMISSIVE" in code:
        return "material"
    if "SAVE" in code:
        return "save"
    if any(token in code for token in ("LOD", "SOCKET", "COLLISION", "ACTOR", "ASSEMBLY", "NATIVE", "GEOMETRY", "PLACEMENT")):
        return "native-state"
    if "EXECUTION" in code or "COMMANDLET" in code:
        return "execution"
    return "relationship"


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def empty_verification() -> Dict[str, Any]:
    return {"importedSources": [], "nativeMeshes": [], "materials": [], "textures": [], "assemblies": [], "extraManagedAssets": [], "extraManagedActors": [], "lodFallbacks": []}


def empty_identity() -> Dict[str, Any]:
    return {
        "packageSha256": None, "planChecksum": None, "manifestChecksum": None, "recipeFileChecksum": None, "recipeChecksum": None,
        "familyId": None, "familySlug": None, "buildId": None, "targetProfile": None, "conflictPolicy": None, "destinationRoot": None,
        "sourceAttestation": None,
        "engine": {"version": None, "build": None, "compatibleBuild": None, "branch": None},
        "fixture": {"expectedProject": None, "actualProject": None, "matched": None},
        "plugins": [], "mode": None,
    }


@dataclass
class AdapterResult:
    started_at: str = field(default_factory=utc_now)
    completed_at: Optional[str] = None
    status: str = "succeeded"
    disposition: str = "no-op"
    completed_stages: List[str] = field(default_factory=list)
    verified_assets: List[str] = field(default_factory=list)
    created_assets: List[str] = field(default_factory=list)
    reused_assets: List[str] = field(default_factory=list)
    replaced_assets: List[str] = field(default_factory=list)
    mutated_assets: List[str] = field(default_factory=list)
    placed_actors: List[str] = field(default_factory=list)
    new_actors: List[str] = field(default_factory=list)
    root_assemblies: List[str] = field(default_factory=list)
    write_operation_count: int = 0
    write_operations: List[Dict[str, Any]] = field(default_factory=list)
    save_operation_count: int = 0
    save_operations: List[Dict[str, Any]] = field(default_factory=list)
    dirty_packages_before: List[str] = field(default_factory=list)
    dirty_packages_after: List[str] = field(default_factory=list)
    recoverable_assets: List[str] = field(default_factory=list)
    rollback_operations: List[Dict[str, str]] = field(default_factory=list)
    verification: Dict[str, Any] = field(default_factory=empty_verification)
    observations: Dict[str, Any] = field(default_factory=dict)
    errors: List[Dict[str, str]] = field(default_factory=list)
    identity: Dict[str, Any] = field(default_factory=empty_identity)
    contract_registry: Optional[Mapping[str, Mapping[str, Any]]] = None

    def record_runtime_write(self, kind: str, target: str, detail: str) -> None:
        self.write_operation_count += 1
        self.write_operations.append({"sequence": self.write_operation_count, "kind": kind, "target": target, "detail": detail})

    def record_save(self, kind: str, target: str) -> None:
        self.save_operation_count += 1
        self.save_operations.append({"sequence": self.save_operation_count, "kind": kind, "target": target})

    def record_rollback(self, operation: str, asset: str) -> None:
        candidate = {"operation": operation, "asset": asset, "status": "pending"}
        if candidate not in self.rollback_operations:
            self.rollback_operations.append(candidate)
        if asset not in self.recoverable_assets:
            self.recoverable_assets.append(asset)

    def record_write(self, asset: str, disposition: str = "mutated", detail: str = "asset state write") -> None:
        kind = {"created": "asset-create", "replaced": "asset-replace"}.get(disposition, "asset-mutation")
        self.record_runtime_write(kind, asset, detail)
        if disposition == "created":
            self.created_assets.append(asset)
            self.record_rollback("delete-created-asset", asset)
        elif disposition == "replaced":
            self.replaced_assets.append(asset)
            self.record_rollback("restore-replaced-asset", asset)
        else:
            self.mutated_assets.append(asset)
            self.record_rollback("restore-property", asset)

    def record_actor(self, label: str, root: bool = False) -> None:
        self.record_runtime_write("actor-spawn", label, "spawn assembly actor")
        self.new_actors.append(label)
        self.placed_actors.append(label)
        self.record_rollback("destroy-created-actor", label)
        if root:
            self.root_assemblies.append(label)

    def record_failure(self, failure: AdapterFailure) -> None:
        self.status = "failed"
        if failure.code == "UNSUPPORTED_EXECUTION_ENVIRONMENT":
            self.disposition = "unsupported-execution"
        elif "CONFLICT" in failure.code or "DRIFT" in failure.code:
            self.disposition = "explicit-conflict-failure"
        else:
            self.disposition = "partial-failure"
        operation = {"import": "lod-sources", "reuse": "inspect", "identity": "native-assets"}.get(failure.operation, failure.operation)
        if operation not in {"request", "validate", "registry", "lod-sources", "native-assets", "textures", "materials", "sockets", "collision", "placement", "save", "inspect", "adapter"}:
            operation = "adapter"
        error = {"code": failure.code, "category": failure.category, "operation": operation, "message": sanitize_text(str(failure))}
        if failure.asset:
            error["asset"] = sanitize_text(failure.asset)
        self.errors.append(error)

    def to_dict(self) -> Dict[str, Any]:
        if self.completed_at is None:
            self.completed_at = utc_now()
        return {
            "schemaVersion": "1.2.0",
            "resultSchema": RESULT_SCHEMA,
            "adapterVersion": ADAPTER_VERSION,
            "identity": self.identity,
            "timestamps": {"startedAt": self.started_at, "completedAt": self.completed_at},
            "status": self.status,
            "disposition": self.disposition,
            "completedStages": self.completed_stages,
            "verifiedAssets": sorted(set(self.verified_assets)),
            "createdAssets": sorted(set(self.created_assets)),
            "replacedAssets": sorted(set(self.replaced_assets)),
            "mutatedAssets": sorted(set(self.mutated_assets)),
            "newActors": sorted(set(self.new_actors)),
            "rootAssemblies": sorted(set(self.root_assemblies)),
            "writeOperationCount": self.write_operation_count,
            "writeOperations": self.write_operations,
            "saveOperationCount": self.save_operation_count,
            "saveOperations": self.save_operations,
            "dirtyPackagesBefore": sorted(set(self.dirty_packages_before)),
            "dirtyPackagesAfter": sorted(set(self.dirty_packages_after)),
            "rollback": {
                "required": self.status == "failed" and bool(self.rollback_operations),
                "recoverableAssets": sorted(set(self.recoverable_assets)) if self.status == "failed" else [],
                "performed": False,
                "operations": self.rollback_operations if self.status == "failed" else [],
            },
            "verification": self.verification,
            "errors": self.errors,
        }


def sanitize_text(value: str) -> str:
    value = re.sub(r"[A-Za-z]:[\\/](?:[^\s\"']+[\\/])*[^\s\"']*", "<local-path>", value)
    value = re.sub(r"\\\\[^\\\s]+\\[^\s\"']+", "<network-path>", value)
    return value


def sha256_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def reject_unsupported_process() -> None:
    command_line = str(unreal.SystemLibrary.get_command_line()).lower()
    blocked = ("unrealeditor-cmd", "-run=pythonscript", "-commandlet", "-unattended")
    if any(token in command_line for token in blocked):
        raise AdapterFailure("UNSUPPORTED_EXECUTION_ENVIRONMENT", "request", "The adapter requires an already-running interactive Unreal Editor.")


def project_root() -> Path:
    return Path(unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_dir())).resolve()


def project_identity() -> Tuple[str, Path]:
    project_file = Path(unreal.Paths.convert_relative_path_to_full(unreal.Paths.get_project_file_path())).resolve()
    return project_file.stem, project_file


def required_plugin_snapshot(project_file: Path) -> List[Dict[str, Any]]:
    descriptor = json.loads(project_file.read_text(encoding="utf-8"))
    configured = {entry.get("Name"): bool(entry.get("Enabled")) for entry in descriptor.get("Plugins", []) if isinstance(entry, dict)}
    required = ["InterchangeEditor", "PythonScriptPlugin", "EditorScriptingUtilities"]
    plugin_library = getattr(unreal, "PluginBlueprintLibrary", None)
    is_enabled = getattr(plugin_library, "is_plugin_enabled", None) if plugin_library is not None else None
    snapshot = []
    for name in required:
        runtime_enabled = bool(is_enabled(name)) if callable(is_enabled) else configured.get(name, False)
        snapshot.append({"name": name, "enabled": runtime_enabled, "required": True})
    missing = [entry["name"] for entry in snapshot if not entry["enabled"]]
    if missing:
        raise AdapterFailure("REQUIRED_PLUGIN_DISABLED", "validate", "Disposable fixture lacks required built-in plugins: %s" % ", ".join(missing))
    unexpected_enabled = [name for name, enabled in configured.items() if enabled and name not in required]
    if unexpected_enabled:
        raise AdapterFailure("UNRELATED_PLUGIN_ENABLED", "validate", "Disposable fixture enables unrelated project plugins: %s" % ", ".join(sorted(unexpected_enabled)))
    return snapshot


def dirty_package_paths() -> List[str]:
    packages: List[Any] = []
    utility = getattr(unreal, "EditorLoadingAndSavingUtils", None)
    if utility is not None:
        for method_name in ("get_dirty_content_packages", "get_dirty_map_packages"):
            method = getattr(utility, method_name, None)
            if callable(method):
                try:
                    packages.extend(list(method() or []))
                except Exception:
                    pass
    paths = []
    for package in packages:
        name = package.get_name() if hasattr(package, "get_name") else str(package)
        if name.startswith("/Game/"):
            paths.append(name.split(".", 1)[0])
    return sorted(set(paths))


def load_request() -> Tuple[Dict[str, Any], Path]:
    root = project_root()
    request_path = root / REQUEST_RELATIVE_PATH
    if not request_path.is_file():
        raise AdapterFailure("REQUEST_NOT_FOUND", "request", "Saved/AssetForge/import-request.json is missing.")
    request = json.loads(request_path.read_text(encoding="utf-8"))
    if not isinstance(request, dict):
        raise AdapterFailure("INVALID_REQUEST_SCHEMA", "request", "Adapter request must be a JSON object.")
    return request, request_path.parent


def safe_archive_path(value: str) -> str:
    path = PurePosixPath(value)
    if not value or path.is_absolute() or "\\" in value or any(part in {"", ".", ".."} for part in path.parts) or re.match(r"^[A-Za-z]:", value):
        raise AdapterFailure("UNSAFE_PACKAGE_PATH", "validate", f"Unsafe package path: {value}")
    return value


class PackageReader:
    def __init__(self, location: Path):
        self.location = location.resolve()
        self.archive = zipfile.ZipFile(self.location, "r") if self.location.is_file() else None
        self.names: List[str] = []
        self._validate_inventory()

    def _validate_inventory(self) -> None:
        if self.archive:
            all_members = list(self.archive.infolist())
            inventory = [{"path": member.filename, "directory": member.is_dir(), "encrypted": bool(member.flag_bits & 0x1), "compressionMethod": member.compress_type} for member in all_members]
        else:
            inventory = [{"path": str(path.relative_to(self.location)).replace("\\", "/"), "directory": False, "encrypted": False, "compressionMethod": zipfile.ZIP_STORED} for path in self.location.rglob("*") if path.is_file()]
        try:
            self.names = validate_archive_inventory(inventory)
        except ContractViolation as failure:
            raise AdapterFailure(failure.code, "validate", failure.message, failure.path, failure.category) from failure

    def close(self) -> None:
        if self.archive:
            self.archive.close()

    def read(self, relative: str) -> bytes:
        relative = safe_archive_path(relative)
        if self.archive:
            try:
                return self.archive.read(relative)
            except KeyError as exc:
                raise AdapterFailure("MISSING_PACKAGE_ENTRY", "validate", f"Missing package entry: {relative}") from exc
        candidate = (self.location / PurePosixPath(relative)).resolve()
        if self.location not in candidate.parents or not candidate.is_file():
            raise AdapterFailure("MISSING_PACKAGE_ENTRY", "validate", f"Missing package entry: {relative}")
        return candidate.read_bytes()

    def contains(self, relative: str) -> bool:
        relative = safe_archive_path(relative)
        if self.archive:
            return relative in self.names
        candidate = (self.location / PurePosixPath(relative)).resolve()
        return self.location in candidate.parents and candidate.is_file()

    def materialize(self, relative: str, staging_root: Path) -> Path:
        relative = safe_archive_path(relative)
        if not self.archive:
            return (self.location / PurePosixPath(relative)).resolve()
        destination = (staging_root / PurePosixPath(relative)).resolve()
        if staging_root.resolve() not in destination.parents:
            raise AdapterFailure("UNSAFE_PACKAGE_PATH", "validate", f"Unsafe staged path: {relative}")
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(self.read(relative))
        return destination


def all_destinations(plan: Dict[str, Any]) -> List[str]:
    material_destinations = [
        destination
        for material in plan.get("materials", [])
        for destination in (
            [material["parentDestination"], material["destination"]]
            + [channel["nativeDestination"] for channel in material["channels"] if channel["nativeDestination"] is not None]
        )
    ]
    return material_destinations + [
        destination
        for asset in plan.get("assets", [])
        for destination in ([part["destination"] for part in asset.get("parts", [])] + [lod["importDestination"] for lod in asset.get("lods", [])])
    ]


def load_contract_registry(package: PackageReader) -> Dict[str, Mapping[str, Any]]:
    documents = []
    for schema_id, relative in CONTRACT_PACKAGE_PATHS.items():
        payload = package.read(relative)
        try:
            document = json.loads(payload.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise AdapterFailure("INVALID_CONTRACT_SCHEMA", "validate", f"Packaged contract schema is invalid JSON: {relative}") from error
        trusted_path = LOCAL_CONTRACT_DIRECTORY / Path(relative).name
        try:
            trusted_document = json.loads(trusted_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
            raise AdapterFailure("MISSING_TRUSTED_CONTRACT_SCHEMA", "validate", f"The repository-owned trusted schema cannot be read: {trusted_path.name}") from error
        if stable_json(document) != stable_json(trusted_document):
            raise AdapterFailure("CONTRACT_SCHEMA_MISMATCH", "validate", f"Packaged contract schema differs from the repository-owned trusted schema: {relative}")
        if document.get("$id") != schema_id:
            raise AdapterFailure("CONTRACT_SCHEMA_ID_MISMATCH", "validate", f"Packaged contract schema id differs: {relative}")
        documents.append(document)
    try:
        return register_schemas(documents)
    except ContractViolation as failure:
        raise AdapterFailure(failure.code, "validate", failure.message, category=failure.category) from failure


def validate_plan_v12(
    plan: Dict[str, Any],
    package: PackageReader,
    result: AdapterResult,
    registry: Mapping[str, Mapping[str, Any]],
) -> Dict[str, Any]:
    try:
        validate_plan_contract(plan, registry)
    except ContractViolation as failure:
        raise AdapterFailure(failure.code, "validate", failure.message, failure.path, failure.category) from failure

    supported_capabilities = {
        "gltf-interchange": hasattr(unreal, "AssetImportTask"),
        "editor-asset-library": hasattr(unreal, "EditorAssetLibrary"),
        "editor-actor-subsystem": hasattr(unreal, "EditorActorSubsystem"),
        "level-editor-subsystem": hasattr(unreal, "LevelEditorSubsystem"),
        "static-mesh-editor-subsystem": hasattr(unreal, "StaticMeshEditorSubsystem"),
        "python-script-plugin": True,
    }
    missing = [name for name in plan["requiredCapabilities"] if not supported_capabilities.get(name, False)]
    if missing:
        raise AdapterFailure("UNSUPPORTED_UNREAL_CAPABILITY", "validate", "Missing Unreal capabilities: %s" % ", ".join(missing))

    source = plan["source"]
    manifest_bytes = package.read(source["manifestPath"])
    recipe_bytes = package.read(source["recipePath"])
    if sha256_bytes(manifest_bytes) != source["manifestChecksum"]:
        raise AdapterFailure("MANIFEST_CHECKSUM_MISMATCH", "validate", "Packaged manifest checksum differs from the import plan.")
    if sha256_bytes(recipe_bytes) != source["recipeFileChecksum"]:
        raise AdapterFailure("RECIPE_FILE_CHECKSUM_MISMATCH", "validate", "Packaged recipe file checksum differs from the import plan.")
    try:
        manifest = json.loads(manifest_bytes.decode("utf-8"))
        recipe = json.loads(recipe_bytes.decode("utf-8"))
        validate_manifest_v3(manifest, registry)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise AdapterFailure("INVALID_PACKAGE_JSON", "validate", "Manifest or recipe is invalid JSON.") from error
    except ContractViolation as failure:
        raise AdapterFailure(failure.code, "validate", failure.message, failure.path, failure.category) from failure

    try:
        validate_plan_package_source_parity(plan, manifest, recipe, package.read, registry)
    except ContractViolation as failure:
        raise AdapterFailure(failure.code, "validate", failure.message, failure.path, failure.category) from failure

    relationships = {
        "manifestVersion": manifest.get("schemaVersion"),
        "manifestContractVersion": manifest.get("manifestContractVersion"),
        "familyId": manifest.get("familyId"),
        "familySlug": manifest.get("familySlug"),
        "buildId": manifest.get("buildId"),
        "targetProfile": manifest.get("targetProfile"),
        "technicalEligibility": manifest.get("technicalEligibility"),
        "approvalStatus": manifest.get("approvalStatus"),
        "packageDisposition": manifest.get("packageDisposition"),
        "visualEvidenceProvider": manifest.get("renderEnvironment", {}).get("provider"),
        "familyBoardProviderClassification": manifest.get("familyReview", {}).get("board", {}).get("providerClassification"),
        "familyBoardProvider": manifest.get("familyReview", {}).get("board", {}).get("renderEnvironment", {}).get("provider"),
        "renderRuntime": manifest.get("renderEnvironment", {}).get("runtime"),
        "recipeChecksum": manifest.get("recipeChecksum"),
    }
    for field, actual in relationships.items():
        if source.get(field) != actual:
            raise AdapterFailure("PLAN_MANIFEST_MISMATCH", "validate", f"Plan and manifest differ at {field}.")
    if not isinstance(recipe, dict) or not isinstance(recipe.get("spec"), dict) or not isinstance(recipe.get("selectedCandidate"), dict):
        raise AdapterFailure("INVALID_RECIPE_RELATIONSHIP", "validate", "Packaged recipe lacks the production spec or selected candidate.")
    if recipe["spec"].get("family", {}).get("familyId") != manifest["familyId"] or recipe["selectedCandidate"].get("familyId") != manifest["familyId"]:
        raise AdapterFailure("INVALID_RECIPE_RELATIONSHIP", "validate", "Packaged recipe family identity differs from the manifest.")

    archive_names = set(package.names)
    if "adapters/unreal/import-plan.json" not in archive_names:
        raise AdapterFailure("MISSING_PACKAGED_PLAN", "validate", "Executable Unreal package lacks adapters/unreal/import-plan.json.")
    planned_entries = plan["packageEntries"]
    if len(planned_entries) != len({entry["path"].casefold() for entry in planned_entries}):
        raise AdapterFailure("DUPLICATE_PACKAGE_ENTRY", "validate", "Import plan contains duplicate package identities.")
    verified = 0
    for entry in planned_entries:
        if entry["path"] not in archive_names:
            raise AdapterFailure("MISSING_PACKAGE_ENTRY", "validate", f"Missing planned package entry: {entry['path']}")
        if sha256_bytes(package.read(entry["path"])) != entry["checksum"]:
            raise AdapterFailure("CHECKSUM_MISMATCH", "validate", f"Checksum mismatch: {entry['path']}")
        verified += 1
    result.observations["verifiedPackageEntries"] = verified
    result.observations["validatedDestinations"] = len(all_destinations(plan))
    result.completed_stages.append("validate")
    return manifest


def asset_registry_lookup(plan: Dict[str, Any], result: AdapterResult) -> None:
    registry = unreal.AssetRegistryHelpers.get_asset_registry()
    root = plan["destinationRoot"]
    assets = registry.get_assets_by_path(root, recursive=True)
    result.observations["registryLookup"] = {"root": root, "assetCount": len(assets)}
    result.completed_stages.append("registry")


def import_file(source: Path, destination_path: str, replace: bool) -> List[str]:
    task = unreal.AssetImportTask()
    task.set_editor_property("filename", str(source))
    task.set_editor_property("destination_path", destination_path)
    task.set_editor_property("automated", True)
    task.set_editor_property("replace_existing", replace)
    task.set_editor_property("replace_existing_settings", False)
    task.set_editor_property("save", True)
    unreal.AssetToolsHelpers.get_asset_tools().import_asset_tasks([task])
    paths = list(task.get_editor_property("imported_object_paths") or [])
    if not paths:
        raise AdapterFailure("IMPORT_PRODUCED_NO_ASSETS", "lod-sources", f"Import produced no assets at {destination_path}", destination_path)
    return paths


def import_exact_texture(source: Path, destination: str, result: AdapterResult, replaced: bool) -> Any:
    """Import one package PNG to one exact native Texture2D destination."""

    package_path, asset_name = destination.rsplit("/", 1)
    # UE 5.3's PNG factory ignores AssetImportTask.destination_name and derives
    # the asset name from the source basename. Materialize a checksum-identical
    # alias inside the disposable staging directory so the importer can still
    # prove and produce the exact planned destination without a post-import
    # rename or a suffixed fallback asset.
    import_source = source.with_name(f"{asset_name}{source.suffix.lower()}")
    if import_source.resolve() != source.resolve():
        shutil.copyfile(source, import_source)
    if sha256_bytes(import_source.read_bytes()) != sha256_bytes(source.read_bytes()):
        raise AdapterFailure("CHECKSUM_MISMATCH", "textures", f"Deterministic texture import alias differs: {destination}", destination)
    task = unreal.AssetImportTask()
    task.set_editor_property("filename", str(import_source))
    task.set_editor_property("destination_path", package_path)
    task.set_editor_property("destination_name", asset_name)
    task.set_editor_property("automated", True)
    task.set_editor_property("replace_existing", False)
    task.set_editor_property("replace_existing_settings", False)
    task.set_editor_property("save", False)
    unreal.AssetToolsHelpers.get_asset_tools().import_asset_tasks([task])
    imported = sorted({str(path).split(".", 1)[0] for path in list(task.get_editor_property("imported_object_paths") or [])})
    if imported != [destination]:
        for unexpected in imported:
            result.record_write(unexpected, "created", "unexpected texture import destination")
        raise AdapterFailure(
            "NATIVE_TEXTURE_DESTINATION_MISMATCH",
            "textures",
            f"Texture import did not produce the exact planned destination {destination}; produced {imported}.",
            destination,
        )
    texture = unreal.EditorAssetLibrary.load_asset(destination)
    if not isinstance(texture, unreal.Texture2D):
        raise AdapterFailure("NATIVE_TEXTURE_TYPE_INVALID", "textures", f"Imported package texture has the wrong class: {destination}", destination)
    result.record_write(destination, "replaced" if replaced else "created", "import exact package texture")
    return texture


def imported_static_meshes(paths: Iterable[str]) -> Dict[str, str]:
    meshes: Dict[str, str] = {}
    for object_path in paths:
        asset = unreal.EditorAssetLibrary.load_asset(object_path)
        if isinstance(asset, unreal.StaticMesh):
            package_path = object_path.split(".", 1)[0]
            meshes[asset.get_name()] = package_path
    return meshes


def identity_value(plan: Dict[str, Any], kind: str, payload: Dict[str, Any]) -> str:
    return json.dumps({"adapterVersion": ADAPTER_VERSION, "kind": kind, "planChecksum": plan["integrity"]["planChecksum"], "payload": payload}, sort_keys=True, separators=(",", ":"))


def set_identity(asset: Any, plan: Dict[str, Any], kind: str, payload: Dict[str, Any]) -> None:
    unreal.EditorAssetLibrary.set_metadata_tag(asset, METADATA_TAG, identity_value(plan, kind, payload))


def verify_complete_reuse(plan: Dict[str, Any], package_sha256: str, result: AdapterResult) -> bool:
    library = unreal.EditorAssetLibrary
    root_exists = library.does_directory_exist(plan["destinationRoot"])
    planned_labels = {part["actorLabel"] for asset in plan["assets"] for part in asset["parts"]}
    existing_labels = {actor.get_actor_label() for actor in unreal.get_editor_subsystem(unreal.EditorActorSubsystem).get_all_level_actors()}
    if not root_exists and not (planned_labels & existing_labels):
        return False
    if result.dirty_packages_before:
        raise AdapterFailure("DIRTY_PACKAGE_CONFLICT", "inspect", "Verified reuse requires no dirty fixture packages before inspection.")
    snapshot, differences = inspect_native_state(plan, package_sha256)
    result.verification = snapshot
    if differences:
        first = differences[0]
        raise AdapterFailure("PREEXISTING_ASSET_CONFLICT", "inspect", f"{first['code']}: {first['detail']}", first["path"])
    result.completed_stages.extend(stage for stage in plan["execution"]["orderedStages"] if stage not in result.completed_stages)
    result.verified_assets = sorted({
        *(item["assetPath"] for item in snapshot["importedSources"]),
        *(item["assetPath"] for item in snapshot["nativeMeshes"]),
        *(item["assetPath"] for item in snapshot["materials"]),
        *(item["parentMaterial"] for item in snapshot["materials"]),
        *(item["assetPath"] for item in snapshot["textures"]),
    })
    result.reused_assets = list(result.verified_assets)
    result.root_assemblies = [item["rootActorLabel"] for item in snapshot["assemblies"]]
    result.dirty_packages_after = dirty_package_paths()
    if result.dirty_packages_after:
        raise AdapterFailure("DIRTY_PACKAGE_CONFLICT", "inspect", "Verified reuse dirtied fixture packages during read-only inspection.")
    result.disposition = "verified-reuse"
    return True


def assert_no_preexisting_native(plan: Dict[str, Any]) -> None:
    library = unreal.EditorAssetLibrary
    for folder in [lod["importDestination"] for asset in plan.get("assets", []) for lod in asset.get("lods", [])]:
        if library.does_directory_exist(folder):
            raise AdapterFailure("PREEXISTING_ASSET_CONFLICT", "inspect", f"Source import folder already exists: {folder}", folder)
    for path in all_destinations(plan):
        if library.does_asset_exist(path):
            raise AdapterFailure("PREEXISTING_ASSET_CONFLICT", "reuse", f"Asset already exists: {path}", path)
    labels = {actor.get_actor_label() for actor in unreal.get_editor_subsystem(unreal.EditorActorSubsystem).get_all_level_actors()}
    conflict = next((part["actorLabel"] for asset in plan.get("assets", []) for part in asset.get("parts", []) if part["actorLabel"] in labels), None)
    if conflict:
        raise AdapterFailure("PREEXISTING_ACTOR_CONFLICT", "reuse", f"Actor already exists: {conflict}")


def clear_replacement_state(plan: Dict[str, Any], result: AdapterResult) -> None:
    """Remove the complete scoped build state before deterministic replacement.

    Deleting the calculated destination root, rather than only the currently
    planned paths, also repairs stale or extra managed assets left by an older
    plan or a recoverable partial failure. The actor scope is the plan's unique
    managed prefix; unrelated fixture actors and other build roots are ignored.
    """

    actor_subsystem = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
    managed_prefix = plan["managedActorPrefix"]
    actors = [actor for actor in actor_subsystem.get_all_level_actors() if actor.get_actor_label().startswith(managed_prefix)]
    actors.sort(key=lambda actor: 0 if actor.get_attach_parent_actor() is not None else 1)
    for actor in actors:
        label = actor.get_actor_label()
        if not actor_subsystem.destroy_actor(actor):
            raise AdapterFailure("ACTOR_REPLACEMENT_FAILED", "placement", f"Could not destroy stale managed actor: {label}")
        result.record_runtime_write("actor-destroy", label, "clear scoped assembly before deterministic replacement")
        result.record_rollback("reattach-actor", label)

    root = plan["destinationRoot"]
    library = unreal.EditorAssetLibrary
    if not library.does_directory_exist(root):
        return
    registry = unreal.AssetRegistryHelpers.get_asset_registry()
    records = list(registry.get_assets_by_path(root, recursive=True))
    class_priority = {
        "StaticMesh": 0,
        "MaterialInstanceConstant": 1,
        "Material": 2,
        "Texture2D": 3,
    }
    ordered_records = sorted(
        records,
        key=lambda record: (
            class_priority.get(str(record.asset_class_path.asset_name), 1),
            str(record.package_name).casefold(),
        ),
    )
    for record in ordered_records:
        path = str(record.package_name)
        if not library.delete_asset(path):
            raise AdapterFailure("DESTINATION_REPLACEMENT_FAILED", "native-assets", f"Could not remove scoped asset: {path}", path)
        result.record_write(path, "replaced", "delete dependency-ordered scoped asset before deterministic replacement")
        result.record_rollback("restore-replaced-asset", path)
    if library.does_directory_exist(root) and not library.delete_directory(root):
        raise AdapterFailure("DESTINATION_REPLACEMENT_FAILED", "native-assets", f"Could not remove empty scoped destination root: {root}", root)


def selected_assets(plan: Dict[str, Any], request: Dict[str, Any], first_only: bool) -> List[Dict[str, Any]]:
    assets = list(plan.get("assets", []))
    variant_key = request.get("variantKey")
    asset_state = request.get("assetState")
    if variant_key:
        assets = [asset for asset in assets if asset.get("variantKey") == variant_key and (not asset_state or asset.get("assetState") == asset_state)]
    if not assets:
        raise AdapterFailure("REQUESTED_ASSET_NOT_FOUND", "request", f"Requested asset was not found: {variant_key}/{asset_state}")
    return assets[:1] if first_only else assets


def import_lod_sources(plan: Dict[str, Any], request: Dict[str, Any], package: PackageReader, request_dir: Path, result: AdapterResult, first_only: bool) -> Dict[str, Dict[int, Dict[str, str]]]:
    replacement = plan.get("conflictPolicy") == "deterministic-replacement"
    staged = request_dir / "staging"
    imported: Dict[str, Dict[int, Dict[str, str]]] = {}
    assets = selected_assets(plan, request, first_only)
    for asset in assets:
        identity = asset["placementId"]
        imported[identity] = {}
        lods = asset.get("lods", [])[:1] if first_only else asset.get("lods", [])
        for lod in lods:
            source = package.materialize(lod["packagePath"], staged)
            folder = lod["importDestination"]
            existing = unreal.EditorAssetLibrary.does_directory_exist(folder)
            replaced_source_paths: List[str] = []
            if existing and replacement:
                registry = unreal.AssetRegistryHelpers.get_asset_registry()
                replaced_source_paths = [str(record.package_name) for record in registry.get_assets_by_path(folder, recursive=True)]
                if not unreal.EditorAssetLibrary.delete_directory(folder):
                    raise AdapterFailure("SOURCE_REPLACEMENT_FAILED", "lod-sources", f"Could not remove the stale source folder: {folder}", folder)
                for path in replaced_source_paths or [folder]:
                    result.record_write(path, "replaced", "delete stale imported source before replacement")
                existing = False
            if existing and not replacement:
                registry = unreal.AssetRegistryHelpers.get_asset_registry()
                records = registry.get_assets_by_path(folder, recursive=True)
                paths = [str(record.package_name) for record in records]
                if not paths:
                    raise AdapterFailure("PREEXISTING_ASSET_CONFLICT", "lod-sources", f"Pre-existing folder is not verifiable: {folder}", folder)
                result.reused_assets.extend(paths)
            else:
                paths = import_file(source, folder, replacement)
                result.record_save("source-import-save", folder)
                for object_path in paths:
                    result.record_write(object_path.split(".", 1)[0], "replaced" if replaced_source_paths else "created", "import glTF source object")
            imported[identity][int(lod["level"])] = imported_static_meshes(paths)
    result.completed_stages.append("lod-sources")
    return imported


def assemble_native_lods(plan: Dict[str, Any], imported: Dict[str, Dict[int, Dict[str, str]]], result: AdapterResult) -> None:
    library = unreal.EditorAssetLibrary
    mesh_library = unreal.EditorStaticMeshLibrary
    for asset in plan.get("assets", []):
        identity = asset["placementId"]
        if identity not in imported or any(level not in imported[identity] for level in (0, 1, 2)):
            raise AdapterFailure("MISSING_IMPORTED_LOD", "native-assets", f"Missing imported LOD set for {identity}")
        for part in asset.get("parts", []):
            source_name = part["name"]
            sources = [imported[identity][source["sourceLod"]].get(source_name) for source in part["lodSources"]]
            if any(source is None for source in sources):
                raise AdapterFailure("MISSING_IMPORTED_PART", "native-assets", f"Planned LOD part is missing: {source_name}.")
            fallbacks = result.observations.setdefault("lodPartFallbacks", [])
            for source in part["lodSources"]:
                if source["fallback"]:
                    fallbacks.append({"asset": identity, "part": source_name, "lod": source["level"], "sourceLod": source["sourceLod"], "triangleCount": source["triangleCount"]})
            destination = part["destination"]
            exists = library.does_asset_exist(destination)
            if exists and plan.get("conflictPolicy") == "fail":
                raise AdapterFailure("PREEXISTING_ASSET_CONFLICT", "native-assets", f"Asset already exists: {destination}", destination)
            if exists and plan.get("conflictPolicy") == "verified-reuse":
                raise AdapterFailure("PREEXISTING_ASSET_CONFLICT", "native-assets", f"Existing asset was not a complete verified import: {destination}", destination)
            if exists:
                if not library.delete_asset(destination):
                    raise AdapterFailure("NATIVE_ASSET_REPLACE_FAILED", "native-assets", f"Could not remove stale native mesh {destination}", destination)
                result.record_write(destination, "replaced", "delete stale native mesh before replacement")
            if not library.duplicate_asset(sources[0], destination):
                raise AdapterFailure("NATIVE_ASSET_CREATE_FAILED", "native-assets", f"Could not create {destination}", destination)
            result.record_write(destination, "replaced" if exists else "created", "duplicate native LOD0 mesh")
            native = library.load_asset(destination)
            for level in (1, 2):
                source_mesh = library.load_asset(sources[level])
                if not mesh_library.set_lod_from_static_mesh(native, level, source_mesh, 0, True):
                    raise AdapterFailure("NATIVE_LOD_CREATE_FAILED", "native-assets", f"Could not set LOD{level} for {destination}", destination)
                result.record_write(destination, "mutated", f"assign native LOD{level}")
            screen_sizes = [float(lod["screenSize"]) for lod in asset["lods"]]
            if not unreal.get_editor_subsystem(unreal.StaticMeshEditorSubsystem).set_lod_screen_sizes(native, screen_sizes):
                raise AdapterFailure("LOD_SCREEN_SIZE_SET_FAILED", "native-assets", f"Could not set LOD screen sizes for {destination}", destination)
            result.record_write(destination, "mutated", "set native LOD screen sizes")
            if mesh_library.get_lod_count(native) != 3:
                raise AdapterFailure("NATIVE_LOD_VERIFY_FAILED", "native-assets", f"Native LOD count is not 3 for {destination}", destination)
            triangles = [native.get_num_triangles(level) for level in range(3)]
            if triangles != [source["triangleCount"] for source in part["lodSources"]]:
                raise AdapterFailure("NATIVE_LOD_VERIFY_FAILED", "native-assets", f"Native LOD triangles differ from plan for {destination}", destination)
        actual_aggregate = [sum(part["lodSources"][level]["triangleCount"] for part in asset["parts"]) for level in range(3)]
        expected_aggregate = [lod["nativeAssembledTriangleCount"] for lod in asset["lods"]]
        if actual_aggregate != expected_aggregate:
            raise AdapterFailure("NATIVE_LOD_VERIFY_FAILED", "native-assets", f"Native assembled LOD aggregate differs for {identity}")
        result.observations.setdefault("lodAggregates", []).append({
            "asset": identity,
            "sourceTriangleCounts": [lod["sourceTriangleCount"] for lod in asset["lods"]],
            "nativeAssembledTriangleCounts": actual_aggregate,
        })
    result.completed_stages.append("native-assets")


def configure_native_materials(plan: Dict[str, Any], package: PackageReader, staging_root: Path, result: AdapterResult) -> None:
    """Import exact package textures and build a deterministic native graph."""

    library = unreal.EditorAssetLibrary
    asset_tools = unreal.AssetToolsHelpers.get_asset_tools()
    material_library = unreal.MaterialEditingLibrary
    replacement = plan["conflictPolicy"] == "deterministic-replacement"
    referenced_material_ids = {
        material_id
        for asset in plan["assets"]
        for part in asset["parts"]
        for material_id in part["materialInstanceIds"]
    }
    planned_material_ids = {material["materialInstanceId"] for material in plan["materials"]}
    if referenced_material_ids != planned_material_ids:
        raise AdapterFailure("INVALID_MATERIAL_RELATIONSHIP", "materials", "Planned and referenced native material inventories differ.")

    compression_values = {
        "default": unreal.TextureCompressionSettings.TC_DEFAULT,
        "normal-map": unreal.TextureCompressionSettings.TC_NORMALMAP,
        "masks": unreal.TextureCompressionSettings.TC_MASKS,
    }
    sampler_values = {
        "color": unreal.MaterialSamplerType.SAMPLERTYPE_COLOR,
        "normal": unreal.MaterialSamplerType.SAMPLERTYPE_NORMAL,
        "masks": unreal.MaterialSamplerType.SAMPLERTYPE_MASKS,
    }
    property_connections = {
        "base-color": [("RGB", unreal.MaterialProperty.MP_BASE_COLOR)],
        "normal": [("RGB", unreal.MaterialProperty.MP_NORMAL)],
        "ambient-occlusion": [("R", unreal.MaterialProperty.MP_AMBIENT_OCCLUSION)],
        "metallic-roughness": [
            ("B", unreal.MaterialProperty.MP_METALLIC),
            ("G", unreal.MaterialProperty.MP_ROUGHNESS),
        ],
        "emissive": [("RGB", unreal.MaterialProperty.MP_EMISSIVE_COLOR)],
    }

    deterministic_materials: Dict[str, Any] = {}
    for material in plan["materials"]:
        material_id = material["materialInstanceId"]
        source_path = f"{material['sourceImportDestination']}/{material['sourceMaterialName']}"
        source_material = library.load_asset(source_path)
        if not isinstance(source_material, unreal.Material):
            raise AdapterFailure("MATERIAL_SOURCE_MISSING", "materials", f"Exact imported source material is missing: {source_path}", source_path)

        native_channels = [channel for channel in material["channels"] if channel["nativeRequired"]]
        canonical_only = [channel for channel in material["channels"] if not channel["nativeRequired"]]
        expected_native = {"base-color", "normal", "ambient-occlusion", "metallic-roughness"} | ({"emissive"} if material["emissive"]["enabled"] else set())
        if {channel["canonicalChannel"] for channel in native_channels} != expected_native:
            raise AdapterFailure("INVALID_MATERIAL_RELATIONSHIP", "materials", f"Native-required channel inventory differs: {material_id}", material["destination"])
        if {channel["canonicalChannel"] for channel in canonical_only} != {"roughness", "metallic"}:
            raise AdapterFailure("INVALID_MATERIAL_RELATIONSHIP", "materials", f"Canonical package-only channel inventory differs: {material_id}", material["destination"])
        if any(channel["nativeDestination"] is not None for channel in canonical_only) or any(not channel["nativeDestination"] for channel in native_channels):
            raise AdapterFailure("INVALID_MATERIAL_RELATIONSHIP", "materials", f"Native texture destination inventory differs: {material_id}", material["destination"])

        replace_order = [material["destination"], material["parentDestination"]] + [channel["nativeDestination"] for channel in native_channels]
        existed = {destination: library.does_asset_exist(destination) for destination in replace_order}
        if any(existed.values()) and not replacement:
            raise AdapterFailure("PREEXISTING_ASSET_CONFLICT", "materials", f"Existing material state reached the mutation path without verified reuse: {material_id}", material["destination"])
        for destination in replace_order:
            if not existed[destination]:
                continue
            if not library.delete_asset(destination):
                raise AdapterFailure("MATERIAL_REPLACE_FAILED", "materials", f"Could not remove stale material state: {destination}", destination)
            result.record_write(destination, "replaced", "delete stale native material state before replacement")

        channel_textures: Dict[str, Any] = {}
        channel_paths: Dict[str, str] = {}
        for channel in native_channels:
            texture_path = channel["nativeDestination"]
            source = package.materialize(channel["packagePath"], staging_root)
            if sha256_bytes(source.read_bytes()) != channel["checksum"]:
                raise AdapterFailure("CHECKSUM_MISMATCH", "textures", f"Staged texture checksum differs: {channel['packagePath']}", channel["packagePath"])
            texture = import_exact_texture(source, texture_path, result, existed[texture_path])
            desired_srgb = bool(channel["srgb"])
            if bool(texture.get_editor_property("srgb")) != desired_srgb:
                texture.set_editor_property("srgb", desired_srgb)
                result.record_write(texture_path, "mutated", "set texture sRGB")
            desired_compression = compression_values[channel["compression"]]
            if texture.get_editor_property("compression_settings") != desired_compression:
                texture.set_editor_property("compression_settings", desired_compression)
                result.record_write(texture_path, "mutated", "set texture compression")
            desired_flip = channel["greenChannel"] == "flip-for-directx"
            if bool(texture.get_editor_property("flip_green_channel")) != desired_flip:
                texture.set_editor_property("flip_green_channel", desired_flip)
                result.record_write(texture_path, "mutated", "set normal green-channel handling")
            if abs(float(texture.get_editor_property("adjust_brightness")) - 1.0) > 1e-6:
                texture.set_editor_property("adjust_brightness", 1.0)
                result.record_write(texture_path, "mutated", "reset texture brightness adjustment")
            set_identity(texture, plan, "texture", channel)
            result.record_write(texture_path, "mutated", "set package texture identity metadata")
            # UE 5.3 texture compilation is asynchronous. Immediately querying
            # Blueprint_GetSizeX/Y after AssetImportTask can expose a transient
            # lower mip even though the imported source is the planned 64x64
            # image. Saving the configured Texture2D synchronizes its compiled
            # platform data before native dimension verification.
            if not library.save_loaded_asset(texture, only_if_is_dirty=False):
                raise AdapterFailure("NATIVE_TEXTURE_SAVE_FAILED", "textures", f"Could not finalize package texture: {texture_path}", texture_path)
            result.record_save("texture-finalize-save", texture_path)
            width, height = texture_size(texture)
            if width != int(channel["width"]) or height != int(channel["height"]):
                raise AdapterFailure(
                    "NATIVE_TEXTURE_DIMENSION_MISMATCH",
                    "textures",
                    f"Texture dimensions differ after finalization: {texture_path}; expected {channel['width']}x{channel['height']}, found {width}x{height}.",
                    texture_path,
                    "material",
                )
            channel_textures[channel["canonicalChannel"]] = texture
            channel_paths[channel["canonicalChannel"]] = texture_path

        parent_destination = material["parentDestination"]
        parent_package, parent_name = parent_destination.rsplit("/", 1)
        parent_material = asset_tools.create_asset(parent_name, parent_package, unreal.Material, unreal.MaterialFactoryNew())
        if not isinstance(parent_material, unreal.Material):
            raise AdapterFailure("MATERIAL_PARENT_CREATE_FAILED", "materials", f"Could not create deterministic parent material: {parent_destination}", parent_destination)
        result.record_write(parent_destination, "replaced" if existed[parent_destination] else "created", "create deterministic native parent material")

        for index, channel in enumerate(native_channels):
            channel_name = channel["canonicalChannel"]
            expression = material_library.create_material_expression(
                parent_material,
                unreal.MaterialExpressionTextureSample,
                -700,
                -350 + index * 180,
            )
            if expression is None:
                raise AdapterFailure("MATERIAL_GRAPH_CREATE_FAILED", "materials", f"Could not create texture expression: {material_id}/{channel_name}", parent_destination)
            expression.set_editor_property("texture", channel_textures[channel_name])
            expression.set_editor_property("sampler_type", sampler_values[channel["samplerType"]])
            if hasattr(expression, "post_edit_change"):
                expression.post_edit_change()
            result.record_write(parent_destination, "mutated", f"create {channel_name} texture expression")
            for output_name, material_property in property_connections[channel_name]:
                connected = material_library.connect_material_property(expression, output_name, material_property)
                if connected is False:
                    raise AdapterFailure("MATERIAL_GRAPH_CONNECT_FAILED", "materials", f"Could not connect {channel_name}/{output_name}: {material_id}", parent_destination)
                result.record_write(parent_destination, "mutated", f"connect {channel_name}/{output_name} material property")

        if hasattr(parent_material, "post_edit_change"):
            parent_material.post_edit_change()
        material_library.recompile_material(parent_material)
        set_identity(parent_material, plan, "material-parent", material)
        result.record_write(parent_destination, "mutated", "compile native graph and set parent identity metadata")
        if not library.save_loaded_asset(parent_material, only_if_is_dirty=False):
            raise AdapterFailure("MATERIAL_PARENT_SAVE_FAILED", "materials", f"Could not save deterministic parent material: {parent_destination}", parent_destination)
        result.record_save("material-parent-finalize-save", parent_destination)
        property_bindings = native_material_property_bindings(parent_material)
        properties_by_channel = {
            "base-color": ["base-color"],
            "normal": ["normal"],
            "ambient-occlusion": ["ambient-occlusion"],
            "metallic-roughness": ["metallic", "roughness"],
            "emissive": ["emissive"],
        }
        for channel_name, texture_path in channel_paths.items():
            for property_name in properties_by_channel[channel_name]:
                if property_bindings.get(property_name, set()) != {texture_path}:
                    raise AdapterFailure(
                        "MATERIAL_TEXTURE_BINDING_MISSING",
                        "materials",
                        f"Native parent {property_name} input does not reference exactly {channel_name}: {material_id}",
                        parent_destination,
                    )
        graph_expression_count = native_material_graph_expression_count(parent_material)
        if graph_expression_count != len(native_channels):
            raise AdapterFailure(
                "MATERIAL_GRAPH_COUNT_MISMATCH",
                "materials",
                f"Native parent reachable expression inventory differs: {material_id}; expected {len(native_channels)}, found {graph_expression_count}.",
                parent_destination,
            )
        emissive_connected = bool(property_bindings.get("emissive"))
        if emissive_connected != bool(material["emissive"]["enabled"]):
            raise AdapterFailure("EMISSIVE_INPUT_MISMATCH", "materials", f"Planned emissive graph relationship differs: {material_id}", parent_destination)

        destination = material["destination"]
        package_path, asset_name = destination.rsplit("/", 1)
        native_material = asset_tools.create_asset(asset_name, package_path, unreal.MaterialInstanceConstant, unreal.MaterialInstanceConstantFactoryNew())
        if not isinstance(native_material, unreal.MaterialInstanceConstant):
            raise AdapterFailure("MATERIAL_CREATE_FAILED", "materials", f"Could not create deterministic material instance: {destination}", destination)
        result.record_write(destination, "replaced" if existed[destination] else "created", "create deterministic material instance")
        material_library.set_material_instance_parent(native_material, parent_material)
        actual_parent = native_material.get_editor_property("parent")
        actual_parent_path = actual_parent.get_path_name().split(".", 1)[0] if actual_parent is not None else ""
        if actual_parent_path != parent_destination:
            raise AdapterFailure("MATERIAL_PARENT_SET_FAILED", "materials", f"Could not bind the deterministic native parent: {destination}", destination)
        result.record_write(destination, "mutated", "set deterministic native material parent")
        set_identity(native_material, plan, "material", material)
        result.record_write(destination, "mutated", "set material-instance identity metadata")
        deterministic_materials[material_id] = native_material

    for asset in plan["assets"]:
        for part in asset["parts"]:
            mesh = library.load_asset(part["destination"])
            if not isinstance(mesh, unreal.StaticMesh):
                raise AdapterFailure("NATIVE_PART_MISSING", "materials", f"Native mesh is missing: {part['destination']}", part["destination"])
            for slot, material_id in enumerate(part["materialInstanceIds"]):
                native_material = deterministic_materials.get(material_id)
                if native_material is None:
                    raise AdapterFailure("MATERIAL_BINDING_MISSING", "materials", f"Native material was not constructed: {material_id}", part["destination"])
                mesh.set_material(slot, native_material)
                result.record_write(part["destination"], "mutated", f"assign material slot {slot}")
    result.completed_stages.extend(["textures", "materials"])


def append_contract_collision(mesh: Any, collider: Dict[str, Any]) -> str:
    dimensions = collider["dimensionsCm"]
    transform = collider["transform"]
    rotation = transform["rotation"]
    rotator = unreal.Quat(rotation["x"], rotation["y"], rotation["z"], rotation["w"]).rotator()
    center = unreal.Vector(**transform["locationCm"])
    shape = collider["shape"]
    body_setup = mesh.get_editor_property("body_setup")
    if not isinstance(body_setup, unreal.BodySetup):
        raise AdapterFailure("BODY_SETUP_MISSING", "collision", f"Static Mesh has no BodySetup: {mesh.get_path_name()}", mesh.get_path_name())
    aggregate = body_setup.get_editor_property("agg_geom")
    if shape == "cylinder":
        elements = list(aggregate.get_editor_property("box_elems"))
        half_x = float(dimensions["x"]) / 2.0
        half_y = float(dimensions["y"]) / 2.0
        contract_quaternion = (float(rotation["x"]), float(rotation["y"]), float(rotation["z"]), float(rotation["w"]))

        def compose(left: Tuple[float, float, float, float], right: Tuple[float, float, float, float]) -> Tuple[float, float, float, float]:
            lx, ly, lz, lw = left
            rx, ry, rz, rw = right
            return (
                lw * rx + lx * rw + ly * rz - lz * ry,
                lw * ry - lx * rz + ly * rw + lz * rx,
                lw * rz + lx * ry - ly * rx + lz * rw,
                lw * rw - lx * rx - ly * ry - lz * rz,
            )

        for index in range(8):
            angle = index * math.pi / 8.0
            directional_radius = 1.0 / math.sqrt((math.cos(angle) / half_x) ** 2 + (math.sin(angle) / half_y) ** 2)
            local_quaternion = (0.0, 0.0, math.sin(angle / 2.0), math.cos(angle / 2.0))
            qx, qy, qz, qw = compose(contract_quaternion, local_quaternion)
            element = unreal.KBoxElem()
            element.set_editor_property("name", f"{collider['name']}-{index + 1}")
            element.set_editor_property("center", center)
            element.set_editor_property("rotation", unreal.Quat(qx, qy, qz, qw).rotator())
            element.set_editor_property("x", directional_radius * 2.0)
            element.set_editor_property("y", min(half_x, half_y) * 2.0 * math.sin(math.pi / 8.0))
            element.set_editor_property("z", float(dimensions["z"]))
            elements.append(element)
        aggregate.set_editor_property("box_elems", elements)
        implementation = "transform-aware-8-box-cylinder"
    elif shape == "box":
        elements = list(aggregate.get_editor_property("box_elems"))
        element = unreal.KBoxElem()
        element.set_editor_property("name", collider["name"])
        element.set_editor_property("center", center)
        element.set_editor_property("rotation", rotator)
        element.set_editor_property("x", float(dimensions["x"]))
        element.set_editor_property("y", float(dimensions["y"]))
        element.set_editor_property("z", float(dimensions["z"]))
        elements.append(element)
        aggregate.set_editor_property("box_elems", elements)
        implementation = "box"
    elif shape == "capsule":
        elements = list(aggregate.get_editor_property("sphyl_elems"))
        element = unreal.KSphylElem()
        radius = max(float(dimensions["x"]), float(dimensions["y"])) / 2.0
        element.set_editor_property("name", collider["name"])
        element.set_editor_property("center", center)
        element.set_editor_property("rotation", rotator)
        element.set_editor_property("radius", radius)
        element.set_editor_property("length", max(float(dimensions["z"]) - 2.0 * radius, 0.1))
        elements.append(element)
        aggregate.set_editor_property("sphyl_elems", elements)
        implementation = "capsule"
    else:
        raise AdapterFailure("UNSUPPORTED_COLLIDER", "collision", f"Unsupported collider shape: {shape}")
    body_setup.set_editor_property("agg_geom", aggregate)
    mesh.modify()
    return implementation


def configure_sockets_and_collision(plan: Dict[str, Any], result: AdapterResult) -> None:
    library = unreal.EditorAssetLibrary
    mesh_library = unreal.EditorStaticMeshLibrary
    mesh_subsystem = unreal.get_editor_subsystem(unreal.StaticMeshEditorSubsystem)
    socket_observations: List[Dict[str, Any]] = []
    collision_observations: List[Dict[str, Any]] = []
    lod_observations: List[Dict[str, Any]] = []
    for asset in plan.get("assets", []):
        native_parts: Dict[str, Any] = {}
        for part in asset.get("parts", []):
            mesh = library.load_asset(part["destination"])
            if not isinstance(mesh, unreal.StaticMesh):
                raise AdapterFailure("NATIVE_PART_MISSING", "sockets", f"Native mesh is missing: {part['destination']}", part["destination"])
            native_parts[part["name"]] = mesh
            mesh_library.remove_collisions(mesh)
            result.record_write(part["destination"], "mutated", "clear simple collision inventory")
            lod_count = mesh_library.get_lod_count(mesh)
            lod_observations.append({
                "assetPath": part["destination"],
                "lodCount": lod_count,
                "triangleCounts": [mesh.get_num_triangles(level) for level in range(lod_count)],
                "vertexCounts": [mesh_subsystem.get_number_verts(mesh, level) for level in range(lod_count)],
                "screenSizes": list(mesh_subsystem.get_lod_screen_sizes(mesh)),
            })
        for socket_plan in asset.get("sockets", []):
            anchor_part = next(part for part in asset["parts"] if part["name"] == socket_plan["anchorPartName"])
            anchor = native_parts[anchor_part["name"]]
            socket_name = socket_plan["name"]
            existing_socket = anchor.find_socket(socket_name)
            while existing_socket:
                anchor.remove_socket(existing_socket)
                result.record_write(anchor_part["destination"], "mutated", f"remove stale socket {socket_name}")
                existing_socket = anchor.find_socket(socket_name)
            transform = socket_plan["transform"]
            rotation = transform["rotation"]
            socket = unreal.StaticMeshSocket(outer=anchor)
            socket.set_editor_property("socket_name", socket_name)
            socket.set_editor_property("tag", unreal.Name(socket_plan["managementTag"]))
            socket.set_editor_property("relative_location", unreal.Vector(**transform["locationCm"]))
            socket.set_editor_property("relative_rotation", unreal.Quat(rotation["x"], rotation["y"], rotation["z"], rotation["w"]).rotator())
            socket.set_editor_property("relative_scale", unreal.Vector(**transform["scale"]))
            anchor.add_socket(socket)
            result.record_write(anchor_part["destination"], "mutated", f"add socket {socket_name}")
            socket_observations.append({"assetPath": anchor_part["destination"], "name": socket_name, "transform": transform})
        for collider in asset.get("colliders", []):
            if not collider.get("collisionEnabled", True):
                collision_observations.append({"name": collider["name"], "excluded": True})
                continue
            part = next(part for part in asset["parts"] if part["name"] == collider["targetPartName"])
            mesh = native_parts[part["name"]]
            implementation = append_contract_collision(mesh, collider)
            result.record_write(part["destination"], "mutated", f"add collision {collider['name']}")
            collision_observations.append({
                "assetPath": part["destination"],
                "name": collider["name"],
                "shape": collider["shape"],
                "implementation": implementation,
                "dimensionsCm": collider["dimensionsCm"],
                "transform": collider["transform"],
                "primitiveCount": 8 if collider["shape"] == "cylinder" else 1,
                "simpleCollisionCount": mesh_subsystem.get_simple_collision_count(mesh),
                "convexCollisionCount": mesh_subsystem.get_convex_collision_count(mesh),
            })
    result.observations["nativeLods"] = lod_observations
    result.observations["sockets"] = socket_observations
    result.observations["colliders"] = collision_observations
    result.completed_stages.extend(["sockets", "collision"])


def _set_actor_tag(actor: Any, tag: str, result: AdapterResult) -> None:
    tags = [str(value) for value in list(actor.get_editor_property("tags") or []) if not str(value).startswith(ACTOR_TAG_PREFIX)]
    tags.append(tag)
    actor.set_editor_property("tags", [unreal.Name(value) for value in tags])
    result.record_runtime_write("actor-metadata", actor.get_actor_label(), "set Asset Forge actor identity tag")


def _apply_actor_transform(actor: Any, transform: Dict[str, Any], relative: bool, result: AdapterResult) -> None:
    rotation = transform["rotation"]
    rotator = unreal.Quat(rotation["x"], rotation["y"], rotation["z"], rotation["w"]).rotator()
    if relative:
        component = actor.get_editor_property("static_mesh_component")
        component.set_editor_property("relative_location", unreal.Vector(**transform["locationCm"]))
        result.record_runtime_write("actor-transform", actor.get_actor_label(), "set relative location")
        component.set_editor_property("relative_rotation", rotator)
        result.record_runtime_write("actor-transform", actor.get_actor_label(), "set relative rotation")
        component.set_editor_property("relative_scale3d", unreal.Vector(**transform["scale"]))
        result.record_runtime_write("actor-transform", actor.get_actor_label(), "set relative scale")
    else:
        actor.set_actor_location(unreal.Vector(**transform["locationCm"]), False, False)
        result.record_runtime_write("actor-transform", actor.get_actor_label(), "set world location")
        actor.set_actor_rotation(rotator, False)
        result.record_runtime_write("actor-transform", actor.get_actor_label(), "set world rotation")
        actor.set_actor_scale3d(unreal.Vector(**transform["scale"]))
        result.record_runtime_write("actor-transform", actor.get_actor_label(), "set world scale")


def place_assets(plan: Dict[str, Any], request: Dict[str, Any], result: AdapterResult, first_only: bool) -> None:
    actor_subsystem = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
    assets = selected_assets(plan, request, first_only)
    world = unreal.EditorLevelLibrary.get_editor_world()
    current_level_path = world.get_path_name().split(".", 1)[0] if world is not None else ""
    planned_levels = {asset["assemblyRoot"]["levelPath"] for asset in assets}
    if planned_levels != {current_level_path}:
        raise AdapterFailure("FIXTURE_LEVEL_MISMATCH", "placement", f"Current fixture level {current_level_path} differs from the planned level.")
    all_actors = actor_subsystem.get_all_level_actors()
    replacement = plan["conflictPolicy"] == "deterministic-replacement"
    selected_labels = {part["actorLabel"] for asset in assets for part in (asset["parts"][:1] if first_only else asset["parts"])}
    selected_tags = {
        actor_identity_value(plan, asset, part)
        for asset in assets
        for part in (asset["parts"][:1] if first_only else asset["parts"])
    }
    stale = [
        actor for actor in all_actors
        if actor.get_actor_label() in selected_labels
        or actor_identity_tag(actor) in selected_tags
        or (not first_only and actor.get_actor_label().startswith(plan["managedActorPrefix"]))
    ]
    if stale and not replacement:
        raise AdapterFailure("PREEXISTING_ACTOR_CONFLICT", "placement", "Planned actors already exist outside verified reuse.")
    if stale:
        stale.sort(key=lambda actor: 0 if actor.get_attach_parent_actor() is not None else 1)
        for actor in stale:
            label = actor.get_actor_label()
            if not actor_subsystem.destroy_actor(actor):
                raise AdapterFailure("ACTOR_REPLACEMENT_FAILED", "placement", f"Could not destroy stale actor: {label}")
            result.record_runtime_write("actor-destroy", label, "destroy stale managed actor")
            result.rollback_operations.append({"operation": "reattach-actor", "asset": label, "status": "pending"})

    for asset in assets:
        planned_parts = asset["parts"][:1] if first_only else asset["parts"]
        root_part = next(part for part in planned_parts if part["relationship"] == "root")
        root_mesh_path = root_part["destination"]
        if first_only and not unreal.EditorAssetLibrary.does_asset_exist(root_mesh_path):
            root_mesh_path = f"{asset['lods'][0]['importDestination']}/{root_part['name']}"
        root_mesh = unreal.EditorAssetLibrary.load_asset(root_mesh_path)
        if not isinstance(root_mesh, unreal.StaticMesh):
            raise AdapterFailure("PLACEMENT_ASSET_MISSING", "placement", f"Root Static Mesh is missing: {root_mesh_path}", root_mesh_path)
        placement = asset["assemblyRoot"]["placementTransform"]
        rotation = placement["rotation"]
        root_actor = actor_subsystem.spawn_actor_from_object(
            root_mesh,
            unreal.Vector(**placement["locationCm"]),
            unreal.Quat(rotation["x"], rotation["y"], rotation["z"], rotation["w"]).rotator(),
        )
        if root_actor is None:
            raise AdapterFailure("ACTOR_SPAWN_FAILED", "placement", f"Could not place assembly root: {root_part['actorLabel']}")
        root_actor.set_actor_label(root_part["actorLabel"])
        result.record_actor(root_part["actorLabel"], root=True)
        _apply_actor_transform(root_actor, placement, False, result)
        _set_actor_tag(root_actor, actor_identity_value(plan, asset, root_part), result)

        for part in [entry for entry in planned_parts if entry["relationship"] == "child"]:
            mesh = unreal.EditorAssetLibrary.load_asset(part["destination"])
            if not isinstance(mesh, unreal.StaticMesh):
                raise AdapterFailure("PLACEMENT_ASSET_MISSING", "placement", f"Child Static Mesh is missing: {part['destination']}", part["destination"])
            child = actor_subsystem.spawn_actor_from_object(mesh, unreal.Vector(), unreal.Rotator())
            if child is None:
                raise AdapterFailure("ACTOR_SPAWN_FAILED", "placement", f"Could not place assembly child: {part['actorLabel']}")
            child.set_actor_label(part["actorLabel"])
            result.record_actor(part["actorLabel"])
            attached = child.attach_to_actor(
                root_actor,
                unreal.Name(""),
                unreal.AttachmentRule.KEEP_RELATIVE,
                unreal.AttachmentRule.KEEP_RELATIVE,
                unreal.AttachmentRule.KEEP_RELATIVE,
                False,
            )
            if attached is False:
                raise AdapterFailure("ACTOR_ATTACHMENT_FAILED", "placement", f"Could not attach child {part['actorLabel']} to {root_part['actorLabel']}")
            result.record_runtime_write("actor-attachment", part["actorLabel"], f"attach to {root_part['actorLabel']}")
            _apply_actor_transform(child, part["actorLocalTransform"], True, result)
            _set_actor_tag(child, actor_identity_value(plan, asset, part), result)
    result.completed_stages.append("placement")


def stamp_identities(plan: Dict[str, Any], package_sha256: str, result: AdapterResult) -> None:
    library = unreal.EditorAssetLibrary
    registry = unreal.AssetRegistryHelpers.get_asset_registry()
    for asset in plan["assets"]:
        for lod in asset["lods"]:
            folder = lod["importDestination"]
            records = list(registry.get_assets_by_path(folder, recursive=True))
            if not records:
                raise AdapterFailure("MISSING_IMPORTED_SOURCE_FOLDER", "native-assets", f"Imported source folder is empty: {folder}", folder)
            metadata = {
                "familyId": plan["source"]["familyId"],
                "buildId": plan["source"]["buildId"],
                "variantKey": asset["variantKey"],
                "assetState": asset["assetState"],
                "lodLevel": lod["level"],
                "packageSha256": package_sha256,
                "planChecksum": plan["integrity"]["planChecksum"],
            }
            for record in records:
                path = str(record.package_name)
                source_asset = library.load_asset(path)
                if source_asset is None:
                    raise AdapterFailure("MISSING_IMPORTED_SOURCE", "native-assets", f"Imported source cannot be loaded: {path}", path)
                payload = {"sourcePackagePath": lod["packagePath"], "sourceChecksum": lod["checksum"], "metadata": metadata, "assetPath": path}
                library.set_metadata_tag(source_asset, SOURCE_METADATA_TAG, identity_value(plan, "source", payload))
                result.record_write(path, "mutated", "set imported source identity metadata")
                if isinstance(source_asset, unreal.StaticMesh):
                    library.set_metadata_tag(source_asset, GEOMETRY_TAG, mesh_geometry_fingerprint(source_asset, 0))
                    result.record_write(path, "mutated", "set imported source geometry fingerprint")
        for part in asset["parts"]:
            native = library.load_asset(part["destination"])
            if not isinstance(native, unreal.StaticMesh):
                raise AdapterFailure("NATIVE_PART_MISSING", "native-assets", f"Native mesh is missing: {part['destination']}", part["destination"])
            set_identity(native, plan, "mesh", {"asset": asset["placementId"], "part": part})
            result.record_write(part["destination"], "mutated", "set native mesh identity metadata")
            fingerprints = [mesh_geometry_fingerprint(native, level) for level in range(3)]
            library.set_metadata_tag(native, GEOMETRY_TAG, json.dumps(fingerprints, separators=(",", ":")))
            result.record_write(part["destination"], "mutated", "set accepted native geometry fingerprint")


def seal_package_hash_ledger(plan: Dict[str, Any], result: AdapterResult) -> None:
    actor_subsystem = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
    root_label = plan["assets"][0]["assemblyRoot"]["actorLabel"]
    root_actor = next((actor for actor in actor_subsystem.get_all_level_actors() if actor.get_actor_label() == root_label), None)
    if root_actor is None:
        raise AdapterFailure("MISSING_ASSEMBLY_ROOT", "save", "Cannot seal package hashes without the first assembly root.", root_label)
    ledger = []
    for path in managed_asset_paths(plan):
        checksum = package_file_sha256(path)
        if checksum is None:
            raise AdapterFailure("ASSET_PACKAGE_FILE_MISSING", "save", f"Saved asset package file is missing: {path}", path)
        ledger.append(package_hash_tag(path, checksum))
    tags = [str(value) for value in list(root_actor.get_editor_property("tags") or []) if not str(value).startswith(PACKAGE_HASH_TAG_PREFIX)]
    tags.extend(sorted(ledger))
    root_actor.set_editor_property("tags", [unreal.Name(value) for value in tags])
    result.record_runtime_write("actor-metadata", root_label, f"seal {len(ledger)} managed asset package hashes")


def save_all(plan: Dict[str, Any], result: AdapterResult, seal_acceptance: bool = False) -> None:
    if not unreal.EditorAssetLibrary.save_directory(plan["destinationRoot"], only_if_is_dirty=True, recursive=True):
        raise AdapterFailure("ASSET_SAVE_FAILED", "save", "Failed to save the deterministic import directory.")
    result.record_save("asset-directory-save", plan["destinationRoot"])
    if seal_acceptance:
        seal_package_hash_ledger(plan, result)
    if not unreal.get_editor_subsystem(unreal.LevelEditorSubsystem).save_current_level():
        raise AdapterFailure("LEVEL_SAVE_FAILED", "save", "Failed to save the current fixture level.")
    result.record_save("level-save", "/Game/AssetForgeAcceptance")
    residual_dirty = dirty_package_paths()
    if residual_dirty:
        if not unreal.EditorLoadingAndSavingUtils.save_dirty_packages(True, True):
            raise AdapterFailure("AFFECTED_PACKAGE_SAVE_FAILED", "save", "Failed to save every package dirtied by the native operation.")
        for package_path in residual_dirty:
            kind = "asset-directory-save" if package_path.startswith(plan["destinationRoot"] + "/") else "level-save"
            result.record_save(kind, package_path)
        remaining_dirty = dirty_package_paths()
        if remaining_dirty:
            raise AdapterFailure("AFFECTED_PACKAGE_SAVE_FAILED", "save", "Affected packages remained dirty after the fixture save.", remaining_dirty[0])
    result.completed_stages.append("save")


def execute(request: Dict[str, Any], request_dir: Path, result: AdapterResult) -> AdapterResult:
    def request_path(value: str) -> Path:
        root = request_dir.resolve()
        candidate = (root / Path(value)).resolve()
        if root not in candidate.parents:
            raise AdapterFailure("UNSAFE_REQUEST_PATH", "request", "Request paths must stay within Saved/AssetForge.")
        return candidate

    if not isinstance(request.get("packagePath"), str) or not request["packagePath"]:
        raise AdapterFailure("INVALID_REQUEST_SCHEMA", "request", "Request packagePath is required.")
    package_path = request_path(request["packagePath"])
    if not package_path.is_file():
        raise AdapterFailure("PACKAGE_ARCHIVE_REQUIRED", "request", "Native execution requires the exact forgepack archive.")
    package_bytes = package_path.read_bytes()
    package_sha256 = sha256_bytes(package_bytes)
    if not isinstance(request.get("packageSha256"), str) or package_sha256 != request["packageSha256"]:
        raise AdapterFailure("PACKAGE_CHECKSUM_MISMATCH", "validate", "Forgepack checksum differs from the request.")

    package = PackageReader(package_path)
    try:
        registry = load_contract_registry(package)
        result.contract_registry = registry
        try:
            validate_request_contract(request, registry)
        except ContractViolation as failure:
            raise AdapterFailure(failure.code, "request", failure.message, failure.path, failure.category) from failure
        if request["mode"] not in VALID_MODES:
            raise AdapterFailure("UNSUPPORTED_MODE", "request", f"Unsupported adapter mode: {request['mode']}")

        actual_project, project_file = project_identity()
        plugins = required_plugin_snapshot(project_file)
        expected_project = request["expectedFixtureProject"]
        engine_build = str(unreal.SystemLibrary.get_engine_version())
        engine_version = engine_build.split("-", 1)[0]
        branch = engine_build.split("++", 1)[1] if "++" in engine_build else engine_build
        result.identity = {
            **empty_identity(),
            "packageSha256": package_sha256,
            "sourceAttestation": copy.deepcopy(request["externalSourceAttestation"]),
            "engine": {"version": engine_version, "build": engine_build, "compatibleBuild": "5.3.0", "branch": branch},
            "fixture": {"expectedProject": expected_project, "actualProject": actual_project, "matched": actual_project == expected_project},
            "plugins": plugins,
            "mode": request["mode"],
            "conflictPolicy": request["conflictPolicy"],
        }
        if actual_project != expected_project:
            raise AdapterFailure("FIXTURE_PROJECT_MISMATCH", "validate", f"Actual fixture project {actual_project} differs from the request identity {expected_project}.")
        reject_unsupported_process()
        if package.contains("adapters/unreal/BLOCKED.json"):
            raise AdapterFailure("INELIGIBLE_PACKAGE", "validate", "Blocked diagnostic packages are not executable.")
        if package.contains("adapters/unreal/TEST-ONLY.json"):
            raise AdapterFailure("NON_PRODUCTION_EVIDENCE", "validate", "Deterministic test-provider packages are not executable in Unreal.")
        if not package.contains("adapters/unreal/import-plan.json"):
            raise AdapterFailure("MISSING_PACKAGED_PLAN", "validate", "Production package lacks its executable Unreal plan.")

        packaged_plan_bytes = package.read("adapters/unreal/import-plan.json")
        if request.get("planPath"):
            external_path = request_path(request["planPath"])
            if not external_path.is_file() or external_path.read_bytes() != packaged_plan_bytes:
                raise AdapterFailure("EXTERNAL_PLAN_MISMATCH", "validate", "External plan bytes differ from the packaged import plan.")
        try:
            plan = json.loads(packaged_plan_bytes.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise AdapterFailure("INVALID_PLAN_JSON", "validate", "Packaged import plan is invalid JSON.") from error
        if request.get("planChecksum") != plan.get("integrity", {}).get("planChecksum"):
            raise AdapterFailure("PLAN_CHECKSUM_MISMATCH", "validate", "Request plan checksum differs from the packaged plan.")
        if request["conflictPolicy"] not in plan.get("allowedConflictPolicies", []):
            raise AdapterFailure("CONFLICT_POLICY_MISMATCH", "validate", "Requested conflict policy is not authorized by the packaged plan.")
        manifest = validate_plan_v12(plan, package, result, registry)

        runtime_plan = copy.deepcopy(plan)
        runtime_plan["conflictPolicy"] = request["conflictPolicy"]
        result.identity.update({
            "planChecksum": plan["integrity"]["planChecksum"],
            "manifestChecksum": plan["source"]["manifestChecksum"],
            "recipeFileChecksum": plan["source"]["recipeFileChecksum"],
            "recipeChecksum": plan["source"]["recipeChecksum"],
            "familyId": plan["source"]["familyId"],
            "familySlug": plan["source"]["familySlug"],
            "buildId": plan["source"]["buildId"],
            "targetProfile": plan["source"]["targetProfile"],
            "destinationRoot": plan["destinationRoot"],
        })
        mode = request["mode"]
        try:
            runtime_plan = scope_plan_for_request(runtime_plan, request, first_only=mode in {"import", "placement"})
        except ContractViolation as failure:
            raise AdapterFailure(failure.code, "request", failure.message, failure.path, failure.category) from failure
        result.dirty_packages_before = dirty_package_paths()
        if mode == "validate":
            result.dirty_packages_after = dirty_package_paths()
            return result
        if mode == "registry":
            asset_registry_lookup(runtime_plan, result)
            result.dirty_packages_after = dirty_package_paths()
            return result
        if result.dirty_packages_before:
            raise AdapterFailure("DIRTY_PACKAGE_CONFLICT", "validate", "Mutating adapter modes require a clean fixture package state before execution.")

        planned_labels = {part["actorLabel"] for asset in runtime_plan["assets"] for part in asset["parts"]}
        existing_labels = {actor.get_actor_label() for actor in unreal.get_editor_subsystem(unreal.EditorActorSubsystem).get_all_level_actors()}
        had_state = unreal.EditorAssetLibrary.does_directory_exist(runtime_plan["destinationRoot"]) or bool(planned_labels & existing_labels)
        if mode == "full" and request["conflictPolicy"] == "verified-reuse" and verify_complete_reuse(runtime_plan, package_sha256, result):
            return result
        if mode == "full" and request["conflictPolicy"] == "fail":
            assert_no_preexisting_native(runtime_plan)
        if mode == "full" and request["conflictPolicy"] == "deterministic-replacement" and had_state:
            before_snapshot, before_differences = inspect_native_state(runtime_plan, package_sha256)
            result.observations["replacementBefore"] = {"differenceCount": len(before_differences), "differences": before_differences, "snapshot": before_snapshot}
            clear_replacement_state(runtime_plan, result)

        imported: Dict[str, Dict[int, Dict[str, str]]] = {}
        if mode in {"import", "full"}:
            imported = import_lod_sources(runtime_plan, request, package, request_dir, result, first_only=mode == "import")
            if mode == "import":
                result.disposition = classify_scoped_operation_disposition(result.write_operations, result.replaced_assets, result.created_assets, result.new_actors, result.save_operation_count, request["conflictPolicy"], had_state)
                result.dirty_packages_after = dirty_package_paths()
                return result
        if mode == "placement":
            place_assets(runtime_plan, request, result, first_only=True)
            result.disposition = classify_scoped_operation_disposition(result.write_operations, result.replaced_assets, result.created_assets, result.new_actors, result.save_operation_count, request["conflictPolicy"], had_state)
            result.dirty_packages_after = dirty_package_paths()
            return result
        if mode == "save":
            save_all(runtime_plan, result)
            result.disposition = classify_scoped_operation_disposition(result.write_operations, result.replaced_assets, result.created_assets, result.new_actors, result.save_operation_count, request["conflictPolicy"], had_state)
            result.dirty_packages_after = dirty_package_paths()
            return result

        assemble_native_lods(runtime_plan, imported, result)
        configure_native_materials(runtime_plan, package, request_dir / "staging", result)
        configure_sockets_and_collision(runtime_plan, result)
        place_assets(runtime_plan, request, result, first_only=False)
        stamp_identities(runtime_plan, package_sha256, result)
        save_all(runtime_plan, result, seal_acceptance=True)
        snapshot, differences = inspect_native_state(runtime_plan, package_sha256)
        result.verification = snapshot
        result.completed_stages.append("inspect")
        if differences:
            first = differences[0]
            raise AdapterFailure("NATIVE_VERIFICATION_FAILED", "inspect", f"{first['code']}: {first['detail']}", first["path"])
        result.verified_assets = sorted({
            *(item["assetPath"] for item in snapshot["importedSources"]),
            *(item["assetPath"] for item in snapshot["nativeMeshes"]),
            *(item["assetPath"] for item in snapshot["materials"]),
            *(item["parentMaterial"] for item in snapshot["materials"]),
            *(item["assetPath"] for item in snapshot["textures"]),
        })
        result.root_assemblies = [item["rootActorLabel"] for item in snapshot["assemblies"]]
        result.dirty_packages_after = dirty_package_paths()
        if result.dirty_packages_after:
            raise AdapterFailure("DIRTY_PACKAGE_AFTER_SAVE", "save", "Native workflow left dirty packages after save and inspection.")
        result.disposition = "deterministic-replacement" if request["conflictPolicy"] == "deterministic-replacement" and had_state else "created"
        result.recoverable_assets.clear()
        result.rollback_operations.clear()
        return result
    finally:
        package.close()


def write_result(request_dir: Path, result: AdapterResult) -> Tuple[Path, Dict[str, Any]]:
    result_path = request_dir / "import-result.json"
    payload = result.to_dict()
    if result.contract_registry is not None:
        try:
            validate_result_contract(payload, result.contract_registry)
        except ContractViolation as violation:
            invalid_value: Any = payload
            try:
                for segment in violation.path.removeprefix("$/").split("/"):
                    if not segment:
                        continue
                    segment = segment.replace("~1", "/").replace("~0", "~")
                    invalid_value = invalid_value[int(segment)] if isinstance(invalid_value, list) else invalid_value[segment]
            except (KeyError, IndexError, TypeError, ValueError):
                invalid_value = "<unavailable>"
            preview = repr(invalid_value)
            if len(preview) > 240:
                preview = preview[:237] + "..."
            fallback = AdapterResult(started_at=result.started_at, identity=result.identity, contract_registry=result.contract_registry)
            fallback.record_failure(
                AdapterFailure(
                    "RESULT_SCHEMA_INTERNAL_FAILURE",
                    "adapter",
                    f"{violation.message} at {violation.path}: {preview}",
                    violation.path,
                    "schema",
                )
            )
            payload = fallback.to_dict()
            validate_result_contract(payload, result.contract_registry)
    result_path.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return result_path, payload


def run_from_project_request() -> Dict[str, Any]:
    request_dir = project_root() / REQUEST_RELATIVE_PATH.parent
    result = AdapterResult()
    try:
        request, request_dir = load_request()
        result = execute(request, request_dir, result)
    except AdapterFailure as failure:
        result.record_failure(failure)
    except Exception as error:  # Unreal must receive a record instead of an unhandled Python exception.
        failure = AdapterFailure("UNEXPECTED_ADAPTER_ERROR", "adapter", sanitize_text(str(error)))
        result.record_failure(failure)
        result.observations["sanitizedTraceback"] = sanitize_text(traceback.format_exc())
    output, payload = write_result(request_dir, result)
    unreal.log(f"ASSET_FORGE_RESULT status={payload['status']} disposition={payload['disposition']} file={output.name}")
    return payload


if __name__ == "__main__":
    run_from_project_request()
