"""Read-only Unreal desired-state inspection for Asset Forge.

Mutation lives in ``asset_forge_importer.py``.  This module only reads editor
state, produces the strict v1.2 verification snapshot, and reports exact drift.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

import unreal

from asset_forge_contracts import compare_imported_source_inventory


ADAPTER_VERSION = "1.2.0"
METADATA_TAG = "AssetForgeIdentityV1"
SOURCE_METADATA_TAG = "AssetForgeSourceIdentityV1"
GEOMETRY_TAG = "AssetForgeGeometryV1"
ACTOR_TAG_PREFIX = "AssetForgeActorV1:"
PACKAGE_HASH_TAG_PREFIX = "AssetForgePackageHashV1:"
ASSET_FORGE_SOCKET_TAG = "AssetForgeManagedV1"
UNREAL_FLOAT_TOLERANCE = 1e-4


def _number(value: Any) -> Any:
    result = round(float(value), 6)
    if result == 0:
        return 0
    return int(result) if result.is_integer() else result


def _vector(value: Any) -> Dict[str, float]:
    return {"x": _number(value.x), "y": _number(value.y), "z": _number(value.z)}


def _quat(value: Any) -> Dict[str, float]:
    components = [float(value.x), float(value.y), float(value.z), float(value.w)]
    length = math.sqrt(sum(component * component for component in components))
    if length <= 1e-9:
        components = [0.0, 0.0, 0.0, 1.0]
    else:
        components = [component / length for component in components]
    if components[3] < 0 or (components[3] == 0 and next((component for component in components[:3] if component != 0), 0) < 0):
        components = [-component for component in components]
    return {"x": _number(components[0]), "y": _number(components[1]), "z": _number(components[2]), "w": _number(components[3])}


def _rotator_quat(value: Any) -> Dict[str, float]:
    return _quat(value.quaternion())


def _identity_transform() -> Dict[str, Any]:
    return {
        "locationCm": {"x": 0.0, "y": 0.0, "z": 0.0},
        "rotation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
        "scale": {"x": 1.0, "y": 1.0, "z": 1.0},
    }


def _actor_transform(actor: Any) -> Dict[str, Any]:
    return {
        "locationCm": _vector(actor.get_actor_location()),
        "rotation": _rotator_quat(actor.get_actor_rotation()),
        "scale": _vector(actor.get_actor_scale3d()),
    }


def _relative_transform(actor: Any) -> Dict[str, Any]:
    component = actor.get_editor_property("static_mesh_component")
    if component is None:
        return _identity_transform()
    return {
        "locationCm": _vector(component.get_editor_property("relative_location")),
        "rotation": _rotator_quat(component.get_editor_property("relative_rotation")),
        "scale": _vector(component.get_editor_property("relative_scale3d")),
    }


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _equivalent(left: Any, right: Any) -> bool:
    if isinstance(left, bool) or isinstance(right, bool):
        return type(left) is type(right) and left == right
    if isinstance(left, (int, float)) and isinstance(right, (int, float)):
        return abs(float(left) - float(right)) <= UNREAL_FLOAT_TOLERANCE
    if isinstance(left, dict) and isinstance(right, dict):
        return set(left) == set(right) and all(_equivalent(left[key], right[key]) for key in left)
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(_equivalent(actual, desired) for actual, desired in zip(left, right))
    return left == right


def identity_value(plan: Dict[str, Any], kind: str, payload: Dict[str, Any]) -> str:
    return _canonical({"adapterVersion": ADAPTER_VERSION, "kind": kind, "planChecksum": plan["integrity"]["planChecksum"], "payload": payload})


def actor_identity_value(plan: Dict[str, Any], asset: Dict[str, Any], part: Dict[str, Any]) -> str:
    digest = hashlib.sha256(identity_value(plan, "actor", {"rootId": asset["assemblyRoot"]["rootId"], "part": part}).encode("utf-8")).hexdigest()
    return ACTOR_TAG_PREFIX + digest


def actor_identity_tag(actor: Any) -> str:
    tags = [str(tag) for tag in list(actor.get_editor_property("tags") or [])]
    return next((tag for tag in tags if tag.startswith(ACTOR_TAG_PREFIX)), "")


def asset_path(value: Any) -> str:
    return value.get_path_name().split(".", 1)[0]


def managed_asset_paths(plan: Dict[str, Any]) -> List[str]:
    library = unreal.EditorAssetLibrary
    paths = {
        destination
        for material in plan["materials"]
        for destination in (
            [material["parentDestination"], material["destination"]]
            + [channel["nativeDestination"] for channel in material["channels"] if channel["nativeDestination"] is not None]
        )
    }
    paths.update(part["destination"] for asset in plan["assets"] for part in asset["parts"])
    for asset in plan["assets"]:
        for lod in asset["lods"]:
            folder = lod["importDestination"]
            inventory = lod["importedSourceInventory"]
            paths.update(f"{folder}/{entry['assetName']}" for entry in inventory["meshes"] + inventory["materials"])
            for group in inventory["textureCandidateGroups"]:
                candidates = [f"{folder}/{name}" for name in group["acceptedAssetNameCandidates"]]
                matches = [
                    path for path in candidates
                    if library.does_asset_exist(path) and isinstance(library.load_asset(path), unreal.Texture2D)
                ]
                if len(matches) == 1:
                    paths.add(matches[0])
    return sorted(paths)


def package_file_sha256(unreal_asset_path: str) -> Optional[str]:
    if not unreal_asset_path.startswith("/Game/"):
        return None
    relative = Path(*unreal_asset_path[len("/Game/"):].split("/"))
    location = Path(unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_content_dir())) / relative.parent / (relative.name + ".uasset")
    if not location.is_file():
        return None
    digest = hashlib.sha256()
    with location.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def package_hash_tag(unreal_asset_path: str, checksum: str) -> str:
    identity = hashlib.sha256(unreal_asset_path.encode("utf-8")).hexdigest()
    return f"{PACKAGE_HASH_TAG_PREFIX}{identity}:{checksum}"


def actor_mesh_path(actor: Any) -> Optional[str]:
    component = actor.get_component_by_class(unreal.StaticMeshComponent)
    if component is None:
        return None
    mesh = component.get_editor_property("static_mesh")
    return asset_path(mesh) if mesh else None


def _id_number(value: Any) -> int:
    for name in ("get_value", "get_index"):
        method = getattr(value, name, None)
        if callable(method):
            return int(method())
    match = __import__("re").search(r"-?\d+", str(value))
    return int(match.group(0)) if match else 0


def _mesh_description_payload(mesh: Any, level: int) -> Optional[Dict[str, Any]]:
    description = None
    for getter_name in ("get_static_mesh_description", "get_mesh_description"):
        getter = getattr(mesh, getter_name, None)
        if callable(getter):
            try:
                description = getter(level)
            except Exception:
                description = None
        if description is not None:
            break
    if description is None:
        subsystem = unreal.get_editor_subsystem(unreal.StaticMeshEditorSubsystem)
        getter = getattr(subsystem, "get_mesh_description", None)
        if callable(getter):
            try:
                description = getter(mesh, level)
            except Exception:
                description = None
    if description is None:
        return None

    vertices_method = getattr(description, "get_vertices", None) or getattr(description, "get_vertex_ids", None)
    position_method = getattr(description, "get_vertex_position", None)
    triangles_method = getattr(description, "get_triangles", None) or getattr(description, "get_triangle_ids", None)
    triangle_vertices_method = getattr(description, "get_triangle_vertices", None)
    if not callable(position_method) or not callable(triangle_vertices_method):
        return None
    try:
        vertex_ids = (
            list(vertices_method())
            if callable(vertices_method)
            else [unreal.VertexID(index) for index in range(int(description.get_vertex_count()))]
        )
        triangle_ids = (
            list(triangles_method())
            if callable(triangles_method)
            else [unreal.TriangleID(index) for index in range(int(description.get_triangle_count()))]
        )
        vertices = []
        for vertex_id in sorted(vertex_ids, key=_id_number):
            vertices.append([_id_number(vertex_id), _vector(position_method(vertex_id))])
        triangles = []
        for triangle_id in sorted(triangle_ids, key=_id_number):
            triangles.append([_id_number(triangle_id), [_id_number(vertex_id) for vertex_id in triangle_vertices_method(triangle_id)]])
        return {"method": "mesh-description-v1", "vertices": vertices, "triangles": triangles}
    except Exception:
        return None


def _mesh_bounds(mesh: Any) -> Tuple[Dict[str, float], Dict[str, float]]:
    try:
        bounds = mesh.get_bounding_box()
        return _vector(bounds.min), _vector(bounds.max)
    except Exception:
        bounds = mesh.get_bounds()
        origin = bounds.origin
        extent = bounds.box_extent
        return (
            {"x": _number(origin.x - extent.x), "y": _number(origin.y - extent.y), "z": _number(origin.z - extent.z)},
            {"x": _number(origin.x + extent.x), "y": _number(origin.y + extent.y), "z": _number(origin.z + extent.z)},
        )


def _source_bounds_to_imported_mesh_local(bounds: Dict[str, Any]) -> Dict[str, Any]:
    corners = [
        {"x": _number(float(x) * 100.0), "y": _number(float(z) * 100.0), "z": _number(float(y) * 100.0)}
        for x in (bounds["minimum"]["x"], bounds["maximum"]["x"])
        for y in (bounds["minimum"]["y"], bounds["maximum"]["y"])
        for z in (bounds["minimum"]["z"], bounds["maximum"]["z"])
    ]
    return {
        "minimumCm": {axis: _number(min(float(point[axis]) for point in corners)) for axis in ("x", "y", "z")},
        "maximumCm": {axis: _number(max(float(point[axis]) for point in corners)) for axis in ("x", "y", "z")},
    }


def _bounds_center_extents(bounds: Dict[str, Any]) -> Tuple[Dict[str, float], Dict[str, float]]:
    minimum = bounds["minimumCm"]
    maximum = bounds["maximumCm"]
    center = {axis: _number((float(minimum[axis]) + float(maximum[axis])) / 2.0) for axis in ("x", "y", "z")}
    extents = {axis: _number((float(maximum[axis]) - float(minimum[axis])) / 2.0) for axis in ("x", "y", "z")}
    return center, extents


def _transform_point(point: Dict[str, Any], transform: Dict[str, Any]) -> Dict[str, float]:
    scale = transform["scale"]
    x = float(point["x"]) * float(scale["x"])
    y = float(point["y"]) * float(scale["y"])
    z = float(point["z"]) * float(scale["z"])
    rotation = transform["rotation"]
    qx, qy, qz, qw = (float(rotation[key]) for key in ("x", "y", "z", "w"))
    length = math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw)
    if length <= 1e-9:
        qx, qy, qz, qw = 0.0, 0.0, 0.0, 1.0
    else:
        qx, qy, qz, qw = qx / length, qy / length, qz / length, qw / length
    dot = qx * x + qy * y + qz * z
    cross_x = qy * z - qz * y
    cross_y = qz * x - qx * z
    cross_z = qx * y - qy * x
    scalar = qw * qw - (qx * qx + qy * qy + qz * qz)
    rotated = {
        "x": 2.0 * dot * qx + scalar * x + 2.0 * qw * cross_x,
        "y": 2.0 * dot * qy + scalar * y + 2.0 * qw * cross_y,
        "z": 2.0 * dot * qz + scalar * z + 2.0 * qw * cross_z,
    }
    location = transform["locationCm"]
    return {axis: _number(rotated[axis] + float(location[axis])) for axis in ("x", "y", "z")}


def _transform_bounds(bounds: Dict[str, Any], transform: Dict[str, Any]) -> Dict[str, Any]:
    minimum = bounds["minimumCm"]
    maximum = bounds["maximumCm"]
    corners = [
        _transform_point({"x": x, "y": y, "z": z}, transform)
        for x in (minimum["x"], maximum["x"])
        for y in (minimum["y"], maximum["y"])
        for z in (minimum["z"], maximum["z"])
    ]
    return {
        "minimumCm": {axis: _number(min(float(point[axis]) for point in corners)) for axis in ("x", "y", "z")},
        "maximumCm": {axis: _number(max(float(point[axis]) for point in corners)) for axis in ("x", "y", "z")},
    }


def _rotate_vector(value: Dict[str, Any], rotation: Dict[str, Any]) -> Dict[str, float]:
    return _transform_point(value, {
        "locationCm": {"x": 0, "y": 0, "z": 0},
        "rotation": rotation,
        "scale": {"x": 1, "y": 1, "z": 1},
    })


def _union_bounds(values: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    if not values:
        return {"minimumCm": {"x": 0, "y": 0, "z": 0}, "maximumCm": {"x": 0, "y": 0, "z": 0}}
    return {
        "minimumCm": {axis: _number(min(float(value["minimumCm"][axis]) for value in values)) for axis in ("x", "y", "z")},
        "maximumCm": {axis: _number(max(float(value["maximumCm"][axis]) for value in values)) for axis in ("x", "y", "z")},
    }


def _within_tolerance(left: Any, right: Any, tolerance: float) -> bool:
    if isinstance(left, bool) or isinstance(right, bool):
        return type(left) is type(right) and left == right
    if isinstance(left, (int, float)) and isinstance(right, (int, float)):
        return abs(float(left) - float(right)) <= tolerance
    if isinstance(left, dict) and isinstance(right, dict):
        return set(left) == set(right) and all(_within_tolerance(left[key], right[key], tolerance) for key in left)
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(_within_tolerance(actual, desired, tolerance) for actual, desired in zip(left, right))
    return left == right


def mesh_geometry_fingerprint(mesh: Any, level: int) -> str:
    mesh_library = unreal.EditorStaticMeshLibrary
    subsystem = unreal.get_editor_subsystem(unreal.StaticMeshEditorSubsystem)
    minimum, maximum = _mesh_bounds(mesh)
    payload = _mesh_description_payload(mesh, level)
    if payload is None:
        payload = {
            "method": "render-metrics-fallback-v1",
            "triangleCount": int(mesh.get_num_triangles(level)),
            "vertexCount": int(subsystem.get_number_verts(mesh, level)),
            "boundsMinCm": minimum,
            "boundsMaxCm": maximum,
        }
    return hashlib.sha256(_canonical(payload).encode("utf-8")).hexdigest()


def _socket_snapshot(mesh: Any) -> List[Dict[str, Any]]:
    try:
        sockets = list(mesh.get_sockets_by_tag(unreal.Name(ASSET_FORGE_SOCKET_TAG)) or [])
    except Exception:
        sockets = []
    result = []
    for socket in sockets:
        result.append({
            "name": str(socket.get_editor_property("socket_name")),
            "managementTag": str(socket.get_editor_property("tag")),
            "transform": {
                "locationCm": _vector(socket.get_editor_property("relative_location")),
                "rotation": _rotator_quat(socket.get_editor_property("relative_rotation")),
                "scale": _vector(socket.get_editor_property("relative_scale")),
            },
        })
    return sorted(result, key=lambda item: item["name"].casefold())


def _collision_snapshot(mesh: Any) -> List[Dict[str, Any]]:
    body_setup = mesh.get_editor_property("body_setup")
    if not isinstance(body_setup, unreal.BodySetup):
        return []
    aggregate = body_setup.get_editor_property("agg_geom")
    result: List[Dict[str, Any]] = []
    for element in list(aggregate.get_editor_property("box_elems") or []):
        result.append({
            "name": str(element.get_editor_property("name")),
            "type": "box",
            "centerCm": _vector(element.get_editor_property("center")),
            "rotation": _rotator_quat(element.get_editor_property("rotation")),
            "dimensionsCm": {"x": _number(element.get_editor_property("x")), "y": _number(element.get_editor_property("y")), "z": _number(element.get_editor_property("z"))},
        })
    for element in list(aggregate.get_editor_property("sphyl_elems") or []):
        radius = float(element.get_editor_property("radius"))
        length = float(element.get_editor_property("length"))
        result.append({
            "name": str(element.get_editor_property("name")),
            "type": "capsule",
            "centerCm": _vector(element.get_editor_property("center")),
            "rotation": _rotator_quat(element.get_editor_property("rotation")),
            "dimensionsCm": {"x": _number(radius * 2), "y": _number(radius * 2), "z": _number(length + radius * 2)},
        })
    for element in list(aggregate.get_editor_property("sphere_elems") or []):
        radius = float(element.get_editor_property("radius"))
        result.append({
            "name": str(element.get_editor_property("name")),
            "type": "sphere",
            "centerCm": _vector(element.get_editor_property("center")),
            "rotation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
            "dimensionsCm": {"x": _number(radius * 2), "y": _number(radius * 2), "z": _number(radius * 2)},
        })
    return sorted(result, key=lambda item: (item["name"].casefold(), item["type"]))


def _planned_collision_snapshot(asset: Dict[str, Any], part: Dict[str, Any]) -> List[Dict[str, Any]]:
    result: List[Dict[str, Any]] = []

    def compose(left: Tuple[float, float, float, float], right: Tuple[float, float, float, float]) -> Tuple[float, float, float, float]:
        lx, ly, lz, lw = left
        rx, ry, rz, rw = right
        return (
            lw * rx + lx * rw + ly * rz - lz * ry,
            lw * ry - lx * rz + ly * rw + lz * rx,
            lw * rz + lx * ry - ly * rx + lz * rw,
            lw * rw - lx * rx - ly * ry - lz * rz,
        )

    for collider in asset["colliders"]:
        if collider["targetPartName"] != part["name"] or not collider["collisionEnabled"]:
            continue
        dimensions = collider["dimensionsCm"]
        center = {key: _number(value) for key, value in collider["transform"]["locationCm"].items()}
        rotation = collider["transform"]["rotation"]
        quaternion = (float(rotation["x"]), float(rotation["y"]), float(rotation["z"]), float(rotation["w"]))
        if collider["shape"] == "cylinder":
            half_x = float(dimensions["x"]) / 2.0
            half_y = float(dimensions["y"]) / 2.0
            for index in range(8):
                angle = index * math.pi / 8.0
                directional_radius = 1.0 / math.sqrt((math.cos(angle) / half_x) ** 2 + (math.sin(angle) / half_y) ** 2)
                local = (0.0, 0.0, math.sin(angle / 2.0), math.cos(angle / 2.0))
                qx, qy, qz, qw = compose(quaternion, local)
                actual_quat = unreal.Quat(qx, qy, qz, qw).rotator().quaternion()
                result.append({
                    "name": f"{collider['name']}-{index + 1}", "type": "box", "centerCm": center, "rotation": _quat(actual_quat),
                    "dimensionsCm": {
                        "x": _number(directional_radius * 2.0),
                        "y": _number(min(half_x, half_y) * 2.0 * math.sin(math.pi / 8.0)),
                        "z": _number(dimensions["z"]),
                    },
                })
        else:
            actual_quat = unreal.Quat(*quaternion).rotator().quaternion()
            result.append({
                "name": collider["name"], "type": collider["shape"], "centerCm": center, "rotation": _quat(actual_quat),
                "dimensionsCm": {key: _number(value) for key, value in dimensions.items()},
            })
    return sorted(result, key=lambda item: (item["name"].casefold(), item["type"]))


def _texture_compression(texture: Any) -> str:
    value = texture.get_editor_property("compression_settings")
    if value == unreal.TextureCompressionSettings.TC_NORMALMAP:
        return "normal-map"
    if value == unreal.TextureCompressionSettings.TC_MASKS:
        return "masks"
    return "default"


def texture_size(texture: Any) -> Tuple[int, int]:
    try:
        source = texture.get_editor_property("source")
        width = int(source.get_size_x())
        height = int(source.get_size_y())
        if width > 0 and height > 0:
            return width, height
    except Exception:
        pass
    # ``Blueprint_GetSizeX/Y`` can briefly report a lower resident mip while a
    # saved texture is being restored during editor startup.  The native asset
    # registry's Dimensions tag records the persisted Texture2D source size and
    # is available before streaming finishes, so prefer it over render-resource
    # dimensions for deterministic save/reopen inspection.
    try:
        asset_data = unreal.EditorAssetLibrary.find_asset_data(texture.get_path_name())
        dimensions = asset_data.get_tag_value("Dimensions")
        match = re.fullmatch(r"(\d+)x(\d+)", str(dimensions or ""))
        if match:
            width, height = (int(match.group(1)), int(match.group(2)))
            if width > 0 and height > 0:
                return width, height
    except Exception:
        pass
    for names in (("blueprint_get_size_x", "blueprint_get_size_y"), ("get_size_x", "get_size_y")):
        x = getattr(texture, names[0], None)
        y = getattr(texture, names[1], None)
        if callable(x) and callable(y):
            return int(x()), int(y())
    return 0, 0


def _graph_texture_paths(plan_channel: Dict[str, Any], property_bindings: Dict[str, set[str]]) -> set[str]:
    channel = plan_channel["canonicalChannel"]
    if channel == "metallic-roughness":
        metallic = property_bindings.get("metallic", set())
        roughness = property_bindings.get("roughness", set())
        return set(metallic) if metallic == roughness else set()
    return set(property_bindings.get(channel, set()))


def find_texture(plan_channel: Dict[str, Any], property_bindings: Optional[Dict[str, set[str]]] = None) -> Tuple[Optional[str], List[str]]:
    library = unreal.EditorAssetLibrary
    candidates = [f"{plan_channel['sourceImportDestination']}/{name}" for name in plan_channel["importedAssetNameCandidates"]]
    graph_paths = _graph_texture_paths(plan_channel, property_bindings) if property_bindings is not None else None
    matches = [
        candidate for candidate in candidates
        if (graph_paths is None or candidate in graph_paths)
        and library.does_asset_exist(candidate)
        and isinstance(library.load_asset(candidate), unreal.Texture2D)
    ]
    return (matches[0] if len(matches) == 1 else None), matches


def _source_material_path(plan: Dict[str, Any], material: Dict[str, Any]) -> str:
    """Resolve the exact Interchange material name from the LOD inventory."""

    source_asset = next((asset for asset in plan["assets"] if asset["id"] == material["sourceAssetId"]), None)
    if source_asset is not None:
        source_lod = next((lod for lod in source_asset["lods"] if lod["level"] == material["sourceLodLevel"]), None)
        if source_lod is not None:
            matches = [
                entry for entry in source_lod["importedSourceInventory"]["materials"]
                if entry["materialName"] == material["sourceMaterialName"]
            ]
            if matches:
                return f"{source_lod['importDestination']}/{matches[0]['assetName']}"
    return f"{material['sourceImportDestination']}/{material['sourceMaterialName']}"


def _material_expression_textures(material: Any, expression: Any, visited: set[str]) -> set[str]:
    if expression is None:
        return set()
    key = expression.get_path_name() if hasattr(expression, "get_path_name") else repr(expression)
    if key in visited:
        return set()
    visited.add(key)
    textures: set[str] = set()
    try:
        texture = expression.get_editor_property("texture")
        if isinstance(texture, unreal.Texture):
            textures.add(asset_path(texture))
    except Exception:
        pass
    for property_name in (
        "a", "b", "alpha", "input", "base", "exponent", "height", "normal", "fraction", "min", "max",
        "input1", "input2", "input3", "input4", "x", "y", "z", "w", "coordinates", "texture_object",
    ):
        try:
            value = expression.get_editor_property(property_name)
        except Exception:
            continue
        child = None
        try:
            child = value.get_editor_property("expression")
        except Exception:
            if hasattr(value, "get_class") and "MaterialExpression" in value.get_class().get_name():
                child = value
        textures.update(_material_expression_textures(material, child, visited))
    try:
        input_nodes = unreal.MaterialEditingLibrary.get_inputs_for_material_expression(material, expression)
    except Exception:
        input_nodes = []
    for input_node in input_nodes:
        textures.update(_material_expression_textures(material, input_node, visited))
    return textures


def material_property_texture_paths(material: Any, property_value: Any) -> set[str]:
    node = unreal.MaterialEditingLibrary.get_material_property_input_node(material, property_value)
    return _material_expression_textures(material, node, set())


def _function_input_texture_paths(material: Any, node: Any) -> Dict[str, set[str]]:
    try:
        input_names = [str(name) for name in unreal.MaterialEditingLibrary.get_material_expression_input_names(node)]
        input_nodes = list(unreal.MaterialEditingLibrary.get_inputs_for_material_expression(material, node))
    except Exception:
        return {}
    if len(input_names) != len(input_nodes):
        return {}
    return {
        input_name: _material_expression_textures(material, input_node, set())
        for input_name, input_node in zip(input_names, input_nodes)
    }


def native_material_property_bindings(material: Any) -> Dict[str, set[str]]:
    properties = {
        "base-color": unreal.MaterialProperty.MP_BASE_COLOR,
        "normal": unreal.MaterialProperty.MP_NORMAL,
        "ambient-occlusion": unreal.MaterialProperty.MP_AMBIENT_OCCLUSION,
        "metallic": unreal.MaterialProperty.MP_METALLIC,
        "roughness": unreal.MaterialProperty.MP_ROUGHNESS,
        "emissive": unreal.MaterialProperty.MP_EMISSIVE_COLOR,
    }
    expected_outputs = {
        "base-color": "BaseColor",
        "normal": "Normal",
        "ambient-occlusion": "Occlusion",
        "metallic": "Metallic",
        "roughness": "Roughness",
        "emissive": "EmissiveColor",
    }
    function_inputs = {
        "base-color": "BaseColorTexture",
        "normal": "NormalTexture",
        "ambient-occlusion": "OcclusionTexture",
        "metallic": "MetallicRoughnessTexture",
        "roughness": "MetallicRoughnessTexture",
        "emissive": "EmissiveTexture",
    }
    bindings: Dict[str, set[str]] = {}
    for name, property_value in properties.items():
        node = unreal.MaterialEditingLibrary.get_material_property_input_node(material, property_value)
        if node is None:
            bindings[name] = set()
            continue
        node_class = node.get_class().get_name() if hasattr(node, "get_class") else ""
        if node_class == "MaterialExpressionMaterialFunctionCall":
            output_name = str(unreal.MaterialEditingLibrary.get_material_property_input_node_output_name(material, property_value))
            if output_name != expected_outputs[name]:
                bindings[name] = set()
                continue
            bindings[name] = _function_input_texture_paths(material, node).get(function_inputs[name], set())
            continue
        bindings[name] = material_property_texture_paths(material, property_value)
    return bindings


def _material_sampler_type(node: Any) -> str:
    if node is None:
        return "missing"
    try:
        sampler_type = node.get_editor_property("sampler_type")
    except Exception:
        return "missing"
    names = (
        ("color", "SAMPLERTYPE_COLOR"),
        ("grayscale", "SAMPLERTYPE_GRAYSCALE"),
        ("alpha", "SAMPLERTYPE_ALPHA"),
        ("normal", "SAMPLERTYPE_NORMAL"),
        ("masks", "SAMPLERTYPE_MASKS"),
        ("distance-field-font", "SAMPLERTYPE_DISTANCE_FIELD_FONT"),
        ("linear-color", "SAMPLERTYPE_LINEAR_COLOR"),
        ("linear-grayscale", "SAMPLERTYPE_LINEAR_GRAYSCALE"),
        ("data", "SAMPLERTYPE_DATA"),
        ("external", "SAMPLERTYPE_EXTERNAL"),
        ("virtual-color", "SAMPLERTYPE_VIRTUAL_COLOR"),
        ("virtual-grayscale", "SAMPLERTYPE_VIRTUAL_GRAYSCALE"),
        ("virtual-alpha", "SAMPLERTYPE_VIRTUAL_ALPHA"),
        ("virtual-normal", "SAMPLERTYPE_VIRTUAL_NORMAL"),
        ("virtual-masks", "SAMPLERTYPE_VIRTUAL_MASKS"),
        ("virtual-linear-color", "SAMPLERTYPE_VIRTUAL_LINEAR_COLOR"),
        ("virtual-linear-grayscale", "SAMPLERTYPE_VIRTUAL_LINEAR_GRAYSCALE"),
    )
    for name, attribute in names:
        candidate = getattr(unreal.MaterialSamplerType, attribute, None)
        if candidate is not None and sampler_type == candidate:
            return name
    return "unsupported"


def native_material_property_sampler_types(material: Any) -> Dict[str, str]:
    properties = {
        "base-color": unreal.MaterialProperty.MP_BASE_COLOR,
        "normal": unreal.MaterialProperty.MP_NORMAL,
        "ambient-occlusion": unreal.MaterialProperty.MP_AMBIENT_OCCLUSION,
        "metallic": unreal.MaterialProperty.MP_METALLIC,
        "roughness": unreal.MaterialProperty.MP_ROUGHNESS,
        "emissive": unreal.MaterialProperty.MP_EMISSIVE_COLOR,
    }
    return {
        name: _material_sampler_type(unreal.MaterialEditingLibrary.get_material_property_input_node(material, property_value))
        for name, property_value in properties.items()
    }


def native_material_graph_expression_count(material: Any) -> Optional[int]:
    """Count unique expressions reachable from supported material properties.

    UE 5.3 Python does not expose MaterialEditingLibrary.get_material_expressions
    for reliable whole-array enumeration, but it does expose each material
    property's input node. Counting unique property roots is exact for the
    adapter's one-texture-sample-per-channel graph; packed metallic/roughness
    intentionally resolves to one shared expression.
    """

    nodes: set[str] = set()
    for property_value in (
        unreal.MaterialProperty.MP_BASE_COLOR,
        unreal.MaterialProperty.MP_NORMAL,
        unreal.MaterialProperty.MP_AMBIENT_OCCLUSION,
        unreal.MaterialProperty.MP_METALLIC,
        unreal.MaterialProperty.MP_ROUGHNESS,
        unreal.MaterialProperty.MP_EMISSIVE_COLOR,
    ):
        try:
            node = unreal.MaterialEditingLibrary.get_material_property_input_node(material, property_value)
        except Exception:
            return None
        if node is not None:
            nodes.add(node.get_path_name() if hasattr(node, "get_path_name") else repr(node))
    return len(nodes)


def _current_level_path() -> str:
    world = unreal.EditorLevelLibrary.get_editor_world()
    path = world.get_path_name().split(".", 1)[0]
    return path if path.startswith("/Game/") else "/Game/AssetForgeFixture"


def _actor_level_path(actor: Any) -> str:
    try:
        level = actor.get_level()
        path = level.get_path_name().split(".", 1)[0]
        if path.startswith("/Game/"):
            return path
        outer = level.get_outer()
        path = outer.get_path_name().split(".", 1)[0] if outer is not None else ""
        if path.startswith("/Game/"):
            return path
    except Exception:
        pass
    return _current_level_path()


def inspect_native_state(plan: Dict[str, Any], package_sha256: str) -> Tuple[Dict[str, Any], List[Dict[str, str]]]:
    """Return actual native state and exact desired-state differences."""

    library = unreal.EditorAssetLibrary
    registry = unreal.AssetRegistryHelpers.get_asset_registry()
    mesh_library = unreal.EditorStaticMeshLibrary
    mesh_subsystem = unreal.get_editor_subsystem(unreal.StaticMeshEditorSubsystem)
    actor_subsystem = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
    actor_list = list(actor_subsystem.get_all_level_actors())
    actors_by_label: Dict[str, List[Any]] = {}
    for actor in actor_list:
        actors_by_label.setdefault(actor.get_actor_label(), []).append(actor)
    actors = {label: entries[0] for label, entries in actors_by_label.items()}
    current_level = _current_level_path()
    differences: List[Dict[str, str]] = []

    def drift(code: str, path: str, detail: str) -> None:
        differences.append({"code": code, "path": path, "detail": detail})

    managed_paths = managed_asset_paths(plan)
    package_hashes = {path: package_file_sha256(path) for path in managed_paths}
    desired_package_tags = {
        package_hash_tag(path, checksum)
        for path, checksum in package_hashes.items()
        if checksum is not None
    }
    ledger_label = plan["assets"][0]["assemblyRoot"]["actorLabel"]
    ledger_actor = actors.get(ledger_label)
    actual_package_tags = {
        str(tag) for tag in list(ledger_actor.get_editor_property("tags") or [])
        if str(tag).startswith(PACKAGE_HASH_TAG_PREFIX)
    } if ledger_actor is not None else set()
    if actual_package_tags != desired_package_tags or any(checksum is None for checksum in package_hashes.values()):
        drift("PACKAGE_HASH_LEDGER_DRIFT", ledger_label, "Saved managed-asset package hashes differ from the accepted level ledger")

    def package_checksum(path: str) -> str:
        return package_hashes.get(path) or "0" * 64

    snapshot: Dict[str, Any] = {
        "importedSources": [],
        "nativeMeshes": [],
        "materials": [],
        "textures": [],
        "assemblies": [],
        "extraManagedAssets": [],
        "extraManagedActors": [],
        "lodFallbacks": [],
    }
    expected_paths: set[str] = set()

    for asset in plan["assets"]:
        for part in asset["parts"]:
            for source in part["lodSources"]:
                if source["fallback"]:
                    snapshot["lodFallbacks"].append({
                        "assetId": asset["id"], "partName": part["name"], "level": source["level"], "sourceLod": source["sourceLod"],
                        "triangleCount": source["triangleCount"], "sourceVertexCount": source["sourceVertexCount"],
                    })
        for lod in asset["lods"]:
            folder = lod["importDestination"]
            inventory = lod["importedSourceInventory"]
            for entry in inventory["meshes"] + inventory["materials"]:
                expected_paths.add(f"{folder}/{entry['assetName']}")
            for group in inventory["textureCandidateGroups"]:
                expected_paths.update(f"{folder}/{name}" for name in group["acceptedAssetNameCandidates"])
            records = list(registry.get_assets_by_path(folder, recursive=True)) if library.does_directory_exist(folder) else []
            if not records:
                drift("MISSING_IMPORTED_SOURCE_FOLDER", folder, "Imported source folder is absent or empty")
            record_paths = [str(record.package_name) for record in records]
            loaded_by_path = {path: library.load_asset(path) for path in record_paths}
            actual_inventory = [
                {
                    "assetName": path[len(folder) + 1:] if path.startswith(folder + "/") else path,
                    "assetClass": source_asset.get_class().get_name() if source_asset is not None else "<missing>",
                }
                for path, source_asset in loaded_by_path.items()
            ]
            for issue in compare_imported_source_inventory(inventory, actual_inventory):
                issue_name = issue["assetName"]
                issue_path = f"{folder}/{issue_name}" if "/" not in issue_name else folder
                drift(issue["code"], issue_path, issue["detail"])
            for path in record_paths:
                source_asset = loaded_by_path[path]
                if source_asset is None:
                    drift("MISSING_IMPORTED_SOURCE", path, "Asset registry record cannot be loaded")
                    continue
                metadata = {
                    "familyId": plan["source"]["familyId"],
                    "buildId": plan["source"]["buildId"],
                    "variantKey": asset["variantKey"],
                    "assetState": asset["assetState"],
                    "lodLevel": lod["level"],
                    "packageSha256": package_sha256,
                    "planChecksum": plan["integrity"]["planChecksum"],
                }
                expected_identity = identity_value(plan, "source", {"sourcePackagePath": lod["packagePath"], "sourceChecksum": lod["checksum"], "metadata": metadata, "assetPath": path})
                actual_identity = library.get_metadata_tag(source_asset, SOURCE_METADATA_TAG)
                if actual_identity != expected_identity:
                    drift("SOURCE_IDENTITY_DRIFT", path, "Imported source identity metadata differs")
                geometry_fingerprint = None
                if isinstance(source_asset, unreal.StaticMesh):
                    geometry_fingerprint = mesh_geometry_fingerprint(source_asset, 0)
                    if library.get_metadata_tag(source_asset, GEOMETRY_TAG) != geometry_fingerprint:
                        drift("SOURCE_GEOMETRY_DRIFT", path, "Imported source geometry differs from its accepted fingerprint")
                snapshot["importedSources"].append({
                    "assetClass": source_asset.get_class().get_name(), "assetPath": path,
                    "sourcePackagePath": lod["packagePath"], "sourceChecksum": lod["checksum"], "packageFileSha256": package_checksum(path), "geometryFingerprint": geometry_fingerprint, "metadata": metadata,
                })

    texture_bindings_by_material: Dict[str, List[Dict[str, str]]] = {}
    for material in plan["materials"]:
        destination = material["destination"]
        parent_destination = material["parentDestination"]
        source_material_path = _source_material_path(plan, material)
        expected_paths.update({destination, parent_destination})
        native = library.load_asset(destination)
        if not isinstance(native, unreal.MaterialInstanceConstant):
            drift("MISSING_NATIVE_MATERIAL", destination, "Native MaterialInstanceConstant is absent")
            continue
        expected_identity = identity_value(plan, "material", material)
        actual_identity = library.get_metadata_tag(native, METADATA_TAG)
        if actual_identity != expected_identity:
            drift("MATERIAL_IDENTITY_DRIFT", destination, "Native material identity differs")
        parent = native.get_editor_property("parent")
        parent_path = asset_path(parent) if parent else ""
        if parent_path != parent_destination or not isinstance(parent, unreal.Material):
            drift("MATERIAL_PARENT_DRIFT", destination, "Material instance parent differs from the deterministic native parent")
        parent_identity = library.get_metadata_tag(parent, METADATA_TAG) if parent is not None else ""
        expected_parent_identity = identity_value(plan, "material-parent", material)
        if parent_identity != expected_parent_identity:
            drift("MATERIAL_PARENT_IDENTITY_DRIFT", parent_destination, "Native parent identity metadata differs")
        source_material = library.load_asset(source_material_path)
        if not isinstance(source_material, unreal.Material):
            drift("MATERIAL_SOURCE_DRIFT", source_material_path, "Imported glTF source material is absent")
        bindings: List[Dict[str, str]] = []
        property_bindings = native_material_property_bindings(parent) if parent else {}
        property_sampler_types = native_material_property_sampler_types(parent) if parent else {}
        native_required = [channel for channel in material["channels"] if channel["nativeRequired"]]
        for channel in native_required:
            texture_path = channel["nativeDestination"]
            if not texture_path:
                drift("TEXTURE_DESTINATION_DRIFT", destination, "Native-required channel lacks its deterministic texture destination")
                continue
            expected_paths.add(texture_path)
            texture = library.load_asset(texture_path)
            if not isinstance(texture, unreal.Texture2D):
                drift("MISSING_NATIVE_TEXTURE", texture_path, "Deterministic package Texture2D is absent")
                continue
            expected_texture_identity = identity_value(plan, "texture", channel)
            texture_identity = library.get_metadata_tag(texture, METADATA_TAG)
            if texture_identity != expected_texture_identity:
                drift("TEXTURE_IDENTITY_DRIFT", texture_path, "Texture identity metadata differs")
            width, height = texture_size(texture)
            compression = _texture_compression(texture)
            green = "flip-for-directx" if bool(texture.get_editor_property("flip_green_channel")) else "unchanged"
            texture_snapshot = {
                "assetPath": texture_path,
                "assetClass": "Texture2D",
                "packageFileSha256": package_checksum(texture_path),
                "identityMetadata": texture_identity or "<missing>",
                "sourceMaterial": source_material_path,
                "textureSetId": material["textureSetId"],
                "channel": channel["canonicalChannel"],
                "width": width,
                "height": height,
                "srgb": bool(texture.get_editor_property("srgb")),
                "compression": compression,
                "greenChannel": green,
                "adjustBrightness": _number(texture.get_editor_property("adjust_brightness")),
            }
            snapshot["textures"].append(texture_snapshot)
            expected_texture = {
                "width": channel["width"], "height": channel["height"], "srgb": channel["srgb"],
                "compression": channel["compression"], "greenChannel": channel["greenChannel"], "adjustBrightness": 1,
            }
            actual_texture = {key: texture_snapshot[key] for key in expected_texture}
            if actual_texture != expected_texture:
                drift("TEXTURE_SETTING_DRIFT", texture_path, "Texture dimensions or native settings differ")
            sampler_properties = {
                "base-color": ["base-color"],
                "normal": ["normal"],
                "ambient-occlusion": ["ambient-occlusion"],
                "metallic-roughness": ["metallic", "roughness"],
                "emissive": ["emissive"],
            }[channel["canonicalChannel"]]
            observed_sampler_types = {property_sampler_types.get(name, "missing") for name in sampler_properties}
            observed_sampler_type = next(iter(observed_sampler_types)) if len(observed_sampler_types) == 1 else "mixed"
            if observed_sampler_type != channel["samplerType"]:
                drift("MATERIAL_SAMPLER_TYPE_DRIFT", destination, "%s sampler type differs from the native material contract" % channel["canonicalChannel"])
            bindings.append({"channel": channel["canonicalChannel"], "assetPath": texture_path, "samplerType": observed_sampler_type})
        bindings.sort(key=lambda item: item["channel"])
        texture_bindings_by_material[material["materialInstanceId"]] = bindings
        properties_by_channel = {
            "base-color": ["base-color"],
            "normal": ["normal"],
            "ambient-occlusion": ["ambient-occlusion"],
            "metallic-roughness": ["metallic", "roughness"],
            "emissive": ["emissive"],
        }
        for binding in bindings:
            for property_name in properties_by_channel[binding["channel"]]:
                if property_bindings.get(property_name, set()) != {binding["assetPath"]}:
                    drift("MATERIAL_TEXTURE_BINDING_DRIFT", destination, "%s input does not have the exact planned texture" % property_name)
        graph_expression_count = native_material_graph_expression_count(parent) if parent is not None else 0
        if graph_expression_count != len(native_required):
            drift("MATERIAL_GRAPH_DRIFT", parent_destination, "Native parent graph expression inventory differs")
        emissive_connected = bool(property_bindings.get("emissive"))
        emissive_output = float(material["emissive"]["outputMultiplier"]) if emissive_connected else 0.0
        if emissive_connected != bool(material["emissive"]["enabled"]) or emissive_output != float(material["emissive"]["outputMultiplier"]):
            drift("EMISSIVE_DRIFT", destination, "Emissive connection or output differs")
        snapshot["materials"].append({
            "assetPath": destination, "assetClass": "MaterialInstanceConstant", "identityMetadata": actual_identity or "<missing>",
            "packageFileSha256": package_checksum(destination),
            "parentMaterial": parent_path or parent_destination, "parentIdentityMetadata": parent_identity or "<missing>",
            "parentPackageFileSha256": package_checksum(parent_destination), "sourceMaterial": source_material_path,
            "graphExpressionCount": graph_expression_count,
            "textureBindings": bindings, "emissiveConnected": emissive_connected, "emissiveOutput": _number(emissive_output),
        })

    for asset in plan["assets"]:
        expected_material_paths = {material["materialInstanceId"]: material["destination"] for material in plan["materials"]}
        geometry_by_part: Dict[str, List[str]] = {}
        mesh_bounds_by_part: Dict[str, Dict[str, Any]] = {}
        assembly_matches = True
        for part in asset["parts"]:
            destination = part["destination"]
            expected_paths.add(destination)
            mesh = library.load_asset(destination)
            if not isinstance(mesh, unreal.StaticMesh):
                drift("MISSING_NATIVE_MESH", destination, "Native StaticMesh is absent")
                continue
            actual_identity = library.get_metadata_tag(mesh, METADATA_TAG)
            expected_identity = identity_value(plan, "mesh", {"asset": asset["placementId"], "part": part})
            if actual_identity != expected_identity:
                drift("MESH_IDENTITY_DRIFT", destination, "Native mesh identity differs")
            lod_count = int(mesh_library.get_lod_count(mesh))
            if lod_count != 3:
                drift("LOD_COUNT_DRIFT", destination, "Native mesh does not contain exactly three LODs")
            screens = list(mesh_subsystem.get_lod_screen_sizes(mesh))
            minimum, maximum = _mesh_bounds(mesh)
            mesh_bounds = {"minimumCm": minimum, "maximumCm": maximum}
            mesh_bounds_by_part[part["name"]] = mesh_bounds
            expected_source_bounds = part["expectedSourceWorldBounds"] if part["transformDisposition"] == "baked-into-imported-mesh" else part["sourceLocalBounds"]
            expected_imported_bounds = part["expectedImportedMeshBounds"]
            derived_imported_bounds = _source_bounds_to_imported_mesh_local(expected_source_bounds)
            tolerance = float(asset["assemblyValidation"]["sourceToNativeToleranceCm"])
            if not _within_tolerance(expected_imported_bounds, derived_imported_bounds, tolerance) or not _within_tolerance(mesh_bounds, expected_imported_bounds, tolerance):
                drift("IMPORTED_BOUNDS_DISPOSITION_DRIFT", destination, "Imported Static Mesh bounds do not match the selected transform disposition")
                assembly_matches = False
            lods = []
            fingerprints = []
            for level in range(min(lod_count, 3)):
                fingerprint = mesh_geometry_fingerprint(mesh, level)
                fingerprints.append(fingerprint)
                lods.append({
                    "level": level, "triangleCount": int(mesh.get_num_triangles(level)), "vertexCount": int(mesh_subsystem.get_number_verts(mesh, level)),
                    "geometryFingerprint": fingerprint, "screenSize": _number(screens[level] if level < len(screens) else 0),
                    "boundsMinCm": minimum, "boundsMaxCm": maximum,
                })
            geometry_by_part[part["name"]] = fingerprints
            tagged_geometry = library.get_metadata_tag(mesh, GEOMETRY_TAG)
            if tagged_geometry != _canonical(fingerprints):
                drift("GEOMETRY_FINGERPRINT_DRIFT", destination, "Actual geometry differs from the accepted native fingerprint")
            expected_triangles = [source["triangleCount"] for source in part["lodSources"]]
            if [entry["triangleCount"] for entry in lods] != expected_triangles:
                drift("LOD_GEOMETRY_DRIFT", destination, "Native LOD triangle inventory differs from the source-part contract")
            expected_screens = [_number(lod["screenSize"]) for lod in asset["lods"]]
            if not _equivalent([entry["screenSize"] for entry in lods], expected_screens):
                drift("LOD_SCREEN_DRIFT", destination, "LOD screen-size thresholds differ")
            material_slots = [asset_path(mesh.get_material(index)) for index in range(len(part["materialInstanceIds"])) if mesh.get_material(index)]
            desired_material_slots = [expected_material_paths[material_id] for material_id in part["materialInstanceIds"]]
            if material_slots != desired_material_slots:
                drift("MATERIAL_SLOT_DRIFT", destination, "Static Mesh material slots differ")
            sockets = _socket_snapshot(mesh)
            desired_sockets = sorted([socket for socket in asset["sockets"] if socket["anchorPartName"] == part["name"]], key=lambda item: item["name"].casefold())
            desired_socket_snapshot = [{"name": socket["name"], "managementTag": socket["managementTag"], "transform": socket["transform"]} for socket in desired_sockets]
            if not _equivalent(sockets, desired_socket_snapshot):
                drift("SOCKET_DRIFT", destination, "Socket inventory or transform differs")
            collision = _collision_snapshot(mesh)
            desired_collision = _planned_collision_snapshot(asset, part)
            if not _equivalent(collision, desired_collision):
                drift("COLLISION_DRIFT", destination, "Collision shape, position, rotation, or dimensions differ")
            snapshot["nativeMeshes"].append({
                "assetPath": destination, "assetClass": "StaticMesh", "identityMetadata": actual_identity or "<missing>", "lods": lods,
                "packageFileSha256": package_checksum(destination),
                "materialSlots": material_slots, "sockets": sockets, "collision": collision,
            })

        root_label = asset["assemblyRoot"]["actorLabel"]
        root_actor = actors.get(root_label)
        if root_actor is None:
            drift("MISSING_ASSEMBLY_ROOT", root_label, "Assembly root actor is absent")
            continue
        root_part = next(part for part in asset["parts"] if part["relationship"] == "root")
        root_tag = actor_identity_tag(root_actor)
        expected_root_tag = actor_identity_value(plan, asset, root_part)
        if root_actor.get_class().get_name() != asset["assemblyRoot"]["actorClass"]:
            drift("ASSEMBLY_CLASS_DRIFT", root_label, "Assembly root actor class differs")
        if root_tag != expected_root_tag:
            drift("ACTOR_IDENTITY_DRIFT", root_label, "Assembly root actor identity differs")
        root_mesh_path = actor_mesh_path(root_actor) or ""
        if root_mesh_path != root_part["destination"]:
            drift("ROOT_MESH_DRIFT", root_label, "Assembly root mesh differs")
        root_transform = _actor_transform(root_actor)
        if not _equivalent(root_transform, asset["assemblyRoot"]["placementTransform"]):
            drift("ACTOR_TRANSFORM_DRIFT", root_label, "Assembly root transform differs")
            assembly_matches = False
        actual_forward = _rotate_vector({"x": 0, "y": 1, "z": 0}, root_transform["rotation"])
        actual_up = _rotate_vector({"x": 0, "y": 0, "z": 1}, root_transform["rotation"])
        actual_left = _rotate_vector({"x": 1, "y": 0, "z": 0}, root_transform["rotation"])
        directional_match = (
            _within_tolerance(actual_forward, asset["assemblyRoot"]["finalSemanticForwardVector"], float(asset["assemblyValidation"]["sourceToNativeToleranceCm"]))
            and _within_tolerance(actual_up, asset["assemblyRoot"]["finalSemanticUpVector"], float(asset["assemblyValidation"]["sourceToNativeToleranceCm"]))
            and _within_tolerance(actual_left, asset["assemblyRoot"]["finalSemanticLeftVector"], float(asset["assemblyValidation"]["sourceToNativeToleranceCm"]))
        )
        if not directional_match:
            drift("SEMANTIC_DIRECTION_DRIFT", root_label, "Assembly root does not map imported forward, up, and left to the declared Unreal semantic axes")
            assembly_matches = False
        root_level = _actor_level_path(root_actor)
        if root_level != asset["assemblyRoot"]["levelPath"]:
            drift("ACTOR_LEVEL_DRIFT", root_label, "Assembly root is in a different level")
        children = []
        local_transforms = {root_part["name"]: _identity_transform()}
        for part in [entry for entry in asset["parts"] if entry["relationship"] == "child"]:
            child = actors.get(part["actorLabel"])
            if child is None:
                drift("MISSING_ASSEMBLY_CHILD", part["actorLabel"], "Assembly child actor is absent")
                assembly_matches = False
                continue
            parent = child.get_attach_parent_actor()
            if parent is None or parent.get_actor_label() != root_label:
                drift("ATTACHMENT_HIERARCHY_DRIFT", part["actorLabel"], "Child is not attached to its planned root")
                assembly_matches = False
            child_mesh_path = actor_mesh_path(child) or ""
            child_level = _actor_level_path(child)
            if child_level != asset["assemblyRoot"]["levelPath"]:
                drift("ACTOR_LEVEL_DRIFT", part["actorLabel"], "Assembly child is in a different level")
            if child_mesh_path != part["destination"]:
                drift("CHILD_MESH_DRIFT", part["actorLabel"], "Assembly child mesh differs")
                assembly_matches = False
            relative = _relative_transform(child)
            local_transforms[part["name"]] = relative
            if not _equivalent(relative, part["actorLocalTransform"]):
                drift("CHILD_TRANSFORM_DRIFT", part["actorLabel"], "Child relative transform differs")
                assembly_matches = False
            child_tag = actor_identity_tag(child)
            if child_tag != actor_identity_value(plan, asset, part):
                drift("ACTOR_IDENTITY_DRIFT", part["actorLabel"], "Assembly child identity differs")
            children.append({
                "actorLabel": part["actorLabel"], "parentActorLabel": root_label, "level": child_level, "relativeTransform": relative,
                "meshPath": child_mesh_path or part["destination"], "identityTag": child_tag or "<missing>",
            })
        native_parts = []
        imported_assembled_bounds = []
        semantic_assembled_bounds = []
        expected_parts = {part["partName"]: part for part in asset["assemblyValidation"]["parts"]}
        tolerance = float(asset["assemblyValidation"]["sourceToNativeToleranceCm"])
        for part in asset["parts"]:
            mesh_bounds = mesh_bounds_by_part.get(part["name"])
            actor_local = local_transforms.get(part["name"])
            expected_part = expected_parts.get(part["name"])
            if mesh_bounds is None or actor_local is None or expected_part is None:
                assembly_matches = False
                continue
            imported_part_bounds = _transform_bounds(mesh_bounds, actor_local)
            semantic_part_bounds = _transform_bounds(imported_part_bounds, root_transform)
            imported_center, imported_extents = _bounds_center_extents(imported_part_bounds)
            semantic_center, semantic_extents = _bounds_center_extents(semantic_part_bounds)
            imported_assembled_bounds.append(imported_part_bounds)
            semantic_assembled_bounds.append(semantic_part_bounds)
            native_parts.append({
                "partName": part["name"], "meshBounds": mesh_bounds, "actorLocalTransform": actor_local,
                "importedMeshCenterCm": imported_center, "importedMeshExtentsCm": imported_extents,
                "semanticWorldCenterCm": semantic_center, "semanticWorldExtentsCm": semantic_extents,
            })
            if (
                not _within_tolerance(imported_center, expected_part["expectedImportedMeshCenterCm"], tolerance)
                or not _within_tolerance(imported_extents, expected_part["expectedImportedMeshExtentsCm"], tolerance)
                or not _within_tolerance(semantic_center, expected_part["expectedSemanticWorldCenterCm"], tolerance)
                or not _within_tolerance(semantic_extents, expected_part["expectedSemanticWorldExtentsCm"], tolerance)
            ):
                drift("ASSEMBLY_PART_BOUNDS_DRIFT", part["destination"], "Native part bounds differ in the imported or semantic coordinate layer")
                assembly_matches = False
        actual_imported_aggregate_bounds = _union_bounds(imported_assembled_bounds)
        actual_semantic_aggregate_bounds = _union_bounds(semantic_assembled_bounds)
        if (
            len(native_parts) != len(asset["parts"])
            or not _within_tolerance(actual_imported_aggregate_bounds, asset["assemblyValidation"]["expectedImportedMeshAggregateBounds"], tolerance)
            or not _within_tolerance(actual_semantic_aggregate_bounds, asset["assemblyValidation"]["expectedSemanticWorldAggregateBounds"], tolerance)
        ):
            drift("ASSEMBLY_AGGREGATE_BOUNDS_DRIFT", root_label, "Native aggregate bounds differ in the imported or semantic coordinate layer")
            assembly_matches = False
        snapshot["assemblies"].append({
            "rootId": asset["assemblyRoot"]["rootId"], "rootActorLabel": root_label, "rootActorClass": root_actor.get_class().get_name(),
            "level": root_level, "rootTransform": root_transform, "rootMeshPath": root_mesh_path or root_part["destination"],
            "identityTag": root_tag or "<missing>", "childPolicy": asset["assemblyRoot"]["childPolicy"],
            "meshLocalTransformDisposition": asset["assemblyValidation"]["meshLocalTransformDisposition"],
            "rootSemanticCorrection": asset["assemblyRoot"]["rootSemanticCorrection"],
            "finalSemanticForwardVector": asset["assemblyRoot"]["finalSemanticForwardVector"],
            "finalSemanticUpVector": asset["assemblyRoot"]["finalSemanticUpVector"],
            "finalSemanticLeftVector": asset["assemblyRoot"]["finalSemanticLeftVector"],
            "actualSemanticForwardVector": actual_forward,
            "actualSemanticUpVector": actual_up,
            "actualSemanticLeftVector": actual_left,
            "sourceAggregateBounds": asset["assemblyValidation"]["sourceAggregateBounds"],
            "expectedImportedMeshAggregateBounds": asset["assemblyValidation"]["expectedImportedMeshAggregateBounds"],
            "actualImportedMeshAggregateBounds": actual_imported_aggregate_bounds,
            "expectedSemanticWorldAggregateBounds": asset["assemblyValidation"]["expectedSemanticWorldAggregateBounds"],
            "actualSemanticWorldAggregateBounds": actual_semantic_aggregate_bounds,
            "sourceParts": asset["assemblyValidation"]["parts"],
            "nativeParts": native_parts,
            "sourceToNativeToleranceCm": asset["assemblyValidation"]["sourceToNativeToleranceCm"],
            "directionalWitnessResult": "matched" if directional_match else "mismatched",
            "dispositionResult": "matched" if assembly_matches else "mismatched",
            "children": sorted(children, key=lambda item: item["actorLabel"].casefold()),
        })

    records = list(registry.get_assets_by_path(plan["destinationRoot"], recursive=True))
    actual_managed_paths = {str(record.package_name) for record in records}
    snapshot["extraManagedAssets"] = sorted(actual_managed_paths - expected_paths)
    if snapshot["extraManagedAssets"]:
        drift("EXTRA_MANAGED_ASSET", plan["destinationRoot"], "Unexpected assets exist under the managed root")
    expected_actor_labels = {part["actorLabel"] for asset in plan["assets"] for part in asset["parts"]}
    expected_actor_tags = {actor_identity_value(plan, asset, part) for asset in plan["assets"] for part in asset["parts"]}
    managed_actor_labels = {
        label for label, actor in actors.items()
        if label.startswith(plan["managedActorPrefix"]) or actor_identity_tag(actor) in expected_actor_tags
    }
    duplicate_managed_labels = [
        f"{label}#duplicate-{index}"
        for label, entries in actors_by_label.items()
        if label in expected_actor_labels or label.startswith(plan["managedActorPrefix"]) or any(actor_identity_tag(actor) in expected_actor_tags for actor in entries)
        for index in range(2, len(entries) + 1)
    ]
    snapshot["extraManagedActors"] = sorted((managed_actor_labels - expected_actor_labels) | set(duplicate_managed_labels))
    if snapshot["extraManagedActors"]:
        drift("EXTRA_MANAGED_ACTOR", current_level, "Unexpected Asset Forge actors exist in the fixture level")

    for key in ("importedSources", "nativeMeshes", "materials", "textures", "assemblies", "lodFallbacks"):
        snapshot[key] = sorted(snapshot[key], key=lambda item: _canonical(item))
    return snapshot, sorted(differences, key=lambda item: (item["code"], item["path"], item["detail"]))
