"use strict";
// Shared download core. BTR Desktop keeps an identical copy as test/shared.test.cjs.
const {test}=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const SOURCE=fs.existsSync(path.join(__dirname,"../shared/range-core.js"))?path.join(__dirname,"../shared"):path.join(__dirname,"../src");
function load(){
  const context=vm.createContext({URL,AbortController,DOMException,Response,ReadableStream,Headers,Uint8Array,Promise,setTimeout,clearTimeout,performance,console});
  context.globalThis=context;
  // The resolver's short failure back-off uses Date.now. Tests move this clock forward.
  context.__now=1e12;
  vm.runInContext("Date.now=()=>globalThis.__now;",context);
  for(const file of ["range-core.js","cdn-resolver.js","idm-downloader.js"])vm.runInContext(fs.readFileSync(path.join(SOURCE,file),"utf8"),context,{filename:file});
  return {core:context.__BILI_RANGE_CORE__,cdn:context.__BILI_CDN_RESOLVER_FACTORY__,idm:context.__BILI_IDM_DOWNLOADER_FACTORY__,advance:ms=>{context.__now+=ms;}};
}
const mediaUrl=host=>`https://${host}/upgcxcode/00/00/1/1-1-30080.m4s?deadline=1&os=x`;
const dead=Object.assign(new Error("Range 校验失败：HTTP 503"),{name:"Error"});
const aborted=new DOMException("并发副本已取消","AbortError");

test("new defaults: mainland CDN, 8 threads, error notices off, live off, episodes on",()=>{
  const {core}=load();
  const defaults=core.normalizeSettings({});
  assert.equal(defaults.mode,"mainland");assert.equal(defaults.concurrency,8);assert.equal("errorNotices" in defaults,false);assert.equal("debugNotices" in defaults,false);
  const chosen=core.normalizeSettings({mode:"overseas",concurrency:32,debugNotices:true,errorNotices:true});
  assert.equal(chosen.mode,"overseas");assert.equal(chosen.concurrency,32);assert.equal("debugNotices" in chosen,false);assert.equal("errorNotices" in chosen,false);
  assert.equal(core.normalizeSettings({concurrency:7}).concurrency,8);
  assert.equal(defaults.theme,"auto");
  for(const theme of ["auto","light","dark"]) assert.equal(core.normalizeSettings({theme}).theme,theme);
  for(const theme of ["invalid",null,{},1]) assert.equal(core.normalizeSettings({theme}).theme,"auto");
  assert.equal(defaults.liveEnabled,false);assert.equal(core.normalizeSettings({liveEnabled:true}).liveEnabled,true);
  assert.equal(defaults.episodeEnabled,true);assert.equal(core.normalizeSettings({episodeEnabled:false}).episodeEnabled,false);
});

test("a node is banned after two failures that delivered 0 bytes, and only for the current video",()=>{
  const {cdn}=load();
  const banned=[];
  const bans=cdn.createBanList({onBan:host=>banned.push(host)});
  const hw=mediaUrl("upos-sz-mirrorhw.bilivideo.com");
  assert.equal(bans.record(hw,0,aborted),false,"a cancelled hedge copy is not a failure");
  assert.equal(bans.record(hw,4096,dead),false,"a transfer that sent data before stalling is not a dead node");
  assert.equal(bans.record(hw,0,dead),false);assert.equal(bans.allows(hw),true);
  // A different signed URL on the same node counts toward the same node.
  assert.equal(bans.record(hw.replace("30080","30280"),0,dead),true);
  assert.equal(bans.allows(hw),false);assert.deepEqual(Array.from(banned),["upos-sz-mirrorhw.bilivideo.com"]);
  assert.equal(bans.record(hw,0,dead),false,"a banned node is reported once");
  assert.deepEqual(Array.from(bans.hosts()),["upos-sz-mirrorhw.bilivideo.com"]);
  bans.reset();
  assert.equal(bans.allows(hw),true);assert.deepEqual(Array.from(bans.hosts()),[]);
  assert.equal(bans.record(hw,0,dead),false,"strikes start again for the next video");
});

