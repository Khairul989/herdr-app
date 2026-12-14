import { test, expect } from 'bun:test';
import { EventEmitter } from 'node:events';
import { LiveHub, HUB_VERSION, hubArgs, eventLog } from '../defaults/mods/devices/live.mjs';

function fixture(version = HUB_VERSION, timeoutMs = 1000) {
  const children: any[] = [], spawns: any[] = [];
  const hub = new LiveHub({ toolsRoot: '/tools with spaces', platform: 'ios', device: 'test-udid', timeoutMs,
    read: async () => JSON.stringify({ version }),
    spawnProcess: (command: string, args: string[], options: any) => {
      const child: any = new EventEmitter();
      Object.assign(child, { pid: 1000 + children.length, stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, signalCode: null, signals: [],
        kill(signal: string) { this.signals.push(signal); queueMicrotask(() => this.emit('exit', null, signal)); return true; } });
      children.push(child); spawns.push({ command, args, options }); return child;
    },
  });
  return { hub, children, spawns };
}

test('live server pins one device, binds only loopback, and requests continuous H.264', () => {
  const args = hubArgs({ platform: 'android', device: 'emulator-5584' });
  expect(args).toEqual(['--host','127.0.0.1','--port','0','--platform','android','--single-device','emulator-5584','--transport','h264','--hide-sidebar','--video-fps','60','--max-dimension','1280']);
  expect(() => hubArgs({ platform: 'other', device: 'id' })).toThrow();
  expect(() => hubArgs({ platform: 'ios', device: '--other-device' })).toThrow();
  expect(() => hubArgs({ platform: 'ios', device: '../device' })).toThrow();
});

test('ready URL survives split output, repeated starts reuse the owned server, and stop only signals that child', async () => {
  const f = fixture();
  const starting = f.hub.start();
  await Promise.resolve(); await Promise.resolve();
  f.children[0].stdout.emit('data', Buffer.from('Expo Device Hub ready\n  Lo'));
  f.children[0].stdout.emit('data', Buffer.from('cal: http://localhost:45'));
  expect(f.hub.status().running).toBe(false);
  f.children[0].stdout.emit('data', Buffer.from('678\n'));
  expect(await starting).toBe('http://127.0.0.1:45678/');
  expect(await f.hub.start()).toBe('http://127.0.0.1:45678/');
  expect(f.spawns).toHaveLength(1);
  expect(f.spawns[0].args[0]).toBe('/tools with spaces/node_modules/expo-device-hub/dist/server/cli.mjs');
  await f.hub.stop();
  expect(f.children[0].signals).toEqual(['SIGTERM']);
  expect(f.hub.status().running).toBe(false);
  await f.hub.stop();
  expect(f.children[0].signals).toEqual(['SIGTERM']);
});

test('a wrong package version cannot launch a process', async () => {
  const f = fixture('0.0.1');
  await expect(f.hub.start()).rejects.toThrow(HUB_VERSION);
  expect(f.spawns).toHaveLength(0);
});

test('startup failure and decoder-host exit cannot retain a ready URL', async () => {
  const f = fixture(); const starting = f.hub.start();
  await Promise.resolve(); await Promise.resolve();
  f.children[0].stderr.emit('data', Buffer.from('native helper unavailable'));
  f.children[0].emit('exit', 1, null);
  await expect(starting).rejects.toThrow('native helper unavailable');
  expect(f.hub.status().running).toBe(false);
  expect(f.hub.status().url).toBeNull();
});

test('startup timeout terminates its own server instead of leaving a hidden stream', async () => {
  const f = fixture(HUB_VERSION, 10);
  await expect(f.hub.start()).rejects.toThrow('did not become ready');
  expect(f.children[0].signals).toEqual(['SIGTERM']);
  expect(f.hub.status().running).toBe(false);
});

