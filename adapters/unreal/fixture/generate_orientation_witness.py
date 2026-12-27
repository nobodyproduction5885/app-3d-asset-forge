"""Generate a disposable, asymmetric glTF orientation witness outside Git.

The three named box markers have distinct source-axis lengths. Unreal evidence
can therefore verify direction numerically from imported bounds instead of
accepting appearance or aggregate extents alone.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import struct
from pathlib import Path
from typing import Any, Dict, List


MARKERS = [
    {"name": "AF_Source_Up_PosY", "axis": "+Y", "lengthMeters": 3.0, "translation": [0.0, 1.5, 0.0], "scale": [0.1, 3.0, 0.1]},
    {"name": "AF_Source_Forward_PosZ", "axis": "+Z", "lengthMeters": 2.0, "translation": [0.0, 0.0, 1.0], "scale": [0.1, 0.1, 2.0]},
    {"name": "AF_Source_Left_PosX", "axis": "+X", "lengthMeters": 1.0, "translation": [0.5, 0.0, 0.0], "scale": [1.0, 0.1, 0.1]},
]


def _pad(value: bytes, byte: bytes) -> bytes:
    return value + byte * ((4 - len(value) % 4) % 4)


def witness_bytes() -> bytes:
    positions = [
        (-0.5, -0.5, -0.5), (0.5, -0.5, -0.5), (0.5, 0.5, -0.5), (-0.5, 0.5, -0.5),
        (-0.5, -0.5, 0.5), (0.5, -0.5, 0.5), (0.5, 0.5, 0.5), (-0.5, 0.5, 0.5),
    ]
    indices = [
        0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4,
        3, 7, 6, 3, 6, 2, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5,
    ]
    position_bytes = b"".join(struct.pack("<fff", *position) for position in positions)
    index_offset = len(position_bytes)
    binary = _pad(position_bytes + b"".join(struct.pack("<H", index) for index in indices), b"\0")
    meshes: List[Dict[str, Any]] = []
    nodes: List[Dict[str, Any]] = [{"name": "AF_OrientationWitness_Root", "children": [1, 2, 3]}]
    for index, marker in enumerate(MARKERS):
        meshes.append({"name": marker["name"], "primitives": [{"attributes": {"POSITION": 0}, "indices": 1, "mode": 4}]})
        nodes.append({
            "name": marker["name"], "mesh": index, "translation": marker["translation"], "scale": marker["scale"],
            "extras": {"assetForgeWitnessAxis": marker["axis"], "assetForgeWitnessLengthMeters": marker["lengthMeters"]},
        })
    document = {
        "asset": {"version": "2.0", "generator": "Asset Forge orientation witness v1.2"},
        "scene": 0, "scenes": [{"nodes": [0]}], "nodes": nodes, "meshes": meshes,
        "buffers": [{"byteLength": len(binary)}],
        "bufferViews": [
            {"buffer": 0, "byteOffset": 0, "byteLength": len(position_bytes), "target": 34962},
            {"buffer": 0, "byteOffset": index_offset, "byteLength": len(indices) * 2, "target": 34963},
        ],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": len(positions), "type": "VEC3", "min": [-0.5, -0.5, -0.5], "max": [0.5, 0.5, 0.5]},
            {"bufferView": 1, "componentType": 5123, "count": len(indices), "type": "SCALAR", "min": [0], "max": [7]},
        ],
        "extras": {
            "assetForgeWitnessVersion": "1.2.0",
            "requiredNetMapping": "(x,y,z)->(z,-x,y)",
            "expectedUnrealDirections": {"+Y": "+Z", "+Z": "+X", "+X": "-Y"},
        },
    }
    json_chunk = _pad(json.dumps(document, sort_keys=True, separators=(",", ":")).encode("utf-8"), b" ")
    total_length = 12 + 8 + len(json_chunk) + 8 + len(binary)
    return (
        struct.pack("<III", 0x46546C67, 2, total_length)
        + struct.pack("<II", len(json_chunk), 0x4E4F534A) + json_chunk
        + struct.pack("<II", len(binary), 0x004E4942) + binary
    )


def write_witness(output: Path) -> Dict[str, Any]:
    destination = output.resolve()
    repository_root = Path(__file__).resolve().parents[3]
    if not output.is_absolute() or destination == repository_root or repository_root in destination.parents:
        raise ValueError("Orientation witness output must be an absolute path outside the Git working tree.")
    destination.parent.mkdir(parents=True, exist_ok=True)
    payload = witness_bytes()
    destination.write_bytes(payload)
    return {
        "schemaVersion": "1.2.0", "path": str(destination), "sha256": hashlib.sha256(payload).hexdigest(),
        "markers": MARKERS, "expectedUnrealDirections": {"+Y": "+Z", "+Z": "+X", "+X": "-Y"},
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    print(json.dumps(write_witness(args.output), indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