test("resolvers skip banned nodes but never end up with no address",()=>{
  const {cdn}=load();
  const bans=cdn.createBanList();
  const resolver=cdn.createResolver({baseUrl:mediaUrl("upos-sz-mirrorali.bilivideo.com")},()=> "mainland",bans);
  const hostsOf=list=>Array.from(list,url=>new URL(url).hostname);
  assert.equal(resolver.urls().length,cdn.MAINLAND_HOSTS.length);
  resolver.failure(mediaUrl("upos-sz-mirrorhw.bilivideo.com"),dead,0);
  assert.equal(resolver.urls().length,cdn.MAINLAND_HOSTS.length,"one strike does not ban");
  resolver.failure(mediaUrl("upos-sz-mirrorhw.bilivideo.com"),dead,0);
  for(const list of [resolver.urls(),resolver.ordered(0),resolver.rangeCandidates(),resolver.rescueCandidates(),resolver.startupCandidates()]){
    assert.ok(!hostsOf(list).includes("upos-sz-mirrorhw.bilivideo.com"));assert.ok(list.length>0);
  }
  assert.equal(resolver.allows(mediaUrl("upos-sz-mirrorhw.bilivideo.com")),false);
  assert.equal(Array.from(resolver.status()).find(item=>item.host==="upos-sz-mirrorhw.bilivideo.com").state,"banned");
  // Another resolver of the same video (audio track, other quality) shares the list.
  const audio=cdn.createResolver({baseUrl:mediaUrl("upos-sz-mirrorbos.bilivideo.com")},()=> "mainland",bans);
  assert.ok(!hostsOf(audio.urls()).includes("upos-sz-mirrorhw.bilivideo.com"));
  for(const host of cdn.MAINLAND_HOSTS){bans.record(mediaUrl(host),0,dead);bans.record(mediaUrl(host),0,dead);}
  assert.equal(resolver.urls().length,cdn.MAINLAND_HOSTS.length,"with every node banned the original list is used again");
  assert.ok(resolver.startupCandidates().length>0);
  // Without a ban list the resolver keeps its old behaviour.
  const plain=cdn.createResolver({baseUrl:mediaUrl("upos-sz-mirrorali.bilivideo.com")},()=> "mainland");
  plain.failure(mediaUrl("upos-sz-mirrorhw.bilivideo.com"),dead,0);plain.failure(mediaUrl("upos-sz-mirrorhw.bilivideo.com"),dead,0);
  assert.equal(plain.allows(mediaUrl("upos-sz-mirrorhw.bilivideo.com")),true);
});

test("the downloader reports received bytes, bans a silent node and stops using it",{timeout:60000},async()=>{
  const {cdn,idm,advance}=load();
  const DEAD="upos-sz-mirrorhw.bilivideo.com",PARTIAL="upos-sz-mirrorbos.bilivideo.com";
  const requests=new Map(),banned=[];
  const count=host=>requests.get(host)||0;
  const nativeFetch=async(url,init)=>{
    const host=new URL(url).hostname;requests.set(host,count(host)+1);
    const [,start,end]=/bytes=(\d+)-(\d+)/.exec(init.headers.Range).map(Number);
    const headers={"Content-Range":`bytes ${start}-${end}/8388608`};
    if(host===DEAD)return new Response("",{status:503});
    if(host===PARTIAL){
      // Sends a little data, then the connection breaks: slow, not dead.
      let sent=false;
      const body=new ReadableStream({pull(controller){if(sent)controller.error(new Error("连接中断"));else{sent=true;controller.enqueue(new Uint8Array(1024));}}});
      return new Response(body,{status:206,headers});
    }
    const bytes=new Uint8Array(end-start+1);for(let i=0;i<bytes.length;i++)bytes[i]=(start+i)%251;
    return new Response(bytes,{status:206,headers});
  };
  const transfers=[];
  const downloader=idm.createDownloader({getSettings:()=>({concurrency:8}),nativeFetch,onTransfer:event=>{transfers.push(event);return transfers.length;}});
  const bans=cdn.createBanList({onBan:host=>banned.push(host)});
  const resolver=cdn.createResolver({baseUrl:mediaUrl("upos-sz-mirrorali.bilivideo.com")},()=> "mainland",bans);
  const range={start:0,end:1024*1024-1,length:1024*1024};
  const download=async()=>{const result=await downloader.downloadRange(range,resolver,{parallel:true,kind:"video"});assert.equal(result.bytes.length,range.length);assert.ok(result.bytes.every((value,i)=>value===i%251));};
  // Each round starts after the short back-off, as when a user keeps watching. The rounds
  // continue past the ban: the exploration slot only reaches the partial node now and then.
  for(let round=0;round<6;round++){await download();advance(61000);}
  assert.deepEqual(Array.from(banned),[DEAD]);
  // Parallel pieces may already be waiting on the node when the second empty reply arrives.
  assert.ok(count(DEAD)>=2,"banned only after two empty replies");
  assert.ok(count(PARTIAL)>=2,"the partial node was tried");
  assert.equal(bans.allows(mediaUrl(PARTIAL)),true,"a node that sent data is not banned");
  const before=count(DEAD);
  for(let round=0;round<3;round++){await download();advance(61000);}
  assert.equal(count(DEAD),before,"a banned node gets no new requests in this video");
  assert.ok(transfers.some(event=>event.phase==="error"));
  bans.reset();
  assert.equal(resolver.allows(mediaUrl(DEAD)),true);
});