test('spawn failure without a PID rejects without trying to signal a process', async () => {
  const f = fixture(); const starting = f.hub.start();
  await Promise.resolve(); await Promise.resolve();
  f.children[0].pid = undefined;
  f.children[0].emit('error', new Error('node executable is missing'));
  await expect(starting).rejects.toThrow('node executable is missing');
  expect(f.children[0].signals).toEqual([]);
});

test('closing during package lookup cancels startup before any process can launch', async () => {
  const f = fixture();
  let release!: (value: string) => void;
  f.hub.read = () => new Promise(resolve => { release = resolve; });
  const starting = f.hub.start();
  await f.hub.stop();
  release(JSON.stringify({ version: HUB_VERSION }));
  await expect(starting).rejects.toThrow('canceled');
  expect(f.spawns).toHaveLength(0);
  expect(f.hub.status().running).toBe(false);
});

test('late readiness cannot revive a stream after a pane requests shutdown', async () => {
  const f = fixture(); const starting = f.hub.start();
  await Promise.resolve(); await Promise.resolve();
  const stopping = f.hub.stop();
  f.children[0].stdout.emit('data', Buffer.from('Local: http://localhost:45678\n'));
  await expect(starting).rejects.toThrow('stopped during startup');
  await stopping;
  expect(f.hub.status().url).toBeNull();
  expect(f.spawns).toHaveLength(1);
});

test('an owned capture server restarts behind the same browser origin, and shutdown cancels retries', async () => {
  const {serveLive} = await import('../defaults/mods/devices/live.mjs');
  const f = fixture();
  let closed = 0, target;
  const starting = serveLive(f.hub, {retryMs: 1, proxy: async get => {target = get; return {url:'http://127.0.0.1:49999/',close:async()=>{closed++;}};}});
  await Promise.resolve();await Promise.resolve();
  f.children[0].stdout.emit('data',Buffer.from('Local: http://localhost:45678\n'));
  const service = await starting; expect(service.url).toBe('http://127.0.0.1:49999/');expect(target()).toBe('http://127.0.0.1:45678/');
  f.children[0].emit('exit',1,null);expect(target()).toBeNull();
  await new Promise(resolve=>setTimeout(resolve,10));
  expect(f.children).toHaveLength(2);
  f.children[1].stdout.emit('data',Buffer.from('Local: http://localhost:45679\n'));
  await new Promise(resolve=>setTimeout(resolve,1));
  expect(target()).toBe('http://127.0.0.1:45679/');expect(service.url).toBe('http://127.0.0.1:49999/');
  await service.stop();await new Promise(resolve=>setTimeout(resolve,10));
  expect(closed).toBe(1);expect(f.children).toHaveLength(2);expect(f.children[1].signals).toEqual(['SIGTERM']);
});

test('stream proxy injects frame monitoring, forwards requests only to its owned host, and reports restart availability', async () => {
  const {createServer}=await import('node:http'), {streamProxy}=await import('../defaults/mods/devices/stream-proxy.mjs');
  const paths=[];
  const upstream=createServer((req,res)=>{paths.push(req.url);if(req.url==='/'){res.writeHead(200,{'content-type':'text/html'});res.end('<!doctype html><head></head><body>live</body>');}else{res.end('forwarded');}});
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  let address=`http://127.0.0.1:${upstream.address().port}/`;
  const proxy=await streamProxy(()=>address);
  try {
    const page=await (await fetch(proxy.url)).text();expect(page).toContain('<head><script src="/_herdr/stream-client.js"></script>');
    const script=await (await fetch(new URL('/_herdr/stream-client.js',proxy.url))).text();expect(script).toContain('CanvasRenderingContext2D');
    expect(await (await fetch(new URL('/_herdr/stream-health',proxy.url))).json()).toMatchObject({available:true});
    expect(await (await fetch(proxy.url+'//outside.invalid/same-host')).text()).toBe('forwarded');expect(paths.at(-1)).toEndWith('/same-host');
    const health = new URL('/_herdr/stream-health',proxy.url);
    await fetch(health,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({page:1,frames:17,status:'live',paintAgeMs:25})});
    expect((await (await fetch(health)).json()).client).toMatchObject({page:1,frames:17,status:'live',paintAgeMs:25});
    expect((await fetch(health,{method:'POST',body:JSON.stringify({frames:-1,status:'live'})})).status).toBe(400);
    await new Promise(resolve=>upstream.close(resolve));
    const failed=await fetch(proxy.url);expect(failed.status).toBe(503);expect(await failed.text()).toContain('data-herdr-reconnecting');
    address=null;
    expect(await (await fetch(new URL('/_herdr/stream-health',proxy.url))).json()).toMatchObject({available:false});
    const unavailable=await fetch(proxy.url);expect(unavailable.status).toBe(503);expect(await unavailable.text()).toContain('/_herdr/stream-client.js');
  }finally{await proxy.close();await new Promise(resolve=>upstream.close(resolve));}
});


