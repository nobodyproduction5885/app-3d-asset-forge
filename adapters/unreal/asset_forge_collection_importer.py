"""Fixture-only collection orchestration above the unchanged Unreal family adapter v1.2.

Canonical family proof assemblies remain adapter-owned. Separate stable collection
placements reference those verified assets; game transforms/material overrides are
preserved independently of managed mesh identity. All members preflight first.
"""
from __future__ import annotations
import copy
import json
from pathlib import Path
import sys
import unreal
import asset_forge_importer as family_adapter
from asset_forge_inspection import inspect_native_state

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "collections"))
from asset_forge_collections import verify_collection, create_plan, identity, slot_id, sha, json_bytes

VERSION = "1.0.0"
TAG = "AssetForgeCollection:"


def actors():
    return list(unreal.get_editor_subsystem(unreal.EditorActorSubsystem).get_all_level_actors())


def labels():
    result = {}
    for actor in actors():
        result.setdefault(actor.get_actor_label(), []).append(actor)
    return result


def actor_path(actor):
    return actor.get_path_name() if actor else None


def receipt_path():
    return family_adapter.project_root() / "Saved/AssetForge/collection-receipt.json"


def ensure_fixture():
    family_adapter.reject_unsupported_process()
    root = family_adapter.project_root()
    marker = root / ".asset-forge-collection-fixture.json"
    if not marker.is_file() or json_bytes(marker.read_bytes()) != {"kind": "disposable-collection-fixture", "engine": "unreal-5.3", "adapterVersion": VERSION}:
        raise ValueError("Collection import requires an explicitly marked disposable Unreal fixture")
    actual, project = family_adapter.project_identity()
    family_adapter.required_plugin_snapshot(project)
    if actual != "AFCollection24":
        raise ValueError("Collection adapter is bounded to AFCollection24")


def inspect_collection(collection_id):
    ensure_fixture()
    receipt = json_bytes(receipt_path().read_bytes()) if receipt_path().is_file() else {"collectionId": collection_id, "members": []}
    if receipt["collectionId"] != collection_id:
        raise ValueError("Fixture contains a different collection receipt")
    by_label = labels()
    members = []
    for entry in receipt["members"]:
        root_matches = by_label.get(entry["slotId"], [])
        valid = len(root_matches) == 1
        root = root_matches[0] if valid else None
        observed = []
        for part in entry["parts"]:
            matches = by_label.get(part["actorLabel"], [])
            actor = matches[0] if len(matches) == 1 else None
            mesh = actor.static_mesh_component.static_mesh if actor and isinstance(actor, unreal.StaticMeshActor) else None
            actual = {"actorLabel": part["actorLabel"], "nativeMesh": mesh.get_path_name().split(".")[0] if mesh else None, "parent": actor.get_attach_parent_actor().get_actor_label() if actor and actor.get_attach_parent_actor() else None}
            if actual != {"actorLabel": part["actorLabel"], "nativeMesh": part["nativeMesh"], "parent": entry["slotId"]}:
                valid = False
            observed.append(actual)
        expected_names = {part["actorLabel"] for part in entry["parts"]}
        actual_managed = {actor.get_actor_label() for actor in actors() if str(TAG + entry["slotId"]) in [str(tag) for tag in actor.tags]}
        if actual_managed != expected_names:
            valid = False
        # Native family v1.2 inspection is retained verbatim, including geometry/material/source hashes.
        package_path = family_adapter.project_root() / "Saved/AssetForge/packages" / (entry["packageSha256"] + ".zip")
        if not package_path.is_file() or sha(package_path.read_bytes()) != entry["packageSha256"]:
            valid = False
        else:
            package = family_adapter.PackageReader(package_path)
            try:
                plan = json_bytes(package.read("adapters/unreal/import-plan.json"))
                _, differences = inspect_native_state(plan, entry["packageSha256"])
                if differences:
                    valid = False
            finally:
                package.close()
        members.append({"memberId": entry["memberId"], "familyId": entry["familyId"], "packageSha256": entry["packageSha256"], "slotId": entry["slotId"], "managedState": "verified" if valid else "conflict", "managedFingerprint": identity(observed)})
    snapshot = {"schemaVersion": "1.0", "engine": "unreal-5.3", "collectionId": collection_id, "dirty": bool(family_adapter.dirty_package_paths()), "members": members, "occupiedSlots": sorted(name for name in by_label if name.startswith("afc_") and "__" not in name)}
    return snapshot, receipt