test("a silent primary rescued by a second node rests across tracks without being banned", { timeout: 10000 }, async () => {
  const {cdn, idm, advance} = load();
  const a = "upos-sz-mirrorhw.bilivideo.com", b = "upos-sz-mirrorali.bilivideo.com";
  const bans = cdn.createBanList();
  const track = (url, hosts = [a, b]) => cdn.createResolver({baseUrl: url}, () => "custom", bans, () => hosts);
  const video = track(mediaUrl(a)), audio = track(mediaUrl(a).replace("30080", "30280"));
  const hosts = resolver => Array.from(resolver.rangeCandidates(), url => new URL(url).hostname);
  const calls = [];
  const downloader = idm.createDownloader({
    getSettings: () => ({concurrency: 8}),
    nativeFetch: (url, {signal}) => {
      const host = new URL(url).hostname;
      calls.push(host);
      if (host === a) return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), {once: true}));
      return Promise.resolve(new Response(new Uint8Array(1024), {status: 206, headers: {"Content-Range": "bytes 0-1023/4096"}}));
    }
  });
  const download = resolver => downloader.downloadRange({start: 0, end: 1023, length: 1024}, resolver,
    {parallel: true, kind: "video", deadlineMs: 3000});
  await download(video);
  assert.deepEqual(calls, [a, b]);
  assert.deepEqual(hosts(audio), [b]);
  assert.deepEqual(hosts(video), [b]);
  assert.deepEqual(Array.from(bans.hosts()), []);
  assert.deepEqual(hosts(track(mediaUrl(a), [a])), [a], "the only route still works");
  await download(video);
  assert.deepEqual(calls, [a, b, b]);
  advance(15001);
  assert.ok(hosts(audio).includes(a));
});

test("a successful transfer or a video change ends a silent node's rest", () => {
  const {cdn} = load();
  const a = "upos-sz-mirrorhw.bilivideo.com", b = "upos-sz-mirrorali.bilivideo.com";
  const bans = cdn.createBanList();
  const resolver = cdn.createResolver({baseUrl: mediaUrl(a)}, () => "custom", bans, () => [a, b]);
  const available = () => resolver.rangeCandidates().includes(mediaUrl(a));
  resolver.deferSilent(mediaUrl(a), mediaUrl(a) + "&other=1");
  assert.ok(available(), "two addresses on the same node");
  resolver.deferSilent(mediaUrl(a), mediaUrl(b));
  assert.ok(!available());
  resolver.success(mediaUrl(a), 0);
  assert.ok(available());
  resolver.deferSilent(mediaUrl(a), mediaUrl(b));
  assert.ok(!available());
  bans.reset();
  assert.ok(available());
});

test("a different quality can still use a resting node when its preferred address fails", async () => {
  const {cdn, idm} = load();
  const a = "upos-sz-mirrorhw.bilivideo.com", b = "upos-sz-mirrorali.bilivideo.com";
  const bans = cdn.createBanList();
  const track = (id, list) => cdn.createResolver({baseUrl: mediaUrl(a).replace("30080", id)}, () => "custom", list, () => [a, b]);
  const original = track("30080", bans), lower = track("30016", bans);
  original.deferSilent(mediaUrl(a), mediaUrl(b));
  assert.equal(lower.rangeCandidates().length, 1);
  assert.equal(track("30016", null).rangeCandidates().length, 2, "an independent player keeps both nodes");
  const calls = [];
  const downloader = idm.createDownloader({
    getSettings: () => ({concurrency: 8}),
    nativeFetch: async url => {
      const host = new URL(url).hostname;
      calls.push(host);
      if (host === b) return new Response("", {status: 403});
      return new Response(new Uint8Array(1024), {status: 206, headers: {"Content-Range": "bytes 0-1023/4096"}});
    }
  });
  await downloader.downloadRange({start: 0, end: 1023, length: 1024}, lower, {kind: "video", deadlineMs: 3000});
  assert.deepEqual(calls, [b, a]);
  assert.ok(original.rangeCandidates().includes(mediaUrl(a)), "the successful fallback clears the rest");
});

