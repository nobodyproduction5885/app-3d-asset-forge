// Native negative acceptance only: copy beside the Editor adapter into a disposable
// Unity 6000.5.5f1/HDRP consumer project. Never run against a game workspace.
// Each named case runs in a separate Editor process and requires no collection ZIP.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json.Linq;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.SceneManagement;

public static class AssetForgeCollectionSceneGuardAcceptance
{
    static string Project => Path.GetFullPath(Path.Combine(Application.dataPath, ".."));

    static string Argument(string flag)
    {
        var args = Environment.GetCommandLineArgs();
        int index = Array.IndexOf(args, flag);
        if (index < 0 || index + 1 >= args.Length)
            throw new Exception("Missing acceptance argument " + flag);
        return args[index + 1];
    }

    static void Require(bool condition, string message)
    {
        if (!condition) throw new Exception("SCENE_GUARD_ACCEPTANCE: " + message);
    }

    static string Sha256(byte[] bytes)
    {
        using var hash = SHA256.Create();
        return BitConverter.ToString(hash.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }

    static string Sha256File(string path)
    {
        using var hash = SHA256.Create();
        using var stream = File.OpenRead(path);
        return BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }

    static string GeneratedRoot()
    {
        var marker = JObject.Parse(File.ReadAllText(
            Path.Combine(Project, ".asset-forge-collection-consumer.json")));
        return Path.GetFullPath(Path.Combine(Project,
            ((string)marker["generatedRoot"]).Replace('/', Path.DirectorySeparatorChar)));
    }

    // Refuse reparse points rather than accidentally traversing another owned tree.
    static IEnumerable<string> RegularFiles(string root)
    {
        if ((File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0)
            throw new Exception("Protected root is a reparse point");
        var pending = new Stack<string>();
        pending.Push(root);
        int visited = 0;
        while (pending.Count != 0)
        {
            string directory = pending.Pop();
            foreach (string entry in Directory.GetFileSystemEntries(directory))
            {
                if (++visited > 50000)
                    throw new Exception("Protected tree exceeds bounded entry count");
                var attributes = File.GetAttributes(entry);
                if ((attributes & FileAttributes.ReparsePoint) != 0)
                    throw new Exception("Protected tree contains a reparse point");
                if ((attributes & FileAttributes.Directory) != 0) pending.Push(entry);
                else yield return entry;
            }
        }
    }

    static string ProtectedFingerprint()
    {
        string generated = GeneratedRoot().TrimEnd(
            Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
            + Path.DirectorySeparatorChar;
        var roots = new[] { "Assets", "Packages", "ProjectSettings" }
            .Select(name => Path.Combine(Project, name)).Where(Directory.Exists);
        var files = roots.SelectMany(RegularFiles)
            .Where(path => !Path.GetFullPath(path).StartsWith(
                generated, StringComparison.OrdinalIgnoreCase))
            .ToList();
        files.Add(Path.Combine(Project, ".asset-forge-collection-consumer.json"));
        Require(files.Count <= 25000, "protected tree exceeds file inventory limit");
        Require(files.Sum(path => new FileInfo(path).Length) <= 2147483648L,
            "protected tree exceeds read-only hash budget");
        var identities = files.OrderBy(path => path, StringComparer.Ordinal)
            .Select(path => Path.GetRelativePath(Project, path).Replace('\\', '/')
                + "|" + new FileInfo(path).Length + "|" + Sha256File(path));
        return Sha256(Encoding.UTF8.GetBytes(string.Join("\n", identities)));
    }

    static void Reject(Action operation, string expected)
    {
        try { operation(); }
        catch (Exception error)
        {
            if (error.Message.IndexOf(expected, StringComparison.Ordinal) >= 0) return;
            throw new Exception("Wrong refusal: expected " + expected
                + "; got " + error.GetType().Name + ": " + error.Message, error);
        }
        throw new Exception("Expected refusal was not raised: " + expected);
    }

    static void ReachesMissingArchive(string missingArchive)
    {
        try { AssetForgeCollectionAdapter.Execute(missingArchive, "", ""); }
        catch (FileNotFoundException) { return; }
        throw new Exception("Pristine/owned scene did not reach the missing-archive boundary");
    }

    static void EmptyScene()
    {
        var scene = EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single);
        Require(scene.IsValid() && scene.isLoaded && scene.rootCount == 0
            && !scene.isDirty && string.IsNullOrEmpty(scene.path)
            && SceneManager.sceneCount == 1, "expected pristine untitled scene");
    }

    static string AuthoredScene()
    {
        string relative = Argument("-forgeProtectedScene");
        Require(relative.StartsWith("Assets/", StringComparison.Ordinal)
            && relative.EndsWith(".unity", StringComparison.OrdinalIgnoreCase)
            && relative.IndexOf('\\') < 0, "authored scene must be an Assets-relative .unity path");
        string full = Path.GetFullPath(Path.Combine(Project,
            relative.Replace('/', Path.DirectorySeparatorChar)));
        string assetPrefix = Path.Combine(Project, "Assets") + Path.DirectorySeparatorChar;
        string generatedPrefix = GeneratedRoot().TrimEnd(
            Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
            + Path.DirectorySeparatorChar;
        Require(full.StartsWith(assetPrefix, StringComparison.OrdinalIgnoreCase)
            && !full.StartsWith(generatedPrefix, StringComparison.OrdinalIgnoreCase)
            && File.Exists(full), "authored scene must exist outside Generated");
        return relative;
    }

    public static void Run()
    {
        try
        {
            string declaredProject = Path.GetFullPath(Argument("-forgeDisposableProject"));
            Require(string.Equals(declaredProject, Project, StringComparison.OrdinalIgnoreCase),
                "explicit disposable project identity differs");
            string output = Path.GetFullPath(Argument("-forgeOutput"));
            Require(Path.IsPathRooted(Argument("-forgeOutput"))
                && !output.StartsWith(Project.TrimEnd(
                    Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
                    + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)
                && Directory.Exists(Path.GetDirectoryName(output))
                && !File.Exists(output), "evidence output must be a new path outside the project");

            AssetForgeCollectionAdapter.ValidateConsumerProject();
            string mode = Argument("-forgeCase");
            string before = ProtectedFingerprint();
            string missingArchive = Path.Combine(Project,
                "__asset_forge_scene_guard_deliberately_absent__.forgecollection.zip");
            Require(!File.Exists(missingArchive), "missing-archive sentinel unexpectedly exists");

            switch (mode)
            {
                case "authored":
                    EditorSceneManager.OpenScene(AuthoredScene(), OpenSceneMode.Single);
                    Reject(() => AssetForgeCollectionAdapter.Execute(missingArchive, "", ""),
                        "Consumer collection import refuses an authored active scene");
                    Reject(() => AssetForgeCollectionAdapter.SetupConsumerProject(),
                        "Consumer import requires no authored scene to be open");
                    break;
                case "additive":
                    // Unity cannot additively open a scene over an unsaved untitled scene.
                    // Reuse the existing saved, game-owned witness without saving it.
                    EditorSceneManager.OpenScene(AuthoredScene(), OpenSceneMode.Single);
                    EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Additive);
                    Require(SceneManager.sceneCount == 2, "expected two loaded scenes");
                    Reject(() => AssetForgeCollectionAdapter.Execute(missingArchive, "", ""),
                        "Consumer collection import requires exactly one open scene");
                    Reject(() => AssetForgeCollectionAdapter.SetupConsumerProject(),
                        "Consumer import refuses additive scenes before changing the active scene");
                    break;
                case "untitled-nonempty":
                    EmptyScene();
                    new GameObject("AssetForgeSceneGuardUnsavedWitness");
                    Require(SceneManager.GetActiveScene().rootCount > 0, "unsaved root absent");
                    Reject(() => AssetForgeCollectionAdapter.Execute(missingArchive, "", ""),
                        "Consumer collection import requires a pristine empty untitled scene");
                    break;
                case "untitled-dirty":
                    EmptyScene();
                    Require(EditorSceneManager.MarkSceneDirty(SceneManager.GetActiveScene()),
                        "could not mark scene dirty");
                    Reject(() => AssetForgeCollectionAdapter.Execute(missingArchive, "", ""),
                        "Consumer collection import requires a pristine empty untitled scene");
                    break;
                case "first-import":
                    Require(!File.Exists(Path.Combine(GeneratedRoot(),
                        "AssetForgeCollectionImport.unity")), "importer scene already exists");
                    EmptyScene();
                    ReachesMissingArchive(missingArchive);
                    break;
                case "importer-reopen":
                    Require(File.Exists(Path.Combine(GeneratedRoot(),
                        "AssetForgeCollectionImport.unity")), "importer scene not present");
                    EmptyScene();
                    Reject(() => AssetForgeCollectionAdapter.Execute(missingArchive, "", ""),
                        "Consumer collection import requires a pristine empty untitled scene");
                    AssetForgeCollectionAdapter.SetupConsumerProject();
                    Require(SceneManager.GetActiveScene().path.Replace('\\', '/').EndsWith(
                        "/AssetForgeCollectionImport.unity", StringComparison.Ordinal),
                        "setup did not load the importer-owned scene");
                    ReachesMissingArchive(missingArchive);
                    break;
                default:
                    throw new Exception("Unknown -forgeCase; no acceptance attempted: " + mode);
            }

            string after = ProtectedFingerprint();
            Require(before == after, "protected Assets/Packages/ProjectSettings/marker changed");
            var receipt = new JObject
            {
                ["schemaVersion"] = "1.0",
                ["kind"] = "asset-forge-consumer-scene-guard-negative-acceptance",
                ["adapterVersion"] = AssetForgeCollectionAdapter.Version,
                ["case"] = mode,
                ["status"] = "passed",
                ["protectedFingerprintBefore"] = before,
                ["protectedFingerprintAfter"] = after,
                ["missingArchiveWasNotCreated"] = !File.Exists(missingArchive)
            };
            // CreateNew prevents a race from clobbering unrelated evidence.
            using (var stream = new FileStream(output, FileMode.CreateNew,
                FileAccess.Write, FileShare.None))
            using (var writer = new StreamWriter(stream, new UTF8Encoding(false)))
                writer.Write(receipt.ToString());
            Debug.Log("ASSET_FORGE_SCENE_GUARD_ACCEPTANCE_PASSED:" + mode);
            EditorApplication.Exit(0);
        }
        catch (Exception error)
        {
            Debug.LogException(error);
            EditorApplication.Exit(1);
        }
    }
}
