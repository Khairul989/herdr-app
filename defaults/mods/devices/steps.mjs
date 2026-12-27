// A list of device commands run in one call. Each target is waited for, so no fixed sleeps
// and no snapshot between steps; a saved file is a repeatable check.
import { compactSnapshot } from "./interaction.mjs";

const TARGETED = ["click", "press", "fill", "get", "is"];
// The simulator returns a rectangle's keys in random order, so compare the values.
const position = rect => rect ? [rect.x, rect.y, rect.width, rect.height].join() : "unknown";
const isSelector = arg => /^(label|id|role|value|visible|text|hidden|editable|selected|focused|enabled|hittable|appname|windowtitle)=/.test(arg ?? "");
const isRef = arg => /^@e?\d/.test(arg ?? "");
const isTime = arg => /^\d+$/.test(arg ?? "");
function validWait([, ...rest]) {
  if (isTime(rest[0])) return rest.length === 1;
  const [selector, limit, ...extra] = rest[0] === "absent" ? rest.slice(1) : rest;
  return isSelector(selector) && (limit === undefined || isTime(limit)) && !extra.length;
}
// These assert that the target is not on screen, so there is nothing to wait for.
const assertsGone = args => args[0] === "is" && args.slice(1, 3).some(arg => arg === "hidden" || arg === "absent");

// Shell-like words. A quote opening a word is stripped; one inside it (label="Log Out") is kept.
export function splitStep(line) {
  const words = [];
  let word = null, quote = null, strip = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\" && quote === '"' && i + 1 < line.length) { word += strip ? line[++i] : c + line[++i]; continue; }
      if (c === quote) { if (!strip) word += c; quote = null; } else word += c;
    } else if (c === '"' || c === "'") { quote = c; strip = word === null; word = strip ? "" : word + c; }
    else if (/\s/.test(c)) { if (word !== null) words.push(word); word = null; }
    else word = (word ?? "") + c;
  }
  if (quote) throw new Error(`Unclosed ${quote} in: ${line}`);
  if (word !== null) words.push(word);
  return words;
}

// Every line is checked before the first one runs, so a typo never leaves a half-driven app.
export function parseSteps(text, check = args => args) {
  const steps = [];
  text.split("\n").forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    try {
      const args = splitStep(line);
      // The text to enter may look like a ref.
      const targets = args[0] === "type" ? [] : args[0] === "fill" ? args.slice(1, 2) : args;
      if (targets.some(isRef)) throw new Error("refs expire after each step; use a selector such as label=\"Log Out\"");
      if (args.some(arg => ["--snapshot", "--compact"].includes(arg))) throw new Error("steps already returns the final screen; remove --snapshot/--compact");
      if (args[0] === "wait" && !validWait(args)) throw new Error("use wait MS, wait SELECTOR [MS] or wait absent SELECTOR [MS]");
      check(args);
      steps.push({ line: index + 1, text: line, args });
    } catch (error) { throw new Error(`Line ${index + 1}: ${error.message}`); }
  });
  if (!steps.length) throw new Error("No steps to run.");
  return steps;
}

export async function runSteps(steps, { call, timeout = 8000, pause = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now }) {
  // One fresh frame, then the selector against it. Returns the node, or why it did not resolve.
  const look = async selector => {
    // A failed read is retried too: an app that is still launching has no frame yet.
    try { await call(["snapshot", "-i"]); return { node: (await call(["get", "attrs", selector])).result?.node ?? {} }; }
    catch (error) { return { error }; }
  };
  const until = async (limit, done, failure) => {
    const deadline = now() + limit;
    // On an overloaded machine one look can take seconds, so the limit alone would give up after one or two.
    for (let looks = 1; ; looks++) {
      const outcome = await done();
      if (outcome.ok) return;
      if (now() >= deadline && looks >= 5) throw new Error(failure(outcome));
      await pause(100);
    }
  };
  // Present and unmoved across two frames: a tap during a page transition lands beside its target.
  const appear = (selector, limit) => {
    let last;
    return until(limit, async () => {
      const { node, error } = await look(selector);
      const at = node && node.visible !== false && position(node.rect);
      const ok = Boolean(at) && at === last;
      last = at;
      return { ok, reason: error?.message ?? (node?.visible === false ? "it is not visible" : "it keeps moving") };
    }, ({ reason }) => `${selector} not ready after ${limit} ms: ${reason}`);
  };
  const vanish = (selector, limit) => until(limit, async () => {
    const { node, error } = await look(selector);
    // Only "nothing matches" proves absence (simulator, then backend wording); several
    // matches or a failed read, such as "device not found", do not.
    return { ok: error ? /target is absent|^Selector did not match/i.test(error.message) : node.visible === false };
  }, () => `${selector} still present after ${limit} ms`);

  const trace = [];
  for (const { line, text, args } of steps) {
    const started = now();
    try {
      if (args[0] === "wait") {
        const absent = args[1] === "absent";
        const [selector, limit] = absent ? args.slice(2) : args.slice(1);
        if (isTime(selector)) await pause(Number(selector));
        else await (absent ? vanish : appear)(selector, Number(limit ?? timeout));
      } else {
        const selector = TARGETED.includes(args[0]) && !assertsGone(args) && args.slice(1).find(isSelector);
        if (selector) await appear(selector, timeout);
        await call(args);
      }
      trace.push({ line, text, ok: true, ms: now() - started });
    } catch (error) {
      trace.push({ line, text, ok: false, ms: now() - started, error: error.message });
      break;
    }
  }
  const failed = trace.at(-1).ok === false;
  let final, finalError;
  try { final = await call(["snapshot", "-i"], true); } catch (error) { finalError = error.message; }
  return { ok: !failed, total: steps.length, trace, screen: final && compactSnapshot(final.result), preview: final?.preview, finalError };
}

export function stepsReport({ ok, total, trace, screen, preview, finalError }) {
  const lines = trace.map(s => `${s.ok ? "ok  " : "FAIL"} ${s.line}: ${s.text} (${s.ms} ms)${s.error ? `\n     ${s.error}` : ""}`);
  lines.push(ok ? `PASSED ${total}/${total}` : `FAILED at step ${trace.length} of ${total}; ${total - trace.length} not run`);
  lines.push(finalError ? `final screen unavailable: ${finalError}` : `evidence: ${preview}\n--- screen\n${screen}`);
  return lines.join("\n");
}
