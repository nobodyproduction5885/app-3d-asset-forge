"""Standalone Unity package boundaries and independent production-byte tampering.

Unit cases need only stdlib. Set ASSET_FORGE_UNITY_FAMILY_ARCHIVE to the genuine
three-variant native export for the full package suite; absent evidence is an
explicit skip, never a production acceptance. No source or archive is changed.
"""
from __future__ import annotations

import copy
import io
import json
import os
from pathlib import Path
import struct
import sys
import unittest
import warnings
import zipfile
import zlib

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "adapters" / "unity"))
import asset_forge_family as family  # noqa: E402


def encode_json(value):
    return json.dumps(value, separators=(",", ":"), allow_nan=False).encode("utf-8")


def archive_bytes(entries):
    output = io.BytesIO()
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", UserWarning)
        with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            for name, content in entries:
                archive.writestr(name, content)
    return output.getvalue()


def encode_glb(document, binary):
    raw = encode_json(document)
    raw += b" " * (-len(raw) % 4)
    binary = binary[:document["buffers"][0]["byteLength"]]
    binary += b"\0" * (-len(binary) % 4)
    return struct.pack("<4sII", b"glTF", 2, 28 + len(raw) + len(binary)) + struct.pack("<II", len(raw), 0x4e4f534a) + raw + struct.pack("<II", len(binary), 0x004e4942) + binary


def vector_fixture():
    arrays = [([0, 0, 0, 1, 0, 0, 0, 1, 0], "VEC3", "f", 5126),
        ([0, 0, 1] * 3, "VEC3", "f", 5126), ([0, 0, 1, 0, 0, 1], "VEC2", "f", 5126),
        ([1, 0, 0, 1] * 3, "VEC4", "f", 5126), ([0, 1, 2], "SCALAR", "H", 5123)]
    document = {"asset": {"version": "2.0"}, "accessors": [], "bufferViews": [],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0, "NORMAL": 1, "TEXCOORD_0": 2, "TANGENT": 3}, "indices": 4}]}]}
    binary = b""
    for index, (values, kind, fmt, component) in enumerate(arrays):
        content = struct.pack("<" + str(len(values)) + fmt, *values)
        document["accessors"].append({"bufferView": index, "componentType": component, "count": 3, "type": kind})
        document["bufferViews"].append({"buffer": 0, "byteOffset": len(binary), "byteLength": len(content)})
        binary += content
    document["buffers"] = [{"byteLength": len(binary)}]
    return document, binary


