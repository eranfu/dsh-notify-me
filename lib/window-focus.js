// [dsh-notify-me 2026-12-16 -06:00] While integrating the 1.28.13 DSH 0.3
// update, the notification entry still chose Win32 and launched its helpers
// alongside request handling. Keep the native capability/launcher here and
// leave authorization in the route. The plain Windows Node probe exercises the
// unavailable and denied paths without starting desktop helpers.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ensureFocusHost, focusHostPath } from "./win-focus-host.js";

/** Activation script, resolved next to this module. */
const SCRIPT_URL = new URL("./focus-window.ps1", import.meta.url);

/** An activation that has not answered by then is abandoned; the user moved on. */
const RAISE_TIMEOUT_MS = 8000;

/** Two clicks inside this window share one activation instead of flashing twice. */
const RAISE_COALESCE_MS = 400;

/** Longest script output retained for the diagnostic line. */
const OUTPUT_LIMIT = 4096;

/**
 * True when this host process runs on the Windows Electron binary, i.e. inside
 * the desktop shell whose window this route can activate through Win32. Other
 * desktop platforms raise through the page's `dsh://open` deep link instead and
 * never reach this route. `process.versions.electron` is the only trustworthy
 * signal: the shell also exports `ELECTRON_RUN_AS_NODE=1` into the host's
 * environment, and every child of the host inherits it, so keying on the
 * variable reports "desktop" from a plain Node test process.
 * @returns whether native window activation is worth attempting here.
 */
function isDesktopHost() {
  if (process.platform !== "win32") return false;
  return typeof process.versions.electron === "string";
}

/**
 * Stand-in script for the smoke tests; also the only way to force the desktop
 * path on from a plain Node process.
 * @returns the override path, or `undefined` when unset.
 */
function scriptOverride() {
  const override = process.env.DSH_NOTIFY_ME_FOCUS_SCRIPT;
  return typeof override === "string" && override.length > 0 ? override : undefined;
}

export function focusCapability() {
  const desktop = isDesktopHost();
  return { enabled: desktop || scriptOverride() !== undefined, desktop, platform: process.platform };
}

export function warmFocusAdapter() {
  if (isDesktopHost()) void ensureFocusHost();
}

/**
 * @returns the PowerShell script that performs the activation.
 */
function focusScriptPath() {
  return scriptOverride() ?? fileURLToPath(SCRIPT_URL);
}

/**
 * Where `powershell.exe` lives. The shell hands the host a PATH that appends its
 * own launcher directory in front of the inherited one, so a named lookup would
 * normally do; the absolute path just keeps a curated PATH from breaking raising.
 * @returns the interpreter to spawn.
 */
function powershellPath() {
  const root = process.env.SystemRoot;
  const candidate = `${typeof root === "string" && root.length > 0 ? root : "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  return existsSync(candidate) ? candidate : "powershell.exe";
}

/**
 * @returns the process whose window is activated: the Electron shell by
 *   default (the host is its direct child), or an explicit test stand-in.
 */
function focusTargetPid() {
  const override = Number.parseInt(process.env.DSH_NOTIFY_ME_FOCUS_PID ?? "", 10);
  return Number.isInteger(override) && override >= 0 ? override : process.ppid;
}

/**
 * Last `FOCUSED=<0|1>` line the script printed.
 * @param output - captured stdout.
 * @returns 1, 0, or `undefined` when the script printed no verdict.
 */
function lastVerdict(output) {
  const matches = output.match(/^FOCUSED=([01])$/gm);
  if (matches === null || matches.length === 0) return undefined;
  return Number.parseInt(matches[matches.length - 1].slice("FOCUSED=".length), 10);
}

/**
 * Most informative `DETAIL:` / `DETAIL=` line the script printed. The last one
 * is the elapsed-time line, which says nothing a caller cares about, so it is
 * skipped: what remains is either where activation succeeded or why it did not.
 * @param output - captured stdout.
 * @returns the diagnostic text (bounded), or `null`.
 */
function detailLine(output) {
  const matches = output.match(/^DETAIL[:=][ \t]*(.+)$/gm);
  if (matches === null) return null;
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    const text = matches[index].replace(/^DETAIL[:=][ \t]*/, "").trim();
    if (text.length > 0 && !text.startsWith("elapsed_ms=")) return text.slice(0, 200);
  }
  return null;
}

/**
 * Run one helper process and read its `FOCUSED=` verdict.
 * @param file - the executable to start.
 * @param args - its arguments.
 * @returns a result carrying `focused`, `detail`, and whether the process could
 *   not even be started (`spawnFailed`).
 */
function spawnFocusRunner(file, args) {
  return new Promise((resolve) => {
    let output = "";
    let timer;
    let settled = false;
    /** Resolve exactly once and drop the watchdog. */
    const settle = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(result);
    };

    let child;
    try {
      child = spawn(file, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      settle({ focused: false, spawnFailed: true, detail: "spawn-failed: " + String(error?.message ?? error) });
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      settle({ focused: false, detail: "timeout" });
    }, RAISE_TIMEOUT_MS);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (output.length < OUTPUT_LIMIT) output += chunk;
    });
    child.stderr.on("data", () => {});
    child.on("error", (error) => {
      settle({ focused: false, spawnFailed: true, detail: "spawn-error: " + String(error?.message ?? error) });
    });
    child.on("close", (code) => {
      const verdict = lastVerdict(output);
      settle({
        focused: verdict === 1,
        detail: detailLine(output) ?? (verdict === undefined ? "no-verdict" : null),
        exitCode: code ?? null,
      });
    });
  });
}

/**
 * Run the activation helper once.
 *
 * The compiled helper answers in tens of milliseconds where the PowerShell
 * script needs the better part of a second (#77), so it is preferred whenever
 * it exists. The script stays as the fallback for a machine where the build is
 * impossible, and for tests that inject their own stand-in.
 *
 * @returns a result carrying `focused` and a short `detail` tag.
 */
async function runFocusScript() {
  const pid = focusTargetPid();
  if (scriptOverride() === undefined) {
    const host = focusHostPath();
    if (host !== null) {
      const viaHost = await spawnFocusRunner(host, ["--pid", String(pid)]);
      if (viaHost.spawnFailed !== true) return viaHost;
    }
  }
  return spawnFocusRunner(powershellPath(), [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    focusScriptPath(),
    "-ProcessId",
    String(pid),
  ]);
}

let pendingRaise = null;
let lastRaiseAt = 0;

/**
 * Bring the desktop window to the front, coalescing rapid clicks.
 * @returns a result carrying `focused` and a short `detail` tag.
 */
export function raiseWindow() {
  if (pendingRaise !== null) return pendingRaise;
  const now = Date.now();
  if (now - lastRaiseAt < RAISE_COALESCE_MS) return Promise.resolve({ focused: false, detail: "coalesced" });
  lastRaiseAt = now;
  pendingRaise = runFocusScript().finally(() => {
    pendingRaise = null;
  });
  return pendingRaise;
}
