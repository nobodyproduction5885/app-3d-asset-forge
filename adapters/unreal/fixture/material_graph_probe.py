"""Write a read-only imported-material graph inventory for fixture diagnosis.

Run this from Tools > Execute Python Script in the disposable Unreal fixture.
The output contains only portable Unreal package paths and belongs under
``Saved/AssetForge`` outside source control.
"""

from __future__ import annotations

import json
from pathlib import Path

import unreal

import asset_forge_importer as importer
from asset_forge_contracts import scope_plan_for_request
from asset_forge_inspection import native_material_property_bindings


PACKAGED_PLAN_ENTRY = "adapters/unreal/import-plan.json"
PROPERTIES = {
    "ambient-occlusion": unreal.MaterialProperty.MP_AMBIENT_OCCLUSION,
    "base-color": unreal.MaterialProperty.MP_BASE_COLOR,
    "emissive": unreal.MaterialProperty.MP_EMISSIVE_COLOR,
    "metallic": unreal.MaterialProperty.MP_METALLIC,
    "normal": unreal.MaterialProperty.MP_NORMAL,
    "roughness": unreal.MaterialProperty.MP_ROUGHNESS,
}


def _request_path(request_dir: Path, value: object, label: str) -> Path:
    if not isinstance(value, str) or not value:
        raise RuntimeError(f"Material graph probe request requires {label}.")
    root = request_dir.resolve()
    candidate = (root / Path(value)).resolve()
    if root not in candidate.parents:
        raise RuntimeError(f"Material graph probe {label} escapes Saved/AssetForge.")
    return candidate


def _load_request_plan(request_dir: Path, request: dict[str, object]) -> dict[str, object]:
    external_plan = request.get("planPath")
    if external_plan is not None:
        plan = json.loads(_request_path(request_dir, external_plan, "planPath").read_text(encoding="utf-8-sig"))
    else:
        package_path = _request_path(request_dir, request.get("packagePath"), "packagePath")
        if not package_path.is_file():
            raise RuntimeError("Material graph probe package archive is missing.")
        package = importer.PackageReader(package_path)
        try:
            plan = json.loads(package.read(PACKAGED_PLAN_ENTRY).decode("utf-8-sig"))
        finally:
            package.close()
    if not isinstance(plan, dict):
        raise RuntimeError("Material graph probe import plan must be a JSON object.")
    return plan


def _node_record(node: object, material: object | None = None) -> dict[str, object] | None:
    if node is None:
        return None
    record: dict[str, object] = {
        "class": node.get_class().get_name(),
        "path": node.get_path_name(),
    }
    for property_name in ("texture", "a", "b", "alpha", "input", "texture_object"):
        try:
            value = node.get_editor_property(property_name)
        except Exception:
            continue
        try:
            child = value.get_editor_property("expression")
        except Exception:
            child = value if hasattr(value, "get_class") else None
        if child is not None:
            record[property_name] = {
                "class": child.get_class().get_name(),
                "path": child.get_path_name(),
            }
    try:
        texture = node.get_editor_property("texture")
        if texture is not None:
            record["texture"] = texture.get_path_name().split(".", 1)[0]
    except Exception:
        pass
    if material is not None:
        try:
            record["inputNames"] = [
                str(name)
                for name in unreal.MaterialEditingLibrary.get_material_expression_input_names(node)
            ]
        except Exception as error:
            record["inputNamesError"] = f"{type(error).__name__}: {error}"
        try:
            record["inputNodes"] = [
                _node_record(input_node)
                for input_node in unreal.MaterialEditingLibrary.get_inputs_for_material_expression(material, node)
            ]
        except Exception as error:
            record["inputNodesError"] = f"{type(error).__name__}: {error}"
    return record


def _property_nodes(material: object) -> dict[str, object]:
    return {
        name: {
            "outputName": unreal.MaterialEditingLibrary.get_material_property_input_node_output_name(material, property_value),
            "node": _node_record(
                unreal.MaterialEditingLibrary.get_material_property_input_node(material, property_value),
                material,
            ),
        }
        for name, property_value in PROPERTIES.items()
    }


def _material_expressions(material: object) -> list[dict[str, object]]:
    try:
        expressions = unreal.MaterialEditingLibrary.get_material_expressions(material)
    except Exception as error:
        return [{"error": type(error).__name__, "message": str(error)}]
    records = []
    for expression in expressions:
        record = _node_record(expression)
        if record is not None:
            records.append(record)
    return records


def _candidate_texture_records(material: dict[str, object], library: object) -> list[dict[str, object]]:
    records = []
    for channel in material["channels"]:
        if not channel["nativeRequired"]:
            continue
        for name in channel["importedAssetNameCandidates"]:
            path = f"{channel['sourceImportDestination']}/{name}"
            if not library.does_asset_exist(path):
                continue
            texture = library.load_asset(path)
            record: dict[str, object] = {
                "canonicalChannel": channel["canonicalChannel"],
                "path": path,
                "class": texture.get_class().get_name() if texture is not None else None,
            }
            if isinstance(texture, unreal.Texture2D):
                record.update({
                    "width": int(texture.blueprint_get_size_x()),
                    "height": int(texture.blueprint_get_size_y()),
                    "srgb": bool(texture.get_editor_property("srgb")),
                    "compression": str(texture.get_editor_property("compression_settings")),
                    "flipGreenChannel": bool(texture.get_editor_property("flip_green_channel")),
                })
            records.append(record)
    return records


def run() -> Path:
    evidence_root = Path(unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_saved_dir())) / "AssetForge"
    request = json.loads((evidence_root / "import-request.json").read_text(encoding="utf-8-sig"))
    plan = _load_request_plan(evidence_root, request)
    scoped = scope_plan_for_request(plan, request)
    registry = unreal.AssetRegistryHelpers.get_asset_registry()
    library = unreal.EditorAssetLibrary
    materials = []
    for material in scoped["materials"]:
        source_path = f"{material['sourceImportDestination']}/{material['sourceMaterialName']}"
        source = library.load_asset(source_path)
        bindings = native_material_property_bindings(source) if isinstance(source, unreal.Material) else {}
        records = list(registry.get_assets_by_path(material["sourceImportDestination"], recursive=False))
        materials.append({
            "materialInstanceId": material["materialInstanceId"],
            "sourceMaterialPath": source_path,
            "sourceMaterialClass": source.get_class().get_name() if source is not None else None,
            "propertyBindings": {name: sorted(paths) for name, paths in sorted(bindings.items())},
            "propertyNodes": _property_nodes(source) if isinstance(source, unreal.Material) else {},
            "expressions": _material_expressions(source) if isinstance(source, unreal.Material) else [],
            "candidateTextures": _candidate_texture_records(material, library),
            "channelCandidates": {
                channel["canonicalChannel"]: [
                    f"{channel['sourceImportDestination']}/{name}"
                    for name in channel["importedAssetNameCandidates"]
                ]
                for channel in material["channels"] if channel["nativeRequired"]
            },
            "sourceFolderAssets": sorted({
                str(record.package_name): str(record.asset_class_path.asset_name)
                for record in records
            }.items()),
        })
    output = evidence_root / "material-graph-probe.json"
    output.write_text(json.dumps({"materials": materials}, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    unreal.log(f"ASSET_FORGE_MATERIAL_GRAPH_PROBE file={output.name} materials={len(materials)}")
    return output


run()