class UnityFamilyBoundaryTests(unittest.TestCase):
    def test_family_spec_schema_resolves_and_enforces_required_fields(self):
        contracts = family.registry()
        self.assertEqual(family.FAMILY_SPEC_SCHEMA_ID,
            "https://nobodyworld.local/app-3d-asset-forge/schemas/asset-family-spec-v1.schema.json")
        self.assertIn(family.FAMILY_SPEC_SCHEMA_ID, contracts)
        self.assertEqual(contracts[family.FAMILY_SPEC_SCHEMA_ID]["$id"], family.FAMILY_SPEC_SCHEMA_ID)
        with self.assertRaisesRegex(ValueError, "Required property is missing: schemaVersion") as failure:
            family.validate_json_schema({}, family.FAMILY_SPEC_SCHEMA_ID, contracts)
        self.assertEqual(failure.exception.code, "REQUIRED")

    def test_canonical_zip_read(self):
        content = archive_bytes([("manifest.json", b"{}"), ("models/safe/lod0.glb", b"bytes")])
        self.assertEqual(family.read_payloads(content)["models/safe/lod0.glb"], b"bytes")

    def test_unsafe_raw_names(self):
        for name in ("../outside", "/absolute", "C:/drive", "a\\b", "a//b", "a/./b", "a/name:ads", "a./b", "a /b", "CON.txt", "aux/item", "a/line\nname"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                data = archive_bytes([("manifest.json", b"{}"), (name, b"x")])
                # ZipInfo normalizes backslashes on Windows while writing;
                # put the unsafe byte in both raw ZIP name records afterward.
                if name == "a\\b":
                    data = data.replace(b"a/b", b"a\\b")
                family.read_payloads(data)

    def test_duplicate_and_case_colliding_paths(self):
        for name in ("manifest.json", "MANIFEST.JSON"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                family.read_payloads(archive_bytes([("manifest.json", b"{}"), (name, b"{}")]))

    def test_directory_and_symlink_entries(self):
        for info in (zipfile.ZipInfo("directory/"), zipfile.ZipInfo("link")):
            if info.filename == "link":
                info.create_system = 3
                info.external_attr = 0o120777 << 16
            with self.subTest(name=info.filename), self.assertRaises(ValueError):
                family.read_payloads(archive_bytes([("manifest.json", b"{}"), (info, b"outside")]))

    def test_nul_name_is_not_silently_truncated(self):
        data = archive_bytes([("manifest.json", b"{}"), ("nameXsuffix", b"x")])
        data = data.replace(b"nameXsuffix", b"name\0suffix")
        with self.assertRaisesRegex(ValueError, "truncated"):
            family.read_payloads(data)

    def test_checksum_corruption_rejected(self):
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_STORED) as archive:
            archive.writestr("manifest.json", b"unique payload bytes")
        data = output.getvalue().replace(b"unique payload bytes", b"broken payload bytes")
        with self.assertRaises(zipfile.BadZipFile):
            family.read_payloads(data)

    def test_declared_expansion_limit_rejected_before_inflation(self):
        data = bytearray(archive_bytes([("manifest.json", b"{}")]))
        central = data.index(b"PK\x01\x02")
        struct.pack_into("<I", data, central + 24, family.MAX_ENTRY_BYTES + 1)
        with self.assertRaisesRegex(ValueError, "expansion limit"):
            family.read_payloads(bytes(data))

    def test_duplicate_json_and_nonfinite_json_rejected(self):
        for content in (b'{"a":1,"a":2}', b'{"a":NaN}', b'{"a":Infinity}'):
            with self.subTest(content=content), self.assertRaises(ValueError):
                family.json_bytes(content)

    def test_valid_vector_frame(self):
        document, binary = vector_fixture()
        self.assertEqual(family.vector_audit(document, binary)["nonOrthogonalTangents"], 0)

    def test_nonunit_normal_and_tangent_rejected(self):
        for attribute in ("NORMAL", "TANGENT"):
            document, binary = vector_fixture()
            index = document["meshes"][0]["primitives"][0]["attributes"][attribute]
            offset = document["bufferViews"][index]["byteOffset"]
            changed = bytearray(binary)
            struct.pack_into("<3f", changed, offset, 0, 0, 0)
            with self.subTest(attribute=attribute), self.assertRaisesRegex(ValueError, "Non-unit"):
                family.vector_audit(document, bytes(changed))

    def test_nonorthogonal_tangent_rejected(self):
        document, binary = vector_fixture()
        changed = bytearray(binary)
        struct.pack_into("<3f", changed, document["bufferViews"][3]["byteOffset"], 0, 0, 1)
        with self.assertRaisesRegex(ValueError, "Non-orthogonal"):
            family.vector_audit(document, bytes(changed))

    def test_zero_area_uv_rejected(self):
        document, binary = vector_fixture()
        changed = bytearray(binary)
        struct.pack_into("<6f", changed, document["bufferViews"][2]["byteOffset"], *([0] * 6))
        with self.assertRaisesRegex(ValueError, "Zero-area UV"):
            family.vector_audit(document, bytes(changed))

    def test_png_inflation_is_bounded_by_ihdr(self):
        def chunk(kind, data):
            return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xffffffff)
        header = chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 6, 0, 0, 0))
        bad = b"\x89PNG\r\n\x1a\n" + header + chunk(b"IDAT", zlib.compress(b"\0" * 10000)) + chunk(b"IEND", b"")
        with self.assertRaisesRegex(ValueError, "inflation"):
            family.bounded_png(bad)

    def test_same_material_name_cannot_replace_a_different_definition(self):
        seen = {}
        first = {"materials": [{"name": "same", "pbrMetallicRoughness": {"metallicFactor": .1}}]}
        second = {"materials": [{"name": "same", "pbrMetallicRoughness": {"metallicFactor": .8}}]}
        family.material_identity_guard(first, seen, "lod0.glb")
        family.material_identity_guard(first, seen, "lod1.glb")
        with self.assertRaisesRegex(ValueError, "conflicting definitions"):
            family.material_identity_guard(second, seen, "lod2.glb")