def desired_parts(family, slot):
    plan = json_bytes(family["payloads"]["adapters/unreal/import-plan.json"])
    parts = []
    for variant_index, asset in enumerate(plan["assets"]):
        for part in asset["parts"]:
            key = str(variant_index) + "/" + part["name"]
            parts.append({"key": key, "actorLabel": slot + "__" + identity(key)[:16], "nativeMesh": part["destination"], "variantIndex": variant_index, "materials": part["materialInstanceIds"]})
    return parts


def material_paths(actor):
    component = actor.static_mesh_component
    return [component.get_material(index).get_path_name().split(".")[0] if component.get_material(index) else None for index in range(component.get_num_materials())]


def preflight(verified, plan, receipt):
    if not plan["executable"]:
        raise ValueError("COLLECTION_IMPORT_CONFLICT_BEFORE_MUTATION")
    by_label = labels()
    for family, action in zip(verified["families"], plan["actions"]):
        staged = family_adapter.project_root() / "Saved/AssetForge/packages" / (family["member"]["packageSha256"] + ".zip")
        if staged.exists() and staged.read_bytes() != verified["payloads"][family["member"]["packagePath"]]:
            raise ValueError("Staged family package conflict before mutation")
        native_plan = json_bytes(family["payloads"]["adapters/unreal/import-plan.json"])
        directory_exists = unreal.EditorAssetLibrary.does_directory_exist(native_plan["destinationRoot"])
        if directory_exists:
            _, differences = inspect_native_state(native_plan, family["member"]["packageSha256"])
            if differences:
                raise ValueError("Target family native content conflicts before mutation")
        else:
            family_adapter.assert_no_preexisting_native(native_plan)
        prior = next((entry for entry in receipt["members"] if entry["memberId"] == action["memberId"]), None)
        if prior:
            desired = {entry["key"]: entry for entry in desired_parts(family, action["slotId"])}
            for old in prior["parts"]:
                actor = by_label[old["actorLabel"]][0]
                overrides = material_paths(actor) != old["managedMaterials"]
                new = desired.get(old["key"])
                if not new:
                    # A part can carry authored transforms or other state beyond materials.
                    # Retirement requires explicit resolution; never infer that it is disposable.
                    raise ValueError("Retiring a collection part requires explicit conflict resolution")
                if overrides and len(old["managedMaterials"]) != len(new["materials"]):
                    raise ValueError("Changing a part would discard a game-authored material override")
        else:
            for part in desired_parts(family, action["slotId"]):
                if part["actorLabel"] in by_label:
                    raise ValueError("Collection placement label conflict")


def apply_placement(family, action, prior, ledger):
    subsystem = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
    by_label = labels()
    root = by_label[action["slotId"]][0] if prior else None
    if root is None:
        x, y, z = family["source"]["presentation"]["positionMeters"]
        # Isolated collection viewing area, 200m away from canonical family proof assemblies.
        root = subsystem.spawn_actor_from_class(unreal.StaticMeshActor, unreal.Vector(z * 100, 20000 - x * 100, y * 100))
        root.set_actor_label(action["slotId"])
        root.set_actor_rotation(unreal.Rotator(0, family["source"]["presentation"]["yawDegrees"], 0), False)
        ledger.append({"kind": "collection-root-create", "memberId": action["memberId"]})
    prior_parts = {part["key"]: part for part in prior["parts"]} if prior else {}
    parts = []
    desired = desired_parts(family, action["slotId"])
    for part in desired:
        old = prior_parts.get(part["key"])
        actor = by_label[old["actorLabel"]][0] if old else None
        overrides = {}
        if actor:
            overrides = {index: actor.static_mesh_component.get_material(index) for index, path in enumerate(material_paths(actor)) if path != old["managedMaterials"][index]}
        else:
            actor = subsystem.spawn_actor_from_class(unreal.StaticMeshActor, root.get_actor_location())
            actor.set_actor_label(part["actorLabel"])
            actor.tags = [unreal.Name(TAG + action["slotId"])]
            actor.attach_to_actor(root, "", unreal.AttachmentRule.KEEP_RELATIVE, unreal.AttachmentRule.KEEP_RELATIVE, unreal.AttachmentRule.KEEP_RELATIVE, False)
            actor.set_actor_relative_location(unreal.Vector(0, -400 * part["variantIndex"], 0), False, False)
            actor.set_actor_relative_rotation(unreal.Rotator(0, -90, 0), False, False)
        mesh = unreal.load_asset(part["nativeMesh"])
        if not mesh:
            raise ValueError("Verified native mesh is missing during placement")
        actor.static_mesh_component.set_static_mesh(mesh)
        # Clear old managed material overrides, then restore only explicit game-authored ones.
        actor.static_mesh_component.set_editor_property("override_materials", [])
        managed = material_paths(actor)
        for index, material in overrides.items():
            actor.static_mesh_component.set_material(index, material)
        parts.append({**part, "managedMaterials": managed})
        ledger.append({"kind": "collection-part-create" if not old else "collection-part-update", "memberId": action["memberId"], "actor": part["actorLabel"]})
    desired_keys = {part["key"] for part in desired}
    for old in prior_parts.values():
        if old["key"] not in desired_keys:
            subsystem.destroy_actor(by_label[old["actorLabel"]][0])
            ledger.append({"kind": "collection-part-retire", "memberId": action["memberId"], "actor": old["actorLabel"]})
    return {"memberId": action["memberId"], "familyId": family["member"]["familyId"], "packageSha256": family["member"]["packageSha256"], "slotId": action["slotId"], "parts": parts}