test('visible stalled video recycles only its owned host, with a cooldown and cross-origin write rejection', async () => {
  const {streamProxy}=await import('../defaults/mods/devices/stream-proxy.mjs');
  let now=100000,restarts=0;
  const proxy=await streamProxy(()=>null,{clock:()=>now,onStall:()=>{restarts++;}}),health=new URL('/_herdr/stream-health',proxy.url);
  const report=async status=>{const response=await fetch(health,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({page:1,frames:10,paintAgeMs:0,visible:true,...status})});await response.json();};
  try {
    await report({status:'live'});now+=11000;
    await report({status:'reconnecting',visible:false});expect(restarts).toBe(0);
    await report({status:'reconnecting',paintAgeMs:11000});expect(restarts).toBe(1);
    now+=1000;await report({status:'reconnecting'});expect(restarts).toBe(1);
    now+=16000;await report({status:'reconnecting'});expect(restarts).toBe(2);
    const foreign=await fetch(health,{method:'POST',headers:{origin:'https://outside.invalid'},body:'{}'});expect(foreign.status).toBe(403);
  }finally{await proxy.close();}
});

// Runs the real viewer script against a manual clock: `advance` fires its
// 500 ms checks, `paint` draws a frame, `hidden` mimics a covered window.
function viewerClient() {
  const source = require('node:fs').readFileSync(require('node:path').join(import.meta.dir, '../defaults/mods/devices/stream-client.js'), 'utf8');
  // A real page's clock is past zero by its first paint; 0 would read as "never painted".
  let now = 1000, reloads = 0, reconnected = false, reconnectedAt: number | null = null;
  const intervals: { fn: () => void, every: number, next: number }[] = [];
  const element = () => ({ style: {}, dataset: {}, append() {}, prepend() {}, setAttribute() {}, isConnected: true, width: 0, height: 0, getContext: () => ({}) });
  const document: any = { hidden: false, body: { ...element(), dataset: {} }, createElement: element };
  class Ctx { canvas: any; drawImage() {} putImageData() {} }
  const posts: any[] = [], listeners: Record<string, () => void> = {};
  let available = true;
  const window: any = { fetch: async (_url: string, init?: any) => { if (init?.method === 'POST') posts.push({ at: now, ...JSON.parse(init.body) }); return { json: async () => ({ available }) }; } };
  const run = new Function('window', 'document', 'performance', 'setInterval', 'setTimeout', 'location', 'sessionStorage', 'CanvasRenderingContext2D', 'addEventListener', 'AbortSignal', source);
  run(window, document, { now: () => now }, (fn: () => void, every: number) => intervals.push({ fn, every, next: now + every }),
    (fn: () => void) => fn(), { reload: () => reloads++ }, { setItem() {}, getItem: () => null }, Ctx, (type: string, fn: () => void) => { listeners[type] = fn; }, { timeout: () => undefined });
  const canvas = { width: 1206, height: 2622, isConnected: true };
  return {
    document, posts, setAvailable(value: boolean) { available = value; }, now: () => now,
    show() { document.hidden = false; listeners.visibilitychange?.(); },
    // Time passes with timers throttled: each due timer fires once, 100 ms later.
    idle(ms: number) { now += ms; for (const t of intervals) if (t.next <= now) t.next = now + 100; },
    reloads: () => reloads, reconnected: () => reconnected, reconnectedAt: () => reconnectedAt, status: () => window.__herdrVideo.status,
    paint() { const ctx = new Ctx(); ctx.canvas = canvas; ctx.drawImage(); },
    async advance(ms: number, step = 500) {
      for (const end = now + ms; now < end;) { now = Math.min(end, now + step); for (const t of intervals) while (t.next <= now) { t.next += t.every; t.fn(); } reconnected ||= window.__herdrVideo.status === 'reconnecting'; if (reconnected && reconnectedAt === null) reconnectedAt = now; for (let i = 0; i < 10; i++) await Promise.resolve(); }
    },
  };
}