@unittest.skipUnless(os.environ.get("ASSET_FORGE_UNITY_FAMILY_ARCHIVE"), "Genuine standalone three-variant Unity production archive required")
class UnityFamilyProductionTamperTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.raw = Path(os.environ["ASSET_FORGE_UNITY_FAMILY_ARCHIVE"]).read_bytes()
        cls.verified = family.verify_family(cls.raw)
        cls.payloads = family.read_payloads(cls.raw)

    def test_genuine_standalone_production_package(self):
        self.assertEqual(self.verified["status"], "accepted")
        self.assertEqual((self.verified["variantCount"], self.verified["lodCount"]), (3, 9))
        self.assertNotIn("adapters/unreal/import-plan.json", self.payloads)
        self.assertNotIn("collection-manifest.json", self.payloads)

    def reject(self, payloads, pattern=None):
        context = self.assertRaisesRegex(ValueError, pattern) if pattern else self.assertRaises((ValueError, KeyError, IndexError, TypeError, zipfile.BadZipFile))
        with context:
            family.verify_family(archive_bytes(payloads.items()))

    def mutate_manifest(self, mutation):
        payloads = dict(self.payloads)
        manifest = copy.deepcopy(self.verified["manifest"])
        mutation(manifest)
        payloads["manifest.json"] = encode_json(manifest)
        return payloads

    def test_wrong_target_blocked_and_test_provider(self):
        for field, value in (("targetProfile", "unreal-realtime"), ("quality", "hero-candidate"), ("technicalEligibility", "blocked"), ("packageDisposition", "blocked-diagnostic")):
            with self.subTest(field=field):
                self.reject(self.mutate_manifest(lambda manifest: manifest.__setitem__(field, value)))
        self.reject(self.mutate_manifest(lambda m: m["familyReview"]["board"].__setitem__("providerClassification", "deterministic-test-provider")))

    def test_missing_duplicate_variant_and_lod(self):
        mutations = [lambda m: m["variants"].pop(), lambda m: m["variants"].__setitem__(1, copy.deepcopy(m["variants"][0])),
            lambda m: m["variants"][0]["lods"].pop(), lambda m: m["variants"][0]["lods"].__setitem__(2, copy.deepcopy(m["variants"][0]["lods"][1]))]
        for index, mutation in enumerate(mutations):
            with self.subTest(index=index):
                self.reject(self.mutate_manifest(mutation))

    def test_extra_or_missing_zip_entry(self):
        payloads = dict(self.payloads)
        payloads["hidden.txt"] = b"not declared"
        self.reject(payloads, "extras/omissions")
        payloads = dict(self.payloads)
        del payloads[self.verified["manifest"]["variants"][0]["lods"][0]["path"]]
        self.reject(payloads, "Missing declared payload")

    def test_bad_glb_bytes_with_unchanged_checksum(self):
        payloads = dict(self.payloads)
        path = self.verified["manifest"]["variants"][0]["lods"][0]["path"]
        payloads[path] = payloads[path][:-1] + bytes([payloads[path][-1] ^ 1])
        self.reject(payloads, "checksum differs")

    def test_false_metrics_identity_and_density_metadata(self):
        mutations = [lambda lod: lod["metrics"].__setitem__("triangleCount", lod["metrics"]["triangleCount"] + 1),
            lambda lod: lod["identity"]["rootMetadata"].__setitem__("candidateId", "foreign-candidate"),
            lambda lod: lod["identity"]["sockets"][0]["transform"]["position"].__setitem__("x", 33),
            lambda lod: lod["identity"]["colliders"][0]["dimensions"].__setitem__("x", 33),
            lambda lod: lod["texelDensity"]["family"].__setitem__("mean", 999999)]
        for index, mutation in enumerate(mutations):
            with self.subTest(index=index):
                self.reject(self.mutate_manifest(lambda m: mutation(m["variants"][0]["lods"][0])))

    def rewrite_glb(self, edit, repair_metadata=False):
        payloads = dict(self.payloads)
        manifest = copy.deepcopy(self.verified["manifest"])
        lod = manifest["variants"][0]["lods"][0]
        document, raw = family._parse_glb(payloads[lod["path"]])
        document, binary = copy.deepcopy(document), bytearray(raw)
        edit(document, binary)
        payloads[lod["path"]] = encode_glb(document, bytes(binary))
        lod["checksum"] = family.sha(payloads[lod["path"]])
        if repair_metadata:
            records = [m for m in manifest["materials"] if m["id"] in manifest["variants"][0]["materialIds"]]
            audit = family._audit_glb_parts(payloads[lod["path"]], records)
            for key in ("identity", "metrics", "embeddedTextures", "texelDensity"):
                lod[key] = audit[key]
        payloads["manifest.json"] = encode_json(manifest)
        return payloads

    def test_rehashed_geometry_bytes_reject_stale_metadata(self):
        def edit(document, binary):
            accessor = document["accessors"][document["meshes"][0]["primitives"][0]["attributes"]["POSITION"]]
            offset = document["bufferViews"][accessor["bufferView"]].get("byteOffset", 0) + accessor.get("byteOffset", 0)
            struct.pack_into("<f", binary, offset, 55)
        self.reject(self.rewrite_glb(edit), "GLB")

    def test_rehashed_missing_uv_and_invalid_tangent_still_reject(self):
        def missing_uv(document, binary):
            del document["meshes"][0]["primitives"][0]["attributes"]["TEXCOORD_0"]
        self.reject(self.rewrite_glb(missing_uv, repair_metadata=True), "Incomplete")
        def bad_tangent(document, binary):
            accessor = document["accessors"][document["meshes"][0]["primitives"][0]["attributes"]["TANGENT"]]
            offset = document["bufferViews"][accessor["bufferView"]].get("byteOffset", 0) + accessor.get("byteOffset", 0)
            struct.pack_into("<3f", binary, offset, 0, 0, 0)
        self.reject(self.rewrite_glb(bad_tangent, repair_metadata=True), "Non-unit tangent")

    def test_rehashed_glb_material_swap_rejected(self):
        def edit(document, binary):
            primitive = document["meshes"][0]["primitives"][0]
            primitive["material"] = (primitive["material"] + 1) % len(document["materials"])
        self.reject(self.rewrite_glb(edit), "GLB")

    def test_rehashed_glb_socket_collider_transform_rejected(self):
        for kind in ("socket", "collider"):
            def edit(document, binary):
                node = next(node for node in document["nodes"] if node.get("extras", {}).get(kind) is True)
                if "matrix" in node:
                    node["matrix"][12] += 5
                else:
                    node["translation"] = [5, 0, 0]
            with self.subTest(kind=kind):
                self.reject(self.rewrite_glb(edit), "GLB")


if __name__ == "__main__":
    unittest.main()
