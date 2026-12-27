// Native proof harness for the marked disposable collection fixture; never copied into deliveries.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using Newtonsoft.Json.Linq;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.Rendering;
using UnityEngine.Rendering.HighDefinition;
using UnityEngine.SceneManagement;
using Object = UnityEngine.Object;

public static class AssetForgeCollectionAcceptance
{
    static JObject report;
    static string output;
    static Camera camera;
    static int firstFrame;
    static double started;
    static readonly List<double> frames = new List<double>();
    static double previous;
    static int lastFrame = -1;
    static readonly List<double> cpuFrames = new List<double>();
    static readonly List<double> gpuFrames = new List<double>();
    static readonly FrameTiming[] timings = new FrameTiming[1];
    static string Arg(string key) { var args = Environment.GetCommandLineArgs(); return args[Array.IndexOf(args, key) + 1]; }
    static void Check(bool value, string reason) { if (!value) throw new Exception("ACCEPTANCE: " + reason); }
    static string Hash(string path) { using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(File.ReadAllBytes(path))).Replace("-", "").ToLowerInvariant(); }
    static Dictionary<string, string> Files() => Directory.GetFiles("Assets", "*", SearchOption.AllDirectories).Concat(Directory.GetFiles("ProjectSettings", "*")).Append("Library/AssetForgeCollectionReceipt.json").Where(File.Exists).ToDictionary(path => path, Hash);
    static GameObject[] Roots() => SceneManager.GetActiveScene().GetRootGameObjects();
    static JObject Authored() => new JObject(Roots().Where(root => root.name.StartsWith("afc_") || root.name == "GameAuthored").OrderBy(root => root.name).Select(root => new JProperty(root.name, new JObject { ["position"] = JArray.FromObject(new[] { root.transform.position.x, root.transform.position.y, root.transform.position.z }), ["rotation"] = JArray.FromObject(new[] { root.transform.rotation.x, root.transform.rotation.y, root.transform.rotation.z, root.transform.rotation.w }), ["scale"] = JArray.FromObject(new[] { root.transform.localScale.x, root.transform.localScale.y, root.transform.localScale.z }) })));
    static void Save() { AssetDatabase.SaveAssets(); EditorSceneManager.MarkSceneDirty(SceneManager.GetActiveScene()); Check(EditorSceneManager.SaveScene(SceneManager.GetActiveScene()), "save scene"); }
    static JObject Reimport(string archive, string repo, string python)
    {
        var before = Files(); var preview = AssetForgeCollectionAdapter.Execute(archive, repo, python);
        Check(preview["plan"]["actions"].All(action => (string)action["action"] == "verified-reuse"), "identical plan");
        var result = AssetForgeCollectionAdapter.Execute(archive, repo, python, (JObject)preview["plan"], true);
        Check(!result["writes"].Any(), "identical writes");
        var after = Files(); Check(before.Count == after.Count && before.All(pair => after.TryGetValue(pair.Key, out var hash) && hash == pair.Value), "identical import changed persisted bytes");
        return new JObject { ["writes"] = 0, ["unchangedFiles"] = before.Count };
    }
    public static void RunRenderOnly()
    {
        try {
            output = Arg("-forgeOutput"); report = JObject.Parse(File.ReadAllText(output));
            AssetForgeCollectionAdapter.ValidateFixture();
            // Explicit fixture repair after the first render probe exposed the required HDRP setting.
            if (PlayerSettings.colorSpace != ColorSpace.Linear) { PlayerSettings.colorSpace = ColorSpace.Linear; report["fixtureColorSpaceCorrection"] = "Gamma to required Linear before native rendering"; AssetDatabase.SaveAssets(); }
            AssetForgeCollectionAdapter.SetupFixture();
            report["reopenedUpdatedReimport"] = Reimport(Arg("-forgeUpdateArchive"), Arg("-forgeRepo"), Arg("-forgePython"));
            camera = GameObject.Find("CollectionCamera").GetComponent<Camera>();
            ConfigureExposure(); Save();
            Application.runInBackground = true;
            var view = EditorWindow.GetWindow(typeof(Editor).Assembly.GetType("UnityEditor.GameView"));
            view.Show();
            camera.targetTexture = new RenderTexture(1280, 800, 24, RenderTextureFormat.ARGB32);
            camera.targetTexture.Create();
            started = previous = EditorApplication.timeSinceStartup; firstFrame = -1; frames.Clear();
            EditorSettings.enterPlayModeOptionsEnabled = true;
            EditorSettings.enterPlayModeOptions = EnterPlayModeOptions.DisableDomainReload | EnterPlayModeOptions.DisableSceneReload;
            EditorApplication.update += Tick;
            // Allow editor startup/indexing callbacks to complete before entering Play Mode.
            EditorApplication.delayCall += () => EditorApplication.EnterPlaymode();
        } catch (Exception error) { Debug.LogException(error); EditorApplication.Exit(1); }
    }
    public static void RunFromEmpty()
    {
        try {
            AssetForgeCollectionAdapter.SetupFixture();
            var preview = AssetForgeCollectionAdapter.Execute(Arg("-forgeArchive"), Arg("-forgeRepo"), Arg("-forgePython"));
            var initial = AssetForgeCollectionAdapter.Execute(Arg("-forgeArchive"), Arg("-forgeRepo"), Arg("-forgePython"), (JObject)preview["plan"], true);
            File.WriteAllText(Arg("-forgeOutput") + ".initial.json", initial.ToString());
            RunLifecycle();
        } catch (Exception error) { Debug.LogException(error); EditorApplication.Exit(1); }
    }
    public static void RunLifecycle()
    {
        try {
            output = Arg("-forgeOutput"); var repo = Arg("-forgeRepo"); var python = Arg("-forgePython");
            AssetForgeCollectionAdapter.SetupFixture();
            report = new JObject { ["status"] = "running", ["baselineArchiveSha256"] = Hash(Arg("-forgeArchive")), ["updateArchiveSha256"] = Hash(Arg("-forgeUpdateArchive")), ["unityVersion"] = Application.unityVersion, ["initialReimport"] = Reimport(Arg("-forgeArchive"), repo, python) };
            var receipt = JObject.Parse(File.ReadAllText("Library/AssetForgeCollectionReceipt.json"));
            var axe = receipt["members"].Single(member => (string)member["memberId"] == "axe");
            var root = Roots().Single(item => item.name == (string)axe["slotId"]); root.transform.position += new Vector3(.75f, .15f, .25f); PrefabUtility.RecordPrefabInstancePropertyModifications(root.transform);
            var renderer = root.GetComponentsInChildren<MeshRenderer>(true).First();
            var material = new Material(Shader.Find("HDRP/Lit")) { name = "GameAuthoredOverride" }; material.SetColor("_BaseColor", new Color(.2f, .65f, .35f)); UnityEditor.Rendering.HighDefinition.HDShaderUtils.ResetMaterialKeywords(material); AssetDatabase.CreateAsset(material, "Assets/AssetForgeFixture/GameAuthored.mat");
            var materials = renderer.sharedMaterials; materials[0] = material; renderer.sharedMaterials = materials; PrefabUtility.RecordPrefabInstancePropertyModifications(renderer);
            var unrelated = GameObject.CreatePrimitive(PrimitiveType.Cube); unrelated.name = "GameAuthored"; unrelated.transform.position = new Vector3(5, .5f, 4); unrelated.GetComponent<Renderer>().sharedMaterial = material;
            Save();
            var beforeFiles = Files(); var beforeAuthored = Authored(); var prefabGuids = receipt["members"].ToDictionary(member => (string)member["memberId"], member => AssetDatabase.AssetPathToGUID((string)member["prefabPath"]));
            var updateArchive = Arg("-forgeUpdateArchive"); var preview = AssetForgeCollectionAdapter.Execute(updateArchive, repo, python);
            Check(preview["plan"]["actions"].Select(action => (string)action["action"]).SequenceEqual(new[] { "deterministic-update", "verified-reuse", "verified-reuse", "verified-reuse" }), "update plan isolates axe");
            var updated = AssetForgeCollectionAdapter.Execute(updateArchive, repo, python, (JObject)preview["plan"], true);
            Check(updated["writes"].Count() == 1 && (string)updated["writes"][0]["memberId"] == "axe", "update mutation scope");
            Check(JToken.DeepEquals(beforeAuthored, Authored()), "game-authored transforms changed");
            Check(renderer && renderer.sharedMaterials[0] == material && unrelated.GetComponent<Renderer>().sharedMaterial == material, "game-authored material override changed");
            var afterFiles = Files(); var allowed = new HashSet<string> { (string)axe["prefabPath"], "Assets/AssetForgeCollectionAcceptance.unity", "Library/AssetForgeCollectionReceipt.json" };
            Check(beforeFiles.All(pair => allowed.Contains(pair.Key.Replace('\\', '/')) || (afterFiles.TryGetValue(pair.Key, out var hash) && hash == pair.Value)), "unrelated or prior family bytes changed");
            Check(receipt["members"].All(member => prefabGuids[(string)member["memberId"]] == AssetDatabase.AssetPathToGUID((string)member["prefabPath"])), "member prefab GUID changed");
            report["update"] = updated; report["preservedAuthored"] = Authored(); report["preservedPrefabGuids"] = JObject.FromObject(prefabGuids); report["preservedExistingFiles"] = beforeFiles.Count - allowed.Count;
            report["updatedReimport"] = Reimport(updateArchive, repo, python); File.WriteAllText(output, report.ToString());
            var conflict = new GameObject((string)axe["slotId"]); Save(); var conflictFiles = Files();
            bool rejected = false; try { AssetForgeCollectionAdapter.Execute(updateArchive, repo, python); } catch (Exception error) { rejected = error.Message.Contains("CONFLICT_BEFORE_MUTATION"); }
            Check(rejected && conflictFiles.All(pair => Hash(pair.Key) == pair.Value), "conflict did not fail before mutation");
            Object.DestroyImmediate(conflict); Save(); report["conflictBeforeMutation"] = true;
            var collectionRoots = Roots().Where(item => item.name.StartsWith("afc_")).ToArray();
            var meshFilters = collectionRoots.SelectMany(item => item.GetComponentsInChildren<MeshFilter>(true)).ToArray();
            var renderers = collectionRoots.SelectMany(item => item.GetComponentsInChildren<MeshRenderer>(true)).ToArray();
            Check(collectionRoots.Length == 4 && meshFilters.All(filter => filter.sharedMesh && filter.sharedMesh.HasVertexAttribute(VertexAttribute.Normal) && filter.sharedMesh.HasVertexAttribute(VertexAttribute.Tangent) && filter.sharedMesh.HasVertexAttribute(VertexAttribute.TexCoord0)), "native geometry references");
            Check(renderers.All(item => item.sharedMaterials.All(mat => mat && mat.shader && mat.shader.name == "HDRP/Lit")), "HDRP material references");
            var groups = collectionRoots.SelectMany(item => item.GetComponentsInChildren<LODGroup>(true)).ToArray(); Check(groups.Length == 4 && groups.All(group => group.GetLODs().Length == 3 && group.GetLODs().All(lod => lod.renderers.All(item => item))), "LOD references");
            report["nativeAudit"] = new JObject { ["members"] = 4, ["meshRenderers"] = renderers.Length, ["lodGroups"] = groups.Length, ["lodsPerGroup"] = 3, ["colliders"] = collectionRoots.Sum(item => item.GetComponentsInChildren<Collider>(true).Length), ["sockets"] = collectionRoots.Sum(item => item.GetComponentsInChildren<Transform>(true).Count(node => node.name.StartsWith("socket_"))), ["missingMeshMaterialLodReferences"] = 0, ["normalTangentUvAttributes"] = true, ["hdrpLitMaterials"] = true };
            PrepareRender(); Save(); File.WriteAllText(output, report.ToString());
            Application.runInBackground = true;
            camera.targetTexture = new RenderTexture(1280, 800, 24, RenderTextureFormat.ARGB32); camera.targetTexture.Create();
            started = previous = EditorApplication.timeSinceStartup; firstFrame = -1;
            EditorSettings.enterPlayModeOptionsEnabled = true; EditorSettings.enterPlayModeOptions = EnterPlayModeOptions.DisableDomainReload | EnterPlayModeOptions.DisableSceneReload;
            EditorApplication.update += Tick;
            // Allow editor startup/indexing callbacks to complete before entering Play Mode.
            EditorApplication.delayCall += () => EditorApplication.EnterPlaymode();
        } catch (Exception error) { Debug.LogException(error); EditorApplication.Exit(1); }
    }
    static void PrepareRender()
    {
        var node = new GameObject("CollectionCamera"); camera = node.AddComponent<Camera>(); node.tag = "MainCamera"; camera.transform.position = new Vector3(-9, 6, -11); camera.transform.LookAt(new Vector3(0, 1, 1)); camera.nearClipPlane = .05f; camera.farClipPlane = 100; camera.fieldOfView = 48;
        var extra = camera.gameObject.AddComponent<HDAdditionalCameraData>(); extra.clearColorMode = HDAdditionalCameraData.ClearColorMode.Color; extra.backgroundColorHDR = new Color(.13f, .16f, .2f);
        var lightNode = new GameObject("CollectionKey"); var light = lightNode.AddComponent<Light>(); light.type = LightType.Directional; light.intensity = 10000; lightNode.AddComponent<HDAdditionalLightData>(); light.transform.rotation = Quaternion.Euler(48, -30, 0);
        var fillNode = new GameObject("CollectionFill"); var fill = fillNode.AddComponent<Light>(); fill.type = LightType.Directional; fill.intensity = 3000; fillNode.AddComponent<HDAdditionalLightData>(); fill.transform.rotation = Quaternion.Euler(25, 140, 0);
        var volume = new GameObject("CollectionExposure").AddComponent<Volume>(); volume.isGlobal = true; var profile = ScriptableObject.CreateInstance<VolumeProfile>(); AssetDatabase.CreateAsset(profile, "Assets/AssetForgeFixture/Exposure.asset"); volume.sharedProfile = profile;
        var floor = GameObject.CreatePrimitive(PrimitiveType.Cube); floor.name = "CollectionGround"; floor.transform.position = new Vector3(0, -.15f, 1); floor.transform.localScale = new Vector3(14, .1f, 12);
        var material = new Material(Shader.Find("HDRP/Lit")); material.SetColor("_BaseColor", new Color(.24f, .29f, .32f)); AssetDatabase.CreateAsset(material, "Assets/AssetForgeFixture/Ground.mat"); floor.GetComponent<Renderer>().sharedMaterial = material;
        ConfigureExposure();
    }
    static void ConfigureExposure()
    {
        foreach (var name in new[] { "CollectionKey", "CollectionFill" }) {
            var light = GameObject.Find(name).GetComponent<Light>(); light.lightUnit = LightUnit.Lux;
            light.intensity = name == "CollectionKey" ? 10000 : 3000; EditorUtility.SetDirty(light);
        }
        var profile = GameObject.Find("CollectionExposure").GetComponent<Volume>().sharedProfile;
        profile.components.RemoveAll(component => !component);
        if (!profile.TryGet<Exposure>(out var exposure)) { exposure = profile.Add<Exposure>(true); AssetDatabase.AddObjectToAsset(exposure, profile); }
        exposure.mode.Override(ExposureMode.Fixed); exposure.fixedExposure.Override(10);
        if (!profile.TryGet<Tonemapping>(out var tonemapping)) { tonemapping = profile.Add<Tonemapping>(true); AssetDatabase.AddObjectToAsset(tonemapping, profile); }
        tonemapping.mode.Override(TonemappingMode.ACES);
        if (!profile.TryGet<Bloom>(out var bloom)) { bloom = profile.Add<Bloom>(true); AssetDatabase.AddObjectToAsset(bloom, profile); }
        bloom.intensity.Override(0);
        foreach (var component in profile.components) { Check(component && !string.IsNullOrEmpty(AssetDatabase.GetAssetPath(component)), "fixture volume component was not persisted"); EditorUtility.SetDirty(component); }
        EditorUtility.SetDirty(profile);
    }
    static void Tick()
    {
        try {
            if (EditorApplication.timeSinceStartup - started > 600) throw new Exception("Play Mode render timeout");
            EditorApplication.QueuePlayerLoopUpdate();
            if (Time.frameCount % 30 == 0) File.WriteAllText(output + ".progress.json", new JObject { ["playing"] = EditorApplication.isPlaying, ["paused"] = EditorApplication.isPaused, ["frame"] = Time.frameCount, ["firstFrame"] = firstFrame, ["pipeline"] = RenderPipelineManager.currentPipeline?.GetType().FullName, ["elapsed"] = EditorApplication.timeSinceStartup - started }.ToString());
            if (!EditorApplication.isPlaying) return;
            Check(!EditorApplication.isPaused, "Editor Play Mode is paused; inspect the recorded editor error before continuing");
            if (RenderPipelineManager.currentPipeline == null) {
                if (!camera.targetTexture) { camera.targetTexture = new RenderTexture(1280, 800, 24, RenderTextureFormat.ARGB32); camera.targetTexture.Create(); }
                RenderPipeline.SubmitRenderRequest(camera, new RenderPipeline.StandardRequest { destination = camera.targetTexture });
            }
            if (firstFrame < 0) { firstFrame = Time.frameCount; previous = EditorApplication.timeSinceStartup; }
            if (Time.frameCount == lastFrame) return; lastFrame = Time.frameCount;
            FrameTimingManager.CaptureFrameTimings();
            var now = EditorApplication.timeSinceStartup;
            if (Time.frameCount - firstFrame > 30) {
                frames.Add((now - previous) * 1000);
                if (FrameTimingManager.GetLatestTimings(1, timings) > 0) { if (timings[0].cpuFrameTime > 0) cpuFrames.Add(timings[0].cpuFrameTime); if (timings[0].gpuFrameTime > 0) gpuFrames.Add(timings[0].gpuFrameTime); }
            }
            previous = now;
            if (frames.Count < 120) return;
            var target = new RenderTexture(1280, 800, 24, RenderTextureFormat.ARGB32); target.Create();
            Check(RenderPipeline.SupportsRenderRequest(camera, new RenderPipeline.StandardRequest()), "HDRP native render request unsupported");
            RenderPipeline.SubmitRenderRequest(camera, new RenderPipeline.StandardRequest { destination = target });
            RenderTexture.active = target; var image = new Texture2D(1280, 800, TextureFormat.RGB24, false); image.ReadPixels(new Rect(0, 0, 1280, 800), 0, 0); image.Apply(); RenderTexture.active = null;
            var pixels = image.GetPixels(); Check(pixels.Any(pixel => pixel.maxColorComponent > .1f) && pixels.Any(pixel => pixel.maxColorComponent < .9f), "empty native render");
            var screenshot = output + ".png"; File.WriteAllBytes(screenshot, image.EncodeToPNG()); Object.DestroyImmediate(image); target.Release(); Object.DestroyImmediate(target);
            report["playMode"] = new JObject { ["frames"] = Time.frameCount - firstFrame, ["warmupFrames"] = 30, ["sampledFrames"] = frames.Count,
                ["cpuFrameMedianMs"] = cpuFrames.Count > 0 ? (JToken)cpuFrames.OrderBy(value => value).ElementAt(cpuFrames.Count / 2) : JValue.CreateNull(),
                ["gpuFrameMedianMs"] = gpuFrames.Count > 0 ? (JToken)gpuFrames.OrderBy(value => value).ElementAt(gpuFrames.Count / 2) : JValue.CreateNull(), ["elapsedSeconds"] = now - started, ["editorTickMedianMs"] = frames.OrderBy(value => value).ElementAt(frames.Count / 2), ["performanceScope"] = "Disposable editor Play Mode; includes editor/background scheduling, not a game performance budget", ["renderWidth"] = 1280, ["renderHeight"] = 800, ["renderSha256"] = Hash(screenshot), ["graphicsDevice"] = SystemInfo.graphicsDeviceName };
            report["status"] = "passed"; File.WriteAllText(output, report.ToString()); EditorApplication.update -= Tick; EditorApplication.ExitPlaymode(); Debug.Log("ASSET_FORGE_COLLECTION_LIFECYCLE_PASSED"); EditorApplication.delayCall += () => EditorApplication.Exit(0);
        } catch (Exception error) { EditorApplication.update -= Tick; Debug.LogException(error); EditorApplication.Exit(1); }
    }
}
