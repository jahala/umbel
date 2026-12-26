// ---------------------------------------------------------------------------
// PLUGIN_SOURCE — bundled opencode JS plugin written verbatim to disk.
//
// Runs inside opencode's JS runtime. Cannot import umbel. All logic is inline.
// No-ops unless UMBEL_STATE and UMBEL_SESSION_ID are set (inert in normal use).
// The first event's sessionID is bound to events/worker-session, once; only
// that session's events act afterwards, so an opencode the worker started (it
// inherits UMBEL_*) cannot fire the worker's stop (umbel#118).
// On session.status {type:"busy"}: touches events/turn-start (a submitted
// prompt started a turn, so send can confirm the input landed).
// On session.status {type:"idle"}: writes events/session-id and touches events/stop.
// On permission.updated: runs umbel's notify.sh, which records what is asked, as
// the other CLIs' hooks do (worker blocked on approval).
// ---------------------------------------------------------------------------

export const PLUGIN_SOURCE = `import { spawn } from "node:child_process";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

function eventsDir() {
  const state = process.env.UMBEL_STATE;
  const umbelSession = process.env.UMBEL_SESSION_ID;
  if (!state || !umbelSession) return null;
  return join(state, "sessions", umbelSession, "events");
}

// Bind the first session the plugin sees, then accept only that id. Nothing
// else runs before the worker's first prompt, so the first event is the
// worker's own. An unbound event (no id yet) keeps the old behaviour.
async function forOwnSession(sessionID) {
  const dir = eventsDir();
  if (!dir) return null;
  await mkdir(dir, { recursive: true });
  const bindPath = join(dir, "worker-session");
  let bound = "";
  try {
    bound = (await readFile(bindPath, "utf8")).trim();
  } catch {
    bound = "";
  }
  if (!bound) {
    if (!sessionID) return dir;
    const tmp = bindPath + ".tmp." + process.pid;
    await writeFile(tmp, String(sessionID), "utf8");
    await rename(tmp, bindPath);
    await logLine(dir, "bind");
    return dir;
  }
  if (!sessionID || String(sessionID) !== bound) return null;
  return dir;
}

async function logLine(dir, event) {
  await appendFile(join(dir, "log"), String(Date.now() * 1_000_000) + " " + event + "\\n", "utf8");
}

async function fireTurnStart(dir) {
  await writeFile(join(dir, "turn-start"), "", "utf8");
  await logLine(dir, "turn-start");
}

async function fireStop(dir, sessionID) {
  await writeFile(join(dir, "session-id"), String(sessionID ?? ""), "utf8");
  await writeFile(join(dir, "stop"), "", "utf8");
  await logLine(dir, "stop");
}

function fireNotification(sessionID, tool, message) {
  const payload = JSON.stringify({
    session_id: sessionID,
    hook_event_name: "permission.updated",
    notification_type: "permission",
    message,
    tool_name: tool,
  });
  return new Promise((resolve) => {
    const hook = spawn(join(process.env.UMBEL_STATE, "hooks", "notify.sh"), {
      stdio: ["pipe", "ignore", "ignore"],
    });
    hook.on("error", resolve);
    hook.on("close", resolve);
    hook.stdin.on("error", () => {});
    hook.stdin.end(payload);
  });
}

export const Plugin = async () => ({
  event: async ({ event }) => {
    const sessionID = event?.properties?.sessionID;
    const dir = await forOwnSession(sessionID);
    if (!dir) return;
    if (event?.type === "session.status" && event?.properties?.status?.type === "busy") {
      await fireTurnStart(dir);
    }
    if (event?.type === "session.status" && event?.properties?.status?.type === "idle") {
      await fireStop(dir, sessionID);
    }
    if (event?.type === "permission.updated") {
      await fireNotification(sessionID, event?.properties?.type, event?.properties?.title);
    }
  },
});

export default Plugin;
`;
