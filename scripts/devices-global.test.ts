import {test,expect} from 'bun:test';
import {readFile} from 'node:fs/promises';
import {connectGlobal} from '../defaults/mods/devices/global.js';
import {openGlobal,pickSlot,currentSession,terminalIdle,terminalState,readSlots,drive,root} from '../defaults/mods/devices/agent.mjs';
import {slotChild,slotSubdir} from '../defaults/mods/devices/global.js';
const device={id:'sim-1',platform:'ios',kind:'simulator'};
test('a global connection is reused by any caller without relaunching or changing target',async()=>{
 const calls=[];const tools={opened:true,device,capture:async()=>calls.push('capture'),open:async()=>{throw Error('relaunch')},select:()=>{throw Error('switch')}};
 await connectGlobal(tools,[device],{device:'sim-1',app:'app'},'app');await connectGlobal(tools,[device],{device:'sim-1',app:'app'},'app');expect(calls).toEqual(['capture','capture']);
 await expect(connectGlobal(tools,[device,{...device,id:'other'}],{device:'other'},'app')).rejects.toThrow('Disconnect');
 await expect(connectGlobal(tools,[device],{device:'sim-1',app:'different'},'app')).rejects.toThrow('Disconnect');
});
test('manual connection can adopt a device without an app ID',async()=>{
 const calls=[];const tools={opened:false,connect:async(_devices,id,platform,app)=>calls.push([id,platform,app])};
 await connectGlobal(tools,[device],{device:'sim-1'},'');expect(calls).toEqual([['sim-1','ios','']]);
});
test('global agent opening selects shared chrome, returns shared session, and never splits',async()=>{
 const commands=[];let request,unlocked=false;
 const io={mkdir:async()=>{},open:async()=>({close:async()=>{}}),writeFile:async(path,text)=>{if(path.endsWith('request-next.json'))request=JSON.parse(text)},rename:async()=>{},readFile:async()=>JSON.stringify(request?{requestId:request.id,status:'ready',opened:true,session:'herdr-global',device}:{}),unlink:async()=>{unlocked=true}};
 const result=await openGlobal(device,'app',{io,command:async(name,args)=>commands.push({name,args}),timeout:1000});
 expect(result.session).toBe('herdr-global');expect(result.global).toBe(true);expect(commands.map(c=>c.name)).toEqual(['layout.select','layout.show']);expect(commands[0].args.child).toBe('devices');expect(result.slot).toBe(1);expect(request.device).toBe('sim-1');expect(unlocked).toBe(true);
});
test('global connection errors release their lock without replacing an existing session',async()=>{
 let request,unlocked=false;
 const io={mkdir:async()=>{},open:async()=>({close:async()=>{}}),writeFile:async(_path,text)=>{request=JSON.parse(text)},rename:async()=>{},readFile:async()=>JSON.stringify(request?{requestId:request.id,status:'error',error:'Disconnect first'}:{}),unlink:async()=>{unlocked=true}};
 await expect(openGlobal(device,'app',{io,command:async()=>{},timeout:1000})).rejects.toThrow('Disconnect first');expect(unlocked).toBe(true);
});
test('global reconnection cannot race an agent input or disconnect already holding the session lock',async()=>{
 const removed=[],commands=[];let writes=0;
 const io={mkdir:async()=>{},open:async path=>{if(path.endsWith('agent.lock'))throw Object.assign(new Error('busy'),{code:'EEXIST'});return{close:async()=>{}}},readFile:async()=>JSON.stringify({session:'herdr-existing',opened:true,device}),writeFile:async()=>{writes++},unlink:async path=>removed.push(path)};
 await expect(openGlobal(device,'app',{io,command:async name=>commands.push(name),timeout:1000})).rejects.toThrow('holds the shared device');
 expect(writes).toBe(0);expect(commands).toEqual([]);expect(removed).toHaveLength(1);expect(removed[0]).toEndWith('open.lock');
});
test('Devices toolbar stays selected across workspace switches without per-workspace ownership',async()=>{
 const source=(await readFile(new URL('../defaults/mods/tabs/main.js',import.meta.url),'utf8')).replace(/^import .*;\n/gm,'').replace('export default class Tabs','class Tabs');
 const commands=[];const Tabs=new Function('View','run',source+';return Tabs;')(class{},(...args)=>commands.push(args));
 const tabs=new Tabs();tabs.panels={s2:'files'};tabs.space='s1';
 tabs.syncPanel({id:'s2'},{hidden:false},{active:'devices'},['files','devices']);expect(commands).toEqual([]);expect(tabs.panels).toEqual({s2:'files'});
 // A later slot is still the Devices panel: switching workspace must not select Files over it.
 tabs.space='s1';tabs.syncPanel({id:'s2'},{hidden:false},{active:'devices-2'},['files','devices']);expect(commands).toEqual([]);expect(tabs.space).toBe('s2');
 expect(source).toContain('id === "devices" ? isDevices(body?.active)');
 const root=JSON.parse(await readFile(new URL('../defaults/layouts/main.json',import.meta.url),'utf8'));
 const find=(n,id='devices')=>n.id===id?n:n.children?.map(c=>find(c,id)).find(Boolean);
 expect(find(root).content).toEqual({mod:'devices',props:{global:true}});
 for(const slot of [2,3,4])expect(find(root,`devices-${slot}`).content).toEqual({mod:'devices',props:{global:true,slot}});expect(find(root,'panel-body').children.map(c=>c.id)).toEqual(expect.arrayContaining(['devices','devices-2','devices-3','devices-4']));expect(source).toContain('panelButton("devices", "Devices"');
});

