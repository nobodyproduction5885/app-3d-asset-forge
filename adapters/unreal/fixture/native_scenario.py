"""Controlled native drift for the disposable Asset Forge Unreal fixture only.

Each request applies exactly one saved mutation. The external acceptance driver
then runs ``verified-reuse`` (which must fail with zero writes) followed by
``deterministic-replacement`` (which must repair and report every write).
"""

from __future__ import annotations

import json
import hashlib
import shutil
import re
from pathlib import Path
from typing import Any, Dict, List, Tuple

import unreal

import asset_forge_importer as importer


SCHEMA_VERSION = "1.2.0"
PACKAGED_PLAN_ENTRY = "adapters/unreal/import-plan.json"
SUPPORTED_SCENARIOS = {
    "recover-partial-build", "restore-only", "missing-imported-source-folder", "changed-source-identity",
    "changed-source-mesh-same-triangles", "changed-material-parent", "missing-texture", "changed-texture",
    "wrong-texture-srgb", "wrong-normal-compression", "wrong-normal-green-channel", "missing-socket",
    "extra-socket", "socket-rotation-drift", "socket-scale-drift", "collision-position-drift",
    "collision-rotation-drift", "collision-dimension-drift", "actor-transform-drift", "actor-level-drift",
    "child-actor-transform-drift", "broken-attachment-hierarchy", "extra-managed-actor", "missing-assembly-root", "wrong-child-mesh",
    "incorrect-semantic-root-correction-sign", "omitted-semantic-root-correction", "double-applied-semantic-root-correction",
}
ACCEPTANCE_SCENARIOS = [
    "missing-imported-source-folder",
    "changed-source-identity",
    "changed-source-mesh-same-triangles",
    "changed-material-parent",
    "missing-texture",
    "changed-texture",
    "wrong-texture-srgb",
    "wrong-normal-compression",
    "wrong-normal-green-channel",
    "missing-socket",
    "extra-socket",
    "socket-rotation-drift",
    "socket-scale-drift",
    "collision-position-drift",
    "collision-rotation-drift",
    "collision-dimension-drift",
    "actor-transform-drift",
    "actor-level-drift",
    "broken-attachment-hierarchy",
    "extra-managed-actor",
    "missing-assembly-root",
    "wrong-child-mesh",
]
FOCUSED_TRANSFORM_SCENARIOS = [
    "actor-transform-drift",
    "child-actor-transform-drift",
    "broken-attachment-hierarchy",
    "wrong-child-mesh",
    "missing-assembly-root",
    "actor-level-drift",
    "changed-source-mesh-same-triangles",
    "incorrect-semantic-root-correction-sign",
    "omitted-semantic-root-correction",
    "double-applied-semantic-root-correction",
]


def _project_root() -> Path:
    return Path(unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_dir())).resolve()


def _load_json(path: Path) -> Dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def _request_path(request_dir: Path, value: object, label: str) -> Path:
    if not isinstance(value, str) or not value:
        raise RuntimeError(f"Native scenario request requires {label}.")
    root = request_dir.resolve()
    candidate = (root / Path(value)).resolve()
    if root not in candidate.parents:
        raise RuntimeError(f"Native scenario {label} escapes Saved/AssetForge.")
    return candidate


def _load_request_plan(request_dir: Path, request: Dict[str, Any]) -> Dict[str, Any]:
    external_plan = request.get("planPath")
    if external_plan is not None:
        plan = _load_json(_request_path(request_dir, external_plan, "planPath"))
    else:
        package_path = _request_path(request_dir, request.get("packagePath"), "packagePath")
        if not package_path.is_file():
            raise RuntimeError("Native scenario package archive is missing.")
        package = importer.PackageReader(package_path)
        try:
            plan = json.loads(package.read(PACKAGED_PLAN_ENTRY).decode("utf-8-sig"))
        finally:
            package.close()
    if not isinstance(plan, dict):
        raise RuntimeError("Native scenario import plan must be a JSON object.")
    return plan


def _asset(path: str) -> Any:
    value = unreal.EditorAssetLibrary.load_asset(path)
    if value is None:
        raise RuntimeError(f"Fixture scenario asset is missing: {path}")
    return value


def _save_asset(value: Any) -> None:
    if not unreal.EditorAssetLibrary.save_loaded_asset(value, only_if_is_dirty=False):
        raise RuntimeError(f"Could not save drifted fixture asset: {value.get_path_name()}")