test('video that was hidden is not treated as stalled when it becomes visible again', async () => {
  const client = viewerClient();
  client.paint(); await client.advance(1000);
  client.document.hidden = true; await client.advance(10000);
  client.document.hidden = false; await client.advance(1000); client.paint();
  expect(client.reconnected()).toBe(false);
  expect(client.reloads()).toBe(0);
});

test('a page whose checks were throttled restarts its stall clock instead of reconnecting', async () => {
  const client = viewerClient();
  client.paint(); await client.advance(1000);
  await client.advance(10000, 10000); // one late tick, as when the window is occluded
  await client.advance(1000); client.paint();
  expect(client.reconnected()).toBe(false);
  expect(client.reloads()).toBe(0);
});

test('visible video that stops painting still reconnects', async () => {
  const client = viewerClient();
  client.paint(); await client.advance(5000);
  expect(client.reconnected()).toBe(true);
  expect(client.reloads()).toBe(1);
});

test('a reconnect is reported at once, with how long ago the page came back into view', async () => {
  const client = viewerClient();
  client.paint(); await client.advance(1000);
  client.document.hidden = true; await client.advance(5000);
  client.document.hidden = false; await client.advance(250);
  const before = client.posts.length;
  await client.advance(4000); // visible, no paints: stalls after 3.5 s
  const report = client.posts.slice(before).find(post => post.status === 'reconnecting');
  expect(report).toBeDefined();
  expect(report.sinceResumeMs).toBeGreaterThanOrEqual(3500);
  expect(report.sinceResumeMs).toBeLessThan(4500);
  // Sent by recover itself, not left to the next two-second report.
  expect(report.at).toBe(client.reconnectedAt());
});

test('the stream proxy records new pages, status changes and capture restarts, and nothing for a steady viewer', async () => {
  const {streamProxy}=await import('../defaults/mods/devices/stream-proxy.mjs');
  let now=100000; const events: any[]=[];
  const proxy=await streamProxy(()=>null,{clock:()=>now,onStall:()=>{},onEvent:(e:any)=>events.push(e)}),health=new URL('/_herdr/stream-health',proxy.url);
  const report=async (status:any)=>{const response=await fetch(health,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({page:1,frames:10,paintAgeMs:0,visible:true,...status})});await response.json();};
  try {
    await report({status:'live'}); await report({status:'live',frames:20}); await report({status:'live',frames:30});
    expect(events.map(e=>e.event)).toEqual(['page']);
    now+=11000; await report({status:'reconnecting',frames:30,paintAgeMs:11000,sinceResumeMs:4000});
    expect(events.map(e=>e.event)).toEqual(['page','status','recycle']);
    expect(events[1]).toMatchObject({status:'reconnecting',paintAgeMs:11000,sinceResumeMs:4000,visible:true});
    expect(events[2].sinceHealthyMs).toBe(11000);
    await report({page:2,status:'connecting',frames:0});
    expect(events.at(-1)).toMatchObject({event:'page',page:2,status:'connecting'});
  }finally{await proxy.close();}
});

