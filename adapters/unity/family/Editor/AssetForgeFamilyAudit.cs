using System;
using System.IO;
using System.Linq;
using System.Collections.Generic;
using System.Text;
using Newtonsoft.Json.Linq;
using UnityEditor;
using UnityEngine;
using UnityEngine.Rendering;
using UnityEngine.SceneManagement;
using Object=UnityEngine.Object;
public static class AssetForgeFamilyAudit
{
    static void Check(bool ok,string message) { if(!ok) throw new Exception("FAMILY_AUDIT: "+message); }
    static bool Near(float a,float b,float tolerance=.0001f)=>Mathf.Abs(a-b)<=tolerance;
    static bool Near(Vector3 a,Vector3 b)=>(a-b).magnitude<=.0001f;
    static bool Finite(float v)=>!float.IsNaN(v)&&!float.IsInfinity(v);
    static Vector3 V(JToken p,bool flip=true)=>new Vector3((float)p["x"]*(flip?-1:1),(float)p["y"],(float)p["z"]);
    static Quaternion Q(JToken p)=>new Quaternion((float)p["x"],-(float)p["y"],-(float)p["z"],(float)p["w"]);
    static JObject Vec(Vector3 p)=>new JObject{["x"]=p.x,["y"]=p.y,["z"]=p.z};
    static JObject Pose(Transform t)=>new JObject{["position"]=Vec(t.localPosition),["rotation"]=new JArray(t.localRotation.x,t.localRotation.y,t.localRotation.z,t.localRotation.w),["scale"]=Vec(t.localScale)};
    static JObject Glb(byte[] bytes)=>JObject.Parse(Encoding.UTF8.GetString(bytes,20,(int)BitConverter.ToUInt32(bytes,12)));
    static JObject MaterialMeaning(JObject source) {var value=(JObject)source.DeepClone();foreach(var name in new[]{"normalTexture","occlusionTexture","emissiveTexture"})if(value[name] is JObject texture)texture.Remove("index");foreach(var name in new[]{"baseColorTexture","metallicRoughnessTexture"})if(value["pbrMetallicRoughness"]?[name] is JObject texture)texture.Remove("index");return value;}
    static Matrix4x4 NodeWorld(JObject glb,int index)
    {
        var n=glb["nodes"][index]; Matrix4x4 local;
        if(n["matrix"] is JArray matrix) { local=new Matrix4x4(); for(int c=0;c<4;c++) for(int r=0;r<4;r++) local[r,c]=(float)matrix[c*4+r]; }
        else { var p=n["translation"] as JArray;var q=n["rotation"] as JArray;var s=n["scale"] as JArray;local=Matrix4x4.TRS(p==null?Vector3.zero:new Vector3((float)p[0],(float)p[1],(float)p[2]),q==null?Quaternion.identity:new Quaternion((float)q[0],(float)q[1],(float)q[2],(float)q[3]),s==null?Vector3.one:new Vector3((float)s[0],(float)s[1],(float)s[2])); }
        var parents=glb["nodes"].Select((node,i)=>new{node,i}).Where(pair=>pair.node["children"] is JArray children&&children.Any(c=>(int)c==index)).ToArray(); Check(parents.Length<=1,"ambiguous GLB parent"); return parents.Length==0?local:NodeWorld(glb,parents[0].i)*local;
    }
    static Texture2D Decode(byte[] bytes) {var t=new Texture2D(2,2,TextureFormat.RGBA32,false,true);Check(t.LoadImage(bytes),"PNG decode");return t;}
    static string MaterialPath(string sourceName)=>AssetForgeFamilyAdapter.GeneratedRoot+"/Materials/"+AssetForgeFamilyAdapter.Hash(Encoding.UTF8.GetBytes(sourceName)).Substring(0,24)+".mat";
    static JObject MaterialAudit(Material m,JObject source,Dictionary<string,byte[]> data)
    {
        Check(m&&m.shader&&m.shader.name=="HDRP/Lit"&&m.shader.isSupported,"unsupported/missing HDRP/Lit: "+m?.name);
        var sourceName=(string)source["name"];var expectedPath=MaterialPath(sourceName);Check(AssetDatabase.GetAssetPath(m)==expectedPath&&m.name==Path.GetFileNameWithoutExtension(expectedPath),"native material asset identity: "+sourceName);
        var bindings=source["extras"]["textureBindings"];var pbr=source["pbrMetallicRoughness"];var color=(JArray)pbr["baseColorFactor"];var expectedColor=new Color((float)color[0],(float)color[1],(float)color[2],(float)color[3]).gamma;
        Check(Vector4.Distance(m.GetColor("_BaseColor"),expectedColor)<.0001f,"base color linear/sRGB factor");
        Check(Near(m.GetFloat("_Metallic"),(float)pbr["metallicFactor"])&&Near(m.GetFloat("_Smoothness"),1-(float)pbr["roughnessFactor"]),"PBR factors");
        var slots=new JArray();
        foreach(var map in new[]{new[]{"baseColor","_BaseColorMap"},new[]{"normal","_NormalMap"},new[]{"emissive","_EmissiveColorMap"}}) {
            if(bindings[map[0]]==null) continue; var texture=m.GetTexture(map[1]);var path=AssetDatabase.GetAssetPath(texture);Check(texture&&!string.IsNullOrEmpty(path),"missing texture "+map[1]);
            Check(AssetForgeFamilyAdapter.HashFile(path)==AssetForgeFamilyAdapter.Hash(data[(string)bindings[map[0]]]),"texture bytes "+map[1]);var importer=(TextureImporter)AssetImporter.GetAtPath(path);
            Check(importer.sRGBTexture==(map[0]!="normal")&&importer.textureType==(map[0]=="normal"?TextureImporterType.NormalMap:TextureImporterType.Default),"texture interpretation "+map[1]);
            slots.Add(new JObject{["slot"]=map[1],["path"]=path,["guid"]=AssetDatabase.AssetPathToGUID(path),["sha256"]=AssetForgeFamilyAdapter.HashFile(path),["sRGB"]=importer.sRGBTexture,["textureType"]=importer.textureType.ToString()});
        }
        var mask=m.GetTexture("_MaskMap");var maskPath=AssetDatabase.GetAssetPath(mask);Check(mask&&!string.IsNullOrEmpty(maskPath),"missing mask");Check(!((TextureImporter)AssetImporter.GetAtPath(maskPath)).sRGBTexture,"mask must be linear");
        Check(m.IsKeywordEnabled("_MASKMAP"),"mask texture must activate HDRP mask shader branch");
        float metallicMin=m.GetFloat("_MetallicRemapMin"),metallicMax=m.GetFloat("_MetallicRemapMax"),smoothMin=m.GetFloat("_SmoothnessRemapMin"),smoothMax=m.GetFloat("_SmoothnessRemapMax");
        float metallicFactor=(float)pbr["metallicFactor"],roughnessFactor=(float)pbr["roughnessFactor"],maxMetalError=0,maxSmoothError=0;
        Check(Near(metallicMin,0)&&Near(metallicMax,metallicFactor)&&Near(smoothMin,1-roughnessFactor)&&Near(smoothMax,1),"HDRP mask branch factor remaps");
        var decoded=new[]{Decode(data[(string)bindings["metallic"]]),Decode(data[(string)bindings["ambientOcclusion"]]),Decode(data[(string)bindings["roughness"]]),Decode(File.ReadAllBytes(maskPath))};
        try {
            Check(decoded.All(t=>t.width==decoded[0].width&&t.height==decoded[0].height),"mask dimensions");var pixels=decoded.Select(t=>t.GetPixels()).ToArray();
            for(int i=0;i<pixels[0].Length;i++) {
                Check(Near(pixels[3][i].r,pixels[0][i].r,1.01f/255)&&Near(pixels[3][i].g,pixels[1][i].r,1.01f/255)&&Near(pixels[3][i].b,0,1.01f/255)&&Near(pixels[3][i].a,1-pixels[2][i].r,1.01f/255),"mask RGBA packing at "+i);
                // Installed HDRP17.5 LitDataIndividualLayer.hlsl241–264: _MASKMAP uses remap lerps, not fallback scalars.
                float actualMetal=Mathf.Lerp(metallicMin,metallicMax,pixels[3][i].r);
                float actualSmooth=Mathf.Lerp(smoothMin,smoothMax,pixels[3][i].a);
                float expectedMetal=metallicFactor*pixels[0][i].r;
                float expectedSmooth=1-roughnessFactor*pixels[2][i].r;
                maxMetalError=Mathf.Max(maxMetalError,Mathf.Abs(actualMetal-expectedMetal));maxSmoothError=Mathf.Max(maxSmoothError,Mathf.Abs(actualSmooth-expectedSmooth));
                Check(Near(actualMetal,expectedMetal,1.01f/255)&&Near(actualSmooth,expectedSmooth,1.01f/255),"effective HDRP/glTF mask factor mismatch at pixel "+i);
            }
        } finally {foreach(var t in decoded)Object.DestroyImmediate(t);}
        return new JObject{["sourceMaterialName"]=sourceName,["nativeMaterialName"]=m.name,["path"]=AssetDatabase.GetAssetPath(m),["shader"]=m.shader.name,["supported"]=m.shader.isSupported,["slots"]=slots,["maskPath"]=maskPath,["maskChannels"]="metallic,occlusion,0,1-roughness",["maskPixelsVerified"]=true,["effectiveFactorPixelsVerified"]=true,["maxEffectiveMetallicError"]=maxMetalError,["maxEffectiveSmoothnessError"]=maxSmoothError,["metallicRemap"]=new JArray(metallicMin,metallicMax),["smoothnessRemap"]=new JArray(smoothMin,smoothMax),["effectiveFactorScope"]="Installed HDRP mask-branch equations evaluated over every actual generated/source PNG pixel; no claim of GPU parameter readback"};
    }
    public static JObject Run(JObject manifest,Dictionary<string,byte[]> payloads)
    {
        var roots=SceneManager.GetActiveScene().GetRootGameObjects().Where(r=>r.name==AssetForgeFamilyAdapter.RootName).ToArray();Check(roots.Length==1,"exactly one family root");var root=roots[0];
        Check(root.transform.childCount==3&&manifest["variants"].Count()==3,"three variants");var result=new JArray();var materialResults=new JObject();var sourceMaterials=new Dictionary<string,JObject>();
        foreach(var variant in manifest["variants"])foreach(var lod in variant["lods"])foreach(JObject m in Glb(payloads[(string)lod["path"]])["materials"]){var name=(string)m["name"];if(sourceMaterials.TryGetValue(name,out var old))Check(JToken.DeepEquals(MaterialMeaning(old),MaterialMeaning(m)),"ambiguous material name across variants: "+name);else sourceMaterials.Add(name,m);}
        int index=0;
        foreach(var variant in manifest["variants"]) {
            var t=root.transform.Find("variant_"+index);Check(t&&Near(t.localPosition,new Vector3(4*index,0,0))&&Near(t.localScale,Vector3.one)&&Quaternion.Angle(t.localRotation,Quaternion.identity)<.001f,"variant presentation transform");
            var group=t.GetComponent<LODGroup>();Check(group&&group.enabled&&group.GetLODs().Length==3,"LOD group");var actualLods=group.GetLODs();var lodResults=new JArray();
            foreach(var lod in variant["lods"]) {
                int level=(int)lod["level"];var rendered=actualLods[level].renderers;Check(rendered.Length>0&&rendered.All(r=>r&&r.transform.parent==t),"LOD renderer references");
                var expectedCoverage=(float)variant["lodPolicy"]["levels"][level]["transitionScreenCoverage"]["minimum"];Check(Near(actualLods[level].screenRelativeTransitionHeight,expectedCoverage),"LOD threshold");
                var glb=Glb(payloads[(string)lod["path"]]);var parts=new JArray();int triangles=0,vertices=0;Bounds bounds=default;bool first=true;
                foreach(var renderer in rendered) {
                    var mesh=renderer.GetComponent<MeshFilter>()?.sharedMesh;Check(mesh,"missing mesh");Check(mesh.HasVertexAttribute(VertexAttribute.Normal)&&mesh.HasVertexAttribute(VertexAttribute.Tangent)&&mesh.HasVertexAttribute(VertexAttribute.TexCoord0),"normal/tangent/UV attributes");
                    var name=renderer.name.Substring(("lod"+level+"_").Length);var matching=glb["nodes"].Select((node,i)=>new{node,i}).Where(n=>(string)n.node["name"]==name&&n.node["mesh"]!=null).ToArray();Check(matching.Length==1,"native part has ambiguous/missing GLB node: "+name);
                    var flip=Matrix4x4.Scale(new Vector3(-1,1,1));var expected=flip*NodeWorld(glb,matching[0].i)*flip;var actual=t.worldToLocalMatrix*renderer.localToWorldMatrix;for(int c=0;c<4;c++)for(int r=0;r<4;r++)Check(Near(actual[r,c],expected[r,c]),"part transform/axis mismatch: "+name);
                    int tri=Enumerable.Range(0,mesh.subMeshCount).Sum(s=>(int)mesh.GetIndexCount(s)/3);triangles+=tri;vertices+=mesh.vertexCount;
                    Check(mesh.normals.All(n=>Finite(n.x)&&Finite(n.y)&&Finite(n.z)&&n.sqrMagnitude>.25f)&&mesh.tangents.All(v=>Finite(v.x)&&Finite(v.y)&&Finite(v.z)&&Near(Mathf.Abs(v.w),1,.001f))&&mesh.uv.All(v=>Finite(v.x)&&Finite(v.y)),"invalid native vertex attributes");
                    foreach(var vertex in mesh.vertices){var p=actual.MultiplyPoint3x4(vertex);Check(Finite(p.x)&&Finite(p.y)&&Finite(p.z),"nonfinite native position");if(first){bounds=new Bounds(p,Vector3.zero);first=false;}else bounds.Encapsulate(p);}
                    var binding=lod["identity"]["meshMaterialBindings"].Single(b=>(string)b["meshName"]==name);var expectedNames=binding["materialNames"].Values<string>().ToArray();var actualMaterials=renderer.sharedMaterials;
                    Check(actualMaterials.Length==expectedNames.Length&&actualMaterials.Select(m=>m?AssetDatabase.GetAssetPath(m):"").SequenceEqual(expectedNames.Select(MaterialPath)),"part material asset order: "+name);
                    for(int slot=0;slot<expectedNames.Length;slot++){var sourceName=expectedNames[slot];var material=actualMaterials[slot];Check(material.name==Path.GetFileNameWithoutExtension(MaterialPath(sourceName)),"native material filename/name identity: "+sourceName);if(materialResults[sourceName]==null)materialResults[sourceName]=MaterialAudit(material,sourceMaterials[sourceName],payloads);}
                    parts.Add(new JObject{["name"]=name,["transform"]=Pose(renderer.transform),["meshPath"]=AssetDatabase.GetAssetPath(mesh),["vertices"]=mesh.vertexCount,["triangles"]=tri,["sourceMaterialNames"]=JArray.FromObject(expectedNames),["nativeMaterialNames"]=JArray.FromObject(actualMaterials.Select(m=>m.name)),["materialAssetPaths"]=JArray.FromObject(actualMaterials.Select(AssetDatabase.GetAssetPath))});
                }
                Check(triangles==(int)lod["metrics"]["triangleCount"]&&vertices==(int)lod["metrics"]["vertexCount"]&&rendered.Length==(int)lod["metrics"]["meshCount"],"native per-LOD geometry inventory");
                var b=lod["metrics"]["bounds"];Check(Near(bounds.size.x,(float)b["width"],.000501f)&&Near(bounds.size.y,(float)b["height"],.000501f)&&Near(bounds.size.z,(float)b["depth"],.000501f),"native meter scale/bounds (manifest dimensions quantized to .001m)");
                lodResults.Add(new JObject{["level"]=level,["threshold"]=actualLods[level].screenRelativeTransitionHeight,["triangles"]=triangles,["vertices"]=vertices,["boundsCenter"]=Vec(bounds.center),["boundsSize"]=Vec(bounds.size),["manifestBoundsQuantumMeters"]=.001,["boundsTolerancePerAxisMeters"]=.000501,["parts"]=parts});
            }
            var identity=variant["lods"][0]["identity"];Check((string)identity["units"]=="meters"&&(string)identity["upAxis"]=="+Y"&&(string)identity["forwardAxis"]=="+Z","source physical convention");var sockets=new JArray();var colliders=new JArray();
            Check(t.GetComponentsInChildren<Transform>(true).Count(n=>n.name.StartsWith("socket_"))==identity["sockets"].Count(),"socket inventory");
            foreach(var socket in identity["sockets"]) {var n=t.Find("socket_"+(string)socket["name"]);var pose=socket["transform"];Check(n&&Near(n.localPosition,V(pose["position"]))&&Near(n.localScale,V(pose["scale"],false))&&Quaternion.Angle(n.localRotation,Q(pose["rotation"]))<.001f,"socket pose "+socket["name"]);sockets.Add(new JObject{["name"]=socket["name"],["pose"]=Pose(n)});}
            Check(t.GetComponentsInChildren<Collider>(true).Length==identity["colliders"].Count(),"collider inventory");
            foreach(var item in identity["colliders"]) {var n=t.Find("collider_"+(string)item["name"]);Check(n&&Near(n.localPosition,V(item["position"]))&&Near(n.localScale,V(item["scale"],false))&&Quaternion.Angle(n.localRotation,Q(item["rotation"]))<.001f,"collider pose");var collider=n.GetComponent<Collider>();Check(collider&&collider.enabled&&!collider.isTrigger,"collider active state");var size=V(item["dimensions"],false);var kind=(string)item["type"];
                if(kind=="box")Check(collider is BoxCollider box&&Near(box.size,size)&&Near(box.center,Vector3.zero),"box dimensions");
                else if(kind=="capsule")Check(collider is CapsuleCollider capsule&&capsule.direction==1&&Near(capsule.height,size.y)&&Near(capsule.radius,Mathf.Max(size.x,size.z)/2),"capsule dimensions");
                else if(kind=="cylinder")Check(collider is MeshCollider mc&&mc.convex&&mc.sharedMesh&&AssetDatabase.Contains(mc.sharedMesh)&&Near(mc.sharedMesh.bounds.size,size),"cylinder persistent convex mesh/dimensions");else throw new Exception("Unsupported collider audit: "+kind);
                colliders.Add(new JObject{["name"]=item["name"],["type"]=collider.GetType().Name,["pose"]=Pose(n),["boundsCenter"]=Vec(collider.bounds.center),["boundsSize"]=Vec(collider.bounds.size),["meshPath"]=collider is MeshCollider meshCollider?AssetDatabase.GetAssetPath(meshCollider.sharedMesh):null});}
            result.Add(new JObject{["index"]=index++,["id"]=variant["id"],["variantKey"]=variant["variantKey"],["selection"]=variant["selection"].DeepClone(),["sourcePivot"]=identity["pivot"].DeepClone(),["presentationPose"]=Pose(t),["lods"]=lodResults,["sockets"]=sockets,["colliders"]=colliders});
        }
        int missingScripts=SceneManager.GetActiveScene().GetRootGameObjects().Sum(r=>r.GetComponentsInChildren<Transform>(true).Sum(t=>GameObjectUtility.GetMonoBehavioursWithMissingScriptCount(t.gameObject)));Check(missingScripts==0,"scene missing scripts");
        int auditedObjects=0;
        foreach(var guid in AssetDatabase.FindAssets("",new[]{AssetForgeFamilyAdapter.GeneratedRoot})) foreach(var asset in AssetDatabase.LoadAllAssetsAtPath(AssetDatabase.GUIDToAssetPath(guid))) {
            Check(asset,"generated null asset/subobject");auditedObjects++;if(asset is GameObject go)Check(go.GetComponentsInChildren<Transform>(true).All(t=>GameObjectUtility.GetMonoBehavioursWithMissingScriptCount(t.gameObject)==0),"generated missing scripts");
            using(var serialized=new SerializedObject(asset)){var property=serialized.GetIterator();while(property.Next(true))if(property.propertyType==SerializedPropertyType.ObjectReference&&property.objectReferenceValue==null)Check(property.objectReferenceEntityIdValue==EntityId.None,"missing generated reference: "+AssetDatabase.GetAssetPath(asset)+"/"+property.propertyPath);}
        }
        return new JObject{["status"]="passed",["variants"]=result,["materials"]=materialResults,["generatedSerializedObjectsAudited"]=auditedObjects,["missingSceneScripts"]=missingScripts,["coordinateConversion"]="glTF to Unity X reflection; F * source world matrix * F",["sceneDirty"]=SceneManager.GetActiveScene().isDirty};
    }
}
