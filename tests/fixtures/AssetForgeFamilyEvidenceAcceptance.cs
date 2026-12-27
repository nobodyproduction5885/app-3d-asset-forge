using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using Newtonsoft.Json.Linq;
using UnityEditor;
using UnityEngine;

// Copy to the disposable project's Assets/Editor; invokes actual production helpers.
public static class AssetForgeFamilyEvidenceAcceptance
{
    static string root;
    static string[] protectedFiles;
    static readonly JArray checks=new JArray();
    static void Check(bool condition,string message){if(!condition)throw new Exception("EVIDENCE_REGRESSION: "+message);}
    static JObject Witness()
    {
        var files=Directory.GetFiles(root,"*",SearchOption.AllDirectories).Concat(protectedFiles).Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(p=>p,StringComparer.Ordinal).ToArray();
        var result=new JObject();foreach(var path in files)result[path]=new JObject{["sha256"]=AssetForgeFamilyAdapter.HashFile(path),["lastWriteUtcTicks"]=File.GetLastWriteTimeUtc(path).Ticks};return result;
    }
    static void Rejected(string name,Action action,string absentOutput=null)
    {
        var before=Witness();Exception refusal=null;try{action();}catch(Exception error){refusal=error;}
        Check(refusal!=null&&refusal.Message.StartsWith("FAMILY_IMPORT_REFUSED:",StringComparison.Ordinal),name+" did not return the expected guarded refusal: "+refusal);Check(JToken.DeepEquals(before,Witness()),name+" changed bytes/timestamps or file inventory");
        if(absentOutput!=null)Check(!File.Exists(absentOutput)&&!Directory.Exists(absentOutput),name+" created an output");
        checks.Add(new JObject{["name"]=name,["status"]="passed",["refusal"]=refusal.Message,["preservation"]="all test and protected files retain exact bytes and UTC timestamps"});
    }
    static void Existing(string name,string suffix)
    {
        var output=Path.Combine(root,name+".json");File.WriteAllText(output+suffix,"retained evidence sentinel "+name);
        Rejected(name,()=>AssetForgeFamilyAdapter.ReserveEvidence(output),suffix.Length==0?null:output);
    }
    public static void Run()
    {
        AssetForgeFamilyAdapter.EvidenceReservation evidence=null;
        try{
            AssetForgeFamilyAdapter.ValidateOwnership();
            evidence=AssetForgeFamilyAdapter.ReserveEvidence(AssetForgeFamilyAdapter.Arg("-forgeOutput"));
            root=Path.GetFullPath(AssetForgeFamilyAdapter.Arg("-forgeRegressionRoot"));
            // Admission precedes all test scaffolding; no source/project/retained evidence writes.
            AssetForgeFamilyAdapter.CanonicalExternalDestination(Path.Combine(root,"probe.json"));
            Check(!File.Exists(root)&&!Directory.Exists(root),"regression directory must be fresh");
            Directory.CreateDirectory(root);
            protectedFiles=new[]{Path.GetFullPath(AssetForgeFamilyAdapter.Arg("-forgeArchive")),Path.Combine(Path.GetFullPath(AssetForgeFamilyAdapter.Arg("-forgeRepo")),"adapters/unity/family/Editor/AssetForgeFamilyAdapter.cs"),Path.Combine(AssetForgeFamilyAdapter.Project,".asset-forge-family-fixture.json")};
            Check(protectedFiles.All(File.Exists),"protected witnesses must exist");
            Existing("existing-report","");Existing("existing-state",".editor-play-state.json");Existing("existing-runtime",".play.json");
            Existing("existing-png",".png");Existing("existing-lod1-png",".lod1.png");Existing("existing-lod2-png",".lod2.png");
            Existing("existing-runtime-png",".play.json.png");Existing("existing-runtime-lod1-png",".play.json.lod1.png");Existing("existing-runtime-lod2-png",".play.json.lod2.png");
            Rejected("archive-destination",()=>AssetForgeFamilyAdapter.ReserveEvidence(protectedFiles[0]));
            Rejected("source-destination",()=>AssetForgeFamilyAdapter.ReserveEvidence(protectedFiles[1]));
            var projectOutput=Path.Combine(AssetForgeFamilyAdapter.Project,"Assets","evidence-regression-forbidden.json");
            Rejected("new-project-destination",()=>AssetForgeFamilyAdapter.ReserveEvidence(projectOutput),projectOutput);
            foreach(var invalid in new[]{"relative.json",Path.Combine(root,"not-json.txt"),Path.Combine(root,"alternate.json:stream"),Path.Combine(root,"trailing.json."),Path.Combine(root,"trailing.json "),Path.Combine(root,"NUL.json")})
                Rejected("invalid-destination: "+invalid,()=>AssetForgeFamilyAdapter.ReserveEvidence(invalid));
            var fresh=Path.Combine(root,"fresh.json");var reservation=AssetForgeFamilyAdapter.ReserveEvidence(fresh);
            Check(File.Exists(fresh),"successful reservation did not create report");
            AssetForgeFamilyAdapter.WriteEvidence(reservation,new JObject{["status"]="passed",["test"]="owned report update"});
            Check((string)JObject.Parse(File.ReadAllText(fresh))["status"]=="passed","owned report write failed");
            checks.Add(new JObject{["name"]="fresh-reservation-and-owned-write",["status"]="passed"});
            Rejected("second-reservation",()=>AssetForgeFamilyAdapter.ReserveEvidence(fresh));
            var state=new JObject{["project"]=AssetForgeFamilyAdapter.Project,["output"]=fresh,["archiveSha256"]=AssetForgeFamilyAdapter.HashFile(protectedFiles[0]),["evidenceToken"]=reservation.Token};
            AssetForgeFamilyAdapter.WriteEvidenceState(reservation,state);
            var saved=JObject.Parse(File.ReadAllText(fresh+".editor-play-state.json"));
            // Acceptance.Restore separately verifies saved project/output/archive identity first.
            var resumed=AssetForgeFamilyAdapter.ResumeEvidence(fresh,reservation.Token,saved);
            AssetForgeFamilyAdapter.WriteEvidence(resumed,new JObject{["status"]="passed",["test"]="validated owned resume"});
            checks.Add(new JObject{["name"]="owned-state-and-resume",["status"]="passed"});
            Rejected("wrong-resume-token",()=>AssetForgeFamilyAdapter.ResumeEvidence(fresh,new string('0',32),saved));
            var tampered=JObject.Parse(File.ReadAllText(fresh));tampered["_forgeEvidence"]["token"]="foreign-owner";File.WriteAllText(fresh,tampered.ToString());
            Rejected("tampered-report-write",()=>AssetForgeFamilyAdapter.WriteEvidence(reservation,new JObject{["status"]="must-not-write"}));
            Rejected("tampered-report-state-write",()=>AssetForgeFamilyAdapter.WriteEvidenceState(reservation,state));
            Rejected("tampered-report-resume",()=>AssetForgeFamilyAdapter.ResumeEvidence(fresh,reservation.Token,saved));
            var stateOutput=Path.Combine(root,"state-owner.json");var stateReservation=AssetForgeFamilyAdapter.ReserveEvidence(stateOutput);
            AssetForgeFamilyAdapter.WriteEvidenceState(stateReservation,new JObject{["phase"]="owned"});
            var stateFile=stateOutput+".editor-play-state.json";var changedState=JObject.Parse(File.ReadAllText(stateFile));changedState["_forgeEvidence"]["token"]="foreign-owner";File.WriteAllText(stateFile,changedState.ToString());
            Rejected("tampered-state-write",()=>AssetForgeFamilyAdapter.WriteEvidenceState(stateReservation,new JObject{["phase"]="must-not-write"}));
            Rejected("tampered-state-resume",()=>AssetForgeFamilyAdapter.ResumeEvidence(stateOutput,stateReservation.Token,changedState));
            Rejected("player-inside-project",()=>AssetForgeFamilyAdapter.ValidatePlayerDestination(Path.Combine(AssetForgeFamilyAdapter.Project,"new-player","probe.exe")));
            Rejected("player-existing-parent",()=>AssetForgeFamilyAdapter.ValidatePlayerDestination(Path.Combine(root,"probe.exe")),Path.Combine(root,"probe.exe"));
            var player=Path.Combine(root,"new-player","probe.exe");var beforePlayer=Witness();Check(AssetForgeFamilyAdapter.ValidatePlayerDestination(player)==player,"fresh player destination mismatch");Check(JToken.DeepEquals(beforePlayer,Witness())&&!Directory.Exists(Path.GetDirectoryName(player)),"player path validation wrote files");
            checks.Add(new JObject{["name"]="fresh-player-destination-validation-is-read-only",["status"]="passed"});
            AssetForgeFamilyAdapter.WriteEvidence(evidence,new JObject{["status"]="passed",["fixture"]="actual family evidence reservation helper",["project"]=AssetForgeFamilyAdapter.Project,["regressionRoot"]=root,["count"]=checks.Count,["checks"]=checks,["protectedWitnesses"]=new JArray(protectedFiles),["reparsePolicy"]="production helper checks each existing ancestor; no junction created for this test"});
            Debug.Log("ASSET_FORGE_FAMILY_EVIDENCE_GUARDS_PASS "+checks.Count);EditorApplication.Exit(0);
        }catch(Exception error){
            if(evidence!=null)try{AssetForgeFamilyAdapter.WriteEvidence(evidence,new JObject{["status"]="failed",["error"]=error.ToString(),["checks"]=checks});}catch(Exception writeError){Debug.LogException(writeError);}
            Debug.LogException(error);EditorApplication.Exit(1);
        }
    }
}