def run(archive_path: Path, expected_plan=None, apply=False, source_attestation=None):
    ensure_fixture()
    verified = verify_collection(archive_path.read_bytes())
    snapshot, receipt = inspect_collection(verified["manifest"]["collectionId"])
    plan = create_plan(verified["manifest"], snapshot)
    preflight(verified, plan, receipt)
    if not apply:
        return {"schemaVersion": "1.0", "status": "preview", "plan": plan, "inspection": snapshot, "writes": [], "familyResults": []}
    if expected_plan != plan:
        raise ValueError("STALE_COLLECTION_IMPORT_PLAN")
    if all(action["action"] == "verified-reuse" for action in plan["actions"]):
        return {"schemaVersion": "1.0", "status": "succeeded", "plan": plan, "inspection": snapshot, "writes": [], "familyResults": []}
    if source_attestation is None:
        attestation_path = family_adapter.project_root() / "Saved/AssetForge/family-source-attestation.json"
        if not attestation_path.is_file():
            raise ValueError("Explicit external family-source attestation is required")
        source_attestation = json_bytes(attestation_path.read_bytes())
    request_dir = family_adapter.project_root() / "Saved/AssetForge"
    package_dir = request_dir / "packages"
    package_dir.mkdir(exist_ok=True)
    ledger, family_results = [], []
    next_members = copy.deepcopy(receipt["members"])
    for family, action in zip(verified["families"], plan["actions"]):
        if action["action"] == "verified-reuse":
            continue
        package_sha = family["member"]["packageSha256"]
        target = package_dir / (package_sha + ".zip")
        package_bytes = verified["payloads"][family["member"]["packagePath"]]
        if target.exists() and target.read_bytes() != package_bytes:
            raise ValueError("Staged family package conflict")
        if not target.exists():
            target.write_bytes(package_bytes)
        family_plan = json_bytes(family["payloads"]["adapters/unreal/import-plan.json"])
        request = {"schemaVersion": "1.2.0", "requestSchema": "asset-forge.unreal-request/1.2.0", "packagePath": "packages/" + target.name, "packageSha256": package_sha, "planChecksum": family_plan["integrity"]["planChecksum"], "expectedFixtureProject": "AFCollection24", "mode": "full", "conflictPolicy": "verified-reuse", "externalSourceAttestation": source_attestation}
        result = family_adapter.execute(request, request_dir, family_adapter.AdapterResult())
        _, payload = family_adapter.write_result(request_dir, result)
        family_results.append(payload)
        if payload["status"] != "succeeded":
            raise ValueError("Existing v1.2 family adapter failed")
        prior = next((entry for entry in next_members if entry["memberId"] == action["memberId"]), None)
        placement = apply_placement(family, action, prior, ledger)
        next_members = [entry for entry in next_members if entry["memberId"] != action["memberId"]] + [placement]
        if not unreal.get_editor_subsystem(unreal.LevelEditorSubsystem).save_current_level():
            raise ValueError("Collection placement save failed")
        ledger.append({"kind": "collection-level-save", "memberId": action["memberId"]})
    next_members.sort(key=lambda entry: next(index for index, member in enumerate(verified["manifest"]["members"]) if member["memberId"] == entry["memberId"]))
    receipt_path().write_text(json.dumps({"schemaVersion": "1.0", "collectionId": plan["collectionId"], "members": next_members}, sort_keys=True), encoding="utf-8")
    after, _ = inspect_collection(plan["collectionId"])
    if any(member["managedState"] != "verified" for member in after["members"]):
        raise ValueError("Collection post-save inspection failed")
    return {"schemaVersion": "1.0", "status": "succeeded", "plan": plan, "inspection": after, "writes": ledger, "familyResults": family_results}
