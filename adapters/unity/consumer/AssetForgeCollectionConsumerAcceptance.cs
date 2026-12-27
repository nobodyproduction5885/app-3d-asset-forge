// Copy beside AssetForgeCollectionAdapter.cs in an explicitly marked disposable
// production-shaped Unity consumer project. This is acceptance tooling, not game runtime.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json.Linq;
using UnityEditor;

public static class AssetForgeCollectionConsumerAcceptance
{
    static string Project => Path.GetFullPath(Path.Combine(UnityEngine.Application.dataPath, ".."));
    static string Argument(string key)
    {
        var args = Environment.GetCommandLineArgs();
        int index = Array.IndexOf(args, key);
        if (index < 0 || index + 1 >= args.Length) throw new Exception("Missing " + key);
        return args[index + 1];
    }

    static string HashFile(string path)
    {
        using var sha = SHA256.Create();
        using var stream = File.OpenRead(path);
        return string.Concat(sha.ComputeHash(stream).Select(value => value.ToString("x2")));
    }

    static string HashText(string value)
    {
        using var sha = SHA256.Create();
        return string.Concat(sha.ComputeHash(Encoding.UTF8.GetBytes(value))
            .Select(item => item.ToString("x2")));
    }

    static string GeneratedRoot()
    {
        var marker = JObject.Parse(File.ReadAllText(Path.Combine(Project, ".asset-forge-collection-consumer.json")));
        string value = (string)marker["generatedRoot"];
        if (string.IsNullOrWhiteSpace(value)) throw new Exception("Consumer generatedRoot missing");
        return Path.GetFullPath(Path.Combine(Project, value.Replace('/', Path.DirectorySeparatorChar)));
    }

    static JObject Tree(string root, Func<string, bool> include, string siblingFile = null)
    {
        var files = Directory.Exists(root)
            ? Directory.GetFiles(root, "*", SearchOption.AllDirectories)
            : Array.Empty<string>();
        if (siblingFile != null && File.Exists(siblingFile))
            files = files.Append(siblingFile).ToArray();
        var rows = files
            .Where(include)
            .Select(path => new JObject
            {
                ["path"] = Path.GetRelativePath(Project, path).Replace('\\', '/'),
                ["bytes"] = new FileInfo(path).Length,
                ["sha256"] = HashFile(path)
            })
            .OrderBy(row => (string)row["path"], StringComparer.Ordinal)
            .ToArray();
        var array = new JArray(rows);
        return new JObject { ["fingerprint"] = HashText(array.ToString(Newtonsoft.Json.Formatting.None)), ["files"] = array };
    }

    static string ProjectRelative(string path)
    {
        string root = Project.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
            + Path.DirectorySeparatorChar;
        string full = Path.GetFullPath(path);
        if (!full.StartsWith(root, StringComparison.OrdinalIgnoreCase))
            throw new Exception("Acceptance file escaped the consumer project: " + full);
        return full.Substring(root.Length).Replace('\\', '/');
    }

    static JObject ProtectedTree()
    {
        string generatedRoot = GeneratedRoot().TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        string generated = generatedRoot + Path.DirectorySeparatorChar;
        // Unity stores the generated folder's GUID beside it, not inside it.
        string generatedMetadata = generatedRoot + ".meta";
        var roots = new[] { "Assets", "Packages", "ProjectSettings" }
            .Select(value => Path.Combine(Project, value))
            .Where(Directory.Exists);
        var paths = roots.SelectMany(root => Directory.GetFiles(root, "*", SearchOption.AllDirectories))
            .Where(path => !Path.GetFullPath(path).StartsWith(generated, StringComparison.OrdinalIgnoreCase)
                && !Path.GetFullPath(path).Equals(generatedMetadata, StringComparison.OrdinalIgnoreCase))
            .ToList();
        string marker = Path.Combine(Project, ".asset-forge-collection-consumer.json");
        if (File.Exists(marker)) paths.Add(marker);

        var rows = paths.Select(path => new JObject
            {
                ["path"] = ProjectRelative(path),
                ["bytes"] = new FileInfo(path).Length,
                ["sha256"] = HashFile(path)
            })
            .OrderBy(row => (string)row["path"], StringComparer.Ordinal)
            .ToArray();
        var array = new JArray(rows);
        return new JObject
        {
            ["fingerprint"] = HashText(array.ToString(Newtonsoft.Json.Formatting.None)),
            ["files"] = array
        };
    }

    static JObject GeneratedTree()
    {
        string root = GeneratedRoot().TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        return Tree(root, _ => true, root + ".meta");
    }

    static void Same(string label, JObject before, JObject after)
    {
        if ((string)before["fingerprint"] != (string)after["fingerprint"])
            throw new Exception(label + " changed unexpectedly");
    }