test("startup probes and a primary that sent data do not put a node to rest", {timeout: 10000}, async () => {
  for (const probe of [true, false]) {
    const {cdn, idm} = load();
    const a = "upos-sz-mirrorhw.bilivideo.com", b = "upos-sz-mirrorali.bilivideo.com";
    const resolver = cdn.createResolver({baseUrl: mediaUrl(a)}, () => "custom", cdn.createBanList(), () => [a, b]);
    const calls = [];
    const downloader = idm.createDownloader({
      getSettings: () => ({concurrency: 8}),
      nativeFetch: async url => {
        const host = new URL(url).hostname;
        calls.push(host);
        const body = host === a ? new ReadableStream({
          start(controller) { if (!probe) controller.enqueue(new Uint8Array(128)); }
        }) : new Uint8Array(1024);
        return new Response(body, {status: 206, headers: {"Content-Range": "bytes 0-1023/4096"}});
      }
    });
    await downloader.downloadRange({start: 0, end: 1023, length: 1024}, resolver,
      {startup: probe, onOrderedChunk: async () => {}, kind: "video", deadlineMs: 3000});
    assert.deepEqual(calls, [a, b]);
    assert.ok(resolver.rangeCandidates().includes(mediaUrl(a)));
  }
});

const AKAMAI="upos-hz-mirrorakam.akamaized.net";
const akamaiUrl=os=>`https://${AKAMAI}/upgcxcode/00/00/1/1-1-30080.m4s?deadline=1&os=${os}`;
const refused=Object.assign(new Error("Range 校验失败：HTTP 403"),{status:403});

test("akamaized.net addresses are host-swapped only when Bilibili hands out nothing else",()=>{
  const {cdn}=load();
  const hostsOf=list=>Array.from(new Set(Array.from(list,url=>new URL(url).hostname)));
  const akamaiOnly={baseUrl:akamaiUrl("cosovbv"),backupUrl:[akamaiUrl("akam")]};
  const mainland=cdn.representationUrls(akamaiOnly,"mainland");
  assert.equal(mainland.length,cdn.MAINLAND_HOSTS.length*2,"two addresses on each mainland node");
  assert.deepEqual(hostsOf(mainland),Array.from(cdn.MAINLAND_HOSTS));
  // Node-major order: the first requests already cover both addresses.
  assert.deepEqual(Array.from(mainland.slice(0,2),url=>new URL(url).searchParams.get("os")),["cosovbv","akam"]);
  const overseas=cdn.representationUrls(akamaiOnly,"overseas");
  assert.deepEqual(Array.from(overseas.slice(0,2)),[akamaiUrl("cosovbv"),akamaiUrl("akam")],"the originals stay first in overseas mode");
  assert.deepEqual(hostsOf(overseas),[AKAMAI,...cdn.OVERSEAS_HOSTS]);
  // With an ordinary address present nothing changes: it is the only donor.
  const mixed={baseUrl:akamaiUrl("akam"),backupUrl:[mediaUrl("upos-sz-mirrorcosov.bilivideo.com")]};
  const mixedMainland=cdn.representationUrls(mixed,"mainland");
  assert.equal(mixedMainland.length,cdn.MAINLAND_HOSTS.length);
  assert.ok(mixedMainland.every(url=>new URL(url).searchParams.get("os")==="x"));
  assert.equal(cdn.swapOrdinaryHost(akamaiUrl("akam"),"upos-sz-mirrorali.bilivideo.com"),null);
  // A peer CDN's port must not follow the address to another node.
  assert.equal(new URL(cdn.swapOrdinaryHost("https://xy1x2x3x4xy.mcdn.bilivideo.cn:4483/upgcxcode/a/b.m4s?e=1","upos-sz-mirrorali.bilivideo.com")).port,"");
});

