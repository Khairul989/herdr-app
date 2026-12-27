import { test, expect } from "bun:test";
import { driveSteps } from "../defaults/mods/devices/agent.mjs";
import { parseSteps, runSteps, splitStep, stepsReport } from "../defaults/mods/devices/steps.mjs";

// A fake app: `screens` is the sequence of frames seen, one per snapshot; the last one stays.
function fake(screens: any[][]) {
  const calls: string[][] = [];
  let at = -1, clock = 0;
  const call = async (args: string[], evidence = false) => {
    calls.push(evidence ? [...args, "EVIDENCE"] : args);
    clock += 10;
    if (args[0] === "snapshot") { at++; return { result: { nodes: screens[Math.min(at, screens.length - 1)] }, preview: "/p.png" }; }
    if (args[0] === "get") {
      const found = screens[Math.min(at, screens.length - 1)].filter(n => `label="${n.label}"` === args[2]);
      if (found.length !== 1) throw new Error(found.length ? "Selector is ambiguous; use a fresh @ref." : "Ref belongs to an expired ref frame or target is absent; inspect a fresh snapshot.");
      return { result: { node: found[0] } };
    }
    return { result: {} };
  };
  return { calls, deps: { call, timeout: 1000, now: () => clock, pause: async (ms: number) => { clock += ms; } } };
}
const node = (label: string, y = 0, extra = {}) => ({ label, type: "Button", rect: { x: 0, y, width: 10, height: 10 }, ...extra });
const inputs = (calls: string[][]) => calls.filter(c => !["snapshot", "get"].includes(c[0]));

test("words keep selector quotes and drop wrapping ones", () => {
  expect(splitStep(`fill label="Your name" "Nia \\"N\\" Araya"`)).toEqual(["fill", `label="Your name"`, `Nia "N" Araya`]);
  expect(splitStep(`click 'label="Log Out" role=button'`)).toEqual(["click", `label="Log Out" role=button`]);
  expect(splitStep(`fill id=q ""`)).toEqual(["fill", "id=q", ""]);
  expect(() => splitStep(`click label="Log`)).toThrow("Unclosed");
});

test("the whole file is checked before anything runs", () => {
  expect(parseSteps(`# note\n\nclick label="A"\n`)).toEqual([{ line: 3, text: `click label="A"`, args: ["click", `label="A"`] }]);
  expect(() => parseSteps(`click label="A"\nclick @e12`)).toThrow("Line 2: refs expire");
  expect(() => parseSteps(`wait soon`)).toThrow("Line 1: use wait");
  expect(() => parseSteps(`# only a note`)).toThrow("No steps");
});

test("a target is tapped only once it has appeared and stopped moving", async () => {
  const app = fake([[], [node("Go", 90)], [node("Go", 40)], [node("Go", 40, { rect: { height: 10, y: 40, x: 0, width: 10 } })]]);
  const report = await runSteps(parseSteps(`click label="Go"`), app.deps);
  expect(report.ok).toBe(true);
  expect(app.calls.findIndex(c => c[0] === "click")).toBe(8);
  expect(app.calls.at(-1)).toEqual(["snapshot", "-i", "EVIDENCE"]);
});

test("the first failure stops the run and says what was not run", async () => {
  const app = fake([[node("Go")]]);
  const report = await runSteps(parseSteps(`click label="Go"\nclick label="Gone"\nclick label="Go"`), app.deps);
  expect(inputs(app.calls)).toEqual([["click", `label="Go"`]]);
  const text = stepsReport(report);
  expect(text).toContain("FAILED at step 2 of 3; 1 not run");
  expect(text).toContain("target is absent");
  expect(text).toContain("Button Go");
});

test("a hidden target is not ready, and wait absent needs real absence", async () => {
  const hidden = await runSteps(parseSteps(`click label="Go"`), fake([[node("Go", 0, { visible: false })]]).deps);
  expect(hidden.trace[0].error).toContain("not visible");
  expect((await runSteps(parseSteps(`wait absent label="Go"`), fake([[node("Go")], []]).deps)).ok).toBe(true);
  // Two matches make the lookup fail too; that must not read as gone.
  expect((await runSteps(parseSteps(`wait absent label="Go"`), fake([[node("Go"), node("Go", 50)]]).deps)).ok).toBe(false);
});

