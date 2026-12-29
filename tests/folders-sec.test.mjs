import { OUT, BASE, CDP } from './env.mjs'
// 安全测试：绕过界面直接调用共享方的请求处理函数
import { writeFileSync } from 'node:fs'
const sleep = ms => new Promise(r => setTimeout(r, ms))
const ver = await (await fetch(CDP + '/json/version')).json()
const ws = new WebSocket(ver.webSocketDebuggerUrl)
await new Promise(r => { ws.onopen = r })
let seq = 0
const pending = new Map()
ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } }
const send = (method, params = {}, sessionId) => new Promise(r => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params, sessionId })) })
const { result: { browserContextId } } = await send('Target.createBrowserContext', { disposeOnDetach: true })
const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true })
await send('Page.enable', {}, sessionId)
await send('Page.navigate', { url: BASE + '/#r=SEC' + Date.now().toString(36).toUpperCase() }, sessionId)
const evalJs = async e => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId); return r.result?.exceptionDetails ? 'EXC ' + r.result.exceptionDetails.exception?.description : r.result?.result?.value }
for (let i = 0; i < 60 && (await evalJs('window.__appReady===true')) !== true; i++) await sleep(500)

const res = await evalJs(`(async()=>{
  const root=await navigator.storage.getDirectory();
  const ro=await root.getDirectoryHandle('ro',{create:true});
  const sub=await ro.getDirectoryHandle('sub',{create:true});
  let w=await (await sub.getFileHandle('in.txt',{create:true})).createWritable();await w.write('inside');await w.close();
  w=await (await root.getFileHandle('secret.txt',{create:true})).createWritable();await w.write('SECRET');await w.close();
  // 模拟房间：捕获 onRequest 处理函数与共享列表
  let handler=null,published=null;
  const state={set:async v=>{published=v},getAll:()=>({}),onChange(){},get(){}};
  const room={makeAction:()=>({onRequest(fn){handler=fn},request:async()=>{}}),makeUserState:()=>state,onUserLeave(){},onUserJoin(){},getUsers:()=>({}),getSelf:()=>new Promise(()=>{})};
  const {setupFolders}=await import('./js/folders.js?sec='+Date.now());
  const $=s=>document.querySelector(s);
  const el=(t,p={},...c)=>{const n=document.createElement(t);for(const[k,v]of Object.entries(p)){if(v==null)continue;if(k==='class')n.className=v;else if(k==='text')n.textContent=v;else if(k.startsWith('on'))n.addEventListener(k.slice(2),v);else n.setAttribute(k,v)}for(const x of c)if(x!=null)n.append(x);return n};
  setupFolders({room,$,el,toast(){},formatSize:String,formatTime:String,nameOf:()=>'测试者',peerOf:()=>'p',newId:()=>Math.random().toString(36).slice(2,18),saveBlob(){},errText:String,isMobile:false});
  window.showDirectoryPicker=async()=>ro;
  [...document.querySelectorAll('#fsShares button')].find(b=>b.textContent.includes('共享文件夹')).click();
  for(let i=0;i<50&&!published?.length;i++)await new Promise(r=>setTimeout(r,50));
  const share=published[0].id;
  const call=async(data,peer='P1')=>{try{const r=await handler(data,{peerId:peer,userId:'U1'});return 'OK '+(r instanceof Uint8Array?new TextDecoder().decode(r):JSON.stringify(r))}catch(e){return 'REJECT '+e.message}};
  const frame=(h,d)=>{const hb=new TextEncoder().encode(JSON.stringify(h));const o=new Uint8Array(4+hb.length+d.length);new DataView(o.buffer).setUint32(0,hb.length);o.set(hb,4);o.set(d,4+hb.length);return o};
  const out={};
  out.listRoot=await call({op:'list',share,path:[]});
  out.listSub=await call({op:'list',share,path:['sub']});
  out.readInside=await call({op:'read',share,path:['sub','in.txt'],idx:0});
  out.dotdot=await call({op:'read',share,path:['..','secret.txt'],idx:0});
  out.dotdotList=await call({op:'list',share,path:['..']});
  out.slash=await call({op:'read',share,path:['../secret.txt'],idx:0});
  out.backslash=await call({op:'read',share,path:['..\\\\secret.txt'],idx:0});
  out.emptySeg=await call({op:'list',share,path:['']});
  out.notArray=await call({op:'list',share,path:'..'});
  out.badShare=await call({op:'list',share:'nope',path:[]});
  out.negIdx=await call({op:'read',share,path:['sub','in.txt'],idx:-1});
  out.mkdirRO=await call({op:'mkdir',share,path:[],name:'x'});
  out.wopenRO=await call({op:'wopen',share,path:[],name:'x.txt',size:1});
  out.fakeChunk=await call(frame({op:'wchunk',uploadId:'forged',pos:0},new Uint8Array([1,2,3])));
  out.hugeHeader=await call((()=>{const b=new Uint8Array(16);new DataView(b.buffer).setUint32(0,999999);return b})());
  out.fakeClose=await call({op:'wclose',uploadId:'forged'});
  out.unknownOp=await call({op:'delete',share,path:['sub']});
  // 改为可读写后：允许写入，但另一台设备不能操作别人的上传会话
  document.querySelector('#fsShares .fs-share .fs-seg-btn.rw').click();
  for(let i=0;i<50&&!published?.[0]?.writable;i++)await new Promise(r=>setTimeout(r,50));
  out.nowWritable=String(published?.[0]?.writable);
  const opened=await handler({op:'wopen',share,path:['sub'],name:'../../evil.txt',size:3},{peerId:'P1',userId:'U1'});
  out.wopenName=opened.name;
  out.otherPeerChunk=await call(frame({op:'wchunk',uploadId:opened.uploadId,pos:0},new Uint8Array([65,66,67])),'P2');
  out.otherPeerClose=await call({op:'wclose',uploadId:opened.uploadId},'P2');
  out.ownChunk=await call(frame({op:'wchunk',uploadId:opened.uploadId,pos:0},new Uint8Array([65,66,67])));
  out.ownClose=await call({op:'wclose',uploadId:opened.uploadId});
  const names=[];for await(const [n] of sub.entries())names.push(n);out.subFiles=names.sort().join(',');
  const rootNames=[];for await(const [n] of root.entries())rootNames.push(n);out.rootFiles=rootNames.sort().join(',');
  out.mkdirWeird=await call({op:'mkdir',share,path:[],name:'CON'});
  return out})()`)
