// Unity 6000.5.5f1 / HDRP 17.5 / glTFast 6.14.1.
// Supports disposable acceptance fixtures and explicitly marked consumer projects.
// Uses verified production GLBs/material payloads; contains no geometry generator.
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEditor.Rendering.HighDefinition;
using UnityEngine;
using UnityEngine.Rendering;
using UnityEngine.Rendering.HighDefinition;
using UnityEngine.SceneManagement;
using Object = UnityEngine.Object;

public static class AssetForgeCollectionAdapter
{
    public const string Version = "1.1.0";
    const string LegacyFixtureVersion = "1.0.0";
    const string FixtureScenePath = "Assets/AssetForgeCollectionAcceptance.unity";
    sealed class ProjectContext
    {
        public bool Consumer;
        public string GeneratedRoot;
        public string BindingsRoot;
        public string ScenePath;
        public string ReceiptPath;
    }
    static ProjectContext context;
    static string Project => Path.GetFullPath(Path.Combine(Application.dataPath, ".."));
    static string ManagedScenePath => context != null ? context.ScenePath : FixtureScenePath;
    static string ReceiptPath(string collection)
    {
        if (context == null || !context.Consumer) return Path.Combine(Project, "Library/AssetForgeCollectionReceipt.json");
        return context.ReceiptPath + "-" + Identity(new JValue(collection)).Substring(0, 24) + ".json";
    }
    static string Argument(string key) { var args = Environment.GetCommandLineArgs(); var index = Array.IndexOf(args, key); if (index < 0 || index + 1 == args.Length) throw new Exception("Missing " + key); return args[index + 1]; }
    static string Hash(byte[] bytes) { using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant(); }
    static string HashFile(string path) => Hash(File.ReadAllBytes(path));
    static string PayloadPath(string directory, string category, byte[] bytes, string extension) => directory + "/" + category + "/" + Hash(bytes).Substring(0, 24) + extension;
    static string FamilyPath(JObject family) => ((context != null && context.Consumer) ? context.GeneratedRoot + "/Families/" : "Assets/AssetForgeImports/") + (string)family["buildId"];
    static string MemberDirectory(string slot) => (context != null && context.Consumer) ? context.GeneratedRoot + "/Collections/" + slot : "Assets/AssetForgeCollections/" + slot;
    static string Canonical(JToken value) { if (value is JObject obj) return "{" + string.Join(",", obj.Properties().OrderBy(p => p.Name, StringComparer.Ordinal).Select(p => JsonConvert.SerializeObject(p.Name) + ":" + Canonical(p.Value))) + "}"; if (value is JArray array) return "[" + string.Join(",", array.Select(Canonical)) + "]"; return value.ToString(Formatting.None); }
    static string Identity(JToken value) => Hash(Encoding.UTF8.GetBytes(Canonical(value)));
    static string Slot(string collection, string member) => "afc_" + Identity(new JObject { ["collectionId"] = collection, ["memberId"] = member }).Substring(0, 32);
    static string Safe(string root, string relative) { if (relative.Contains("\\") || Path.IsPathRooted(relative) || relative.Split('/').Any(part => part == ".." || part == "." || part.Length == 0)) throw new Exception("Unsafe adapter path"); var path = Path.GetFullPath(Path.Combine(root, relative)); if (!path.StartsWith(Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw new Exception("Adapter path escapes root"); return path; }
    static void WriteNewOrIdentical(string path, byte[] bytes) { if (File.Exists(path)) { if (HashFile(path) != Hash(bytes)) throw new Exception("Immutable family path conflict: " + path); return; } Directory.CreateDirectory(Path.GetDirectoryName(path)); File.WriteAllBytes(path, bytes); }
    public static void ValidateFixture()
    {
        EnsureProject();
        if (context.Consumer) throw new Exception("Expected a disposable collection fixture, found a consumer project marker.");
    }
    public static void ValidateConsumerProject()
    {
        EnsureProject();
        if (!context.Consumer) throw new Exception("Expected an explicitly marked consumer project.");
    }
    // Public Execute calls cannot rely on callers having run SetupConsumerProject.
    // Only the importer-owned scene, or an empty untitled scene on first import,
    // is eligible; never inspect or save an authored consumer scene.
    static void RequireOwnedConsumerScene()
    {
        if (context == null || !context.Consumer) return;
        if (SceneManager.sceneCount != 1)
            throw new Exception("Consumer collection import requires exactly one open scene.");
        var scene = SceneManager.GetActiveScene();
        if (!scene.IsValid() || !scene.isLoaded)
            throw new Exception("Consumer collection import requires a loaded active scene.");
        if (!string.IsNullOrEmpty(scene.path)) {
            if (!scene.path.Equals(ManagedScenePath, StringComparison.OrdinalIgnoreCase))
                throw new Exception("Consumer collection import refuses an authored active scene: " + scene.path);
        } else if (File.Exists(ManagedScenePath) || scene.rootCount != 0 || scene.isDirty) {
            throw new Exception("Consumer collection import requires a pristine empty untitled scene or the existing generated scene.");
        }
    }
    static string CanonicalAssetRoot(string value, string label)
    {
        if (string.IsNullOrWhiteSpace(value) || !value.StartsWith("Assets/", StringComparison.Ordinal)
            || value.Contains("\\") || value.EndsWith("/", StringComparison.Ordinal) || Path.IsPathRooted(value))
            throw new Exception(label + " must be a canonical Assets/ path");
        var parts = value.Split('/');
        foreach (var part in parts) {
            if (part.Length == 0 || part == "." || part == ".." || part.EndsWith(".", StringComparison.Ordinal)
                || part.EndsWith(" ", StringComparison.Ordinal) || part.IndexOf(':') >= 0
                || part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
                throw new Exception(label + " contains an unsafe or ambiguous path segment");
            var stem = part.Split('.')[0].ToUpperInvariant();
            if (stem == "CON" || stem == "PRN" || stem == "AUX" || stem == "NUL"
                || (stem.Length == 4 && (stem.StartsWith("COM", StringComparison.Ordinal)
                    || stem.StartsWith("LPT", StringComparison.Ordinal)) && char.IsDigit(stem[3])))
                throw new Exception(label + " contains a reserved Windows device name");
        }
        return value;
    }
    static bool Nested(string left, string right) =>
        left.Equals(right, StringComparison.OrdinalIgnoreCase)
        || left.StartsWith(right + "/", StringComparison.OrdinalIgnoreCase)
        || right.StartsWith(left + "/", StringComparison.OrdinalIgnoreCase);
    static void RejectReparsePoints(string assetRoot, string label)
    {
        var current = Path.GetFullPath(Application.dataPath);
        foreach (var part in assetRoot.Substring("Assets/".Length).Split('/')) {
            current = Path.Combine(current, part);
            if (Directory.Exists(current) && (File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                throw new Exception(label + " traverses a reparse point: " + current);
        }
    }
    static void EnsureProject()
    {
        if (Application.unityVersion != "6000.5.5f1") throw new Exception("Unsupported Unity editor version: " + Application.unityVersion);
        Directory.SetCurrentDirectory(Project);
        var fixturePath = Path.Combine(Project, ".asset-forge-collection-fixture.json");
        var consumerPath = Path.Combine(Project, ".asset-forge-collection-consumer.json");
        if (File.Exists(fixturePath) && File.Exists(consumerPath))
            throw new Exception("Project cannot declare both fixture and consumer collection modes");
        if (File.Exists(fixturePath)) {
            var marker = JObject.Parse(File.ReadAllText(fixturePath));
            var adapterVersion = (string)marker["adapterVersion"];
            if ((string)marker["kind"] != "disposable-collection-fixture" || (string)marker["engine"] != "unity-6000.5-hdrp"
                || (adapterVersion != LegacyFixtureVersion && adapterVersion != Version))
                throw new Exception("Unmarked or incompatible Unity fixture");
            context = new ProjectContext {
                Consumer = false, GeneratedRoot = "Assets/AssetForgeImports", BindingsRoot = null,
                ScenePath = FixtureScenePath, ReceiptPath = Path.Combine(Project, "Library/AssetForgeCollectionReceipt.json")
            };
            return;
        }
        if (!File.Exists(consumerPath)) throw new Exception("Collection import requires an explicit fixture or consumer-project marker");
        var consumer = JObject.Parse(File.ReadAllText(consumerPath));
        var actualKeys = consumer.Properties().Select(property => property.Name).OrderBy(value => value, StringComparer.Ordinal).ToArray();
        var expectedKeys = new[] { "adapterVersion", "bindingsRoot", "engine", "generatedRoot", "kind" }.OrderBy(value => value, StringComparer.Ordinal).ToArray();
        if (!actualKeys.SequenceEqual(expectedKeys)
            || (string)consumer["kind"] != "asset-forge-collection-consumer"
            || (string)consumer["engine"] != "unity-6000.5-hdrp"
            || (string)consumer["adapterVersion"] != Version)
            throw new Exception("Invalid Asset Forge consumer-project marker");
        var generated = CanonicalAssetRoot((string)consumer["generatedRoot"], "generatedRoot");
        var bindings = CanonicalAssetRoot((string)consumer["bindingsRoot"], "bindingsRoot");
        if (Nested(generated, bindings)) throw new Exception("generatedRoot and bindingsRoot must be disjoint and non-nested");
        RejectReparsePoints(generated, "generatedRoot");
        RejectReparsePoints(bindings, "bindingsRoot");
        if (PlayerSettings.colorSpace != ColorSpace.Linear
            || !(GraphicsSettings.defaultRenderPipeline is HDRenderPipelineAsset)
            || (QualitySettings.renderPipeline != null && !(QualitySettings.renderPipeline is HDRenderPipelineAsset)))
            throw new Exception("Consumer project must already use Linear color space and HDRP; the adapter will not rewrite project rendering settings");
        var markerIdentity = Identity(consumer).Substring(0, 24);
        context = new ProjectContext {
            Consumer = true, GeneratedRoot = generated, BindingsRoot = bindings,
            ScenePath = generated + "/AssetForgeCollectionImport.unity",
            ReceiptPath = Path.Combine(Project, "Library/AssetForgeCollectionReceipt-" + markerIdentity)
        };
    }
    static JObject VerifyArchive(string archive, string repo, string python)
    {
        var output = Path.Combine(Path.GetTempPath(), "asset-forge-verified-" + Guid.NewGuid().ToString("N") + ".json");
        var script = Path.Combine(repo, "adapters/collections/asset_forge_collections.py");
        var start = new System.Diagnostics.ProcessStartInfo(python, "\"" + script + "\" \"" + archive + "\" --output \"" + output + "\"") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
        using (var process = System.Diagnostics.Process.Start(start)) { var stdout = process.StandardOutput.ReadToEnd(); var stderr = process.StandardError.ReadToEnd(); process.WaitForExit(); if (process.ExitCode != 0) throw new Exception("Collection preflight rejected: " + stderr); }
        var verified = JObject.Parse(File.ReadAllText(output)); File.Delete(output);
        if ((string)verified["archiveSha256"] != HashFile(archive)) throw new Exception("Archive changed during independent verification");
        return verified;
    }
    static Dictionary<string, byte[]> ReadZip(byte[] bytes)
    {
        using (var stream = new MemoryStream(bytes)) using (var zip = new ZipArchive(stream, ZipArchiveMode.Read)) {
            var result = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase); long total = 0;
            foreach (var entry in zip.Entries) { if (entry.FullName.EndsWith("/")) continue; Safe(Path.GetTempPath(), entry.FullName); if (entry.Length > 536870912 || (total += entry.Length) > 536870912 || result.ContainsKey(entry.FullName)) throw new Exception("Unsafe/duplicate ZIP payload"); using (var input = entry.Open()) using (var data = new MemoryStream()) { input.CopyTo(data); result.Add(entry.FullName, data.ToArray()); } }
            return result;
        }
    }
    static JObject ReadGlb(byte[] bytes) { if (BitConverter.ToUInt32(bytes, 0) != 0x46546c67 || BitConverter.ToUInt32(bytes, 4) != 2 || BitConverter.ToUInt32(bytes, 8) != bytes.Length || BitConverter.ToUInt32(bytes, 16) != 0x4e4f534a) throw new Exception("Invalid verified GLB header"); return JObject.Parse(Encoding.UTF8.GetString(bytes, 20, (int)BitConverter.ToUInt32(bytes, 12))); }
    static Vector3 Vector(JToken value, bool reflect = true) => new Vector3((float)value["x"] * (reflect ? -1 : 1), (float)value["y"], (float)value["z"]);
    static Quaternion Rotation(JToken value) => new Quaternion((float)value["x"], -(float)value["y"], -(float)value["z"], (float)value["w"]);
    static string Relative(Transform child, Transform root) { var names = new List<string>(); while (child && child != root) { names.Insert(0, child.name); child = child.parent; } return string.Join("/", names); }
    static JObject EmptyReceipt(string collection) => new JObject { ["schemaVersion"] = "1.0", ["collectionId"] = collection, ["members"] = new JArray() };
    static JObject Receipt(string collection)
    {
        var path = ReceiptPath(collection);
        var result = File.Exists(path) ? JObject.Parse(File.ReadAllText(path)) : EmptyReceipt(collection);
        if ((string)result["collectionId"] != collection) throw new Exception("Foreign collection receipt");
        return result;
    }
    static GameObject[] Roots() => SceneManager.GetActiveScene().GetRootGameObjects();
    static string FolderFingerprint(string path) => Identity(new JArray(Directory.GetFiles(path, "*", SearchOption.AllDirectories).OrderBy(file => file, StringComparer.Ordinal).Select(file => new JObject { ["path"] = file.Substring(path.Length).Replace('\\', '/'), ["sha256"] = HashFile(file) })));
    static string ManagedFingerprint(JObject entry) => Identity(new JObject { ["family"] = FolderFingerprint((string)entry["familyPath"]), ["prefab"] = HashFile((string)entry["prefabPath"]), ["prefabMeta"] = HashFile((string)entry["prefabPath"] + ".meta") });
    static bool PlacementMatches(GameObject instance, GameObject prefab)
    {
        if (!instance || !prefab) return false;
        var actual = instance.GetComponentsInChildren<MeshFilter>(true).ToDictionary(filter => Relative(filter.transform, instance.transform));
        var expected = prefab.GetComponentsInChildren<MeshFilter>(true).ToDictionary(filter => Relative(filter.transform, prefab.transform));
        if (!actual.Keys.OrderBy(x => x).SequenceEqual(expected.Keys.OrderBy(x => x))) return false;
        foreach (var key in expected.Keys) if (actual[key].sharedMesh != expected[key].sharedMesh) return false;
        return instance.GetComponentsInChildren<LODGroup>(true).Length == prefab.GetComponentsInChildren<LODGroup>(true).Length && instance.GetComponentsInChildren<Collider>(true).Length == prefab.GetComponentsInChildren<Collider>(true).Length;
    }
    public static JObject Inspect(string collection)
    {
        EnsureProject(); var receipt = Receipt(collection); var roots = Roots(); var members = new JArray();
        foreach (JObject entry in receipt["members"]) {
            var matches = roots.Where(root => root.name == (string)entry["slotId"]).ToArray(); string fingerprint = new string('0', 64); bool valid = false;
            try { fingerprint = ManagedFingerprint(entry); valid = fingerprint == (string)entry["managedFingerprint"] && matches.Length == 1 && PlacementMatches(matches[0], AssetDatabase.LoadAssetAtPath<GameObject>((string)entry["prefabPath"])); } catch { valid = false; }
            members.Add(new JObject { ["memberId"] = entry["memberId"], ["familyId"] = entry["familyId"], ["packageSha256"] = entry["packageSha256"], ["slotId"] = entry["slotId"], ["managedState"] = valid ? "verified" : "conflict", ["managedFingerprint"] = fingerprint });
        }
        return new JObject { ["schemaVersion"] = "1.0", ["engine"] = "unity-6000.5-hdrp", ["collectionId"] = collection, ["dirty"] = SceneManager.GetActiveScene().isDirty, ["members"] = members, ["occupiedSlots"] = new JArray(roots.Where(root => root.name.StartsWith("afc_", StringComparison.Ordinal)).Select(root => root.name).Distinct(StringComparer.Ordinal).OrderBy(name => name, StringComparer.Ordinal)) };
    }
    static JObject Plan(JObject manifest, JObject inspection, string archive, string repo, string python)
    {
        var scratch = Path.Combine(Path.GetTempPath(), "asset-forge-plan-" + Guid.NewGuid().ToString("N")); var input = scratch + "-inspection.json"; var output = scratch + "-result.json";
        File.WriteAllText(input, inspection.ToString());
        var start = new System.Diagnostics.ProcessStartInfo(python, "\"" + Path.Combine(repo, "adapters/collections/asset_forge_collections.py") + "\" \"" + archive + "\" --inspection \"" + input + "\" --output \"" + output + "\"") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true, RedirectStandardOutput = true };
        using (var process = System.Diagnostics.Process.Start(start)) { var stdout = process.StandardOutput.ReadToEnd(); var stderr = process.StandardError.ReadToEnd(); process.WaitForExit(); if (process.ExitCode != 0) throw new Exception(stderr); }
        var plan = (JObject)JObject.Parse(File.ReadAllText(output))["plan"]; File.Delete(input); File.Delete(output); return plan;
    }
    static Texture2D ImportTexture(string assetPath, bool srgb, bool normal = false)
    {
        AssetDatabase.ImportAsset(assetPath, ImportAssetOptions.ForceSynchronousImport);
        var importer = (TextureImporter)AssetImporter.GetAtPath(assetPath); importer.sRGBTexture = srgb; importer.textureType = normal ? TextureImporterType.NormalMap : TextureImporterType.Default; importer.textureCompression = TextureImporterCompression.Uncompressed; importer.mipmapEnabled = true; importer.SaveAndReimport();
        return AssetDatabase.LoadAssetAtPath<Texture2D>(assetPath);
    }
    static Texture2D Decode(byte[] data) { var texture = new Texture2D(2, 2, TextureFormat.RGBA32, false, true); if (!texture.LoadImage(data)) throw new Exception("PNG decode failed"); return texture; }
    static Dictionary<string, Material> Materials(string directory, Dictionary<string, byte[]> payloads, JObject manifest, bool reuseAssets)
    {
        var result = new Dictionary<string, Material>();
        foreach (var variant in manifest["variants"]) foreach (var lod in variant["lods"]) foreach (JObject source in ReadGlb(payloads[(string)lod["path"]])["materials"]) {
            var name = (string)source["name"]; if (result.ContainsKey(name)) continue;
            var materialPath = PayloadPath(directory, "Materials", Encoding.UTF8.GetBytes(name), ".mat");
            if (reuseAssets) { var existing = AssetDatabase.LoadAssetAtPath<Material>(materialPath); if (!existing) throw new Exception("Verified family material is missing"); result[name] = existing; continue; }
            var bindings = source["extras"]["textureBindings"]; var pbr = source["pbrMetallicRoughness"]; var material = new Material(Shader.Find("HDRP/Lit")) { name = name };
            var color = (JArray)pbr["baseColorFactor"]; // glTF factors are linear; Unity ShaderLab Color properties use sRGB values.
            material.SetColor("_BaseColor", new Color((float)color[0], (float)color[1], (float)color[2], (float)color[3]).gamma);
            foreach (var mapping in new[] { new[] { "baseColor", "_BaseColorMap" }, new[] { "normal", "_NormalMap" }, new[] { "emissive", "_EmissiveColorMap" } }) {
                var relative = (string)bindings[mapping[0]]; if (relative == null) continue; var target = PayloadPath(directory, "Textures/" + mapping[0], payloads[relative], ".png"); WriteNewOrIdentical(target, payloads[relative]); material.SetTexture(mapping[1], ImportTexture(target, mapping[0] != "normal", mapping[0] == "normal"));
            }
            var rough = Decode(payloads[(string)bindings["roughness"]]); var metal = Decode(payloads[(string)bindings["metallic"]]); var ao = Decode(payloads[(string)bindings["ambientOcclusion"]]);
            var mask = new Texture2D(rough.width, rough.height, TextureFormat.RGBA32, false, true); var rp = rough.GetPixels(); var mp = metal.GetPixels(); var ap = ao.GetPixels();
            mask.SetPixels(rp.Select((pixel, index) => new Color(mp[index].r, ap[index].r, 0, 1 - pixel.r)).ToArray()); mask.Apply();
            var maskBytes = mask.EncodeToPNG(); var maskPath = PayloadPath(directory, "Masks", maskBytes, ".png"); WriteNewOrIdentical(maskPath, maskBytes); material.SetTexture("_MaskMap", ImportTexture(maskPath, false));
            // HDRP's masked branch ignores scalar fallbacks: remap the stored channels to
            // metallicTexture * metallicFactor and 1 - roughnessTexture * roughnessFactor.
            material.SetFloat("_Metallic", (float)pbr["metallicFactor"]); material.SetFloat("_Smoothness", 1 - (float)pbr["roughnessFactor"]); material.SetFloat("_MetallicRemapMin", 0); material.SetFloat("_MetallicRemapMax", (float)pbr["metallicFactor"]); material.SetFloat("_SmoothnessRemapMin", 1 - (float)pbr["roughnessFactor"]); material.SetFloat("_SmoothnessRemapMax", 1);
            if (source["emissiveFactor"] is JArray emissive) { var factor = new Color((float)emissive[0], (float)emissive[1], (float)emissive[2]); material.SetColor("_EmissiveColor", factor); material.SetColor("_EmissiveColorLDR", factor.gamma); material.SetFloat("_UseEmissiveIntensity", 0); }
            HDShaderUtils.ResetMaterialKeywords(material); AssetDatabase.CreateAsset(material, materialPath); AssetDatabase.SaveAssetIfDirty(material); result[name] = material;
            Object.DestroyImmediate(rough); Object.DestroyImmediate(metal); Object.DestroyImmediate(ao); Object.DestroyImmediate(mask);
        }
        return result;
    }
    static void AddIdentity(GameObject variantRoot, JToken identityData)
    {
        foreach (var socket in identityData["sockets"]) { var node = new GameObject("socket_" + (string)socket["name"]); node.transform.SetParent(variantRoot.transform, false); node.transform.localPosition = Vector(socket["transform"]["position"]); node.transform.localRotation = Rotation(socket["transform"]["rotation"]); node.transform.localScale = Vector(socket["transform"]["scale"], false); }
        foreach (var item in identityData["colliders"]) {
            var node = new GameObject("collider_" + (string)item["name"]); node.transform.SetParent(variantRoot.transform, false); node.transform.localPosition = Vector(item["position"]); node.transform.localRotation = Rotation(item["rotation"]); node.transform.localScale = Vector(item["scale"], false); var size = Vector(item["dimensions"], false);
            if ((string)item["type"] == "box") node.AddComponent<BoxCollider>().size = size;
            else if ((string)item["type"] == "capsule") { var capsule = node.AddComponent<CapsuleCollider>(); capsule.direction = 1; capsule.height = size.y; capsule.radius = Mathf.Max(size.x, size.z) * .5f; }
            else if ((string)item["type"] == "cylinder") { var primitive = GameObject.CreatePrimitive(PrimitiveType.Cylinder); var mesh = Object.Instantiate(primitive.GetComponent<MeshFilter>().sharedMesh); Object.DestroyImmediate(primitive); mesh.name = "native-cylinder-collision"; var vertices = mesh.vertices; for (int index = 0; index < vertices.Length; index++) vertices[index] = Vector3.Scale(vertices[index], new Vector3(size.x, size.y * .5f, size.z)); mesh.vertices = vertices; mesh.RecalculateBounds(); var collider = node.AddComponent<MeshCollider>(); collider.sharedMesh = mesh; collider.convex = true; }
            else throw new Exception("Unsupported collider type");
        }
    }
    internal static GameObject BuildPrefab(string slot, JObject manifest, string directory, Dictionary<string, byte[]> payloads, bool reuseAssets)
    {
        Directory.CreateDirectory(directory + "/Materials"); AssetDatabase.Refresh(ImportAssetOptions.ForceSynchronousImport);
        var materials = Materials(directory, payloads, manifest, reuseAssets); var root = new GameObject(slot);
        try {
            int variantIndex = 0;
            foreach (var variant in manifest["variants"]) {
                var variantRoot = new GameObject("variant_" + variantIndex); variantRoot.transform.SetParent(root.transform, false); variantRoot.transform.localPosition = new Vector3(4 * variantIndex, 0, 0); var lods = new List<LOD>();
                foreach (var lod in variant["lods"]) {
                    var modelBytes = payloads[(string)lod["path"]]; var target = PayloadPath(directory, "Models", modelBytes, ".glb"); if (!reuseAssets) { WriteNewOrIdentical(target, modelBytes); AssetDatabase.ImportAsset(target, ImportAssetOptions.ForceSynchronousImport); } var model = AssetDatabase.LoadAssetAtPath<GameObject>(target); if (!model) throw new Exception("glTFast did not produce a native model: " + target);
                    var renderers = new List<Renderer>(); int triangleCount = 0;
                    foreach (var filter in model.GetComponentsInChildren<MeshFilter>(true)) {
                        var mesh = filter.sharedMesh; if (!mesh || !mesh.HasVertexAttribute(VertexAttribute.Normal) || !mesh.HasVertexAttribute(VertexAttribute.Tangent) || !mesh.HasVertexAttribute(VertexAttribute.TexCoord0)) throw new Exception("Imported GLB lacks required geometry attributes");
                        triangleCount += Enumerable.Range(0, mesh.subMeshCount).Sum(submesh => (int)mesh.GetIndexCount(submesh) / 3);
                        var node = new GameObject("lod" + (int)lod["level"] + "_" + filter.name); node.transform.SetParent(variantRoot.transform, false); node.transform.localPosition = filter.transform.position; node.transform.localRotation = filter.transform.rotation; node.transform.localScale = filter.transform.lossyScale;
                        node.AddComponent<MeshFilter>().sharedMesh = mesh; var renderer = node.AddComponent<MeshRenderer>(); renderer.sharedMaterials = filter.GetComponent<Renderer>().sharedMaterials.Select(material => materials[material.name]).ToArray(); renderers.Add(renderer);
                    }
                    if (triangleCount != (int)lod["metrics"]["triangleCount"]) throw new Exception("Native GLB triangle inventory differs from production manifest");
                    var coverage = (float)variant["lodPolicy"]["levels"][(int)lod["level"]]["transitionScreenCoverage"]["minimum"]; lods.Add(new LOD(coverage, renderers.ToArray()));
                }
                var group = variantRoot.AddComponent<LODGroup>(); group.SetLODs(lods.ToArray()); group.RecalculateBounds(); AddIdentity(variantRoot, variant["lods"][0]["identity"]); variantIndex++;
            }
            // Persist generated collision meshes as native adapter assets, never as a new art pipeline.
            foreach (var collider in root.GetComponentsInChildren<MeshCollider>(true)) if (string.IsNullOrEmpty(AssetDatabase.GetAssetPath(collider.sharedMesh))) {
                var path = PayloadPath(directory, "Materials", Encoding.UTF8.GetBytes(Relative(collider.transform, root.transform)), ".asset");
                if (reuseAssets) { var existing = AssetDatabase.LoadAssetAtPath<Mesh>(path); if (!existing) throw new Exception("Verified native collider is missing"); var temporary = collider.sharedMesh; collider.sharedMesh = existing; Object.DestroyImmediate(temporary); }
                else { AssetDatabase.CreateAsset(collider.sharedMesh, path); AssetDatabase.SaveAssetIfDirty(collider.sharedMesh); }
            }
            return root;
        } catch { Object.DestroyImmediate(root); throw; }
    }
    static void PreflightOverrides(JObject member, JObject oldEntry, JObject familyManifest, Dictionary<string, byte[]> payloads)
    {
        if (oldEntry == null) return; var root = Roots().Single(item => item.name == (string)oldEntry["slotId"]);
        var allowedPaths = new HashSet<string> { "" }; int variant = 0;
        foreach (var selection in familyManifest["variants"]) {
            var prefix = "variant_" + variant++; allowedPaths.Add(prefix);
            foreach (var lod in selection["lods"]) foreach (var node in ReadGlb(payloads[(string)lod["path"]])["nodes"]) if (node["mesh"] != null) allowedPaths.Add(prefix + "/lod" + (int)lod["level"] + "_" + (string)node["name"]);
            foreach (var socket in selection["lods"][0]["identity"]["sockets"]) allowedPaths.Add(prefix + "/socket_" + (string)socket["name"]);
            foreach (var collider in selection["lods"][0]["identity"]["colliders"]) allowedPaths.Add(prefix + "/collider_" + (string)collider["name"]);
        }
        var prefab = AssetDatabase.LoadAssetAtPath<GameObject>((string)oldEntry["prefabPath"]);
        // Added overrides do not appear in GetPropertyModifications. Follow their
        // nearest managed ancestor so even a nested authored subtree is protected.
        void RequireSurvivingAncestor(GameObject added, string kind) {
            for (var current = added.transform; current; current = current.parent) {
                var source = PrefabUtility.GetCorrespondingObjectFromSource(current.gameObject);
                if (source && AssetDatabase.GetAssetPath(source) == (string)oldEntry["prefabPath"]) {
                    if (!allowedPaths.Contains(Relative(source.transform, prefab.transform))) throw new Exception("Retiring a node would discard a game-authored added " + kind);
                    return;
                }
                if (current == root.transform) break;
            }
            throw new Exception("Cannot verify the managed ancestor of a game-authored added " + kind);
        }
        foreach (var added in PrefabUtility.GetAddedGameObjects(root)) RequireSurvivingAncestor(added.instanceGameObject, "GameObject");
        foreach (var added in PrefabUtility.GetAddedComponents(root)) RequireSurvivingAncestor(added.instanceComponent.gameObject, "component");
        foreach (var modification in PrefabUtility.GetPropertyModifications(root) ?? Array.Empty<PropertyModification>()) {
            var target = modification.target as GameObject;
            if (!target && modification.target is Component component) target = component.gameObject;
            if (target && !allowedPaths.Contains(Relative(target.transform, prefab.transform))) throw new Exception("Retiring a node would discard a game-authored override");
        }
    }
    static string[] DirtyProjectAssetPaths()
    {
        // Unity dirties non-saveable built-in/package shader objects during import.
        // Package-manager provenance distinguishes these from editable project work.
        return Resources.FindObjectsOfTypeAll<Object>().Where(asset => EditorUtility.IsPersistent(asset) && EditorUtility.IsDirty(asset)).Select(AssetDatabase.GetAssetPath)
            .Where(path => {
                if (path.StartsWith("Assets/", StringComparison.Ordinal)) return true;
                if (!path.StartsWith("Packages/", StringComparison.Ordinal)) return false;
                var package = UnityEditor.PackageManager.PackageInfo.FindForAssetPath(path);
                return package != null && (package.source == UnityEditor.PackageManager.PackageSource.Embedded || package.source == UnityEditor.PackageManager.PackageSource.Local);
            }).Distinct().ToArray();
    }
    public static JObject Execute(string archive, string repo, string python, JObject expectedPlan = null, bool apply = false)
    {
        EnsureProject(); RequireOwnedConsumerScene(); var archiveBytes = File.ReadAllBytes(archive); var verified = VerifyArchive(archive, repo, python);
        if (Hash(archiveBytes) != (string)verified["archiveSha256"]) throw new Exception("Archive changed during collection preflight");
        var manifest = (JObject)verified["manifest"]; var collection = (string)manifest["collectionId"]; var inspection = Inspect(collection); var plan = Plan(manifest, inspection, archive, repo, python);
        if ((string)plan["deliveryId"] != (string)manifest["deliveryId"]) throw new Exception("Archive changed during collection planning");
        if (!(bool)plan["executable"]) throw new Exception("COLLECTION_IMPORT_CONFLICT_BEFORE_MUTATION");
        // Unity's scene-save/import path can flush unrelated dirty assets even
        // without an explicit SaveAssets call. Fail before any mutation; a verified
        // no-op reimport never enters that path and may preserve unsaved assets.
        if (plan["actions"].Any(action => (string)action["action"] != "verified-reuse")) {
            var dirtyAssets = DirtyProjectAssetPaths();
            if (dirtyAssets.Length != 0) throw new Exception("COLLECTION_IMPORT_CONFLICT_BEFORE_MUTATION: unsaved project assets: " + string.Join(", ", dirtyAssets));
        }
        var receipt = Receipt(collection); var outer = ReadZip(archiveBytes); var prepared = new List<Tuple<JObject, JObject, Dictionary<string, byte[]>, JObject>>();
        foreach (JObject member in manifest["members"]) {
            var data = ReadZip(outer[(string)member["packagePath"]]); var family = JObject.Parse(Encoding.UTF8.GetString(data["manifest.json"])); var old = receipt["members"].OfType<JObject>().SingleOrDefault(entry => (string)entry["memberId"] == (string)member["memberId"]); PreflightOverrides(member, old, family, data); prepared.Add(Tuple.Create(member, family, data, old));
            var destination = FamilyPath(family);
            if (Path.GetFullPath(destination).Length + 64 >= 260) throw new Exception("Unity project path is too long for native asset import; choose a shorter project path");
            var prefabDestination = MemberDirectory(Slot(collection, (string)member["memberId"])) + "/Member.prefab";
            if (old == null && (File.Exists(prefabDestination) || File.Exists(prefabDestination + ".meta"))) throw new Exception("Unclaimed member prefab conflict before mutation");
            bool ownedDestination = receipt["members"].Any(entry => (string)entry["familyPath"] == destination && (string)entry["packageSha256"] == (string)member["packageSha256"]);
            if (Directory.Exists(destination) && !ownedDestination) throw new Exception("Unclaimed native family destination conflict before mutation");
            if (prepared.Any(item => FamilyPath(item.Item2) == destination && (string)item.Item1["packageSha256"] != (string)member["packageSha256"])) throw new Exception("Conflicting shared family destination before mutation");
        }
        var managedPaths = prepared.SelectMany(item => new[] { FamilyPath(item.Item2), MemberDirectory(Slot(collection, (string)item.Item1["memberId"])) });
        foreach (var asset in Resources.FindObjectsOfTypeAll<Object>().Where(asset => EditorUtility.IsPersistent(asset) && EditorUtility.IsDirty(asset))) {
            var path = AssetDatabase.GetAssetPath(asset);
            if (managedPaths.Any(directory => path.StartsWith(directory + "/", StringComparison.OrdinalIgnoreCase)))
                throw new Exception("Dirty managed asset conflict before mutation");
        }
        var writes = new JArray();
        if (!apply) return new JObject { ["status"] = "preview", ["plan"] = plan, ["inspection"] = inspection, ["writes"] = writes };
        if (!JToken.DeepEquals(expectedPlan, plan)) throw new Exception("STALE_COLLECTION_IMPORT_PLAN");
        if (plan["actions"].All(action => (string)action["action"] == "verified-reuse")) return new JObject { ["status"] = "succeeded", ["plan"] = plan, ["inspection"] = inspection, ["writes"] = writes };
        if (context != null && context.Consumer) {
            Directory.CreateDirectory(context.GeneratedRoot);
            AssetDatabase.Refresh(ImportAssetOptions.ForceSynchronousImport);
        }
        int index = 0;
        foreach (var item in prepared) {
            var action = plan["actions"][index++]; if ((string)action["action"] == "verified-reuse") continue;
            var member = item.Item1; var family = item.Item2; var slot = (string)action["slotId"]; var familyPath = FamilyPath(family); var prefabPath = MemberDirectory(slot) + "/Member.prefab";
            var reuseAssets = receipt["members"].Any(entry => (string)entry["familyPath"] == familyPath && (string)entry["packageSha256"] == (string)member["packageSha256"]);
            var generated = BuildPrefab(slot, family, familyPath, item.Item3, reuseAssets); Directory.CreateDirectory(Path.GetDirectoryName(prefabPath)); AssetDatabase.Refresh(ImportAssetOptions.ForceSynchronousImport);
            PrefabUtility.SaveAsPrefabAsset(generated, prefabPath, out var success); Object.DestroyImmediate(generated); if (!success) throw new Exception("Native member prefab save failed");
            var instance = Roots().SingleOrDefault(root => root.name == slot);
            if (!instance) { instance = (GameObject)PrefabUtility.InstantiatePrefab(AssetDatabase.LoadAssetAtPath<GameObject>(prefabPath)); instance.name = slot; var source = verified["source"]["members"].Single(entry => (string)entry["id"] == (string)member["memberId"]); var position = (JArray)source["presentation"]["positionMeters"]; instance.transform.position = new Vector3(-(float)position[0], (float)position[1], (float)position[2]); instance.transform.rotation = Quaternion.Euler(0, -(float)source["presentation"]["yawDegrees"], 0); }
            writes.Add(new JObject { ["memberId"] = member["memberId"], ["action"] = action["action"], ["familyPath"] = familyPath, ["prefabPath"] = prefabPath });
            var entry = new JObject { ["memberId"] = member["memberId"], ["familyId"] = member["familyId"], ["packageSha256"] = member["packageSha256"], ["slotId"] = slot, ["familyPath"] = familyPath, ["prefabPath"] = prefabPath };
            entry["managedFingerprint"] = ManagedFingerprint(entry); if (item.Item4 != null) item.Item4.Replace(entry); else ((JArray)receipt["members"]).Add(entry);
        }
        EditorSceneManager.MarkSceneDirty(SceneManager.GetActiveScene());
        if (!EditorSceneManager.SaveScene(SceneManager.GetActiveScene(), ManagedScenePath)) throw new Exception("Collection scene save failed");
        File.WriteAllText(ReceiptPath(collection), receipt.ToString());
        var after = Inspect(collection); if (after["members"].Any(entry => (string)entry["managedState"] != "verified")) throw new Exception("Unity post-save verification failed");
        return new JObject { ["status"] = "succeeded", ["plan"] = plan, ["inspection"] = after, ["writes"] = writes };
    }
    public static void SetupFixture()
    {
        EnsureProject();
        if (context.Consumer) throw new Exception("SetupFixture cannot run in a consumer project.");
        // Setup may initialize HDRP project resources or open the fixture scene.
        // Its broader initialization is allowed only with no unsaved user work.
        var dirtyAssets = DirtyProjectAssetPaths();
        if (SceneManager.GetActiveScene().isDirty || dirtyAssets.Length != 0)
            throw new Exception("Unsaved project work must be resolved before fixture setup: scene=" + SceneManager.GetActiveScene().isDirty + "; assets=" + string.Join(", ", dirtyAssets));
        Directory.CreateDirectory("Assets/AssetForgeFixture"); AssetDatabase.Refresh();
        var asset = AssetDatabase.LoadAssetAtPath<HDRenderPipelineAsset>("Assets/AssetForgeFixture/HDRP.asset");
        if (!asset) {
            PlayerSettings.colorSpace = ColorSpace.Linear;
            asset = ScriptableObject.CreateInstance<HDRenderPipelineAsset>(); AssetDatabase.CreateAsset(asset, "Assets/AssetForgeFixture/HDRP.asset");
            var globalSettings = (Object)typeof(HDRenderPipelineAsset).Assembly.GetType("UnityEngine.Rendering.HighDefinition.HDRenderPipelineGlobalSettings", true).GetMethod("Ensure", BindingFlags.NonPublic | BindingFlags.Static).Invoke(null, new object[] { true });
            if (!globalSettings) throw new Exception("HDRP global settings initialization failed"); AssetDatabase.SaveAssetIfDirty(globalSettings);
            GraphicsSettings.defaultRenderPipeline = asset; QualitySettings.renderPipeline = asset; AssetDatabase.SaveAssetIfDirty(asset);
        } else if (PlayerSettings.colorSpace != ColorSpace.Linear || GraphicsSettings.defaultRenderPipeline != asset || (QualitySettings.renderPipeline && QualitySettings.renderPipeline != asset)) throw new Exception("Existing fixture HDRP configuration differs; resolve before import");
        if (File.Exists(ManagedScenePath)) EditorSceneManager.OpenScene(ManagedScenePath); else { EditorSceneManager.NewScene(NewSceneSetup.EmptyScene); EditorSceneManager.SaveScene(SceneManager.GetActiveScene(), ManagedScenePath); }
    }
    public static void SetupConsumerProject()
    {
        EnsureProject();
        if (!context.Consumer) throw new Exception("SetupConsumerProject requires the consumer marker.");
        if (SceneManager.sceneCount != 1)
            throw new Exception("Consumer import refuses additive scenes before changing the active scene.");
        var dirtyAssets = DirtyProjectAssetPaths();
        if (SceneManager.GetActiveScene().isDirty || dirtyAssets.Length != 0)
            throw new Exception("Unsaved project work must be resolved before consumer import: scene=" + SceneManager.GetActiveScene().isDirty + "; assets=" + string.Join(", ", dirtyAssets));
        for (int index = 0; index < SceneManager.sceneCount; index++) {
            var scene = SceneManager.GetSceneAt(index);
            if (!string.IsNullOrEmpty(scene.path) && !scene.path.Equals(ManagedScenePath, StringComparison.OrdinalIgnoreCase))
                throw new Exception("Consumer import requires no authored scene to be open: " + scene.path);
        }
        if (File.Exists(ManagedScenePath)) {
            EditorSceneManager.OpenScene(ManagedScenePath);
        } else {
            // First-run setup remains non-mutating until Execute has verified the archive,
            // produced an executable plan and compared the explicitly reviewed plan.
            var active = SceneManager.GetActiveScene();
            if (!string.IsNullOrEmpty(active.path) || active.rootCount != 0)
                throw new Exception("First consumer import requires a clean empty untitled scene until archive preflight succeeds");
        }
        RequireOwnedConsumerScene();
    }
    static void SetupTarget()
    {
        EnsureProject();
        if (context.Consumer) SetupConsumerProject(); else SetupFixture();
    }
    public static void RunCommandLine()
    {
        try { SetupTarget(); var archive = Argument("-forgeArchive"); var repo = Argument("-forgeRepo"); var python = Argument("-forgePython"); var preview = Execute(archive, repo, python); File.WriteAllText(Argument("-forgeOutput") + ".preview.json", preview.ToString()); var result = Execute(archive, repo, python, (JObject)preview["plan"], true); File.WriteAllText(Argument("-forgeOutput"), result.ToString()); Debug.Log("ASSET_FORGE_COLLECTION_SUCCEEDED"); }
        catch (Exception exception) { Debug.LogException(exception); EditorApplication.Exit(1); }
    }
}