const RELAY_FILE="/upgcxcode/00/00/1/1-1-30080.m4s";
const relayUrl=`https://xy1x2x3x4xy.mcdn.bilivideo.cn:8082/v1/resource${RELAY_FILE}?e=1&os=mcdn&upsig=r`;
const edgeUrl=`https://ccf958o.edge.mountaintoys.cn:4483/v1/resource${RELAY_FILE}?e=1&os=mcdn&upsig=e`;

test("a relay address is never moved to the ordinary nodes (#47)",()=>{
  const {cdn}=load();
  assert.equal(cdn.isRelayUrl(relayUrl),true);assert.equal(cdn.isRelayUrl(edgeUrl),true);
  assert.equal(cdn.isRelayUrl(mediaUrl("upos-sz-estgoss.bilivideo.com")),false);assert.equal(cdn.isRelayUrl(akamaiUrl("akam")),false);
  // The ordinary backup donates its address, wherever the relays were listed.
  const mixed=cdn.representationUrls({baseUrl:relayUrl,backupUrl:[edgeUrl,mediaUrl("upos-sz-estgoss.bilivideo.com")]},"mainland");
  assert.equal(mixed.length,cdn.MAINLAND_HOSTS.length);
  assert.ok(mixed.every(url=>!cdn.isRelayUrl(url)),"no relay address on an ordinary node");
  // With nothing but relays, the relays themselves are used, in every mode.
  for(const mode of ["mainland","overseas"]){
    assert.deepEqual(Array.from(cdn.representationUrls({baseUrl:relayUrl,backupUrl:[edgeUrl]},mode)),[relayUrl,edgeUrl]);
  }
  assert.deepEqual(Array.from(cdn.representationUrls({baseUrl:relayUrl,backupUrl:[edgeUrl]},"custom",["upos-sz-mirrorali.bilivideo.com"])),[relayUrl,edgeUrl]);
});

test("a track handed out only through relays downloads instead of ending the video (#47)",{timeout:60000},async()=>{
  const {cdn,idm}=load();
  let refusedCount=0;
  const nativeFetch=async(url,init)=>{
    const parsed=new URL(url);
    if(parsed.hostname.includes(".mcdn."))return new Response("",{status:502});
    if(!parsed.hostname.endsWith("mountaintoys.cn")&&parsed.pathname.startsWith("/v1/resource/")){refusedCount+=1;return new Response("",{status:403});}
    const [,start,end]=/bytes=(\d+)-(\d+)/.exec(init.headers.Range).map(Number);
    return new Response(new Uint8Array(end-start+1),{status:206,headers:{"Content-Range":`bytes ${start}-${end}/8388608`}});
  };
  const downloader=idm.createDownloader({getSettings:()=>({concurrency:8,mode:"mainland"}),nativeFetch});
  const resolver=cdn.createResolver({baseUrl:relayUrl,backupUrl:[edgeUrl]},()=> "mainland",cdn.createBanList());
  const range={start:0,end:1024*1024-1,length:1024*1024};
  assert.equal((await downloader.downloadRange(range,resolver,{parallel:true,kind:"audio"})).bytes.length,range.length);
  assert.equal(refusedCount,0,"no relay address was asked of an ordinary node");
});

test("a refused address is dropped instead of the nodes it was tried on",()=>{
  const {cdn}=load();
  const banned=[];
  const bans=cdn.createBanList({onBan:(host,_count,_error,kind)=>banned.push(kind)});
  const at=(host,os)=>akamaiUrl(os).replace(AKAMAI,host);
  // Refused before anything has delivered: nobody is blamed yet.
  bans.record(akamaiUrl("cosovbv"),0,refused);bans.record(akamaiUrl("cosovbv"),0,refused);
  assert.equal(bans.allows(akamaiUrl("cosovbv")),true);assert.deepEqual(banned,[]);
  // The same node serves the other address, so the refused address is at fault.
  bans.success(akamaiUrl("akam"));
  assert.equal(bans.allowsAddress(akamaiUrl("cosovbv")),false);
  assert.equal(bans.allows(at("upos-sz-mirrorali.bilivideo.com","cosovbv")),false,"the address is dropped on every node");
  assert.equal(bans.allows(akamaiUrl("akam")),true);assert.deepEqual(Array.from(bans.hosts()),[]);assert.deepEqual(banned,["address"]);
  // A node that refuses an address other nodes serve is at fault itself.
  const lacking="upos-sz-mirrorbos.bilivideo.com";
  bans.record(at(lacking,"akam"),0,refused);assert.equal(bans.allows(at(lacking,"akam")),true);
  bans.record(at(lacking,"akam"),0,refused);
  assert.equal(bans.allowsNode(at(lacking,"akam")),false);assert.equal(bans.allowsAddress(at(lacking,"akam")),true);
  assert.deepEqual(Array.from(bans.hosts()),[lacking]);assert.deepEqual(banned,["address","node"]);
  bans.reset();
  assert.equal(bans.allows(akamaiUrl("cosovbv")),true);assert.equal(bans.allows(at(lacking,"akam")),true);
});

