import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {runInNewContext} from 'node:vm';
import {encodePairing,decodePairing} from '../extension/src/pairing';
import {LocalRoom} from '../extension/src/room';
const person=(name:string)=>({id:crypto.randomUUID(),name,status:'ready' as const});
test('pairing codes validate type, expiry and corruption; room deduplicates equal-right commands',()=>{
 const offer={v:1 as const,kind:'offer' as const,pair:crypto.randomUUID(),expires:Date.now()+60000,sdp:'example'};
 assert.deepEqual(decodePairing(encodePairing(offer),'offer'),offer);
 assert.throws(()=>decodePairing(encodePairing(offer),'answer'));
 assert.throws(()=>decodePairing(encodePairing({...offer,expires:Date.now()-11*60000})));
 assert.deepEqual(decodePairing(encodePairing({...offer,expires:Date.now()-60000})).kind,'offer');
 assert.throws(()=>decodePairing(encodePairing({...offer,expires:Date.now()+45*60000})));
 assert.throws(()=>decodePairing('tvissn-p2p:bad'));
 const a=person('A'),b=person('B'),room=new LocalRoom(a);
 const load={type:'loadExternal',commandId:crypto.randomUUID(),url:'https://example.com/watch'};
 room.apply(load,b);room.apply(load,b);assert.equal(room.playback.mediaRevision,1);
 room.apply({type:'play',commandId:crypto.randomUUID(),mediaRevision:1},a);
 room.apply({type:'seek',commandId:crypto.randomUUID(),mediaRevision:1,position:50},b);
 assert.equal(room.playback.position,50);assert.equal(room.playback.updatedBy,'B');
 assert.throws(()=>room.apply({type:'seek',commandId:crypto.randomUUID(),mediaRevision:0,position:0},a));
});
// Exercise both complete offscreen runtimes with an in-memory RTC transport, including the Chrome RPC boundary.
test('two offscreen peers exchange codes, commands and snapshots independently of popup; disconnect fails closed',async()=>{
 class Channel {
  label='tvissn-v1';readyState='connecting';bufferedAmount=0;other!:Channel;
  onopen:any;onmessage:any;onclose:any;onerror:any;
  send(data:string){queueMicrotask(()=>this.other.onmessage?.({data}));}
  close(){if(this.readyState==='closed')return;this.readyState='closed';queueMicrotask(()=>this.onclose?.());if(this.other&&this.other.readyState!=='closed')this.other.close();}
 }
 const pcs=new Map<string,PC>();
 class PC {
  id=crypto.randomUUID();localDescription:any;remote:any;iceGatheringState='complete';connectionState='new';ondatachannel:any;onconnectionstatechange:any;channel?:Channel;
  constructor(){pcs.set(this.id,this);}
  createDataChannel(){return this.channel=new Channel();}
  async createOffer(){return {type:'offer',sdp:this.id};}
  async createAnswer(){return {type:'answer',sdp:this.id};}
  async setLocalDescription(d:any){this.localDescription=d;}
  async setRemoteDescription(d:any){this.remote=d;if(d.type==='answer'){
   const other=pcs.get(d.sdp)!;const ch=new Channel();other.channel=ch;this.channel!.other=ch;ch.other=this.channel!;
   other.ondatachannel({channel:ch});setTimeout(()=>{this.channel!.readyState=ch.readyState='open';this.channel!.onopen?.();ch.onopen?.();},0);
  }}
  close(){this.channel?.close();this.connectionState='closed';}
 }
 const bundle=(await build({entryPoints:['extension/src/offscreen.ts'],bundle:true,format:'iife',write:false,platform:'browser'})).outputFiles[0].text;
 const timers:any[]=[];
 // In-memory ntfy: POST appends to a topic, GET /json streams its history and then live messages.
 const topics=new Map<string,{list:string[],live:Set<(line:string)=>void>}>();
 const topicOf=(name:string)=>{let t=topics.get(name);if(!t)topics.set(name,t={list:[],live:new Set()});return t;};
 let posted=0;
 const fetch=async(url:string,init:any={})=>{
  const u=new URL(url);assert.equal(u.origin,'https://relay.test');
  if(init.method==='POST'){posted++;const t=topicOf(u.pathname.slice(1));const line=JSON.stringify({id:crypto.randomUUID(),event:'message',message:init.body})+'\n';t.list.push(line);for(const f of t.live)f(line);return new Response('{}');}
  const t=topicOf(u.pathname.slice(1,-5));let push:(l:string)=>void;
  const body=new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(JSON.stringify({event:'open'})+'\n'));for(const l of t.list)c.enqueue(new TextEncoder().encode(l));push=l=>c.enqueue(new TextEncoder().encode(l));t.live.add(push);init.signal?.addEventListener('abort',()=>{t.live.delete(push);try{c.error(new Error('aborted'));}catch{}});}});
  return new Response(body);
 };
 const create=()=>{
  let listener:any;let last:any;
  const chrome={runtime:{id:'test',getURL:(p:string)=>'chrome-extension://test/'+p,onMessage:{addListener:(fn:any)=>{listener=fn;}},sendMessage:async(m:any)=>{last=m.state;}}};
  runInNewContext(bundle,{chrome,RTCPeerConnection:PC,crypto,TextEncoder,TextDecoder,TextDecoderStream,ReadableStream,Response,Blob,CompressionStream,DecompressionStream,AbortController,queueMicrotask,fetch,btoa,atob,URL,console,setTimeout,clearTimeout,setInterval:(fn:any,ms:number)=>{const t=setInterval(fn,ms);timers.push(t);return t;},clearInterval});
  return {rpc:(type:string,data:any={})=>new Promise<any>((resolve,reject)=>listener({target:'peer',type,...data},{id:'test',url:'chrome-extension://test/background.js'},(r:any)=>r.ok?resolve(r.result):reject(Error(r.error)))),get state(){return last;}};
 };
 const a=create(),b=create();
 try{
  const offer=await a.rpc('CREATE',{name:'Alice'});assert.equal(offer.phase,'offer');
  const answer=await b.rpc('JOIN',{name:'Bob',code:offer.code});assert.equal(answer.phase,'answer');
  await assert.rejects(a.rpc('ANSWER',{code:encodePairing({...decodePairing(answer.code),pair:crypto.randomUUID()})}));
  await a.rpc('ANSWER',{code:answer.code});await new Promise(r=>setTimeout(r,30));
  assert.equal(a.state.connected,true);assert.equal(b.state.connected,true);assert.equal(b.state.snapshot.participants.length,2);
  await b.rpc('COMMAND',{command:{type:'loadExternal',commandId:crypto.randomUUID(),url:'https://example.com/watch'}});
  await a.rpc('COMMAND',{command:{type:'play',commandId:crypto.randomUUID(),mediaRevision:1}});
  await b.rpc('COMMAND',{command:{type:'seek',commandId:crypto.randomUUID(),mediaRevision:1,position:15}});
  await new Promise(r=>setTimeout(r,10));assert.equal(a.state.snapshot.playback.position,15);assert.equal(b.state.snapshot.playback.playing,true);
  await a.rpc('CLOSE');await new Promise(r=>setTimeout(r,10));assert.equal(b.state.connected,false);assert.equal(b.state.phase,'disconnected');assert.equal(b.state.diagnostics.reason,'channel-closed');assert.equal(b.state.diagnostics.everConnected,true);
  await assert.rejects(b.rpc('COMMAND',{command:{type:'pause',commandId:crypto.randomUUID(),mediaRevision:1}}));
 }finally{for(const timer of timers)clearInterval(timer);await a.rpc('CLOSE');await b.rpc('CLOSE');}
});

