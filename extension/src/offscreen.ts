import { decodePairing, encodePairing } from "./pairing";
import { LocalRoom, participantSchema, wireSchema } from "./room";
import { DEFAULT_ICE, decodeRoom, encodeRoom, iceServerSchema, isRoomCode, netConfigSchema, newSecret, type IceServer, type NetConfig } from "./net";
import { joinSignalRoom, type SignalRoom } from "./trystero";
import { judgeNat, type Mapped } from "./nat";
import type { Participant, Snapshot } from "../../shared/protocol";
// Two ways to reach the friend share one protocol (hello/ping/snapshot/command):
// - room: Trystero finds the friend through public signaling servers and retries on its own;
// - manual: two SDP codes are exchanged by hand and one RTCPeerConnection is made here.
let pc:RTCPeerConnection|null=null, channel:RTCDataChannel|null=null, room:LocalRoom|null=null;
let sig:SignalRoom|null=null, boundPeer:string|null=null, present=new Set<string>(), mode:"room"|"manual"|null=null;
let peer:Participant|null=null, coordinator=false, pair="", expires=0, deadline=0, code="", error="", notice="", invite="", phase="idle", offset=0, ping:number|null=null, latest:Snapshot|null=null;
let generation=0, received=Date.now(), hello=false, reconnecting=false, connectFailures=0;
let diagnostics:Record<string,unknown>={},everConnected=false,checkingSince=0;
// Network facts gathered while connecting; kept separately so a failure snapshot does not erase them.
let net:{nat?:string,srflx?:string[],stunErrors?:number[],gatherMs?:number,probeMs?:number,iceFailedAfterMs?:number,signal?:string,lastRoomError?:string}={};
let mapped:Mapped[]=[];
const ROOM_TTL=60*60000, MANUAL_TTL=30*60000, RECONNECT_WINDOW=90000;
function describe(reason:string) {
 const count=(sdp:string|undefined)=>{const result={host:0,srflx:0,relay:0};for(const line of (sdp||"").split("\n")){const type=line.match(/ typ (host|srflx|relay)(?: |\r|$)/)?.[1] as keyof typeof result|undefined;if(type)result[type]++;}return result;};
 diagnostics={reason,everConnected,mode,role:coordinator?"host":"guest",...pc?{connection:pc.connectionState,ice:pc.iceConnectionState,gathering:pc.iceGatheringState,channel:channel?.readyState,local:count(pc.localDescription?.sdp),remote:count(pc.remoteDescription?.sdp)}:{},...checkingSince?{afterMs:Date.now()-checkingSince}:{}};
}
const pending=new Map<string,{resolve:()=>void,reject:(e:Error)=>void,timer:ReturnType<typeof setTimeout>}>();
function linkReady(){return mode==="room"?!!sig&&!!boundPeer:channel?.readyState==="open";}
function roomStatus(){if(!sig)return {};const r=sig.relays();return {relaysOpen:r.open,relaysTotal:r.total,connectFailures};}
function state(){return {phase,code,invite,error,notice,connected:hello&&linkReady(),coordinator,ping,clockOffset:offset,person:room?.self||null,snapshot:latest,diagnostics:{...net,...roomStatus(),...diagnostics}};}
function notify(){void chrome.runtime.sendMessage({target:"background",type:"PEER_EVENT",state:state()}).catch(()=>{});}
function send(message:unknown){
 if(!linkReady())throw new Error("Нет P2P-соединения.");
 const text=JSON.stringify(message);
 if(mode==="room"){sig!.send(text,boundPeer!);return;}
 if(channel!.bufferedAmount>262144)throw new Error("Соединение перегружено.");
 channel!.send(text);
}
function publish(){if(!room||!coordinator)return;latest=room.snapshot(peer);if(hello)send({type:"snapshot",snapshot:latest});notify();}
function rejectPending(message:string){for(const p of pending.values()){clearTimeout(p.timer);p.reject(new Error(message));}pending.clear();}
function close(reason=""){
 generation++; hello=false; reconnecting=false; sig?.leave(); sig=null; boundPeer=null; present=new Set(); mode=null;
 channel?.close();pc?.close();channel=null;pc=null;peer=null;code="";invite="";notice="";offset=0;ping=null;checkingSince=0;connectFailures=0;
 rejectPending("Соединение закрыто.");
 room?.pause();if(room&&coordinator)latest=room.snapshot(null);phase=reason?"disconnected":"idle";error=reason;notify();
}
function lost(reason="channel-closed"){
 if(phase==="disconnected"||phase==="idle")return;
 describe(reason);
 const symmetric=net.nat==="symmetric";
 close(!everConnected&&reason==="ice-failed"
 ? symmetric
  ? "Прямой маршрут не установлен: ваш NAT симметричный (часто мобильный или корпоративный интернет). Без TURN такая сеть не соединится; попробуйте другую сеть, VPN или добавьте TURN-сервер в настройках."
  : "Прямой маршрут между устройствами не установлен (ICE failed). Если ответный код шёл дольше ~30 секунд, повторите обмен быстрее или используйте автоматическое подключение. Иначе возможны ограничения NAT/UDP."
 : reason==="peer-left"
  ? "Друг не вернулся в течение 90 секунд. Создайте новое подключение."
  : `P2P-соединение закрыто (${reason}). Создайте новое подключение.`);
}
// The link to the friend is up (manual DataChannel open or Trystero peer joined): introduce ourselves.
function linkOpened(gen:number){if(gen!==generation)return;if(!reconnecting&&mode==="manual")phase="connected";received=Date.now();send({type:"hello",person:room!.self,role:coordinator?"host":"guest"});notify();}
function receive(data:unknown,gen:number){
 if(gen!==generation)return;
 try{
  if(typeof data!=="string"||data.length>65536)throw new Error("Некорректное сообщение.");
  const m=wireSchema.parse(JSON.parse(data));received=Date.now();
  if(m.type==="hello"){
   if(hello||m.person.id===room!.self.id)throw new Error("Некорректное рукопожатие.");
   if(m.role&&m.role===(coordinator?"host":"guest")){
    // Two guests (or two hosts) met in one room: neither can lead, so keep waiting for the right partner.
    if(mode==="room"){boundPeer=null;if(!reconnecting)phase=coordinator?"waiting":"joining";notify();return;}
    throw new Error("Обе стороны создали подключение.");
   }
   peer=m.person;hello=true;everConnected=true;reconnecting=false;code="";notice="";error="";phase="connected";connectFailures=0;
   if(mode==="room")invite="";
   if(coordinator)publish();else notify();return;
  }
  if(!hello)throw new Error("Рукопожатие не завершено.");
  if(m.type==="ping"){send({type:"pong",at:m.at,now:Date.now()});return;}
  if(m.type==="pong"){const r=Date.now()-m.at;if(r>=0&&r<10000){ping=r;if(!coordinator)offset=m.now-(m.at+Date.now())/2;}notify();return;}
  if(m.type==="snapshot"){
   if(coordinator)throw new Error("Недопустимое состояние.");
   const url=m.snapshot.playback.externalUrl;if(url&&!/^https?:\/\//.test(url))throw new Error("Недопустимая ссылка.");
   if(!latest||latest.epoch!==m.snapshot.epoch||m.snapshot.playback.revision>=latest.playback.revision)latest=m.snapshot;
   notify();return;
  }
  if(m.type==="command"){
   if(!coordinator)throw new Error("Недопустимая команда.");
   let failure:string|undefined;
   try{room!.apply(m.command,peer!);}catch(e){failure=(e as Error).message;}
   send({type:"ack",id:m.command.commandId,error:failure});publish();return;
  }
  if(m.type==="ack"){const p=pending.get(m.id);if(p){clearTimeout(p.timer);pending.delete(m.id);m.error?p.reject(new Error(m.error)):p.resolve();}return;}
  if(m.type==="status"){peer!.status=m.status;if(coordinator)publish();}
 }catch{describe("protocol-error");close("Ошибка протокола P2P. Создайте новое подключение.");}
}
function bind(ch:RTCDataChannel,gen:number){
 channel=ch;
 let opened=false;
 // A channel announced through ondatachannel may already be open, so the open event is not guaranteed; run once either way.
 const open=()=>{if(gen!==generation||opened)return;opened=true;linkOpened(gen);};
 ch.onopen=open;
 ch.onclose=()=>{if(gen===generation)lost("channel-closed");};ch.onerror=()=>{if(gen===generation)lost("channel-error");};
 ch.onmessage=event=>receive(event.data,gen);
 if(ch.readyState==="open")queueMicrotask(open);
}
const stunName=(c:RTCIceCandidate,e:RTCPeerConnectionIceEvent)=>String((c as {url?:string}).url||(e as {url?:string|null}).url||"?").replace(/^stuns?:/,"").replace(/:\d+$/,"");
// ---------- STUN probe ----------
// A throwaway connection that only gathers candidates. It warms up DNS for the STUN hosts, the UDP path
// (VPN/TUN interfaces after sleep) and Chrome's network list, so the real attempt does not start cold,
// and it tells the user early whether the NAT is symmetric.
let probing:Promise<void>|null=null,probedAt=0;
function probe(ice:IceServer[]){
 if(probing)return probing;
 const stun=ice.filter(s=>/^stuns?:/.test(s.urls));
 if(!stun.length)return Promise.resolve();
 probing=(async()=>{
  const began=Date.now(),found:Mapped[]=[];
  const connection=new RTCPeerConnection({iceServers:stun});
  try{
   connection.onicecandidate=e=>{const c=e.candidate;if(c?.type==="srflx"&&c.address&&c.port)found.push({address:c.address,port:c.port,server:stunName(c,e)});};
   connection.createDataChannel("probe");
   await connection.setLocalDescription(await connection.createOffer());
   await new Promise<void>(resolve=>{
    let timer:ReturnType<typeof setTimeout>|undefined;
    const finish=()=>{clearTimeout(timer);connection.removeEventListener("icegatheringstatechange",check);connection.removeEventListener("icecandidate",later);resolve();};
    const check=()=>{if(connection.iceGatheringState==="complete"||new Set(found.map(m=>m.server)).size>=Math.min(2,stun.length))finish();};
    const later=()=>{setTimeout(check,0);};
    connection.addEventListener("icegatheringstatechange",check);connection.addEventListener("icecandidate",later);
    timer=setTimeout(finish,6000);
   });
  }catch{}finally{connection.close();}
  probedAt=Date.now();
  // A manual attempt measures its own candidates; do not overwrite them.
  if(mode!=="manual"){net.probeMs=Date.now()-began;net.srflx=found.map(m=>`${m.server} → :${m.port}`);net.nat=judgeNat(found);notify();}
 })().finally(()=>{probing=null;});
 return probing;
}
// ---------- manual codes ----------
async function start(name:string,offer:string|undefined,ice:IceServer[]){
 const person=participantSchema.parse({id:crypto.randomUUID(),name:name.trim(),status:"connecting"});
 const imported=offer?decodePairing(offer,"offer"):null;
 close();diagnostics={};net={};mapped=[];everConnected=false;mode="manual";const gen=generation;coordinator=!imported;room=new LocalRoom(person);latest=coordinator?room.snapshot(null):null;
 // expires travels inside the codes and is checked against the creator's clock; deadline is this device's own limit.
 pair=imported?.pair||crypto.randomUUID();expires=imported?.expires||Date.now()+MANUAL_TTL;deadline=Date.now()+MANUAL_TTL;error="";phase="gathering";notify();
 // A cold STUN path (first attempt after sleep or browser start) used to produce codes without a public address.
 if(Date.now()-probedAt>60000)await probe(ice).catch(()=>{});
 if(gen!==generation)throw new Error("Создание подключения отменено.");
 const connection=new RTCPeerConnection({iceServers:ice,iceCandidatePoolSize:0});pc=connection;
 connection.ondatachannel=e=>{if(gen!==generation){e.channel.close();return;}if(channel||e.channel.label!=="tvissn-v1"){e.channel.close();return;}bind(e.channel,gen);};
 connection.onconnectionstatechange=()=>{
  if(gen!==generation)return;
  const s=connection.connectionState;
  if(s==="failed"&&!coordinator&&!everConnected){
   // The answering side starts ICE checks as soon as it creates the answer, while the friend may still be pasting it;
   // libwebrtc gives up after ~30s but can revive when the friend's checks arrive, so keep the agent until the deadline.
   net.iceFailedAfterMs??=Date.now()-checkingSince;notify();return;
  }
  if(s==="failed"||s==="closed")lost(s==="failed"?"ice-failed":"connection-closed");
 };
 connection.onicecandidateerror=e=>{net.stunErrors=[...new Set([...(net.stunErrors||[]),e.errorCode])];};
 connection.onicecandidate=e=>{
  const c=e.candidate;if(gen!==generation||c?.type!=="srflx"||!c.address||!c.port)return;
  mapped.push({address:c.address,port:c.port,server:stunName(c,e)});
  net.srflx=mapped.map(m=>`${m.server} → :${m.port}`);net.nat=judgeNat(mapped);
 };
 try{
  const began=Date.now();
  if(imported){await connection.setRemoteDescription({type:"offer",sdp:imported.sdp});checkingSince=Date.now();await connection.setLocalDescription(await connection.createAnswer());}
  else {bind(connection.createDataChannel("tvissn-v1",{ordered:true}),gen);await connection.setLocalDescription(await connection.createOffer());}
  await new Promise<void>(resolve=>{
   if(connection.iceGatheringState==="complete"){resolve();return;}
   let early:ReturnType<typeof setTimeout>|undefined;
   const done=()=>{clearTimeout(timer);clearTimeout(early);connection.removeEventListener("icegatheringstatechange",change);connection.removeEventListener("icecandidate",found);resolve();};
   const change=()=>{if(connection.iceGatheringState==="complete")done();};
   // A public address is enough; wait a moment longer for the second STUN server so the NAT type can be judged.
   // Without one the code is useless between networks, so keep waiting for it (up to 12 s) instead of giving up at 5 s.
   const found=(e:RTCPeerConnectionIceEvent)=>{if(e.candidate?.type==="srflx"&&!early)early=setTimeout(done,1200);};
   const timer=setTimeout(done,12000);
   connection.addEventListener("icegatheringstatechange",change);connection.addEventListener("icecandidate",found);
  });
  net.gatherMs=Date.now()-began;net.nat=judgeNat(mapped);
  if(gen!==generation)throw new Error("Создание подключения отменено.");
  const sdp=connection.localDescription!.sdp;
  // Only the creator warns: an answer without a public address still connects through peer-reflexive
  // candidates learned from the creator's checks, and on one LAN Chrome stops gathering once a local route works.
  if(!hello&&!imported&&ice.length&&!/ typ srflx/.test(sdp))notice="STUN-серверы не ответили: в коде нет внешнего адреса, и между разными сетями соединение, скорее всего, не установится. Создайте код ещё раз или проверьте STUN в настройках.";
  code=hello?"":encodePairing({v:1,kind:imported?"answer":"offer",pair,expires,sdp});
  if(!hello)phase=imported?"answer":"offer";notify();return state();
 }catch(e){if(gen===generation)close((e as Error).message);throw e;}
}
async function applyAnswer(text:string){
 const a=decodePairing(text,"answer");
 if(!pc||!coordinator||a.pair!==pair||phase!=="offer")throw new Error("Ответ относится к другому подключению.");
 phase="connecting";
 try{await pc.setRemoteDescription({type:"answer",sdp:a.sdp});}catch(e){phase="offer";throw e;}
 checkingSince=Date.now();code="";notify();
}
// ---------- room through signaling servers ----------
function bindNext(gen:number){
 if(boundPeer||!sig||gen!==generation)return;
 const next=present.values().next().value;
 if(!next)return;
 boundPeer=next;linkOpened(gen);
}
async function openRoom(name:string,secret:string,cfg:NetConfig,host:boolean){
 const person=participantSchema.parse({id:crypto.randomUUID(),name:name.trim(),status:"connecting"});
 close();diagnostics={};net={signal:cfg.sig};mapped=[];everConnected=false;mode="room";const gen=generation;
 coordinator=host;room=new LocalRoom(person);latest=coordinator?room.snapshot(null):null;
 deadline=Date.now()+ROOM_TTL;error="";phase=host?"waiting":"joining";invite=host?encodeRoom({secret,net:cfg}):"";notify();
 void probe(cfg.ice).catch(()=>{});
 try{
  const s=await joinSignalRoom(secret,cfg,{
   join:id=>{if(gen!==generation)return;present.add(id);bindNext(gen);},
   leave:id=>{
    if(gen!==generation)return;present.delete(id);
    if(id!==boundPeer)return;
    boundPeer=null;rejectPending("Связь с другом прервалась.");
    if(hello){hello=false;reconnecting=true;phase="reconnecting";received=Date.now();notice="Связь с другом прервалась — переподключаемся автоматически…";}
    else if(!reconnecting)phase=coordinator?"waiting":"joining";
    notify();bindNext(gen);
   },
   message:(text,id)=>{if(id===boundPeer)receive(text,gen);},
   error:(code,message)=>{
    if(gen!==generation)return;
    net.lastRoomError=code+": "+message;
    if(code==="peer-connect-failed"){
     connectFailures++;
     notice=net.nat==="symmetric"
      ? "Прямое соединение не удаётся: ваш NAT симметричный (мобильный или корпоративный интернет). Без TURN такая сеть обычно не соединится; попробуйте другую сеть, VPN или добавьте TURN в настройках."
      : `Прямое соединение не удалось (попытка ${connectFailures}), пробуем снова автоматически…`;
    }else if(code==="relay-failed")notice="Серверы сигналинга недоступны. Выберите другие в настройках или подключитесь вручную.";
    else if(code==="decrypt-failed")notice="Кто-то подключается к комнате с другим кодом.";
    notify();
   },
  });
  if(gen!==generation){s.leave();throw new Error("Подключение отменено.");}
  sig=s;bindNext(gen);
 }catch(e){if(gen===generation)close((e as Error).message);throw e;}
 return state();
}
function parseIce(value:unknown){return Array.isArray(value)?value.slice(0,8).map(v=>iceServerSchema.parse(v)):DEFAULT_ICE;}
async function create(name:string,cfg:unknown,ice:IceServer[]){
 // Validate settings first so a bad server list leaves no half-started connection behind.
 if(!cfg)return start(name,undefined,ice);
 const parsed=netConfigSchema.safeParse(cfg);
 if(!parsed.success)throw new Error(parsed.error.issues[0]?.message||"Некорректные настройки серверов.");
 return openRoom(name,newSecret(),parsed.data,true);
}
async function join(name:string,text:string,ice:IceServer[]){
 if(isRoomCode(text)){const r=decodeRoom(text);return openRoom(name,r.secret,r.net,false);}
 return start(name,text,ice);
}
async function command(input:unknown){
 if(!room||!hello)throw new Error("Сначала подключите друга.");
 if(coordinator){room.apply(input,room.self);publish();return;}
 const m=wireSchema.parse({type:"command",command:input});if(m.type!=="command")return;
 return new Promise<void>((resolve,reject)=>{
  const id=m.command.commandId;const timer=setTimeout(()=>{pending.delete(id);reject(new Error("Друг не подтвердил команду. Состояние будет обновлено."));},8000);
  pending.set(id,{resolve,reject,timer});try{send(m);}catch(e){clearTimeout(timer);pending.delete(id);reject(e);}
 });
}
setInterval(()=>{
 if(!pc&&!sig)return;
 if(reconnecting){if(Date.now()-received>RECONNECT_WINDOW)lost("peer-left");else notify();return;}
 if(!hello&&Date.now()>deadline){close("Код устарел. Создайте новое подключение.");return;}
 if(hello){if(Date.now()-received>60000){lost("heartbeat-timeout");return;}try{send({type:"ping",at:Date.now()});if(coordinator)publish();}catch{lost("send-error");}}
 else notify();
},3000);
chrome.runtime.onMessage.addListener((message,sender,reply)=>{
 if(message.target!=="peer"||sender.id!==chrome.runtime.id||sender.url!==chrome.runtime.getURL("background.js")){
  // Service-worker messages may omit sender.url; tab/content-script callers are never trusted.
  if(message.target!=="peer"||sender.id!==chrome.runtime.id||sender.tab||sender.url) return;
 }
 void (async()=>{
  switch(message.type){
   case "STATE":return state();
   case "WARMUP":if((phase==="idle"||phase==="disconnected")&&Date.now()-probedAt>60000)void probe(parseIce(message.ice)).catch(()=>{});return state();
   case "CREATE":return create(message.name,message.net||null,parseIce(message.ice));
   case "JOIN":return join(message.name,String(message.code||""),parseIce(message.ice));
   case "ANSWER":await applyAnswer(message.code);return state();
   case "COMMAND":await command(message.command);return state();
   case "STATUS":if(room){room.self.status=participantSchema.shape.status.parse(message.status);if(hello){if(coordinator)publish();else send({type:"status",status:room.self.status});}}return state();
   case "CLOSE":close();room=null;latest=null;notify();return state();
   default:throw new Error("Неизвестное действие.");
  }
 })().then(result=>reply({ok:true,result})).catch(e=>reply({ok:false,error:(e as Error).message}));return true;
});
