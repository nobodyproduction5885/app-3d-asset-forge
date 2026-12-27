"""Read-only verification of a standalone three-variant Unity HDRP v3 forgepack.

Uses the existing engine-independent schema/GLB/PNG validators. No Unity import,
collection wrapper, Unreal plan, extraction, install, or network access occurs.
Acceptance is package technical acceptance, never native or human art approval.
"""
from __future__ import annotations

import argparse
import base64
import copy
import hashlib
import io
import json
import math
import re
import struct
import sys
import zipfile
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "adapters" / "collections"))
sys.path.insert(0, str(ROOT / "adapters" / "unreal"))
from asset_forge_collections import json_bytes, registry  # noqa: E402
from asset_forge_contracts import (  # noqa: E402
    _accessor_values, _audit_glb_parts, _decode_png_rgba, _parse_glb,
    safe_package_path, stable_json, validate_archive_inventory,
    validate_json_schema, validate_manifest_v3,
)

MAX_BYTES = 512 * 1024 * 1024
MAX_ENTRY_BYTES = 64 * 1024 * 1024
MAX_ENTRIES = 4096
FORMAT = "asset-forge.unity-family-verification/1.0"
TARGET = "unity-hdrp-realtime"
FAMILY_SPEC_SCHEMA_ID = "https://nobodyworld.local/app-3d-asset-forge/schemas/asset-family-spec-v1.schema.json"
BASE_PATHS = {
    "recipe.json", "recipe.lock.json", "manifest.json", "validation.json",
    "validation.md", "family-review.json", "project-bindings.json",
    "provenance.json", "geometry-audit.json", "adapters/unity/material-packing.json",
    "adapters/unreal/material-packing.json", "docs/approval-checklist.md",
}


def sha(value):
    return hashlib.sha256(value).hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def same(actual, expected, label):
    require(stable_json(actual) == stable_json(expected), label + " differs")


def unique(values, label):
    require(len(values) == len({value.casefold() for value in values}), label + " collides")


def canonical_path(name):
    safe_package_path(name)
    require(not any(ord(char) < 32 or char in ':<>"|?*' for char in name), "Noncanonical ZIP path")
    for part in name.split("/"):
        require(not part.endswith((" ", ".")), "Noncanonical ZIP path suffix")
        require(not re.fullmatch(r"(?i)(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?", part), "Reserved ZIP path")
    return name


def read_payloads(data):
    """Validate original central/local names and bound expansion before reads."""
    require(22 <= len(data) <= MAX_BYTES and data[:4] == b"PK\x03\x04", "ZIP size/header invalid")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        infos = archive.infolist()
        require(0 < len(infos) <= MAX_ENTRIES, "ZIP entry count limit")
        require(sum(info.file_size for info in infos) <= MAX_BYTES, "ZIP expansion limit")
        for info in infos:
            require(info.orig_filename == info.filename, "ZIP name was truncated")
            canonical_path(info.orig_filename)
            require(not info.is_dir(), "ZIP directory entries are not produced by Forge")
            require((info.external_attr >> 16) & 0o170000 in (0, 0o100000), "ZIP nonregular entry")
            require(0 <= info.file_size <= MAX_ENTRY_BYTES, "ZIP entry expansion limit")
            require(not info.flag_bits & 1, "ZIP encryption forbidden")
        validate_archive_inventory([{"path": item.orig_filename, "directory": False,
            "encrypted": bool(item.flag_bits & 1), "compressionMethod": item.compress_type} for item in infos])
        payloads = {}
        for info in infos:
            with archive.open(info) as source:
                content = source.read(MAX_ENTRY_BYTES + 1)
            require(len(content) == info.file_size, "ZIP expanded length differs")
            payloads[info.filename] = content  # zipfile also validates local name and CRC.
    return payloads