test('Devices stays open across workspace switches in the sheet tab row, which the main layout uses',async()=>{
 const source=(await readFile(new URL('../defaults/mods/sheet-tabs/main.js',import.meta.url),'utf8')).replace(/^import [^;]*;\n/gm,'').replace('export default class Tabs','class Tabs');
 const commands=[];const store=new Map([['panels',JSON.stringify({s2:'files'})]]);
 const localStorage={getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v)};
 const Tabs=new Function('View','run','checking','localStorage','ScrollHandle',source+';return Tabs;')(class{},(...args)=>commands.push(args),()=>false,localStorage,class{});
 const cx={timer:{after:()=>{}},notify:()=>{}};
 for(const active of ['devices','devices-2']){
  const tabs=new Tabs();tabs.space='s1';
  tabs.syncPanel({id:'s2'},{hidden:false},{active},['files','devices'],cx);
  expect(commands).toEqual([]);expect(tabs.space).toBe('s2');expect(JSON.parse(store.get('panels'))).toEqual({s2:'files'});
 }
 // Control: with Changes open, the same switch restores s2's saved Files panel, so the probe can fail.
 const tabs=new Tabs();tabs.space='s1';
 tabs.syncPanel({id:'s2'},{hidden:false},{active:'changes'},['files','changes','devices'],cx);
 expect(commands.map(c=>c[0])).toEqual(['layout.select','layout.show']);
 expect(source).toContain('id === "devices" ? isDevices(body?.active)');expect(source).toContain('panelButton("devices", "Devices"');
 const root=JSON.parse(await readFile(new URL('../defaults/layouts/main.json',import.meta.url),'utf8'));
 expect(JSON.stringify(root)).toContain('"mod":"sheet-tabs"');
});

