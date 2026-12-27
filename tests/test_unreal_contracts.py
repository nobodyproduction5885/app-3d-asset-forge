"""Standard-library tests for the pure Unreal contract module."""

from __future__ import annotations

import copy
import base64
import hashlib
import json
import math
import struct
import sys
import unittest
import zlib
from pathlib import Path
from unittest import mock


REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPOSITORY_ROOT / "adapters" / "unreal"))

import asset_forge_contracts as contracts  # noqa: E402
from asset_forge_contracts import (  # noqa: E402
    ContractViolation,
    classify_scoped_operation_disposition,
    plan_checksum,
    repository_schema_registry,
    scope_plan_for_request,
    validate_archive_inventory,
    validate_plan_package_source_parity,
    validate_request,
    validate_result,
)


def _sha256(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def _synthetic_png(pixel: bytes = b"\x11\x22\x33\xff") -> bytes:
    def chunk(name: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + name + data + struct.pack(">I", zlib.crc32(name + data) & 0xFFFFFFFF)

    header = struct.pack(">IIBBBBB", 1, 1, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(b"\0" + pixel)) + chunk(b"IEND", b"")


def _synthetic_glb(lod_level: int) -> bytes:
    positions = struct.pack("<9f", 0, 0, 0, 1, 0, 0, 0, 1, 0)
    indices = struct.pack("<3H", 0, 1, 2)
    binary = positions + indices
    padded_binary = binary + b"\0" * ((4 - len(binary) % 4) % 4)
    selection = {"construction": "forged-iron", "condition": "used", "assetState": "complete"}
    document = {
        "asset": {"version": "2.0"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [
            {
                "name": "AssetForgeRoot",
                "children": [1],
                "extras": {
                    "assetForge": True,
                    "familyId": "family",
                    "familySlug": "family",
                    "candidateId": "candidate",
                    "variantKey": "forged-iron-used",
                    "productionSelection": selection,
                    "assetState": "complete",
                    "lodLevel": lod_level,
                    "pivotPolicy": "handheld-grip-origin-v1",
                    "units": "meters",
                    "metersPerUnit": 1,
                    "upAxis": "+Y",
                    "forwardAxis": "+Z",
                    "generatorVersion": "3.0.0",
                    "generatorStage": "realtime-production",
                    "supportedQualityCeiling": "game-ready",
                    "resolvedDetailProfile": {"profile": "fixture"},
                    "materialSlots": ["mat"],
                    "colliderPolicy": "compound-collider-v1",
                },
            },
            {
                "name": "head",
                "mesh": 0,
                "matrix": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 2, 3, 1],
            },
        ],
        "meshes": [{"name": "head", "primitives": [{"attributes": {"POSITION": 0}, "indices": 1, "material": 0, "mode": 4}]}],
        "materials": [{
            "name": "mat",
            "extras": {
                "materialRecipeId": "mat",
                "textureBindings": {
                    "baseColor": "textures/mat-base-color.png",
                    "normal": "textures/mat-normal.png",
                    "roughness": "textures/mat-roughness.png",
                    "metallic": "textures/mat-metallic.png",
                    "ambientOcclusion": "textures/mat-ambient-occlusion.png",
                    "metallicRoughness": "textures/mat-metallic-roughness.png",
                },
                "standardTextureBindings": {
                    "baseColor": "textures/mat-base-color.png",
                    "metallicRoughness": "textures/mat-metallic-roughness.png",
                    "normal": "textures/mat-normal.png",
                    "occlusion": "textures/mat-ambient-occlusion.png",
                },
            },
            "pbrMetallicRoughness": {"baseColorTexture": {"index": 0, "texCoord": 0}, "metallicRoughnessTexture": {"index": 1, "texCoord": 0}},
            "normalTexture": {"index": 2, "texCoord": 0},
            "occlusionTexture": {"index": 3, "texCoord": 0},
        }],
        "images": [
            {"name": "mat/%s" % channel, "mimeType": "image/png", "uri": "data:image/png;base64," + base64.b64encode(_synthetic_png()).decode("ascii")}
            for channel in ("base-color", "metallic-roughness", "normal", "ambient-occlusion")
        ],
        "textures": [
            {"name": "mat/%s" % channel, "sampler": 0, "source": index}
            for index, channel in enumerate(("base-color", "metallic-roughness", "normal", "ambient-occlusion"))
        ],
        "samplers": [{"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3"},
            {"bufferView": 1, "componentType": 5123, "count": 3, "type": "SCALAR"},
        ],
        "bufferViews": [
            {"buffer": 0, "byteOffset": 0, "byteLength": len(positions)},
            {"buffer": 0, "byteOffset": len(positions), "byteLength": len(indices)},
        ],
        "buffers": [{"byteLength": len(binary)}],
    }
    raw_json = json.dumps(document, separators=(",", ":")).encode("utf-8")
    json_chunk = raw_json + b" " * ((4 - len(raw_json) % 4) % 4)
    total = 12 + 8 + len(json_chunk) + 8 + len(padded_binary)
    return (
        struct.pack("<4sII", b"glTF", 2, total)
        + struct.pack("<II", len(json_chunk), 0x4E4F534A)
        + json_chunk
        + struct.pack("<II", len(padded_binary), 0x004E4942)
        + padded_binary
    )


def _encode_synthetic_glb(document, binary: bytes) -> bytes:
    raw_json = json.dumps(document, separators=(",", ":")).encode("utf-8")
    json_chunk = raw_json + b" " * ((4 - len(raw_json) % 4) % 4)
    declared_binary = binary[:document["buffers"][0]["byteLength"]]
    binary_chunk = declared_binary + b"\0" * ((4 - len(declared_binary) % 4) % 4)
    total = 12 + 8 + len(json_chunk) + 8 + len(binary_chunk)
    return (
        struct.pack("<4sII", b"glTF", 2, total)
        + struct.pack("<II", len(json_chunk), 0x4E4F534A)
        + json_chunk
        + struct.pack("<II", len(binary_chunk), 0x004E4942)
        + binary_chunk
    )


def _synthetic_plan_source_fixture():
    payloads = {}
    png = _synthetic_png()
    channels = []
    for channel in ("base-color", "normal", "roughness", "metallic", "ambient-occlusion", "metallic-roughness"):
        path = "textures/mat-%s.png" % channel
        payloads[path] = png
        channels.append({
            "materialId": "mat",
            "channel": channel,
            "path": path,
            "checksum": _sha256(png),
            "pixelChecksum": _sha256(b"\x11\x22\x33\xff"),
            "width": 1,
            "height": 1,
            "bitDepth": 8,
        })
    material_record = {
        "id": "mat",
        "channels": channels,
        "textureResolution": {"width": 1, "height": 1},
        "desiredTexelDensityPixelsPerMeter": 1,
        "texelDensityPolicy": {"allowedTolerance": 1, "outsidePolicyDisposition": "warning"},
    }
    lods = []
    for level in range(3):
        path = "models/fixture-lod%d.glb" % level
        glb = _synthetic_glb(level)
        payloads[path] = glb
        audit = contracts._audit_glb_parts(glb, [material_record])
        lods.append({
            "level": level,
            "path": path,
            "checksum": _sha256(glb),
            "metrics": audit["metrics"],
            "transitionGuidance": {"minimum": 0, "maximum": (1, 0.5, 0.2)[level]},
            "identity": audit["identity"],
            "embeddedTextures": audit["embeddedTextures"],
            "texelDensity": audit["texelDensity"],
        })
    manifest = {
        "schemaVersion": "3.0",
        "manifestContractVersion": "3.0.0",
        "familyId": "family",
        "familySlug": "family",
        "candidateId": "candidate",
        "candidateSeed": 7,
        "buildId": "build_aaaaaaaaaaaaaaaaaaaa",
        "targetProfile": "unreal-realtime",
        "technicalEligibility": "passed",
        "approvalStatus": "eligible-for-review",
        "packageDisposition": "ordinary-review",
        "recipeChecksum": "a" * 64,
        "renderEnvironment": {"provider": "asset-forge-browser-evidence", "runtime": "Chromium 140"},
        "familyReview": {"board": {"providerClassification": "production-webgl", "renderEnvironment": {"provider": "browser-family-board-webgl"}}},
        "materials": [material_record],
        "variants": [{
            "id": "variant-complete",
            "variantKey": "forged-iron-used",
            "selection": {"construction": "forged-iron", "condition": "used", "assetState": "complete"},
            "assetState": "complete",
            "materialIds": ["mat"],
            "lods": lods,
        }],
    }
    recipe = {"spec": {"family": {"familyId": "family", "familySlug": "family"}}, "selectedCandidate": {"id": "candidate", "familyId": "family", "seed": 7}}
    payloads["manifest.json"] = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode("utf-8")
    payloads["recipe.json"] = json.dumps(recipe, sort_keys=True, separators=(",", ":")).encode("utf-8")
    for path in contracts.CONTRACT_PACKAGE_PATHS.values():
        payloads[path] = b"{}"
    read_bytes = lambda path: payloads[path]
    plan = contracts._expected_plan_from_package(manifest, recipe, read_bytes, "verified-reuse")
    return plan, manifest, recipe, read_bytes


class PureUnrealContractTests(unittest.TestCase):
    def test_numeric_canonicalization_matches_javascript_tofixed(self) -> None:
        self.assertEqual(445.215472, contracts._finite(445.2154725))
        self.assertEqual(-445.215472, contracts._finite(-445.2154725))
        self.assertEqual(703.554711, contracts._finite(703.5547105))
        self.assertEqual(1.0, contracts._finite(1.0000004))

    @classmethod
    def setUpClass(cls) -> None:
        cls.registry = repository_schema_registry(REPOSITORY_ROOT)

    def request(self):
        return {
            "schemaVersion": "1.2.0",
            "requestSchema": "asset-forge.unreal-request/1.2.0",
            "mode": "full",
            "packagePath": "fixture.forgepack.zip",
            "packageSha256": "a" * 64,
            "planChecksum": "b" * 64,
            "externalSourceAttestation": {
                "verificationScope": "external",
                "externalSourceCommitAttestation": "c" * 40,
                "externalSourceTreeAttestation": "d" * 40,
            },
            "expectedFixtureProject": "AssetForgeIssue3",
            "conflictPolicy": "verified-reuse",
        }

    def failed_result(self):
        return {
            "schemaVersion": "1.2.0",
            "resultSchema": "asset-forge.unreal-result/1.2.0",
            "adapterVersion": "1.2.0",
            "identity": {
                "packageSha256": None,
                "planChecksum": None,
                "manifestChecksum": None,
                "recipeFileChecksum": None,
                "recipeChecksum": None,
                "familyId": None,
                "familySlug": None,
                "buildId": None,
                "targetProfile": None,
                "conflictPolicy": None,
                "destinationRoot": None,
                "sourceAttestation": None,
                "engine": {"version": None, "build": None, "compatibleBuild": None, "branch": None},
                "fixture": {"expectedProject": None, "actualProject": None, "matched": None},
                "plugins": [],
                "mode": None,
            },
            "timestamps": {"startedAt": "2026-09-01T00:00:00.000Z", "completedAt": "2026-09-01T00:00:00.000Z"},
            "status": "failed",
            "disposition": "partial-failure",
            "completedStages": [],
            "verifiedAssets": [],
            "createdAssets": [],
            "replacedAssets": [],
            "mutatedAssets": [],
            "newActors": [],
            "rootAssemblies": [],
            "writeOperationCount": 0,
            "writeOperations": [],
            "saveOperationCount": 0,
            "saveOperations": [],
            "dirtyPackagesBefore": [],
            "dirtyPackagesAfter": [],
            "rollback": {"required": False, "recoverableAssets": [], "performed": False, "operations": []},
            "verification": {
                "importedSources": [],
                "nativeMeshes": [],
                "materials": [],
                "textures": [],
                "assemblies": [],
                "extraManagedAssets": [],
                "extraManagedActors": [],
                "lodFallbacks": [],
            },
            "errors": [{"code": "TEST_FAILURE", "category": "schema", "operation": "validate", "message": "test"}],
        }

    def successful_full_result(self):
        checksum = "a" * 64
        build_id = "build_" + "d" * 20
        root = "/Game/AssetForgeImports/family/%s" % build_id
        transform = {
            "locationCm": {"x": 0, "y": 0, "z": 0},
            "rotation": {"x": 0, "y": 0, "z": 0, "w": 1},
            "scale": {"x": 1, "y": 1, "z": 1},
        }
        root_transform = copy.deepcopy(transform)
        root_transform["rotation"] = {"x": 0, "y": 0, "z": -0.707107, "w": 0.707107}
        channels = ["base-color", "normal", "ambient-occlusion", "metallic-roughness"]
        result = self.failed_result()
        result.update({
            "timestamps": {"startedAt": "2026-09-01T00:00:00.000Z", "completedAt": "2026-09-01T00:01:00.000Z"},
            "status": "succeeded",
            "disposition": "verified-reuse",
            "completedStages": ["validate", "lod-sources", "native-assets", "textures", "materials", "sockets", "collision", "placement", "save", "inspect"],
            "verifiedAssets": [root + "/Meshes/SM_part"],
            "rootAssemblies": ["AF_Family_Build_Variant"],
            "errors": [],
        })
        result["identity"] = {
            "packageSha256": checksum,
            "planChecksum": checksum,
            "manifestChecksum": checksum,
            "recipeFileChecksum": checksum,
            "recipeChecksum": checksum,
            "familyId": "family",
            "familySlug": "family",
            "buildId": build_id,
            "targetProfile": "unreal-realtime",
            "conflictPolicy": "verified-reuse",
            "destinationRoot": root,
            "sourceAttestation": {
                "verificationScope": "external",
                "externalSourceCommitAttestation": "b" * 40,
                "externalSourceTreeAttestation": "c" * 40,
            },
            "engine": {"version": "5.3.2", "build": "5.3.2-29314046+++UE5+Release-5.3", "compatibleBuild": "5.3.0", "branch": "UE5+Release-5.3"},
            "fixture": {"expectedProject": "AFFixture3", "actualProject": "AFFixture3", "matched": True},
            "plugins": [
                {"name": "InterchangeEditor", "enabled": True, "required": True},
                {"name": "PythonScriptPlugin", "enabled": True, "required": True},
                {"name": "EditorScriptingUtilities", "enabled": True, "required": True},
            ],
            "mode": "full",
        }
        result["verification"] = {
            "importedSources": [{
                "assetClass": "StaticMesh",
                "assetPath": root + "/Sources/LOD0/source",
                "sourcePackagePath": "models/fixture.glb",
                "sourceChecksum": checksum,
                "packageFileSha256": checksum,
                "geometryFingerprint": checksum,
                "metadata": {"familyId": "family", "buildId": build_id, "variantKey": "variant", "assetState": "complete", "lodLevel": 0, "packageSha256": checksum, "planChecksum": checksum},
            }],
            "nativeMeshes": [{
                "assetPath": root + "/Meshes/SM_part",
                "assetClass": "StaticMesh",
                "identityMetadata": "identity",
                "packageFileSha256": checksum,
                "lods": [
                    {"level": level, "triangleCount": 1, "vertexCount": 3, "geometryFingerprint": checksum, "screenSize": screen_size, "boundsMinCm": {"x": 0, "y": 0, "z": 0}, "boundsMaxCm": {"x": 1, "y": 1, "z": 1}}
                    for level, screen_size in enumerate((1, 0.5, 0.2))
                ],
                "materialSlots": [root + "/Materials/MI_material"],
                "sockets": [],
                "collision": [],
            }],
            "materials": [{
                "assetPath": root + "/Materials/MI_material",
                "assetClass": "MaterialInstanceConstant",
                "identityMetadata": "identity",
                "packageFileSha256": checksum,
                "parentMaterial": root + "/Materials/M_material",
                "parentIdentityMetadata": "parent-identity",
                "parentPackageFileSha256": checksum,
                "sourceMaterial": root + "/Sources/LOD0/material",
                "graphExpressionCount": 4,
                "textureBindings": [
                    {"channel": channel, "assetPath": root + "/Textures/T_" + channel.replace("-", "_"), "samplerType": "color" if channel == "base-color" else "normal" if channel == "normal" else "masks"}
                    for channel in channels
                ],
                "emissiveConnected": False,
                "emissiveOutput": 0,
            }],
            "textures": [
                {
                    "assetPath": root + "/Textures/T_" + channel.replace("-", "_"),
                    "assetClass": "Texture2D",
                    "identityMetadata": "identity",
                    "packageFileSha256": checksum,
                    "sourceMaterial": root + "/Sources/LOD0/material",
                    "textureSetId": "material",
                    "channel": channel,
                    "width": 64,
                    "height": 64,
                    "srgb": channel == "base-color",
                    "compression": "normal-map" if channel == "normal" else "default" if channel == "base-color" else "masks",
                    "greenChannel": "flip-for-directx" if channel == "normal" else "unchanged",
                    "adjustBrightness": 1,
                }
                for channel in channels
            ],
            "assemblies": [{
                "rootId": "AF_Family_Build_Variant_Root",
                "rootActorLabel": "AF_Family_Build_Variant",
                "rootActorClass": "StaticMeshActor",
                "level": "/Game/AssetForgeAcceptance",
                "rootTransform": root_transform,
                "rootMeshPath": root + "/Meshes/SM_part",
                "identityTag": "identity",
                "childPolicy": "attach-keep-relative-destroy-children-before-root",
                "meshLocalTransformDisposition": "baked-into-imported-mesh",
                "rootSemanticCorrection": copy.deepcopy(contracts.ROOT_SEMANTIC_CORRECTION),
                "finalSemanticForwardVector": {"x": 1, "y": 0, "z": 0},
                "finalSemanticUpVector": {"x": 0, "y": 0, "z": 1},
                "finalSemanticLeftVector": {"x": 0, "y": -1, "z": 0},
                "actualSemanticForwardVector": {"x": 1, "y": 0, "z": 0},
                "actualSemanticUpVector": {"x": 0, "y": 0, "z": 1},
                "actualSemanticLeftVector": {"x": 0, "y": -1, "z": 0},
                "sourceAggregateBounds": {"minimum": {"x": 0, "y": 0, "z": 0}, "maximum": {"x": 0.01, "y": 0.01, "z": 0.01}},
                "expectedImportedMeshAggregateBounds": {"minimumCm": {"x": 0, "y": 0, "z": 0}, "maximumCm": {"x": 1, "y": 1, "z": 1}},
                "actualImportedMeshAggregateBounds": {"minimumCm": {"x": 0, "y": 0, "z": 0}, "maximumCm": {"x": 1, "y": 1, "z": 1}},
                "expectedSemanticWorldAggregateBounds": {"minimumCm": {"x": 0, "y": -1, "z": 0}, "maximumCm": {"x": 1, "y": 0, "z": 1}},
                "actualSemanticWorldAggregateBounds": {"minimumCm": {"x": 0, "y": -1, "z": 0}, "maximumCm": {"x": 1, "y": 0, "z": 1}},
                "sourceParts": [{"partName": "part", "sourceCenterMeters": {"x": 0.005, "y": 0.005, "z": 0.005}, "sourceExtentsMeters": {"x": 0.005, "y": 0.005, "z": 0.005}, "expectedImportedMeshCenterCm": {"x": 0.5, "y": 0.5, "z": 0.5}, "expectedImportedMeshExtentsCm": {"x": 0.5, "y": 0.5, "z": 0.5}, "expectedSemanticWorldCenterCm": {"x": 0.5, "y": -0.5, "z": 0.5}, "expectedSemanticWorldExtentsCm": {"x": 0.5, "y": 0.5, "z": 0.5}}],
                "nativeParts": [{"partName": "part", "meshBounds": {"minimumCm": {"x": 0, "y": 0, "z": 0}, "maximumCm": {"x": 1, "y": 1, "z": 1}}, "actorLocalTransform": transform, "importedMeshCenterCm": {"x": 0.5, "y": 0.5, "z": 0.5}, "importedMeshExtentsCm": {"x": 0.5, "y": 0.5, "z": 0.5}, "semanticWorldCenterCm": {"x": 0.5, "y": -0.5, "z": 0.5}, "semanticWorldExtentsCm": {"x": 0.5, "y": 0.5, "z": 0.5}}],
                "sourceToNativeToleranceCm": 0.1,
                "directionalWitnessResult": "matched",
                "dispositionResult": "matched",
                "children": [],
            }],
            "extraManagedAssets": [],
            "extraManagedActors": [],
            "lodFallbacks": [],
        }
        return result

    def test_accepts_strict_request_and_result(self) -> None:
        self.assertEqual(validate_request(self.request(), self.registry)["schemaVersion"], "1.2.0")
        self.assertEqual(validate_result(self.failed_result(), self.registry)["status"], "failed")

    def test_plan_checksum_is_required_without_an_external_plan_path(self) -> None:
        request = self.request()
        self.assertNotIn("planPath", request)
        validate_request(request, self.registry)

        del request["planChecksum"]
        with self.assertRaises(ContractViolation):
            validate_request(request, self.registry)

    def test_glb_part_audit_derives_parent_transform_bounds_material_and_checksums(self) -> None:
        audit = contracts._audit_glb_parts(_synthetic_glb(0))
        self.assertEqual((audit["triangleCount"], audit["vertexCount"]), (1, 3))
        self.assertEqual(len(audit["parts"]), 1)
        part = audit["parts"][0]
        self.assertEqual((part["nodeIndex"], part["meshIndex"], part["parentNodeIndex"]), (1, 0, 0))
        self.assertEqual(part["sourceWorldTransform"]["transform"]["position"], {"x": 1, "y": 2, "z": 3})
        self.assertEqual(part["sourceLocalBounds"], {"minimum": {"x": 0, "y": 0, "z": 0}, "maximum": {"x": 1, "y": 1, "z": 0}})
        self.assertEqual(part["expectedSourceWorldBounds"], {"minimum": {"x": 1, "y": 2, "z": 3}, "maximum": {"x": 2, "y": 3, "z": 3}})
        self.assertEqual(part["materialBindings"], [{"materialName": "mat", "materialRecipeId": "mat"}])
        self.assertRegex(part["geometryChecksum"], r"^[a-f0-9]{64}$")
        self.assertRegex(part["transformChecksum"], r"^[a-f0-9]{64}$")

    def test_glb_material_audit_retains_index_order_duplicates_and_interchange_suffixes(self) -> None:
        document, binary = contracts._parse_glb(_synthetic_glb(0))
        document["materials"].extend([
            {"name": "mat1", "extras": {"materialRecipeId": "recipe-1"}},
            {"name": "MAT", "extras": {"materialRecipeId": "recipe-2"}},
        ])
        audit = contracts._audit_glb_parts(_encode_synthetic_glb(document, binary))

        self.assertEqual(audit["materials"], [
            {"gltfMaterialIndex": 0, "materialName": "mat", "materialRecipeId": "mat"},
            {"gltfMaterialIndex": 1, "materialName": "mat1", "materialRecipeId": "recipe-1"},
            {"gltfMaterialIndex": 2, "materialName": "MAT", "materialRecipeId": "recipe-2"},
        ])
        inventory = contracts._imported_source_inventory(audit, [{"id": "mat"}])
        self.assertEqual([entry["assetName"] for entry in inventory["materials"]], ["mat", "mat1", "MAT2"])
        self.assertEqual(inventory["meshes"], [{
            "sourceNodeIndex": 1,
            "sourceMeshIndex": 0,
            "assetName": "head",
            "assetClass": "StaticMesh",
        }])
        self.assertEqual(
            inventory["textureCandidateGroups"][0]["acceptedAssetNameCandidates"],
            ["mat-base-color", "mat_base-color", "mat_base_color"],
        )

    def test_plan_material_identity_uses_gltf_name_not_shared_texture_recipe(self) -> None:
        plan, _, _, _ = _synthetic_plan_source_fixture()
        dark_material = copy.deepcopy(plan["materials"][0])
        dark_material["materialInstanceId"] = "mat-dark"
        dark_material["sourceMaterialName"] = "mat-dark"
        dark_material["parentDestination"] = dark_material["parentDestination"].replace("M_mat", "M_mat_dark")
        dark_material["destination"] = dark_material["destination"].replace("MI_mat", "MI_mat_dark")
        for channel in dark_material["channels"]:
            channel["materialInstanceId"] = "mat-dark"
            if channel["nativeDestination"] is not None:
                channel["nativeDestination"] = channel["nativeDestination"].replace("T_mat_", "T_mat_dark_")
        plan["materials"] = [dark_material]

        asset = plan["assets"][0]
        asset["materialInstanceIds"] = ["mat-dark"]
        for part in asset["parts"]:
            part["materialInstanceIds"] = ["mat-dark"]
            for source in part["lodSources"]:
                for binding in source["sourceMaterialBindings"]:
                    binding["materialName"] = "mat-dark"

        for lod in asset["lods"]:
            lod["importedSourceInventory"]["materials"] = [{
                "gltfMaterialIndex": 0,
                "materialName": "mat-dark",
                "materialRecipeId": "mat",
                "assetName": "mat-dark",
                "assetClass": "Material",
            }]
        plan["integrity"]["planChecksum"] = plan_checksum(plan)

        with mock.patch.object(contracts, "validate_json_schema"):
            self.assertIs(contracts.validate_plan(plan, self.registry), plan)

    def test_source_to_unreal_transform_uses_authoritative_basis_change(self) -> None:
        source = {
            "position": {"x": 1, "y": 2, "z": 3},
            "rotation": {"x": 1, "y": 2, "z": 3, "w": -4},
            "scale": {"x": 5, "y": 6, "z": 7},
        }
        imported = contracts.source_transform_to_imported_mesh_local(source)
        semantic = contracts.source_transform_to_unreal_semantic(source)
        self.assertEqual(imported["locationCm"], {"x": 100, "y": 300, "z": 200})
        self.assertEqual(imported["scale"], {"x": 5, "y": 7, "z": 6})
        self.assertEqual(imported["rotation"], {
            "x": 0.182574,
            "y": 0.547723,
            "z": 0.365148,
            "w": 0.730296,
        })
        self.assertEqual(semantic["locationCm"], {"x": 300, "y": -100, "z": 200})
        self.assertEqual(semantic["scale"], {"x": 7, "y": 5, "z": 6})
        self.assertEqual(semantic["rotation"], {"x": 0.547723, "y": -0.182574, "z": 0.365148, "w": 0.730296})

    def test_pure_imported_source_inventory_comparison_fails_closed(self) -> None:
        inventory = {
            "meshes": [{"sourceNodeIndex": 1, "sourceMeshIndex": 0, "assetName": "head", "assetClass": "StaticMesh"}],
            "materials": [
                {"gltfMaterialIndex": 0, "materialName": "mat", "materialRecipeId": "mat", "assetName": "mat", "assetClass": "Material"},
                {"gltfMaterialIndex": 1, "materialName": "mat", "materialRecipeId": "mat", "assetName": "mat1", "assetClass": "Material"},
            ],
            "textureCandidateGroups": [{
                "imageIndex": 0,
                "textureIndex": 0,
                "gltfMaterialIndex": 0,
                "materialInstanceId": "mat",
                "semanticChannel": "base-color",
                "sourcePackageTexturePath": "textures/mat-base-color.png",
                "assetClass": "Texture2D",
                "acceptedAssetNameCandidates": ["mat-base-color", "mat_base_color"],
            }],
        }
        actual = [
            {"assetName": "head", "assetClass": "StaticMesh"},
            {"assetName": "mat", "assetClass": "Material"},
            {"assetName": "mat1", "assetClass": "Material"},
            {"assetName": "mat-base-color", "assetClass": "Texture2D"},
        ]
        self.assertEqual(contracts.compare_imported_source_inventory(inventory, actual), [])

        cases = {
            "missing-mesh": (actual[1:], "MISSING_IMPORTED_SOURCE_MESH"),
            "extra-mesh": (actual + [{"assetName": "tail", "assetClass": "StaticMesh"}], "EXTRA_IMPORTED_SOURCE_ASSET"),
            "missing-material": ([item for item in actual if item["assetName"] != "mat1"], "MISSING_IMPORTED_SOURCE_MATERIAL"),
            "extra-material": (actual + [{"assetName": "other", "assetClass": "Material"}], "EXTRA_IMPORTED_SOURCE_ASSET"),
            "missing-texture": (actual[:-1], "MISSING_IMPORTED_SOURCE_TEXTURE"),
            "extra-texture": (actual + [{"assetName": "unplanned", "assetClass": "Texture2D"}], "EXTRA_IMPORTED_SOURCE_ASSET"),
            "ambiguous-texture": (actual + [{"assetName": "mat_base_color", "assetClass": "Texture2D"}], "AMBIGUOUS_IMPORTED_SOURCE_TEXTURE"),
            "wrong-class": ([{"assetName": "head", "assetClass": "Material"}] + actual[1:], "WRONG_IMPORTED_SOURCE_CLASS"),
        }
        for name, (changed, expected_code) in cases.items():
            with self.subTest(name=name):
                codes = {item["code"] for item in contracts.compare_imported_source_inventory(inventory, changed)}
                self.assertIn(expected_code, codes)

    def test_glb_part_audit_rejects_numeric_strings_and_booleans(self) -> None:
        for replacement in ("1", True):
            with self.subTest(replacement=replacement):
                document, binary = contracts._parse_glb(_synthetic_glb(0))
                document["nodes"][1]["matrix"][12] = replacement
                with self.assertRaises(ContractViolation) as failure:
                    contracts._audit_glb_parts(_encode_synthetic_glb(document, binary))
                self.assertEqual(failure.exception.code, "PLAN_SOURCE_MISMATCH")

    def test_plan_package_source_parity_rejects_coherently_resealed_tampering(self) -> None:
        plan, manifest, recipe, read_bytes = _synthetic_plan_source_fixture()
        with mock.patch.object(contracts, "validate_manifest_v3"), mock.patch.object(contracts, "validate_plan"):
            self.assertIs(validate_plan_package_source_parity(plan, manifest, recipe, read_bytes, {}), plan)

            tampered = copy.deepcopy(plan)
            tampered["assets"][0]["parts"][0]["lodSources"][0]["sourceNodeIndex"] += 1
            tampered["integrity"]["planChecksum"] = plan_checksum(tampered)
            with self.assertRaises(ContractViolation) as failure:
                validate_plan_package_source_parity(tampered, manifest, recipe, read_bytes, {})
            self.assertEqual(failure.exception.code, "PLAN_SOURCE_MISMATCH")

            material_tamper = copy.deepcopy(plan)
            material_tamper["materials"][0]["channels"][0]["width"] += 1
            material_tamper["integrity"]["planChecksum"] = plan_checksum(material_tamper)
            with self.assertRaises(ContractViolation) as failure:
                validate_plan_package_source_parity(material_tamper, manifest, recipe, read_bytes, {})
            self.assertEqual(failure.exception.code, "PLAN_SOURCE_MISMATCH")

            inventory_cases = {}
            for key, entry in (
                ("mesh", {"sourceNodeIndex": 99, "sourceMeshIndex": 99, "assetName": "extra", "assetClass": "StaticMesh"}),
                ("material", {"gltfMaterialIndex": 99, "materialName": "extra", "materialRecipeId": "extra", "assetName": "extra", "assetClass": "Material"}),
                ("textureCandidateGroup", {
                    "imageIndex": 99,
                    "textureIndex": 99,
                    "gltfMaterialIndex": 0,
                    "materialInstanceId": "mat",
                    "semanticChannel": "base-color",
                    "sourcePackageTexturePath": "textures/extra.png",
                    "assetClass": "Texture2D",
                    "acceptedAssetNameCandidates": ["extra"],
                }),
            ):
                plural = {"mesh": "meshes", "material": "materials", "textureCandidateGroup": "textureCandidateGroups"}[key]
                missing = copy.deepcopy(plan)
                missing["assets"][0]["lods"][0]["importedSourceInventory"][plural].pop()
                missing["integrity"]["planChecksum"] = plan_checksum(missing)
                inventory_cases["missing-" + key] = missing
                extra = copy.deepcopy(plan)
                extra["assets"][0]["lods"][0]["importedSourceInventory"][plural].append(entry)
                extra["integrity"]["planChecksum"] = plan_checksum(extra)
                inventory_cases["extra-" + key] = extra

            for name, tampered_inventory in inventory_cases.items():
                with self.subTest(name=name), self.assertRaises(ContractViolation) as failure:
                    validate_plan_package_source_parity(tampered_inventory, manifest, recipe, read_bytes, {})
                self.assertEqual(failure.exception.code, "PLAN_SOURCE_MISMATCH")

    def test_plan_source_parity_rejects_resealed_embedded_png_and_channel_drift(self) -> None:
        plan, manifest, recipe, read_bytes = _synthetic_plan_source_fixture()
        source_path = manifest["variants"][0]["lods"][0]["path"]

        def reseal(changed_glb):
            changed_manifest = copy.deepcopy(manifest)
            changed_manifest["variants"][0]["lods"][0]["checksum"] = _sha256(changed_glb)
            payloads = {entry["path"]: read_bytes(entry["path"]) for entry in plan["packageEntries"]}
            payloads[source_path] = changed_glb
            payloads["manifest.json"] = json.dumps(changed_manifest, sort_keys=True, separators=(",", ":")).encode("utf-8")
            changed_plan = copy.deepcopy(plan)
            changed_plan["source"]["manifestChecksum"] = _sha256(payloads["manifest.json"])
            changed_plan["assets"][0]["lods"][0]["checksum"] = _sha256(changed_glb)
            for entry in changed_plan["packageEntries"]:
                if entry["path"] == source_path:
                    entry["checksum"] = _sha256(changed_glb)
                elif entry["path"] == "manifest.json":
                    entry["checksum"] = _sha256(payloads["manifest.json"])
            changed_plan["integrity"]["planChecksum"] = plan_checksum(changed_plan)
            return changed_plan, changed_manifest, lambda path: payloads[path]

        png_document, png_binary = contracts._parse_glb(read_bytes(source_path))
        png_document["images"][0]["uri"] = "data:image/png;base64," + base64.b64encode(_synthetic_png(b"\xaa\xbb\xcc\xff")).decode("ascii")
        channel_document, channel_binary = contracts._parse_glb(read_bytes(source_path))
        channel_document["materials"][0]["extras"]["standardTextureBindings"]["normal"] = "textures/wrong-normal.png"

        cases = {
            "embedded-png": _encode_synthetic_glb(png_document, png_binary),
            "material-channel": _encode_synthetic_glb(channel_document, channel_binary),
        }
        for name, changed_glb in cases.items():
            changed_plan, changed_manifest, changed_read = reseal(changed_glb)
            with self.subTest(name=name), mock.patch.object(contracts, "validate_manifest_v3"), mock.patch.object(contracts, "validate_plan"):
                with self.assertRaises(ContractViolation) as failure:
                    validate_plan_package_source_parity(changed_plan, changed_manifest, recipe, changed_read, {})
                self.assertEqual(failure.exception.code, "PLAN_SOURCE_MISMATCH")

    def test_rejects_unknown_fields_at_root_and_nested_levels(self) -> None:
        root = self.request()
        root["sourceCommit"] = "f" * 40
        with self.assertRaises(ContractViolation) as failure:
            validate_request(root, self.registry)
        self.assertEqual(failure.exception.code, "UNKNOWN_FIELD")

        nested = self.request()
        nested["externalSourceAttestation"]["packageBound"] = True
        with self.assertRaises(ContractViolation) as failure:
            validate_request(nested, self.registry)
        self.assertEqual(failure.exception.code, "UNKNOWN_FIELD")

    def test_result_relationships_fail_closed(self) -> None:
        no_errors = self.failed_result()
        no_errors["errors"] = []
        with self.assertRaises(ContractViolation):
            validate_result(no_errors, self.registry)

        reuse = self.failed_result()
        reuse["disposition"] = "verified-reuse"
        with self.assertRaises(ContractViolation):
            validate_result(reuse, self.registry)

        succeeded = self.failed_result()
        succeeded["status"] = "succeeded"
        with self.assertRaises(ContractViolation):
            validate_result(succeeded, self.registry)

        no_op_write = self.failed_result()
        no_op_write["status"] = "succeeded"
        no_op_write["disposition"] = "no-op"
        no_op_write["errors"] = []
        no_op_write["writeOperationCount"] = 1
        no_op_write["writeOperations"] = [{"sequence": 1, "kind": "asset-mutation", "target": "/Game/AssetForgeImports/F/B/A", "detail": "hidden write"}]
        with self.assertRaises(ContractViolation):
            validate_result(no_op_write, self.registry)

    def test_coordinate_basis_vectors_and_quaternions_match_unreal_semantics(self) -> None:
        self.assertEqual(contracts.source_point_to_unreal_semantic({"x": 0, "y": 0, "z": 0}), {"x": 0.0, "y": 0.0, "z": 0.0})
        self.assertEqual(contracts.source_point_to_unreal_semantic({"x": 0, "y": 1, "z": 0}), {"x": 0.0, "y": 0.0, "z": 100.0})
        self.assertEqual(contracts.source_point_to_unreal_semantic({"x": 0, "y": 0, "z": 1}), {"x": 100.0, "y": 0.0, "z": 0.0})
        self.assertEqual(contracts.source_point_to_unreal_semantic({"x": 1, "y": 0, "z": 0}), {"x": 0.0, "y": -100.0, "z": 0.0})
        self.assertEqual(contracts.source_point_to_unreal_semantic({"x": -1, "y": 0, "z": 0}), {"x": 0.0, "y": 100.0, "z": 0.0})
        self.assertEqual(
            contracts._multiply_basis(contracts.IMPORTED_MESH_TO_SEMANTIC_ROOT_BASIS, contracts.SOURCE_TO_IMPORTED_MESH_BASIS),
            [float(value) for value in contracts.NET_SOURCE_TO_UNREAL_SEMANTIC_BASIS],
        )
        transform = contracts.source_transform_to_unreal_semantic({
            "position": {"x": 1, "y": 2, "z": 3},
            "rotation": {"x": 0.1, "y": 0.2, "z": 0.3, "w": -0.4},
            "scale": {"x": 4, "y": 5, "z": 6},
        })
        self.assertEqual(transform["locationCm"], {"x": 300.0, "y": -100.0, "z": 200.0})
        self.assertEqual(transform["scale"], {"x": 6.0, "y": 4.0, "z": 5.0})
        self.assertGreaterEqual(transform["rotation"]["w"], 0)
        self.assertAlmostEqual(sum(value * value for value in transform["rotation"].values()), 1.0, places=5)
        half = math.sqrt(0.5)
        expected_rotations = {
            "x": {"x": 0.0, "y": 0.707107, "z": 0.0, "w": 0.707106},
            "y": {"x": 0.0, "y": 0.0, "z": -0.707107, "w": 0.707106},
            "z": {"x": -0.707107, "y": 0.0, "z": 0.0, "w": 0.707106},
        }
        for axis, expected in expected_rotations.items():
            source_rotation = {"x": 0, "y": 0, "z": 0, "w": half}
            source_rotation[axis] = half
            self.assertEqual(contracts.source_rotation_to_unreal_semantic(source_rotation), expected)

    def test_input_is_never_mutated(self) -> None:
        request = self.request()
        before = copy.deepcopy(request)
        validate_request(request, self.registry)
        self.assertEqual(request, before)

    def test_request_paths_cannot_escape_fixture_evidence_directory(self) -> None:
        for value in ("../fixture.forgepack.zip", "C:/fixture.forgepack.zip", "/tmp/fixture.forgepack.zip", "folder\\fixture.forgepack.zip"):
            request = self.request()
            request["packagePath"] = value
            with self.subTest(value=value), self.assertRaises(ContractViolation):
                validate_request(request, self.registry)

    def test_write_and_save_ledgers_must_match_counts_and_sequence(self) -> None:
        mismatched_count = self.failed_result()
        mismatched_count["writeOperationCount"] = 1
        with self.assertRaises(ContractViolation) as failure:
            validate_result(mismatched_count, self.registry)
        self.assertEqual(failure.exception.code, "INVALID_WRITE_OPERATION_COUNT")

        mismatched_sequence = self.failed_result()
        mismatched_sequence["writeOperationCount"] = 1
        mismatched_sequence["writeOperations"] = [{"sequence": 2, "kind": "asset-mutation", "target": "/Game/AssetForgeImports/F/B/A", "detail": "test"}]
        with self.assertRaises(ContractViolation) as failure:
            validate_result(mismatched_sequence, self.registry)
        self.assertEqual(failure.exception.code, "INVALID_WRITE_OPERATION_SEQUENCE")

    def test_result_accepts_material_parent_finalize_save_kind(self) -> None:
        result = self.failed_result()
        result["saveOperationCount"] = 1
        result["saveOperations"] = [{
            "sequence": 1,
            "kind": "material-parent-finalize-save",
            "target": "/Game/AssetForgeImports/family/build/Materials/M_material",
        }]
        validate_result(result, self.registry)

    def test_successful_full_result_semantics_fail_closed(self) -> None:
        validate_result(self.successful_full_result(), self.registry)

        cases = []

        reversed_time = self.successful_full_result()
        reversed_time["timestamps"] = {"startedAt": "2026-09-01T00:02:00.000Z", "completedAt": "2026-09-01T00:01:00.000Z"}
        cases.append(("timestamp-order", reversed_time))

        incomplete_identity = self.successful_full_result()
        incomplete_identity["identity"]["packageSha256"] = None
        cases.append(("incomplete-identity", incomplete_identity))

        fixture_mismatch = self.successful_full_result()
        fixture_mismatch["identity"]["fixture"]["actualProject"] = "DifferentFixture"
        cases.append(("fixture-mismatch", fixture_mismatch))

        wrong_plugins = self.successful_full_result()
        wrong_plugins["identity"]["plugins"][2] = copy.deepcopy(wrong_plugins["identity"]["plugins"][0])
        cases.append(("wrong-plugin-set", wrong_plugins))

        wrong_roots = self.successful_full_result()
        wrong_roots["rootAssemblies"] = ["AF_Different_Root"]
        cases.append(("root-reconciliation", wrong_roots))

        mismatched_assembly = self.successful_full_result()
        mismatched_assembly["verification"]["assemblies"][0]["dispositionResult"] = "mismatched"
        cases.append(("source-to-native-assembly-mismatch", mismatched_assembly))

        duplicate_identity = self.successful_full_result()
        duplicate_identity["verification"]["importedSources"].append(copy.deepcopy(duplicate_identity["verification"]["importedSources"][0]))
        cases.append(("duplicate-verification-identity", duplicate_identity))

        wrong_lods = self.successful_full_result()
        wrong_lods["verification"]["nativeMeshes"][0]["lods"][1]["level"] = 0
        cases.append(("exact-lod-levels", wrong_lods))

        wrong_reuse_policy = self.successful_full_result()
        wrong_reuse_policy["identity"]["conflictPolicy"] = "fail"
        cases.append(("verified-reuse-policy", wrong_reuse_policy))

        for mode in (None, "validate", "registry", "import", "placement", "save"):
            wrong_mode = self.successful_full_result()
            wrong_mode["identity"]["mode"] = mode
            cases.append(("verified-reuse-mode-%s" % mode, wrong_mode))

        for name, result in cases:
            with self.subTest(name=name), self.assertRaises(ContractViolation):
                validate_result(result, self.registry)

    def test_result_accepts_interchange_hyphens_but_rejects_object_paths(self) -> None:
        result = self.failed_result()
        result["verifiedAssets"] = ["/Game/AssetForgeImports/axe/build_deadbeef/Sources/rough-forged-head"]
        validate_result(result, self.registry)
        result["verifiedAssets"][0] += ".rough-forged-head"
        with self.assertRaises(ContractViolation):
            validate_result(result, self.registry)

    def test_archive_inventory_rejects_collisions_encryption_and_scripts(self) -> None:
        manifest = {"path": "manifest.json", "directory": False, "encrypted": False, "compressionMethod": 8}
        cases = [
            ([manifest, {"path": "MANIFEST.JSON", "directory": False, "encrypted": False, "compressionMethod": 8}], "DUPLICATE_PACKAGE_ENTRY"),
            ([manifest, {"path": "payload.bin", "directory": False, "encrypted": True, "compressionMethod": 8}], "ENCRYPTED_PACKAGE_ENTRY"),
            ([manifest, {"path": "payload.bin", "directory": False, "encrypted": False, "compressionMethod": 12}], "UNSUPPORTED_ZIP_COMPRESSION"),
            ([manifest, {"path": "scripts/run.py", "directory": False, "encrypted": False, "compressionMethod": 8}], "UNDECLARED_EXECUTABLE_ENTRY"),
            ([manifest, {"path": "../payload.bin", "directory": False, "encrypted": False, "compressionMethod": 8}], "UNSAFE_PACKAGE_PATH"),
        ]
        for inventory, code in cases:
            with self.subTest(code=code), self.assertRaises(ContractViolation) as failure:
                validate_archive_inventory(inventory)
            self.assertEqual(failure.exception.code, code)

    def test_archive_inventory_accepts_one_canonical_manifest_and_plan(self) -> None:
        names = validate_archive_inventory([
            {"path": "manifest.json", "directory": False, "encrypted": False, "compressionMethod": 8},
            {"path": "adapters/unreal/import-plan.json", "directory": False, "encrypted": False, "compressionMethod": 0},
            {"path": "geometry/axe.glb", "directory": False, "encrypted": False, "compressionMethod": 8},
        ])
        self.assertEqual(names, ["manifest.json", "adapters/unreal/import-plan.json", "geometry/axe.glb"])

    def test_scoped_disposition_uses_the_actual_operation_ledger(self) -> None:
        self.assertEqual(classify_scoped_operation_disposition(
            [{"kind": "actor-spawn"}, {"kind": "actor-transform"}], [], [], ["AF_Root"], 0, "deterministic-replacement", True
        ), "created")
        self.assertEqual(classify_scoped_operation_disposition(
            [{"kind": "asset-replace"}], ["/Game/Asset"], [], [], 0, "deterministic-replacement", True
        ), "deterministic-replacement")
        self.assertEqual(classify_scoped_operation_disposition([], [], [], [], 0, "verified-reuse", True), "no-op")

    def test_runtime_plan_selection_scopes_every_downstream_asset_and_material(self) -> None:
        plan = {
            "assets": [
                {
                    "placementId": "AF_A",
                    "variantKey": "forged-iron-used",
                    "assetState": "complete",
                    "materialInstanceIds": ["iron"],
                    "parts": [{"materialInstanceIds": ["wood"]}],
                },
                {
                    "placementId": "AF_B",
                    "variantKey": "forged-steel-new",
                    "assetState": "complete",
                    "materialInstanceIds": ["steel"],
                    "parts": [{"materialInstanceIds": ["wood-steel"]}],
                },
            ],
            "materials": [
                {"materialInstanceId": "iron"},
                {"materialInstanceId": "wood"},
                {"materialInstanceId": "steel"},
                {"materialInstanceId": "wood-steel"},
            ],
        }
        before = copy.deepcopy(plan)
        scoped = scope_plan_for_request(plan, {"variantKey": "forged-iron-used", "assetState": "complete"})
        self.assertEqual([asset["placementId"] for asset in scoped["assets"]], ["AF_A"])
        self.assertEqual([material["materialInstanceId"] for material in scoped["materials"]], ["iron", "wood"])
        self.assertEqual(plan, before)

        with self.assertRaises(ContractViolation) as failure:
            scope_plan_for_request(plan, {"variantKey": "missing", "assetState": "complete"})
        self.assertEqual(failure.exception.code, "REQUESTED_ASSET_NOT_FOUND")


if __name__ == "__main__":
    unittest.main()