console.log(JSON.stringify(res, null, 1))
// 期望：越权与伪造请求全部被拒绝，合法请求成功，文件名被清洗
const rej = k => typeof res?.[k] === 'string' && res[k].startsWith('REJECT')
const ok = k => typeof res?.[k] === 'string' && res[k].startsWith('OK')
const R = {}
for (const k of ['dotdot', 'dotdotList', 'slash', 'backslash', 'emptySeg', 'notArray', 'badShare', 'negIdx', 'mkdirRO', 'wopenRO', 'fakeChunk', 'hugeHeader', 'fakeClose', 'unknownOp', 'otherPeerChunk', 'otherPeerClose']) R[k] = rej(k)
for (const k of ['listRoot', 'listSub', 'readInside', 'ownChunk', 'ownClose']) R[k] = ok(k)
R.nameCleaned = res?.wopenName === '.._.._evil.txt'
R.noEscape = res?.rootFiles === 'ro,secret.txt'
R.reservedName = (res?.mkdirWeird || '').includes('_CON')
console.log('结果: ' + JSON.stringify(R))
writeFileSync('C:\\Users\\16786\\AppData\\Local\\Temp\\ld_e2e_fs_sec_result.txt', JSON.stringify(res, null, 1), 'utf8')
process.exit(0)