// Slots: parallel agents each drive their own device. This deliberately reverses the old stance that
// Devices never reads agent ownership: with one slot a second agent had to ask the user to disconnect.
const dev=(id:string,name=id)=>({id,name,platform:'ios',kind:'simulator'});
const slot=(n:number,over:any={})=>({slot:n,opened:true,session:`s${n}`,device:dev(`d${n}`),owner:null,used:n,...over});
const idleAll={isIdle:()=>true};
test('pickSlot reuses the slot already on that device, even when a free slot exists',()=>{
 expect(pickSlot([slot(1,{owner:'t1'}),slot(2),slot(3,{opened:false})],dev('d2'),idleAll)).toEqual({slot:2,action:'reuse'});
 expect(pickSlot([slot(1,{device:{...dev('d1'),platform:'android'}}),slot(2,{opened:false})],dev('d1'),idleAll)).toEqual({slot:2,action:'connect'});
});
test('pickSlot connects on the first disconnected slot before releasing anyone',()=>{
 expect(pickSlot([slot(1,{owner:'t1'}),slot(2,{opened:false}),slot(3,{opened:false})],dev('new'),idleAll)).toEqual({slot:2,action:'connect'});
});
test('pickSlot releases the least recently used idle claim, skipping working owners',()=>{
 const slots=[slot(1,{owner:'t1',used:30}),slot(2,{owner:'t2',used:10}),slot(3,{owner:'t3',used:20})];
 expect(pickSlot(slots,dev('new'),idleAll)).toEqual({slot:2,action:'release'});
 expect(pickSlot(slots,dev('new'),{isIdle:o=>o!=='t2'})).toEqual({slot:3,action:'release'});
});
test('pickSlot never releases a slot without an owner, however idle or old',()=>{
 expect(pickSlot([slot(1,{owner:null,used:1}),slot(2,{owner:'t2',used:99})],dev('new'),idleAll)).toEqual({slot:2,action:'release'});
 expect(()=>pickSlot([slot(1),slot(2)],dev('new'),idleAll)).toThrow('Every device slot is in use');
});
test('pickSlot fails DEVICE_IN_USE naming each slot, device and owner when all holders are busy',()=>{
 let error:any;try{pickSlot([slot(1,{owner:'t1',device:dev('a','Pixel')}),slot(2,{owner:null,device:dev('b','iPhone')})],dev('new'),{isIdle:()=>false})}catch(e){error=e}
 expect(error.code).toBe('DEVICE_IN_USE');expect(error.message).toContain('slot 1 (Pixel, held by terminal t1)');expect(error.message).toContain('slot 2 (iPhone, held by the user)');
 expect(error.holders).toEqual([{slot:1,device:dev('a','Pixel'),owner:'t1'},{slot:2,device:dev('b','iPhone'),owner:null}]);
});
test('current resolves only while exactly one slot is connected',()=>{
 expect(currentSession([slot(1,{opened:false}),slot(2)])).toBe('s2');
 expect(()=>currentSession([slot(1),slot(2)])).toThrow('explicit SESSION');
 expect(()=>currentSession([slot(1,{opened:false})])).toThrow('No shared device');
});
test('slot 1 keeps the original directory and child; later slots get their own',()=>{
 expect([1,2,4].map(slotSubdir)).toEqual(['device-global','device-global/slot-2','device-global/slot-4']);expect([1,3].map(slotChild)).toEqual(['devices','devices-3']);
});
function fakeFs(files:Record<string,string>){
 return{mkdir:async()=>{},open:async()=>({close:async()=>{}}),unlink:async(p:string)=>{delete files[p]},rename:async(a:string,b:string)=>{files[b]=files[a];delete files[a]},writeFile:async(p:string,t:string)=>{files[p]=t},
  readFile:async(p:string)=>{if(!(p in files))throw Object.assign(new Error('missing'),{code:'ENOENT'});return files[p]}};
}
const statusPath=(n:number)=>`${root}/${slotSubdir(n)}/status.json`;
// A model of the real panel: every fresh connect mints a NEW session (main.js connectRequest) and
// publishes it to the slot's status.json and its own control directory.
function fakePanel(files:Record<string,string>,slotN:number,session:string){
 const req=JSON.parse(files[`${root}/${slotSubdir(slotN)}/request.json`]);
 const status=JSON.stringify({requestId:req.id,status:'ready',opened:true,session,device:dev(req.device),slot:slotN,global:true,owner:req.owner});
 files[statusPath(slotN)]=status;files[`${root}/device-panels/${session}/status.json`]=status;
}
test('open releases the idle LRU owner of a full set of slots; the new connection has a NEW session and the old one is rejected',async()=>{
 const files:Record<string,string>={[`${root}/device-global/slots.json`]:'[1,2]',
  [statusPath(1)]:JSON.stringify({opened:true,session:'herdr-s1',device:dev('d1'),owner:'tBusy'}),[statusPath(2)]:JSON.stringify({opened:true,session:'herdr-s2',device:dev('d2'),owner:'tIdle'}),
  // The old holder's control directory still says "ready" (worst case: the panel never rewrote it).
  [`${root}/device-panels/herdr-s2/status.json`]:JSON.stringify({opened:true,status:'ready',session:'herdr-s2',global:true,slot:2,device:dev('d2'),node:'node',cli:'cli',state:'st'})};
 const calls:any[]=[],released:string[]=[];
 const result=await openGlobal(dev('new'),'app',{io:fakeFs(files),timeout:1000,pause:async()=>{},owner:'tCaller',idle:async o=>o==='tIdle',
  release:async session=>{released.push(session);files[statusPath(2)]=JSON.stringify({opened:false})},
  command:async(name:string,args:any)=>{calls.push([name,args]);if(name==='layout.show')fakePanel(files,2,'herdr-fresh')}});
 expect(released).toEqual(['herdr-s2']);expect(result.slot).toBe(2);expect(calls[0]).toEqual(['layout.select',{stack:'panel-body',child:'devices-2'}]);
 expect(JSON.parse(files[`${root}/${slotSubdir(2)}/request.json`])).toMatchObject({device:'new',owner:'tCaller'});expect(files[`${root}/device-global/request.json`]).toBeUndefined();
 expect(result.session).toBe('herdr-fresh');expect(result.session).not.toBe('herdr-s2');
 let ran=false;
 await expect(drive('herdr-s2',['snapshot','-i'],false,{io:fakeFs(files),run:async()=>{ran=true;return{code:0,stdout:'{}',stderr:''}},prepare:async()=>{}})).rejects.toThrow('session ended: slot was reassigned; run open again');
 expect(ran).toBe(false);
});
const panelDevice={id:'a1',name:'a1',platform:'android',kind:'device'};
const drivable=(files:Record<string,string>,session:string,slotSession:string)=>{
 files[`${root}/device-panels/${session}/status.json`]=JSON.stringify({opened:true,status:'ready',session,global:true,slot:2,device:panelDevice,node:'node',cli:'cli',state:'st'});
 files[statusPath(2)]=JSON.stringify({opened:true,session:slotSession,device:panelDevice});
};
test('drive accepts a SESSION that is the slot\'s current one (control) and touches its activity marker',async()=>{
 const files:Record<string,string>={};drivable(files,'herdr-cur','herdr-cur');
 const err:any=await drive('herdr-cur',['snapshot'],false,{io:fakeFs(files),run:async()=>{throw new Error('device command ran')},prepare:async()=>{}}).catch(e=>e);
 expect(err.message).toBe('device command ran');expect(Number(files[`${root}/device-panels/herdr-cur/active`])).toBeGreaterThan(0);
});
test('drive refuses a stale SESSION for close as well, before touching the device or the activity marker',async()=>{
 const files:Record<string,string>={};drivable(files,'herdr-old','herdr-new');let ran=false;
 await expect(drive('herdr-old',[],true,{io:fakeFs(files),run:async()=>{ran=true;return{code:0,stdout:'{}',stderr:''}}})).rejects.toThrow('session ended');
 expect(ran).toBe(false);expect(files[`${root}/device-panels/herdr-old/active`]).toBeUndefined();expect(files[`${root}/device-panels/herdr-old/closed.json`]).toBeUndefined();
});
test('open on a full set of busy slots fails DEVICE_IN_USE without releasing or writing a request',async()=>{
 const files:Record<string,string>={[`${root}/device-global/slots.json`]:'[1]',[statusPath(1)]:JSON.stringify({opened:true,session:'s1',device:dev('d1'),owner:'tBusy'})};
 const released:string[]=[];
 await expect(openGlobal(dev('new'),'app',{io:fakeFs(files),timeout:1000,idle:async()=>false,release:async s=>{released.push(s)},command:async()=>{}})).rejects.toMatchObject({code:'DEVICE_IN_USE'});
 expect(released).toEqual([]);expect(Object.keys(files).some(p=>p.includes('request'))).toBe(false);
});
test('an owner counts as idle only when its terminal exists and is not working or blocked',async()=>{
 const ls=(terminals:any[])=>async()=>({code:0,stdout:JSON.stringify({terminals}),stderr:''});
 const list=[{address:'t1',status:'working'},{address:'t2',status:'blocked'},{address:'t3',status:'idle'},{address:'t4',status:'done'},{address:'t5',status:null}];
 expect(await Promise.all(['t1','t2','t3','t4','t5','gone'].map(o=>terminalIdle(o,ls(list))))).toEqual([false,false,true,true,true,false]);
 expect(await terminalIdle('t3',async()=>{throw new Error('hc missing')})).toBe(false);
 expect(await terminalIdle('t3',async()=>({code:0,stdout:'not json',stderr:''}))).toBe(false);
});

