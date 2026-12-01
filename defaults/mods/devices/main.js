import { View, div, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextView } from "gpui-base";
import { DeviceView, exec, appHome, props, theme, watchFolder, readTextFile, writeTextFile, nextCommand, layout, run, checking } from "herdr";
import * as fs from "fs/promises";
import { DeviceSession, VERSION } from "./device.js";
import { connectGlobal, MAX_SLOTS, slotChild, slotSubdir } from "./global.js";

const deviceKey = device => device ? `${device.platform}:${device.kind}:${device.id}` : "";

// Slots the shown layout has: every global Devices block, with `slot` defaulting to 1.
function layoutSlots(node, found = new Set()) {
  if (node?.content?.mod === "devices" && node.content.props?.global) found.add(node.content.props.slot ?? 1);
  for (const child of node?.children ?? []) layoutSlots(child, found);
  return found;
}

export default class Devices extends View {
  init(_props, cx) {
    const p = props() ?? {};
    const saved = p.session ?? localStorage.getItem("device-session");
    if (p.session && !/^herdr-[0-9]+-[a-z0-9]+$/.test(p.session)) throw new Error("Invalid device panel session.");
    const session = /^herdr-[0-9]+-[a-z0-9]+$/.test(saved ?? "") ? saved : `herdr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    localStorage.setItem("device-session", session);
    this.tools = new DeviceSession({ exec, fs, root: appHome(), session, node: p.node, npm: p.npm, cli: p.cli });
    this.devices = [];
    this.busy = false;
    this.error = "";
    this.status = "";
    this.details = "";
    this.showInstructions = false;
    this.showControls = Boolean(p.global);
    this.global = Boolean(p.global);
    this.requestId = this.global ? localStorage.getItem("global-request") : null;
    this.managed = Boolean(p.agent || p.global);
    this.controlDir = `${appHome()}/device-panels/${session}`;
    this.slot = Number.isInteger(p.slot) && p.slot >= 1 && p.slot <= MAX_SLOTS ? p.slot : 1;
    this.globalDir = `${appHome()}/${slotSubdir(this.slot)}`;
    this.owner = null;
    this.slotsError = "";
    // Read before the first publish below rewrites status.json with no owner (the app may have restarted).
    const priorStatus = this.global ? readTextFile(`${this.globalDir}/status.json`).then(text => text ? JSON.parse(text) : null).catch(() => null) : Promise.resolve(null);
    this.slotNames = {};
    this.slotList = [];
    this.width = 360;
    this.liveReady = false;
    this.liveBusy = false;
    this.liveError = "";
    this.showCapture = false;
    this.liveRevision = 0;
    this.app = InputState.new({ value: p.app ?? localStorage.getItem("device-app") ?? "", placeholder: "App bundle ID or package (optional)" });
    this.target = InputState.new({ placeholder: '@ref, label="Button", or x y' });
    this.text = InputState.new({ placeholder: "Text to type into focused field" });
    this.task(cx, p.device ? "Opening device…" : "Looking for devices…", async () => {
      await this.discover();
      this.restoreOwner(await priorStatus);
      if (p.device && localStorage.getItem("device-autostart") !== session) {
        localStorage.setItem("device-autostart", session);
        await this.tools.connect(this.devices, p.device, p.platform, this.app.value());
      } else if (this.tools.opened) await this.tools.capture();
    });
    if (this.managed) cx.spawn(async (cx) => {
      try {
        await fs.mkdir(this.controlDir, { recursive: true });
        const marker = await readTextFile(`${this.controlDir}/preview.json`);
        this.previewRevision = marker ? JSON.parse(marker).revision : null;
        for (;;) {
          await watchFolder(this.controlDir);
          if (this.busy) continue;
          const closed = await readTextFile(`${this.controlDir}/closed.json`);
          if (closed && this.tools.opened) {
            this.tools.opened = false; this.tools.frame = null; this.details = ""; this.error = ""; this.requestRejected = false; this.owner = null;
            if (this.global) this.showControls = true;
            await this.publish(); cx.notify();
          }
          const text = await readTextFile(`${this.controlDir}/preview.json`);
          const revision = text ? JSON.parse(text).revision : null;
          if (revision && revision !== this.previewRevision && this.tools.opened) {
            await this.tools.importPreview(`${this.controlDir}/screen.png`);
            this.previewRevision = revision; await this.publish(); cx.notify();
          }
        }
      } catch (error) { this.error = `Session updates stopped: ${error}`; cx.notify(); }
    });
    if (this.global) cx.spawn(async (cx) => {
      await fs.mkdir(this.globalDir, { recursive: true });
      for (;;) {
        const text = await readTextFile(`${this.globalDir}/request.json`);
        const request = text ? JSON.parse(text) : null;
        if (request && request.id !== this.requestId && !this.busy) {
          this.requestId = request.id;
          localStorage.setItem("global-request", request.id);
          this.task(cx, "Connecting shared device…", () => this.connectRequest(request));
        }
        await watchFolder(this.globalDir);
      }
    });
    if (this.global) {
      this.refreshSlots(cx);
      cx.timer.every(2000, (cx) => this.refreshSlots(cx));
    }
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "refresh") this.task(cx, "Restoring device session…", async () => {
          await this.discover();
          if (this.tools.opened) await this.tools.capture();
          this.liveRevision++;
        });
        if (command === "open" && p.device) this.task(cx, "Opening device…", async () => {
          await this.discover();
          await this.tools.connect(this.devices, p.device, p.platform, this.app.value());
        });
      }
    });
  }

  async connectRequest(request) {
    this.tools.node = request.node || this.tools.node;
    await this.discover();
    const fresh = !this.tools.opened;
    // A new connection is a new session identity; the claim is also reset so a failed
    // connect never leaves the evicted agent's claim on the slot.
    if (fresh) { this.owner = null; await this.reassignSession(); }
    await connectGlobal(this.tools, this.devices, request, this.app.value());
    // The first caller keeps the claim; later callers sharing the device never move it.
    if (fresh) this.owner = request.owner ?? null;
    if (request.app) this.app.set_value(request.app);
    await fs.unlink(`${this.controlDir}/closed.json`).catch(() => {});
    this.showControls = false;
  }

  // Mints a new session id for this slot and moves the control directory with it.
  async reassignSession() {
    const old = this.controlDir;
    const session = `herdr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.tools.setSession(session);
    localStorage.setItem("device-session", session);
    this.controlDir = `${appHome()}/device-panels/${session}`;
    this.previewRevision = null;
    await fs.mkdir(this.controlDir, { recursive: true });
    // The control watcher is parked on the old directory; touching it makes it follow the new one.
    const path = `${old}/rotated.json`;
    await writeTextFile(path, JSON.stringify({ session }), await readTextFile(path));
  }

