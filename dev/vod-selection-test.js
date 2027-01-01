"use strict";
// Track selection of the full-takeover player: Dolby/Hi-Res sources keep their audio in
// dash.dolby.audio / dash.flac.audio, and HDR/8K video representations are selectable.
const {test}=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const SOURCE=path.join(__dirname,"../src");
function load(unsupportedCodecs=[],decodingInfo,timers={}){
  const navigator=decodingInfo?{mediaCapabilities:{decodingInfo}}:{};
  const context=vm.createContext({URL,console,document:undefined,performance,navigator,setTimeout,clearTimeout,...timers});
  context.globalThis=context;
  context.MediaSource={isTypeSupported:(mime)=>!unsupportedCodecs.some(codec=>mime.includes(codec))};
  vm.runInContext(fs.readFileSync(path.join(SOURCE,"range-core.js"),"utf8"),context,{filename:"range-core.js"});
  context.__BILI_SIDX__={};
  context.__BILI_CDN_RESOLVER_FACTORY__={};
  context.__BILI_IDM_DOWNLOADER_FACTORY__={};
  vm.runInContext(fs.readFileSync(path.join(SOURCE,"native-mse-player.js"),"utf8"),context,{filename:"native-mse-player.js"});
  return context.__BILI_NATIVE_MSE_PLAYER_FACTORY__;
}
const segment_base={initialization:"0-99",index_range:"100-199"};
const video=(id,codecs,height,bandwidth=1e6)=>({id,segment_base,codecs,height,width:Math.round(height*16/9),bandwidth,mimeType:"video/mp4",baseUrl:`https://upos-sz-mirrorali.bilivideo.com/${id}.m4s`});
const audio=(id,codecs,bandwidth)=>({id,segment_base,codecs,bandwidth,mimeType:"audio/mp4",baseUrl:`https://upos-sz-mirrorali.bilivideo.com/a${id}.m4s`});

test("reject incomplete manifests before they supersede a playable answer",()=>{
  const {hasPlayableTracks,selectRepresentations}=load(["hev1","ec-3"]);
  const v=video(120,"avc1.640028",2160),a=audio(30280,"mp4a.40.2",128000);
  const valid={video:[v],audio:[a]};
  const broken={...v,id:125,baseUrl:""};
  for(const dash of [{},{video:[],audio:[a]},{video:[v]}, {...valid,audio:{}},
    {...valid,video:[null,broken]}, {...valid,video:[{...v,codecs:""}]}, {...valid,video:[{...v,segment_base:{}}]},
    {...valid,video:[video(125,"hev1",2160)]}, {...valid,audio:[audio(30250,"ec-3",640000)]}]){
    assert.equal(hasPlayableTracks(dash),false);
  }
  assert.equal(hasPlayableTracks({...valid,video:[{...broken,backup_url:[v.baseUrl]}]}),true);
  assert.equal(hasPlayableTracks({video:[v],dolby:{audio:[a]}}),true);
  assert.equal(hasPlayableTracks({video:[v],flac:{audio:a}}),true);
  assert.equal(hasPlayableTracks({...valid,video:[video(125,"hev1",2160)]},false),true);
  assert.equal(selectRepresentations({dash:{video:[broken,v],audio:[a]}},125).preferred.id,120);
});

test("a Dolby/Hi-Res source with empty dash.audio picks its flac or dolby track",()=>{
  const factory=load(["ec-3"]);
  const playinfo={data:{quality:125,dash:{
    video:[video(125,"hev1.2.4.L153.b0",2160),video(80,"avc1.640028",1080)],
    audio:[],
    flac:{display:true,audio:[audio(30251,"fLaC",1500000)]},
    dolby:{type:2,audio:[audio(30250,"ec-3",640000)]}
  }}};
  const selection=factory.selectRepresentations(playinfo,0,"");
  assert.equal(Number(selection.audio.id),30251,"flac is picked when ordinary audio is missing and ec-3 is unsupported");
  assert.equal(Number(selection.preferred.id),125,"the HDR representation the playinfo asks for is kept");
});

test("ordinary audio stays preferred over flac when both exist",()=>{
  const factory=load([]);
  const playinfo={data:{quality:80,dash:{
    video:[video(80,"avc1.640028",1080)],
    audio:[audio(30280,"mp4a.40.2",320000)],
    flac:{display:true,audio:[audio(30251,"fLaC",1500000)]}
  }}};
  assert.equal(Number(factory.selectRepresentations(playinfo,0,"").audio.id),30280);
});

test("an explicitly chosen 8K representation is used; auto avoids 8K",()=>{
  const factory=load([]);
  const playinfo={data:{quality:127,dash:{
    video:[video(127,"hev1.1.6.L183.90",4320,3e7),video(120,"hev1.1.6.L153.90",2160,1e7),video(80,"avc1.640028",1080)],
    audio:[audio(30280,"mp4a.40.2",320000)]
  }}};
  assert.equal(Number(factory.selectRepresentations(playinfo,127,"").preferred.id),127,"user-picked 8K wins");
  assert.equal(Number(factory.selectRepresentations(playinfo,0,"").preferred.id),127,"the playinfo's own requested quality wins on auto");
  const noRequested={data:{quality:0,dash:playinfo.data.dash}};
  assert.equal(Number(factory.selectRepresentations(noRequested,0,"").preferred.id),120,"otherwise auto stays at 4K or below");
});