// F3: an agent command in the last 60s means the slot is mid-work whatever its owner's terminal says.
const NOW=10_000_000;
test('pickSlot does not release a slot whose session took a command within 60s, and releases it after',()=>{
 const busy=(ago:number)=>[slot(1,{owner:'t1',lastActive:NOW-ago})];
 let error:any;try{pickSlot(busy(30_000),dev('new'),{isIdle:()=>true,now:NOW})}catch(e){error=e}
 expect(error.code).toBe('DEVICE_IN_USE');expect(error.message).toContain('active 30s ago');
 expect(pickSlot(busy(61_000),dev('new'),{isIdle:()=>true,now:NOW})).toEqual({slot:1,action:'release'});
 expect(pickSlot([slot(1,{owner:'t1'})],dev('new'),{isIdle:()=>true,now:NOW})).toEqual({slot:1,action:'release'});
});
const withStat=(files:Record<string,string>,stats:Record<string,number>)=>({...fakeFs(files),stat:async(p:string)=>{if(p in stats)return{mtimeMs:stats[p]};throw Object.assign(new Error('missing'),{code:'ENOENT'})}});
test('readSlots carries each slot\'s lastActive from its session activity marker; open then refuses the recently active slot',async()=>{
 const files:Record<string,string>={[`${root}/device-global/slots.json`]:'[1]',[statusPath(1)]:JSON.stringify({opened:true,session:'herdr-s1',device:dev('d1'),owner:'tIdle'})};
 const io=withStat(files,{[`${root}/device-panels/herdr-s1/active`]:NOW-5000});
 expect((await readSlots(io))[0].lastActive).toBe(NOW-5000);
 const released:string[]=[];
 await expect(openGlobal(dev('new'),'app',{io,timeout:1000,now:()=>NOW,idle:async()=>true,release:async s=>{released.push(s)},command:async()=>{}})).rejects.toMatchObject({code:'DEVICE_IN_USE'});
 expect(released).toEqual([]);
});