test("a node that delivers one address keeps being used after refusing another that other nodes serve",()=>{
  const {cdn}=load();
  const banned=[];
  const bans=cdn.createBanList({onBan:(host,_count,_error,kind)=>banned.push(kind)});
  const mirror="upos-sz-mirroraliov.bilivideo.com";
  const at=(host,os)=>akamaiUrl(os).replace(AKAMAI,host);
  // The mirror serves both addresses, akamaized.net only one of them.
  bans.success(at(mirror,"cosovbv"));bans.success(at(mirror,"akam"));bans.success(akamaiUrl("akam"));
  bans.record(akamaiUrl("cosovbv"),0,refused);bans.record(akamaiUrl("cosovbv"),0,refused);
  assert.equal(bans.allows(akamaiUrl("cosovbv")),false,"that address is not asked of that node again");
  assert.equal(bans.allows(akamaiUrl("akam")),true,"the node keeps its working address");
  assert.equal(bans.allows(at(mirror,"cosovbv")),true,"the address stays in use where it works");
  assert.deepEqual(Array.from(bans.hosts()),[]);assert.deepEqual(banned,["address"]);
  const resolver=cdn.createResolver({baseUrl:akamaiUrl("cosovbv"),backupUrl:[akamaiUrl("akam")]},()=> "overseas",bans);
  assert.ok(Array.from(resolver.urls()).includes(akamaiUrl("akam")));assert.ok(!Array.from(resolver.urls()).includes(akamaiUrl("cosovbv")));
  assert.ok(Array.from(resolver.status()).every(item=>item.state!=="banned"));
});

test("an akamaized.net-only video downloads in mainland mode and stops asking for the refused address",{timeout:60000},async()=>{
  const {cdn,idm}=load();
  const asked={cosovbv:0,akam:0};
  const nativeFetch=async(url,init)=>{
    const os=new URL(url).searchParams.get("os");asked[os]+=1;
    if(os==="cosovbv")return new Response("",{status:403});
    const [,start,end]=/bytes=(\d+)-(\d+)/.exec(init.headers.Range).map(Number);
    return new Response(new Uint8Array(end-start+1),{status:206,headers:{"Content-Range":`bytes ${start}-${end}/8388608`}});
  };
  const downloader=idm.createDownloader({getSettings:()=>({concurrency:8,mode:"mainland"}),nativeFetch});
  const bans=cdn.createBanList();
  const resolver=cdn.createResolver({baseUrl:akamaiUrl("cosovbv"),backupUrl:[akamaiUrl("akam")]},()=> "mainland",bans);
  const meta=await downloader.downloadRange({start:0,end:999,length:1000},resolver,{parallel:false,kind:"meta"});
  assert.equal(meta.bytes.length,1000);
  const range={start:1000,end:1000+1024*1024-1,length:1024*1024};
  assert.equal((await downloader.downloadRange(range,resolver,{parallel:true,kind:"video"})).bytes.length,range.length);
  assert.equal(bans.allowsAddress(akamaiUrl("cosovbv")),false);assert.deepEqual(Array.from(bans.hosts()),[],"no node is banned for the refused address");
  const before=asked.cosovbv;
  await downloader.downloadRange(range,resolver,{parallel:true,kind:"video"});
  assert.equal(asked.cosovbv,before,"the refused address gets no new requests");
  assert.ok(Array.from(resolver.status()).every(item=>item.state!=="banned"));
});

