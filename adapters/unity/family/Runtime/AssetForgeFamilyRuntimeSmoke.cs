using System;
using System.IO;
using System.Collections;
using System.Collections.Generic;
using System.Linq;
using System.Security.Cryptography;
using UnityEngine;
using UnityEngine.Rendering;
public sealed class AssetForgeFamilyRuntimeSmoke:MonoBehaviour
{
    [Serializable] public sealed class LodCapture {public int forcedLod,variants,renderWidth,renderHeight,quantizedImageColors;public int[] rendererCounts;public float minImageLuminance,maxImageLuminance;public double captureMilliseconds;public string screenshot,screenshotSha256;}
    [Serializable] public sealed class Receipt {public string status,unityVersion,graphicsDevice,pipeline,error,screenshot,screenshotSha256;public bool editor;public int warmupFrames,sampledFrames,lodGroups,variants,inCameraFrustumVariants,renderWidth,renderHeight;public double elapsedSeconds,frameMedianMs,cpuFrameMedianMs,gpuFrameMedianMs;public int cpuSamples,gpuSamples,quantizedImageColors;public float minImageLuminance,maxImageLuminance;public string performanceScope,timingLodMode;public List<LodCapture> forcedLodCaptures=new List<LodCapture>();public bool automaticLodRestored;}
    public bool Completed {get;private set;} public bool Passed {get;private set;}
    string output;readonly List<string> errors=new List<string>();readonly List<double> frames=new List<double>(),cpu=new List<double>(),gpu=new List<double>();readonly FrameTiming[] timing=new FrameTiming[1];double started;
    static string Arg(string flag) {var a=Environment.GetCommandLineArgs();var i=Array.IndexOf(a,flag);return i>=0&&i+1<a.Length?a[i+1]:null;}
    void Awake(){Application.logMessageReceived+=Log;Application.runInBackground=true;started=Time.realtimeSinceStartupAsDouble;output=Arg("-forgePlayerOutput")??(Arg("-forgeOutput")+".play.json");}
    void Log(string message,string stack,LogType type){if(type==LogType.Error||type==LogType.Exception||type==LogType.Assert)errors.Add(message+"\n"+stack);}
    void OnDestroy(){Application.logMessageReceived-=Log;}
    static double Median(List<double> data)=>data.Count==0?0:data.OrderBy(v=>v).ElementAt(data.Count/2);
    static void Check(bool ok,string message){if(!ok)throw new Exception(message);}
    IEnumerator Start()
    {
        for(int i=0;i<30;i++){if(Time.realtimeSinceStartupAsDouble-started>120){Finish("runtime warmup timeout");yield break;}yield return null;}
        double previous=Time.realtimeSinceStartupAsDouble;
        while(frames.Count<120){yield return null;double now=Time.realtimeSinceStartupAsDouble;if(now-started>120){Finish("runtime sampling timeout");yield break;}frames.Add((now-previous)*1000);previous=now;FrameTimingManager.CaptureFrameTimings();if(FrameTimingManager.GetLatestTimings(1,timing)>0){if(timing[0].cpuFrameTime>0)cpu.Add(timing[0].cpuFrameTime);if(timing[0].gpuFrameTime>0)gpu.Add(timing[0].gpuFrameTime);}}
        Finish(null);
    }
    void Finish(string failure)
    {
        var receipt=new Receipt{status="failed",editor=Application.isEditor,unityVersion=Application.unityVersion,graphicsDevice=SystemInfo.graphicsDeviceName,pipeline=RenderPipelineManager.currentPipeline?.GetType().FullName,warmupFrames=30,sampledFrames=frames.Count,elapsedSeconds=Time.realtimeSinceStartupAsDouble-started,frameMedianMs=Median(frames),cpuFrameMedianMs=Median(cpu),gpuFrameMedianMs=Median(gpu),cpuSamples=cpu.Count,gpuSamples=gpu.Count,renderWidth=1600,renderHeight=900,timingLodMode="automatic; forced captures excluded",performanceScope=Application.isEditor?"Disposable Editor Play Mode including editor scheduling; no game performance claim":"Bounded standalone smoke; no consumer game performance claim"};
        RenderTexture target=null;Texture2D image=null;LODGroup[] groups=null;var oldActive=RenderTexture.active;
        try {
            Check(failure==null,failure);Check(!string.IsNullOrEmpty(output)&&!File.Exists(output),"output missing or already exists");Check(errors.Count==0,string.Join("\n",errors));
            var root=GameObject.Find("AssetForgeFamily");Check(root&&root.activeInHierarchy&&root.transform.childCount==3,"three active family variants required");receipt.variants=root.transform.childCount;
            groups=root.GetComponentsInChildren<LODGroup>(true);receipt.lodGroups=groups.Length;Check(groups.Length==3&&groups.All(g=>g.enabled&&g.gameObject.activeInHierarchy&&g.GetLODs().Length==3&&g.GetLODs().All(l=>l.renderers.Length>0&&l.renderers.All(r=>r&&r.sharedMaterials.All(m=>m&&m.shader&&m.shader.name=="HDRP/Lit"&&m.shader.isSupported)))) ,"runtime material/LOD references");
            var camera=Camera.main;Check(camera&&camera.enabled&&RenderPipelineManager.currentPipeline!=null,"runtime camera/pipeline");
            foreach(Transform variant in root.transform) {
                Check(variant.gameObject.activeInHierarchy,"inactive variant: "+variant.name);
                var group=variant.GetComponent<LODGroup>();Check(group&&group.enabled,"disabled variant LOD group: "+variant.name);
                var renderers=group.GetLODs()[0].renderers;Check(renderers.Length>0,"variant has no LOD0 renderers");
                Bounds bounds=renderers[0].bounds;
                foreach(var renderer in renderers) {Check(renderer&&renderer.enabled&&renderer.gameObject.activeInHierarchy&&(camera.cullingMask&(1<<renderer.gameObject.layer))!=0,"camera excludes variant part");Check(renderer.GetComponent<MeshFilter>()&&renderer.GetComponent<MeshFilter>().sharedMesh,"runtime missing mesh");bounds.Encapsulate(renderer.bounds);}
                for(int x=-1;x<=1;x+=2)for(int y=-1;y<=1;y+=2)for(int z=-1;z<=1;z+=2) {var point=camera.WorldToViewportPoint(bounds.center+Vector3.Scale(bounds.extents,new Vector3(x,y,z)));Check(point.z>camera.nearClipPlane&&point.z<camera.farClipPlane&&point.x>=0&&point.x<=1&&point.y>=0&&point.y<=1,"variant bounds outside capture camera: "+variant.name);}
                receipt.inCameraFrustumVariants++;
            }
            Check(receipt.inCameraFrustumVariants==3,"all three variants must fit the capture camera");Check(RenderPipeline.SupportsRenderRequest(camera,new RenderPipeline.StandardRequest()),"render request unsupported");
            for(int level=0;level<3;level++)Check(!File.Exists(level==0?output+".png":output+".lod"+level+".png"),"forced LOD screenshot already exists");
            target=new RenderTexture(receipt.renderWidth,receipt.renderHeight,24,RenderTextureFormat.ARGB32);target.Create();
            image=new Texture2D(receipt.renderWidth,receipt.renderHeight,TextureFormat.RGB24,false);
            // Timings above cover automatic LOD selection. These three bounded captures prove each requested level.
            for(int level=0;level<3;level++) {
                double captureStarted=Time.realtimeSinceStartupAsDouble;
                foreach(var group in groups)group.ForceLOD(level);
                RenderPipeline.SubmitRenderRequest(camera,new RenderPipeline.StandardRequest{destination=target});RenderTexture.active=target;
                image.ReadPixels(new Rect(0,0,receipt.renderWidth,receipt.renderHeight),0,0);image.Apply();
                var pixels=image.GetPixels();var colors=new HashSet<int>();float minimum=float.PositiveInfinity,maximum=float.NegativeInfinity;
                foreach(var pixel in pixels){float luminance=.2126f*pixel.r+.7152f*pixel.g+.0722f*pixel.b;minimum=Mathf.Min(minimum,luminance);maximum=Mathf.Max(maximum,luminance);int red=Mathf.Clamp(Mathf.FloorToInt(pixel.r*31),0,31),green=Mathf.Clamp(Mathf.FloorToInt(pixel.g*31),0,31),blue=Mathf.Clamp(Mathf.FloorToInt(pixel.b*31),0,31);colors.Add((red<<10)|(green<<5)|blue);}
                Check(maximum-minimum>=.05f&&colors.Count>=32,"LOD"+level+" render lacks substantive pixel variation: luminance range="+(maximum-minimum)+", quantized colors="+colors.Count);
                Check(errors.Count==0,string.Join("\n",errors));
                var bytes=image.EncodeToPNG();string path=level==0?output+".png":output+".lod"+level+".png";string hash;
                using(var file=new FileStream(path,FileMode.CreateNew,FileAccess.Write,FileShare.None))file.Write(bytes,0,bytes.Length);
                using(var sha=SHA256.Create())hash=BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-","").ToLowerInvariant();
                receipt.forcedLodCaptures.Add(new LodCapture{forcedLod=level,variants=groups.Length,rendererCounts=groups.Select(g=>g.GetLODs()[level].renderers.Length).ToArray(),renderWidth=receipt.renderWidth,renderHeight=receipt.renderHeight,minImageLuminance=minimum,maxImageLuminance=maximum,quantizedImageColors=colors.Count,screenshot=path,screenshotSha256=hash,captureMilliseconds=(Time.realtimeSinceStartupAsDouble-captureStarted)*1000});
                if(level==0){receipt.screenshot=path;receipt.screenshotSha256=hash;receipt.minImageLuminance=minimum;receipt.maxImageLuminance=maximum;receipt.quantizedImageColors=colors.Count;}
            }
            receipt.status="passed";Passed=true;
        } catch(Exception error){receipt.error=error.ToString();Passed=false;}
        finally {
            try{if(groups!=null)foreach(var group in groups){Check(group,"LOD group lost before automatic restoration");group.ForceLOD(-1);}receipt.automaticLodRestored=true;}
            catch(Exception restoreError){receipt.status="failed";receipt.error=(receipt.error??"")+"\nAutomatic LOD restoration failed: "+restoreError;Passed=false;}
            RenderTexture.active=oldActive;if(target){target.Release();Destroy(target);}if(image)Destroy(image);
        }
        Completed=true;
        if(!string.IsNullOrEmpty(output)&&!File.Exists(output))File.WriteAllText(output,JsonUtility.ToJson(receipt,true));
        if(!Application.isEditor)Application.Quit(Passed?0:1);
    }
}
