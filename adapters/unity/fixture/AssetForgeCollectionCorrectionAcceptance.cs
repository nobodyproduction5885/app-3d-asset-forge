// Focused native C1/C2 regression. External marked fixture only; no render campaign.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using Newtonsoft.Json.Linq;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.SceneManagement;
using Object = UnityEngine.Object;

public static class AssetForgeCollectionCorrectionAcceptance
{
    static string Arg(string key) { var args = Environment.GetCommandLineArgs(); return args[Array.IndexOf(args, key) + 1]; }
    static void Check(bool value, string message) { if (!value) throw new Exception("ACCEPTANCE: " + message); }
    static string Hash(string path) { using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(File.ReadAllBytes(path))).Replace("-", "").ToLowerInvariant(); }
    static Dictionary<string, string> Files() => Directory.GetFiles("Assets", "*", SearchOption.AllDirectories).Concat(Directory.GetFiles("ProjectSettings", "*")).Append("Library/AssetForgeCollectionReceipt.json").Where(File.Exists).ToDictionary(path => path, Hash);
    static bool SameFiles(Dictionary<string, string> before) { var after = Files(); return before.Count == after.Count && before.All(pair => after.TryGetValue(pair.Key, out var hash) && hash == pair.Value); }
    static void SaveScene() { EditorSceneManager.MarkSceneDirty(SceneManager.GetActiveScene()); Check(EditorSceneManager.SaveScene(SceneManager.GetActiveScene()), "save fixture scene"); }
    static GameObject Root(JToken member) => SceneManager.GetActiveScene().GetRootGameObjects().Single(root => root.name == (string)member["slotId"]);
    static JObject Reimport(string archive, string repo, string python)
    {
        var before = Files(); var times = before.Keys.ToDictionary(path => path, File.GetLastWriteTimeUtc);
        var preview = AssetForgeCollectionAdapter.Execute(archive, repo, python);
        Check(preview["plan"]["actions"].All(action => (string)action["action"] == "verified-reuse"), "identical plan");
        var result = AssetForgeCollectionAdapter.Execute(archive, repo, python, (JObject)preview["plan"], true);
        Check(!result["writes"].Any() && SameFiles(before) && times.All(pair => File.GetLastWriteTimeUtc(pair.Key) == pair.Value), "reimport wrote project files");
        return new JObject { ["writes"] = 0, ["unchangedFiles"] = before.Count, ["unchangedFileTimes"] = true };
    }
    static JObject Retirement(string archive, string repo, string python, GameObject root, bool component, bool probe)
    {
        var preview = AssetForgeCollectionAdapter.Execute(archive, repo, python);
        var node = root.transform.Find("variant_0/lod0_rough-forged-head");
        Check(node, "real production iron head exists before steel update");
        Object added;
        if (component) added = node.gameObject.AddComponent<AudioSource>();
        else { var child = new GameObject("GameAuthoredChild"); child.transform.SetParent(node, false); new GameObject("NestedAuthoredChild").transform.SetParent(child.transform, false); added = child; }
        SaveScene(); var before = Files(); var rootBefore = root.transform.position;
        string rejection = null;
        try { AssetForgeCollectionAdapter.Execute(archive, repo, python, (JObject)preview["plan"], !probe); } catch (Exception error) { rejection = error.Message; }
        var preserved = added && node && root.transform.position == rootBefore && SameFiles(before);
        var report = new JObject { ["overrideKind"] = component ? "added-component" : "added-gameobject-subtree", ["retiredNode"] = "variant_0/lod0_rough-forged-head", ["rejectedBeforeMutation"] = rejection != null && rejection.Contains("game-authored added"), ["reason"] = rejection, ["overrideAndDiskPreserved"] = preserved, ["applyAttempted"] = !probe };
        Check(preserved, "retirement probe changed files or authored objects");
        Object.DestroyImmediate(added); SaveScene();
        return report;
    }
    public static void Reopen()
    {
        try {
            var output = Arg("-forgeOutput"); var report = JObject.Parse(File.ReadAllText(output));
            Check((string)report["status"] == "passed", "requires a successful C2 run");
            AssetForgeCollectionAdapter.SetupFixture();
            report["reopenedUpdatedReimport"] = Reimport(Arg("-forgeUpdateArchive"), Arg("-forgeRepo"), Arg("-forgePython"));
            var receipt = JObject.Parse(File.ReadAllText("Library/AssetForgeCollectionReceipt.json"));
            Check(receipt["members"].All(member => (string)report["preservedPrefabGuids"][(string)member["memberId"]] == AssetDatabase.AssetPathToGUID((string)member["prefabPath"])), "reopened GUID differs");
            var axe = Root(receipt["members"].Single(member => (string)member["memberId"] == "axe"));
            var haft = axe.transform.Find("variant_0/lod0_haft");
            var authoredMaterial = AssetDatabase.LoadAssetAtPath<Material>("Assets/AssetForgeFixture/C2GameAuthored.mat");
            report["reopenedAuthoredWitnesses"] = new JObject {
                ["child"] = haft && haft.Find("SurvivingAuthoredChild"), ["component"] = haft && haft.GetComponent<AudioSource>(),
                ["materialReference"] = haft && authoredMaterial && haft.GetComponent<MeshRenderer>().sharedMaterials[0] == authoredMaterial,
                ["rootTransform"] = axe.transform.position == new Vector3(3.75f, .15f, .25f) && axe.transform.rotation == Quaternion.identity && axe.transform.localScale == Vector3.one
            };
            File.WriteAllText(output + ".reopen-proof.json", report.ToString());
            Check(report["reopenedAuthoredWitnesses"].Children<JProperty>().All(property => (bool)property.Value), "reopened authored additions/material/transform missing");
            var dirtyPath = (string)report["dirtyAssetUpdate"]["path"];
            report["postShutdownUnrelatedAssetUnchanged"] = Hash(dirtyPath) == (string)report["resolvedAssetSha256"];
            Check((bool)report["postShutdownUnrelatedAssetUnchanged"], "unrelated unsaved asset was written on shutdown");
            report["reopenedGuidMaterialAndAdditionsPreserved"] = true;
            File.WriteAllText(output, report.ToString()); Debug.Log("ASSET_FORGE_COLLECTION_C2_REOPEN_PASSED"); EditorApplication.Exit(0);
        } catch (Exception error) { Debug.LogException(error); EditorApplication.Exit(1); }
    }
    public static void Run()
    {
        var output = Arg("-forgeOutput");
        try {
            var repo = Arg("-forgeRepo"); var python = Arg("-forgePython"); var baseline = Arg("-forgeArchive"); var update = Arg("-forgeUpdateArchive");
            bool probe = Environment.GetCommandLineArgs().Contains("-forgeProbeOriginal");
            AssetForgeCollectionAdapter.ValidateFixture();
            Check(!File.Exists("Library/AssetForgeCollectionReceipt.json"), "requires a new disposable collection fixture");
            // The fresh editor may dirty its imported HDRP resources on first load.
            // Explicitly finish this fixture-owned setup before any unsaved witness exists.
            AssetDatabase.SaveAssets();
            EditorSceneManager.NewScene(NewSceneSetup.EmptyScene);
            Check(EditorSceneManager.SaveScene(SceneManager.GetActiveScene(), "Assets/AssetForgeCollectionAcceptance.unity"), "save initial fixture scene");
            AssetForgeCollectionAdapter.SetupFixture();
            var initialPreview = AssetForgeCollectionAdapter.Execute(baseline, repo, python);
            var initial = AssetForgeCollectionAdapter.Execute(baseline, repo, python, (JObject)initialPreview["plan"], true);
            Check(initial["writes"].Count() == 4, "baseline imports all four members");
            var report = new JObject { ["unityVersion"] = Application.unityVersion, ["baselineArchiveSha256"] = Hash(baseline), ["updateArchiveSha256"] = Hash(update), ["probeOriginal"] = probe, ["initialWrites"] = 4, ["initialReimport"] = Reimport(baseline, repo, python) };
            var receipt = JObject.Parse(File.ReadAllText("Library/AssetForgeCollectionReceipt.json"));
            var axe = receipt["members"].Single(member => (string)member["memberId"] == "axe"); var root = Root(axe);
            report["retiringAddedGameObject"] = Retirement(update, repo, python, root, false, probe);
            report["retiringAddedComponent"] = Retirement(update, repo, python, root, true, probe);
            root.transform.position += new Vector3(.75f, .15f, .25f); PrefabUtility.RecordPrefabInstancePropertyModifications(root.transform);
            var renderer = root.GetComponentsInChildren<MeshRenderer>(true).First(filter => filter.name == "lod0_haft");
            var material = new Material(Shader.Find("HDRP/Lit")) { name = "C2GameAuthoredOverride" }; material.SetColor("_BaseColor", new Color(.2f, .65f, .35f));
            AssetDatabase.CreateAsset(material, "Assets/AssetForgeFixture/C2GameAuthored.mat");
            var materials = renderer.sharedMaterials; materials[0] = material; renderer.sharedMaterials = materials; PrefabUtility.RecordPrefabInstancePropertyModifications(renderer);
            var surviving = new GameObject("SurvivingAuthoredChild"); surviving.transform.SetParent(renderer.transform, false);
            var survivingComponent = renderer.gameObject.AddComponent<AudioSource>();
            var unrelatedObject = new GameObject("UnrelatedGameObject"); unrelatedObject.transform.position = new Vector3(7, 8, 9);
            var dirtyPath = "Assets/AssetForgeFixture/UnrelatedUnsaved.mat";
            var dirty = new Material(Shader.Find("HDRP/Lit")) { name = "UnrelatedUnsaved" }; dirty.SetColor("_BaseColor", Color.blue);
            AssetDatabase.CreateAsset(dirty, dirtyPath);
            // Complete and save the baseline before creating the unsaved edit.
            AssetDatabase.SaveAssets(); SaveScene();
            Check(!EditorUtility.IsDirty(dirty), "baseline asset was saved");
            var diskBefore = Hash(dirtyPath); var timeBefore = File.GetLastWriteTimeUtc(dirtyPath);
            var reviewedUpdatePlan = (JObject)AssetForgeCollectionAdapter.Execute(update, repo, python)["plan"];
            dirty.SetColor("_BaseColor", Color.red); EditorUtility.SetDirty(dirty);
            Check(EditorUtility.IsDirty(dirty) && Hash(dirtyPath) == diskBefore, "unrelated asset must be dirty with unchanged disk bytes");
            if (!probe) {
                var setupBefore = Files(); bool setupRejected = false;
                try { AssetForgeCollectionAdapter.SetupFixture(); } catch (Exception error) { setupRejected = error.Message.Contains("Unsaved project work"); }
                Check(setupRejected && EditorUtility.IsDirty(dirty) && SameFiles(setupBefore), "fixture setup saved or discarded unsaved work");
                report["fixtureSetupRejectedBeforeMutation"] = true;
            }
            if (!probe) {
                var dirtyBefore = Files(); bool dirtyRejected = false; string reason = null;
                try { AssetForgeCollectionAdapter.Execute(update, repo, python, reviewedUpdatePlan, true); } catch (Exception error) { reason = error.Message; dirtyRejected = reason.Contains("CONFLICT_BEFORE_MUTATION") && reason.Contains("unsaved project assets"); }
                Check(dirtyRejected && SameFiles(dirtyBefore) && EditorUtility.IsDirty(dirty) && Hash(dirtyPath) == diskBefore, "dirty update did not reject before its first mutation");
                report["dirtyAssetUpdate"] = new JObject { ["path"] = dirtyPath, ["beforeSha256"] = diskBefore, ["afterSha256"] = Hash(dirtyPath), ["dirtyBefore"] = true, ["dirtyAfter"] = true, ["rejectedBeforeMutation"] = true, ["applyAttempted"] = true, ["reason"] = reason, ["unchangedBytes"] = true, ["unchangedProjectFiles"] = dirtyBefore.Count, ["unchangedFileTime"] = timeBefore == File.GetLastWriteTimeUtc(dirtyPath) };
                report["dirtyBaselineReimport"] = Reimport(baseline, repo, python);
                Check(EditorUtility.IsDirty(dirty) && Hash(dirtyPath) == diskBefore && dirty.GetColor("_BaseColor") == Color.red, "no-op reimport cleared or saved the unsaved edit");
                report["dirtyAssetReimport"] = new JObject { ["unchangedBytes"] = true, ["dirtyAfter"] = true, ["unsavedValueRetained"] = true };
                File.WriteAllText(output + ".dirty-proof.json", report.ToString());
                // Explicit fixture-owned resolution AFTER the rejection/no-op proof.
                // This save is not performed by the collection adapter.
                AssetDatabase.SaveAssetIfDirty(dirty); Check(!EditorUtility.IsDirty(dirty), "explicit fixture save");
                diskBefore = Hash(dirtyPath); timeBefore = File.GetLastWriteTimeUtc(dirtyPath);
                report["fixtureResolution"] = "Targeted save of this fixture's unsaved witness, after the rejection proof";
                report["resolvedAssetSha256"] = diskBefore;
            }
            var before = Files(); var rootPosition = root.transform.position; var rootRotation = root.transform.rotation; var rootScale = root.transform.localScale;
            var guids = receipt["members"].ToDictionary(member => (string)member["memberId"], member => AssetDatabase.AssetPathToGUID((string)member["prefabPath"]));
            var plan = AssetForgeCollectionAdapter.Execute(update, repo, python);
            Check(plan["plan"]["actions"].Select(action => (string)action["action"]).SequenceEqual(new[] { "deterministic-update", "verified-reuse", "verified-reuse", "verified-reuse" }), "one-family update plan");
            var result = AssetForgeCollectionAdapter.Execute(update, repo, python, (JObject)plan["plan"], true);
            var diskAfter = Hash(dirtyPath); var dirtyAfter = EditorUtility.IsDirty(dirty);
            if (probe) report["dirtyAssetUpdate"] = new JObject { ["path"] = dirtyPath, ["beforeSha256"] = diskBefore, ["afterSha256"] = diskAfter, ["dirtyBefore"] = true, ["dirtyAfter"] = dirtyAfter, ["unchangedBytes"] = diskBefore == diskAfter, ["unchangedFileTime"] = timeBefore == File.GetLastWriteTimeUtc(dirtyPath), ["unsavedValueRetained"] = dirty.GetColor("_BaseColor") == Color.red };
            else report["resolvedAssetPreservedByUpdate"] = diskBefore == diskAfter && timeBefore == File.GetLastWriteTimeUtc(dirtyPath);
            Check(result["writes"].Count() == 1 && (string)result["writes"][0]["memberId"] == "axe", "one-family write scope");
            Check(root.transform.position == rootPosition && root.transform.rotation == rootRotation && root.transform.localScale == rootScale, "root transform override lost");
            Check(renderer && renderer.sharedMaterials[0] == material && surviving && survivingComponent && unrelatedObject && unrelatedObject.transform.position == new Vector3(7, 8, 9), "authored material/component/child/unrelated object lost");
            Check(receipt["members"].All(member => guids[(string)member["memberId"]] == AssetDatabase.AssetPathToGUID((string)member["prefabPath"])), "prefab GUID changed");
            var allowed = new HashSet<string> { (string)axe["prefabPath"], "Assets/AssetForgeCollectionAcceptance.unity", "Library/AssetForgeCollectionReceipt.json" };
            // Preserve the original bug observation in probe mode, then assert the corrected scope.
            if (probe) allowed.Add(dirtyPath);
            var after = Files();
            report["unexpectedFileChanges"] = new JArray(before.Where(pair => !allowed.Contains(pair.Key.Replace('\\', '/')) && (!after.TryGetValue(pair.Key, out var hash) || hash != pair.Value)).Select(pair => pair.Key));
            File.WriteAllText(output + ".update-proof.json", report.ToString());
            Check(!report["unexpectedFileChanges"].Any(), "unrelated or prior family files changed");
            report["update"] = result; report["preservedPrefabGuids"] = JObject.FromObject(guids); report["rootTransformMaterialAndSurvivingAdditionsPreserved"] = true; report["preservedExistingFiles"] = before.Count - allowed.Count;
            report["updatedReimport"] = Reimport(update, repo, python);
            if (probe) report["dirtyAssetReimport"] = new JObject { ["unchangedBytes"] = Hash(dirtyPath) == diskBefore, ["dirtyAfter"] = EditorUtility.IsDirty(dirty), ["unsavedValueRetained"] = dirty.GetColor("_BaseColor") == Color.red };
            var duplicate = new GameObject((string)axe["slotId"]); SaveScene(); var conflictBefore = Files(); bool rejected = false;
            try { AssetForgeCollectionAdapter.Execute(update, repo, python, (JObject)plan["plan"], true); } catch (Exception error) { rejected = error.Message.Contains("CONFLICT_BEFORE_MUTATION"); }
            Check(rejected && SameFiles(conflictBefore), "duplicate conflict failed after mutation"); Object.DestroyImmediate(duplicate); SaveScene(); report["duplicateConflictBeforeMutation"] = true;
            var passed = (bool)report["retiringAddedGameObject"]["rejectedBeforeMutation"] && (bool)report["retiringAddedComponent"]["rejectedBeforeMutation"] && !probe && (bool)report["dirtyAssetUpdate"]["rejectedBeforeMutation"] && (bool)report["dirtyAssetReimport"]["dirtyAfter"] && diskBefore == diskAfter;
            report["status"] = passed ? "passed" : "failed";
            File.WriteAllText(output, report.ToString());
            Check(passed, "C2 correction assertions; see report");
            Debug.Log("ASSET_FORGE_COLLECTION_C2_PASSED"); EditorApplication.Exit(0);
        } catch (Exception error) { Debug.LogException(error); EditorApplication.Exit(1); }
    }
}