test("a piece with a single address survives failed replies instead of ending the video",{timeout:60000},async()=>{
  const {idm}=load();
  const only=mediaUrl("upos-sz-mirrorali.bilivideo.com");
  let requests=0;
  const nativeFetch=async(_url,init)=>{
    requests+=1;
    if(requests<=2)return new Response("",{status:503});
    const [,start,end]=/bytes=(\d+)-(\d+)/.exec(init.headers.Range).map(Number);
    return new Response(new Uint8Array(end-start+1),{status:206,headers:{"Content-Range":`bytes ${start}-${end}/8388608`}});
  };
  const resolver={urls:()=>[only],ordered:()=>[only],rescueCandidates:()=>[only],rangeCandidates:()=>[only],allows:()=>true,success(){},failure(){}};
  const downloader=idm.createDownloader({getSettings:()=>({concurrency:4}),nativeFetch});
  const range={start:0,end:32767,length:32768};
  const result=await downloader.downloadRange(range,resolver,{parallel:true,kind:"video"});
  assert.equal(result.bytes.length,range.length);assert.equal(requests,3);
});

test("the custom CDN mode uses only the servers picked in the settings, and only Bilibili's",()=>{
  const {core,cdn}=load();
  assert.equal(core.normalizeCdnHost(" https://CN-GDFS-CT-01-01.bilivideo.com:4483/x?y=1 "),"cn-gdfs-ct-01-01.bilivideo.com");
  for(const bad of ["example.com","bilivideo.com.example.net","https://1.2.3.4/","upos sz.bilivideo.com",""])assert.equal(core.normalizeCdnHost(bad),"",bad);
  const settings=core.normalizeSettings({mode:"custom",customHosts:["upos-sz-mirrorcos.bilivideo.com","example.com","UPOS-SZ-MIRRORCOS.bilivideo.com","cn-gdfs-ct-01-01.bilivideo.com"]});
  assert.equal(settings.mode,"custom");
  assert.deepEqual(Array.from(settings.customHosts),["upos-sz-mirrorcos.bilivideo.com","cn-gdfs-ct-01-01.bilivideo.com"]);
  assert.equal(core.normalizeSettings({mode:"somewhere"}).mode,"mainland");
  // The takeover mode: full replaces the playback core, compat only downloads for it.
  assert.equal(core.normalizeSettings({}).takeover,"full");assert.equal(core.normalizeSettings({takeover:"compat"}).takeover,"compat");assert.equal(core.normalizeSettings({takeover:"a"}).takeover,"full");
  const hostsOf=list=>Array.from(list,url=>new URL(url).hostname);
  let hosts=Array.from(settings.customHosts);
  const resolver=cdn.createResolver({baseUrl:mediaUrl("upos-sz-mirrorali.bilivideo.com")},()=>"custom",null,()=>hosts);
  assert.deepEqual(hostsOf(resolver.urls()),["upos-sz-mirrorcos.bilivideo.com","cn-gdfs-ct-01-01.bilivideo.com"]);
  // The first request of a video does not race Bilibili's own address either.
  assert.deepEqual(hostsOf(resolver.startupCandidates()),["upos-sz-mirrorcos.bilivideo.com","cn-gdfs-ct-01-01.bilivideo.com"]);
  // An address Bilibili handed out on one of the picked servers is kept as it is.
  const own=cdn.createResolver({baseUrl:mediaUrl("upos-sz-mirrorcos.bilivideo.com")},()=>"custom",null,()=>hosts);
  assert.deepEqual(hostsOf(own.urls()),["upos-sz-mirrorcos.bilivideo.com","cn-gdfs-ct-01-01.bilivideo.com"]);
  // With nothing picked the mainland nodes are used, and a change applies at once.
  hosts=[];
  assert.deepEqual(hostsOf(resolver.urls()),Array.from(cdn.MAINLAND_HOSTS));
  assert.equal(hostsOf(resolver.startupCandidates())[0],"upos-sz-mirrorali.bilivideo.com");
  hosts=["upos-sz-mirrorbos.bilivideo.com"];
  assert.deepEqual(hostsOf(resolver.urls()),["upos-sz-mirrorbos.bilivideo.com"]);
});