test("自动 plays the quality the native player shows, not the one the playinfo asked for (#69)",()=>{
  const factory=load(["avc1.64002a"]);
  const playinfo={data:{quality:64,dash:{
    video:[video(116,"avc1.64002a",1080),video(80,"av01.0.08M.08",1080),video(80,"avc1.640028",1080),video(64,"av01.0.05M.08",720),video(32,"avc1.64001f",480)],
    audio:[audio(30280,"mp4a.40.2",320000)]
  }}};
  const pick=(...args)=>{const chosen=factory.selectRepresentations(playinfo,...args).preferred;return `${chosen.id} ${chosen.codecs}`;};
  assert.equal(pick(0,"",0,80),"80 av01.0.08M.08","the shown quality, in the preferred codec");
  assert.equal(pick(0,"",0,0),"64 av01.0.05M.08","not known yet: the playinfo's own, as before");
  assert.equal(pick(32,"",0,80),"32 avc1.64001f","a quality chosen by hand wins");
  assert.equal(pick(0,"",0,116),"80 av01.0.08M.08","a shown quality this browser cannot play: the best at or below its height");
  assert.equal(pick(0,"",0,0,32),"32 avc1.64001f","not known: the quality already playing stays when the playinfo is refreshed");
  assert.equal(pick(0,"",0,80,32),"80 av01.0.08M.08","known: the shown quality wins over the one playing");
});

const av1={...video(120,"av01.0.13M.08",2160,16940000),frame_rate:"60000/1001"};
const hevc={...video(120,"hev1.1.6.L153.90",2160,20000000),frameRate:"60"};
const avc={...video(120,"avc1.640034",2160,25000000),frameRate:"60"};
const info=efficient=>({supported:true,smooth:true,powerEfficient:efficient});
const select=(factory,tracks,codec="",cache=new Map())=>factory.selectRepresentations({
  dash:{video:tracks,audio:[audio(30280,"mp4a.40.2",128000)]}
},120,codec,0,0,0,cache);

test("#89: explicit codec, then power efficiency, then AV1 > HEVC > AVC within one quality",async()=>{
  for(const [preferred,efficient,expected] of [
    ["",["av01","hev1","avc1"],av1], ["",["avc1","hev1"],hevc],
    ["",["avc1"],avc], ["",[],av1], ["av1",["avc1"],av1],
    ["hevc",["av01","avc1"],hevc], ["avc",["av01"],avc]
  ]){
    const factory=load([],({video})=>info(efficient.some(codec=>video.contentType.includes(codec))));
    for(const tracks of [[avc,av1,hevc],[hevc,avc,av1]]){
      const result=select(factory,tracks,preferred);
      await result.pending;
      assert.equal(result.preferred,expected);
      assert.equal(result.videos[0],expected);
    }
  }
  const factory=load(["hev1"],({video})=>info(video.contentType.includes("avc1")));
  const hdr={...avc,id:125}, dolby={...avc,id:126};
  const result=select(factory,[hdr,dolby,av1,hevc,avc],"hevc");
  await result.pending;
  assert.equal(result.preferred,avc);
  assert.equal(result.videos.length,3,"HDR and Dolby Vision keep their own slots");
  const noSmooth=select(load([],({video})=>({supported:true,smooth:false,powerEfficient:video.contentType.includes("hev1")})),[av1,hevc,avc]);
  await noSmooth.pending;
  assert.equal(noSmooth.preferred,hevc,"smooth is not a requirement for power efficiency");
});

test("manual picks, single candidates and missing API need no probe",async()=>{
  let calls=0;
  const factory=load([],()=>{calls++;return info(true);});
  for(const [tracks,codec] of [[[avc,av1],"avc"],[[avc],""],[[avc],"hevc"]]){
    const result=select(factory,tracks,codec);
    assert.equal(result.preferred,avc);
    assert.equal(result.pending,undefined);
  }
  await Promise.resolve();
  assert.equal(calls,0);
  const higher={...av1,bandwidth:av1.bandwidth+1};
  assert.equal(select(load(),[av1,avc,higher]).preferred,higher);
});

test("other qualities update their bitrate estimates without blocking the target",async()=>{
  let release;
  const delayed=new Promise(resolve=>{release=resolve;});
  const factory=load([],async({video})=>{
    if(video.height===1080) await delayed;
    return info(video.contentType.includes("avc1"));
  });
  const lower=item=>({...item,id:80,width:1920,height:1080});
  const result=select(factory,[avc,av1,lower(avc),lower(av1)]);
  await result.pending;
  assert.equal(result.preferred,avc);
  assert.equal(result.videos[1].codecs,av1.codecs);
  release();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(result.videos[1].codecs,avc.codecs);
  assert.equal(result.preferred,avc);
});