def bounded_png(data):
    """Preflight inflation limits before the existing PNG decoder allocates."""
    require(len(data) >= 33 and data[:8] == b"\x89PNG\r\n\x1a\n", "PNG header invalid")
    require(data[12:16] == b"IHDR", "PNG IHDR missing")
    width, height = struct.unpack_from(">II", data, 16)
    channels = {0: 1, 2: 3, 4: 2, 6: 4}.get(data[25], 0)
    require(0 < width <= 4096 and 0 < height <= 4096 and data[24] == 8 and channels, "PNG dimensions/format unsupported")
    compressed = []
    offset = 8
    while offset < len(data):
        require(offset + 12 <= len(data), "PNG chunk truncated")
        length = struct.unpack_from(">I", data, offset)[0]
        end = offset + length + 12
        require(end <= len(data), "PNG chunk exceeds input")
        chunk_type = data[offset + 4:offset + 8]
        chunk = data[offset + 8:end - 4]
        require(zlib.crc32(chunk_type + chunk) & 0xffffffff == struct.unpack_from(">I", data, end - 4)[0], "PNG CRC differs")
        if chunk_type == b"IDAT":
            compressed.append(chunk)
        offset = end
    expected = (width * channels + 1) * height
    inflater = zlib.decompressobj()
    raw = inflater.decompress(b"".join(compressed), expected + 1)
    require(len(raw) == expected and inflater.eof and not inflater.unconsumed_tail and not inflater.unused_data, "PNG inflation size/stream differs")
    return width, height


def strict_glb(data):
    """Reject JSON ambiguity and extensions before invoking the shared decoder."""
    require(len(data) >= 28, "GLB truncated")
    length, kind = struct.unpack_from("<II", data, 12)
    require(kind == 0x4E4F534A and 20 + length <= len(data), "GLB JSON range invalid")
    document = json_bytes(data[20:20 + length].rstrip(b" "))
    require(isinstance(document, dict), "GLB document is not an object")
    offset = 20 + length
    require(offset + 8 <= len(data), "GLB BIN missing")
    binary_length, binary_kind = struct.unpack_from("<II", data, offset)
    require(binary_kind == 0x004E4942 and offset + 8 + binary_length == len(data), "GLB chunk inventory invalid")
    # The exporter emits a zero-strength optional emissive extension on axe
    # detail materials. It changes no rendered emission; required extensions
    # and any behavior-changing extension remain unsupported in this slice.
    require(not document.get("extensionsRequired") and set(document.get("extensionsUsed", [])) <= {"KHR_materials_emissive_strength"}, "Unsupported GLB extension")
    for material in document.get("materials", []):
        extensions = material.get("extensions", {})
        require(set(extensions) <= {"KHR_materials_emissive_strength"}, "Unsupported material extension")
        if extensions:
            same(extensions["KHR_materials_emissive_strength"], {"emissiveStrength": 0}, "Axe optional emission")
    for accessor in document.get("accessors", []):
        require(isinstance(accessor.get("count"), int) and not isinstance(accessor.get("count"), bool)
            and 0 <= accessor["count"] <= 1_000_000, "GLB accessor count limit")
    for image in document.get("images", []):
        uri = image.get("uri", "")
        require(uri.startswith("data:image/png;base64,"), "GLB embedded PNG required")
        bounded_png(base64.b64decode(uri.split(",", 1)[1], validate=True))
    parsed, binary = _parse_glb(data)
    same(parsed, document, "GLB strict parsing")
    return document, binary