def _save_level() -> None:
    if not unreal.get_editor_subsystem(unreal.LevelEditorSubsystem).save_current_level():
        raise RuntimeError("Could not save the drifted fixture level.")


def _actors() -> Dict[str, Any]:
    subsystem = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
    return {actor.get_actor_label(): actor for actor in subsystem.get_all_level_actors()}


def _source_mesh(plan: Dict[str, Any]) -> Tuple[str, Any]:
    registry = unreal.AssetRegistryHelpers.get_asset_registry()
    folder = plan["assets"][0]["lods"][0]["importDestination"]
    for record in registry.get_assets_by_path(folder, recursive=True):
        path = str(record.package_name)
        value = unreal.EditorAssetLibrary.load_asset(path)
        if isinstance(value, unreal.StaticMesh):
            return path, value
    raise RuntimeError(f"No imported source StaticMesh exists under {folder}")


def _native_part(plan: Dict[str, Any], child: bool = False) -> Tuple[Dict[str, Any], Dict[str, Any], Any]:
    asset = plan["assets"][0]
    relationship = "child" if child else "root"
    part = next((value for value in asset["parts"] if value["relationship"] == relationship), asset["parts"][0])
    return asset, part, _asset(part["destination"])


def _material(plan: Dict[str, Any]) -> Tuple[Dict[str, Any], Any]:
    record = plan["materials"][0]
    value = _asset(record["destination"])
    if not isinstance(value, unreal.MaterialInstanceConstant):
        raise RuntimeError("Planned native material is not a MaterialInstanceConstant.")
    return record, value


def _texture(plan: Dict[str, Any], channel_name: str | None = None) -> Tuple[Dict[str, Any], str, Any]:
    channels = [channel for material in plan["materials"] for channel in material["channels"] if channel["nativeRequired"]]
    channel = next((value for value in channels if value["canonicalChannel"] == channel_name), channels[0])
    path = channel["nativeDestination"]
    if not isinstance(path, str) or not path:
        raise RuntimeError(f"Native fixture texture destination is missing for {channel['canonicalChannel']}")
    value = _asset(path)
    if not isinstance(value, unreal.Texture2D):
        raise RuntimeError("Planned fixture texture is not Texture2D.")
    return channel, path, value


def _socket_target(plan: Dict[str, Any]) -> Tuple[Dict[str, Any], Dict[str, Any], Any, Any]:
    asset = plan["assets"][0]
    socket_plan = asset["sockets"][0]
    part = next(value for value in asset["parts"] if value["name"] == socket_plan["anchorPartName"])
    mesh = _asset(part["destination"])
    socket = mesh.find_socket(socket_plan["name"])
    if socket is None:
        raise RuntimeError("Planned fixture socket is missing before controlled drift.")
    return socket_plan, part, mesh, socket


def _collision_target(plan: Dict[str, Any]) -> Tuple[Dict[str, Any], Dict[str, Any], Any, Any]:
    asset = plan["assets"][0]
    collider = next(value for value in asset["colliders"] if value["collisionEnabled"])
    part = next(value for value in asset["parts"] if value["name"] == collider["targetPartName"])
    mesh = _asset(part["destination"])
    aggregate = mesh.get_editor_property("body_setup").get_editor_property("agg_geom")
    candidates: List[Any] = list(aggregate.get_editor_property("box_elems") or []) if collider["shape"] in {"box", "cylinder"} else list(aggregate.get_editor_property("sphyl_elems") or [])
    prefix = collider["name"] + "-" if collider["shape"] == "cylinder" else collider["name"]
    element = next((value for value in candidates if str(value.get_editor_property("name")).startswith(prefix)), None)
    if element is None:
        raise RuntimeError("Planned fixture collision element is missing before controlled drift.")
    return collider, part, mesh, element


def _recover_partial_build(plan: Dict[str, Any]) -> Dict[str, Any]:
    root_path = plan["destinationRoot"]
    if not root_path.startswith("/Game/AssetForgeImports/"):
        raise RuntimeError("Recovery refuses a destination outside /Game/AssetForgeImports/.")
    subsystem = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
    removed = [actor for actor in subsystem.get_all_level_actors() if actor.get_actor_label().startswith(plan["managedActorPrefix"])]
    if removed and not subsystem.destroy_actors(removed):
        raise RuntimeError("Could not remove disposable managed actors.")
    removed_directory = unreal.EditorAssetLibrary.delete_directory(root_path)
    _save_level()
    return {"destinationRoot": root_path, "removedActorCount": len(removed), "removedDirectory": bool(removed_directory)}


