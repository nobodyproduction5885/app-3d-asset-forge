using System;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Collections.Generic;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.Rendering;
using UnityEngine.Rendering.HighDefinition;
using UnityEngine.SceneManagement;
using Object = UnityEngine.Object;

public static class AssetForgeFamilyAdapter
{
    public const string Version = "1.0.0";
    public const string GeneratedRoot = "Assets/AssetForgeFamilyImport";
    public const string PrefabPath = GeneratedRoot + "/" + RootName + ".prefab";
    public const string ScenePath = "Assets/AssetForgeFamilyFixture/Acceptance.unity";
    public const string RootName = "AssetForgeFamily";
    const string ReceiptPath = "Library/AssetForgeFamilyReceipt.json";
    public static string Project => Path.GetFullPath(Path.Combine(Application.dataPath, ".."));
    public static string Arg(string flag) { var a=Environment.GetCommandLineArgs(); int i=Array.IndexOf(a,flag); if(i<0 || i+1>=a.Length) throw new Exception("Missing "+flag); return a[i+1]; }
    public static string Hash(byte[] bytes) { using(var sha=SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant(); }
    public static string HashFile(string path) => Hash(File.ReadAllBytes(path));
    static JObject Parse(string text) => JObject.Parse(text,new JsonLoadSettings{DuplicatePropertyNameHandling=DuplicatePropertyNameHandling.Error});
    static void Require(bool condition,string message) { if(!condition) throw new Exception("FAMILY_IMPORT_REFUSED: "+message); }
    static void NoReparse(string path) { for(var d=new DirectoryInfo(Path.GetFullPath(path)); d!=null; d=d.Parent) if(d.Exists) Require((d.Attributes&FileAttributes.ReparsePoint)==0,"reparse point: "+d.FullName); }
    public static void ValidateOwnership()
    {
        Require(Project.Equals(Path.GetFullPath(Arg("-forgeExpectedProject")),StringComparison.OrdinalIgnoreCase),"wrong disposable project");
        Require(Application.unityVersion=="6000.5.5f1","wrong Unity version"); NoReparse(Project); Directory.SetCurrentDirectory(Project);
        Require(!File.Exists(".asset-forge-collection-fixture.json")&&!File.Exists(".asset-forge-collection-consumer.json"),"mixed collection/family ownership");
        var marker=Parse(File.ReadAllText(".asset-forge-family-fixture.json"));
        Require(marker.Properties().Select(p=>p.Name).OrderBy(n=>n).SequenceEqual(new[]{"adapterVersion","disposable","engine","kind","projectPath"}),"marker keys");
        Require((bool?)marker["disposable"]==true && (string)marker["kind"]=="disposable-family-fixture" && (string)marker["engine"]=="unity-6000.5-hdrp" && (string)marker["adapterVersion"]==Version,"marker identity");
        Require(Path.GetFullPath((string)marker["projectPath"]).Equals(Project,StringComparison.OrdinalIgnoreCase),"marker project binding");
        NoReparse(GeneratedRoot); NoReparse(Path.GetDirectoryName(ScenePath));
    }
    public static string[] DirtyAssets() => Resources.FindObjectsOfTypeAll<Object>().Where(o=>EditorUtility.IsPersistent(o)&&EditorUtility.IsDirty(o)).Select(AssetDatabase.GetAssetPath).Where(p=> {
        if(p.StartsWith("Assets/",StringComparison.Ordinal)) return true;
        if(!p.StartsWith("Packages/",StringComparison.Ordinal)) return false;
        var package=UnityEditor.PackageManager.PackageInfo.FindForAssetPath(p);
        return package!=null&&(package.source==UnityEditor.PackageManager.PackageSource.Local||package.source==UnityEditor.PackageManager.PackageSource.Embedded);
    }).Distinct().ToArray();
    static void Guard()
    {
        ValidateOwnership(); Require(SceneManager.sceneCount==1,"additive scenes"); var s=SceneManager.GetActiveScene();
        Require(s.IsValid()&&s.isLoaded&&!s.isDirty,"invalid/unloaded/dirty scene");
        Require(DirtyAssets().Length==0,"unsaved project asset");
        if(!string.IsNullOrEmpty(s.path)) Require(s.path==ScenePath,"authored active scene");
        else Require(!File.Exists(ScenePath)&&s.rootCount==0,"nonempty untitled scene or owned scene must be reopened");
        Require(PlayerSettings.colorSpace==ColorSpace.Linear && GraphicsSettings.defaultRenderPipeline is HDRenderPipelineAsset && (QualitySettings.renderPipeline==null||QualitySettings.renderPipeline is HDRenderPipelineAsset),"Linear HDRP must already be configured");
    }
    public static JObject Inventory(string root)
    {
        NoReparse(root); var result=new JObject();
        if(File.Exists(root+".meta")) {Require((File.GetAttributes(root+".meta")&FileAttributes.ReparsePoint)==0,"reparse root metadata");result[root+".meta"]=HashFile(root+".meta");}
        if(Directory.Exists(root)) {
            foreach(var directory in Directory.GetDirectories(root,"*",SearchOption.AllDirectories)) NoReparse(directory);
            foreach(var file in Directory.GetFiles(root,"*",SearchOption.AllDirectories).OrderBy(p=>p,StringComparer.Ordinal)) { Require((File.GetAttributes(file)&FileAttributes.ReparsePoint)==0,"reparse file"); result[file.Replace('\\','/')]=HashFile(file); }
        }
        return result;
    }
    static string Fingerprint() => Hash(Encoding.UTF8.GetBytes(Inventory(GeneratedRoot).ToString(Formatting.None)));
    public static JObject Verify(string archive,string repo,string python, out Dictionary<string,byte[]> payloads)
    {
        archive=Path.GetFullPath(archive); var info=new FileInfo(archive); Require(info.Exists&&info.Length>=22&&info.Length<=536870912,"missing archive or archive byte limit");
        var bytes=File.ReadAllBytes(archive); Require(bytes.LongLength==info.Length&&bytes.Length<=536870912,"archive size changed during read");
        var script=Path.Combine(repo,"adapters/unity/asset_forge_family.py");
        var start=new System.Diagnostics.ProcessStartInfo(python,"\""+script+"\" verify \""+Path.GetFullPath(archive)+"\" --json") {UseShellExecute=false,CreateNoWindow=true,RedirectStandardOutput=true,RedirectStandardError=true};
        start.EnvironmentVariables["PYTHONDONTWRITEBYTECODE"]="1";
        JObject verified;
        using(var process=System.Diagnostics.Process.Start(start)) {
            var stdout=process.StandardOutput.ReadToEndAsync(); var stderr=process.StandardError.ReadToEndAsync();
            if(!process.WaitForExit(120000)) { process.Kill(); throw new Exception("Family verifier timed out"); }
            var output=stdout.GetAwaiter().GetResult(); var errors=stderr.GetAwaiter().GetResult();
            Require(process.ExitCode==0,"independent verifier: "+output+errors); verified=Parse(output);
        }
        Require((string)verified["status"]=="accepted" && (string)verified["schemaVersion"]=="asset-forge.unity-family-verification/1.0","verifier receipt");
        Require((string)verified["archiveSha256"]==Hash(bytes) && HashFile(archive)==Hash(bytes),"archive changed across verification");
        var expected=verified["entries"].OfType<JObject>().ToDictionary(e=>(string)e["path"],StringComparer.OrdinalIgnoreCase);
        payloads=new Dictionary<string,byte[]>(StringComparer.OrdinalIgnoreCase); long expanded=0;
        using(var stream=new MemoryStream(bytes)) using(var zip=new ZipArchive(stream,ZipArchiveMode.Read)) foreach(var entry in zip.Entries) {
            var path=entry.FullName; Require(!path.Contains("\\")&&!Path.IsPathRooted(path)&&!path.Contains(":")&&path.Split('/').All(p=>p.Length>0&&p!="."&&p!=".."&&!p.EndsWith(".")&&!p.EndsWith(" ")),"unsafe ZIP path");
            Require(entry.Length<=536870912&&(expanded+=entry.Length)<=536870912&&!payloads.ContainsKey(path)&&expected.ContainsKey(path),"ZIP inventory differs from verifier");
            using(var input=entry.Open()) using(var copy=new MemoryStream()) { input.CopyTo(copy); var data=copy.ToArray(); Require(Hash(data)==(string)expected[path]["sha256"]&&data.LongLength==(long)expected[path]["size"],"verified ZIP payload changed"); payloads.Add(path,data); }
        }
        Require(payloads.Count==expected.Count,"missing ZIP payload");
        Require(Hash(payloads["manifest.json"])==(string)verified["manifestSha256"],"manifest byte hash");
        var manifest=Parse(Encoding.UTF8.GetString(payloads["manifest.json"])); Require(JToken.DeepEquals(manifest,verified["manifest"]),"manifest differs from verifier");
        Require((string)manifest["targetProfile"]=="unity-hdrp-realtime"&&(string)manifest["quality"]=="game-ready"&&manifest["variants"].Count()==3,"standalone target/variant boundary");
        return verified;
    }
    public static JObject Execute(string archive,string repo,string python,JObject expectedPlan=null,bool apply=false)
    {
        Guard(); var verified=Verify(archive,repo,python,out var payloads); var manifest=(JObject)verified["manifest"];
        var roots=SceneManager.GetActiveScene().GetRootGameObjects().Where(r=>r.name==RootName).ToArray();
        JObject receipt=File.Exists(ReceiptPath)?Parse(File.ReadAllText(ReceiptPath)):null;
        string action;
        if(receipt==null) {
            Require(!Directory.Exists(GeneratedRoot)&&!File.Exists(GeneratedRoot+".meta")&&roots.Length==0,"unclaimed generated destination"); action="import";
        } else {
            Require((string)receipt["adapterVersion"]==Version && (string)receipt["archiveSha256"]==(string)verified["archiveSha256"] && (string)receipt["manifestSha256"]==(string)verified["manifestSha256"],"replacement package or receipt mismatch");
            Require(Fingerprint()==(string)receipt["generatedFingerprint"]&&AssetDatabase.AssetPathToGUID(PrefabPath)==(string)receipt["prefabGuid"],"managed content/GUID drift");
            var prefab=AssetDatabase.LoadAssetAtPath<GameObject>(PrefabPath);
            Require(prefab&&roots.Length==1&&PrefabUtility.GetCorrespondingObjectFromSource(roots[0])==prefab,"missing/duplicate/unowned placement");
            Require(!PrefabUtility.HasPrefabInstanceAnyOverrides(roots[0],false),"authored managed hierarchy overrides"); action="verified-reuse";
        }
        var scene=SceneManager.GetActiveScene();
        var plan=new JObject { ["adapterVersion"]=Version,["archiveSha256"]=verified["archiveSha256"],["manifestSha256"]=verified["manifestSha256"],["buildId"]=manifest["buildId"],["familyId"]=manifest["familyId"],["action"]=action,["generatedFingerprint"]=receipt==null?"absent":Fingerprint(),["scenePath"]=scene.path,["sceneSha256"]=File.Exists(scene.path)?HashFile(scene.path):"unsaved-empty" };
        if(!apply) return new JObject {["status"]="preview",["plan"]=plan,["verification"]=verified,["writes"]=new JArray()};
        Require(JToken.DeepEquals(plan,expectedPlan),"stale family import plan");
        if(action=="verified-reuse") return new JObject {["status"]="succeeded",["plan"]=plan,["verification"]=verified,["receipt"]=receipt,["writes"]=new JArray()};
        // Exactly one bounded family import: native geometry/material/LOD/socket/collider logic stays in its existing owner.
        GameObject generated=null;
        try {
            generated=AssetForgeCollectionAdapter.BuildPrefab(RootName,manifest,GeneratedRoot,payloads,false);
            File.WriteAllBytes(GeneratedRoot+"/Manifest.json",payloads["manifest.json"]);
            File.WriteAllBytes(GeneratedRoot+"/Recipe.json",payloads["recipe.json"]);
            AssetDatabase.Refresh(ImportAssetOptions.ForceSynchronousImport);
            PrefabUtility.SaveAsPrefabAsset(generated,PrefabPath,out var saved); Require(saved,"prefab save failed");
        } finally { if(generated) Object.DestroyImmediate(generated); }
        var instance=(GameObject)PrefabUtility.InstantiatePrefab(AssetDatabase.LoadAssetAtPath<GameObject>(PrefabPath)); Require(instance,"prefab instantiate failed");
        Directory.CreateDirectory(Path.GetDirectoryName(ScenePath)); AssetDatabase.Refresh(ImportAssetOptions.ForceSynchronousImport);
        Require(EditorSceneManager.SaveScene(scene,ScenePath),"owned scene save failed");
        receipt=new JObject { ["adapterVersion"]=Version,["archiveSha256"]=verified["archiveSha256"],["manifestSha256"]=verified["manifestSha256"],["buildId"]=manifest["buildId"],["familyId"]=manifest["familyId"],["prefabPath"]=PrefabPath,["prefabGuid"]=AssetDatabase.AssetPathToGUID(PrefabPath),["generatedFingerprint"]=Fingerprint(),["variants"]=manifest["variants"].DeepClone() };
        File.WriteAllText(ReceiptPath,receipt.ToString());
        return new JObject {["status"]="succeeded",["plan"]=plan,["verification"]=verified,["receipt"]=receipt,["writes"]=new JArray(GeneratedRoot,ScenePath,ReceiptPath)};
    }
    public sealed class EvidenceReservation
    {
        public readonly string Path,Token;
        internal EvidenceReservation(string path,string token){Path=path;Token=token;}
    }
    static readonly string[] EvidenceSuffixes={"",".editor-play-state.json",".play.json",".png",".lod1.png",".lod2.png",".play.json.png",".play.json.lod1.png",".play.json.lod2.png"};
    static bool Within(string path,string root)=>path.Equals(root,StringComparison.OrdinalIgnoreCase)||path.StartsWith(root.TrimEnd(System.IO.Path.DirectorySeparatorChar,System.IO.Path.AltDirectorySeparatorChar)+System.IO.Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase);
    static void RejectExistingReparseAncestors(string path)
    {
        for(var current=path;!string.IsNullOrEmpty(current);current=System.IO.Path.GetDirectoryName(current)){
            FileAttributes attributes;
            try{attributes=File.GetAttributes(current);}catch(FileNotFoundException){continue;}catch(DirectoryNotFoundException){continue;}
            Require((attributes&FileAttributes.ReparsePoint)==0,"external destination traverses reparse point: "+current);
        }
    }
    public static string CanonicalExternalDestination(string requested)
    {
        Require(!string.IsNullOrWhiteSpace(requested)&&System.IO.Path.IsPathRooted(requested),"external destination must be absolute");
        var prefix=System.IO.Path.GetPathRoot(requested);
        Require(prefix.EndsWith(System.IO.Path.DirectorySeparatorChar.ToString())||prefix.EndsWith(System.IO.Path.AltDirectorySeparatorChar.ToString()),"drive-relative destination forbidden");
        foreach(var part in requested.Substring(prefix.Length).Split(new[]{System.IO.Path.DirectorySeparatorChar,System.IO.Path.AltDirectorySeparatorChar},StringSplitOptions.None)){
            Require(part.Length!=0&&part!="."&&part!=".."&&!part.EndsWith(".")&&!part.EndsWith(" ")&&part.IndexOfAny(System.IO.Path.GetInvalidFileNameChars())<0,"invalid/ambiguous external path segment");
            var stem=part.Split('.')[0].ToUpperInvariant();Require(stem!="CON"&&stem!="PRN"&&stem!="AUX"&&stem!="NUL"&&!(stem.Length==4&&(stem.StartsWith("COM")||stem.StartsWith("LPT"))&&char.IsDigit(stem[3])),"reserved external path segment");
        }
        var path=System.IO.Path.GetFullPath(requested);var repo=System.IO.Path.GetFullPath(Arg("-forgeRepo"));var archive=System.IO.Path.GetFullPath(Arg("-forgeArchive"));
        Require(!path.Equals(archive,StringComparison.OrdinalIgnoreCase),"evidence/player destination is the input archive");
        Require(!Within(path,Project)&&!Within(path,repo),"evidence/player destination must be external to project and source repository");RejectExistingReparseAncestors(path);return path;
    }
    static JObject Owner(EvidenceReservation evidence,string file)=>new JObject{["token"]=evidence.Token,["project"]=Project,["output"]=evidence.Path,["file"]=file};
    static void RequireOwner(JObject document,EvidenceReservation evidence,string file)=>Require(JToken.DeepEquals(document["_forgeEvidence"],Owner(evidence,file)),"evidence ownership changed: "+file);
    static JObject ReadOwned(EvidenceReservation evidence,string file)
    {
        CanonicalExternalDestination(file);using(var stream=new FileStream(file,FileMode.Open,FileAccess.Read,FileShare.Read))using(var reader=new StreamReader(stream,Encoding.UTF8,true)){
            var document=Parse(reader.ReadToEnd());RequireOwner(document,evidence,file);return document;
        }
    }
    public static EvidenceReservation ReserveEvidence(string requested)
    {
        ValidateOwnership();var path=CanonicalExternalDestination(requested);Require(System.IO.Path.GetExtension(path).Equals(".json",StringComparison.OrdinalIgnoreCase),"evidence report must use .json");
        Require(Directory.Exists(System.IO.Path.GetDirectoryName(path)),"evidence parent directory must already exist");
        foreach(var suffix in EvidenceSuffixes){var candidate=CanonicalExternalDestination(path+suffix);Require(!File.Exists(candidate)&&!Directory.Exists(candidate),"existing evidence must be preserved: "+candidate);}
        var evidence=new EvidenceReservation(path,Guid.NewGuid().ToString("N"));var initial=new JObject{["status"]="reserved",["_forgeEvidence"]=Owner(evidence,path)};var bytes=Encoding.UTF8.GetBytes(initial.ToString());
        using(var stream=new FileStream(path,FileMode.CreateNew,FileAccess.Write,FileShare.None))stream.Write(bytes,0,bytes.Length);return evidence;
    }
    public static EvidenceReservation ResumeEvidence(string requested,string token,JObject validatedState)
    {
        ValidateOwnership();var path=CanonicalExternalDestination(requested);Require(!string.IsNullOrEmpty(token)&&token.Length==32,"invalid evidence reservation token");
        var evidence=new EvidenceReservation(path,token);RequireOwner(validatedState,evidence,path+".editor-play-state.json");ReadOwned(evidence,path);return evidence;
    }
    static void WriteOwned(EvidenceReservation evidence,string file,JObject document,bool createAllowed)
    {
        Require(evidence!=null,"evidence output has not been admitted");CanonicalExternalDestination(file);var exists=File.Exists(file);Require(exists||createAllowed,"reserved evidence disappeared");
        using(var stream=new FileStream(file,exists?FileMode.Open:FileMode.CreateNew,FileAccess.ReadWrite,FileShare.None)){
            if(exists){using(var reader=new StreamReader(stream,Encoding.UTF8,true,1024,true))RequireOwner(Parse(reader.ReadToEnd()),evidence,file);}
            document["_forgeEvidence"]=Owner(evidence,file);var bytes=Encoding.UTF8.GetBytes(document.ToString());stream.Position=0;stream.Write(bytes,0,bytes.Length);stream.SetLength(bytes.Length);stream.Flush();
        }
    }
    public static void WriteEvidence(EvidenceReservation evidence,JObject document)=>WriteOwned(evidence,evidence.Path,document,false);
    public static void WriteEvidenceState(EvidenceReservation evidence,JObject state)
    {
        ReadOwned(evidence,evidence.Path);WriteOwned(evidence,evidence.Path+".editor-play-state.json",state,true);
    }
    public static string ValidatePlayerDestination(string requested)
    {
        var path=CanonicalExternalDestination(requested);Require(System.IO.Path.GetExtension(path).Equals(".exe",StringComparison.OrdinalIgnoreCase),"Windows player destination must use .exe");
        Require(!File.Exists(path)&&!Directory.Exists(path)&&!Directory.Exists(System.IO.Path.GetDirectoryName(path))&&!File.Exists(System.IO.Path.GetDirectoryName(path)),"fresh external player directory required");return path;
    }
    public static void RunCommandLine() {
        EvidenceReservation evidence=null;
        try { evidence=ReserveEvidence(Arg("-forgeOutput"));var preview=Execute(Arg("-forgeArchive"),Arg("-forgeRepo"),Arg("-forgePython")); var result=Execute(Arg("-forgeArchive"),Arg("-forgeRepo"),Arg("-forgePython"),(JObject)preview["plan"],true); WriteEvidence(evidence,result); Debug.Log("ASSET_FORGE_FAMILY_IMPORTED"); EditorApplication.Exit(0); }
        catch(Exception error) { if(evidence!=null)try{WriteEvidence(evidence,new JObject{["status"]="failed",["error"]=error.ToString()});}catch(Exception writeError){Debug.LogException(writeError);}Debug.LogException(error); EditorApplication.Exit(1); }
    }
}