def vector_audit(document, binary):
    """Match existing producer tangent tolerances and require complete normals."""
    triangles = 0
    inconsistent = 0
    for mesh in document.get("meshes", []):
        for primitive in mesh["primitives"]:
            attrs = primitive["attributes"]
            require(all(key in attrs for key in ("POSITION", "NORMAL", "TEXCOORD_0", "TANGENT")), "Missing normal/UV/tangent")
            values = {key: _accessor_values(document, binary, attrs[key], key)[1] for key in ("POSITION", "NORMAL", "TEXCOORD_0", "TANGENT")}
            positions, normals, uvs, tangents = (values[key] for key in ("POSITION", "NORMAL", "TEXCOORD_0", "TANGENT"))
            require(len(positions) > 0 and len({len(value) for value in values.values()}) == 1, "Attribute vertex counts differ")
            for normal, tangent in zip(normals, tangents):
                require(abs(math.sqrt(sum(value * value for value in normal)) - 1) <= .001, "Non-unit normal")
                require(abs(math.sqrt(sum(value * value for value in tangent[:3])) - 1) <= .001, "Non-unit tangent")
                require(abs(sum(normal[axis] * tangent[axis] for axis in range(3))) <= .001, "Non-orthogonal tangent")
            require("indices" in primitive, "Production GLB requires indexed triangles")
            indices = [row[0] for row in _accessor_values(document, binary, primitive["indices"], "indices")[1]]
            for offset in range(0, len(indices), 3):
                a, b, c = indices[offset:offset + 3]
                du1, dv1 = (uvs[b][axis] - uvs[a][axis] for axis in range(2))
                du2, dv2 = (uvs[c][axis] - uvs[a][axis] for axis in range(2))
                determinant = du1 * dv2 - du2 * dv1
                require(abs(determinant) * .5 > 1e-12, "Zero-area UV triangle")
                expected = [((positions[b][axis] - positions[a][axis]) * dv2 - (positions[c][axis] - positions[a][axis]) * dv1) / determinant for axis in range(3)]
                length = math.sqrt(sum(value * value for value in expected))
                tangent_length = math.sqrt(sum(value * value for value in tangents[a][:3]))
                dot = abs(sum(expected[axis] * tangents[a][axis] for axis in range(3)) / (length * tangent_length)) if length and tangent_length else 0
                inconsistent += dot < .7
                triangles += 1
    tolerance = max(1, math.ceil(triangles * .2))
    require(inconsistent <= tolerance, "UV-inconsistent tangent budget exceeded")
    return {"triangles": triangles, "uvInconsistent": inconsistent, "allowedUvInconsistent": tolerance,
        "nonUnitNormals": 0, "nonUnitTangents": 0, "nonOrthogonalTangents": 0}


