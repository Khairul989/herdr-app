import { chooseDevice } from "./device.js";

export async function connectGlobal(tools, devices, request, app) {
  const device = chooseDevice(devices, request.device, request.platform);
  if (tools.opened) {
    if (tools.device.id !== device.id || tools.device.platform !== device.platform || request.app && request.app !== app) {
      const error = new Error("A different device or app is connected globally. Disconnect it explicitly before switching.");
      error.code = "GLOBAL_CONNECTED";
      throw error;
    }
    return tools.capture();
  }
  return tools.connect(devices, device.id, device.platform, request.app || "");
}

export const MAX_SLOTS = 4;

// Slot 1 keeps the original device-global/ directory so existing layouts and installed helpers keep working.
export const slotSubdir = slot => slot === 1 ? "device-global" : `device-global/slot-${slot}`;
export const slotChild = slot => slot === 1 ? "devices" : `devices-${slot}`;

// A slot whose session took an agent command this recently is mid-work, whatever its owner terminal says.
export const ACTIVE_MS = 60000;

function describe(slot, now) {
  const who = slot.probeError ? `could not verify owner idle: ${slot.probeError}` : `held by ${slot.owner ? `terminal ${slot.owner}` : "the user"}`;
  const active = slot.lastActive && now - slot.lastActive < ACTIVE_MS ? `, active ${Math.max(0, Math.round((now - slot.lastActive) / 1000))}s ago` : "";
  return `slot ${slot.slot} (${slot.device?.name ?? slot.device?.id ?? "unknown device"}, ${who}${active})`;
}

// Decides where an agent's `open` lands. slots: [{slot, opened, device, owner, used, lastActive, probeError}] for
// every slot the layout has. Pure: `isIdle(owner)` and `now` are the only outside knowledge. An owner of null means
// the user connected it by hand, so such a slot is never released automatically; neither is one an agent used
// within ACTIVE_MS (lastActive, epoch ms).
export function pickSlot(slots, device, { isIdle, now = Date.now() }) {
  const ordered = [...slots].sort((a, b) => a.slot - b.slot);
  const same = ordered.find(s => s.opened && s.device?.id === device.id && s.device?.platform === device.platform);
  if (same) return { slot: same.slot, action: "reuse" };
  const free = ordered.find(s => !s.opened);
  if (free) return { slot: free.slot, action: "connect" };
  const recent = s => s.lastActive && now - s.lastActive < ACTIVE_MS;
  const stale = ordered.filter(s => s.owner != null && !recent(s) && isIdle(s.owner)).sort((a, b) => a.used - b.used)[0];
  if (stale) return { slot: stale.slot, action: "release" };
  const error = new Error(`Every device slot is in use: ${ordered.map(s => describe(s, now)).join("; ")}. Wait for one to finish or ask its holder to disconnect.`);
  error.code = "DEVICE_IN_USE";
  error.holders = ordered.map(s => ({ slot: s.slot, device: s.device ?? null, owner: s.owner ?? null }));
  throw error;
}