test("range cache: answers only what it holds whole, and holds overlapping bytes once",()=>{
  const {core}=load();
  const cache=core.createRangeCache(1000);
  const bytes=(from,to)=>Uint8Array.from({length:to-from+1},(_,i)=>(from+i)&255);
  const same=(got,from,to)=>got&&got.bytes.length===to-from+1&&got.bytes.every((value,i)=>value===((from+i)&255));
  assert.equal(cache.get("a.m4s",0,9),null);
  cache.put("a.m4s",100,bytes(100,199),5000);
  assert.ok(same(cache.get("a.m4s",100,199),100,199));
  assert.ok(same(cache.get("a.m4s",120,150),120,150));
  assert.equal(cache.get("a.m4s",100,200),null);
  assert.equal(cache.get("a.m4s",99,150),null);
  assert.equal(cache.get("b.m4s",100,199),null);
  assert.equal(cache.get("a.m4s",100,199).total,5000);
  // 100-199 and then 150-249: the second only adds 200-249.
  cache.put("a.m4s",150,bytes(150,249),5000);
  assert.equal(cache.size,150);
  assert.ok(same(cache.get("a.m4s",100,249),100,249));
  // A gap in the middle: not answered until it is filled.
  cache.put("a.m4s",300,bytes(300,399),5000);
  assert.equal(cache.get("a.m4s",200,350),null);
  cache.put("a.m4s",240,bytes(240,309),5000);
  assert.equal(cache.size,300);
  assert.ok(same(cache.get("a.m4s",100,399),100,399));
});

test("range cache: copies in and out, drops a file of another length, and the least used first",()=>{
  const {core}=load();
  const cache=core.createRangeCache(300);
  const source=new Uint8Array(100).fill(7);
  cache.put("a.m4s",0,source,1000);
  source.fill(0);
  const first=cache.get("a.m4s",0,99);
  assert.ok(first.bytes.every((value)=>value===7));
  first.bytes.fill(1);
  assert.ok(cache.get("a.m4s",0,99).bytes.every((value)=>value===7));
  // The response's buffer is the range itself, not a view of something larger.
  assert.equal(cache.get("a.m4s",10,19).bytes.buffer.byteLength,10);
  // The same name with another length is another file.
  cache.put("a.m4s",0,new Uint8Array(100).fill(9),2000);
  assert.equal(cache.size,100);
  assert.equal(cache.get("a.m4s",0,99).total,2000);
  // Ranges beyond the file, empty ones and ones bigger than the limit are not kept.
  cache.put("b.m4s",950,new Uint8Array(100),1000);
  cache.put("c.m4s",0,new Uint8Array(0),1000);
  cache.put("d.m4s",0,new Uint8Array(301),1000);
  assert.equal(cache.size,100);
  // Past the limit, the ranges used least recently go first.
  cache.put("b.m4s",0,new Uint8Array(100),1000);
  cache.put("c.m4s",0,new Uint8Array(100),1000);
  assert.ok(cache.get("a.m4s",0,99));
  cache.put("d.m4s",0,new Uint8Array(100),1000);
  assert.equal(cache.size,300);
  assert.equal(cache.get("b.m4s",0,99),null);
  assert.ok(cache.get("a.m4s",0,99)&&cache.get("c.m4s",0,99)&&cache.get("d.m4s",0,99));
  cache.clear();
  assert.equal(cache.size,0);
  assert.equal(cache.get("a.m4s",0,99),null);
});

test("range cache: a partial miss leaves eviction order intact across files",()=>{
  const cache=load().core.createRangeCache(10);
  cache.put("a",2,Uint8Array.of(2,3),20);
  cache.put("b",0,Uint8Array.of(8,9),20);
  cache.put("a",6,Uint8Array.of(6,7),20);
  assert.equal(cache.get("a",2,7),null);
  // Fill two gaps without replacing the bytes already cached.
  cache.put("a",0,Uint8Array.of(0,1,0,0,4,5,0,0),20);
  cache.put("c",0,new Uint8Array(4),20);
  assert.equal(cache.size,10);
  assert.equal(cache.get("a",2,3),null);
  assert.equal(cache.get("b",0,1),null);
  assert.deepEqual(cache.get("a",4,7).bytes,Uint8Array.of(4,5,6,7));
  cache.put("a",2,Uint8Array.of(2,3),20);
  assert.equal(cache.get("a",0,1),null);
  assert.deepEqual(cache.get("a",2,7).bytes,Uint8Array.of(2,3,4,5,6,7));
});