// ---------- room mode through a fake in-memory Trystero ----------
// The real ./trystero module is swapped for one that talks to a hub shared by every runtime in the test.
const fakeSignal={name:'fake-trystero',setup(b:any){b.onResolve({filter:/[\\/]trystero$|^\.\/trystero$/},()=>({path:'fake-trystero',namespace:'fake'}));
 b.onLoad({filter:/.*/,namespace:'fake'},()=>({contents:'export function joinSignalRoom(secret,net,on){return globalThis.__signal.join(secret,net,on);}',loader:'js'}));}};
let roomBundle:Promise<string>|undefined;
const getRoomBundle=()=>roomBundle??=build({entryPoints:['extension/src/offscreen.ts'],bundle:true,format:'iife',write:false,platform:'browser',plugins:[fakeSignal]}).then(r=>r.outputFiles[0].text);
function makeHub(){
 type Member={id:string,on:any,secret:string};
 const rooms=new Map<string,Map<string,Member>>(),log:{secret:string,net:any}[]=[];
 const later=(fn:()=>void)=>setTimeout(fn,1);
 const hub={
  log,
  join(secret:string,net:any,on:any){
   log.push({secret,net});
   const members=rooms.get(secret)??new Map<string,Member>();rooms.set(secret,members);
   const me={id:crypto.randomUUID(),on,secret};
   for(const other of members.values())later(()=>{other.on.join(me.id);on.join(other.id);});
   members.set(me.id,me);
   return Promise.resolve({
    send:(text:string,to:string)=>{const target=members.get(to);if(target)later(()=>target.on.message(text,me.id));},
    relays:()=>({open:1,total:net.relays.length}),
    leave:()=>{if(!members.delete(me.id))return;for(const other of members.values())later(()=>other.on.leave(me.id));},
   });
  },
  // A network blip: every pair loses the WebRTC link and Trystero then reconnects it.
  blip(){for(const members of rooms.values()){const list=[...members.values()];for(const a of list)for(const b of list)if(a!==b)a.on.leave(b.id);setTimeout(()=>{for(const a of list)for(const b of list)if(a!==b)a.on.join(b.id);},20);}},
  error(code:string){for(const members of rooms.values())for(const m of members.values())m.on.error(code,'boom');},
 };
 return hub;
}
async function roomRuntimes(count:number){
 const bundle=await getRoomBundle(),hub=makeHub(),timers:any[]=[];
 class PC {constructor(){}createDataChannel(){return {};}async createOffer(){return {type:'offer',sdp:'x'};}async setLocalDescription(){}close(){}}
 const runtime=()=>{
  let listener:any,last:any;
  const chrome={runtime:{id:'test',getURL:(p:string)=>'chrome-extension://test/'+p,onMessage:{addListener:(fn:any)=>{listener=fn;}},sendMessage:async(m:any)=>{last=m.state;}}};
  runInNewContext(bundle,{chrome,RTCPeerConnection:PC,crypto,TextEncoder,TextDecoder,AbortController,queueMicrotask,btoa,atob,URL,console,WebSocket:{OPEN:1},setTimeout,clearTimeout,setInterval:(fn:any,ms:number)=>{const t=setInterval(fn,ms);timers.push(t);return t;},clearInterval,__signal:hub});
  return {rpc:(type:string,data:any={})=>new Promise<any>((resolve,reject)=>listener({target:'peer',type,...data},{id:'test',url:'chrome-extension://test/background.js'},(r:any)=>r.ok?resolve(r.result):reject(Error(r.error)))),get state(){return last;}};
 };
 const list=Array.from({length:count},runtime);
 return {hub,list,async dispose(){for(const t of timers)clearInterval(t);for(const r of list)await r.rpc('CLOSE').catch(()=>{});}};
}
const waitFor=async(check:()=>boolean,ms=1000)=>{for(let i=0;i<ms/10&&!check();i++)await new Promise(r=>setTimeout(r,10));assert.ok(check());};
const NET={sig:'nostr',relays:['wss://relay.test'],ice:[{urls:'stun:stun.test:3478'}]};
test('room code connects both sides automatically and carries the creator server settings',async()=>{
 const {hub,list:[a,b],dispose}=await roomRuntimes(2);
 try{
  const created=await a.rpc('CREATE',{name:'Alice',net:NET});
  assert.equal(created.phase,'waiting');assert.equal(created.code,'');
  const {decodeRoom}=await import('../extension/src/net');
  const room=decodeRoom(created.invite);assert.deepEqual(room.net,NET);
  // The friend's own settings do not matter: the room code decides the servers.
  await b.rpc('JOIN',{name:'Bob',code:' '+created.invite+' ',ice:[]});
  await waitFor(()=>a.state?.connected&&b.state?.connected);
  assert.deepEqual(hub.log.map(l=>l.secret),[room.secret,room.secret]);assert.equal(JSON.stringify(hub.log[1].net),JSON.stringify(NET));
  assert.equal(a.state.invite,'');assert.equal(b.state.snapshot.participants.length,2);
  await b.rpc('COMMAND',{command:{type:'loadExternal',commandId:crypto.randomUUID(),url:'https://example.com/watch'}});
  await waitFor(()=>a.state.snapshot.playback.externalUrl==='https://example.com/watch');
  assert.equal(a.state.diagnostics.relaysTotal,1);
 }finally{await dispose();}
});
test('a dropped room link reconnects without new codes and keeps the shared state',async()=>{
 const {hub,list:[a,b],dispose}=await roomRuntimes(2);
 try{
  const {invite}=await a.rpc('CREATE',{name:'Alice',net:NET});
  await b.rpc('JOIN',{name:'Bob',code:invite});
  await waitFor(()=>a.state?.connected&&b.state?.connected);
  await a.rpc('COMMAND',{command:{type:'loadExternal',commandId:crypto.randomUUID(),url:'https://example.com/a'}});
  hub.blip();
  await waitFor(()=>a.state.phase==='reconnecting'||a.state.connected);
  // The snapshot sent right before the drop may be lost; the host republishes it after the new hello.
  await waitFor(()=>a.state.connected&&b.state.connected&&a.state.phase==='connected'&&b.state.snapshot?.playback.externalUrl==='https://example.com/a');assert.equal(a.state.notice,'');
 }finally{await dispose();}
});
test('a third visitor and a second guest never take over the room',async()=>{
 const {list:[a,b,c],dispose}=await roomRuntimes(3);
 try{
  const {invite}=await a.rpc('CREATE',{name:'Alice',net:NET});
  await b.rpc('JOIN',{name:'Bob',code:invite});
  await waitFor(()=>a.state?.connected&&b.state?.connected);
  await c.rpc('JOIN',{name:'Carol',code:invite});
  await new Promise(r=>setTimeout(r,50));
  assert.equal(c.state.connected,false);assert.equal(c.state.phase,'joining');
  assert.equal(a.state.snapshot.participants.map((p:any)=>p.name).join(),'Alice,Bob');
 }finally{await dispose();}
});
test('room errors become notices and invalid settings fail before anything starts',async()=>{
 const {hub,list:[a],dispose}=await roomRuntimes(1);
 try{
  await assert.rejects(a.rpc('CREATE',{name:'Alice',net:{...NET,relays:['https://not-ws']}}),/wss:\/\//);
  await assert.rejects(a.rpc('CREATE',{name:'Alice',net:{...NET,relays:[]}}),/хотя бы один/);
  assert.equal(hub.log.length,0);assert.equal((await a.rpc('STATE')).phase,'idle');
  await a.rpc('CREATE',{name:'Alice',net:NET});
  hub.error('peer-connect-failed');await waitFor(()=>/попытка 1/.test(a.state.notice));
  hub.error('relay-failed');await waitFor(()=>/Серверы сигналинга недоступны/.test(a.state.notice));
  assert.equal(a.state.phase,'waiting');
  await assert.rejects(a.rpc('JOIN',{name:'Bob',code:'tvissn-room:AAAA-BBBB-CCCC@broker.emqx.io'}),/старой версии/);
 }finally{await dispose();}
});
test('room codes round-trip and secrets reject biased bytes',async()=>{
 const {newSecret,encodeRoom,decodeRoom,defaultNet,parseIce,formatIce}=await import('../extension/src/net');
 const net=defaultNet('mqtt'),room={secret:newSecret(),net};
 assert.deepEqual(decodeRoom(encodeRoom(room)),room);
 assert.deepEqual(decodeRoom(encodeRoom(room).replace(room.secret,room.secret.toLowerCase())),room);
 assert.throws(()=>decodeRoom(encodeRoom(room).slice(0,-6)+'AAAAAA'));
 assert.throws(()=>decodeRoom('tvissn-room:AAAA-0000-AAAA-AAAA@e30'));
 const ice=parseIce('stun:a.test:3478\nturn:b.test:443?transport=tcp user pass');
 assert.deepEqual(ice,[{urls:'stun:a.test:3478'},{urls:'turn:b.test:443?transport=tcp',username:'user',credential:'pass'}]);
 assert.deepEqual(parseIce(formatIce(ice)),ice);assert.throws(()=>parseIce('http://bad'));
 const original=crypto.getRandomValues;let calls=0;
 try{
  (crypto as any).getRandomValues=<T extends ArrayBufferView>(a:T):T=>{(a as unknown as Uint8Array).fill(calls++?0:255);return a;};
  assert.equal(newSecret(),'AAAA-AAAA-AAAA-AAAA');assert.ok(calls>=2);
 }finally{(crypto as any).getRandomValues=original;}
 for(let i=0;i<500;i++)assert.match(newSecret(),/^([A-Z0-9]{4}-){3}[A-Z0-9]{4}$/);
});
