"""Independent full-archive tamper proof using an external production delivery.

Set ASSET_FORGE_COLLECTION_ARCHIVE to a verified production collection. Test-only
render providers are deliberately not promoted to native evidence by this suite.
"""
import copy
import io
import json
import os
from pathlib import Path
import sys
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "adapters/collections"))
from asset_forge_collections import identity, sha, verify_collection, zip_payloads


@unittest.skipUnless(os.environ.get("ASSET_FORGE_COLLECTION_ARCHIVE"), "External production collection archive required")
class CollectionArchiveTamperTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = Path(os.environ["ASSET_FORGE_COLLECTION_ARCHIVE"]).read_bytes()
        cls.verified = verify_collection(cls.data)

    def test_unmodified_production_delivery(self):
        self.assertEqual(len(self.verified["families"]), 4)
        self.assertEqual(self.verified["manifest"]["preview"]["scope"], "final-glb-coordinated-scene")

    def rewritten(self, manifest, payloads=None):
        manifest["deliveryId"] = identity({key: value for key, value in manifest.items() if key != "deliveryId"})
        payloads = payloads or zip_payloads(self.data, collection=True)
        payloads["collection-manifest.json"] = json.dumps(manifest).encode("utf-8")
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_STORED) as archive:
            for name, content in payloads.items():
                archive.writestr(name, content)
        return output.getvalue()

    def test_legacy_delivery_requires_explicit_reassembly(self):
        manifest = copy.deepcopy(self.verified["manifest"])
        manifest["schemaVersion"] = "1.0"
        with self.assertRaisesRegex(ValueError, "v1.0 requires reassembly as v1.1"):
            verify_collection(self.rewritten(manifest))

    def test_rewritten_record_and_reference_timestamp_still_bind_to_packaged_manifest(self):
        manifest = copy.deepcopy(self.verified["manifest"])
        member = manifest["members"][0]
        payloads = zip_payloads(self.data, collection=True)
        old_path = member["metadataPath"]
        metadata = json.loads(payloads.pop(old_path))
        metadata["record"]["createdAt"] = member["build"]["createdAt"] = "2025-01-01T00:00:00.000Z"
        content = json.dumps(metadata).encode("utf-8")
        checksum = sha(content)
        member["metadataPath"] = "builds/" + checksum + ".json"
        entry = next(entry for entry in manifest["entries"] if entry["path"] == old_path)
        entry.update(path=member["metadataPath"], sha256=checksum, byteLength=len(content))
        payloads[member["metadataPath"]] = content
        with self.assertRaisesRegex(ValueError, "timestamp"):
            verify_collection(self.rewritten(manifest, payloads))

    def test_every_build_reference_field_rejects_even_with_recomputed_outer_identity(self):
        # Independent matrix; no TypeScript verifier, schema bypass, mocked family
        # acceptance, or relaxed production-preview check is used.
        cases = {
            "schemaVersion": "2.0", "recordKind": "publication",
            "buildId": "build_foreign", "recipeChecksum": "a" * 64,
            "manifestChecksum": "a" * 64, "packageChecksum": "a" * 64,
            "target": "foreign-target", "quality": "hero-candidate", "technicalEligibility": "blocked",
            "humanApproval": "approved", "engineAcceptance": "accepted", "projectAcceptance": "accepted",
            "createdAt": "2025-01-01T00:00:00.000Z",
            "workspaceId": "a" * 64, "revisionId": "a" * 64, "sourceRootHash": "a" * 64,
            "cacheKey": "a" * 64, "dependencyKeys": ["a" * 64],
        }
        results = {}
        for field, value in cases.items():
            with self.subTest(field=field):
                manifest = copy.deepcopy(self.verified["manifest"])
                manifest["members"][0]["build"][field] = value
                manifest["deliveryId"] = identity({key: value for key, value in manifest.items() if key != "deliveryId"})
                self.assertNotEqual(manifest["deliveryId"], self.verified["manifest"]["deliveryId"])
                payloads = zip_payloads(self.data, collection=True)
                payloads["collection-manifest.json"] = json.dumps(manifest).encode("utf-8")
                output = io.BytesIO()
                with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_STORED) as archive:
                    for name, content in payloads.items():
                        archive.writestr(name, content)
                try:
                    verify_collection(output.getvalue())
                except ValueError as error:
                    results[field] = {"rejected": True, "reason": str(error)}
                else:
                    results[field] = {"rejected": False}
                self.assertTrue(results[field]["rejected"], "recomputed tamper accepted: " + field)
        if os.environ.get("ASSET_FORGE_COLLECTION_TAMPER_REPORT"):
            Path(os.environ["ASSET_FORGE_COLLECTION_TAMPER_REPORT"]).write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    unittest.main()