test('the event log appends one line per record and rotates instead of growing without bound', async () => {
  const {mkdtemp,readFile,rm}=await import('node:fs/promises'); const {tmpdir}=await import('node:os');
  const root=await mkdtemp(require('node:path').join(tmpdir(),'herdr-events-'));
  try {
    const {path,log}=eventLog({toolsRoot:root,device:'udid',platform:'ios'},{limit:300,clock:()=>new Date(0)});
    await log({event:'page',page:1}); await log({event:'status',status:'reconnecting'});
    const lines=(await readFile(path,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    expect(lines).toEqual([{at:'1970-01-01T00:00:00.000Z',device:'udid',platform:'ios',event:'page',page:1},{at:'1970-01-01T00:00:00.000Z',device:'udid',platform:'ios',event:'status',status:'reconnecting'}]);
    await log({event:'recycle',padding:'x'.repeat(120)});
    expect((await readFile(`${path}.1`,'utf8')).trim().split('\n')).toHaveLength(2);
    expect((await readFile(path,'utf8')).trim().split('\n')).toHaveLength(1);
  }finally{await rm(root,{recursive:true,force:true});}
});

test('the stall clock starts when the page is shown, not at the next check', async () => {
  const client = viewerClient();
  client.paint(); await client.advance(1000);
  client.document.hidden = true; await client.advance(5000);
  client.idle(1900); // shown 1.9 s after the last hidden check; the next check is not late enough to count as throttled
  const shownAt = client.now(); client.show();
  await client.advance(4000, 100);
  const report = client.posts.find(post => post.status === 'reconnecting');
  expect(report.at - shownAt).toBeGreaterThanOrEqual(3500);
  expect(report.sinceResumeMs).toBe(report.at - shownAt);
});

test('a brief hide during an established reconnect does not postpone the reload', async () => {
  const client = viewerClient();
  client.setAvailable(false); // capture host down: the viewer waits instead of reloading
  client.paint(); await client.advance(5000);
  expect(client.reconnected()).toBe(true); expect(client.reloads()).toBe(0);
  await client.advance(3000, 3000); // one late check while reconnecting
  client.setAvailable(true); await client.advance(1000);
  expect(client.reloads()).toBe(1);
});

test('two viewers on one proxy log each page once, not on every alternating report', async () => {
  const {streamProxy}=await import('../defaults/mods/devices/stream-proxy.mjs');
  const events: any[]=[];
  const proxy=await streamProxy(()=>null,{onEvent:(e:any)=>events.push(e)}),health=new URL('/_herdr/stream-health',proxy.url);
  const report=async (page:number)=>{const response=await fetch(health,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({page,frames:10,paintAgeMs:0,visible:true,status:'live'})});await response.json();};
  try { for (let i=0;i<4;i++){await report(1);await report(2);} expect(events.map(e=>[e.event,e.page])).toEqual([['page',1],['page',2]]); }
  finally{await proxy.close();}
});

test('the event log keeps every line of an un-awaited burst across a rotation', async () => {
  const {mkdtemp,readFile,rm}=await import('node:fs/promises'); const {tmpdir}=await import('node:os');
  const root=await mkdtemp(require('node:path').join(tmpdir(),'herdr-events-'));
  try {
    const {path,log}=eventLog({toolsRoot:root,device:'udid',platform:'ios'},{limit:400,clock:()=>new Date(0)});
    const writes=[]; for (let i=0;i<8;i++) writes.push(log({event:'status',n:i})); await Promise.all(writes);
    const read=async (file:string)=>(await readFile(file,'utf8').catch(()=>'')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line).n);
    const kept=[...await read(`${path}.1`),...await read(path)];
    expect(kept).toEqual(kept.slice().sort((a,b)=>a-b)); // order preserved
    expect(kept.at(-1)).toBe(7); expect((await read(path)).length).toBeGreaterThan(0);
  }finally{await rm(root,{recursive:true,force:true});}
});