def material_identity_guard(document, seen, source):
    """Name-keyed Unity material persistence must never silently select first.

    Resolve texture/image/sampler indices before comparison: those local GLB
    indices are not stable identities across files. Keep exact JSON numbers.
    """
    for material in document.get("materials", []):
        name = material.get("name")
        require(isinstance(name, str) and name, "Unnamed production material")
        resolved = copy.deepcopy(material)
        for owner in (resolved, resolved.get("pbrMetallicRoughness", {})):
            for key, value in list(owner.items()):
                if key.endswith("Texture") and isinstance(value, dict) and "index" in value:
                    texture = document["textures"][value["index"]]
                    image = document["images"][texture["source"]]
                    sampler = document["samplers"][texture["sampler"]]
                    owner[key] = {**{k: v for k, v in value.items() if k != "index"},
                        "resolvedTexture": {k: v for k, v in texture.items() if k not in {"source", "sampler"}},
                        "resolvedImage": {**{k: v for k, v in image.items() if k != "uri"}, "imageSha256": sha(base64.b64decode(image["uri"].split(",", 1)[1], validate=True))},
                        "resolvedSampler": sampler}
        signature = sha(json.dumps(resolved, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8"))
        previous = seen.get(name)
        require(previous is None or previous["sha256"] == signature,
            "Material name has conflicting definitions: %s (%s, %s)" % (name, previous["source"] if previous else "", source))
        seen[name] = {"sha256": signature, "source": source}


def selection_key(selection):
    return selection["construction"] + "-" + selection["condition"]


def verify_family(data):
    payloads = read_payloads(data)
    require(BASE_PATHS <= payloads.keys(), "Missing standalone package metadata")
    documents = {path: json_bytes(content) for path, content in payloads.items() if path.endswith(".json")}
    manifest = documents["manifest.json"]
    contracts = registry()
    validate_manifest_v3(manifest, contracts)
    require(manifest["targetProfile"] == TARGET and manifest["quality"] == "game-ready", "Wrong Unity target/quality")
    require(manifest["technicalEligibility"] == "passed" and manifest["approvalStatus"] == "eligible-for-review"
        and manifest["packageDisposition"] == "ordinary-review", "Blocked or ineligible package")
    require(manifest["generatorStage"] == "realtime-production" and manifest["supportedQualityCeiling"] == "game-ready", "Unsupported generator stage")
    review = manifest["familyReview"]
    board = review["board"]
    require(review["automatedTechnicalStatus"] == "passed" and review["technicalMetrics"]["familyMutationBudget"] == "passed", "Family technical status blocked")
    require(board["providerClassification"] == "production-webgl"
        and board["renderEnvironment"]["provider"] == "browser-family-board-webgl"
        and manifest["renderEnvironment"]["provider"] == "asset-forge-browser-evidence", "Nonproduction evidence provider")
    for environment in (manifest["renderEnvironment"], board["renderEnvironment"]):
        runtime = environment["runtime"]
        require(re.search(r"Chrome|Chromium|Edg|WebView|Tauri", runtime, re.I)
            and not re.search(r"node|vitest|fixture", runtime, re.I), "Nonproduction evidence runtime")
    recipe = documents["recipe.json"]
    require(set(recipe) == {"spec", "selectedCandidate"}, "Recipe fields differ")
    spec, candidate = recipe["spec"], recipe["selectedCandidate"]
    validate_json_schema(spec, FAMILY_SPEC_SCHEMA_ID, contracts)
    family = spec["family"]
    require(family["classification"]["archetype"] == "axe", "This bounded entrypoint supports the production axe family")
    for key in ("familyId", "familySlug"):
        same(family[key], manifest[key], "Recipe " + key)
    same(candidate["id"], manifest["candidateId"], "Candidate ID")
    same(candidate["familyId"], manifest["familyId"], "Candidate family")
    same(candidate["seed"], manifest["candidateSeed"], "Candidate seed")
    variants = manifest["variants"]
    require(len(variants) == 3, "Exactly three explicit variants are required")
    unique([variant["id"] for variant in variants], "Variant IDs")
    unique([variant["variantKey"] for variant in variants], "Variant keys")
    axes = {axis["key"]: axis["values"] for axis in family["variantAxes"]}
    for variant in variants:
        selection = variant["selection"]
        require(set(selection) == {"construction", "condition", "assetState"}, "Axe selection fields differ")
        require(selection["construction"] in axes.get("construction", []) and selection["condition"] in axes.get("condition", []), "Selection outside recipe axes")
        require(selection["assetState"] == variant["assetState"] == "complete", "Unsupported axe state")
        same(variant["variantKey"], selection_key(selection), "Variant selection key")
        same(variant["id"], "variant_" + sha((variant["variantKey"] + ":complete").encode("utf-8"))[:16], "Variant ID")
        require([lod["level"] for lod in variant["lods"]] == [0, 1, 2], "Exactly three ordered LODs required")
        require(variant["crossLodValidation"]["status"] != "blocked", "Cross-LOD validation blocked")
    same(review["identity"], {"selections": [v["selection"] for v in variants], "variantKeys": [v["variantKey"] for v in variants],
        "selectionKeys": [v["variantKey"] + ":" + v["assetState"] for v in variants]}, "Family selection identity")
    same(review["familyId"], manifest["familyId"], "Review family")
    same(review["buildId"], manifest["buildId"], "Review build")
    expected_paths = set(BASE_PATHS)
    declared_paths = []

    def checked(path, checksum=None):
        canonical_path(path)
        declared_paths.append(path)
        require(path in payloads, "Missing declared payload: " + path)
        expected_paths.add(path)
        content = payloads[path]
        if checksum is not None:
            require(sha(content) == checksum, "Payload checksum differs: " + path)
        return content

    same(bounded_png(checked(review["boardPath"], review["boardChecksum"])), (board["width"], board["height"]), "Board dimensions")
    require(review["boardChecksum"] == board["finalPngChecksum"], "Board checksum differs")
    material_records = manifest["materials"]
    unique([record["id"] for record in material_records], "Material IDs")
    by_material = {record["id"]: record for record in material_records}
    for record in material_records:
        same(json_bytes(checked("materials/" + record["id"] + "/material.json")), record, "Material record")
        unique([channel["channel"] for channel in record["channels"]], "Material channels")
        require({channel["channel"] for channel in record["channels"]} == {"base-color", "normal", "roughness", "metallic", "ambient-occlusion", "metallic-roughness"}, "Axe material channel inventory differs")
        for channel in record["channels"]:
            same(channel["materialId"], record["id"], "Texture material ID")
            texture = checked(channel["path"], channel["checksum"])
            bounded_png(texture)
            width, height, pixels = _decode_png_rgba(texture)
            require((width, height) == (channel["width"], channel["height"]) and sha(pixels) == channel["pixelChecksum"], "Texture pixels/dimensions differ")
    used_materials = set()
    material_definitions = {}
    summaries = []
    for variant in variants:
        material_ids = variant["materialIds"]
        require(set(material_ids) <= by_material.keys(), "Unknown variant material")
        records = [by_material[identity] for identity in material_ids]
        for record in records:
            same(record["selection"], variant["selection"], "Material selection")
            require(record["applicableAssetState"] == variant["assetState"], "Material asset state differs")
        policy = variant["lodPolicy"]
        require(policy["targetProfile"] == TARGET and policy["quality"] == "game-ready", "LOD policy target differs")
        require([level["level"] for level in policy["levels"]] == [0, 1, 2], "LOD policy levels differ")
        audits = []
        lod_summaries = []
        for lod in variant["lods"]:
            level = lod["level"]
            same(lod["path"], "models/%s/complete/lod%d.glb" % (variant["variantKey"], level), "LOD path")
            data_glb = checked(lod["path"], lod["checksum"])
            document, binary = strict_glb(data_glb)
            material_identity_guard(document, material_definitions, lod["path"])
            audit = _audit_glb_parts(data_glb, records)
            for key in ("identity", "metrics", "embeddedTextures", "texelDensity"):
                same(audit[key], lod[key], "GLB " + key + ": " + lod["path"])
            root = audit["identity"]["rootMetadata"]
            expected_root = {key: manifest[key] for key in ("familyId", "familySlug", "candidateId", "generatorVersion", "generatorStage", "supportedQualityCeiling")}
            expected_root.update(variantKey=variant["variantKey"], productionSelection=variant["selection"], lodLevel=level,
                pivotPolicy=manifest["productionPolicy"]["pivotPolicy"], units="meters", metersPerUnit=1, upAxis="+Y", forwardAxis="+Z",
                resolvedDetailProfile=policy["levels"][level]["detailProfile"])
            same(root, expected_root, "GLB root identity")
            require(audit["assetState"] == variant["assetState"], "GLB asset state differs")
            unique([part["nodeName"] for part in audit["parts"]], "GLB mesh names")
            for identity in ("sockets", "colliders"):
                unique([item["name"] for item in audit["identity"][identity]], "GLB " + identity)
            require(set(family["familyDna"]["requiredSockets"]) <= set(audit["metrics"]["socketNames"]), "Required socket missing")
            for collider in audit["identity"]["colliders"]:
                require(collider["type"] in {"box", "capsule", "cylinderMesh"} and collider["lodIndependent"]
                    and collider["sourceState"] == "complete" and all(value > 0 for value in collider["dimensions"].values()), "Unsupported collider identity")
            require(audit["metrics"]["colliderCount"] > 0, "Collider missing")
            actual_materials = {binding["materialRecipeId"] for part in audit["parts"] for binding in part["materialBindings"]}
            require(actual_materials == set(material_ids), "GLB used material IDs differ")
            used_materials.update(actual_materials)
            metrics = audit["metrics"]
            require(all(metrics[key] == 0 for key in ("nonFinitePositions", "degenerateTriangles", "invalidIndexCount", "incompleteIndexTriangleRemainder", "nonFiniteUvs", "nonFiniteTangents", "invalidTangentHandedness")), "Geometry/attribute defect")
            require(all(metrics[key] == 1 for key in ("normalCoverage", "uvCoverage", "tangentCoverage")), "Incomplete normal/UV/tangent coverage")
            tangents = vector_audit(document, binary)
            require(lod["validationStatus"] != "blocked", "LOD validation blocked")
            require(not any(not item["withinPolicy"] and item["outsidePolicyDisposition"] == "block" for item in audit["texelDensity"]["primitives"]), "Blocking texel-density failure")
            same(lod["transitionGuidance"], {"minimum": [.45, .18, 0][level], "maximum": [1, .45, .18][level]}, "LOD transition guidance")
            same(lod["transitionGuidance"], policy["levels"][level]["transitionScreenCoverage"], "LOD policy transition")
            audits.append(audit)
            lod_summaries.append({"level": level, "path": lod["path"], "sha256": lod["checksum"], "triangles": metrics["triangleCount"],
                "vertices": metrics["vertexCount"], "sockets": metrics["socketCount"], "colliders": metrics["colliderCount"], "tangentAudit": tangents})
        unique([lod["checksum"] for lod in variant["lods"]], "LOD bytes")
        for level, audit in enumerate(audits):
            ratio = audit["triangleCount"] / audits[0]["triangleCount"]
            require(abs(ratio - variant["lods"][level]["reductionRatio"]) <= .00000051, "LOD reduction metadata differs")
            if level:
                require(audit["triangleCount"] < audits[level - 1]["triangleCount"] and audit["vertexCount"] < audits[level - 1]["vertexCount"], "LODs do not decrease")
                require([1, .18, .06][level] <= ratio <= [1, .9, .68][level], "LOD reduction outside production budget")
            for key in ("pivot", "semanticMaterialSlots", "sockets", "colliders"):
                same(audit["identity"][key], audits[0]["identity"][key], "Cross-LOD " + key)
            for axis, base in audits[0]["metrics"]["bounds"].items():
                require(base > 0 and abs(audit["metrics"]["bounds"][axis] - base) / base <= .12, "LOD bounds drift")
        for evidence in variant["evidence"]:
            bounded_png(checked(evidence["path"], evidence["checksum"]))
        summaries.append({"variantKey": variant["variantKey"], "assetState": variant["assetState"], "selection": variant["selection"], "lods": lod_summaries})
    require(used_materials == by_material.keys(), "Unused declared material")
    require(len(board["panels"]) == 3, "Family board panel count differs")
    for panel, variant in zip(board["panels"], variants):
        same(panel["variantKey"], variant["variantKey"], "Board variant")
        same(panel["assetState"], variant["assetState"], "Board asset state")
        same(panel["sourceSelection"], variant["selection"], "Board selection")
        same(panel["sourceGlbPath"], variant["lods"][0]["path"], "Board GLB path")
        same(panel["sourceGlbChecksum"], variant["lods"][0]["checksum"], "Board GLB checksum")
        same(panel["sourceMaterialRecords"], [{"id": identity, "checksum": sha(stable_json(by_material[identity]).encode("utf-8"))} for identity in variant["materialIds"]], "Board material records")
    unique(declared_paths, "Declared package paths")
    require(set(payloads) == expected_paths, "ZIP extras/omissions: " + repr(sorted(set(payloads) ^ expected_paths)))
    same(documents["family-review.json"], review, "Family-review mirror")
    same(documents["project-bindings.json"], spec["projectBindings"], "Project-bindings mirror")
    same(documents["geometry-audit.json"], [{key: variant[key] for key in ("variantKey", "assetState", "lods")} for variant in variants], "Geometry-audit mirror")
    lock = documents["recipe.lock.json"]
    expected_lock = {key: manifest[key] for key in ("compilerVersion", "generatorVersion", "generatorStage", "productionPolicy", "recipeChecksum", "targetProfile", "quality", "packageDisposition")}
    expected_lock.update(schemaVersion="3.0", historicalContractVersions=["1.0", "2.0", "3.0"],
        variants=[{key: variant[key] for key in ("variantKey", "selection", "assetState", "lodPolicy")} for variant in variants],
        familyBoard=board, familyMetrics=review["technicalMetrics"], materialRecords=material_records,
        finalByteAudits=[{"variantKey": v["variantKey"], "assetState": v["assetState"], "lods": [{key: lod[key] for key in ("level", "embeddedTextures", "texelDensity")} for lod in v["lods"]]} for v in variants])
    same(lock, expected_lock, "Recipe lock")
    validation = documents["validation.json"]
    require(validation["buildId"] == manifest["buildId"] and validation["familyId"] == manifest["familyId"]
        and validation["errors"] == 0 and not any(item["severity"] == "error" for item in validation["findings"]), "Validation report blocked or foreign")
    for variant_report in validation["variantValidations"]:
        require(variant_report["errors"] == 0 and not any(item["severity"] == "error" for item in variant_report["findings"]), "Variant report blocked")
    require(len(validation["variantValidations"]) == 3, "Variant validation count differs")
    requests = [{"selection": v["selection"], "variantKey": v["variantKey"], "selectionKey": v["variantKey"] + ":" + v["assetState"]} for v in variants]
    recipe_identity = {"manifestContractVersion": manifest["manifestContractVersion"], "spec": spec,
        "candidate": {key: candidate[key] for key in ("id", "familyId", "seed", "parameters")}, "requests": requests,
        "targetProfile": manifest["targetProfile"], "compilerVersion": manifest["compilerVersion"], "generatorVersion": manifest["generatorVersion"],
        "policy": variants[0]["lodPolicy"], "materialRecords": material_records, "renderProfile": manifest["resolvedRenderProfile"],
        "familyBoard": board, "familyMetrics": review["technicalMetrics"], "historicalContractVersions": ["1.0", "2.0", "3.0"]}
    checksum = sha(stable_json(recipe_identity).encode("utf-8"))
    require(manifest["recipeChecksum"] == checksum and manifest["buildId"] == "build_" + checksum[:20], "Recipe/build checksum differs")
    return {"schemaVersion": FORMAT, "status": "accepted", "archiveSha256": sha(data), "manifestSha256": sha(payloads["manifest.json"]),
        "familyId": manifest["familyId"], "buildId": manifest["buildId"], "targetProfile": TARGET, "quality": "game-ready",
        "variantCount": 3, "lodCount": 9, "manifest": manifest, "recipe": recipe, "recipeLock": lock, "variants": summaries,
        "entries": [{"path": path, "sha256": sha(value), "size": len(value)} for path, value in sorted(payloads.items())],
        "checks": {"zipSafety": "passed", "exactInventory": "passed", "manifestSchema": "passed", "recipeIdentity": "passed",
            "finalGlbBytes": "passed", "materialTextures": "passed", "materialNameIdentity": "passed", "normalUvTangent": "passed", "socketCollider": "passed", "threeByThreeLods": "passed"},
        "nativeEngineAcceptance": "not-run", "humanArtApproval": "not-claimed"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["verify"])
    parser.add_argument("package", type=Path)
    parser.add_argument("--json", action="store_true", help="Emit machine-readable JSON (also the default)")
    args = parser.parse_args()
    try:
        require(args.package.stat().st_size <= MAX_BYTES, "ZIP size limit")
        report = verify_family(args.package.read_bytes())
    except (ValueError, OSError, KeyError, IndexError, TypeError, AttributeError, ArithmeticError, struct.error, zipfile.BadZipFile, RuntimeError, zlib.error) as error:
        print(json.dumps({"schemaVersion": FORMAT, "status": "rejected", "error": {"code": "INVALID_UNITY_FAMILY_PACKAGE", "message": str(error)}}, ensure_ascii=True))
        return 1
    print(json.dumps(report, ensure_ascii=True, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