// F7: a failed idle probe must not read as "held by terminal X".
test('terminalState reports why the probe failed; DEVICE_IN_USE says it could not verify instead of blaming the terminal',async()=>{
 expect(await terminalState('t1',async()=>{throw new Error('hc missing')})).toEqual({idle:false,error:'hc missing'});
 expect(await terminalState('t1',async()=>({code:0,stdout:'{"terminals":[]}',stderr:''}))).toEqual({idle:false});
 const files:Record<string,string>={[`${root}/device-global/slots.json`]:'[1]',[statusPath(1)]:JSON.stringify({opened:true,session:'herdr-s1',device:dev('d1'),owner:'tBusy'})};
 const released:string[]=[];
 const failure:any=await openGlobal(dev('new'),'app',{io:fakeFs(files),timeout:1000,idle:o=>terminalState(o,async()=>{throw new Error('hc missing')}),release:async s=>{released.push(s)},command:async()=>{}}).catch(e=>e);
 expect(failure.code).toBe('DEVICE_IN_USE');expect(failure.message).toContain('could not verify owner idle: hc missing');expect(failure.message).not.toContain('held by terminal tBusy');expect(released).toEqual([]);
 const working:any=await openGlobal(dev('new'),'app',{io:fakeFs(files),timeout:1000,idle:o=>terminalState(o,async()=>({code:0,stdout:JSON.stringify({terminals:[{address:'tBusy',status:'working'}]}),stderr:''})),command:async()=>{}}).catch(e=>e);
 expect(working.message).toContain('held by terminal tBusy');expect(working.message).not.toContain('could not verify');
});