def _apply_drift(plan: Dict[str, Any], scenario: str, run_id: str = "manual") -> Dict[str, Any]:
    if scenario == "restore-only":
        return {"kind": scenario}
    if scenario == "recover-partial-build":
        return {"kind": scenario, **_recover_partial_build(plan)}
    if scenario == "missing-imported-source-folder":
        folder = plan["assets"][0]["lods"][0]["importDestination"]
        if not unreal.EditorAssetLibrary.delete_directory(folder):
            raise RuntimeError(f"Could not remove controlled source folder: {folder}")
        return {"kind": scenario, "assetPath": folder}
    if scenario == "changed-source-identity":
        path, mesh = _source_mesh(plan)
        unreal.EditorAssetLibrary.set_metadata_tag(mesh, importer.SOURCE_METADATA_TAG, "controlled-source-identity-drift")
        _save_asset(mesh)
        return {"kind": scenario, "assetPath": path}
    if scenario == "changed-source-mesh-same-triangles":
        path, mesh = _source_mesh(plan)
        before = int(mesh.get_num_triangles(0))
        fingerprint_before = importer.mesh_geometry_fingerprint(mesh, 0)
        description = mesh.get_static_mesh_description(0)
        if int(description.get_vertex_count()) < 1:
            raise RuntimeError("Controlled source mesh contains no vertices.")
        vertex_id = unreal.VertexID(0)
        position = description.get_vertex_position(vertex_id)
        description.set_vertex_position(vertex_id, unreal.Vector(position.x + 0.25, position.y, position.z))
        mesh.build_from_static_mesh_descriptions([description], build_simple_collision=False, fast_build=False)
        _save_asset(mesh)
        after = int(mesh.get_num_triangles(0))
        if before != after:
            raise RuntimeError("Controlled same-triangle geometry drift changed the triangle count.")
        fingerprint_after = importer.mesh_geometry_fingerprint(mesh, 0)
        if fingerprint_before == fingerprint_after:
            raise RuntimeError("Controlled same-triangle geometry drift did not change the geometry fingerprint.")
        return {
            "kind": scenario,
            "assetPath": path,
            "triangleCountBefore": before,
            "triangleCountAfter": after,
            "geometryFingerprintBefore": fingerprint_before,
            "geometryFingerprintAfter": fingerprint_after,
        }
    if scenario == "changed-material-parent":
        record, material = _material(plan)
        alternatives = [entry for entry in plan["materials"] if entry["destination"] != record["destination"]]
        wrong_parent = _asset(f"{alternatives[0]['sourceImportDestination']}/{alternatives[0]['sourceMaterialName']}") if alternatives else _asset("/Engine/EngineMaterials/DefaultMaterial")
        unreal.MaterialEditingLibrary.set_material_instance_parent(material, wrong_parent)
        _save_asset(material)
        return {"kind": scenario, "assetPath": record["destination"], "wrongParent": wrong_parent.get_path_name().split(".", 1)[0]}
    if scenario == "missing-texture":
        _channel, path, _value = _texture(plan)
        if not unreal.EditorAssetLibrary.delete_asset(path):
            raise RuntimeError(f"Could not remove controlled texture: {path}")
        if not unreal.EditorLoadingAndSavingUtils.save_dirty_packages(True, True):
            raise RuntimeError("Could not persist the controlled missing-texture state.")
        return {"kind": scenario, "assetPath": path, "scenarioSetupSaved": True}
    if scenario == "changed-texture":
        _channel, path, texture = _texture(plan)
        current = float(texture.get_editor_property("adjust_brightness"))
        texture.set_editor_property("adjust_brightness", current + 0.125)
        _save_asset(texture)
        return {"kind": scenario, "assetPath": path, "adjustBrightness": current + 0.125}
    if scenario == "wrong-texture-srgb":
        channel, path, texture = _texture(plan, "base-color")
        texture.set_editor_property("srgb", not bool(channel["srgb"]))
        _save_asset(texture)
        return {"kind": scenario, "assetPath": path}
    if scenario in {"wrong-normal-compression", "wrong-normal-green-channel"}:
        _channel, path, texture = _texture(plan, "normal")
        if scenario == "wrong-normal-compression":
            texture.set_editor_property("compression_settings", unreal.TextureCompressionSettings.TC_DEFAULT)
        else:
            texture.set_editor_property("flip_green_channel", False)
        _save_asset(texture)
        return {"kind": scenario, "assetPath": path}
    if scenario in {"missing-socket", "extra-socket", "socket-rotation-drift", "socket-scale-drift"}:
        socket_plan, part, mesh, socket = _socket_target(plan)
        if scenario == "missing-socket":
            mesh.remove_socket(socket)
        elif scenario == "extra-socket":
            extra = unreal.StaticMeshSocket(outer=mesh)
            extra.set_editor_property("socket_name", "controlled-extra-socket")
            extra.set_editor_property("tag", unreal.Name(socket_plan["managementTag"]))
            mesh.add_socket(extra)
        elif scenario == "socket-rotation-drift":
            socket.set_editor_property("relative_rotation", unreal.Rotator(7.0, 11.0, 13.0))
        else:
            socket.set_editor_property("relative_scale", unreal.Vector(1.25, 1.0, 1.0))
        mesh.modify()
        _save_asset(mesh)
        return {"kind": scenario, "assetPath": part["destination"], "socket": socket_plan["name"]}
    if scenario in {"collision-position-drift", "collision-rotation-drift", "collision-dimension-drift"}:
        collider, part, mesh, element = _collision_target(plan)
        if scenario == "collision-position-drift":
            center = element.get_editor_property("center")
            element.set_editor_property("center", unreal.Vector(center.x + 3.0, center.y, center.z))
        elif scenario == "collision-rotation-drift":
            element.set_editor_property("rotation", unreal.Rotator(5.0, 9.0, 12.0))
        elif collider["shape"] in {"box", "cylinder"}:
            element.set_editor_property("x", float(element.get_editor_property("x")) + 2.0)
        else:
            element.set_editor_property("radius", float(element.get_editor_property("radius")) + 1.0)
        mesh.modify()
        _save_asset(mesh)
        return {"kind": scenario, "assetPath": part["destination"], "collision": collider["name"]}
    if scenario == "actor-transform-drift":
        asset, part, _mesh = _native_part(plan)
        actor = _actors()[part["actorLabel"]]
        location = actor.get_actor_location()
        actor.set_actor_location(unreal.Vector(location.x + 17.0, location.y, location.z), False, False)
        _save_level()
        return {"kind": scenario, "actorLabel": actor.get_actor_label(), "rootId": asset["assemblyRoot"]["rootId"]}
    if scenario == "child-actor-transform-drift":
        _asset_plan, part, _mesh = _native_part(plan, child=True)
        actor = _actors()[part["actorLabel"]]
        component = actor.get_component_by_class(unreal.StaticMeshComponent)
        relative = component.get_editor_property("relative_location")
        component.set_editor_property("relative_location", unreal.Vector(relative.x + 11.0, relative.y, relative.z))
        actor.modify()
        _save_level()
        return {"kind": scenario, "actorLabel": actor.get_actor_label()}
    if scenario in {"incorrect-semantic-root-correction-sign", "omitted-semantic-root-correction", "double-applied-semantic-root-correction"}:
        asset, part, _mesh = _native_part(plan)
        actor = _actors()[part["actorLabel"]]
        if scenario == "incorrect-semantic-root-correction-sign":
            quaternion = unreal.Quat(0.0, 0.0, 0.707107, 0.707107)
        elif scenario == "omitted-semantic-root-correction":
            quaternion = unreal.Quat(0.0, 0.0, 0.0, 1.0)
        else:
            quaternion = unreal.Quat(0.0, 0.0, -1.0, 0.0)
        actor.set_actor_rotation(quaternion.rotator(), False)
        _save_level()
        return {"kind": scenario, "actorLabel": actor.get_actor_label(), "rootId": asset["assemblyRoot"]["rootId"], "quaternion": {"x": quaternion.x, "y": quaternion.y, "z": quaternion.z, "w": quaternion.w}}
    if scenario == "actor-level-drift":
        _asset_plan, part, _mesh = _native_part(plan)
        actor = _actors()[part["actorLabel"]]
        actor_label = actor.get_actor_label()
        drift_level_path = "/Game/AssetForgeDrift_" + hashlib.sha256(run_id.encode("utf-8")).hexdigest()[:12]
        streaming = unreal.EditorLevelUtils.create_new_streaming_level(
            unreal.LevelStreamingAlwaysLoaded,
            drift_level_path,
            False,
        )
        level = streaming.get_loaded_level() if streaming is not None else None
        if level is None or unreal.EditorLevelUtils.move_actors_to_level([actor], streaming) != 1:
            raise RuntimeError("Could not move the controlled actor into the disposable drift sublevel.")
        moved_level_path = level.get_path_name()
        unreal.EditorLoadingAndSavingUtils.save_dirty_packages(True, True)
        target_level_path = _asset_plan["assemblyRoot"]["levelPath"]
        if not unreal.get_editor_subsystem(unreal.LevelEditorSubsystem).load_level(target_level_path):
            raise RuntimeError("Could not reopen the persistent fixture level after controlled actor-level drift.")
        unreal.SystemLibrary.collect_garbage()
        return {"kind": scenario, "actorLabel": actor_label, "level": moved_level_path}
    if scenario == "broken-attachment-hierarchy":
        _asset_plan, part, _mesh = _native_part(plan, child=True)
        actor = _actors()[part["actorLabel"]]
        actor.detach_from_actor(unreal.DetachmentRule.KEEP_WORLD, unreal.DetachmentRule.KEEP_WORLD, unreal.DetachmentRule.KEEP_WORLD)
        _save_level()
        return {"kind": scenario, "actorLabel": actor.get_actor_label()}
    if scenario == "extra-managed-actor":
        asset, part, mesh = _native_part(plan)
        actor = unreal.get_editor_subsystem(unreal.EditorActorSubsystem).spawn_actor_from_object(mesh, unreal.Vector(900.0, 0.0, 0.0), unreal.Rotator())
        if actor is None:
            raise RuntimeError("Could not spawn controlled extra managed actor.")
        actor.set_actor_label(plan["managedActorPrefix"] + "EXTRA_MANAGED")
        actor.set_editor_property("tags", [unreal.Name(importer.actor_identity_value(plan, asset, part))])
        _save_level()
        return {"kind": scenario, "actorLabel": actor.get_actor_label()}
    if scenario == "missing-assembly-root":
        _asset_plan, part, _mesh = _native_part(plan)
        actor = _actors()[part["actorLabel"]]
        if not unreal.get_editor_subsystem(unreal.EditorActorSubsystem).destroy_actor(actor):
            raise RuntimeError("Could not remove the controlled assembly root.")
        _save_level()
        return {"kind": scenario, "actorLabel": part["actorLabel"]}
    if scenario == "wrong-child-mesh":
        asset, part, _mesh = _native_part(plan, child=True)
        child = _actors()[part["actorLabel"]]
        wrong = next(value for value in asset["parts"] if value["destination"] != part["destination"])
        child.get_component_by_class(unreal.StaticMeshComponent).set_static_mesh(_asset(wrong["destination"]))
        _save_level()
        return {"kind": scenario, "actorLabel": part["actorLabel"], "wrongMesh": wrong["destination"]}
    raise RuntimeError(f"Unsupported native fixture scenario: {scenario}")


