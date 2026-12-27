using System;
using System.IO;
using System.Linq;
using Newtonsoft.Json.Linq;
using UnityEditor;
using UnityEditor.Build.Reporting;
using UnityEditor.SceneManagement;
using UnityEditor.Rendering.HighDefinition;
using UnityEngine;
using UnityEngine.Rendering;
using UnityEngine.Rendering.HighDefinition;
using UnityEngine.SceneManagement;
using Object=UnityEngine.Object;
[InitializeOnLoad]
public static class AssetForgeFamilyAcceptance
{
    const string SessionKey="AssetForge.FamilyAcceptance.OrdinaryPlayMode.v2";
    static JObject report,beforePlay,playState;
    static string output,statePath;
    static AssetForgeFamilyAdapter.EvidenceReservation evidence;
    static bool ownsThisDomain;
    static AssetForgeFamilyAcceptance()
    {
        EditorApplication.playModeStateChanged+=ModeChanged;
        EditorApplication.delayCall+=RestoreAfterReload;
    }
    static string Arg(string flag)=>AssetForgeFamilyAdapter.Arg(flag);
    static void AdmitOutput(){output=null;evidence=null;var admitted=AssetForgeFamilyAdapter.ReserveEvidence(Arg("-forgeOutput"));evidence=admitted;output=admitted.Path;}
    static void WriteReport()=>AssetForgeFamilyAdapter.WriteEvidence(evidence,report);
    static void Check(bool ok,string message){if(!ok)throw new Exception("FAMILY_ACCEPTANCE: "+message);}
    static JObject Snapshot(){var result=new JObject();foreach(var directory in new[]{"Assets","ProjectSettings","Packages"})if(Directory.Exists(directory))foreach(var p in Directory.GetFiles(directory,"*",SearchOption.AllDirectories).OrderBy(p=>p,StringComparer.Ordinal))result[p.Replace('\\','/')]=new JObject{["sha256"]=AssetForgeFamilyAdapter.HashFile(p),["modifiedUtcTicks"]=File.GetLastWriteTimeUtc(p).Ticks};foreach(var p in new[]{"Library/AssetForgeFamilyReceipt.json",".asset-forge-family-fixture.json"})if(File.Exists(p))result[p]=new JObject{["sha256"]=AssetForgeFamilyAdapter.HashFile(p),["modifiedUtcTicks"]=File.GetLastWriteTimeUtc(p).Ticks};return result;}
    static void Same(JObject before,string label)=>Check(JToken.DeepEquals(before,Snapshot()),label+" changed protected/persisted bytes or timestamps");
    static JObject Preview()=>AssetForgeFamilyAdapter.Execute(Arg("-forgeArchive"),Arg("-forgeRepo"),Arg("-forgePython"));
    static JObject Apply(JObject preview)=>AssetForgeFamilyAdapter.Execute(Arg("-forgeArchive"),Arg("-forgeRepo"),Arg("-forgePython"),(JObject)preview["plan"],true);
    static JObject Audit(){var verified=AssetForgeFamilyAdapter.Verify(Arg("-forgeArchive"),Arg("-forgeRepo"),Arg("-forgePython"),out var payloads);return AssetForgeFamilyAudit.Run((JObject)verified["manifest"],payloads);}
    static JObject Noop(){var before=Snapshot();var preview=Preview();Same(before,"no-op preview");Check((string)preview["plan"]["action"]=="verified-reuse","no-op plan");var result=Apply(preview);Check(!result["writes"].Any(),"no-op write report");Same(before,"no-op apply");return new JObject{["status"]="passed",["filesPreserved"]=before.Properties().Count(),["prefabGuid"]=AssetDatabase.AssetPathToGUID(AssetForgeFamilyAdapter.PrefabPath)};}
    static void Reject(string reason){var before=Snapshot();bool rejected=false;try{Preview();}catch(Exception error){rejected=error.Message.StartsWith("FAMILY_IMPORT_REFUSED:",StringComparison.Ordinal);if(!rejected)throw;}Check(rejected,reason+" did not refuse");Same(before,reason);}
    static JObject Refusals()
    {
        var results=new JObject();var original=SceneManager.GetActiveScene();
        var temporary=new GameObject("UnsavedAuthoredWitness");EditorSceneManager.MarkSceneDirty(original);Reject("dirty scene");Object.DestroyImmediate(temporary);EditorSceneManager.OpenScene(AssetForgeFamilyAdapter.ScenePath);results["dirtyScene"]=true;
        var additive=EditorSceneManager.NewScene(NewSceneSetup.EmptyScene,NewSceneMode.Additive);Reject("additive scene");EditorSceneManager.CloseScene(additive,true);results["additiveScene"]=true;
        var material=AssetDatabase.LoadAssetAtPath<Material>(AssetDatabase.GUIDToAssetPath(AssetDatabase.FindAssets("t:Material",new[]{AssetForgeFamilyAdapter.GeneratedRoot})[0]));var color=material.GetColor("_BaseColor");material.SetColor("_BaseColor",Color.magenta);EditorUtility.SetDirty(material);Reject("dirty managed asset");material.SetColor("_BaseColor",color);EditorUtility.ClearDirty(material);results["dirtyManagedAsset"]=true;
        var authored=EditorSceneManager.NewScene(NewSceneSetup.EmptyScene);var witness=new GameObject("AuthoredWitness");Check(EditorSceneManager.SaveScene(authored,"Assets/AssetForgeFamilyFixture/AuthoredWitness.unity"),"save authored witness");Reject("saved authored active scene");EditorSceneManager.OpenScene(AssetForgeFamilyAdapter.ScenePath);results["authoredScene"]=true;
        var renderer=GameObject.Find(AssetForgeFamilyAdapter.RootName).GetComponentsInChildren<MeshRenderer>(true).First();renderer.enabled=false;PrefabUtility.RecordPrefabInstancePropertyModifications(renderer);EditorSceneManager.MarkSceneDirty(SceneManager.GetActiveScene());Check(EditorSceneManager.SaveScene(SceneManager.GetActiveScene()),"save override witness");Reject("saved managed override");PrefabUtility.RevertObjectOverride(renderer,InteractionMode.AutomatedAction);EditorSceneManager.MarkSceneDirty(SceneManager.GetActiveScene());Check(EditorSceneManager.SaveScene(SceneManager.GetActiveScene()),"restore witnessed override");results["savedManagedOverride"]=true;
        return results;
    }
    static void PrepareScene()
    {
        Check(!GameObject.Find("FamilyCamera"),"presentation scene already configured");var node=new GameObject("FamilyCamera");var camera=node.AddComponent<Camera>();node.tag="MainCamera";node.transform.position=new Vector3(4,2.6f,-12);node.transform.LookAt(new Vector3(4,.5f,0));camera.nearClipPlane=.05f;camera.farClipPlane=100;camera.fieldOfView=32;
        var extra=node.AddComponent<HDAdditionalCameraData>();extra.clearColorMode=HDAdditionalCameraData.ClearColorMode.Color;extra.backgroundColorHDR=new Color(.13f,.16f,.2f);
        foreach(var pair in new[]{new[]{"FamilyKey","10000"},new[]{"FamilyFill","3000"}}){var light=new GameObject(pair[0]).AddComponent<Light>();light.type=LightType.Directional;light.gameObject.AddComponent<HDAdditionalLightData>();light.lightUnit=LightUnit.Lux;light.intensity=float.Parse(pair[1],System.Globalization.CultureInfo.InvariantCulture);light.transform.rotation=pair[0]=="FamilyKey"?Quaternion.Euler(48,-30,0):Quaternion.Euler(25,140,0);}
        var profile=ScriptableObject.CreateInstance<VolumeProfile>();AssetDatabase.CreateAsset(profile,"Assets/AssetForgeFamilyFixture/Exposure.asset");var exposure=profile.Add<Exposure>(true);exposure.mode.Override(ExposureMode.Fixed);exposure.fixedExposure.Override(10);AssetDatabase.AddObjectToAsset(exposure,profile);var tone=profile.Add<Tonemapping>(true);tone.mode.Override(TonemappingMode.ACES);AssetDatabase.AddObjectToAsset(tone,profile);EditorUtility.SetDirty(profile);AssetDatabase.SaveAssetIfDirty(profile);
        var volume=new GameObject("FamilyExposure").AddComponent<Volume>();volume.isGlobal=true;volume.sharedProfile=profile;
        var floor=GameObject.CreatePrimitive(PrimitiveType.Cube);floor.name="FamilyGround";floor.transform.position=new Vector3(4,-.35f,0);floor.transform.localScale=new Vector3(12,.1f,5);var ground=new Material(Shader.Find("HDRP/Lit"));ground.SetColor("_BaseColor",new Color(.24f,.29f,.32f));HDShaderUtils.ResetMaterialKeywords(ground);AssetDatabase.CreateAsset(ground,"Assets/AssetForgeFamilyFixture/Ground.mat");floor.GetComponent<Renderer>().sharedMaterial=ground;
        new GameObject("FamilyRuntimeSmoke").AddComponent<AssetForgeFamilyRuntimeSmoke>();EditorSceneManager.MarkSceneDirty(SceneManager.GetActiveScene());Check(EditorSceneManager.SaveScene(SceneManager.GetActiveScene()),"save representative scene");
    }
    static void AttachTick(){EditorApplication.update-=Tick;EditorApplication.update+=Tick;}
    static void WriteState()
    {
        playState["report"]=report.DeepClone();playState["beforePlay"]=beforePlay.DeepClone();
        AssetForgeFamilyAdapter.WriteEvidenceState(evidence,playState);
    }
    static bool Restore()
    {
        if(playState!=null)return true;
        var path=SessionState.GetString(SessionKey,"");if(string.IsNullOrEmpty(path))return false;
        AssetForgeFamilyAdapter.ValidateOwnership();var saved=JObject.Parse(File.ReadAllText(path));
        Check((string)saved["schemaVersion"]=="asset-forge.ordinary-play-session/1.0","Play Mode session schema");
        Check(Path.GetFullPath((string)saved["project"]).Equals(AssetForgeFamilyAdapter.Project,StringComparison.OrdinalIgnoreCase),"Play Mode session belongs to another project");
        output=Path.GetFullPath(Arg("-forgeOutput"));Check(output==(string)saved["output"]&&path==output+".editor-play-state.json","Play Mode session output identity");
        Check((string)saved["archiveSha256"]==AssetForgeFamilyAdapter.HashFile(Arg("-forgeArchive")),"archive changed during Play Mode/domain reload");
        evidence=AssetForgeFamilyAdapter.ResumeEvidence(output,(string)saved["evidenceToken"],saved);
        statePath=path;playState=saved;report=(JObject)saved["report"];beforePlay=(JObject)saved["beforePlay"];
        if(!ownsThisDomain){ownsThisDomain=true;var lifecycle=(JObject)report["ordinaryPlayModeLifecycle"];lifecycle["domainReloadResumes"]=(int)lifecycle["domainReloadResumes"]+1;((JArray)lifecycle["resumePhases"]).Add((string)saved["phase"]);WriteState();}
        AttachTick();return true;
    }
    static void RestoreAfterReload(){try{if(Restore())Tick();}catch(Exception error){Fail(error);}}
    static void ModeChanged(PlayModeStateChange mode)
    {
        try{
            if(!Restore())return;
            ((JArray)report["ordinaryPlayModeLifecycle"]["stateChanges"]).Add(new JObject{["state"]=mode.ToString(),["utc"]=DateTime.UtcNow.ToString("o")});
            if(mode==PlayModeStateChange.ExitingEditMode)playState["phase"]="entering";
            else if(mode==PlayModeStateChange.EnteredPlayMode){playState["phase"]="playing";report["ordinaryPlayModeLifecycle"]["enteredPlayMode"]=true;}
            else if(mode==PlayModeStateChange.ExitingPlayMode && (string)playState["phase"]!="exiting" && (string)playState["phase"]!="failed-awaiting-edit")throw new Exception("Play Mode stopped before the runtime smoke completed");
            else if(mode==PlayModeStateChange.EnteredEditMode)report["ordinaryPlayModeLifecycle"]["enteredEditMode"]=true;
            WriteState();AttachTick();
        }catch(Exception error){Fail(error);}
    }
    static void StartPlay()
    {
        // The fresh fixture must have ordinary effective options. No setting toggle or broad save here.
        Check(!EditorSettings.enterPlayModeOptionsEnabled||EditorSettings.enterPlayModeOptions==EnterPlayModeOptions.None,"ordinary domain+scene reload must be enabled before acceptance");
        Check(!SceneManager.GetActiveScene().isDirty&&AssetForgeFamilyAdapter.DirtyAssets().Length==0,"no unsaved work before ordinary Play Mode");
        output=Path.GetFullPath(output);statePath=output+".editor-play-state.json";
        Check(!File.Exists(output+".play.json")&&!File.Exists(statePath),"new output required for each Play Mode run");
        Check(string.IsNullOrEmpty(SessionState.GetString(SessionKey,"")),"an acceptance Play Mode session already exists");
        beforePlay=Snapshot();report["ordinaryPlayModeLifecycle"]=new JObject{["domainReloadRequired"]=true,["sceneReloadRequired"]=true,["enterPlayModeOptionsEnabled"]=EditorSettings.enterPlayModeOptionsEnabled,["enterPlayModeOptions"]=EditorSettings.enterPlayModeOptions.ToString(),["domainReloadResumes"]=0,["resumePhases"]=new JArray(),["stateChanges"]=new JArray(),["enteredPlayMode"]=false,["enteredEditMode"]=false};
        playState=new JObject{["schemaVersion"]="asset-forge.ordinary-play-session/1.0",["sessionId"]=Guid.NewGuid().ToString("N"),["evidenceToken"]=evidence.Token,["project"]=AssetForgeFamilyAdapter.Project,["output"]=output,["archiveSha256"]=AssetForgeFamilyAdapter.HashFile(Arg("-forgeArchive")),["phase"]="armed",["deadlineUtcTicks"]=DateTime.UtcNow.AddSeconds(180).Ticks};ownsThisDomain=true;
        WriteState();SessionState.SetString(SessionKey,statePath);
        var view=EditorWindow.GetWindow(typeof(Editor).Assembly.GetType("UnityEditor.GameView"));view.Show();AttachTick();
        EditorApplication.delayCall+=()=>{try{EditorApplication.EnterPlaymode();}catch(Exception error){Fail(error);}};
    }
    static void EndSession(int exitCode)
    {
        EditorApplication.update-=Tick;SessionState.EraseString(SessionKey);
        if(playState!=null){playState["phase"]="complete";WriteState();}WriteReport();
        EditorApplication.delayCall+=()=>EditorApplication.Exit(exitCode);
    }
    static void Fail(Exception error)
    {
        if(report==null)report=new JObject();report["status"]="failed";report["error"]=error.ToString();
        if(evidence!=null)try{WriteReport();}catch(Exception writeError){Debug.LogException(writeError);}Debug.LogException(error);
        if(playState!=null){playState["phase"]="failed-awaiting-edit";playState["deadlineUtcTicks"]=DateTime.UtcNow.AddSeconds(30).Ticks;if(evidence!=null)try{WriteState();}catch(Exception stateError){Debug.LogException(stateError);}}
        // Evidence tampering must not recursively re-enter Fail or prevent bounded shutdown.
        EditorApplication.update-=Tick;EditorApplication.playModeStateChanged-=ModeChanged;SessionState.EraseString(SessionKey);
        var deadline=EditorApplication.timeSinceStartup+30;EditorApplication.CallbackFunction finish=null;
        finish=()=>{if(!EditorApplication.isPlayingOrWillChangePlaymode||EditorApplication.timeSinceStartup>=deadline){EditorApplication.update-=finish;EditorApplication.Exit(1);}};EditorApplication.update+=finish;
        if(EditorApplication.isPlayingOrWillChangePlaymode)try{EditorApplication.ExitPlaymode();}catch(Exception exitError){Debug.LogException(exitError);}
    }
    static void Tick()
    {
        try{
            if(!Restore())return;EditorApplication.QueuePlayerLoopUpdate();
            if((string)playState["phase"]=="failed-awaiting-edit"){
                if(!EditorApplication.isPlayingOrWillChangePlaymode){EndSession(1);return;}
                if(DateTime.UtcNow.Ticks>(long)playState["deadlineUtcTicks"]){EditorApplication.update-=Tick;SessionState.EraseString(SessionKey);EditorApplication.Exit(1);}return;
            }
            Check(DateTime.UtcNow.Ticks<(long)playState["deadlineUtcTicks"],"bounded ordinary Play Mode/domain reload timeout");
            if((string)playState["phase"]=="exiting"){
                if(EditorApplication.isPlayingOrWillChangePlaymode)return;
                Check((bool)report["ordinaryPlayModeLifecycle"]["enteredPlayMode"]&&(bool)report["ordinaryPlayModeLifecycle"]["enteredEditMode"],"ordinary Play Mode state transitions incomplete");
                // Unity 6000.5.5f1 reloads the domain on entry; returning to Edit Mode reloads the scene without a second domain reload.
                var lifecycle=(JObject)report["ordinaryPlayModeLifecycle"];
                Check((int)lifecycle["domainReloadResumes"]==1&&((JArray)lifecycle["resumePhases"]).Values<string>().SequenceEqual(new[]{"entering"}),"ordinary entry domain reload was not observed exactly once");
                Check(((JArray)lifecycle["stateChanges"]).Select(change=>(string)change["state"]).SequenceEqual(new[]{"ExitingEditMode","EnteredPlayMode","ExitingPlayMode","EnteredEditMode"}),"ordinary Play Mode lifecycle order differs");
                Same(beforePlay,"ordinary Play Mode");report["status"]="passed";report["playModePersistedFilesUnchanged"]=true;Debug.Log("ASSET_FORGE_FAMILY_ACCEPTANCE_PASSED");EndSession(0);return;
            }
            if(!EditorApplication.isPlaying)return;Check(!EditorApplication.isPaused,"Play Mode paused");
            var smoke=Object.FindAnyObjectByType<AssetForgeFamilyRuntimeSmoke>();if(!smoke||!smoke.Completed)return;
            Check(smoke.Passed,"runtime smoke failed; see "+output+".play.json");report["playMode"]=JObject.Parse(File.ReadAllText(output+".play.json"));
            playState["phase"]="exiting";WriteState();EditorApplication.ExitPlaymode();
        }catch(Exception error){Fail(error);}
    }
    static JObject PrepareInitialScene()
    {
        AssetForgeFamilyAdapter.ValidateOwnership();
        Check(!Directory.Exists(AssetForgeFamilyAdapter.GeneratedRoot)&&!File.Exists(AssetForgeFamilyAdapter.GeneratedRoot+".meta")&&!File.Exists("Library/AssetForgeFamilyReceipt.json")&&!File.Exists(AssetForgeFamilyAdapter.ScenePath),"Run requires a new owned family fixture; use Reopen for an imported fixture");
        Check(SceneManager.sceneCount==1&&AssetForgeFamilyAdapter.DirtyAssets().Length==0,"initial scene setup requires one scene and no dirty assets");var scene=SceneManager.GetActiveScene();
        Check(scene.IsValid()&&scene.isLoaded&&string.IsNullOrEmpty(scene.path)&&!scene.isDirty,"refuse saved/authored/dirty initial scene");
        var roots=scene.GetRootGameObjects();var names=roots.Select(r=>r.name).OrderBy(n=>n).ToArray();
        Check(roots.Length==0||(roots.Length==2&&names.SequenceEqual(new[]{"Directional Light","Main Camera"})),"only a pristine empty scene or default Camera/Light startup scene may be initialized");
        foreach(var root in roots){Check(root.transform.childCount==0,"initial scene contains authored descendants");Check(root.GetComponents<Component>().All(c=>c&&(c is Transform||c is Camera||c is AudioListener||c is Light||c is HDAdditionalCameraData||c is HDAdditionalLightData)),"initial scene has unknown or missing components");Check(root.name=="Main Camera"?root.GetComponent<Camera>()!=null&&root.GetComponent<Light>()==null:root.GetComponent<Light>()!=null&&root.GetComponent<Camera>()==null,"initial scene component identity");}
        var before=Snapshot();if(roots.Length!=0)EditorSceneManager.NewScene(NewSceneSetup.EmptyScene);Same(before,"initial empty scene setup");
        return new JObject{["status"]="passed",["originalRootNames"]=JArray.FromObject(names),["persistedFilesUnchanged"]=true};
    }
    public static void Run()
    {
        try{AdmitOutput();AssetForgeFamilyAdapter.ValidateOwnership();var initialScene=PrepareInitialScene();report=new JObject{["status"]="running",["initialScenePreparation"]=initialScene,["archiveSha256"]=AssetForgeFamilyAdapter.HashFile(Arg("-forgeArchive")),["unityVersion"]=Application.unityVersion};var before=Snapshot();var preview=Preview();Same(before,"first preview");report["import"]=Apply(preview);report["audit"]=Audit();report["initialNoop"]=Noop();report["refusals"]=Refusals();PrepareScene();report["configuredNoop"]=Noop();report["configuredAudit"]=Audit();WriteReport();StartPlay();}catch(Exception error){Fail(error);}
    }
    public static void ContinueAfterImport()
    {
        try{
            AdmitOutput();AssetForgeFamilyAdapter.ValidateOwnership();
            Check(File.Exists(AssetForgeFamilyAdapter.ScenePath)&&File.Exists("Library/AssetForgeFamilyReceipt.json")&&File.Exists(AssetForgeFamilyAdapter.PrefabPath),"continuation requires retained scene, prefab and import receipt");
            Check(SceneManager.sceneCount==1&&!SceneManager.GetActiveScene().isDirty&&AssetForgeFamilyAdapter.DirtyAssets().Length==0,"continuation requires one clean scene and no dirty assets");
            var active=SceneManager.GetActiveScene();Check(active.path==AssetForgeFamilyAdapter.ScenePath||(string.IsNullOrEmpty(active.path)&&active.rootCount==0),"continuation refuses authored active scene");
            if(active.path!=AssetForgeFamilyAdapter.ScenePath)EditorSceneManager.OpenScene(AssetForgeFamilyAdapter.ScenePath);
            var stageNames=new[]{"FamilyCamera","FamilyRuntimeSmoke","FamilyExposure","FamilyGround","FamilyKey","FamilyFill"};
            Check(!SceneManager.GetActiveScene().GetRootGameObjects().SelectMany(r=>r.GetComponentsInChildren<Transform>(true)).Any(t=>stageNames.Contains(t.name)),"continuation refuses an existing or partial presentation stage");
            foreach(var path in new[]{"Assets/AssetForgeFamilyFixture/Exposure.asset","Assets/AssetForgeFamilyFixture/Ground.mat","Assets/AssetForgeFamilyFixture/AuthoredWitness.unity"})Check(!File.Exists(path)&&!File.Exists(path+".meta"),"continuation refuses prior presentation/refusal asset: "+path);
            Check(string.IsNullOrEmpty(SessionState.GetString(SessionKey,"")),"another acceptance session exists");
            var priorPath=Path.GetFullPath(Arg("-forgePriorImportReport"));Check(!priorPath.Equals(output,StringComparison.OrdinalIgnoreCase),"continuation output cannot replace prior import evidence");var priorHash=AssetForgeFamilyAdapter.HashFile(priorPath);var prior=JObject.Parse(File.ReadAllText(priorPath));
            var archiveHash=AssetForgeFamilyAdapter.HashFile(Arg("-forgeArchive"));
            Check((string)prior["status"]=="failed"&&(string)prior["import"]?["status"]=="succeeded"&&(string)prior["archiveSha256"]==archiveHash&&(string)prior["import"]?["receipt"]?["archiveSha256"]==archiveHash,"continuation requires retained failure receipt after successful import of this exact archive");
            report=new JObject{["status"]="running",["mode"]="continue-after-import",["initialImportPerformedThisRun"]=false,["archiveSha256"]=archiveHash,["unityVersion"]=Application.unityVersion,["retainedImport"]=new JObject{["priorReportPath"]=priorPath,["priorReportSha256"]=priorHash,["priorStatus"]=prior["status"],["initialImportStatus"]=prior["import"]["status"],["receiptSha256"]=AssetForgeFamilyAdapter.HashFile("Library/AssetForgeFamilyReceipt.json"),["sceneSha256"]=AssetForgeFamilyAdapter.HashFile(AssetForgeFamilyAdapter.ScenePath)}};
            report["retainedImportNoop"]=Noop();report["audit"]=Audit();report["initialNoop"]=Noop();report["refusals"]=Refusals();PrepareScene();report["configuredNoop"]=Noop();report["configuredAudit"]=Audit();
            Check(AssetForgeFamilyAdapter.HashFile(priorPath)==priorHash,"retained failure evidence changed");WriteReport();StartPlay();
        }catch(Exception error){Fail(error);}
    }
    public static void Reopen()
    {
        try{AdmitOutput();AssetForgeFamilyAdapter.ValidateOwnership();Check(SceneManager.sceneCount==1&&!SceneManager.GetActiveScene().isDirty&&AssetForgeFamilyAdapter.DirtyAssets().Length==0,"reopen requires no unsaved work");EditorSceneManager.OpenScene(AssetForgeFamilyAdapter.ScenePath);report=new JObject{["status"]="running",["archiveSha256"]=AssetForgeFamilyAdapter.HashFile(Arg("-forgeArchive")),["reopenedNoop"]=Noop(),["audit"]=Audit()};WriteReport();StartPlay();}catch(Exception error){Fail(error);}
    }
    public static void BuildPlayer()
    {
        try{AdmitOutput();AssetForgeFamilyAdapter.ValidateOwnership();if(!BuildPipeline.IsBuildTargetSupported(BuildTargetGroup.Standalone,BuildTarget.StandaloneWindows64)){AssetForgeFamilyAdapter.WriteEvidence(evidence,new JObject{["status"]="NOT_RUN",["reason"]="BuildPipeline.IsBuildTargetSupported(Standalone, StandaloneWindows64) returned false; editor module unavailable despite any on-disk support folder"});EditorApplication.Exit(0);return;}Check(SceneManager.sceneCount==1&&!SceneManager.GetActiveScene().isDirty&&AssetForgeFamilyAdapter.DirtyAssets().Length==0,"player build requires clean fixture");EditorSceneManager.OpenScene(AssetForgeFamilyAdapter.ScenePath);var destination=AssetForgeFamilyAdapter.ValidatePlayerDestination(Arg("-forgePlayerPath"));var verifiedNoop=Noop();var audit=Audit();var before=Snapshot();report=new JObject{["status"]="running",["stage"]="player-build",["path"]=destination,["verifiedNoop"]=verifiedNoop,["audit"]=audit,["beforeBuildSnapshot"]=before};WriteReport();var build=BuildPipeline.BuildPlayer(new BuildPlayerOptions{scenes=new[]{AssetForgeFamilyAdapter.ScenePath},locationPathName=destination,target=BuildTarget.StandaloneWindows64,options=BuildOptions.Development});// Retain the engine result even if strict post-build preservation fails.
        report=new JObject{["status"]="running",["stage"]="post-build-preservation",["result"]=build.summary.result.ToString(),["errors"]=build.summary.totalErrors,["warnings"]=build.summary.totalWarnings,["durationSeconds"]=build.summary.totalTime.TotalSeconds,["bytes"]=build.summary.totalSize,["path"]=destination,["verifiedNoop"]=verifiedNoop,["audit"]=audit,["beforeBuildSnapshot"]=before};WriteReport();Same(before,"player build source");report["status"]=build.summary.result==BuildResult.Succeeded?"passed":"failed";WriteReport();EditorApplication.Exit(build.summary.result==BuildResult.Succeeded?0:1);}catch(Exception error){Fail(error);}
    }
}
