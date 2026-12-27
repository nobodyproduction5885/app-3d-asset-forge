"""Static C# source contract for the Unity consumer acceptance harness.

This does not replace compiling the adapter and harness in Unity.
"""
from pathlib import Path
import unittest


CONSUMER_SOURCE = (
    Path(__file__).resolve().parents[1]
    / "adapters" / "unity" / "consumer" / "AssetForgeCollectionConsumerAcceptance.cs"
)
ADAPTER_SOURCE = (
    Path(__file__).resolve().parents[1]
    / "adapters" / "unity" / "Editor" / "AssetForgeCollectionAdapter.cs"
)
SCENE_GUARD_SOURCE = (
    Path(__file__).resolve().parents[1]
    / "adapters" / "unity" / "consumer" / "AssetForgeCollectionSceneGuardAcceptance.cs"
)


class UnityConsumerSourceTests(unittest.TestCase):
    def test_windows_separators_use_valid_csharp_character_literals(self):
        source = CONSUMER_SOURCE.read_text(encoding="utf-8")
        normalized_separator = r".Replace('\\', '/')"
        self.assertIn(
            "Path.GetRelativePath(Project, path)" + normalized_separator, source
        )
        self.assertIn(
            "full.Substring(root.Length)" + normalized_separator, source
        )
        self.assertEqual(source.count(normalized_separator), 2)

    def test_consumer_entrypoints_load_importer_owned_scene(self):
        source = CONSUMER_SOURCE.read_text(encoding="utf-8")
        self.assertEqual(
            source.count("AssetForgeCollectionAdapter.SetupConsumerProject();"), 2
        )
        self.assertNotIn("AssetForgeCollectionAdapter.ValidateConsumerProject();", source)

    def test_generated_folder_metadata_stays_in_verified_generated_partition(self):
        source = CONSUMER_SOURCE.read_text(encoding="utf-8")
        protected = source.split("static JObject ProtectedTree()", 1)[1].split(
            "static JObject GeneratedTree()", 1
        )[0]
        generated = source.split("static JObject GeneratedTree()", 1)[1].split(
            "static void Same(", 1
        )[0]
        tree = source.split("static JObject Tree(", 1)[1].split(
            "static string ProjectRelative(", 1
        )[0]
        # Exact sibling metadata is importer-owned; similarly prefixed files stay protected.
        self.assertIn('generatedRoot + ".meta"', protected)
        self.assertIn(".Equals(generatedMetadata, StringComparison.OrdinalIgnoreCase)", protected)
        self.assertNotIn(".StartsWith(generatedMetadata", protected)
        # The exclusion must transfer coverage, never silently drop the folder GUID.
        self.assertIn('Tree(root, _ => true, root + ".meta")', generated)
        self.assertIn("File.Exists(siblingFile)", tree)
        self.assertIn("files.Append(siblingFile)", tree)
        self.assertNotIn("if (!Directory.Exists(root)) return", tree)
        run = source.split("public static void Run()", 1)[1].split(
            "public static void Reopen()", 1
        )[0]
        snapshot = run.index("JObject generatedBefore = GeneratedTree();")
        preview = run.index("JObject preview = AssetForgeCollectionAdapter.Execute(")
        checked = run.index('Same("Preview generated tree", generatedBefore, GeneratedTree());')
        applied = run.index("JObject applied = AssetForgeCollectionAdapter.Execute(")
        self.assertLess(snapshot, preview)
        self.assertLess(preview, checked)
        self.assertLess(checked, applied)

    def test_public_execute_refuses_authored_or_additive_scenes(self):
        adapter = ADAPTER_SOURCE.read_text(encoding="utf-8")
        self.assertIn(
            "EnsureProject(); RequireOwnedConsumerScene(); var archiveBytes",
            adapter,
        )
        self.assertIn("if (SceneManager.sceneCount != 1)", adapter)
        self.assertIn("scene.path.Equals(ManagedScenePath", adapter)
        self.assertIn("scene.rootCount != 0 || scene.isDirty", adapter)
        self.assertIn("File.Exists(ManagedScenePath)", adapter)
        self.assertIn("RequireOwnedConsumerScene();\n    }\n    static void SetupTarget()", adapter)

    def test_native_negative_scene_guard_campaign_is_explicit_and_non_mutating(self):
        source = SCENE_GUARD_SOURCE.read_text(encoding="utf-8")
        self.assertIn("public static void Run()", source)
        self.assertIn("AssetForgeCollectionAdapter.ValidateConsumerProject();", source)
        self.assertIn("AssetForgeCollectionAdapter.SetupConsumerProject();", source)
        self.assertIn("AssetForgeCollectionAdapter.Execute(missingArchive", source)
        self.assertIn("EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Additive)", source)
        self.assertIn("EditorSceneManager.MarkSceneDirty(", source)
        self.assertIn("protected Assets/Packages/ProjectSettings/marker changed", source)
        self.assertIn("Protected tree contains a reparse point", source)
        self.assertIn("protected tree exceeds read-only hash budget", source)
        self.assertIn("FileMode.CreateNew", source)
        self.assertIn("ReachesMissingArchive(missingArchive);", source)
        for mode in (
            'case "authored":', 'case "additive":',
            'case "untitled-nonempty":', 'case "untitled-dirty":',
            'case "first-import":', 'case "importer-reopen":',
        ):
            self.assertIn(mode, source)

    def test_additive_negative_case_uses_existing_saved_witness(self):
        source = SCENE_GUARD_SOURCE.read_text(encoding="utf-8")
        case = source.split('case "additive":', 1)[1].split(
            'case "untitled-nonempty":', 1
        )[0]
        self.assertIn(
            "EditorSceneManager.OpenScene(AuthoredScene(), OpenSceneMode.Single);",
            case,
        )
        self.assertIn(
            "EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Additive);",
            case,
        )
        self.assertNotIn("EmptyScene();", case)
        self.assertLess(case.index("OpenScene(AuthoredScene()"), case.index("NewScene("))


if __name__ == "__main__":
    unittest.main()