def apply_from_project_request() -> Dict[str, Any]:
    request_dir = _project_root() / "Saved" / "AssetForge"
    scenario_request = _load_json(request_dir / "native-scenario.json")
    scenario = scenario_request.get("scenario")
    if scenario_request.get("schemaVersion") != SCHEMA_VERSION or scenario not in SUPPORTED_SCENARIOS:
        raise RuntimeError("Unsupported native fixture scenario request.")
    request = _load_json(request_dir / "import-request.json")
    plan = importer.scope_plan_for_request(_load_request_plan(request_dir, request), request)
    mutation = _apply_drift(plan, scenario, str(scenario_request.get("runId", "manual")))
    result = {"schemaVersion": SCHEMA_VERSION, "scenario": scenario, "mutation": mutation}
    (request_dir / "native-scenario-result.json").write_text(json.dumps(result, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    unreal.log(f"ASSET_FORGE_NATIVE_SCENARIO scenario={scenario}")
    return result


def _write_json(path: Path, value: Dict[str, Any]) -> None:
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _preserve_result(request_dir: Path, evidence_dir: Path, name: str) -> Dict[str, Any]:
    result_path = request_dir / "import-result.json"
    if not result_path.is_file():
        raise RuntimeError("Adapter did not write import-result.json.")
    target = evidence_dir / name
    if target.exists():
        raise RuntimeError(f"Refusing to overwrite native acceptance evidence: {target.name}")
    shutil.copyfile(result_path, target)
    result = _load_json(target)
    result["evidenceFile"] = target.name
    result["evidenceSha256"] = _sha256(target)
    return result


def _zero_write(result: Dict[str, Any]) -> bool:
    return (
        result.get("writeOperationCount") == 0
        and result.get("saveOperationCount") == 0
        and not result.get("createdAssets")
        and not result.get("replacedAssets")
        and not result.get("mutatedAssets")
        and not result.get("newActors")
        and not result.get("dirtyPackagesBefore")
        and not result.get("dirtyPackagesAfter")
    )


def _run_with_policy(
    request_path: Path,
    base_request: Dict[str, Any],
    policy: str,
) -> Dict[str, Any]:
    request = dict(base_request)
    request["mode"] = "full"
    request["conflictPolicy"] = policy
    _write_json(request_path, request)
    return importer.run_from_project_request()


def _reopen_saved_level(plan: Dict[str, Any]) -> None:
    level_paths = {asset["assemblyRoot"]["levelPath"] for asset in plan["assets"]}
    if len(level_paths) != 1:
        raise RuntimeError("Native acceptance suite requires one exact fixture level.")
    level_path = next(iter(level_paths))
    subsystem = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)
    if not subsystem.load_level(level_path):
        raise RuntimeError(f"Could not reopen the repaired fixture level: {level_path}")
    unreal.SystemLibrary.collect_garbage()


def run_acceptance_suite() -> Dict[str, Any]:
    """Exercise every controlled drift in an interactive disposable editor.

    The suite consumes ``Saved/AssetForge/native-suite.json`` before the first
    mutation so a later editor restart cannot accidentally replay it.  Every
    drift is checked under zero-write ``verified-reuse``, repaired under
    ``deterministic-replacement``, saved, level-reopened, and checked once more
    under zero-write reuse.  It never closes the editor.
    """

    request_dir = _project_root() / "Saved" / "AssetForge"
    suite_path = request_dir / "native-suite.json"
    request_path = request_dir / "import-request.json"
    suite = _load_json(suite_path)
    scenarios = suite.get("scenarios")
    run_id = suite.get("runId")
    if (
        suite.get("schemaVersion") != SCHEMA_VERSION
        or scenarios not in (ACCEPTANCE_SCENARIOS, FOCUSED_TRANSFORM_SCENARIOS)
        or not isinstance(run_id, str)
        or re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", run_id) is None
    ):
        raise RuntimeError("Native acceptance suite must request the exact ordered scenario set.")
    base_request = _load_json(request_path)
    if base_request.get("mode") != "full":
        raise RuntimeError("Native acceptance suite requires a full adapter request.")
    plan = importer.scope_plan_for_request(_load_request_plan(request_dir, base_request), base_request)
    evidence_dir = request_dir / "Evidence" / run_id
    evidence_dir.mkdir(parents=True, exist_ok=True)
    consumed_suite = evidence_dir / "native-suite-request.json"
    if consumed_suite.exists():
        raise RuntimeError("Native acceptance suite evidence already exists; refusing replay.")
    suite_path.replace(consumed_suite)

    report: Dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "adapterVersion": importer.ADAPTER_VERSION,
        "runId": run_id,
        "suiteKind": "focused-transform" if scenarios == FOCUSED_TRANSFORM_SCENARIOS else "full-native-drift",
        "scenarioCount": len(scenarios),
        "passed": False,
        "scenarios": [],
    }
    report_path = evidence_dir / "native-suite-result.json"
    failures: List[str] = []
    try:
        _run_with_policy(request_path, base_request, "deterministic-replacement")
        baseline = _preserve_result(request_dir, evidence_dir, "00-baseline-deterministic-replacement.json")
        baseline_repair_passed = (
            baseline.get("status") == "succeeded"
            and baseline.get("disposition") in {"deterministic-replacement", "created"}
            and baseline.get("writeOperationCount", 0) > 0
            and baseline.get("saveOperationCount", 0) > 0
            and not baseline.get("dirtyPackagesAfter")
        )
        _reopen_saved_level(plan)
        _run_with_policy(request_path, base_request, "verified-reuse")
        baseline_reuse = _preserve_result(request_dir, evidence_dir, "00-baseline-post-reopen-reuse.json")
        baseline_reuse_passed = (
            baseline_reuse.get("status") == "succeeded"
            and baseline_reuse.get("disposition") == "verified-reuse"
            and _zero_write(baseline_reuse)
        )
        report["baseline"] = {
            "deterministicReplacementRepaired": baseline_repair_passed,
            "postReopenVerifiedReuse": baseline_reuse_passed,
            "repairEvidence": {"file": baseline["evidenceFile"], "sha256": baseline["evidenceSha256"], "writeOperationCount": baseline.get("writeOperationCount"), "saveOperationCount": baseline.get("saveOperationCount")},
            "postReopenEvidence": {"file": baseline_reuse["evidenceFile"], "sha256": baseline_reuse["evidenceSha256"]},
        }
        if not baseline_repair_passed:
            failures.append("baseline: deterministic replacement did not restore the fixture")
        if not baseline_reuse_passed:
            failures.append("baseline: repaired fixture did not reopen as exact zero-write reuse")
        _write_json(report_path, report)
        if failures:
            raise RuntimeError("Native acceptance baseline failed: " + "; ".join(failures))

        for index, scenario in enumerate(scenarios, start=1):
            unreal.log_warning(f"ASSET_FORGE_NATIVE_SUITE_BEGIN index={index} scenario={scenario}")
            mutation = _apply_drift(plan, scenario, run_id)

            _run_with_policy(request_path, base_request, "verified-reuse")
            rejected = _preserve_result(request_dir, evidence_dir, f"{index:02d}-{scenario}-verified-reuse-rejection.json")
            rejection_passed = rejected.get("status") == "failed" and _zero_write(rejected)
            if not rejection_passed:
                failures.append(f"{scenario}: verified-reuse did not fail with zero writes")

            _run_with_policy(request_path, base_request, "deterministic-replacement")
            repaired = _preserve_result(request_dir, evidence_dir, f"{index:02d}-{scenario}-deterministic-replacement.json")
            repair_passed = (
                repaired.get("status") == "succeeded"
                and repaired.get("disposition") == "deterministic-replacement"
                and repaired.get("writeOperationCount", 0) > 0
                and repaired.get("saveOperationCount", 0) > 0
                and not repaired.get("dirtyPackagesAfter")
            )
            if not repair_passed:
                failures.append(f"{scenario}: deterministic replacement did not repair cleanly")

            _reopen_saved_level(plan)
            _run_with_policy(request_path, base_request, "verified-reuse")
            reopened = _preserve_result(request_dir, evidence_dir, f"{index:02d}-{scenario}-post-reopen-reuse.json")
            reopen_passed = (
                reopened.get("status") == "succeeded"
                and reopened.get("disposition") == "verified-reuse"
                and _zero_write(reopened)
            )
            if not reopen_passed:
                failures.append(f"{scenario}: repaired state did not reopen as exact zero-write reuse")

            report["scenarios"].append({
                "scenario": scenario,
                "mutation": mutation,
                "verifiedReuseRejectedBeforeMutation": rejection_passed,
                "deterministicReplacementRepaired": repair_passed,
                "postReopenVerifiedReuse": reopen_passed,
                "rejectionEvidence": {"file": rejected["evidenceFile"], "sha256": rejected["evidenceSha256"]},
                "repairEvidence": {"file": repaired["evidenceFile"], "sha256": repaired["evidenceSha256"], "writeOperationCount": repaired.get("writeOperationCount"), "saveOperationCount": repaired.get("saveOperationCount")},
                "postReopenEvidence": {"file": reopened["evidenceFile"], "sha256": reopened["evidenceSha256"]},
            })
            _write_json(report_path, report)
            unreal.log_warning(f"ASSET_FORGE_NATIVE_SUITE_END index={index} scenario={scenario} reject={rejection_passed} repair={repair_passed} reopen={reopen_passed}")
    finally:
        final_request = dict(base_request)
        final_request["mode"] = "full"
        final_request["conflictPolicy"] = "verified-reuse"
        _write_json(request_path, final_request)

    report["passed"] = not failures and len(report["scenarios"]) == len(scenarios)
    report["failures"] = failures
    _write_json(report_path, report)
    if failures:
        raise RuntimeError("Native acceptance suite failed: " + "; ".join(failures))
    unreal.log_warning(f"ASSET_FORGE_NATIVE_SUITE_COMPLETE scenarios={len(scenarios)}")
    return report