    static void RequireVerifiedReuse(JObject result)
    {
        var plan = (JObject)result["plan"];
        if (!(bool)plan["executable"]) throw new Exception("No-op plan is not executable");
        var actions = (JArray)plan["actions"];
        if (actions.Count == 0 || actions.Any(value => (string)value["action"] != "verified-reuse"))
            throw new Exception("Expected all collection actions to be verified-reuse");
        if (((JArray)result["writes"]).Count != 0)
            throw new Exception("Verified-reuse import reported writes");
    }

    public static void Run()
    {
        try
        {
            AssetForgeCollectionAdapter.SetupConsumerProject();
            string archive = Argument("-forgeArchive");
            string forgeRepo = Argument("-forgeRepo");
            string python = Argument("-forgePython");
            string output = Argument("-forgeOutput");

            JObject protectedBefore = ProtectedTree();
            JObject generatedBefore = GeneratedTree();
            JObject preview = AssetForgeCollectionAdapter.Execute(archive, forgeRepo, python);
            Same("Preview protected tree", protectedBefore, ProtectedTree());
            Same("Preview generated tree", generatedBefore, GeneratedTree());
            if ((string)preview["status"] != "preview" || ((JArray)preview["writes"]).Count != 0)
                throw new Exception("Preview must be non-mutating");

            JObject applied = AssetForgeCollectionAdapter.Execute(
                archive, forgeRepo, python, (JObject)preview["plan"], true);
            if ((string)applied["status"] != "succeeded") throw new Exception("Consumer baseline import failed");
            JObject protectedAfterImport = ProtectedTree();
            Same("Baseline import protected tree", protectedBefore, protectedAfterImport);
            JObject generatedAfterImport = GeneratedTree();

            JObject noOpPreview = AssetForgeCollectionAdapter.Execute(archive, forgeRepo, python);
            JObject noOpApply = AssetForgeCollectionAdapter.Execute(
                archive, forgeRepo, python, (JObject)noOpPreview["plan"], true);
            RequireVerifiedReuse(noOpApply);
            Same("No-op protected tree", protectedAfterImport, ProtectedTree());
            Same("No-op generated tree", generatedAfterImport, GeneratedTree());

            var evidence = new JObject
            {
                ["schemaVersion"] = "1.0",
                ["adapterVersion"] = AssetForgeCollectionAdapter.Version,
                ["archiveSha256"] = HashFile(archive),
                ["protectedTree"] = protectedAfterImport,
                ["generatedTree"] = generatedAfterImport,
                ["baseline"] = applied,
                ["noOp"] = noOpApply
            };
            File.WriteAllText(output, evidence.ToString());
            UnityEngine.Debug.Log("ASSET_FORGE_CONSUMER_ACCEPTANCE_SUCCEEDED");
            EditorApplication.Exit(0);
        }
        catch (Exception exception)
        {
            UnityEngine.Debug.LogException(exception);
            EditorApplication.Exit(1);
        }
    }

    public static void Reopen()
    {
        try
        {
            AssetForgeCollectionAdapter.SetupConsumerProject();
            string archive = Argument("-forgeArchive");
            string forgeRepo = Argument("-forgeRepo");
            string python = Argument("-forgePython");
            string baselinePath = Argument("-forgeBaseline");
            string output = Argument("-forgeOutput");
            JObject baseline = JObject.Parse(File.ReadAllText(baselinePath));

            Same("Reopen protected tree", (JObject)baseline["protectedTree"], ProtectedTree());
            Same("Reopen generated tree", (JObject)baseline["generatedTree"], GeneratedTree());

            JObject preview = AssetForgeCollectionAdapter.Execute(archive, forgeRepo, python);
            JObject noOp = AssetForgeCollectionAdapter.Execute(
                archive, forgeRepo, python, (JObject)preview["plan"], true);
            RequireVerifiedReuse(noOp);
            Same("Reopen no-op protected tree", (JObject)baseline["protectedTree"], ProtectedTree());
            Same("Reopen no-op generated tree", (JObject)baseline["generatedTree"], GeneratedTree());

            File.WriteAllText(output, new JObject
            {
                ["schemaVersion"] = "1.0",
                ["adapterVersion"] = AssetForgeCollectionAdapter.Version,
                ["archiveSha256"] = HashFile(archive),
                ["status"] = "reopen-verified-reuse"
            }.ToString());
            UnityEngine.Debug.Log("ASSET_FORGE_CONSUMER_REOPEN_SUCCEEDED");
            EditorApplication.Exit(0);
        }
        catch (Exception exception)
        {
            UnityEngine.Debug.LogException(exception);
            EditorApplication.Exit(1);
        }
    }
}
