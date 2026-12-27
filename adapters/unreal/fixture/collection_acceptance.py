"""Bounded native collection acceptance; run only inside the marked AFCollection24 fixture."""
import json
from pathlib import Path
import unreal
import asset_forge_collection_importer as adapter


def saved_files():
    root = adapter.family_adapter.project_root()
    return {path.relative_to(root).as_posix(): adapter.sha(path.read_bytes())
            for path in (root / "Content").rglob("*") if path.is_file() and path.suffix != ".umap"}


def authored_state():
    result = {}
    for actor in adapter.actors():
        label = actor.get_actor_label()
        if label.startswith("afc_") or label == "AF_COLLECTION_GAME_AUTHORED":
            transform = actor.get_actor_transform()
            result[label] = {"path": actor.get_path_name(), "location": [transform.translation.x, transform.translation.y, transform.translation.z],
                             "rotation": [transform.rotation.x, transform.rotation.y, transform.rotation.z, transform.rotation.w], "scale": [transform.scale3d.x, transform.scale3d.y, transform.scale3d.z],
                             "materials": adapter.material_paths(actor) if isinstance(actor, unreal.StaticMeshActor) else []}
    return result


def run(archive, mode):
    adapter.ensure_fixture()
    if mode == "reopen":
        result = adapter.run(archive)
        assert all(action["action"] == "verified-reuse" for action in result["plan"]["actions"])
        return {"status": "passed", "mode": mode, "inspection": result["inspection"], "authored": authored_state()}
    if mode != "update-isolation":
        raise ValueError("Unsupported bounded fixture acceptance mode")
    receipt = json.loads(adapter.receipt_path().read_text())
    assert len(receipt["members"]) == 4
    subsystem = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
    by_label = adapter.labels()
    axe = next(entry for entry in receipt["members"] if entry["memberId"] == "axe")
    root = by_label[axe["slotId"]][0]
    position = root.get_actor_location()
    root.set_actor_location(unreal.Vector(position.x + 75, position.y + 25, position.z + 15), False, False)
    material = unreal.load_asset("/Engine/BasicShapes/BasicShapeMaterial")
    part = by_label[axe["parts"][0]["actorLabel"]][0]
    part.static_mesh_component.set_material(0, material)
    unrelated = subsystem.spawn_actor_from_class(unreal.StaticMeshActor, unreal.Vector(600, 20600, 60))
    unrelated.set_actor_label("AF_COLLECTION_GAME_AUTHORED")
    unrelated.static_mesh_component.set_static_mesh(unreal.load_asset("/Engine/BasicShapes/Cube"))
    unrelated.static_mesh_component.set_material(0, material)
    unrelated.tags = [unreal.Name("GameAuthoredFixture")]
    assert unreal.get_editor_subsystem(unreal.LevelEditorSubsystem).save_current_level()
    before_files, before_authored = saved_files(), authored_state()
    preview = adapter.run(archive)
    assert [entry["action"] for entry in preview["plan"]["actions"]] == ["deterministic-update", "verified-reuse", "verified-reuse", "verified-reuse"]
    result = adapter.run(archive, preview["plan"], True)
    after_authored = authored_state()
    # Managed material defaults may change only on the updated member. Preserve all transforms,
    # the explicit axe material override, and every unrelated material/reference.
    for label, before in before_authored.items():
        after = after_authored[label]
        for field in ("path", "location", "rotation", "scale"):
            assert before[field] == after[field], (label, field)
        if not label.startswith(axe["slotId"] + "__") or label == part.get_actor_label():
            assert before["materials"] == after["materials"], label
    after_files = saved_files()
    assert all(after_files.get(path) == checksum for path, checksum in before_files.items()), "Existing family asset changed"
    repeated = adapter.run(archive)
    reapplied = adapter.run(archive, repeated["plan"], True)
    assert reapplied["writes"] == [] and reapplied["familyResults"] == []
    conflict = subsystem.spawn_actor_from_class(unreal.StaticMeshActor, unreal.Vector(0, 20000, 0))
    conflict.set_actor_label(axe["slotId"])
    assert unreal.get_editor_subsystem(unreal.LevelEditorSubsystem).save_current_level()
    conflict_files, conflict_state = saved_files(), authored_state()
    receipt_hash = adapter.sha(adapter.receipt_path().read_bytes())
    try:
        adapter.run(archive)
        raise AssertionError("Duplicate placement was not rejected")
    except ValueError as error:
        assert "CONFLICT_BEFORE_MUTATION" in str(error)
    assert saved_files() == conflict_files and authored_state() == conflict_state
    assert adapter.sha(adapter.receipt_path().read_bytes()) == receipt_hash
    subsystem.destroy_actor(conflict)
    assert unreal.get_editor_subsystem(unreal.LevelEditorSubsystem).save_current_level()
    return {"status": "passed", "mode": mode, "update": result, "identicalReimportWrites": 0,
            "preservedExistingAssetFiles": len(before_files), "preservedPlacementCount": len(before_authored),
            "gameAuthoredMaterialOverride": part.static_mesh_component.get_material(0).get_path_name(),
            "conflictBeforeMutation": True, "authored": authored_state()}
