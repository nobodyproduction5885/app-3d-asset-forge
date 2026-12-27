"""Pure Asset Forge Unreal contract validation.

This module deliberately has no dependency on ``unreal``.  It is used by the
repository parity suite and by the runtime adapter before an Unreal import task
is constructed.  The small JSON Schema 2020-12 evaluator implements every
keyword used by the packaged Asset Forge v3/Unreal v1.2 contracts so the same
strict schemas remain authoritative inside Unreal's bundled Python runtime.
"""

from __future__ import annotations

import copy
from decimal import Decimal, ROUND_HALF_UP
import base64
import binascii
import datetime as _datetime
import hashlib
import json
import math
import re
import struct
import unicodedata
import zipfile
import zlib
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Dict, Iterable, List, Mapping, MutableMapping, Optional, Sequence, Tuple


PLAN_SCHEMA_ID = "https://nobodyworld.example/schemas/unreal-import-plan-v1.schema.json"
REQUEST_SCHEMA_ID = "https://nobodyworld.example/schemas/unreal-adapter-request-v1.schema.json"
RESULT_SCHEMA_ID = "https://nobodyworld.example/schemas/unreal-adapter-result-v1.schema.json"
MANIFEST_V2_SCHEMA_ID = "https://nobodyworld.example/schemas/asset-build-manifest-v2.schema.json"
MANIFEST_V3_SCHEMA_ID = "https://nobodyworld.example/schemas/asset-build-manifest-v3.schema.json"

PLAN_SCHEMA_VERSION = "1.2.0"
ADAPTER_VERSION = "1.2.0"
REQUEST_SCHEMA = "asset-forge.unreal-request/1.2.0"
RESULT_SCHEMA = "asset-forge.unreal-result/1.2.0"

REQUIRED_CAPABILITIES = [
    "editor-actor-subsystem",
    "editor-asset-library",
    "gltf-interchange",
    "level-editor-subsystem",
    "python-script-plugin",
    "static-mesh-editor-subsystem",
]

ORDERED_STAGES = [
    "validate",
    "lod-sources",
    "native-assets",
    "textures",
    "materials",
    "sockets",
    "collision",
    "placement",
    "save",
    "inspect",
]

SOURCE_TO_IMPORTED_MESH_BASIS = [1, 0, 0, 0, 0, 1, 0, 1, 0]
IMPORTED_MESH_TO_SEMANTIC_ROOT_BASIS = [0, 1, 0, -1, 0, 0, 0, 0, 1]
NET_SOURCE_TO_UNREAL_SEMANTIC_BASIS = [0, 0, 1, -1, 0, 0, 0, 1, 0]
ROOT_SEMANTIC_ROTATION = {"x": 0, "y": 0, "z": -0.707107, "w": 0.707107}
ROOT_SEMANTIC_CORRECTION = {
    "matrixLayout": "row-major",
    "matrix": IMPORTED_MESH_TO_SEMANTIC_ROOT_BASIS,
    "rotation": ROOT_SEMANTIC_ROTATION,
    "checksum": "439401e9cb1723f2d73636b524397ad305d68ff0ffb0bf957c20966023e3fd36",
}
COORDINATE_SYSTEM = {
    "source": {"units": "meters", "handedness": "right-handed", "upAxis": "+Y", "forwardAxis": "+Z", "leftAxis": "+X"},
    "importedMeshLocal": {
        "units": "centimeters", "handedness": "left-handed", "upAxis": "+Z", "forwardAxis": "+Y", "leftAxis": "+X",
        "matrixLayout": "row-major", "basisMatrix": SOURCE_TO_IMPORTED_MESH_BASIS,
        "mapping": "(x,y,z)->(x,z,y)", "evidenceDisposition": "unreal-5.3-interchange-baked-probe",
    },
    "semanticTarget": {"units": "centimeters", "handedness": "left-handed", "upAxis": "+Z", "forwardAxis": "+X", "rightAxis": "+Y", "leftAxis": "-Y"},
    "importedMeshToSemanticRootCorrection": ROOT_SEMANTIC_CORRECTION,
    "netSourceToTarget": {
        "matrixLayout": "row-major", "basisMatrix": NET_SOURCE_TO_UNREAL_SEMANTIC_BASIS,
        "mapping": "(x,y,z)->(z,-x,y)", "checksum": "ab910959066e351504cb10759421dae710d6b8032699b27319ce2d958b19b22a",
    },
    "metersToCentimeters": 100,
}

REQUIRED_PLUGINS = [
    {"name": "InterchangeEditor", "enabled": True, "required": True},
    {"name": "PythonScriptPlugin", "enabled": True, "required": True},
    {"name": "EditorScriptingUtilities", "enabled": True, "required": True},
]

CONTRACT_PACKAGE_PATHS = {
    MANIFEST_V2_SCHEMA_ID: "adapters/unreal/contracts/asset-build-manifest-v2.schema.json",
    MANIFEST_V3_SCHEMA_ID: "adapters/unreal/contracts/asset-build-manifest-v3.schema.json",
    PLAN_SCHEMA_ID: "adapters/unreal/contracts/unreal-import-plan-v1.schema.json",
    REQUEST_SCHEMA_ID: "adapters/unreal/contracts/unreal-adapter-request-v1.schema.json",
    RESULT_SCHEMA_ID: "adapters/unreal/contracts/unreal-adapter-result-v1.schema.json",
}
FORBIDDEN_ARCHIVE_SUFFIXES = {".exe", ".dll", ".com", ".msi", ".py", ".pyc", ".ps1", ".bat", ".cmd", ".js", ".mjs", ".cjs", ".ts", ".sh"}
SUPPORTED_ZIP_COMPRESSION_METHODS = {0, 8}


class ContractViolation(ValueError):
    """A deterministic, categorized contract rejection."""

    def __init__(self, category: str, code: str, path: str, message: str):
        super().__init__(message)
        self.category = category
        self.code = code
        self.path = path
        self.message = message

    def as_dict(self) -> Dict[str, str]:
        return {
            "category": self.category,
            "code": self.code,
            "path": self.path,
            "message": self.message,
        }


def _fail(category: str, code: str, path: str, message: str) -> None:
    raise ContractViolation(category, code, path, message)


def _json_equal(left: Any, right: Any) -> bool:
    if isinstance(left, bool) or isinstance(right, bool):
        return type(left) is type(right) and left == right
    if isinstance(left, (int, float)) and isinstance(right, (int, float)):
        return math.isfinite(float(left)) and math.isfinite(float(right)) and float(left) == float(right)
    return left == right


def _stable_value(value: Any) -> Any:
    if isinstance(value, list):
        return [_stable_value(item) for item in value]
    if isinstance(value, dict):
        return {key: _stable_value(value[key]) for key in sorted(value)}
    if isinstance(value, float):
        if not math.isfinite(value):
            return None
        rounded = round(value, 6)
        return int(rounded) if rounded.is_integer() else rounded
    return value


def stable_json(value: Any) -> str:
    """Match ``stableStringify`` without indentation for plan checksums."""

    return json.dumps(_stable_value(value), sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def classify_scoped_operation_disposition(
    write_operations: Sequence[Mapping[str, Any]],
    replaced_assets: Sequence[str],
    created_assets: Sequence[str],
    new_actors: Sequence[str],
    save_operation_count: int,
    conflict_policy: str,
    had_state: bool,
) -> str:
    """Classify a bounded adapter mode from its exact write/save ledger."""

    replacement_write = any(operation.get("kind") in {"asset-replace", "actor-destroy"} for operation in write_operations)
    if replaced_assets or replacement_write:
        return "deterministic-replacement"
    if created_assets or new_actors:
        return "created"
    if had_state and conflict_policy == "deterministic-replacement" and save_operation_count:
        return "deterministic-replacement"
    if write_operations or save_operation_count:
        return "deterministic-replacement"
    return "no-op"


def scope_plan_for_request(
    plan: Mapping[str, Any],
    request: Mapping[str, Any],
    *,
    first_only: bool = False,
) -> Dict[str, Any]:
    """Return an immutable, selection-bounded runtime view of a validated plan.

    Package and checksum validation always covers the complete packaged plan.
    Runtime execution may then be narrowed by the request's optional
    ``variantKey``/``assetState`` selector.  Every downstream stage must consume
    the same bounded view so import, assembly, inspection, and reuse cannot
    accidentally mix selected and non-selected assets.
    """

    assets = list(plan.get("assets", []))
    variant_key = request.get("variantKey")
    asset_state = request.get("assetState")
    if variant_key is not None:
        assets = [
            asset
            for asset in assets
            if asset.get("variantKey") == variant_key
            and (asset_state is None or asset.get("assetState") == asset_state)
        ]
        if not assets:
            _fail(
                "relationship",
                "REQUESTED_ASSET_NOT_FOUND",
                "$.variantKey",
                "Requested asset was not found: %s/%s" % (variant_key, asset_state),
            )
    if first_only:
        assets = assets[:1]
    if not assets:
        _fail("relationship", "EMPTY_RUNTIME_SELECTION", "$.assets", "Runtime selection must contain at least one asset")

    scoped = copy.deepcopy(dict(plan))
    scoped["assets"] = copy.deepcopy(assets)
    referenced_material_ids = {
        material_id
        for asset in assets
        for material_id in (
            list(asset.get("materialInstanceIds", []))
            + [
                part_material_id
                for part in asset.get("parts", [])
                for part_material_id in part.get("materialInstanceIds", [])
            ]
        )
    }
    scoped["materials"] = [
        copy.deepcopy(material)
        for material in plan.get("materials", [])
        if material.get("materialInstanceId") in referenced_material_ids
    ]
    if not scoped["materials"]:
        _fail("relationship", "EMPTY_RUNTIME_MATERIAL_SELECTION", "$.materials", "Runtime selection must contain native materials")
    return scoped


def sha256_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def plan_checksum(plan: Mapping[str, Any]) -> str:
    candidate = copy.deepcopy(dict(plan))
    candidate["integrity"]["planChecksum"] = ""
    return sha256_bytes(stable_json(candidate).encode("utf-8"))


_IDENTITY_TRANSFORM = {
    "locationCm": {"x": 0, "y": 0, "z": 0},
    "rotation": {"x": 0, "y": 0, "z": 0, "w": 1},
    "scale": {"x": 1, "y": 1, "z": 1},
}
_COMPONENT_FORMATS = {5120: ("b", 1), 5121: ("B", 1), 5122: ("h", 2), 5123: ("H", 2), 5125: ("I", 4), 5126: ("f", 4)}
_TYPE_COMPONENTS = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT2": 4, "MAT3": 9, "MAT4": 16}


def _parity_fail(path: str, message: str) -> None:
    _fail("package", "PLAN_SOURCE_MISMATCH", path, message)


def _is_json_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))


def _is_json_integer(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _finite(value: Any) -> float:
    if not _is_json_number(value):
        _parity_fail("$/source", "Plan derivation requires a finite JSON number")
    number = float(value)
    # Match JavaScript Number#toFixed against the exact IEEE-754 value.
    # Python round uses ties-to-even and scale arithmetic can cross a decimal
    # midpoint, either of which can drift from a browser-produced package.
    rounded = float(Decimal.from_float(number).quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP))
    return 0.0 if rounded == 0 else rounded


def _vector(values: Sequence[Any]) -> Dict[str, float]:
    return {"x": _finite(values[0]), "y": _finite(values[1]), "z": _finite(values[2])}


def _matrix_identity() -> List[float]:
    return [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0]


def _matrix_multiply(left: Sequence[float], right: Sequence[float]) -> List[float]:
    # glTF and THREE.Matrix4 snapshots are column-major.  This is the exact
    # ``parent.clone().multiply(local)`` order used by glbAudit.ts.
    result = [0.0] * 16
    for column in range(4):
        for row in range(4):
            result[column * 4 + row] = sum(left[k * 4 + row] * right[column * 4 + k] for k in range(4))
    return result


def _matrix_compose(translation: Sequence[float], quaternion: Sequence[float], scale: Sequence[float]) -> List[float]:
    if not all(_is_json_number(value) for value in list(translation) + list(quaternion) + list(scale)):
        _parity_fail("$/source", "GLB node TRS requires finite JSON numbers")
    x, y, z, w = (float(value) for value in quaternion)
    x2, y2, z2 = x + x, y + y, z + z
    xx, xy, xz = x * x2, x * y2, x * z2
    yy, yz, zz = y * y2, y * z2, z * z2
    wx, wy, wz = w * x2, w * y2, w * z2
    sx, sy, sz = (float(value) for value in scale)
    return [
        (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0.0,
        (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0.0,
        (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0.0,
        float(translation[0]), float(translation[1]), float(translation[2]), 1.0,
    ]


def _matrix_determinant(elements: Sequence[float]) -> float:
    n11, n12, n13, n14 = elements[0], elements[4], elements[8], elements[12]
    n21, n22, n23, n24 = elements[1], elements[5], elements[9], elements[13]
    n31, n32, n33, n34 = elements[2], elements[6], elements[10], elements[14]
    n41, n42, n43, n44 = elements[3], elements[7], elements[11], elements[15]
    return (
        n41 * (+n14 * n23 * n32 - n13 * n24 * n32 - n14 * n22 * n33 + n12 * n24 * n33 + n13 * n22 * n34 - n12 * n23 * n34)
        + n42 * (+n11 * n23 * n34 - n11 * n24 * n33 + n14 * n21 * n33 - n13 * n21 * n34 + n13 * n24 * n31 - n14 * n23 * n31)
        + n43 * (+n11 * n24 * n32 - n11 * n22 * n34 - n14 * n21 * n32 + n12 * n21 * n34 + n14 * n22 * n31 - n12 * n24 * n31)
        + n44 * (-n13 * n22 * n31 - n11 * n23 * n32 + n11 * n22 * n33 + n13 * n21 * n32 - n12 * n21 * n33 + n12 * n23 * n31)
    )


def _quaternion_from_rotation_matrix(elements: Sequence[float]) -> List[float]:
    # Mirrors THREE.Quaternion.setFromRotationMatrix.
    m11, m12, m13 = elements[0], elements[4], elements[8]
    m21, m22, m23 = elements[1], elements[5], elements[9]
    m31, m32, m33 = elements[2], elements[6], elements[10]
    trace = m11 + m22 + m33
    if trace > 0:
        s = 0.5 / math.sqrt(trace + 1.0)
        return [(m32 - m23) * s, (m13 - m31) * s, (m21 - m12) * s, 0.25 / s]
    if m11 > m22 and m11 > m33:
        s = 2.0 * math.sqrt(1.0 + m11 - m22 - m33)
        return [0.25 * s, (m12 + m21) / s, (m13 + m31) / s, (m32 - m23) / s]
    if m22 > m33:
        s = 2.0 * math.sqrt(1.0 + m22 - m11 - m33)
        return [(m12 + m21) / s, 0.25 * s, (m23 + m32) / s, (m13 - m31) / s]
    s = 2.0 * math.sqrt(1.0 + m33 - m11 - m22)
    return [(m13 + m31) / s, (m23 + m32) / s, 0.25 * s, (m21 - m12) / s]


def _matrix_transform(matrix: Sequence[float]) -> Dict[str, Any]:
    sx = math.sqrt(matrix[0] ** 2 + matrix[1] ** 2 + matrix[2] ** 2)
    sy = math.sqrt(matrix[4] ** 2 + matrix[5] ** 2 + matrix[6] ** 2)
    sz = math.sqrt(matrix[8] ** 2 + matrix[9] ** 2 + matrix[10] ** 2)
    if _matrix_determinant(matrix) < 0:
        sx = -sx
    if min(abs(sx), abs(sy), abs(sz)) <= 1e-12:
        _parity_fail("$/source", "GLB node transform cannot be decomposed")
    rotation_matrix = list(matrix)
    for index in (0, 1, 2):
        rotation_matrix[index] /= sx
    for index in (4, 5, 6):
        rotation_matrix[index] /= sy
    for index in (8, 9, 10):
        rotation_matrix[index] /= sz
    quaternion = _quaternion_from_rotation_matrix(rotation_matrix)
    return {
        "position": _vector((matrix[12], matrix[13], matrix[14])),
        "rotation": {"x": _finite(quaternion[0]), "y": _finite(quaternion[1]), "z": _finite(quaternion[2]), "w": _finite(quaternion[3])},
        "scale": _vector((sx, sy, sz)),
    }


def _node_local_matrix(node: Mapping[str, Any]) -> Tuple[str, List[float]]:
    has_trs = any(key in node for key in ("translation", "rotation", "scale"))
    if "matrix" in node:
        if has_trs or not isinstance(node["matrix"], list) or len(node["matrix"]) != 16:
            _parity_fail("$/source", "GLB node has an invalid matrix/TRS relationship")
        if not all(_is_json_number(value) for value in node["matrix"]):
            _parity_fail("$/source", "GLB node matrix contains a non-finite value")
        values = [float(value) for value in node["matrix"]]
        return "matrix", values
    translation = node.get("translation", [0, 0, 0])
    rotation = node.get("rotation", [0, 0, 0, 1])
    scale = node.get("scale", [1, 1, 1])
    if not (isinstance(translation, list) and len(translation) == 3 and isinstance(rotation, list) and len(rotation) == 4 and isinstance(scale, list) and len(scale) == 3):
        _parity_fail("$/source", "GLB node TRS has the wrong shape")
    values = list(translation) + list(rotation) + list(scale)
    if not all(_is_json_number(value) for value in values):
        _parity_fail("$/source", "GLB node TRS contains a non-finite value")
    return "trs", _matrix_compose(translation, rotation, scale)


def _apply_matrix(point: Sequence[float], matrix: Sequence[float]) -> List[float]:
    x, y, z = (float(value) for value in point)
    denominator = matrix[3] * x + matrix[7] * y + matrix[11] * z + matrix[15]
    w = 1.0 / denominator if denominator != 0 else 1.0
    return [
        (matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12]) * w,
        (matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13]) * w,
        (matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14]) * w,
    ]