  // The claim survives a panel restart only while the same session is still connected.
  restoreOwner(status) {
    this.owner = this.tools.opened && status?.opened && status.session === this.tools.session ? status.owner ?? null : null;
  }

  async publish() {
    if (!this.managed) return;
    await fs.mkdir(this.controlDir, { recursive: true });
    const path = `${this.controlDir}/status.json`;
    const value = { ...this.tools.connection(), status: this.detached ? "detached" : this.error && !this.requestRejected ? "error" : this.busy ? "busy" : "ready", error: this.error, global: this.global, slot: this.slot, owner: this.tools.opened ? this.owner : null, app: this.app.value(), preview: this.tools.frame?.path ?? null, previewRevision: this.previewRevision ?? null };
    await writeTextFile(path, JSON.stringify(value), await readTextFile(path));
    if (this.global) {
      const globalPath = `${this.globalDir}/status.json`;
      await fs.mkdir(this.globalDir, { recursive: true });
      await writeTextFile(globalPath, JSON.stringify({ ...value, status: this.requestRejected ? "error" : value.status, requestId: this.requestId ?? null }), await readTextFile(globalPath));
    }
  }

  // Reads the sibling slots' published status (a slot never shown has no file: it is empty).
  refreshSlots(cx) {
    if (checking()) return;
    cx.spawn(async (cx) => {
      const list = [...layoutSlots(layout())].filter(n => n >= 1 && n <= MAX_SLOTS).sort((a, b) => a - b);
      const names = {};
      for (const n of list) {
        if (n === this.slot) { names[n] = this.tools.opened ? this.tools.device?.name ?? null : null; continue; }
        try {
          const status = JSON.parse(await readTextFile(`${appHome()}/${slotSubdir(n)}/status.json`));
          names[n] = status.opened ? status.device?.name ?? status.device?.id ?? null : null;
        } catch { names[n] = null; }
      }
      // Slot 1 tells the agent helper which slots this layout has.
      if (this.slot === 1) {
        const path = `${appHome()}/device-global/slots.json`;
        // Shown in the panel only: this.error would flip the published status and block agent commands.
        let failure = "";
        try { await writeTextFile(path, JSON.stringify(list), await readTextFile(path)); }
        catch (error) { failure = `Could not publish the slot list, so agents may pick a slot this layout lacks: ${error}`; }
        if (failure !== this.slotsError) { this.slotsError = failure; cx.notify(); }
      }
      if (JSON.stringify([list, names]) !== JSON.stringify([this.slotList, this.slotNames])) { this.slotList = list; this.slotNames = names; cx.notify(); }
    });
  }