// F6: a slot panel the layout lacks must fail before anything is released or queued.
test('open aborts without a request file or a release when selecting the slot panel fails',async()=>{
 for(const setup of ['free','release']){
  const files:Record<string,string>=setup==='free'?{[`${root}/device-global/slots.json`]:'[1,2]',[statusPath(1)]:JSON.stringify({opened:true,session:'herdr-s1',device:dev('d1'),owner:'t1'})}
   :{[`${root}/device-global/slots.json`]:'[1]',[statusPath(1)]:JSON.stringify({opened:true,session:'herdr-s1',device:dev('d1'),owner:'tIdle'})};
  const released:string[]=[];
  await expect(openGlobal(dev('new'),'app',{io:fakeFs(files),timeout:1000,idle:async()=>true,release:async s=>{released.push(s)},command:async()=>{throw new Error('no stack with a child')}})).rejects.toThrow('no stack with a child');
  expect(Object.keys(files).some(p=>p.includes('request'))).toBe(false);expect(released).toEqual([]);
 }
});

// F8: parallel opens queue behind an open in progress.
test('open waits for the open lock in 500ms steps up to its limit, then reports it as in progress',async()=>{
 const lockPath=`${root}/device-global/open.lock`;
 const make=(busyFor:number)=>{const files:Record<string,string>={[`${root}/device-global/slots.json`]:'[1]'};let left=busyFor;
  const io={...fakeFs(files),open:async(p:string)=>{if(p===lockPath&&left-->0){files[lockPath]=JSON.stringify({pid:process.pid});throw Object.assign(new Error('exists'),{code:'EEXIST'})}return{close:async()=>{}}}};
  return{files,io};};
 const pauses:number[]=[];
 const a=make(3);
 const result=await openGlobal(dev('new'),'app',{io:a.io,timeout:1000,pause:async ms=>{pauses.push(ms)},command:async name=>{if(name==='layout.show')fakePanel(a.files,1,'herdr-w1')}});
 expect(result.session).toBe('herdr-w1');expect(pauses.slice(0,3)).toEqual([500,500,500]);
 const b=make(1000);const waits:number[]=[];
 await expect(openGlobal(dev('new'),'app',{io:b.io,timeout:1000,lockWait:1000,pause:async ms=>{waits.push(ms)},command:async()=>{}})).rejects.toThrow('Another shared-device connection is in progress.');
 expect(waits).toEqual([500,500]);
});