def _parse_glb(value: bytes) -> Tuple[Mapping[str, Any], bytes]:
    if len(value) < 20 or value[:4] != b"glTF":
        _parity_fail("$/source", "GLB header is invalid")
    version, declared_length = struct.unpack_from("<II", value, 4)
    if version != 2 or declared_length != len(value):
        _parity_fail("$/source", "GLB version or declared length is invalid")
    offset = 12
    json_bytes: Optional[bytes] = None
    binary: Optional[bytes] = None
    chunk_index = 0
    while offset < len(value):
        if offset + 8 > len(value):
            _parity_fail("$/source", "GLB chunk header is truncated")
        length, chunk_type = struct.unpack_from("<II", value, offset)
        start, end = offset + 8, offset + 8 + length
        if length % 4 or end > len(value):
            _parity_fail("$/source", "GLB chunk range is invalid")
        if chunk_type == 0x4E4F534A:
            if chunk_index != 0 or json_bytes is not None:
                _parity_fail("$/source", "GLB JSON chunk is not first and unique")
            json_bytes = value[start:end]
        elif chunk_type == 0x004E4942:
            if json_bytes is None or binary is not None:
                _parity_fail("$/source", "GLB BIN chunk order is invalid")
            binary = value[start:end]
        offset = end
        chunk_index += 1
    if json_bytes is None or binary is None:
        _parity_fail("$/source", "GLB JSON or BIN chunk is missing")
    try:
        document = json.loads(json_bytes.replace(b"\0", b"").rstrip().decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        _parity_fail("$/source", "GLB JSON chunk is invalid: %s" % error)
    buffers = document.get("buffers", []) if isinstance(document, dict) else []
    if document.get("asset", {}).get("version") != "2.0" or len(buffers) != 1 or "uri" in buffers[0]:
        _parity_fail("$/source", "GLB document is not an embedded glTF 2.0 asset")
    length = buffers[0].get("byteLength")
    if not _is_json_integer(length) or length < 0 or len(binary) < length or len(binary) > length + 3:
        _parity_fail("$/source", "GLB embedded buffer length is invalid")
    return document, binary


def _accessor_values(document: Mapping[str, Any], binary: bytes, accessor_index: int, label: str) -> Tuple[Mapping[str, Any], List[List[Any]]]:
    if not _is_json_integer(accessor_index) or accessor_index < 0:
        _parity_fail("$/source", "GLB accessor index is invalid: %s" % label)
    try:
        accessor = document["accessors"][accessor_index]
        view_index = accessor["bufferView"]
        if not _is_json_integer(view_index) or view_index < 0:
            raise IndexError(view_index)
        view = document["bufferViews"][view_index]
    except (KeyError, IndexError, TypeError):
        _parity_fail("$/source", "GLB accessor is missing: %s" % label)
    if "sparse" in accessor or view.get("buffer", 0) != 0:
        _parity_fail("$/source", "GLB sparse or external accessors are unsupported: %s" % label)
    component_type = accessor.get("componentType")
    type_name = accessor.get("type")
    count = accessor.get("count")
    if component_type not in _COMPONENT_FORMATS or type_name not in _TYPE_COMPONENTS or not _is_json_integer(count) or count < 0:
        _parity_fail("$/source", "GLB accessor shape is invalid: %s" % label)
    fmt, component_bytes = _COMPONENT_FORMATS[component_type]
    component_count = _TYPE_COMPONENTS[type_name]
    element_bytes = component_bytes * component_count
    view_offset = view.get("byteOffset", 0)
    view_length = view.get("byteLength")
    accessor_offset = accessor.get("byteOffset", 0)
    stride = view.get("byteStride", element_bytes)
    integers = (view_offset, view_length, accessor_offset, stride)
    if not all(_is_json_integer(item) for item in integers) or min(view_offset, view_length, accessor_offset) < 0 or stride < element_bytes or stride > 252 or stride % component_bytes:
        _parity_fail("$/source", "GLB accessor byte range is invalid: %s" % label)
    required = 0 if count == 0 else (count - 1) * stride + element_bytes
    declared_length = document["buffers"][0]["byteLength"]
    if accessor_offset + required > view_length or view_offset + view_length > declared_length or view_offset + view_length > len(binary):
        _parity_fail("$/source", "GLB accessor exceeds the embedded buffer: %s" % label)
    values = []
    for row in range(count):
        values.append([
            struct.unpack_from("<" + fmt, binary, view_offset + accessor_offset + row * stride + column * component_bytes)[0]
            for column in range(component_count)
        ])
    return accessor, values


def _bounds(points: Sequence[Sequence[float]]) -> Dict[str, Dict[str, float]]:
    if not points:
        _parity_fail("$/source", "GLB part has no finite positions")
    return {
        "minimum": _vector(tuple(min(point[axis] for point in points) for axis in range(3))),
        "maximum": _vector(tuple(max(point[axis] for point in points) for axis in range(3))),
    }


def _paeth(left: int, above: int, upper_left: int) -> int:
    prediction = left + above - upper_left
    left_distance = abs(prediction - left)
    above_distance = abs(prediction - above)
    upper_left_distance = abs(prediction - upper_left)
    return left if left_distance <= above_distance and left_distance <= upper_left_distance else above if above_distance <= upper_left_distance else upper_left


def _decode_png_rgba(value: bytes) -> Tuple[int, int, bytes]:
    if value[:8] != b"\x89PNG\r\n\x1a\n":
        _parity_fail("$/source", "Embedded PNG signature is invalid")
    offset = 8
    width = height = 0
    color_type = -1
    bytes_per_pixel = 0
    saw_header = saw_end = False
    compressed_parts: List[bytes] = []
    while offset < len(value):
        if offset + 12 > len(value):
            _parity_fail("$/source", "Embedded PNG chunk header is truncated")
        length = struct.unpack_from(">I", value, offset)[0]
        type_bytes = value[offset + 4:offset + 8]
        data_start = offset + 8
        data_end = data_start + length
        next_offset = data_end + 4
        if next_offset > len(value):
            _parity_fail("$/source", "Embedded PNG chunk exceeds the file")
        data = value[data_start:data_end]
        expected_crc = struct.unpack_from(">I", value, data_end)[0]
        if zlib.crc32(type_bytes + data) & 0xFFFFFFFF != expected_crc:
            _parity_fail("$/source", "Embedded PNG chunk CRC is invalid")
        chunk_type = type_bytes.decode("ascii", errors="strict")
        if not saw_header and chunk_type != "IHDR":
            _parity_fail("$/source", "Embedded PNG IHDR is not first")
        if chunk_type == "IHDR":
            if saw_header or length != 13:
                _parity_fail("$/source", "Embedded PNG IHDR is duplicated or malformed")
            width, height = struct.unpack_from(">II", data, 0)
            bit_depth, color_type, compression, filtering, interlace = data[8:13]
            if width < 1 or height < 1 or width > 4096 or height > 4096 or bit_depth != 8:
                _parity_fail("$/source", "Embedded PNG dimensions or bit depth are unsupported")
            bytes_per_pixel = {6: 4, 2: 3, 4: 2, 0: 1}.get(color_type, 0)
            if bytes_per_pixel == 0 or compression != 0 or filtering != 0 or interlace != 0:
                _parity_fail("$/source", "Embedded PNG format is unsupported")
            saw_header = True
        elif chunk_type == "IDAT":
            if not saw_header or saw_end:
                _parity_fail("$/source", "Embedded PNG IDAT ordering is invalid")
            compressed_parts.append(data)
        elif chunk_type == "IEND":
            if not saw_header or saw_end or length != 0 or next_offset != len(value):
                _parity_fail("$/source", "Embedded PNG IEND is invalid")
            saw_end = True
        offset = next_offset
    if not saw_header or not saw_end or not compressed_parts:
        _parity_fail("$/source", "Embedded PNG is incomplete")
    try:
        inflated = zlib.decompress(b"".join(compressed_parts))
    except zlib.error as error:
        _parity_fail("$/source", "Embedded PNG zlib stream is invalid: %s" % error)
    row_bytes = width * bytes_per_pixel
    if len(inflated) != (row_bytes + 1) * height:
        _parity_fail("$/source", "Embedded PNG scanline length differs from IHDR")
    unfiltered = bytearray(row_bytes * height)
    for row in range(height):
        source_offset = row * (row_bytes + 1)
        filter_type = inflated[source_offset]
        if filter_type > 4:
            _parity_fail("$/source", "Embedded PNG uses an invalid scanline filter")
        target_offset = row * row_bytes
        for column in range(row_bytes):
            raw = inflated[source_offset + 1 + column]
            left = unfiltered[target_offset + column - bytes_per_pixel] if column >= bytes_per_pixel else 0
            above = unfiltered[target_offset - row_bytes + column] if row > 0 else 0
            upper_left = unfiltered[target_offset - row_bytes + column - bytes_per_pixel] if row > 0 and column >= bytes_per_pixel else 0
            predictor = 0 if filter_type == 0 else left if filter_type == 1 else above if filter_type == 2 else (left + above) // 2 if filter_type == 3 else _paeth(left, above, upper_left)
            unfiltered[target_offset + column] = (raw + predictor) & 0xFF
    if color_type == 6:
        return width, height, bytes(unfiltered)
    pixels = bytearray(width * height * 4)
    for pixel in range(width * height):
        source = pixel * bytes_per_pixel
        target = pixel * 4
        if color_type == 2:
            pixels[target:target + 4] = bytes((unfiltered[source], unfiltered[source + 1], unfiltered[source + 2], 255))
        elif color_type == 4:
            pixels[target:target + 4] = bytes((unfiltered[source], unfiltered[source], unfiltered[source], unfiltered[source + 1]))
        else:
            pixels[target:target + 4] = bytes((unfiltered[source], unfiltered[source], unfiltered[source], 255))
    return width, height, bytes(pixels)


def _audit_glb_parts(value: bytes, material_records: Sequence[Mapping[str, Any]] = ()) -> Dict[str, Any]:
    document, binary = _parse_glb(value)
    nodes = document.get("nodes", [])
    meshes = document.get("meshes", [])
    materials = document.get("materials", [])
    scenes = document.get("scenes", [])
    scene_index = document.get("scene", 0)
    if not _is_json_integer(scene_index) or scene_index < 0 or scene_index >= len(scenes) or not scenes[scene_index].get("nodes"):
        _parity_fail("$/source", "GLB default scene is invalid")
    reachable: List[int] = []
    local_matrices: Dict[int, List[float]] = {}
    world_matrices: Dict[int, List[float]] = {}
    parents: Dict[int, Optional[int]] = {}
    active = set()

    def walk(index: Any, parent_matrix: Sequence[float], parent_index: Optional[int]) -> None:
        if not _is_json_integer(index) or index < 0 or index >= len(nodes) or index in active or index in world_matrices:
            _parity_fail("$/source", "GLB node hierarchy is invalid")
        active.add(index)
        _form, local = _node_local_matrix(nodes[index])
        world = _matrix_multiply(parent_matrix, local)
        if not all(math.isfinite(item) for item in world):
            _parity_fail("$/source", "GLB node world transform is non-finite")
        reachable.append(index)
        local_matrices[index] = local
        world_matrices[index] = world
        parents[index] = parent_index
        for child in nodes[index].get("children", []):
            walk(child, world, index)
        active.remove(index)

    for root in scenes[scene_index]["nodes"]:
        walk(root, _matrix_identity(), None)

    metadata_roots = [index for index, node in enumerate(nodes) if node.get("extras", {}).get("assetForge") is True]
    if len(metadata_roots) != 1 or metadata_roots[0] not in world_matrices:
        _parity_fail("$/source", "GLB must contain one reachable Asset Forge root")
    parts = []
    total_triangles = 0
    total_vertices = 0
    total_indices = 0
    incomplete_index_remainder = 0
    normal_vertices = 0
    uv_vertices = 0
    tangent_vertices = 0
    invalid_tangent_handedness = 0
    degenerate_triangles = 0
    all_world_points: List[List[float]] = []
    primitive_density_inputs: List[Dict[str, Any]] = []
    for node_index in reachable:
        node = nodes[node_index]
        if "mesh" not in node:
            continue
        mesh_index = node["mesh"]
        if not _is_json_integer(mesh_index) or mesh_index < 0 or mesh_index >= len(meshes):
            _parity_fail("$/source", "GLB mesh index is invalid")
        mesh = meshes[mesh_index]
        primitives = mesh.get("primitives", [])
        if not primitives:
            _parity_fail("$/source", "GLB mesh has no primitives")
        local_points: List[List[float]] = []
        world_points: List[List[float]] = []
        geometry_primitives = []
        material_bindings: Dict[Tuple[str, str], Dict[str, str]] = {}
        part_triangles = 0
        part_vertices = 0
        for primitive_index, primitive in enumerate(primitives):
            mode = primitive.get("mode", 4)
            if mode != 4 or "POSITION" not in primitive.get("attributes", {}):
                _parity_fail("$/source", "GLB primitive is not indexed triangle geometry")
            accessor, positions = _accessor_values(document, binary, primitive["attributes"]["POSITION"], "POSITION")
            if accessor.get("componentType") != 5126 or accessor.get("type") != "VEC3" or accessor.get("normalized") is True:
                _parity_fail("$/source", "GLB POSITION accessor is not FLOAT VEC3")
            if any(not all(_is_json_number(item) for item in point) for point in positions):
                _parity_fail("$/source", "GLB POSITION contains a non-finite value")
            normals = None
            normal_index = primitive.get("attributes", {}).get("NORMAL")
            if normal_index is not None:
                normal_accessor, normals = _accessor_values(document, binary, normal_index, "NORMAL")
                if normal_accessor.get("componentType") != 5126 or normal_accessor.get("type") != "VEC3" or normal_accessor.get("normalized") is True:
                    _parity_fail("$/source", "GLB NORMAL accessor is not FLOAT VEC3")
                if any(not all(_is_json_number(item) for item in normal) for normal in normals):
                    _parity_fail("$/source", "GLB NORMAL contains a non-finite value")
                normal_vertices += min(len(normals), len(positions))
            uvs = None
            uv_index = primitive.get("attributes", {}).get("TEXCOORD_0")
            if uv_index is not None:
                uv_accessor, uvs = _accessor_values(document, binary, uv_index, "TEXCOORD_0")
                if uv_accessor.get("componentType") != 5126 or uv_accessor.get("type") != "VEC2" or uv_accessor.get("normalized") is True:
                    _parity_fail("$/source", "GLB TEXCOORD_0 accessor is not FLOAT VEC2")
                if any(not all(_is_json_number(item) for item in uv) for uv in uvs):
                    _parity_fail("$/source", "GLB TEXCOORD_0 contains a non-finite value")
                uv_vertices += min(len(uvs), len(positions))
            tangent_index = primitive.get("attributes", {}).get("TANGENT")
            if tangent_index is not None:
                tangent_accessor, tangents = _accessor_values(document, binary, tangent_index, "TANGENT")
                if tangent_accessor.get("componentType") != 5126 or tangent_accessor.get("type") != "VEC4" or tangent_accessor.get("normalized") is True:
                    _parity_fail("$/source", "GLB TANGENT accessor is not FLOAT VEC4")
                if any(not all(_is_json_number(item) for item in tangent) for tangent in tangents):
                    _parity_fail("$/source", "GLB TANGENT contains a non-finite value")
                tangent_vertices += min(len(tangents), len(positions))
                invalid_tangent_handedness += sum(1 for tangent in tangents if abs(abs(float(tangent[3])) - 1) > 1e-6)
            if "indices" in primitive:
                index_accessor, index_rows = _accessor_values(document, binary, primitive["indices"], "indices")
                if index_accessor.get("type") != "SCALAR" or index_accessor.get("componentType") not in (5121, 5123, 5125) or index_accessor.get("normalized") is True:
                    _parity_fail("$/source", "GLB indices accessor is invalid")
                indices = [int(row[0]) for row in index_rows]
            else:
                indices = list(range(len(positions)))
            if any(index < 0 or index >= len(positions) for index in indices):
                _parity_fail("$/source", "GLB primitive contains an invalid index")
            total_indices += len(indices)
            incomplete_index_remainder += len(indices) % 3
            material_index = primitive.get("material")
            if material_index is not None and (not _is_json_integer(material_index) or material_index < 0 or material_index >= len(materials)):
                _parity_fail("$/source", "GLB primitive material index is invalid")
            material = materials[material_index] if material_index is not None else {}
            material_name = "material-none" if material_index is None else material.get("name", "material-%d" % material_index)
            material_recipe_id = "" if material_index is None else str(material.get("extras", {}).get("materialRecipeId", ""))
            rounded_positions = [[_finite(item) for item in point] for point in positions]
            geometry_primitives.append({"mode": mode, "indices": indices, "positions": rounded_positions, "materialName": material_name, "materialRecipeId": material_recipe_id})
            material_bindings[(material_name, material_recipe_id)] = {"materialName": material_name, "materialRecipeId": material_recipe_id}
            primitive_local_points = [[float(item) for item in point] for point in positions]
            primitive_world_points = [_apply_matrix(point, world_matrices[node_index]) for point in positions]
            local_points.extend(primitive_local_points)
            world_points.extend(primitive_world_points)
            all_world_points.extend(primitive_world_points)
            primitive_world_area = 0.0
            primitive_uv_area = 0.0
            zero_area_uv_triangles = 0
            outside_coordinates = sum(1 for uv in (uvs or []) if float(uv[0]) < -0.000001 or float(uv[0]) > 1.000001 or float(uv[1]) < -0.000001 or float(uv[1]) > 1.000001)
            for triangle in range(len(indices) // 3):
                a, b, c = indices[triangle * 3:triangle * 3 + 3]
                pa, pb, pc = primitive_world_points[a], primitive_world_points[b], primitive_world_points[c]
                edge1 = [pb[axis] - pa[axis] for axis in range(3)]
                edge2 = [pc[axis] - pa[axis] for axis in range(3)]
                cross = [edge1[1] * edge2[2] - edge1[2] * edge2[1], edge1[2] * edge2[0] - edge1[0] * edge2[2], edge1[0] * edge2[1] - edge1[1] * edge2[0]]
                cross_length_squared = sum(item * item for item in cross)
                if cross_length_squared <= 1e-16:
                    degenerate_triangles += 1
                primitive_world_area += math.sqrt(cross_length_squared) * 0.5
                if uvs is not None and a < len(uvs) and b < len(uvs) and c < len(uvs):
                    ua, ub, uc = uvs[a], uvs[b], uvs[c]
                    area = abs((float(ub[0]) - float(ua[0])) * (float(uc[1]) - float(ua[1])) - (float(ub[1]) - float(ua[1])) * (float(uc[0]) - float(ua[0]))) * 0.5
                    primitive_uv_area += area
                    if area <= 1e-12:
                        zero_area_uv_triangles += 1
            primitive_density_inputs.append({
                "mesh": node.get("name", mesh.get("name", "mesh-%d" % mesh_index)),
                "primitive": primitive_index,
                "materialInstanceId": material_recipe_id,
                "worldSpaceArea": primitive_world_area,
                "uvSpaceArea": primitive_uv_area,
                "coordinatesOutsideZeroToOne": outside_coordinates,
                "zeroAreaUvTriangles": zero_area_uv_triangles,
            })
            part_vertices += len(positions)
            part_triangles += len(indices) // 3
        node_name = node.get("name", mesh.get("name", "mesh-%d" % mesh_index))
        parent_index = parents[node_index]
        parent_name = None if parent_index is None else nodes[parent_index].get("name", "node-%d" % parent_index)
        form, local_matrix = _node_local_matrix(node)
        source_node_transform = {"form": form, "matrix": [_finite(value) for value in local_matrix], "transform": _matrix_transform(local_matrix)}
        source_world_transform = {"matrix": [_finite(value) for value in world_matrices[node_index]], "transform": _matrix_transform(world_matrices[node_index])}
        source_local_bounds = _bounds(local_points)
        source_world_bounds = _bounds(world_points)
        transform_payload = {
            "version": "asset-forge.glb-part-transform/1.0.0",
            "nodeIndex": node_index,
            "meshIndex": mesh_index,
            "nodeName": node_name,
            "parentNodeIndex": parent_index,
            "parentNodeName": parent_name,
            "sourceNodeTransform": source_node_transform,
            "sourceWorldTransform": source_world_transform,
            "sourceLocalBounds": source_local_bounds,
            "expectedSourceWorldBounds": source_world_bounds,
        }
        parts.append({
            "nodeIndex": node_index,
            "meshIndex": mesh_index,
            "nodeName": node_name,
            "parentNodeIndex": parent_index,
            "parentNodeName": parent_name,
            "sourceNodeTransform": source_node_transform,
            "sourceWorldTransform": source_world_transform,
            "sourceLocalBounds": source_local_bounds,
            "expectedSourceWorldBounds": source_world_bounds,
            "materialBindings": [material_bindings[key] for key in sorted(material_bindings)],
            "triangleCount": part_triangles,
            "vertexCount": part_vertices,
            "geometryChecksum": sha256_bytes(stable_json({"version": "asset-forge.glb-part-geometry/1.0.0", "primitives": geometry_primitives}).encode("utf-8")),
            "transformChecksum": sha256_bytes(stable_json(transform_payload).encode("utf-8")),
        })
        total_triangles += part_triangles
        total_vertices += part_vertices
    parts.sort(key=lambda part: (part["nodeName"], part["nodeIndex"], part["meshIndex"]))
    root_index = metadata_roots[0]
    root = nodes[root_index]
    root_extras = root.get("extras", {})

    sockets = []
    colliders = []
    for node_index in reachable:
        node = nodes[node_index]
        extras = node.get("extras", {})
        transform = _matrix_transform(world_matrices[node_index])
        if extras.get("socket") is True or str(node.get("name", "")).startswith("socket_"):
            sockets.append({"name": str(extras.get("purpose", re.sub(r"^socket_", "", str(node.get("name", ""))))), "transform": transform})
        if extras.get("collider") is True or str(node.get("name", "")).startswith("collider_"):
            size = extras.get("size", {})
            colliders.append({
                "name": str(extras.get("purpose", re.sub(r"^collider_", "", str(node.get("name", ""))))),
                "role": str(extras.get("role", "unspecified")),
                "type": str(extras.get("colliderType", "unknown")),
                "dimensions": {"x": _finite(size.get("x", 0)), "y": _finite(size.get("y", 0)), "z": _finite(size.get("z", 0))},
                "policy": str(extras.get("policy", root_extras.get("colliderPolicy", "unknown"))),
                "sourceState": str(extras.get("sourceState", "complete")),
                "lodIndependent": extras.get("lodIndependent") is True,
                **transform,
            })
    sockets.sort(key=lambda item: item["name"])
    colliders.sort(key=lambda item: item["name"])
    mesh_bindings = [{"meshName": part["nodeName"], "materialNames": sorted({binding["materialName"] for binding in part["materialBindings"]})} for part in parts]
    mesh_bindings.sort(key=lambda item: item["meshName"])
    exported_material_names = sorted({binding["materialName"] for part in parts for binding in part["materialBindings"]})
    audited_materials = [
        {
            "gltfMaterialIndex": material_index,
            "materialName": str(material.get("name", "material-%d" % material_index)),
            "materialRecipeId": str(material.get("extras", {}).get("materialRecipeId", "")),
        }
        for material_index, material in enumerate(materials)
    ]
    images = document.get("images", [])
    textures = document.get("textures", [])
    samplers = document.get("samplers", [])
    records_by_id = {record["id"]: record for record in material_records}
    channel_map = (
        ("baseColor", "base-color", "baseColorTexture"),
        ("metallicRoughness", "metallic-roughness", "metallicRoughnessTexture"),
        ("normal", "normal", "normalTexture"),
        ("occlusion", "ambient-occlusion", "occlusionTexture"),
        ("emissive", "emissive", "emissiveTexture"),
    )
    custom_channel_names = {
        "base-color": "baseColor",
        "normal": "normal",
        "roughness": "roughness",
        "metallic": "metallic",
        "ambient-occlusion": "ambientOcclusion",
        "metallic-roughness": "metallicRoughness",
        "emissive": "emissive",
    }
    embedded_textures = []
    used_images = set()
    used_textures = set()
    texture_relationships: Dict[int, str] = {}
    for material_index, material in enumerate(materials):
        extras = material.get("extras", {})
        material_instance_id = str(extras.get("materialRecipeId", ""))
        record = records_by_id.get(material_instance_id)
        if material_records and record is None:
            _parity_fail("$/source/materials", "GLB material has no exact production material record")
        custom_paths = extras.get("textureBindings")
        standard_paths = extras.get("standardTextureBindings")
        if record is not None:
            expected_custom_paths = {custom_channel_names[channel["channel"]]: channel["path"] for channel in record["channels"] if channel["channel"] != "emissive"}
            if not isinstance(custom_paths, dict) or stable_json(dict(sorted(custom_paths.items()))) != stable_json(dict(sorted(expected_custom_paths.items()))):
                _parity_fail("$/source/materials", "GLB custom material channels differ from the production material record")
        if standard_paths is None:
            if record is not None:
                _parity_fail("$/source/materials", "GLB production material has no standard texture bindings")
            continue
        if not isinstance(standard_paths, dict):
            _parity_fail("$/source/materials", "GLB standard texture bindings are not an object")
        pbr = material.get("pbrMetallicRoughness", {})
        refs = {
            "baseColor": pbr.get("baseColorTexture"),
            "metallicRoughness": pbr.get("metallicRoughnessTexture"),
            "normal": material.get("normalTexture"),
            "occlusion": material.get("occlusionTexture"),
        }
        if material.get("emissiveTexture") is not None:
            refs["emissive"] = material["emissiveTexture"]
        if sorted(refs) != sorted(standard_paths):
            _parity_fail("$/source/materials", "GLB custom and standard texture channels differ")
        for standard_channel, semantic_channel, _property_name in channel_map:
            ref = refs.get(standard_channel)
            declared_path = standard_paths.get(standard_channel)
            if ref is None and declared_path is None:
                continue
            if not isinstance(ref, dict) or not isinstance(declared_path, str):
                _parity_fail("$/source/materials", "GLB standard texture relationship is incomplete")
            texture_index = ref.get("index")
            tex_coord = ref.get("texCoord", 0)
            if not _is_json_integer(texture_index) or texture_index < 0 or texture_index >= len(textures) or tex_coord != 0:
                _parity_fail("$/source/materials", "GLB standard texture reference is invalid")
            texture = textures[texture_index]
            image_index = texture.get("source")
            sampler_index = texture.get("sampler")
            if not _is_json_integer(image_index) or image_index < 0 or image_index >= len(images) or not _is_json_integer(sampler_index) or sampler_index < 0 or sampler_index >= len(samplers):
                _parity_fail("$/source/materials", "GLB image or sampler reference is invalid")
            image = images[image_index]
            sampler = samplers[sampler_index]
            uri = image.get("uri")
            if image.get("mimeType") != "image/png" or not isinstance(uri, str) or not uri.startswith("data:image/png;base64,") or "bufferView" in image:
                _parity_fail("$/source/materials", "GLB production texture is not an embedded PNG")
            expected_texture = next((channel for channel in record["channels"] if channel["channel"] == semantic_channel), None) if record is not None else None
            if record is not None and (expected_texture is None or expected_texture["materialId"] != material_instance_id or expected_texture["path"] != declared_path):
                _parity_fail("$/source/materials", "GLB standard texture path differs from its production material record")
            relationship_name = "%s/%s" % (material_instance_id, semantic_channel)
            previous_relationship = texture_relationships.get(texture_index)
            if previous_relationship is not None and previous_relationship != relationship_name:
                _parity_fail("$/source/materials", "GLB swaps a shared image or texture relationship")
            if previous_relationship is not None:
                continue
            texture_relationships[texture_index] = relationship_name
            used_textures.add(texture_index)
            used_images.add(image_index)
            if sampler.get("magFilter") != 9729 or sampler.get("minFilter") != 9987 or sampler.get("wrapS") != 10497 or sampler.get("wrapT") != 10497:
                _parity_fail("$/source/materials", "GLB production texture uses the wrong sampler")
            if texture.get("name") != relationship_name or image.get("name") != relationship_name:
                _parity_fail("$/source/materials", "GLB image or texture belongs to another material channel")
            try:
                png_bytes = base64.b64decode(uri[len("data:image/png;base64,"):], validate=True)
            except (ValueError, binascii.Error) as error:
                _parity_fail("$/source/materials", "GLB embedded PNG base64 is invalid: %s" % error)
            width, height, pixels = _decode_png_rgba(png_bytes)
            png_checksum = sha256_bytes(png_bytes)
            pixel_checksum = sha256_bytes(pixels)
            if record is not None and (
                expected_texture["checksum"] != png_checksum
                or expected_texture["pixelChecksum"] != pixel_checksum
                or expected_texture["width"] != width
                or expected_texture["height"] != height
            ):
                _parity_fail("$/source/materials", "GLB embedded PNG differs from its production material record")
            embedded_textures.append({
                "imageIndex": image_index,
                "textureIndex": texture_index,
                "samplerIndex": sampler_index,
                "materialIndex": material_index,
                "materialInstanceId": material_instance_id,
                "semanticChannel": semantic_channel,
                "mimeType": "image/png",
                "decodedByteLength": len(png_bytes),
                "pngChecksum": png_checksum,
                "decodedPixelChecksum": pixel_checksum,
                "width": width,
                "height": height,
                "sourcePackageTexturePath": declared_path,
                "textureCoordinates": 0,
            })
        if standard_paths.get("emissive") is not None:
            factor = material.get("emissiveFactor")
            if not isinstance(factor, list) or len(factor) != 3 or all(value == 0 for value in factor):
                _parity_fail("$/source/materials", "GLB emissive texture has no nonzero emissive factor")
    if len(used_images) != len(images) or len(used_textures) != len(textures):
        _parity_fail("$/source/materials", "GLB embedded image inventory has missing, duplicate, or unreferenced entries")

    primitive_density = []
    for item in primitive_density_inputs:
        base_color = next((texture for texture in embedded_textures if texture["materialInstanceId"] == item["materialInstanceId"] and texture["semanticChannel"] == "base-color"), None)
        record = records_by_id.get(item["materialInstanceId"])
        texture_width = base_color["width"] if base_color is not None else record.get("textureResolution", {}).get("width", 1) if record is not None else 1
        texture_height = base_color["height"] if base_color is not None else record.get("textureResolution", {}).get("height", 1) if record is not None else 1
        measured = math.sqrt(item["uvSpaceArea"] * texture_width * texture_height / item["worldSpaceArea"]) if item["worldSpaceArea"] > 0 else 0
        policy_target = record.get("desiredTexelDensityPixelsPerMeter", max(texture_width, texture_height)) if record is not None else max(texture_width, texture_height)
        policy = record.get("texelDensityPolicy", {}) if record is not None else {}
        tolerance = policy.get("allowedTolerance", 1)
        outside_disposition = policy.get("outsidePolicyDisposition", "warning")
        if not all(_is_json_number(value) for value in (texture_width, texture_height, policy_target, tolerance)):
            _parity_fail("$/source/materials", "GLB texel-density policy contains a nonnumeric value")
        minimum = policy_target * max(0, 1 - tolerance)
        maximum = policy_target * (1 + tolerance)
        within_policy = measured >= minimum and measured <= maximum and item["zeroAreaUvTriangles"] == 0
        primitive_density.append({
            "mesh": item["mesh"],
            "primitive": item["primitive"],
            "materialInstanceId": item["materialInstanceId"],
            "textureWidth": texture_width,
            "textureHeight": texture_height,
            "worldSpaceArea": _finite(item["worldSpaceArea"]),
            "uvSpaceArea": _finite(item["uvSpaceArea"]),
            "measuredPixelsPerMeter": _finite(measured),
            "policyTarget": policy_target,
            "allowedTolerance": tolerance,
            "withinPolicy": within_policy,
            "outsidePolicyDisposition": outside_disposition,
            "coordinatesOutsideZeroToOne": item["coordinatesOutsideZeroToOne"],
            "permitsTiling": True,
            "permitsOverlap": True,
            "permitsPrimitiveBoundarySeams": True,
            "zeroAreaUvTriangles": item["zeroAreaUvTriangles"],
            "permitsZeroAreaUvTriangles": False,
        })

    def aggregate_density(values: Sequence[float], outside_count: int) -> Dict[str, Any]:
        minimum = min(values) if values else 0
        maximum = max(values) if values else 0
        # JavaScript Array#reduce accumulates left-to-right in binary64.
        # Python 3.12+ sum uses compensated summation and can land on the
        # opposite side of a six-decimal rounding boundary.
        total = 0.0
        for value in values:
            total += value
        mean = total / len(values) if values else 0
        variance_total = 0.0
        for value in values:
            variance_total += (value - mean) ** 2
        variance = variance_total / len(values) if values else 0
        return {"minimum": _finite(minimum), "maximum": _finite(maximum), "mean": _finite(mean), "variance": _finite(variance), "outOfPolicyPrimitiveCount": outside_count}

    density_materials = []
    for material_instance_id in sorted({item["materialInstanceId"] for item in primitive_density}):
        values = [item for item in primitive_density if item["materialInstanceId"] == material_instance_id]
        density_materials.append({"materialInstanceId": material_instance_id, **aggregate_density([item["measuredPixelsPerMeter"] for item in values], sum(1 for item in values if not item["withinPolicy"]))})
    texel_density = {
        "formula": "sqrt(uvArea * textureWidth * textureHeight / worldArea)",
        "formulaVersion": "world-uv-area-v1",
        "primitives": primitive_density,
        "materials": density_materials,
        "family": aggregate_density([item["measuredPixelsPerMeter"] for item in primitive_density], sum(1 for item in primitive_density if not item["withinPolicy"])),
    }
    overall_bounds = _bounds(all_world_points)
    metrics = {
        "meshCount": len(parts),
        "vertexCount": total_vertices,
        "triangleCount": total_triangles,
        "totalIndexCount": total_indices,
        "incompleteIndexTriangleRemainder": incomplete_index_remainder,
        "invalidIndexCount": 0,
        "materialCount": len(exported_material_names),
        "socketCount": len(sockets),
        "colliderCount": len(colliders),
        "socketNames": sorted(socket["name"] for socket in sockets),
        "colliderNames": sorted(collider["name"] for collider in colliders),
        "materialNames": exported_material_names,
        "meshMaterialBindings": mesh_bindings,
        "nonFinitePositions": 0,
        "degenerateTriangles": degenerate_triangles,
        "uvCoverage": round(uv_vertices / total_vertices, 4) if total_vertices else 0,
        "normalCoverage": round(normal_vertices / total_vertices, 4) if total_vertices else 0,
        "tangentCoverage": round(tangent_vertices / total_vertices, 4) if total_vertices else 0,
        "nonFiniteUvs": 0,
        "nonFiniteTangents": 0,
        "invalidTangentHandedness": invalid_tangent_handedness,
        "bounds": {
            "width": round(overall_bounds["maximum"]["x"] - overall_bounds["minimum"]["x"], 3),
            "height": round(overall_bounds["maximum"]["y"] - overall_bounds["minimum"]["y"], 3),
            "depth": round(overall_bounds["maximum"]["z"] - overall_bounds["minimum"]["z"], 3),
        },
    }
    root_metadata = {
        "familyId": str(root_extras.get("familyId")),
        "familySlug": str(root_extras.get("familySlug")),
        "candidateId": str(root_extras.get("candidateId")),
        "variantKey": str(root_extras.get("variantKey")),
        **({"productionSelection": root_extras["productionSelection"]} if "productionSelection" in root_extras else {}),
        "lodLevel": root_extras.get("lodLevel"),
        "pivotPolicy": str(root_extras.get("pivotPolicy")),
        "units": str(root_extras.get("units")),
        "metersPerUnit": root_extras.get("metersPerUnit"),
        "upAxis": str(root_extras.get("upAxis")),
        "forwardAxis": str(root_extras.get("forwardAxis")),
        "generatorVersion": str(root_extras.get("generatorVersion")),
        "generatorStage": str(root_extras.get("generatorStage")),
        "supportedQualityCeiling": str(root_extras.get("supportedQualityCeiling")),
        "resolvedDetailProfile": root_extras.get("resolvedDetailProfile"),
    }
    identity = {
        "pivot": _matrix_transform(world_matrices[root_index])["position"],
        "units": str(root_extras.get("units")),
        "upAxis": str(root_extras.get("upAxis")),
        "forwardAxis": str(root_extras.get("forwardAxis")),
        "semanticMaterialSlots": sorted(str(item) for item in root_extras.get("materialSlots", [])),
        "exportedMaterialNames": exported_material_names,
        "meshMaterialBindings": mesh_bindings,
        "sockets": sockets,
        "colliders": colliders,
        "rootMetadata": root_metadata,
    }
    return {
        "parts": parts,
        "materials": audited_materials,
        "identity": identity,
        "metrics": metrics,
        "embeddedTextures": embedded_textures,
        "texelDensity": texel_density,
        "triangleCount": total_triangles,
        "vertexCount": total_vertices,
        "assetState": str(root_extras.get("assetState", "complete")),
    }


def _sanitize_unreal_name(value: str) -> str:
    normalized = unicodedata.normalize("NFKD", value)
    normalized = re.sub(r"[^A-Za-z0-9_]+", "_", normalized)
    normalized = re.sub(r"_+", "_", normalized).strip("_")
    if not normalized or not re.match(r"^[A-Za-z]", normalized) or normalized.casefold() in {"none", "default", "transient", "script", "engine", "game"}:
        _parity_fail("$/destinationRoot", "Source identity cannot produce a safe Unreal name: %s" % value)
    return normalized


def _apply_basis(matrix: Sequence[float], value: Mapping[str, Any], scalar: float = 1.0) -> Dict[str, float]:
    if len(matrix) != 9 or not all(_is_json_number(value.get(axis)) for axis in ("x", "y", "z")):
        _parity_fail("$/source", "Coordinate conversion requires one finite 3x3 basis and vector")
    x, y, z = (float(value[axis]) for axis in ("x", "y", "z"))
    return {
        "x": _finite((matrix[0] * x + matrix[1] * y + matrix[2] * z) * scalar),
        "y": _finite((matrix[3] * x + matrix[4] * y + matrix[5] * z) * scalar),
        "z": _finite((matrix[6] * x + matrix[7] * y + matrix[8] * z) * scalar),
    }


def _transpose_basis(matrix: Sequence[float]) -> List[float]:
    return [matrix[0], matrix[3], matrix[6], matrix[1], matrix[4], matrix[7], matrix[2], matrix[5], matrix[8]]


def _multiply_basis(left: Sequence[float], right: Sequence[float]) -> List[float]:
    return [
        _finite(sum(float(left[row * 3 + offset]) * float(right[offset * 3 + column]) for offset in range(3)))
        for row in range(3)
        for column in range(3)
    ]


def _canonical_quaternion(value: Mapping[str, Any]) -> Dict[str, float]:
    if not all(_is_json_number(value.get(axis)) for axis in ("x", "y", "z", "w")):
        _parity_fail("$/source", "Source quaternion requires finite JSON numbers")
    components = [float(value[axis]) for axis in ("x", "y", "z", "w")]
    length = math.sqrt(sum(component * component for component in components))
    if not math.isfinite(length) or length <= 1e-9:
        _parity_fail("$/source", "Source quaternion is non-finite or zero")
    normalized = [component / length for component in components]
    first_vector_component = next((component for component in normalized[:3] if abs(component) > 1e-12), 0.0)
    sign = -1 if normalized[3] < 0 or (abs(normalized[3]) <= 1e-12 and first_vector_component < 0) else 1
    return {axis: _finite(sign * normalized[index]) for index, axis in enumerate(("x", "y", "z", "w"))}


def _quaternion_matrix(value: Mapping[str, Any]) -> List[float]:
    quaternion = _canonical_quaternion(value)
    x, y, z, w = (quaternion[axis] for axis in ("x", "y", "z", "w"))
    return [
        _finite(1 - 2 * (y * y + z * z)), _finite(2 * (x * y - z * w)), _finite(2 * (x * z + y * w)),
        _finite(2 * (x * y + z * w)), _finite(1 - 2 * (x * x + z * z)), _finite(2 * (y * z - x * w)),
        _finite(2 * (x * z - y * w)), _finite(2 * (y * z + x * w)), _finite(1 - 2 * (x * x + y * y)),
    ]


def _quaternion_from_basis(matrix: Sequence[float]) -> Dict[str, float]:
    trace = matrix[0] + matrix[4] + matrix[8]
    if trace > 0:
        scale = math.sqrt(trace + 1) * 2
        value = {"w": 0.25 * scale, "x": (matrix[7] - matrix[5]) / scale, "y": (matrix[2] - matrix[6]) / scale, "z": (matrix[3] - matrix[1]) / scale}
    elif matrix[0] > matrix[4] and matrix[0] > matrix[8]:
        scale = math.sqrt(1 + matrix[0] - matrix[4] - matrix[8]) * 2
        value = {"w": (matrix[7] - matrix[5]) / scale, "x": 0.25 * scale, "y": (matrix[1] + matrix[3]) / scale, "z": (matrix[2] + matrix[6]) / scale}
    elif matrix[4] > matrix[8]:
        scale = math.sqrt(1 + matrix[4] - matrix[0] - matrix[8]) * 2
        value = {"w": (matrix[2] - matrix[6]) / scale, "x": (matrix[1] + matrix[3]) / scale, "y": 0.25 * scale, "z": (matrix[5] + matrix[7]) / scale}
    else:
        scale = math.sqrt(1 + matrix[8] - matrix[0] - matrix[4]) * 2
        value = {"w": (matrix[3] - matrix[1]) / scale, "x": (matrix[2] + matrix[6]) / scale, "y": (matrix[5] + matrix[7]) / scale, "z": 0.25 * scale}
    return _canonical_quaternion(value)


def _convert_rotation(value: Mapping[str, Any], basis: Sequence[float]) -> Dict[str, float]:
    return _quaternion_from_basis(_multiply_basis(_multiply_basis(basis, _quaternion_matrix(value)), _transpose_basis(basis)))


def source_point_to_imported_mesh_local(value: Mapping[str, Any]) -> Dict[str, float]:
    return _apply_basis(SOURCE_TO_IMPORTED_MESH_BASIS, value, 100)


def imported_mesh_local_to_semantic_world(value: Mapping[str, Any]) -> Dict[str, float]:
    return _apply_basis(IMPORTED_MESH_TO_SEMANTIC_ROOT_BASIS, value)


def source_point_to_unreal_semantic(value: Mapping[str, Any]) -> Dict[str, float]:
    return _apply_basis(NET_SOURCE_TO_UNREAL_SEMANTIC_BASIS, value, 100)


def source_rotation_to_imported_mesh_local(value: Mapping[str, Any]) -> Dict[str, float]:
    return _convert_rotation(value, SOURCE_TO_IMPORTED_MESH_BASIS)


def source_rotation_to_unreal_semantic(value: Mapping[str, Any]) -> Dict[str, float]:
    return _convert_rotation(value, NET_SOURCE_TO_UNREAL_SEMANTIC_BASIS)


def source_transform_to_imported_mesh_local(value: Mapping[str, Any]) -> Dict[str, Any]:
    return {
        "locationCm": source_point_to_imported_mesh_local(value["position"]),
        "rotation": source_rotation_to_imported_mesh_local(value["rotation"]),
        "scale": {"x": _finite(value["scale"]["x"]), "y": _finite(value["scale"]["z"]), "z": _finite(value["scale"]["y"])},
    }


def source_transform_to_unreal_semantic(value: Mapping[str, Any]) -> Dict[str, Any]:
    return {
        "locationCm": source_point_to_unreal_semantic(value["position"]),
        "rotation": source_rotation_to_unreal_semantic(value["rotation"]),
        "scale": {"x": _finite(value["scale"]["z"]), "y": _finite(value["scale"]["x"]), "z": _finite(value["scale"]["y"])},
    }


def _bounds_center(bounds: Mapping[str, Mapping[str, Any]]) -> Dict[str, float]:
    return {axis: _finite((bounds["minimum"][axis] + bounds["maximum"][axis]) / 2) for axis in ("x", "y", "z")}


def _bounds_extents(bounds: Mapping[str, Mapping[str, Any]]) -> Dict[str, float]:
    return {axis: _finite((bounds["maximum"][axis] - bounds["minimum"][axis]) / 2) for axis in ("x", "y", "z")}


def _transform_source_bounds(bounds: Mapping[str, Mapping[str, Any]], basis: Sequence[float]) -> Dict[str, Any]:
    corners = [
        _apply_basis(basis, {"x": x, "y": y, "z": z}, 100)
        for x in (bounds["minimum"]["x"], bounds["maximum"]["x"])
        for y in (bounds["minimum"]["y"], bounds["maximum"]["y"])
        for z in (bounds["minimum"]["z"], bounds["maximum"]["z"])
    ]
    return {
        "minimumCm": {axis: _finite(min(point[axis] for point in corners)) for axis in ("x", "y", "z")},
        "maximumCm": {axis: _finite(max(point[axis] for point in corners)) for axis in ("x", "y", "z")},
    }


def source_bounds_to_imported_mesh_local(bounds: Mapping[str, Mapping[str, Any]]) -> Dict[str, Any]:
    return _transform_source_bounds(bounds, SOURCE_TO_IMPORTED_MESH_BASIS)


def source_bounds_to_unreal_semantic(bounds: Mapping[str, Mapping[str, Any]]) -> Dict[str, Any]:
    return _transform_source_bounds(bounds, NET_SOURCE_TO_UNREAL_SEMANTIC_BASIS)


def _transform_unreal_bounds(bounds: Mapping[str, Mapping[str, Any]], transform: Mapping[str, Any]) -> Dict[str, Any]:
    rotation_matrix = _quaternion_matrix(transform["rotation"])
    corners = []
    for x in (bounds["minimumCm"]["x"], bounds["maximumCm"]["x"]):
        for y in (bounds["minimumCm"]["y"], bounds["maximumCm"]["y"]):
            for z in (bounds["minimumCm"]["z"], bounds["maximumCm"]["z"]):
                scaled = {"x": x * transform["scale"]["x"], "y": y * transform["scale"]["y"], "z": z * transform["scale"]["z"]}
                rotated = _apply_basis(rotation_matrix, scaled)
                corners.append({axis: _finite(rotated[axis] + transform["locationCm"][axis]) for axis in ("x", "y", "z")})
    return {
        "minimumCm": {axis: _finite(min(point[axis] for point in corners)) for axis in ("x", "y", "z")},
        "maximumCm": {axis: _finite(max(point[axis] for point in corners)) for axis in ("x", "y", "z")},
    }


def imported_mesh_bounds_to_semantic_world(bounds: Mapping[str, Mapping[str, Any]], root_location_cm: Mapping[str, Any]) -> Dict[str, Any]:
    corners = []
    for x in (bounds["minimumCm"]["x"], bounds["maximumCm"]["x"]):
        for y in (bounds["minimumCm"]["y"], bounds["maximumCm"]["y"]):
            for z in (bounds["minimumCm"]["z"], bounds["maximumCm"]["z"]):
                rotated = imported_mesh_local_to_semantic_world({"x": x, "y": y, "z": z})
                corners.append({axis: _finite(rotated[axis] + root_location_cm[axis]) for axis in ("x", "y", "z")})
    return {
        "minimumCm": {axis: _finite(min(point[axis] for point in corners)) for axis in ("x", "y", "z")},
        "maximumCm": {axis: _finite(max(point[axis] for point in corners)) for axis in ("x", "y", "z")},
    }


def _unreal_bounds_center(bounds: Mapping[str, Mapping[str, Any]]) -> Dict[str, float]:
    return {axis: _finite((bounds["minimumCm"][axis] + bounds["maximumCm"][axis]) / 2) for axis in ("x", "y", "z")}


def _unreal_bounds_extents(bounds: Mapping[str, Mapping[str, Any]]) -> Dict[str, float]:
    return {axis: _finite((bounds["maximumCm"][axis] - bounds["minimumCm"][axis]) / 2) for axis in ("x", "y", "z")}


def _within_tolerance(left: Any, right: Any, tolerance: float) -> bool:
    if isinstance(left, bool) or isinstance(right, bool):
        return type(left) is type(right) and left == right
    if isinstance(left, (int, float)) and isinstance(right, (int, float)):
        return abs(float(left) - float(right)) <= tolerance
    if isinstance(left, dict) and isinstance(right, dict):
        return set(left) == set(right) and all(_within_tolerance(left[key], right[key], tolerance) for key in left)
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(_within_tolerance(actual, expected, tolerance) for actual, expected in zip(left, right))
    return left == right


def _aggregate_bounds(parts: Sequence[Mapping[str, Any]]) -> Dict[str, Any]:
    if not parts:
        _parity_fail("$/assets", "Assembly source contains no parts")
    return {
        "minimum": {axis: _finite(min(part["expectedSourceWorldBounds"]["minimum"][axis] for part in parts)) for axis in ("x", "y", "z")},
        "maximum": {axis: _finite(max(part["expectedSourceWorldBounds"]["maximum"][axis] for part in parts)) for axis in ("x", "y", "z")},
    }


def _socket_target(parts: Sequence[str], name: str) -> str:
    key = name.lower()
    if "grip" in key:
        preferences = ("grip", "haft", "handle")
    elif "impact" in key or "edge" in key:
        preferences = ("cutting", "bevel", "head", "stone")
    elif "placement" in key or "effect" in key:
        preferences = ("base", "core", "support")
    elif "support" in key:
        preferences = ("brace", "support", "frame", "deck")
    else:
        preferences = ("deck", "brace", "base", "frame")
    return next((part for part in parts if any(token in part.lower() for token in preferences)), parts[0])


def _collider_target(parts: Sequence[str], collider: Mapping[str, Any]) -> str:
    key = "%s %s" % (collider["name"], collider["role"])
    key = key.lower()
    if "haft" in key or "support" in key:
        preferences = ("haft", "support")
    elif "head" in key or "impact" in key:
        preferences = ("head", "stone")
    elif "base" in key or "foundation" in key:
        preferences = ("base", "frame", "platform", "deck")
    elif "post" in key:
        preferences = ("post",)
    else:
        preferences = ()
    return next((part for part in parts if any(token in part.lower() for token in preferences)), parts[0])


def _collider_translation(collider: Mapping[str, Any], parts: Sequence[str]) -> Dict[str, Any]:
    shape = collider["type"] if collider["type"] in ("box", "capsule", "cylinder") else None
    if shape is None:
        _parity_fail("$/assets/colliders", "Source collider type is unsupported: %s" % collider["type"])
    collision_enabled = re.search(r"effect|visual|emissive", collider["role"], re.I) is None
    return {
        "name": collider["name"],
        "role": collider["role"],
        "targetPartName": _collider_target(parts, collider),
        "shape": shape,
        "transform": source_transform_to_imported_mesh_local(collider),
        "dimensionsCm": source_point_to_imported_mesh_local(collider["dimensions"]),
        "collisionEnabled": collision_enabled,
        "implementation": "excluded" if not collision_enabled else "transform-aware-8-box-cylinder" if shape == "cylinder" else shape,
    }


def _unique_ordered(values: Sequence[str]) -> List[str]:
    result = []
    for value in values:
        if value not in result:
            result.append(value)
    return result


def _imported_asset_name_candidates(
    production_material_id: str,
    material_instance_id: str,
    semantic_channel: str,
    source_package_texture_path: str,
) -> List[str]:
    stem = re.sub(r"\.[^.]+$", "", source_package_texture_path.split("/")[-1])
    names = [
        stem,
        "%s_%s" % (production_material_id, semantic_channel),
        "%s_%s" % (material_instance_id, semantic_channel),
    ]
    return _unique_ordered(names + [_sanitize_unreal_name(name) for name in names])


def _interchange_material_asset_names(materials: Sequence[Mapping[str, Any]]) -> List[str]:
    """Mirror Interchange's deterministic material collision suffixes.

    A source name that already ends in a digit is kept when it is free.  Only
    an actual case-insensitive collision receives the first free numeric suffix
    appended to its complete base name.
    """

    used: set[str] = set()
    result: List[str] = []
    for material in materials:
        base = str(material["materialName"])
        candidate = base
        suffix = 1
        while candidate.casefold() in used:
            candidate = "%s%d" % (base, suffix)
            suffix += 1
        used.add(candidate.casefold())
        result.append(candidate)
    return result


def _imported_source_inventory(
    audit: Mapping[str, Any],
    production_materials: Sequence[Mapping[str, Any]],
) -> Dict[str, Any]:
    material_asset_names = _interchange_material_asset_names(audit["materials"])
    materials = [
        {
            **copy.deepcopy(material),
            "assetName": material_asset_names[index],
            "assetClass": "Material",
        }
        for index, material in enumerate(audit["materials"])
    ]
    production_by_id = {str(material["id"]): material for material in production_materials}
    texture_groups = []
    for texture in audit["embeddedTextures"]:
        material_instance_id = str(texture["materialInstanceId"])
        production_material = production_by_id.get(material_instance_id)
        if production_material is None:
            _parity_fail(
                "$/assets/lods/importedSourceInventory/textureCandidateGroups",
                "GLB texture relationship has no production material: %s" % material_instance_id,
            )
        semantic_channel = str(texture["semanticChannel"])
        source_path = str(texture["sourcePackageTexturePath"])
        texture_groups.append({
            "imageIndex": texture["imageIndex"],
            "textureIndex": texture["textureIndex"],
            "gltfMaterialIndex": texture["materialIndex"],
            "materialInstanceId": material_instance_id,
            "semanticChannel": semantic_channel,
            "sourcePackageTexturePath": source_path,
            "assetClass": "Texture2D",
            "acceptedAssetNameCandidates": _imported_asset_name_candidates(
                str(production_material["id"]),
                material_instance_id,
                semantic_channel,
                source_path,
            ),
        })
    return {
        "meshes": [
            {
                "sourceNodeIndex": part["nodeIndex"],
                "sourceMeshIndex": part["meshIndex"],
                "assetName": part["nodeName"],
                "assetClass": "StaticMesh",
            }
            for part in audit["parts"]
        ],
        "materials": materials,
        "textureCandidateGroups": texture_groups,
    }


def compare_imported_source_inventory(
    planned_inventory: Mapping[str, Any],
    actual_assets: Sequence[Mapping[str, Any]],
) -> List[Dict[str, str]]:
    """Compare one imported LOD folder without importing Unreal.

    Fixed mesh/material names require one exact class match.  Each texture
    relationship permits several deterministic importer names but requires
    exactly one Texture2D.  Every actual record must be consumed by exactly one
    planned relationship; arbitrary paths and wrong classes fail closed.
    """

    differences: List[Dict[str, str]] = []
    actual = [
        {"assetName": str(item.get("assetName", "")), "assetClass": str(item.get("assetClass", ""))}
        for item in actual_assets
    ]
    allowed_classes: Dict[str, set[str]] = {}
    consumed: Dict[int, List[str]] = {}

    def allow(name: str, asset_class: str) -> None:
        allowed_classes.setdefault(name, set()).add(asset_class)

    def fixed(kind: str, planned: Mapping[str, Any]) -> None:
        name = str(planned["assetName"])
        asset_class = str(planned["assetClass"])
        allow(name, asset_class)
        matches = [
            index for index, item in enumerate(actual)
            if item["assetName"] == name and item["assetClass"] == asset_class
        ]
        label = "%s:%s" % (kind, name)
        if not matches:
            differences.append({
                "code": "MISSING_IMPORTED_SOURCE_%s" % kind.upper(),
                "assetName": name,
                "detail": "Missing planned %s %s (%s)" % (kind, name, asset_class),
            })
        elif len(matches) > 1:
            differences.append({
                "code": "AMBIGUOUS_IMPORTED_SOURCE_%s" % kind.upper(),
                "assetName": name,
                "detail": "Planned %s %s matched %d records" % (kind, name, len(matches)),
            })
        for index in matches:
            consumed.setdefault(index, []).append(label)

    for mesh in planned_inventory["meshes"]:
        fixed("mesh", mesh)
    for material in planned_inventory["materials"]:
        fixed("material", material)

    for group_index, group in enumerate(planned_inventory["textureCandidateGroups"]):
        candidates = [str(name) for name in group["acceptedAssetNameCandidates"]]
        asset_class = str(group["assetClass"])
        for name in candidates:
            allow(name, asset_class)
        matches = [
            index for index, item in enumerate(actual)
            if item["assetName"] in candidates and item["assetClass"] == asset_class
        ]
        relationship = "%s/%s" % (group["materialInstanceId"], group["semanticChannel"])
        if not matches:
            differences.append({
                "code": "MISSING_IMPORTED_SOURCE_TEXTURE",
                "assetName": relationship,
                "detail": "Texture relationship %s has no Texture2D candidate" % relationship,
            })
        elif len(matches) > 1:
            differences.append({
                "code": "AMBIGUOUS_IMPORTED_SOURCE_TEXTURE",
                "assetName": relationship,
                "detail": "Texture relationship %s matched %d candidates" % (relationship, len(matches)),
            })
        for index in matches:
            consumed.setdefault(index, []).append("texture-group:%d:%s" % (group_index, relationship))

    for index, relationships in consumed.items():
        if len(relationships) > 1:
            item = actual[index]
            differences.append({
                "code": "AMBIGUOUS_IMPORTED_SOURCE_ASSET",
                "assetName": item["assetName"],
                "detail": "%s (%s) satisfies multiple planned relationships: %s"
                % (item["assetName"], item["assetClass"], ", ".join(relationships)),
            })

    for index, item in enumerate(actual):
        allowed = allowed_classes.get(item["assetName"])
        if allowed is not None and item["assetClass"] not in allowed:
            differences.append({
                "code": "WRONG_IMPORTED_SOURCE_CLASS",
                "assetName": item["assetName"],
                "detail": "%s has class %s; expected %s"
                % (item["assetName"], item["assetClass"], ", ".join(sorted(allowed))),
            })
        elif index not in consumed:
            differences.append({
                "code": "EXTRA_IMPORTED_SOURCE_ASSET",
                "assetName": item["assetName"],
                "detail": "Unexpected imported source record %s (%s)" % (item["assetName"], item["assetClass"]),
            })
    return differences


def _texture_translation(material: Mapping[str, Any], material_instance_id: str, channel: Mapping[str, Any], source_import_destination: str, destination_root: str) -> Dict[str, Any]:
    imported_names = _imported_asset_name_candidates(material["id"], material_instance_id, channel["channel"], channel["path"])
    native_required = channel["channel"] not in ("roughness", "metallic")
    result = {
        "materialInstanceId": material_instance_id,
        "canonicalChannel": channel["channel"],
        "nativeChannel": channel["channel"],
        "nativeRequired": native_required,
        "channelDisposition": "native-import-required" if native_required else "canonical-package-only",
        "packagePath": channel["path"],
        "checksum": channel["checksum"],
        "sourceImportDestination": source_import_destination,
        "importedAssetNameCandidates": imported_names,
        "nativeDestination": "%s/Textures/T_%s_%s" % (destination_root, _sanitize_unreal_name(material_instance_id), _sanitize_unreal_name(channel["channel"])) if native_required else None,
        "expectedTextureSetId": material["id"],
        "width": channel["width"],
        "height": channel["height"],
        "bitDepth": channel["bitDepth"],
        "srgb": channel["channel"] in ("base-color", "emissive"),
        "compression": "normal-map" if channel["channel"] == "normal" else "masks" if channel["channel"] in ("metallic", "roughness", "ambient-occlusion", "metallic-roughness") else "default",
        "samplerType": "normal" if channel["channel"] == "normal" else "color" if channel["channel"] in ("base-color", "emissive") else "masks",
        "greenChannel": "flip-for-directx" if channel["channel"] == "normal" else "unchanged",
        "sourceMaterialProperty": channel["channel"],
    }
    if channel["channel"] == "metallic-roughness":
        result["packedChannels"] = {"red": "unused", "green": "roughness", "blue": "metallic"}
    return result


def _expected_plan_from_package(
    manifest: Mapping[str, Any],
    recipe: Mapping[str, Any],
    read_bytes: Callable[[str], bytes],
    conflict_policy: str,
) -> Dict[str, Any]:
    family = recipe.get("spec", {}).get("family", {}) if isinstance(recipe, dict) else {}
    candidate = recipe.get("selectedCandidate", {}) if isinstance(recipe, dict) else {}
    if (
        family.get("familyId") != manifest["familyId"]
        or family.get("familySlug") != manifest["familySlug"]
        or candidate.get("id") != manifest["candidateId"]
        or candidate.get("familyId") != manifest["familyId"]
        or candidate.get("seed") != manifest["candidateSeed"]
    ):
        _parity_fail("$/source/recipe", "Recipe family or candidate differs from the authoritative manifest")

    family_name = _sanitize_unreal_name(manifest["familySlug"])
    build_name = _sanitize_unreal_name(manifest["buildId"])
    destination_root = "/Game/AssetForgeImports/%s/%s" % (family_name, build_name)
    assets = []
    parsed_by_variant: List[List[Dict[str, Mapping[str, Any]]]] = []
    for asset_index, variant in enumerate(manifest["variants"]):
        if [lod["level"] for lod in variant["lods"]] != [0, 1, 2]:
            _parity_fail("$/assets", "Manifest variant LOD order is not LOD0, LOD1, LOD2")
        if variant["selection"]["assetState"] != variant["assetState"]:
            _parity_fail("$/assets", "Manifest variant state differs from its selection")
        variant_materials = [material for material in manifest["materials"] if material["id"] in variant["materialIds"]]
        parsed_lods = []
        audited_lods = []
        for lod in variant["lods"]:
            glb_bytes = read_bytes(lod["path"])
            if sha256_bytes(glb_bytes) != lod["checksum"]:
                _parity_fail("$/assets/lods", "Manifest GLB checksum differs from package bytes: %s" % lod["path"])
            audit = _audit_glb_parts(glb_bytes, variant_materials if "embeddedTextures" in lod and "texelDensity" in lod else ())
            if stable_json(audit["identity"]) != stable_json(lod["identity"]):
                _parity_fail("$/assets/lods", "GLB identity differs from the authoritative manifest: %s" % lod["path"])
            if stable_json(audit["metrics"]) != stable_json(lod["metrics"]):
                _parity_fail("$/assets/lods", "GLB geometry metrics differ from the authoritative manifest: %s" % lod["path"])
            if "embeddedTextures" in lod and stable_json(audit["embeddedTextures"]) != stable_json(lod["embeddedTextures"]):
                _parity_fail("$/assets/lods", "GLB embedded texture audit differs from the authoritative manifest: %s" % lod["path"])
            if "texelDensity" in lod and stable_json(audit["texelDensity"]) != stable_json(lod["texelDensity"]):
                _parity_fail("$/assets/lods", "GLB texel-density audit differs from the authoritative manifest: %s" % lod["path"])
            if audit["assetState"] != variant["assetState"]:
                _parity_fail("$/assets/lods", "GLB asset state differs from the authoritative manifest: %s" % lod["path"])
            part_map = {}
            for part in audit["parts"]:
                if part["nodeName"] in part_map:
                    _parity_fail("$/assets/lods", "GLB repeats a part identity: %s" % part["nodeName"])
                part_map[part["nodeName"]] = part
            parsed_lods.append(part_map)
            audited_lods.append(audit)
        parsed_by_variant.append(parsed_lods)

        identity = "%s_%s" % (_sanitize_unreal_name(variant["variantKey"]), _sanitize_unreal_name(variant["assetState"]))
        placement_id = "AF_%s_%s_%s" % (family_name, build_name, identity)
        placement_transform = {
            "locationCm": {"x": _finite(asset_index * 300), "y": 0, "z": 0},
            "rotation": copy.deepcopy(ROOT_SEMANTIC_ROTATION),
            "scale": {"x": 1, "y": 1, "z": 1},
        }
        bindings = variant["lods"][0]["identity"]["meshMaterialBindings"]
        if not bindings:
            _parity_fail("$/assets", "LOD0 contains no root part")
        root_part_name = bindings[0]["meshName"]
        for binding in bindings:
            if binding["meshName"] not in parsed_lods[0]:
                _parity_fail("$/assets", "LOD0 is missing a manifest part: %s" % binding["meshName"])
        parts = []
        for part_index, binding in enumerate(bindings):
            source_lod0 = parsed_lods[0][binding["meshName"]]
            lod_sources = []
            for level in (0, 1, 2):
                source_lod = level
                while source_lod > 0 and binding["meshName"] not in parsed_lods[source_lod]:
                    source_lod -= 1
                metric = parsed_lods[source_lod].get(binding["meshName"])
                if metric is None:
                    _parity_fail("$/assets", "LOD0 is missing required part: %s" % binding["meshName"])
                lod_sources.append({
                    "level": level,
                    "sourceLod": source_lod,
                    "triangleCount": metric["triangleCount"],
                    "sourceVertexCount": metric["vertexCount"],
                    "sourceGeometryChecksum": metric["geometryChecksum"],
                    "sourceTransformChecksum": metric["transformChecksum"],
                    "fallback": source_lod != level,
                    "sourceMeshName": metric["nodeName"],
                    "sourceNodeIndex": metric["nodeIndex"],
                    "sourceMeshIndex": metric["meshIndex"],
                    "sourceParentNodeIndex": metric["parentNodeIndex"],
                    "sourceParentNodeName": metric["parentNodeName"],
                    "sourceNodeTransform": copy.deepcopy(metric["sourceNodeTransform"]),
                    "sourceWorldTransform": copy.deepcopy(metric["sourceWorldTransform"]),
                    "sourceLocalBounds": copy.deepcopy(metric["sourceLocalBounds"]),
                    "expectedSourceWorldBounds": copy.deepcopy(metric["expectedSourceWorldBounds"]),
                    "expectedImportedMeshBounds": source_bounds_to_imported_mesh_local(metric["expectedSourceWorldBounds"]),
                    "sourceMaterialBindings": copy.deepcopy(metric["materialBindings"]),
                })
            parts.append({
                "name": binding["meshName"],
                "destination": "%s/Meshes/SM_%s_%s" % (destination_root, identity, _sanitize_unreal_name(binding["meshName"])),
                "actorLabel": placement_id if part_index == 0 else "%s__%s" % (placement_id, _sanitize_unreal_name(binding["meshName"])),
                "relationship": "root" if part_index == 0 else "child",
                "parentActorLabel": None if part_index == 0 else placement_id,
                "transformDisposition": "baked-into-imported-mesh",
                "sourceNodeTransform": copy.deepcopy(source_lod0["sourceNodeTransform"]),
                "sourceWorldTransform": copy.deepcopy(source_lod0["sourceWorldTransform"]),
                "sourceLocalBounds": copy.deepcopy(source_lod0["sourceLocalBounds"]),
                "expectedSourceWorldBounds": copy.deepcopy(source_lod0["expectedSourceWorldBounds"]),
                "expectedImportedMeshBounds": source_bounds_to_imported_mesh_local(source_lod0["expectedSourceWorldBounds"]),
                "expectedSemanticWorldBounds": imported_mesh_bounds_to_semantic_world(source_bounds_to_imported_mesh_local(source_lod0["expectedSourceWorldBounds"]), placement_transform["locationCm"]),
                "actorLocalTransform": copy.deepcopy(_IDENTITY_TRANSFORM),
                "transformChecksum": source_lod0["transformChecksum"],
                "materialInstanceIds": list(binding["materialNames"]),
                "lodSources": lod_sources,
            })
        source_parts = [parsed_lods[0][binding["meshName"]] for binding in bindings]
        source_aggregate_bounds = _aggregate_bounds(source_parts)
        material_ids = sorted({material_id for part in parts for material_id in part["materialInstanceIds"]})
        part_names = [part["name"] for part in parts]
        assets.append({
            "id": variant["id"],
            "variantKey": variant["variantKey"],
            "selection": copy.deepcopy(variant["selection"]),
            "assetState": variant["assetState"],
            "placementId": placement_id,
            "nativeRepresentation": "attached-actor-assembly",
            "assemblyRoot": {
                "rootId": placement_id + "_Root",
                "actorLabel": placement_id,
                "actorClass": "StaticMeshActor",
                "levelPath": "/Game/AssetForgeAcceptance",
                "rootPartName": root_part_name,
                "placementTransform": placement_transform,
                "meshLocalTransformDisposition": "baked-into-imported-mesh",
                "rootSemanticCorrection": copy.deepcopy(ROOT_SEMANTIC_CORRECTION),
                "finalSemanticForwardVector": {"x": 1, "y": 0, "z": 0},
                "finalSemanticUpVector": {"x": 0, "y": 0, "z": 1},
                "finalSemanticLeftVector": {"x": 0, "y": -1, "z": 0},
                "childPolicy": "attach-keep-relative-destroy-children-before-root",
            },
            "assemblyValidation": {
                "meshLocalTransformDisposition": "baked-into-imported-mesh",
                "sourceAggregateBounds": source_aggregate_bounds,
                "expectedImportedMeshAggregateBounds": source_bounds_to_imported_mesh_local(source_aggregate_bounds),
                "expectedSemanticWorldAggregateBounds": imported_mesh_bounds_to_semantic_world(source_bounds_to_imported_mesh_local(source_aggregate_bounds), placement_transform["locationCm"]),
                "parts": [
                    {
                        "partName": part["nodeName"],
                        "sourceCenterMeters": _bounds_center(part["expectedSourceWorldBounds"]),
                        "sourceExtentsMeters": _bounds_extents(part["expectedSourceWorldBounds"]),
                        "expectedImportedMeshCenterCm": _unreal_bounds_center(source_bounds_to_imported_mesh_local(part["expectedSourceWorldBounds"])),
                        "expectedImportedMeshExtentsCm": _unreal_bounds_extents(source_bounds_to_imported_mesh_local(part["expectedSourceWorldBounds"])),
                        "expectedSemanticWorldCenterCm": _unreal_bounds_center(imported_mesh_bounds_to_semantic_world(source_bounds_to_imported_mesh_local(part["expectedSourceWorldBounds"]), placement_transform["locationCm"])),
                        "expectedSemanticWorldExtentsCm": _unreal_bounds_extents(imported_mesh_bounds_to_semantic_world(source_bounds_to_imported_mesh_local(part["expectedSourceWorldBounds"]), placement_transform["locationCm"])),
                    }
                    for part in source_parts
                ],
                "sourceToNativeToleranceCm": 0.1,
            },
            "pivotPolicy": variant["lods"][0]["identity"]["rootMetadata"]["pivotPolicy"],
            "materialInstanceIds": material_ids,
            "parts": parts,
            "lods": [
                {
                    "level": lod["level"],
                    "packagePath": lod["path"],
                    "checksum": lod["checksum"],
                    "importDestination": "%s/Sources/%s/LOD%d" % (destination_root, identity, lod["level"]),
                    "sourceTriangleCount": lod["metrics"]["triangleCount"],
                    "sourceVertexCount": lod["metrics"]["vertexCount"],
                    "nativeAssembledTriangleCount": sum(part["lodSources"][level]["triangleCount"] for part in parts),
                    "sourceAssembledVertexCount": sum(part["lodSources"][level]["sourceVertexCount"] for part in parts),
                    "screenSize": _finite(lod["transitionGuidance"]["maximum"]),
                    "importedSourceInventory": _imported_source_inventory(audited_lods[level], variant_materials),
                }
                for level, lod in enumerate(variant["lods"])
            ],
            "sockets": [
                {"name": socket["name"], "anchorPartName": _socket_target(part_names, socket["name"]), "managementTag": "AssetForgeManagedV1", "transform": source_transform_to_imported_mesh_local(socket["transform"])}
                for socket in variant["lods"][0]["identity"]["sockets"]
            ],
            "colliders": [_collider_translation(collider, part_names) for collider in variant["lods"][0]["identity"]["colliders"]],
        })

    source_material_names = sorted({material_id for asset in assets for part in asset["parts"] for material_id in part["materialInstanceIds"]})
    materials = []
    manifest_materials = manifest["materials"]
    for source_material_name in source_material_names:
        candidates = [material for material in manifest_materials if source_material_name == material["id"] or source_material_name.startswith(material["id"] + "-")]
        candidates.sort(key=lambda material: -len(material["id"]))
        if not candidates:
            _parity_fail("$/materials", "Source material has no declared texture set: %s" % source_material_name)
        material = candidates[0]
        source_asset = next((asset for asset in assets if any(source_material_name in part["materialInstanceIds"] for part in asset["parts"])), None)
        if source_asset is None:
            _parity_fail("$/materials", "Source material has no source asset: %s" % source_material_name)
        source_import_destination = source_asset["lods"][0]["importDestination"]
        emissive = any(channel["channel"] == "emissive" for channel in material["channels"])
        materials.append({
            "materialInstanceId": source_material_name,
            "sourceMaterialName": source_material_name,
            "textureSetId": material["id"],
            "sourceAssetId": source_asset["id"],
            "sourceLodLevel": 0,
            "sourceImportDestination": source_import_destination,
            "parentDestination": "%s/Materials/M_%s" % (destination_root, _sanitize_unreal_name(source_material_name)),
            "destination": "%s/Materials/MI_%s" % (destination_root, _sanitize_unreal_name(source_material_name)),
            "bindingStrategy": "native-package-texture-parent-material-instance",
            "channels": [_texture_translation(material, source_material_name, channel, source_import_destination, destination_root) for channel in material["channels"]],
            "emissive": {"enabled": emissive, "outputMultiplier": 1 if emissive else 0, "sourceMaterialProperty": "emissive"},
        })

    package_entries: Dict[str, Dict[str, str]] = {}

    def add_entry(path: str, role: str, expected_checksum: Optional[str] = None) -> None:
        safe_package_path(path)
        checksum = sha256_bytes(read_bytes(path))
        if expected_checksum is not None and checksum != expected_checksum:
            _parity_fail("$/packageEntries", "Package payload checksum differs: %s" % path)
        previous = package_entries.get(path)
        entry = {"path": path, "checksum": checksum, "role": role}
        if previous is not None and previous != entry:
            _parity_fail("$/packageEntries", "Package path has conflicting derived roles or checksums: %s" % path)
        package_entries[path] = entry

    add_entry("manifest.json", "manifest")
    add_entry("recipe.json", "recipe")
    for path in CONTRACT_PACKAGE_PATHS.values():
        add_entry(path, "contract-schema")
    for material in materials:
        for channel in material["channels"]:
            add_entry(channel["packagePath"], "texture", channel["checksum"])
    for asset in assets:
        for lod in asset["lods"]:
            add_entry(lod["packagePath"], "lod-source", lod["checksum"])

    manifest_bytes = read_bytes("manifest.json")
    recipe_bytes = read_bytes("recipe.json")
    plan = {
        "schemaVersion": PLAN_SCHEMA_VERSION,
        "adapterVersion": ADAPTER_VERSION,
        "engineProfile": "5.3",
        "source": {
            "manifestVersion": manifest["schemaVersion"],
            "manifestContractVersion": manifest["manifestContractVersion"],
            "manifestPath": "manifest.json",
            "manifestChecksum": sha256_bytes(manifest_bytes),
            "recipePath": "recipe.json",
            "recipeFileChecksum": sha256_bytes(recipe_bytes),
            "recipeChecksum": manifest["recipeChecksum"],
            "familyId": manifest["familyId"],
            "familySlug": manifest["familySlug"],
            "candidateId": manifest["candidateId"],
            "candidateSeed": manifest["candidateSeed"],
            "buildId": manifest["buildId"],
            "targetProfile": manifest["targetProfile"],
            "technicalEligibility": "passed",
            "approvalStatus": "eligible-for-review",
            "packageDisposition": "ordinary-review",
            "visualEvidenceProvider": "asset-forge-browser-evidence",
            "familyBoardProviderClassification": "production-webgl",
            "familyBoardProvider": "browser-family-board-webgl",
            "renderRuntime": manifest["renderEnvironment"]["runtime"],
        },
        "integrity": {"algorithm": "sha256", "planChecksum": "0" * 64, "checksumScope": "stable-json-with-empty-plan-checksum"},
        "destinationRoot": destination_root,
        "managedActorPrefix": "AF_%s_%s_" % (family_name, build_name),
        "conflictPolicy": conflict_policy,
        "allowedConflictPolicies": ["fail", "verified-reuse", "deterministic-replacement"],
        "requiredCapabilities": list(REQUIRED_CAPABILITIES),
        "coordinateSystem": copy.deepcopy(COORDINATE_SYSTEM),
        "packageEntries": [package_entries[path] for path in sorted(package_entries)],
        "materials": materials,
        "assets": assets,
        "execution": {
            "environment": "already-running-interactive-editor",
            "orderedStages": list(ORDERED_STAGES),
            "recoverablePartialFailure": True,
            "requestSchema": REQUEST_SCHEMA,
            "resultSchema": RESULT_SCHEMA,
            "unsupportedCommandletDisposition": "unsupported-execution",
        },
    }
    plan["integrity"]["planChecksum"] = plan_checksum(plan)
    return plan


def validate_plan_package_source_parity(
    plan: Any,
    manifest: Any,
    recipe: Any,
    read_bytes: Callable[[str], bytes],
    registry: Mapping[str, Mapping[str, Any]],
) -> Dict[str, Any]:
    """Require the executable plan to equal one canonical package derivation.

    This function is intentionally pure: ``read_bytes`` is the only package
    boundary and importing this module never imports ``unreal``.  Both the
    repository verifier and the runtime adapter invoke it before an import task
    is constructed.
    """

    validate_manifest_v3(manifest, registry)
    validate_plan(plan, registry)
    try:
        packaged_manifest = json.loads(read_bytes("manifest.json").decode("utf-8"))
        packaged_recipe = json.loads(read_bytes("recipe.json").decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        _parity_fail("$/source", "Packaged manifest or recipe JSON is invalid: %s" % error)
    if stable_json(packaged_manifest) != stable_json(manifest) or stable_json(packaged_recipe) != stable_json(recipe):
        _parity_fail("$/source", "Caller documents differ from authoritative package bytes")
    expected = _expected_plan_from_package(manifest, recipe, read_bytes, plan["conflictPolicy"])
    if stable_json(expected) != stable_json(plan):
        _parity_fail("$/", "Executable plan differs from the canonical manifest, recipe, material, and GLB derivation")
    return plan


def _json_pointer(document: Any, fragment: str) -> Any:
    if fragment in ("", "#"):
        return document
    pointer = fragment[1:] if fragment.startswith("#") else fragment
    if not pointer.startswith("/"):
        _fail("schema", "UNSUPPORTED_REFERENCE", "$", "Only JSON Pointer schema fragments are supported")
    current = document
    for raw in pointer[1:].split("/"):
        token = raw.replace("~1", "/").replace("~0", "~")
        if isinstance(current, list):
            current = current[int(token)]
        else:
            current = current[token]
    return current


def _resolve_ref(
    reference: str,
    current_document: Mapping[str, Any],
    registry: Mapping[str, Mapping[str, Any]],
) -> Tuple[Mapping[str, Any], Mapping[str, Any]]:
    base, separator, fragment = reference.partition("#")
    if base:
        if base not in registry:
            _fail("schema", "UNKNOWN_SCHEMA_REFERENCE", "$", "Unknown schema reference: %s" % base)
        document = registry[base]
    else:
        document = current_document
    resolved = _json_pointer(document, ("#" + fragment) if separator else "#")
    if not isinstance(resolved, dict):
        _fail("schema", "INVALID_SCHEMA_REFERENCE", "$", "Schema reference is not an object: %s" % reference)
    return resolved, document


def _schema_matches(
    schema: Any,
    instance: Any,
    path: str,
    current_document: Mapping[str, Any],
    registry: Mapping[str, Mapping[str, Any]],
) -> bool:
    try:
        _validate_schema(schema, instance, path, current_document, registry)
        return True
    except ContractViolation:
        return False


def _type_matches(expected: str, instance: Any) -> bool:
    if expected == "null":
        return instance is None
    if expected == "boolean":
        return isinstance(instance, bool)
    if expected == "object":
        return isinstance(instance, dict)
    if expected == "array":
        return isinstance(instance, list)
    if expected == "string":
        return isinstance(instance, str)
    if expected == "integer":
        return isinstance(instance, int) and not isinstance(instance, bool)
    if expected == "number":
        return isinstance(instance, (int, float)) and not isinstance(instance, bool) and math.isfinite(float(instance))
    return False


def _validate_format(name: str, value: str, path: str) -> None:
    if name != "date-time":
        _fail("schema", "UNSUPPORTED_FORMAT", path, "Unsupported JSON Schema format: %s" % name)
    try:
        normalized = value[:-1] + "+00:00" if value.endswith("Z") else value
        parsed = _datetime.datetime.fromisoformat(normalized)
        if parsed.tzinfo is None or "T" not in value:
            raise ValueError("timezone required")
    except ValueError:
        _fail("schema", "FORMAT", path, "Value is not an RFC 3339 date-time")


def _validate_schema(
    schema: Any,
    instance: Any,
    path: str,
    current_document: Mapping[str, Any],
    registry: Mapping[str, Mapping[str, Any]],
) -> None:
    if schema is True:
        return
    if schema is False:
        _fail("schema", "FALSE_SCHEMA", path, "Value is forbidden by schema")
    if not isinstance(schema, dict):
        _fail("schema", "INVALID_SCHEMA", path, "Schema node is not an object or boolean")

    if "$ref" in schema:
        resolved, document = _resolve_ref(schema["$ref"], current_document, registry)
        _validate_schema(resolved, instance, path, document, registry)

    for item in schema.get("allOf", []):
        _validate_schema(item, instance, path, current_document, registry)
    if "anyOf" in schema:
        if not any(_schema_matches(item, instance, path, current_document, registry) for item in schema["anyOf"]):
            _fail("schema", "ANY_OF", path, "Value does not match any allowed schema")
    if "oneOf" in schema:
        matches = sum(1 for item in schema["oneOf"] if _schema_matches(item, instance, path, current_document, registry))
        if matches != 1:
            _fail("schema", "ONE_OF", path, "Value must match exactly one allowed schema")
    if "not" in schema and _schema_matches(schema["not"], instance, path, current_document, registry):
        _fail("schema", "NOT", path, "Value matches a forbidden schema")
    if "if" in schema:
        branch = schema.get("then") if _schema_matches(schema["if"], instance, path, current_document, registry) else schema.get("else")
        if branch is not None:
            _validate_schema(branch, instance, path, current_document, registry)

    if "type" in schema:
        allowed = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        if not any(_type_matches(expected, instance) for expected in allowed):
            _fail("schema", "TYPE", path, "Value has the wrong JSON type")
    if "const" in schema and not _json_equal(instance, schema["const"]):
        _fail("schema", "CONST", path, "Value differs from the required constant")
    if "enum" in schema and not any(_json_equal(instance, option) for option in schema["enum"]):
        _fail("schema", "ENUM", path, "Value is outside the allowed enumeration")

    if isinstance(instance, dict):
        required = schema.get("required", [])
        for key in required:
            if key not in instance:
                _fail("schema", "REQUIRED", path, "Required property is missing: %s" % key)
        properties = schema.get("properties", {})
        for key, value in instance.items():
            child_path = "%s/%s" % (path, str(key).replace("~", "~0").replace("/", "~1"))
            if key in properties:
                _validate_schema(properties[key], value, child_path, current_document, registry)
            elif schema.get("additionalProperties") is False:
                _fail("schema", "UNKNOWN_FIELD", child_path, "Unknown property is forbidden")
            elif isinstance(schema.get("additionalProperties"), dict):
                _validate_schema(schema["additionalProperties"], value, child_path, current_document, registry)
        for key, dependencies in schema.get("dependentRequired", {}).items():
            if key in instance:
                for dependent in dependencies:
                    if dependent not in instance:
                        _fail("schema", "DEPENDENT_REQUIRED", path, "%s requires %s" % (key, dependent))
        if "minProperties" in schema and len(instance) < schema["minProperties"]:
            _fail("schema", "MIN_PROPERTIES", path, "Object has too few properties")
        if "maxProperties" in schema and len(instance) > schema["maxProperties"]:
            _fail("schema", "MAX_PROPERTIES", path, "Object has too many properties")

    if isinstance(instance, list):
        if len(instance) < schema.get("minItems", 0):
            _fail("schema", "MIN_ITEMS", path, "Array has too few items")
        if "maxItems" in schema and len(instance) > schema["maxItems"]:
            _fail("schema", "MAX_ITEMS", path, "Array has too many items")
        if schema.get("uniqueItems"):
            normalized = [stable_json(item) for item in instance]
            if len(normalized) != len(set(normalized)):
                _fail("schema", "UNIQUE_ITEMS", path, "Array items are not unique")
        prefix = schema.get("prefixItems", [])
        for index, item_schema in enumerate(prefix):
            if index < len(instance):
                _validate_schema(item_schema, instance[index], "%s/%d" % (path, index), current_document, registry)
        if "items" in schema:
            start = len(prefix)
            for index in range(start, len(instance)):
                _validate_schema(schema["items"], instance[index], "%s/%d" % (path, index), current_document, registry)
        if "contains" in schema:
            count = sum(1 for item in instance if _schema_matches(schema["contains"], item, path, current_document, registry))
            minimum = schema.get("minContains", 1)
            maximum = schema.get("maxContains")
            if count < minimum or (maximum is not None and count > maximum):
                _fail("schema", "CONTAINS", path, "Array does not contain the required matching item count")

    if isinstance(instance, str):
        if len(instance) < schema.get("minLength", 0):
            _fail("schema", "MIN_LENGTH", path, "String is too short")
        if "maxLength" in schema and len(instance) > schema["maxLength"]:
            _fail("schema", "MAX_LENGTH", path, "String is too long")
        if "pattern" in schema and re.search(schema["pattern"], instance) is None:
            _fail("schema", "PATTERN", path, "String does not match the required pattern")
        if "format" in schema:
            _validate_format(schema["format"], instance, path)

    if isinstance(instance, (int, float)) and not isinstance(instance, bool):
        value = float(instance)
        if "minimum" in schema and value < schema["minimum"]:
            _fail("schema", "MINIMUM", path, "Number is below the minimum")
        if "maximum" in schema and value > schema["maximum"]:
            _fail("schema", "MAXIMUM", path, "Number is above the maximum")
        if "exclusiveMinimum" in schema and value <= schema["exclusiveMinimum"]:
            _fail("schema", "EXCLUSIVE_MINIMUM", path, "Number is not above the exclusive minimum")
        if "exclusiveMaximum" in schema and value >= schema["exclusiveMaximum"]:
            _fail("schema", "EXCLUSIVE_MAXIMUM", path, "Number is not below the exclusive maximum")
        if "multipleOf" in schema:
            quotient = value / schema["multipleOf"]
            if abs(quotient - round(quotient)) > 1e-9:
                _fail("schema", "MULTIPLE_OF", path, "Number is not a required multiple")


def register_schemas(documents: Iterable[Mapping[str, Any]]) -> Dict[str, Mapping[str, Any]]:
    registry: Dict[str, Mapping[str, Any]] = {}
    for document in documents:
        schema_id = document.get("$id")
        if not isinstance(schema_id, str) or not schema_id:
            _fail("schema", "MISSING_SCHEMA_ID", "$", "Every contract schema requires a nonempty $id")
        if schema_id in registry:
            _fail("schema", "DUPLICATE_SCHEMA_ID", "$", "Duplicate contract schema id: %s" % schema_id)
        registry[schema_id] = document
    return registry


def load_schema_documents(paths: Iterable[Path]) -> Dict[str, Mapping[str, Any]]:
    documents: List[Mapping[str, Any]] = []
    for path in paths:
        value = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(value, dict):
            _fail("schema", "INVALID_SCHEMA", "$", "Schema file is not an object: %s" % path.name)
        documents.append(value)
    return register_schemas(documents)


def validate_json_schema(instance: Any, schema_id: str, registry: Mapping[str, Mapping[str, Any]]) -> None:
    if schema_id not in registry:
        _fail("schema", "MISSING_SCHEMA", "$", "Required schema is unavailable: %s" % schema_id)
    schema = registry[schema_id]
    _validate_schema(schema, instance, "$", schema, registry)


def safe_package_path(value: str, path: str = "$") -> str:
    if (
        not isinstance(value, str)
        or not value
        or "\\" in value
        or value.startswith("/")
        or re.match(r"^[A-Za-z]:", value)
        or any(part in ("", ".", "..") for part in value.split("/"))
    ):
        _fail("path", "UNSAFE_PACKAGE_PATH", path, "Unsafe package path: %s" % value)
    return value


def safe_unreal_destination(value: str, root: str, path: str = "$") -> str:
    if (
        not isinstance(value, str)
        or not value.startswith(root + "/")
        or "\\" in value
        or ".." in value
        or re.fullmatch(r"/Game/[A-Za-z0-9_/]+", value) is None
    ):
        _fail("path", "UNSAFE_UNREAL_DESTINATION", path, "Unsafe Unreal destination: %s" % value)
    return value


def validate_archive_inventory(entries: Sequence[Mapping[str, Any]]) -> List[str]:
    """Validate ZIP/local package inventory without importing Unreal."""

    names: List[str] = []
    folded: Dict[str, str] = {}
    for index, entry in enumerate(entries):
        raw = entry.get("path")
        directory = bool(entry.get("directory"))
        candidate = raw[:-1] if isinstance(raw, str) and directory and raw.endswith("/") else raw
        safe_package_path(candidate, "$/entries/%d/path" % index)
        if directory:
            continue
        if bool(entry.get("encrypted")):
            _fail("package", "ENCRYPTED_PACKAGE_ENTRY", "$/entries/%d" % index, "Encrypted package entries are forbidden")
        compression = entry.get("compressionMethod")
        if compression not in SUPPORTED_ZIP_COMPRESSION_METHODS:
            _fail("package", "UNSUPPORTED_ZIP_COMPRESSION", "$/entries/%d" % index, "Unsupported ZIP compression method")
        key = candidate.casefold()
        if key in folded:
            _fail("package", "DUPLICATE_PACKAGE_ENTRY", "$/entries/%d" % index, "Package entries collide case-insensitively: %s / %s" % (folded[key], candidate))
        folded[key] = candidate
        if PurePosixPath(candidate).suffix.lower() in FORBIDDEN_ARCHIVE_SUFFIXES:
            _fail("package", "UNDECLARED_EXECUTABLE_ENTRY", "$/entries/%d" % index, "Executable or script package entry is forbidden")
        names.append(candidate)
    manifests = [name for name in names if PurePosixPath(name).name.casefold() == "manifest.json"]
    plans = [name for name in names if PurePosixPath(name).name.casefold() == "import-plan.json"]
    if manifests != ["manifest.json"]:
        _fail("package", "MULTIPLE_MANIFESTS", "$/entries", "Package must contain exactly one root manifest.json")
    if len(plans) > 1 or (plans and plans[0] != "adapters/unreal/import-plan.json"):
        _fail("package", "MULTIPLE_IMPORT_PLANS", "$/entries", "Package may contain only the canonical Unreal import plan")
    return names


def _assert_casefold_unique(values: Sequence[str], code: str, label: str) -> None:
    seen: Dict[str, str] = {}
    for value in values:
        folded = value.casefold()
        if folded in seen:
            _fail("relationship", code, "$", "%s collides case-insensitively: %s / %s" % (label, seen[folded], value))
        seen[folded] = value


def _assert_exact_production_eligibility(source: Mapping[str, Any]) -> None:
    expected = {
        "technicalEligibility": "passed",
        "approvalStatus": "eligible-for-review",
        "packageDisposition": "ordinary-review",
        "visualEvidenceProvider": "asset-forge-browser-evidence",
        "familyBoardProviderClassification": "production-webgl",
        "familyBoardProvider": "browser-family-board-webgl",
    }
    for key, value in expected.items():
        if source.get(key) != value:
            _fail("eligibility", "NON_PRODUCTION_EVIDENCE", "$/source/%s" % key, "Executable plan source is not production eligible")
    runtime = source.get("renderRuntime", "")
    if re.search(r"Chrome|Chromium|Edg|WebView|Tauri", runtime, re.I) is None or re.search(r"node|vitest|fixture", runtime, re.I):
        _fail("eligibility", "NON_PRODUCTION_EVIDENCE", "$/source/renderRuntime", "Executable plan runtime is not a production browser/Tauri provider")


def validate_manifest_v3(manifest: Any, registry: Mapping[str, Mapping[str, Any]]) -> Dict[str, Any]:
    validate_json_schema(manifest, MANIFEST_V3_SCHEMA_ID, registry)
    return manifest


def validate_request(request: Any, registry: Mapping[str, Mapping[str, Any]]) -> Dict[str, Any]:
    validate_json_schema(request, REQUEST_SCHEMA_ID, registry)
    safe_package_path(request["packagePath"], "$/packagePath")
    if "planPath" in request:
        safe_package_path(request["planPath"], "$/planPath")
    return request


def validate_plan(plan: Any, registry: Mapping[str, Mapping[str, Any]], verify_checksum: bool = True) -> Dict[str, Any]:
    validate_json_schema(plan, PLAN_SCHEMA_ID, registry)
    _assert_exact_production_eligibility(plan["source"])
    if plan["requiredCapabilities"] != REQUIRED_CAPABILITIES:
        _fail("relationship", "INVALID_CAPABILITY_SET", "$/requiredCapabilities", "Capabilities are not the exact v1.2 ordered set")
    if plan["allowedConflictPolicies"] != ["fail", "verified-reuse", "deterministic-replacement"]:
        _fail("relationship", "INVALID_CONFLICT_POLICY_SET", "$/allowedConflictPolicies", "Conflict policies are not the exact v1.2 ordered set")
    if plan["execution"]["orderedStages"] != ORDERED_STAGES:
        _fail("relationship", "INVALID_STAGE_ORDER", "$/execution/orderedStages", "Execution stages are not the exact v1.2 order")
    if plan["coordinateSystem"] != COORDINATE_SYSTEM:
        _fail("relationship", "INVALID_COORDINATE_SYSTEM", "$/coordinateSystem", "Coordinate-system constants differ")

    root = plan["destinationRoot"]
    destinations = [
        destination
        for material in plan["materials"]
        for destination in (
            [material["parentDestination"], material["destination"]]
            + [channel["nativeDestination"] for channel in material["channels"] if channel["nativeDestination"] is not None]
        )
    ]
    destinations.extend(part["destination"] for asset in plan["assets"] for part in asset["parts"])
    destinations.extend(lod["importDestination"] for asset in plan["assets"] for lod in asset["lods"])
    references = [material["sourceImportDestination"] for material in plan["materials"]]
    for destination in destinations + references:
        safe_unreal_destination(destination, root)
    _assert_casefold_unique(destinations, "DUPLICATE_DESTINATION", "Unreal destination")

    entries = plan["packageEntries"]
    entry_paths = [entry["path"] for entry in entries]
    for entry_path in entry_paths:
        safe_package_path(entry_path)
    _assert_casefold_unique(entry_paths, "DUPLICATE_PACKAGE_ENTRY", "Package entry")
    entry_by_path = {entry["path"]: entry for entry in entries}
    for required in ["manifest.json", "recipe.json"] + list(CONTRACT_PACKAGE_PATHS.values()):
        if required not in entry_by_path:
            _fail("package", "MISSING_PACKAGE_ENTRY", "$/packageEntries", "Required package entry is absent: %s" % required)

    material_ids = [material["materialInstanceId"] for material in plan["materials"]]
    _assert_casefold_unique(material_ids, "DUPLICATE_MATERIAL_IDENTITY", "Material identity")
    material_set = set(material_ids)
    for material in plan["materials"]:
        channels = [channel["canonicalChannel"] for channel in material["channels"]]
        if len(channels) != len(set(channels)):
            _fail("relationship", "DUPLICATE_MATERIAL_CHANNEL", "$/materials", "Material repeats a canonical channel")
        emissive = "emissive" in channels
        expected_channels = ["base-color", "normal", "roughness", "metallic", "ambient-occlusion", "metallic-roughness"]
        if emissive:
            expected_channels.append("emissive")
        if sorted(channels) != sorted(expected_channels):
            _fail("relationship", "INVALID_MATERIAL_RELATIONSHIP", "$/materials", "Material does not contain the exact canonical channel set")
        if material["emissive"]["enabled"] != emissive or material["emissive"]["outputMultiplier"] != (1 if emissive else 0):
            _fail("relationship", "INVALID_EMISSIVE_RELATIONSHIP", "$/materials", "Emissive mapping differs from channel inventory")
        for channel in material["channels"]:
            native_required = channel["canonicalChannel"] not in ("roughness", "metallic")
            expected_disposition = "native-import-required" if native_required else "canonical-package-only"
            if channel["nativeRequired"] != native_required or channel["channelDisposition"] != expected_disposition:
                _fail("relationship", "INVALID_MATERIAL_RELATIONSHIP", "$/materials", "Material channel has the wrong native disposition")
            if channel["materialInstanceId"] != material["materialInstanceId"] or (native_required and channel["nativeDestination"] is None) or (not native_required and channel["nativeDestination"] is not None):
                _fail("relationship", "INVALID_MATERIAL_RELATIONSHIP", "$/materials", "Material channel has the wrong native destination relationship")
            entry = entry_by_path.get(channel["packagePath"])
            if not entry or entry["role"] != "texture" or entry["checksum"] != channel["checksum"]:
                _fail("package", "INVALID_PACKAGE_RELATIONSHIP", "$/materials", "Texture and package-entry identities differ")
            if channel["expectedTextureSetId"] != material["textureSetId"] or channel["sourceImportDestination"] != material["sourceImportDestination"]:
                _fail("relationship", "INVALID_MATERIAL_RELATIONSHIP", "$/materials", "Texture and material source identities differ")

    placement_ids = [asset["placementId"] for asset in plan["assets"]]
    _assert_casefold_unique(placement_ids, "DUPLICATE_PLACEMENT_ID", "Placement identity")
    actor_labels: List[str] = []
    for asset in plan["assets"]:
        if not asset["placementId"].startswith(plan["managedActorPrefix"]):
            _fail("relationship", "INVALID_ACTOR_SCOPE", "$/assets", "Placement identity is outside the managed actor scope")
        if asset["selection"]["assetState"] != asset["assetState"]:
            _fail("relationship", "INVALID_STATE_RELATIONSHIP", "$/assets", "Selection state differs from asset state")
        selection = asset["selection"]
        expected_variant = "%s-%s" % (selection["construction"], selection["condition"]) if "construction" in selection else selection["configuration"]
        if asset["variantKey"] != expected_variant:
            _fail("relationship", "INVALID_VARIANT_RELATIONSHIP", "$/assets", "Selection differs from asset variant")
        if [lod["level"] for lod in asset["lods"]] != [0, 1, 2]:
            _fail("relationship", "INVALID_LOD_ORDER", "$/assets", "Asset LOD order differs")
        roots = [part for part in asset["parts"] if part["relationship"] == "root"]
        assembly = asset["assemblyRoot"]
        if len(roots) != 1 or roots[0]["name"] != assembly["rootPartName"] or roots[0]["actorLabel"] != assembly["actorLabel"] or roots[0]["parentActorLabel"] is not None:
            _fail("relationship", "INVALID_ASSEMBLY_RELATIONSHIP", "$/assets", "Assembly must have one exact root part")
        part_names = {part["name"] for part in asset["parts"]}
        assembly_validation = asset["assemblyValidation"]
        if (
            assembly_validation["meshLocalTransformDisposition"] != asset["parts"][0]["transformDisposition"]
            or assembly["meshLocalTransformDisposition"] != assembly_validation["meshLocalTransformDisposition"]
            or any(part["transformDisposition"] != assembly_validation["meshLocalTransformDisposition"] for part in asset["parts"])
        ):
            _fail("relationship", "INVALID_TRANSFORM_DISPOSITION", "$/assets", "Static-family parts must use one exact transform disposition")
        if (
            assembly["rootSemanticCorrection"] != ROOT_SEMANTIC_CORRECTION
            or assembly["placementTransform"]["rotation"] != ROOT_SEMANTIC_ROTATION
            or assembly["placementTransform"]["scale"] != {"x": 1, "y": 1, "z": 1}
            or assembly["finalSemanticForwardVector"] != {"x": 1, "y": 0, "z": 0}
            or assembly["finalSemanticUpVector"] != {"x": 0, "y": 0, "z": 1}
            or assembly["finalSemanticLeftVector"] != {"x": 0, "y": -1, "z": 0}
        ):
            _fail("relationship", "INVALID_SEMANTIC_ROOT_CORRECTION", "$/assets", "Assembly root must apply the exact semantic correction once")
        if [item["partName"] for item in assembly_validation["parts"]] != [part["name"] for part in asset["parts"]]:
            _fail("relationship", "INVALID_ASSEMBLY_BOUNDS_RELATIONSHIP", "$/assets", "Assembly-bound part inventory differs from the planned part inventory")
        expected_imported_aggregate = source_bounds_to_imported_mesh_local(assembly_validation["sourceAggregateBounds"])
        expected_semantic_aggregate = imported_mesh_bounds_to_semantic_world(expected_imported_aggregate, assembly["placementTransform"]["locationCm"])
        if assembly_validation["expectedImportedMeshAggregateBounds"] != expected_imported_aggregate or assembly_validation["expectedSemanticWorldAggregateBounds"] != expected_semantic_aggregate:
            _fail("relationship", "INVALID_ASSEMBLY_BOUNDS_RELATIONSHIP", "$/assets", "Assembly aggregate bounds differ from the declared coordinate conversion")
        _assert_casefold_unique([part["name"] for part in asset["parts"]], "DUPLICATE_PART_IDENTITY", "Part identity")
        _assert_casefold_unique([socket["name"] for socket in asset["sockets"]], "DUPLICATE_SOCKET_IDENTITY", "Socket identity")
        _assert_casefold_unique([collider["name"] for collider in asset["colliders"]], "DUPLICATE_COLLIDER_IDENTITY", "Collider identity")
        referenced_materials = sorted({material_id for part in asset["parts"] for material_id in part["materialInstanceIds"]})
        if sorted(asset["materialInstanceIds"]) != referenced_materials:
            _fail("relationship", "INVALID_MATERIAL_RELATIONSHIP", "$/assets", "Asset material inventory differs from its parts")
        for part in asset["parts"]:
            actor_labels.append(part["actorLabel"])
            if part["relationship"] == "child" and part["parentActorLabel"] != assembly["actorLabel"]:
                _fail("relationship", "INVALID_ASSEMBLY_RELATIONSHIP", "$/assets", "Child actor has the wrong parent")
            if any(material_id not in material_set for material_id in part["materialInstanceIds"]):
                _fail("relationship", "INVALID_MATERIAL_RELATIONSHIP", "$/assets", "Part references an unknown material")
            sources = part["lodSources"]
            if [source["level"] for source in sources] != [0, 1, 2] or any(source["fallback"] != (source["sourceLod"] != source["level"]) for source in sources):
                _fail("relationship", "INVALID_LOD_RELATIONSHIP", "$/assets", "Part LOD source relationship differs")
            if any(source["expectedImportedMeshBounds"] != source_bounds_to_imported_mesh_local(source["expectedSourceWorldBounds"]) for source in sources):
                _fail("relationship", "INVALID_TRANSFORM_RELATIONSHIP", "$/assets", "LOD imported-mesh bounds differ from their source-world bounds")
            lod0_projection = {
                "sourceNodeTransform": sources[0]["sourceNodeTransform"],
                "sourceWorldTransform": sources[0]["sourceWorldTransform"],
                "sourceLocalBounds": sources[0]["sourceLocalBounds"],
                "expectedSourceWorldBounds": sources[0]["expectedSourceWorldBounds"],
                "expectedImportedMeshBounds": sources[0]["expectedImportedMeshBounds"],
                "transformChecksum": sources[0]["sourceTransformChecksum"],
            }
            part_projection = {
                "sourceNodeTransform": part["sourceNodeTransform"],
                "sourceWorldTransform": part["sourceWorldTransform"],
                "sourceLocalBounds": part["sourceLocalBounds"],
                "expectedSourceWorldBounds": part["expectedSourceWorldBounds"],
                "expectedImportedMeshBounds": part["expectedImportedMeshBounds"],
                "transformChecksum": part["transformChecksum"],
            }
            if stable_json(lod0_projection) != stable_json(part_projection):
                _fail("relationship", "INVALID_TRANSFORM_RELATIONSHIP", "$/assets", "Part does not preserve exact LOD0 transform provenance")
            expected_imported_part = source_bounds_to_imported_mesh_local(part["expectedSourceWorldBounds"])
            expected_semantic_part = imported_mesh_bounds_to_semantic_world(expected_imported_part, assembly["placementTransform"]["locationCm"])
            assembly_part = next((item for item in assembly_validation["parts"] if item["partName"] == part["name"]), None)
            if (
                part["expectedImportedMeshBounds"] != expected_imported_part
                or part["expectedSemanticWorldBounds"] != expected_semantic_part
                or assembly_part is None
                or assembly_part["expectedImportedMeshCenterCm"] != _unreal_bounds_center(expected_imported_part)
                or assembly_part["expectedImportedMeshExtentsCm"] != _unreal_bounds_extents(expected_imported_part)
                or assembly_part["expectedSemanticWorldCenterCm"] != _unreal_bounds_center(expected_semantic_part)
                or assembly_part["expectedSemanticWorldExtentsCm"] != _unreal_bounds_extents(expected_semantic_part)
            ):
                _fail("relationship", "INVALID_ASSEMBLY_BOUNDS_RELATIONSHIP", "$/assets", "Part bounds differ from the declared coordinate conversions")
            if sorted(part["materialInstanceIds"]) != sorted(binding["materialName"] for binding in sources[0]["sourceMaterialBindings"]):
                _fail("relationship", "INVALID_MATERIAL_RELATIONSHIP", "$/assets", "Part material inventory differs from its GLB source binding")
            if part["transformDisposition"] == "baked-into-imported-mesh" and stable_json(part["actorLocalTransform"]) != stable_json(_IDENTITY_TRANSFORM):
                _fail("relationship", "DOUBLE_TRANSFORM_RISK", "$/assets", "Baked source transforms require an identity actor-local transform")
            if part["transformDisposition"] == "actor-local-transform" and stable_json(part["actorLocalTransform"]) != stable_json(source_transform_to_imported_mesh_local(part["sourceWorldTransform"]["transform"])):
                _fail("relationship", "MISSING_SOURCE_TRANSFORM", "$/assets", "Actor-local disposition must apply the converted source-world transform exactly once")
        for lod in asset["lods"]:
            entry = entry_by_path.get(lod["packagePath"])
            if not entry or entry["role"] != "lod-source" or entry["checksum"] != lod["checksum"]:
                _fail("package", "INVALID_PACKAGE_RELATIONSHIP", "$/assets", "LOD and package-entry identities differ")
            inventory = lod["importedSourceInventory"]
            expected_meshes = []
            for part in asset["parts"]:
                source = part["lodSources"][lod["level"]]
                if source["sourceLod"] == lod["level"]:
                    expected_meshes.append({
                        "sourceNodeIndex": source["sourceNodeIndex"],
                        "sourceMeshIndex": source["sourceMeshIndex"],
                        "assetName": source["sourceMeshName"],
                        "assetClass": "StaticMesh",
                    })
            if stable_json(inventory["meshes"]) != stable_json(expected_meshes):
                _fail("relationship", "INVALID_SOURCE_INVENTORY_RELATIONSHIP", "$/assets", "Imported mesh inventory differs from exact LOD sources")
            _assert_casefold_unique([mesh["assetName"] for mesh in inventory["meshes"]], "DUPLICATE_SOURCE_ASSET_NAME", "Imported mesh asset name")

            if any(material["gltfMaterialIndex"] != index or material["materialName"] not in material_set for index, material in enumerate(inventory["materials"])):
                _fail("relationship", "INVALID_SOURCE_INVENTORY_RELATIONSHIP", "$/assets", "Imported material inventory has a non-canonical GLTF index or material identity")
            expected_material_names = _interchange_material_asset_names(inventory["materials"])
            if [material["assetName"] for material in inventory["materials"]] != expected_material_names:
                _fail("relationship", "INVALID_SOURCE_INVENTORY_RELATIONSHIP", "$/assets", "Imported material asset-name suffixes are non-canonical")
            _assert_casefold_unique([material["assetName"] for material in inventory["materials"]], "DUPLICATE_SOURCE_ASSET_NAME", "Imported material asset name")

            texture_indices = [group["textureIndex"] for group in inventory["textureCandidateGroups"]]
            image_indices = [group["imageIndex"] for group in inventory["textureCandidateGroups"]]
            material_channel_relationships = [
                (group["gltfMaterialIndex"], group["materialInstanceId"], group["semanticChannel"])
                for group in inventory["textureCandidateGroups"]
            ]
            if len(set(texture_indices)) != len(texture_indices) or len(set(image_indices)) != len(image_indices) or len(set(material_channel_relationships)) != len(material_channel_relationships):
                _fail("relationship", "INVALID_SOURCE_INVENTORY_RELATIONSHIP", "$/assets", "Imported texture inventory repeats an embedded relationship")
            for group in inventory["textureCandidateGroups"]:
                index = group["gltfMaterialIndex"]
                source_material = inventory["materials"][index] if 0 <= index < len(inventory["materials"]) else None
                planned_material = next((
                    material for material in plan["materials"]
                    if material["materialInstanceId"] == group["materialInstanceId"]
                    or material["textureSetId"] == group["materialInstanceId"]
                ), None)
                channel = next((channel for channel in planned_material["channels"] if channel["canonicalChannel"] == group["semanticChannel"]), None) if planned_material else None
                expected_candidates = _imported_asset_name_candidates(
                    planned_material["textureSetId"],
                    group["materialInstanceId"],
                    group["semanticChannel"],
                    group["sourcePackageTexturePath"],
                ) if planned_material else []
                if (
                    source_material is None
                    or source_material["gltfMaterialIndex"] != index
                    or source_material["materialRecipeId"] != group["materialInstanceId"]
                    or channel is None
                    or channel["packagePath"] != group["sourcePackageTexturePath"]
                    or stable_json(expected_candidates) != stable_json(group["acceptedAssetNameCandidates"])
                ):
                    _fail("relationship", "INVALID_SOURCE_INVENTORY_RELATIONSHIP", "$/assets", "Imported texture relationship differs from its source material channel")
        if any(socket["anchorPartName"] not in part_names for socket in asset["sockets"]):
            _fail("relationship", "INVALID_SOCKET_RELATIONSHIP", "$/assets", "Socket targets an unknown part")
        if any(collider["targetPartName"] not in part_names for collider in asset["colliders"]):
            _fail("relationship", "INVALID_COLLIDER_RELATIONSHIP", "$/assets", "Collider targets an unknown part")
    _assert_casefold_unique(actor_labels, "DUPLICATE_ACTOR_LABEL", "Actor label")

    if verify_checksum and plan_checksum(plan) != plan["integrity"]["planChecksum"]:
        _fail("checksum", "PLAN_CHECKSUM_MISMATCH", "$/integrity/planChecksum", "Plan checksum differs from its stable payload")
    return plan


def _validate_successful_assembly_snapshot(assembly: Mapping[str, Any]) -> None:
    tolerance = float(assembly["sourceToNativeToleranceCm"])
    if assembly["meshLocalTransformDisposition"] != "baked-into-imported-mesh" or assembly["rootSemanticCorrection"] != ROOT_SEMANTIC_CORRECTION:
        _fail("relationship", "INVALID_SUCCESS_VERIFICATION", "$/verification/assemblies", "Assembly coordinate disposition or root correction differs")
    rotation = assembly["rootTransform"]["rotation"]
    actual_directions = {
        "forward": _apply_basis(_quaternion_matrix(rotation), {"x": 0, "y": 1, "z": 0}),
        "up": _apply_basis(_quaternion_matrix(rotation), {"x": 0, "y": 0, "z": 1}),
        "left": _apply_basis(_quaternion_matrix(rotation), {"x": 1, "y": 0, "z": 0}),
    }
    direction_pairs = (
        (assembly["finalSemanticForwardVector"], assembly["actualSemanticForwardVector"], actual_directions["forward"]),
        (assembly["finalSemanticUpVector"], assembly["actualSemanticUpVector"], actual_directions["up"]),
        (assembly["finalSemanticLeftVector"], assembly["actualSemanticLeftVector"], actual_directions["left"]),
    )
    if assembly["directionalWitnessResult"] != "matched" or any(not _within_tolerance(expected, reported, tolerance) or not _within_tolerance(reported, derived, tolerance) for expected, reported, derived in direction_pairs):
        _fail("relationship", "INVALID_SUCCESS_VERIFICATION", "$/verification/assemblies", "Assembly semantic forward, up, or left witness differs")
    expected_imported = source_bounds_to_imported_mesh_local(assembly["sourceAggregateBounds"])
    expected_semantic = _transform_unreal_bounds(expected_imported, assembly["rootTransform"])
    if (
        not _within_tolerance(expected_imported, assembly["expectedImportedMeshAggregateBounds"], tolerance)
        or not _within_tolerance(assembly["expectedImportedMeshAggregateBounds"], assembly["actualImportedMeshAggregateBounds"], tolerance)
        or not _within_tolerance(expected_semantic, assembly["expectedSemanticWorldAggregateBounds"], tolerance)
        or not _within_tolerance(assembly["expectedSemanticWorldAggregateBounds"], assembly["actualSemanticWorldAggregateBounds"], tolerance)
    ):
        _fail("relationship", "INVALID_SUCCESS_VERIFICATION", "$/verification/assemblies", "Assembly imported or semantic aggregate bounds differ")
    if [item["partName"] for item in assembly["sourceParts"]] != [item["partName"] for item in assembly["nativeParts"]]:
        _fail("relationship", "INVALID_SUCCESS_VERIFICATION", "$/verification/assemblies", "Assembly source/native part inventory differs")
    for source, native in zip(assembly["sourceParts"], assembly["nativeParts"]):
        source_bounds = {
            "minimum": {axis: source["sourceCenterMeters"][axis] - source["sourceExtentsMeters"][axis] for axis in ("x", "y", "z")},
            "maximum": {axis: source["sourceCenterMeters"][axis] + source["sourceExtentsMeters"][axis] for axis in ("x", "y", "z")},
        }
        imported_bounds = source_bounds_to_imported_mesh_local(source_bounds)
        semantic_bounds = _transform_unreal_bounds(imported_bounds, assembly["rootTransform"])
        actual_imported_bounds = _transform_unreal_bounds(native["meshBounds"], native["actorLocalTransform"])
        actual_semantic_bounds = _transform_unreal_bounds(actual_imported_bounds, assembly["rootTransform"])
        pairs = (
            (_unreal_bounds_center(imported_bounds), source["expectedImportedMeshCenterCm"]),
            (_unreal_bounds_extents(imported_bounds), source["expectedImportedMeshExtentsCm"]),
            (_unreal_bounds_center(semantic_bounds), source["expectedSemanticWorldCenterCm"]),
            (_unreal_bounds_extents(semantic_bounds), source["expectedSemanticWorldExtentsCm"]),
            (_unreal_bounds_center(actual_imported_bounds), native["importedMeshCenterCm"]),
            (_unreal_bounds_extents(actual_imported_bounds), native["importedMeshExtentsCm"]),
            (_unreal_bounds_center(actual_semantic_bounds), native["semanticWorldCenterCm"]),
            (_unreal_bounds_extents(actual_semantic_bounds), native["semanticWorldExtentsCm"]),
        )
        if any(not _within_tolerance(expected, actual, tolerance) for expected, actual in pairs):
            _fail("relationship", "INVALID_SUCCESS_VERIFICATION", "$/verification/assemblies", "Assembly part imported or semantic bounds differ")


def validate_result(result: Any, registry: Mapping[str, Mapping[str, Any]]) -> Dict[str, Any]:
    validate_json_schema(result, RESULT_SCHEMA_ID, registry)
    if result["writeOperationCount"] != len(result["writeOperations"]):
        _fail("relationship", "INVALID_WRITE_OPERATION_COUNT", "$/writeOperations", "Write count differs from the ordered operation ledger")
    if [operation["sequence"] for operation in result["writeOperations"]] != list(range(1, len(result["writeOperations"]) + 1)):
        _fail("relationship", "INVALID_WRITE_OPERATION_SEQUENCE", "$/writeOperations", "Write operation sequence is not contiguous")
    if result["saveOperationCount"] != len(result["saveOperations"]):
        _fail("relationship", "INVALID_SAVE_OPERATION_COUNT", "$/saveOperations", "Save count differs from the ordered operation ledger")
    if [operation["sequence"] for operation in result["saveOperations"]] != list(range(1, len(result["saveOperations"]) + 1)):
        _fail("relationship", "INVALID_SAVE_OPERATION_SEQUENCE", "$/saveOperations", "Save operation sequence is not contiguous")
    started_at = _datetime.datetime.fromisoformat(result["timestamps"]["startedAt"].replace("Z", "+00:00"))
    completed_at = _datetime.datetime.fromisoformat(result["timestamps"]["completedAt"].replace("Z", "+00:00"))
    if completed_at < started_at:
        _fail("relationship", "INVALID_TIMESTAMP_ORDER", "$/timestamps", "Result completion timestamp predates its start timestamp")
    if result["status"] == "succeeded" and result["identity"]["mode"] == "full" and result["completedStages"] != ORDERED_STAGES:
        _fail("relationship", "INVALID_STAGE_ORDER", "$/completedStages", "Successful full execution must record the exact ordered stage set")
    if result["disposition"] == "verified-reuse":
        if result["status"] != "succeeded" or result["identity"]["mode"] != "full" or result["identity"]["conflictPolicy"] != "verified-reuse":
            _fail("relationship", "INVALID_REUSE_RESULT", "$/identity", "Verified reuse requires succeeded full execution under the verified-reuse conflict policy")
        if result["verification"]["extraManagedAssets"] or result["verification"]["extraManagedActors"]:
            _fail("relationship", "INVALID_REUSE_RESULT", "$/verification", "Verified reuse cannot contain extra managed state")
    if result["status"] == "succeeded" and result["identity"]["mode"] == "full":
        identity = result["identity"]
        required_identity_fields = (
            "packageSha256", "planChecksum", "manifestChecksum", "recipeFileChecksum", "recipeChecksum",
            "familyId", "familySlug", "buildId", "targetProfile", "conflictPolicy", "destinationRoot", "sourceAttestation",
        )
        if any(identity[field] is None for field in required_identity_fields):
            _fail("relationship", "INVALID_SUCCESS_IDENTITY", "$/identity", "Successful full execution requires complete package and source identity")
        if any(identity["engine"][field] is None for field in ("version", "build", "compatibleBuild", "branch")):
            _fail("relationship", "INVALID_SUCCESS_IDENTITY", "$/identity/engine", "Successful full execution requires complete Unreal engine identity")
        fixture = identity["fixture"]
        if fixture["expectedProject"] is None or fixture["actualProject"] is None or fixture["expectedProject"] != fixture["actualProject"] or fixture["matched"] is not True:
            _fail("relationship", "INVALID_SUCCESS_IDENTITY", "$/identity/fixture", "Successful full execution requires matching expected and actual fixture identities")
        if identity["plugins"] != REQUIRED_PLUGINS:
            _fail("relationship", "INVALID_SUCCESS_IDENTITY", "$/identity/plugins", "Successful full execution requires the exact ordered enabled plugin set")

        verification = result["verification"]
        if any(not verification[key] for key in ("importedSources", "nativeMeshes", "materials", "textures", "assemblies")):
            _fail("relationship", "INVALID_SUCCESS_VERIFICATION", "$/verification", "Successful full execution requires non-empty source, mesh, material, texture, and assembly snapshots")
        if verification["extraManagedAssets"] or verification["extraManagedActors"]:
            _fail("relationship", "INVALID_SUCCESS_VERIFICATION", "$/verification", "Successful full execution cannot contain extra managed state")
        if any([lod["level"] for lod in mesh["lods"]] != [0, 1, 2] for mesh in verification["nativeMeshes"]):
            _fail("relationship", "INVALID_SUCCESS_VERIFICATION", "$/verification/nativeMeshes", "Successful full execution requires exact inspected native LOD0, LOD1, and LOD2 levels")
        if any(material["graphExpressionCount"] not in (4, 5) or len(material["textureBindings"]) != material["graphExpressionCount"] for material in verification["materials"]):
            _fail("relationship", "INVALID_SUCCESS_VERIFICATION", "$/verification/materials", "Successful full execution requires a complete four- or five-channel native material graph")
        if any(texture["width"] < 1 or texture["height"] < 1 for texture in verification["textures"]):
            _fail("relationship", "INVALID_SUCCESS_VERIFICATION", "$/verification/textures", "Successful full execution requires resolved native texture dimensions")
        if any(assembly["rootActorClass"] != "StaticMeshActor" for assembly in verification["assemblies"]):
            _fail("relationship", "INVALID_SUCCESS_VERIFICATION", "$/verification/assemblies", "Successful full execution requires the planned StaticMeshActor assembly root class")
        if any(assembly["dispositionResult"] != "matched" for assembly in verification["assemblies"]):
            _fail("relationship", "INVALID_SUCCESS_VERIFICATION", "$/verification/assemblies", "Successful full execution requires every source-to-native assembly transform disposition to match")
        for assembly in verification["assemblies"]:
            _validate_successful_assembly_snapshot(assembly)

        verified_paths = [
            item["assetPath"]
            for key in ("importedSources", "nativeMeshes", "materials", "textures")
            for item in verification[key]
        ]
        _assert_casefold_unique(verified_paths, "DUPLICATE_VERIFICATION_IDENTITY", "Verified native asset identity")
        assembly_root_ids = [assembly["rootId"] for assembly in verification["assemblies"]]
        assembly_root_labels = [assembly["rootActorLabel"] for assembly in verification["assemblies"]]
        assembly_actor_labels = assembly_root_labels + [
            child["actorLabel"]
            for assembly in verification["assemblies"]
            for child in assembly["children"]
        ]
        _assert_casefold_unique(assembly_root_ids, "DUPLICATE_VERIFICATION_IDENTITY", "Verified assembly root identity")
        _assert_casefold_unique(assembly_actor_labels, "DUPLICATE_VERIFICATION_IDENTITY", "Verified assembly actor identity")
        _assert_casefold_unique(result["rootAssemblies"], "DUPLICATE_VERIFICATION_IDENTITY", "Result root assembly identity")
        if sorted(result["rootAssemblies"]) != sorted(assembly_root_labels):
            _fail("relationship", "INVALID_SUCCESS_VERIFICATION", "$/rootAssemblies", "Result root assemblies differ from the inspected assembly roots")
    if result["status"] == "failed" and result["writeOperationCount"] > 0 and not result["rollback"]["required"]:
        _fail("relationship", "INVALID_ROLLBACK_RELATIONSHIP", "$/rollback", "A failed execution with writes requires an explicit rollback record")
    if result["disposition"] == "no-op":
        if any(result[key] for key in ("createdAssets", "replacedAssets", "mutatedAssets", "newActors", "writeOperations", "saveOperations")):
            _fail("relationship", "INVALID_NO_OP_RESULT", "$", "No-op cannot contain Unreal writes, saves, or created actors")
        if result["writeOperationCount"] != 0 or result["saveOperationCount"] != 0:
            _fail("relationship", "INVALID_NO_OP_RESULT", "$", "No-op operation counts must be zero")
    return result


def validate_contract(kind: str, value: Any, registry: Mapping[str, Mapping[str, Any]]) -> Dict[str, Any]:
    """Return the normalized parity outcome instead of raising."""

    try:
        if kind == "manifest":
            validate_manifest_v3(value, registry)
        elif kind == "plan":
            validate_plan(value, registry)
        elif kind == "request":
            validate_request(value, registry)
        elif kind == "result":
            validate_result(value, registry)
        else:
            _fail("schema", "UNKNOWN_CONTRACT_KIND", "$", "Unknown contract kind: %s" % kind)
        return {"accepted": True, "category": "accepted", "code": "ACCEPTED"}
    except ContractViolation as failure:
        return {"accepted": False, "category": failure.category, "code": failure.code}


def repository_schema_registry(repository_root: Path) -> Dict[str, Mapping[str, Any]]:
    schema_root = repository_root / "schemas"
    return load_schema_documents(
        [
            schema_root / "asset-build-manifest-v2.schema.json",
            schema_root / "asset-build-manifest-v3.schema.json",
            schema_root / "unreal-import-plan-v1.schema.json",
            schema_root / "unreal-adapter-request-v1.schema.json",
            schema_root / "unreal-adapter-result-v1.schema.json",
        ]
    )


def verify_unreal_forgepack(package_path: Path, repository_root: Path) -> Dict[str, Any]:
    """Reopen and verify an executable production forgepack without Unreal.

    This is intentionally stricter than a ZIP checksum.  It validates the raw
    member inventory, repository and packaged contract identity, the complete
    manifest and plan schemas, plan relationships, and every payload checksum
    declared by either the executable plan or v3 manifest.
    """

    location = package_path.resolve()
    if not location.is_file():
        _fail("package", "MISSING_PACKAGE", "$/package", "Forgepack does not exist")
    package_bytes = location.read_bytes()
    registry = repository_schema_registry(repository_root.resolve())

    try:
        archive = zipfile.ZipFile(location, "r")
    except (OSError, zipfile.BadZipFile) as error:
        _fail("package", "INVALID_ZIP", "$/package", "Forgepack cannot be opened: %s" % error)

    with archive:
        members = list(archive.infolist())
        inventory = [
            {
                "path": member.filename,
                "directory": member.is_dir(),
                "encrypted": bool(member.flag_bits & 0x1),
                "compressionMethod": member.compress_type,
            }
            for member in members
        ]
        names = validate_archive_inventory(inventory)
        if archive.testzip() is not None:
            _fail("checksum", "ZIP_CRC_MISMATCH", "$/entries", "A packaged ZIP member failed its CRC check")
        if "adapters/unreal/import-plan.json" not in names:
            _fail("package", "MISSING_EXECUTABLE_PLAN", "$/entries", "Production Unreal package has no executable import plan")
        by_name = {member.filename: member for member in members if not member.is_dir()}

        def payload(name: str) -> bytes:
            if name not in by_name:
                _fail("package", "MISSING_PACKAGE_ENTRY", "$/entries", "Package is missing %s" % name)
            return archive.read(by_name[name])

        def document(name: str) -> Any:
            try:
                return json.loads(payload(name).decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as error:
                _fail("schema", "INVALID_JSON", "$/entries/%s" % name, "Packaged JSON is invalid: %s" % error)

        manifest_bytes = payload("manifest.json")
        recipe_bytes = payload("recipe.json")
        manifest = document("manifest.json")
        plan = document("adapters/unreal/import-plan.json")
        validate_manifest_v3(manifest, registry)
        validate_plan(plan, registry)

        for schema_id, package_name in CONTRACT_PACKAGE_PATHS.items():
            packaged_schema = document(package_name)
            if stable_json(packaged_schema) != stable_json(registry[schema_id]):
                _fail("schema", "PACKAGED_SCHEMA_MISMATCH", "$/entries/%s" % package_name, "Packaged contract differs from repository source")

        source = plan["source"]
        exact_source = {
            "manifestVersion": manifest["schemaVersion"],
            "manifestContractVersion": manifest["manifestContractVersion"],
            "familyId": manifest["familyId"],
            "familySlug": manifest["familySlug"],
            "buildId": manifest["buildId"],
            "targetProfile": manifest["targetProfile"],
            "technicalEligibility": manifest["technicalEligibility"],
            "approvalStatus": manifest["approvalStatus"],
            "packageDisposition": manifest["packageDisposition"],
            "recipeChecksum": manifest["recipeChecksum"],
        }
        for key, expected in exact_source.items():
            if source.get(key) != expected:
                _fail("package", "PLAN_MANIFEST_MISMATCH", "$/source/%s" % key, "Plan source identity differs from manifest")
        if source["manifestPath"] != "manifest.json" or source["manifestChecksum"] != sha256_bytes(manifest_bytes):
            _fail("checksum", "MANIFEST_CHECKSUM_MISMATCH", "$/source/manifestChecksum", "Plan manifest checksum differs from packaged bytes")
        if source["recipePath"] != "recipe.json" or source["recipeFileChecksum"] != sha256_bytes(recipe_bytes):
            _fail("checksum", "RECIPE_CHECKSUM_MISMATCH", "$/source/recipeFileChecksum", "Plan recipe checksum differs from packaged bytes")

        checked: Dict[str, str] = {}

        def check_declared(name: str, checksum: str, origin: str) -> None:
            safe_package_path(name, origin)
            actual = sha256_bytes(payload(name))
            if actual != checksum:
                _fail("checksum", "CHECKSUM_MISMATCH", origin, "Checksum mismatch for %s" % name)
            previous = checked.get(name)
            if previous is not None and previous != checksum:
                _fail("package", "DUPLICATE_PACKAGE_IDENTITY", origin, "Conflicting checksum declarations for %s" % name)
            checked[name] = checksum

        for index, entry in enumerate(plan["packageEntries"]):
            check_declared(entry["path"], entry["checksum"], "$/packageEntries/%d" % index)
        for material_index, material in enumerate(manifest["materials"]):
            for channel_index, channel in enumerate(material["channels"]):
                check_declared(channel["path"], channel["checksum"], "$/materials/%d/channels/%d" % (material_index, channel_index))
        for variant_index, variant in enumerate(manifest["variants"]):
            for lod_index, lod in enumerate(variant["lods"]):
                check_declared(lod["path"], lod["checksum"], "$/variants/%d/lods/%d" % (variant_index, lod_index))
            for evidence_index, evidence in enumerate(variant["evidence"]):
                check_declared(evidence["path"], evidence["checksum"], "$/variants/%d/evidence/%d" % (variant_index, evidence_index))
        board = manifest["familyReview"]
        check_declared(board["boardPath"], board["boardChecksum"], "$/familyReview/boardChecksum")

        recipe = document("recipe.json")
        if not isinstance(recipe, dict) or not isinstance(recipe.get("spec"), dict) or not isinstance(recipe.get("selectedCandidate"), dict):
            _fail("schema", "INVALID_RECIPE", "$/recipe", "Recipe must contain the exact family spec and selected candidate")
        if recipe["spec"].get("family", {}).get("familyId") != manifest["familyId"] or recipe["selectedCandidate"].get("id") != manifest["candidateId"]:
            _fail("package", "RECIPE_MANIFEST_MISMATCH", "$/recipe", "Recipe family or candidate differs from manifest")
        validate_plan_package_source_parity(plan, manifest, recipe, payload, registry)

        return {
            "accepted": True,
            "fileName": location.name,
            "packageSha256": sha256_bytes(package_bytes),
            "packageBytes": len(package_bytes),
            "entryCount": len(names),
            "checkedPayloadCount": len(checked),
            "manifestChecksum": sha256_bytes(manifest_bytes),
            "recipeFileChecksum": sha256_bytes(recipe_bytes),
            "recipeChecksum": manifest["recipeChecksum"],
            "planChecksum": plan["integrity"]["planChecksum"],
            "familyId": manifest["familyId"],
            "familySlug": manifest["familySlug"],
            "buildId": manifest["buildId"],
            "targetProfile": manifest["targetProfile"],
            "visualEvidenceProvider": source["visualEvidenceProvider"],
            "familyBoardProviderClassification": source["familyBoardProviderClassification"],
            "renderRuntime": source["renderRuntime"],
            "variantStateCount": len(manifest["variants"]),
            "lodCount": sum(len(variant["lods"]) for variant in manifest["variants"]),
            "assetPlanCount": len(plan["assets"]),
            "materialPlanCount": len(plan["materials"]),
        }