  slotStrip() {
    const t = theme();
    return h_flex().gap(4).flex_wrap().children(this.slotList.map(n => div().id(`device-slot-${n}`).px(8).py(4).rounded(4).max_w(150).truncate()
      .bg(n === this.slot ? t.selected : t.raised).text_color(n === this.slot ? t.foreground : t.muted)
      .on_click(() => run("layout.select", { stack: "panel-body", child: slotChild(n) }))
      .child(`${n} · ${this.slotNames[n] ?? "empty"}`)));
  }

  async discover() {
    this.devices = await this.tools.list();
    await this.tools.restore(this.devices);
  }

  async close() {
    this.detached = true;
    await this.publish();
  }

  task(cx, label, work) {
    if (this.busy) return;
    this.busy = true;
    this.status = label;
    this.error = "";
    this.requestRejected = false;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.publish(); await this.tools.exclusive(work);
        const key = deviceKey(this.tools.device);
        if (key !== this.liveDevice) {
          this.liveDevice = key; this.liveReady = false; this.liveError = ""; this.showCapture = false;
        }
        if (this.tools.opened && !(this.tools.device.platform === "ios" && this.tools.device.kind === "device")) {
          await this.tools.ensureLiveTools(); this.liveReady = true;
        }
      }
      catch (error) { this.error = String(error); this.requestRejected = error.code === "GLOBAL_CONNECTED"; }
      this.busy = false;
      this.status = "";
      localStorage.setItem("device-app", this.app.value());
      try { await this.publish(); } catch (error) { this.error = String(error); }
      cx.notify();
    });
  }

  startPhysicalVideo(cx) {
    if (this.liveBusy) return;
    this.showCapture = false;
    const key = deviceKey(this.tools.device);
    if (this.liveReady && this.liveDevice === key) { this.liveRevision++; cx.notify(); return; }
    this.liveBusy = true; this.liveError = "";
    cx.notify();
    cx.spawn(async cx => {
      try {
        await this.tools.ensureLiveTools();
        if (deviceKey(this.tools.device) === key) { this.liveDevice = key; this.liveReady = true; }
      } catch (error) {
        // Optional video setup must never poison the shared agent app session.
        if (deviceKey(this.tools.device) === key) this.liveError = String(error);
      } finally { this.liveBusy = false; cx.notify(); }
    });
  }

  button(id, label, enabled, action) {
    const t = theme();
    return div().id(id).px(8).py(6).rounded(4).bg(t.raised).text_color(enabled && !this.busy ? t.foreground : t.dim)
      .on_click((_e, cx) => { if (enabled && !this.busy) action(cx); }).child(label);
  }

  input(state) {
    const t = theme();
    return Input.new(state).h(32).px(8).rounded(4).border(1).border_color(t.input).bg(t.background).text_color(t.foreground);
  }

  controls() {
    const t = theme(), tools = this.tools, active = tools.opened;
    return v_flex().gap(8)
      .child(div().child("1. Choose a device"))
      .child(h_flex().gap(6)
        .child(this.button("devices-refresh", "Refresh device list", true, cx => this.task(cx, "Looking for devices…", () => this.discover())))
        .child(this.button("devices-install", "Install / repair tools", !active && !tools.customCli, cx => this.task(cx, "Installing device tools…", async () => { await tools.install(); await this.discover(); }))))
      .child(div().text_color(t.muted).child(`Refresh lists local phones and simulators. Install / repair downloads device tools ${VERSION}.`))
      .when(this.devices.length === 0, el => el.child(div().text_color(t.muted).child("No devices listed. Refresh after connecting a phone or creating a simulator in Xcode / Android Studio.")))
      .child(v_flex().id("device-list").max_h(140).flex_none().gap(4).overflow_y_scrollbar().children(this.devices.map((d, i) =>
        this.button(`device-${i}`, `${tools.device?.id === d.id && tools.device?.platform === d.platform ? "Selected: " : ""}${d.name} · ${d.platform} ${d.osVersion ?? ""} · ${d.kind === "device" ? "physical" : d.kind} · ${d.booted === false ? "stopped · " : ""}${d.id.slice(-8)}`, !active, cx => {
          tools.select(d); this.liveReady = false; this.liveError = ""; this.showCapture = false; this.details = ""; cx.notify();
        }))))
      .child(div().child("2. App to open (optional)"))
      .child(this.input(this.app))
      .child(div().text_color(t.muted).child("Use an installed app ID, such as com.example.app, or leave blank to view the device. Stopped Android emulators start in the background."))
      .child(this.button("device-open", "Connect device", Boolean(tools.device) && !active, cx => this.task(cx, "Connecting…", async () => {
        this.owner = null;
        if (this.global) await this.reassignSession();
        if (this.app.value().trim()) await tools.open(this.app.value()); else await tools.openDevice();
        await fs.unlink(`${this.controlDir}/closed.json`).catch(() => {});
        if (this.global) this.showControls = false;
      })))
      .when(tools.device?.kind === "device" && tools.device?.platform === "ios", el => el.child(div().text_color(t.muted).child("iPhone: trust this Mac, enable Developer Mode, and configure XCTest runner signing.")))
      .when(active, el => el.child(div().child("Manual input — you can also tap and type directly in the live screen.")))
      .child(this.button("device-snapshot", "Inspect screen text", active, cx => this.task(cx, "Reading UI…", async () => { this.details = JSON.stringify(await tools.snapshot(), null, 2); })))
      .child(div().text_color(t.muted).child("Lists buttons, text and target refs for automation. It does not refresh the video."))
      .child(this.input(this.target))
      .child(h_flex().gap(6)
        .child(this.button("device-click", "Tap target", active, cx => this.task(cx, "Tapping…", async () => { this.details = ""; await tools.act("click", this.target.value()); })))
        .children(["up", "down", "back"].map(command => this.button(`device-${command}`, command === "back" ? "Back" : `Scroll ${command}`, active, cx => this.task(cx, "Sending input…", async () => { this.details = ""; await tools.act(command); })))))
      .child(this.input(this.text))
      .child(this.button("device-type", "Type text", active, cx => this.task(cx, "Typing…", async () => { this.details = ""; await tools.act("type", this.text.value()); })))
      .when(Boolean(this.details), el => el.child(div().child(this.details)));
  }

  render() {
    const t = theme(), tools = this.tools, active = tools.opened, frame = tools.frame;
    const liveReady = this.liveReady && this.liveDevice === deviceKey(tools.device);
    const physical = tools.device?.platform === "ios" && tools.device?.kind === "device";
    const captureOnly = physical && (!liveReady || this.showCapture);
    const width = frame ? Math.min(Math.max(80, this.width - 24), 360, Math.max(200, (this.height ?? 850) - 160) * frame.width / frame.height) : 0;
    return v_flex().id("devices").size_full().bg(t.surface).text_color(t.foreground).text_size(12)
      .on_size_change((s, cx) => { if (this.width !== s.width || this.height !== s.height) { this.width = s.width; this.height = s.height; cx.notify(); } })
      .p(12).gap(8)
      .when(this.global && this.slotList.length > 1, el => el.child(this.slotStrip()))
      .child(div().text_size(15).font_semibold().child(tools.device?.name ?? "Devices"))
      .child(h_flex().gap(6).flex_wrap()
        .child(this.button("device-controls", this.showControls ? "Hide setup" : "Setup & input", true, cx => { this.showControls = !this.showControls; cx.notify(); }))
        .child(this.button("device-capture", physical ? "Refresh capture" : "Restart video", active, cx => {
          if (physical) { this.showCapture = true; this.task(cx, "Capturing screen…", () => tools.capture()); }
          else { this.liveRevision++; cx.notify(); }
        }))
        .when(physical, el => el.child(this.button("device-live-start", liveReady ? this.showCapture ? "Show live video" : "Restart video" : "Start live video", active && !this.liveBusy, cx => this.startPhysicalVideo(cx))))
        .child(this.button("device-close", "Disconnect", active, cx => this.task(cx, "Closing app session…", async () => { await tools.release(); this.owner = null; this.details = ""; if (this.global) this.showControls = true; }))))
      .when(active && physical, el => el.child(div().text_color(t.muted).child("Experimental live iPhone video. Start live video to enable it; tap or drag the screen. Use Setup & input for text. Refresh capture switches to a screenshot.")))
      .when(Boolean(this.status), el => el.child(div().text_color(t.muted).child(this.status)))
      .when(this.liveBusy, el => el.child(div().text_color(t.muted).child("Preparing real-iPhone video tools (first use builds the native adapter)…")))
      .when(Boolean(this.liveError), el => el.child(div().text_color(t.blocked).child(this.liveError)))
      .when(Boolean(this.error), el => el.child(div().text_color(t.blocked).child(this.error)))
      .when(Boolean(this.slotsError), el => el.child(div().text_color(t.blocked).child(this.slotsError)))
      .when(Boolean(tools.device), el => el.child(
        DeviceView.new(`live-${tools.device.id}-${this.liveRevision}`, { session: tools.session, active: active && liveReady && !captureOnly, node: tools.node, script: `${appHome()}/mods/devices/${physical ? "physical.mjs" : "live.mjs"}`, toolsRoot: `${appHome()}/device-tools`, platform: tools.device.platform, device: tools.device.id })
          .when(active && liveReady && !captureOnly, el => el.size_full().flex_1().min_h(180))
          .when(!active || !liveReady || captureOnly, el => el.h(0).min_h(0).flex_none())))
      .when(Boolean(frame) && captureOnly, el => el.child(v_flex().items_center().gap(6)
        .child(image(frame.path).w(width).h(width * frame.height / frame.width).flex_none())
        .child(div().text_color(t.dim).child(`Physical iPhone capture at ${frame.capturedAt} · screenshot`))))
      .when(!frame && !this.busy, el => el.child(v_flex().py(32).gap(8)
        .child(div().child(this.global ? "Connect a device here. Its connection is shared across all workspaces." : "Your agent opens a device here and tests the app beside its terminal."))
        .child(div().text_color(t.muted).child("Choose a device in Setup & input, then connect. You and your agent share its live screen."))))
      .when(this.showControls, el => el.child(v_flex().max_h(300).overflow_y_scrollbar().child(this.controls())))
      .child(this.button("device-instructions", this.showInstructions ? "Hide agent instructions" : "Show agent instructions", true, cx => { this.showInstructions = !this.showInstructions; cx.notify(); }))
      .when(this.showInstructions, el => el.child(TextView.markdown("device-agent-commands", this.agentInstructions()).selectable(true)))
      .child(div().text_color(t.dim).child(this.global ? "Shared across all workspaces · hiding this panel keeps the device connected." : "Click the live screen to control it · closing this pane stops its stream and leaves the app session running."));
  }

  agentInstructions() {
    const helper = `${appHome()}/mods/devices/agent.mjs`;
    if (this.global) return `Agent helper: ${this.tools.node} ${helper}\n\nUse show to reveal this panel, devices to list targets, or open --device EXACT_ID --app APP_ID to connect a slot (this panel has up to four, one device each). open returns your session: use run SESSION snapshot -i, run SESSION click @e1 or run SESSION key enter --snapshot --compact, and disconnect with close SESSION. current works only while one slot is connected.\n\nBuild/install Flutter separately. Coordinate input with other agents and the person using the live screen.`;
    if (!this.managed) return `Use ${this.tools.node} ${helper} devices to list devices. Then open --device EXACT_ID --app APP_ID to open the live device beside your agent terminal. The helper returns its session for subsequent run commands.`;
    return `Agent helper: ${this.tools.node} ${helper}\n\nList devices with: devices\n\nOpen beside your terminal with: open --device EXACT_ID --app APP_ID\n\nDrive this panel with: run ${this.tools.session} snapshot -i\n\nThen: run ${this.tools.session} click @e1\n\nFinish with: close ${this.tools.session}\n\nBuild and install the Flutter app first. Coordinate manual and agent input. The live view updates continuously; each run also returns capture evidence. Refs are examples; inspect the UI first.`;
  }
}