test("share in-flight and completed checks only for the same decoding configuration",async()=>{
  const calls=[],cache=new Map();
  const factory=load([],config=>{calls.push(config);return info(config.video.contentType.includes("avc1"));});
  const a=select(factory,[av1,avc],"",cache);
  const b=select(factory,[{...av1,baseUrl:av1.baseUrl+"?deadline=1"},avc],"",cache);
  await Promise.all([a.pending,b.pending]);
  assert.equal(calls.length,2);
  assert.equal(calls[0].type,"media-source");
  assert.deepEqual({...calls[0].video},{contentType:'video/mp4; codecs="av01.0.13M.08"',width:3840,height:2160,bitrate:16940000,framerate:60000/1001});
  const cached=select(factory,[av1,avc],"",cache);
  assert.equal(cached.pending,undefined);
  assert.equal(cached.preferred,avc);
  for(const change of [{width:4096},{height:2168},{frameRate:30},{bandwidth:18000000},{codecs:"av01.0.13M.10"}]){
    await select(factory,[{...av1,...change},avc],"",cache).pending;
  }
  assert.equal(calls.length,7);
});

test("missing metadata, failed probes and negative support do not discard playable qualities",async()=>{
  for(const failure of [()=>{throw Error("failed");},()=>Promise.reject(Error("failed")),()=>({supported:false,powerEfficient:true})]){
    const factory=load([],({video})=>video.contentType.includes("av01")?failure():info(true));
    const result=select(factory,[av1,avc]);
    await result.pending;
    assert.equal(result.preferred,avc);
  }
  const result=select(load([],()=>Promise.reject(Error("failed"))),[avc,{...av1,frame_rate:"0/0"}]);
  await result.pending;
  assert.equal(result.preferred.codecs,av1.codecs);
  const rejected={supported:false,powerEfficient:false};
  const partial=select(load([],({video})=>video.contentType.includes("av01")?rejected:info(false)),[av1,hevc,avc]);
  await partial.pending;
  assert.equal(partial.preferred,hevc,"skip an unsupported codec even when none are efficient");
  const none=select(load([],()=>rejected),[av1,hevc,avc]);
  await none.pending;
  assert.equal(none.preferred,av1,"keep the MSE fallback if the API rejects every track");
});

test("one slow query cannot stall playback or override a completed choice",async()=>{
  const timers=new Set(),clock={
    setTimeout(fn,ms){assert.equal(ms,500);timers.add(fn);return fn;},
    clearTimeout(fn){timers.delete(fn);}
  };
  let release;
  const delayed=new Promise(resolve=>{release=resolve;});
  const slow=codec=>load([],({video})=>video.contentType.includes(codec)?delayed:info(true),clock);
  const first=select(slow("avc1"),[avc,av1]);
  await first.pending;
  assert.equal(first.preferred,av1,"lower priority AVC does not block AV1");
  const partial=select(slow("av01"),[av1,avc]);
  const none=select(load([],()=>delayed,clock),[av1,avc]);
  await new Promise(resolve=>setImmediate(resolve));
  for(const fire of timers) fire();
  await Promise.all([partial.pending,none.pending]);
  assert.equal(partial.preferred,avc,"retain a positive answer at timeout");
  assert.equal(none.preferred,av1,"no answers: preserve the original order");
  release(info(true));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(partial.preferred,avc);
  assert.equal(timers.size,0);
});

test("the next selection retries timed out and rejected probes but keeps valid answers",async()=>{
  const cache=new Map(),timers=new Set(),calls=[];
  let recovered=false;
  const factory=load([],({video})=>{
    calls.push(video.contentType);
    if(video.contentType.includes("av01"))return info(false);
    if(recovered)return info(video.contentType.includes("avc1"));
    if(video.contentType.includes("hev1"))throw Error("busy");
    return new Promise(()=>{});
  },{
    setTimeout(fn){timers.add(fn);return fn;},
    clearTimeout(fn){timers.delete(fn);}
  });
  const tracks=[av1,hevc,avc];
  const first=select(factory,tracks,"",cache);
  await new Promise(resolve=>setImmediate(resolve));
  for(const fire of timers)fire();
  await first.pending;
  assert.equal(first.preferred,av1);
  recovered=true;
  const next=select(factory,tracks,"",cache);
  await next.pending;
  assert.equal(next.preferred,avc);
  assert.equal(first.preferred,av1);
  assert.equal(calls.length,5);
  assert.equal(calls.filter(type=>type.includes("av01")).length,1);
  assert.equal(select(factory,tracks,"",cache).pending,undefined);
  assert.equal(timers.size,0);
});

test("playback deadlines are absolute and account for playback speed",()=>{
  const factory=load([]);
  assert.equal(factory.playbackDeadlineAt(10,4,2,1000),4000,"six media seconds at 2x are three wall-clock seconds");
  assert.equal(factory.playbackDeadlineAt(4,10,2,1000),1000,"an overdue segment keeps the entry timestamp");
});