test("one session lock covers the whole run and is released after a failure", async () => {
  let locked = false; const seen: any[] = [];
  const io = { open: async () => { if (locked) throw Object.assign(new Error("busy"), { code: "EEXIST" }); locked = true; return { close: async () => {} }; }, unlink: async () => { locked = false; }, readFile: async () => `scroll down\nback` };
  const each = async (_s: string, args: string[], _c: boolean, deps: any) => { seen.push([args[0], locked, deps.held, deps.evidence]); if (args[0] === "back") throw new Error("no back"); return { result: { nodes: [] }, preview: "/p.png" }; };
  const report = await driveSteps("herdr-test", ["flow.steps"], { io, each } as any);
  expect(report.ok).toBe(false);
  expect(seen).toEqual([["scroll", true, true, false], ["back", true, true, false], ["snapshot", true, true, true]]);
  expect(locked).toBe(false);
  await expect(driveSteps("herdr-test", ["flow.steps", "--device", "x"], { io, each } as any)).rejects.toThrow("steps SESSION");
});

test("a screen that cannot be read yet is retried, and never counts as absence", async () => {
  const app = fake([[node("Go")]]); let failures = 2;
  const call = async (args: string[], evidence?: boolean) => { if (args[0] === "snapshot" && failures-- > 0) throw new Error("noFrontmostApplication"); return app.deps.call(args, evidence); };
  expect((await runSteps(parseSteps(`click label="Go"`), { ...app.deps, call })).ok).toBe(true);
  const dead = async () => { throw new Error("noFrontmostApplication"); };
  const report = await runSteps(parseSteps(`wait absent label="Go"`), { ...app.deps, call: dead });
  expect(report.ok).toBe(false);
  expect(stepsReport(report)).toContain("final screen unavailable");
});

test("a wait limit that is not a number is refused before anything runs", () => {
  for (const line of [`wait label="Gone" 5s`, `wait role=button label="Go"`, `wait absent label="Go" soon`, `wait 500 500`, `wait label="Go" 500 500`]) expect(() => parseSteps(line)).toThrow("Line 1: use wait");
  for (const line of [`wait 500`, `wait label="Go"`, `wait label="Go" 500`, `wait absent label="Go"`, `wait absent label="Go" 500`]) expect(parseSteps(line)).toHaveLength(1);
});

test("a lost device or an ambiguous label never counts as absence", async () => {
  for (const message of ["device 'emulator-5554' not found", `Selector matched 2 elements: label="Page not found"`]) {
    const call = async () => { throw new Error(message); };
    expect((await runSteps(parseSteps(`wait absent label="Go"`), { ...fake([[]]).deps, call })).ok).toBe(false);
  }
  const gone = async (args: string[]) => { if (args[0] === "get") throw new Error(`Selector did not match: label="Go"`); return { result: { nodes: [] } }; };
  expect((await runSteps(parseSteps(`wait absent label="Go"`), { ...fake([[]]).deps, call: gone })).ok).toBe(true);
});

test("is hidden and is absent do not wait for the target to appear", async () => {
  for (const line of [`is hidden label="Go"`, `is absent label="Go"`]) {
    const app = fake([[]]);
    expect((await runSteps(parseSteps(line), app.deps)).ok).toBe(true);
    expect(app.calls[0][0]).toBe("is");
  }
});

test("typed text may look like a ref, a target may not", () => {
  expect(parseSteps(`type "@2fast"\nfill id=handle "@2fast"`)).toHaveLength(2);
  expect(() => parseSteps(`fill @e12 "x"`)).toThrow("refs expire");
});

test("every backend selector key is waited for", async () => {
  const app = fake([[]]);
  expect((await runSteps(parseSteps(`click 'enabled=true label="Save"'`), app.deps)).ok).toBe(false);
  expect(inputs(app.calls)).toEqual([]);
});
