"""Read-only collection preflight regression; native acceptance is recorded separately."""
import importlib.util
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch


class CollectionPreflightTests(unittest.TestCase):
    def test_retiring_an_authored_part_conflicts_before_any_engine_mutation(self):
        calls = []
        engine = types.ModuleType("unreal")
        engine.EditorAssetLibrary = types.SimpleNamespace(does_directory_exist=lambda _path: False)
        family = types.ModuleType("asset_forge_importer")
        family.assert_no_preexisting_native = lambda _plan: calls.append("read-destination")
        inspection = types.ModuleType("asset_forge_inspection")
        inspection.inspect_native_state = lambda *_args: ({}, [])
        with tempfile.TemporaryDirectory(prefix="asset-forge-collection-preflight-") as directory:
            family.project_root = lambda: Path(directory)
            with patch.dict(sys.modules, {"unreal": engine, "asset_forge_importer": family, "asset_forge_inspection": inspection}):
                path = Path(__file__).resolve().parents[1] / "adapters/unreal/asset_forge_collection_importer.py"
                spec = importlib.util.spec_from_file_location("collection_preflight_fixture", path)
                adapter = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(adapter)
                # The old part has no material override or children, but does carry authored
                # transform/game state. The new exact package no longer includes its identity.
                actor = types.SimpleNamespace(get_attached_actors=lambda: [], authored_position=(17, 23, 41))
                adapter.labels = lambda: {"part": [actor]}
                adapter.material_paths = lambda _actor: ["material"]
                adapter.desired_parts = lambda *_args: []
                verified = {"families": [{"member": {"packageSha256": "a" * 64, "packagePath": "family.zip"}, "payloads": {"adapters/unreal/import-plan.json": b'{"destinationRoot":"/Game/NewFamily"}'}}], "payloads": {"family.zip": b"verified-family"}}
                plan = {"executable": True, "actions": [{"memberId": "wall", "slotId": "afc_wall"}]}
                receipt = {"members": [{"memberId": "wall", "parts": [{"key": "retired", "actorLabel": "part", "managedMaterials": ["material"]}]}]}
                with self.assertRaisesRegex(ValueError, "Retiring a collection part requires explicit conflict resolution"):
                    adapter.preflight(verified, plan, receipt)
                self.assertEqual(calls, ["read-destination"])
                self.assertEqual(actor.authored_position, (17, 23, 41))
                self.assertEqual(list(Path(directory).iterdir()), [])


if __name__ == "__main__":
    unittest.main()