// Panel side (main.js): the class is loaded the same way the physical test does, with its imports stubbed.
async function panel(over:any={}){
 const source=(await readFile(new URL('../defaults/mods/devices/main.js',import.meta.url),'utf8')).replace(/^import .*;\n/gm,'').replace('export default class Devices','class Devices');
 const store:Record<string,string>={},written:any[]=[],made:string[]=[];
 const names=['View','localStorage','fs','writeTextFile','readTextFile','appHome','connectGlobal','MAX_SLOTS','slotSubdir','layout','checking'];
 const connect=over.connectGlobal??(async(tools:any)=>{tools.opened=true});
 const Devices=new Function(...names,source+';return Devices;')(class{},{setItem:(k:string,v:string)=>{store[k]=v},getItem:(k:string)=>store[k]??null},
  {mkdir:async(p:string)=>{made.push(p)},unlink:async()=>{}},async(p:string,t:string)=>{written.push([p,t])},async()=>null,()=>'/h',connect,4,(n:number)=>n===1?'device-global':`device-global/slot-${n}`,
  ()=>({content:{mod:'devices',props:{global:true}}}),()=>false);
 const view=new Devices();
 const tools:any={opened:false,session:'herdr-1-old',node:'node',setSession(x:string){this.session=x}};
 Object.assign(view,{tools,global:true,managed:true,slot:2,controlDir:'/h/device-panels/herdr-1-old',globalDir:'/h/device-global/slot-2',owner:null,slotsError:'',devices:[],discover:async()=>{},app:{value:()=>'',set_value(){}}});
 return{view,tools,store,written,made,source};
}
test('a fresh global connect mints a new session id, persists it, and moves the control directory with it',async()=>{
 const {view,tools,store,written,made}=await panel();
 await view.connectRequest({id:'r1',device:'d',owner:'tNew'});
 expect(tools.session).not.toBe('herdr-1-old');expect(tools.session).toMatch(/^herdr-[0-9]+-[a-z0-9]+$/);
 expect(store['device-session']).toBe(tools.session);expect(view.controlDir).toBe(`/h/device-panels/${tools.session}`);expect(made).toContain(view.controlDir);
 expect(written.some(([p]:any)=>p==='/h/device-panels/herdr-1-old/rotated.json')).toBe(true);expect(view.owner).toBe('tNew');
 // Control: a second caller sharing the open device keeps the session and the claim.
 const kept=tools.session;await view.connectRequest({id:'r2',device:'d',owner:'tOther'});
 expect(tools.session).toBe(kept);expect(view.owner).toBe('tNew');
});
test('a reconnect that fails after a release leaves no claim on the slot',async()=>{
 const {view}=await panel({connectGlobal:async()=>{throw new Error('device gone')}});
 view.owner='tEvicted';
 await expect(view.connectRequest({id:'r1',device:'d',owner:'tNew'})).rejects.toThrow('device gone');
 expect(view.owner).toBeNull();
});
test('the owner is restored only for the session that is still connected, and is published with the slot status',async()=>{
 const {view,tools,written}=await panel();
 tools.opened=true;tools.connection=()=>({session:tools.session,opened:true});
 view.restoreOwner({opened:true,session:'herdr-1-old',owner:'tA'});expect(view.owner).toBe('tA');
 view.restoreOwner({opened:true,session:'herdr-other',owner:'tA'});expect(view.owner).toBeNull();
 view.restoreOwner({opened:false,session:'herdr-1-old',owner:'tA'});expect(view.owner).toBeNull();
 tools.opened=false;view.restoreOwner({opened:true,session:'herdr-1-old',owner:'tA'});expect(view.owner).toBeNull();
 tools.opened=true;view.owner='tA';await view.publish();
 const slotStatus=JSON.parse(written.find(([p]:any)=>p==='/h/device-global/slot-2/status.json')[1]);
 expect(slotStatus).toMatchObject({owner:'tA',global:true,slot:2,session:'herdr-1-old'});
});
test('init wires the restore ahead of the first publish, and every disconnect path clears the owner',async()=>{
 const {source}=await panel();const flat=(t:string)=>t.replace(/\s+/g,' ');
 const src=flat(source);
 // The persisted status is read before the first task publish can overwrite it, then applied after discover.
 expect(src.indexOf('const priorStatus')).toBeGreaterThan(-1);expect(src.indexOf('const priorStatus')).toBeLessThan(src.indexOf('this.task(cx, p.device'));
 expect(src).toContain('await this.discover(); this.restoreOwner(await priorStatus);');
 const closed=src.slice(src.indexOf('if (closed && this.tools.opened) {'),src.indexOf('await this.publish(); cx.notify();'));expect(closed).toContain('this.owner = null');
 const disconnect=src.slice(src.indexOf('"device-close"'),src.indexOf('"device-close"')+260);expect(disconnect).toContain('await tools.release(); this.owner = null;');
 const manual=src.slice(src.indexOf('"Connecting…"'),src.indexOf('"Connecting…"')+200);expect(manual).toContain('this.owner = null; if (this.global) await this.reassignSession();');
});
test('a failed slots.json write is shown in the panel, not swallowed, and clears when it succeeds',async()=>{
 const source=(await readFile(new URL('../defaults/mods/devices/main.js',import.meta.url),'utf8')).replace(/^import .*;\n/gm,'').replace('export default class Devices','class Devices');
 for(const fail of [true,false]){
  const Devices=new Function('View','localStorage','fs','writeTextFile','readTextFile','appHome','connectGlobal','MAX_SLOTS','slotSubdir','layout','checking',source+';return Devices;')(class{},{},{},async()=>{if(fail)throw new Error('disk full')},async()=>null,()=>'/h',null,4,(n:number)=>n===1?'device-global':`device-global/slot-${n}`,()=>({content:{mod:'devices',props:{global:true}}}),()=>false);
  const v=new Devices();Object.assign(v,{slot:1,tools:{opened:false},slotsError:'',slotList:[],slotNames:{}});
  let done:any;const cx:any={notify(){},spawn:(fn:any)=>{done=fn(cx)}};
  v.refreshSlots(cx);await done;
  if(fail){expect(v.slotsError).toContain('Could not publish the slot list');expect(v.slotsError).toContain('disk full');}else expect(v.slotsError).toBe('');
 }
});
