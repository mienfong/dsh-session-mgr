/**
 * dsh-session-mgr — host half.
 *
 * Lets the web UI manage conversations: move a conversation (or an archived
 * conversation) from one workspace to another, archive/unarchive, backup and
 * delete. A session belongs to a workspace through its session header `cwd`
 * (the directory the session was launched from); the workspace registry groups
 * sessions by that canonical path. "Moving" therefore means:
 *
 *   1. move the session artifact directory on disk from
 *      <root>/<projectKey(oldCwd)>/<id> to <root>/<projectKey(newCwd)>/<id>,
 *   2. rewrite the `cwd` field of the session header line (first line / first
 *      zstd frame) in the JSONL log,
 *   3. update the in-memory workspace registry (header index + session
 *      accounting) so the UI reflects the move without a restart.
 *
 * Sessions whose agent is currently running are refused. Live (attached) but
 * idle sessions are evicted from memory first so the next open reads the
 * rewritten header from disk. Archived state is registry-global and is
 * preserved across a move — an archived session simply keeps its archive flag
 * while its workspace accounting slot moves.
 *
 * HTTP API (all POST, JSON):
 *   POST /dsh-session-mgr/list       {}                          -> { ok, version, workspaces, sessions, archivedSessionIds, unreadable, backupDefaultDir }
 *   POST /dsh-session-mgr/move       { sessionId, targetPath }   -> { ok, sessionId, archived, from, to }
 *   POST /dsh-session-mgr/archive    { sessionId }               -> { ok, archived, sessionId, archivedSessionIds }
 *   POST /dsh-session-mgr/unarchive  { sessionId }               -> { ok, archived, sessionId, changed, archivedSessionIds }
 *   POST /dsh-session-mgr/backup     { sessionId, targetDir, format } -> { ok, sessionId, cwd, archived, backupPath, sizeBytes, format, manifest }
 *   POST /dsh-session-mgr/import     { sourcePath, targetPath }   -> { ok, sessionId, importPath, cwd, attachments, missingAttachments, logs, logEncoding, unknownEvents, archived, workspaceId?, workspaceTitle? }
 *   POST /dsh-session-mgr/delete     { sessionId }               -> { ok, sessionId, deleted, reason?, path, sizeBytes?, cwd? }
 *
 * `backup` (format: "zip" | "targz") produces a PORTABLE archive file
 * (<sessionId>.zip or <sessionId>.tar.gz) of the session, which can be
 * transferred to another machine and resumed via `import`, which remaps the
 * session header `cwd` to a directory that exists on this machine.
 *
 * Pure file helpers are exported for standalone testing.
 */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import * as zlib from "node:zlib";

const { constants, deflateRawSync, gzipSync, gunzipSync, inflateRawSync, zstdCompressSync, zstdDecompressSync } = zlib;
/**
 * Node >= 22.2 ships a native CRC-32 (identical output, ~9x faster: 20 MB in
 * ~6 ms against ~57 ms for the table loop below). The namespace import keeps an
 * older runtime from failing to link a named export it does not have.
 */
const nativeCrc32 = typeof zlib.crc32 === "function" ? zlib.crc32 : undefined;

export const name = "dsh-session-mgr";

/**
 * This plugin's version, read once from its own package.json.
 *
 * The UI shows it so a user can tell which build they are running without
 * opening the settings page's package listing; reading the file (rather than
 * hardcoding a string) keeps it from drifting on every release.
 */
export const VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return typeof pkg.version === "string" && pkg.version.length > 0 ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

/** Hard dependency: the harness HTTP carrier. */
export const inject = ["webServer"];

// ---------------------------------------------------------------------------
// Path / format helpers — format-compatible with
// @deepseek-ai/dsh-session-persistence-jsonl (pure, exported for tests).
// ---------------------------------------------------------------------------

const ZSTD_MAGIC = 4247762216; // 0xFD2FB528 little-endian
const CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } };

/** Encode an arbitrary string as one safe path segment (same scheme as the JSONL backend). */
export function encodeSegment(raw) {
  if (raw.length === 0) throw new Error("cannot encode an empty path segment");
  if (raw === ".") return "~002E";
  if (raw === "..") return "~002E~002E";
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
    else out += "~" + code.toString(16).toUpperCase().padStart(4, "0");
  }
  return out;
}

/**
 * Decode one path segment produced by {@link encodeSegment}, or `undefined` when
 * the name is not a valid encoding (a stray `~`, a truncated escape). Used to
 * recover a session id from a directory name so a session whose log cannot be
 * read can still be reported and removed. Exported for tests.
 */
export function decodeSegment(encoded) {
  if (typeof encoded !== "string" || encoded.length === 0) return undefined;
  let out = "";
  for (let i = 0; i < encoded.length; i++) {
    const ch = encoded[i];
    if (ch !== "~") {
      out += ch;
      continue;
    }
    const hex = encoded.slice(i + 1, i + 5);
    if (!/^[0-9A-F]{4}$/.test(hex)) return undefined;
    out += String.fromCharCode(parseInt(hex, 16));
    i += 4;
  }
  return out.length > 0 ? out : undefined;
}

/** Build the readable project-directory key for a cwd (same scheme as the JSONL backend). */
export function projectKey(cwd) {  if (cwd.length === 0) throw new Error("cannot encode an empty project path");
  let readable = "";
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === "/" || ch === "\\" || ch === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
    } else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += "~" + code.toString(16).toUpperCase().padStart(4, "0");
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, "") || "root").slice(0, 251)}--`;
}

/** Locate complete zstd frame ranges (same structural scan as the JSONL backend). */
export function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`);
    }
    offset += 4;
    if (offset === buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) {
      throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`);
    }
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = blockHeader >>> 1 & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) {
        throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`);
      }
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset });
    if (frames.length === maxFrames) return { frames };
  }
  return { frames };
}

/**
 * Rewrite the `cwd` field of a session log's header line, optionally filling
 * header fields a foreign package left out. The session backend treats a
 * header without `isSeeded` as unreadable (the list shows the folder as an
 * unusable leftover), so imports normalise that field while remapping cwd.
 * @param raw - the raw log bytes (plaintext JSONL or concatenated zstd frames).
 * @param cwd - the new canonical workspace path.
 * @param compressed - whether the log is zstd-encoded.
 * @param defaults - header fields to add when the header omits them.
 * @returns the full rewritten log bytes (event bytes untouched).
 */
export function rewriteLogHeader(raw, cwd, compressed, defaults = undefined) {
  if (!compressed) {
    const nl = raw.indexOf(10);
    if (nl === -1) throw new Error("corrupt session log: header line missing");
    const headerLine = raw.subarray(0, nl).toString("utf8");
    const rest = raw.subarray(nl + 1);
    const parsed = JSON.parse(headerLine);
    parsed.cwd = cwd;
    if (defaults !== undefined) {
      for (const [key, value] of Object.entries(defaults)) {
        if (parsed[key] === undefined) parsed[key] = value;
      }
    }
    return Buffer.concat([Buffer.from(JSON.stringify(parsed) + "\n"), rest]);
  }
  const { frames } = scanZstdFrames(raw);
  if (frames.length === 0) throw new Error("empty or header-less Zstandard session log");
  const first = frames[0];
  const plaintext = zstdDecompressSync(raw.subarray(first.start, first.end)).toString("utf8");
  const nl = plaintext.indexOf("\n");
  if (nl === -1) throw new Error("corrupt Zstandard session log: header frame is not one header line");
  const parsed = JSON.parse(plaintext.slice(0, nl));
  parsed.cwd = cwd;
  if (defaults !== undefined) {
    for (const [key, value] of Object.entries(defaults)) {
      if (parsed[key] === undefined) parsed[key] = value;
    }
  }
  const newFrame = zstdCompressSync(Buffer.from(JSON.stringify(parsed) + "\n"), CHECKSUM_OPTIONS);
  return Buffer.concat([newFrame, raw.subarray(first.end)]);
}

/**
 * Move a session's artifact directory to the project directory of `newCwd`,
 * rewriting the header `cwd` in place. Pure filesystem work, no services.
 *
 * Strategy: read the log once, rename the whole session directory (atomic on
 * the same volume; recursive copy fallback across volumes), then rewrite the
 * header line at the new location via a temp file + swap. The rename happens
 * before the header rewrite, so a crash in between leaves the session intact
 * at the new location with the old header — recoverable on restart (the
 * registry regroups by header cwd and persistence locates by id scan).
 *
 * @param oldLogPath - current session log path (locate() result).
 * @param newCwd - canonical destination directory path.
 * @param sessionId - the session id (used to name the session directory).
 * @param compressed - whether the log is zstd-encoded.
 * @returns move outcome details.
 */
export async function moveSessionFiles({ oldLogPath, newCwd, sessionId, compressed }) {
  const logName = basename(oldLogPath);
  const oldDir = dirname(oldLogPath);
  const root = dirname(dirname(oldDir));
  const newDir = join(root, projectKey(newCwd), encodeSegment(sessionId));
  const newLogPath = join(newDir, logName);
  if (newDir === oldDir) {
    return { moved: false, oldDir, newDir, newLogPath };
  }
  if (await exists(newLogPath)) {
    throw fail("collision", `A session folder with the same name already exists at the destination: ${newLogPath}`);
  }
  const raw = await readFile(oldLogPath);
  const newContent = rewriteLogHeader(raw, newCwd, compressed);
  await mkdir(dirname(newDir), { recursive: true });
  let renamed = false;
  try {
    await rename(oldDir, newDir);
    renamed = true;
  } catch (error) {
    if (error && error.code !== "EXDEV") throw error;
    // Cross-volume: recursive copy then remove the source.
    for (const entry of await readdir(oldDir, { withFileTypes: true })) {
      await cp(join(oldDir, entry.name), join(newDir, entry.name), { recursive: true, force: true });
    }
    await rm(oldDir, { recursive: true, force: true });
  }
  // Rewrite the header in place at the new location.
  const tmp = join(newDir, `.${logName}.move-${randomBytes(4).toString("hex")}.tmp`);
  await writeFile(tmp, newContent);
  await rm(join(newDir, logName), { force: true });
  await rename(tmp, join(newDir, logName));
  return { moved: true, oldDir, newDir, newLogPath, renamed };
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Create an Error carrying a stable machine code so the client can localize it. */
function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * HTTP status for a handler failure. Codes that describe a bad request (or a
 * conflict with the state the caller asked about) are not server faults, so a
 * user mistake must not show up as a 500 in the browser console; only codes
 * describing broken services or internal failures stay 500. The browser half
 * reads the JSON `error.code` no matter the status, so this changes nothing
 * for the UI — only for logs and anyone scripting the API.
 */
const CLIENT_ERROR_STATUS = Object.freeze({
  "already-in-workspace": 409,
  "artifact-missing": 404,
  "backup-collision": 409,
  "backup-dir-not-dir": 400,
  "backup-dir-required": 400,
  "backup-format-invalid": 400,
  "collision": 409,
  "import-dir-not-found": 404,
  "import-dir-required": 400,
  "import-invalid-package": 400,
  "import-session-mismatch": 400,
  "import-session-exists": 409,
  "no-cwd": 409,
  "session-id-required": 400,
  "session-not-found": 404,
  "session-running": 409,
  "target-invalid": 400,
  "target-not-dir": 400,
  "target-not-exists": 404,
  "target-required": 400,
  "unsafe-archive-member": 400
});

export function errorStatus(code) {
  return CLIENT_ERROR_STATUS[code] || 500;
}

// ---------------------------------------------------------------------------
// Service-aware orchestration.
// ---------------------------------------------------------------------------

function sessionRunning(ctx, sessionId) {
  const agents = ctx.get("agents");
  if (!agents || typeof agents.get !== "function") return false;
  const agent = agents.get(sessionId);
  return !!(agent && agent.status === "running");
}

/**
 * Evict an idle live session from the in-memory store so the next open reads
 * the rewritten header.
 *
 * This must ALSO unregister the session's Agent from the agent registry. The
 * session store and the agent registry are independent in-memory structures
 * with no cross-coupling: detaching the session alone leaves a live Agent
 * registered under the same id, whose `.session` still points at the stale
 * in-memory header. That zombie Agent then shadows every subsequent prompt for
 * the id (it is resolved ahead of a disk resume and appends to its orphaned
 * in-memory session, never the moved artifact), so the moved session silently
 * stops working. Unregistering the Agent first forces the next resolve to
 * resume fresh from the rewritten on-disk header.
 *
 * The agent-store entry carries no `.detach()`; the service's
 * `detachEntered()` is the removal primitive (it deletes the entry and emits
 * `agent/disposed`). Note it unregisters only: the Agent's full lifecycle
 * teardown (scope disposal) is owned by its creator fiber and runs at process
 * exit, so each moved idle session retains one Agent scope until then. That is
 * bounded and minor; a deeper `disposeAgent(id)` hook would belong upstream in
 * DSH.
 *
 * Best effort: a missing or refusing agents service must not fail the move.
 * @returns true when the session was evicted (the caller treats false as fatal).
 */
export function detachLive(ctx, sessionId) {
  const agents = ctx.get("agents");
  if (agents && typeof agents.detachEntered === "function") {
    try {
      const agentEntry = agents.store?.get?.(sessionId);
      if (agentEntry !== undefined) agents.detachEntered(agentEntry);
    } catch {
      // ignore — session eviction below is what matters
    }
  }
  const sessions = ctx.get("sessions");
  if (!sessions) return false;
  try {
    const store = sessions.store;
    if (!store || typeof store.get !== "function") return false;
    const entry = store.get(sessionId);
    if (!entry || typeof entry.detach !== "function") return false;
    entry.detach();
    return true;
  } catch {
    return false;
  }
}

/**
 * Extract the session header from a `persistence.list()` entry regardless of
 * the harness version:
 *   - DSH >= 0.1.2: entries are `{ header, revision, sizeBytes }` snapshots;
 *   - older DSH:    entries are the bare header objects `{ id, cwd, ... }`.
 * Returns the header object in both cases (or undefined for a malformed entry).
 */
function headerOf(entry) {
  if (!entry || typeof entry !== "object") return undefined;
  if (entry.header && typeof entry.header === "object") return entry.header;
  return entry;
}
export { headerOf };

/**
 * The header read straight from persistence: authoritative but it scans every
 * session on the machine. Used as the fallback behind the registry index and as
 * the retry when that index turns out to be stale.
 */
async function freshHeader(persistence, sessionId) {
  const snapshots = await persistence.list();
  const found = snapshots.find((entry) => headerOf(entry)?.id === sessionId);
  return found !== undefined ? headerOf(found) : undefined;
}

/**
 * One session's header, or `undefined`.
 *
 * The workspace registry keeps the header index the UI itself reads, so consult
 * it first: `persistence.list()` scans every session on the machine, and paying
 * that for a single-session operation costs ~0.5 s at 300 sessions. The scan
 * remains the fallback for a session the registry does not know yet (a fresh
 * directory, an early-startup call, an id that does not exist).
 */
async function findHeader(ctx, persistence, sessionId) {
  const registry = ctx?.get?.("workspaceRegistry");
  const cached = registry?.headers?.get?.(sessionId);
  if (cached !== undefined) return cached;
  const header = await freshHeader(persistence, sessionId);
  if (header === undefined) return undefined;
  // Warm the index so a directory that appeared after startup (an external tool,
  // a restored backup) costs one scan rather than one scan per operation. The
  // header comes from persistence, the same source the registry's own refresh
  // reads, and a registry that refuses the write must not fail the operation.
  if (typeof registry?.headers?.set === "function") {
    try {
      registry.headers.set(sessionId, header);
    } catch {
      // ignore
    }
  }
  return header;
}

/** The workspace entity that accounts `sessionId`, if any. */
function workspaceAccountingFor(registry, sessionId) {
  for (const entity of registry.entities.values()) {
    if (entity.record.sessionIds.includes(sessionId)) return entity;
  }
  return undefined;
}

/**
 * Update the workspace registry's in-memory view after the disk move so the
 * sidebar reflects the new grouping immediately: header index, canonical-cwd
 * path index, and the old/new workspace session accounting.
 */
async function updateRegistryAccounting(ctx, sessionId, header, canonicalTarget, targetEntity) {
  const registry = ctx.get("workspaceRegistry");
  if (!registry) return;
  const newHeader = { ...header, cwd: canonicalTarget };
  registry.headers.set(sessionId, newHeader);
  registry.sessionPaths.set(sessionId, canonicalTarget);
  registry.invalidSessionPaths.delete(sessionId);
  const oldWorkspace = workspaceAccountingFor(registry, sessionId);
  if (oldWorkspace !== undefined) await oldWorkspace.detachSession(sessionId);
  if (targetEntity !== undefined) await targetEntity.attachSession(sessionId);
}

/**
 * Re-key a session's persisted projection-cache record after its log moved to
 * `newCwd`.
 *
 * Every stored record is bound to a log lifecycle identity that includes `cwd`
 * (`{formatVersion, createdAt, cwd, isSeeded, inheritedEventCount}`), and the
 * zero-I/O listing face refuses a record whose identity disagrees with the
 * header. A move rewrites exactly one of those fields, so without this the
 * record stops matching and the sidebar degrades to "Untitled" until the
 * session is opened again and re-`put`s it.
 *
 * Only unseeded sessions are re-keyed: the inherited cut of a seeded fork is not
 * part of a stored header, which is exactly the identity a listing can witness.
 * Best effort — an absent or refused record only costs a longer tail replay on
 * the next open, never a wrong value — so this never throws.
 * Exported for tests.
 */
export async function retargetProjectionCache(ctx, sessionId, oldHeader, newCwd) {
  try {
    if (oldHeader === null || typeof oldHeader !== "object") return false;
    if (oldHeader.isSeeded === true) return false;
    const cache = ctx?.get?.("sessionProjectionCache");
    if (!cache || typeof cache.recordFor !== "function" || typeof cache.put !== "function") return false;
    const record = cache.recordFor(sessionId, {
      formatVersion: oldHeader.version,
      createdAt: oldHeader.createdAt,
      cwd: oldHeader.cwd,
      isSeeded: false,
      inheritedEventCount: 0
    });
    if (record === undefined || record === null) return false;
    await cache.put(sessionId, { ...record.identity, cwd: newCwd }, record.rows);
    return true;
  } catch (error) {
    ctx?.logger?.warn?.("dsh-session-mgr: projection-cache re-key failed: " + String(error));
    return false;
  }
}

/**
 * Perform the move for one session.
 * @param ctx - plugin context.
 * @param sessionId - the session to move.
 * @param targetPath - destination directory in any spelling (registered workspace or any existing dir).
 * @returns a description of the move.
 */
async function moveSession(ctx, sessionId, targetPath) {
  if (typeof sessionId !== "string" || sessionId.length === 0) throw fail("session-id-required", "sessionId is required");
  if (typeof targetPath !== "string" || targetPath.trim().length === 0) throw fail("target-required", "A destination path is required");
  const registry = ctx.get("workspaceRegistry");
  const persistence = ctx.get("sessionPersistence");
  if (!registry) throw fail("registry-unavailable", "Workspace registry service is unavailable");
  if (!persistence) throw fail("persistence-unavailable", "Session persistence service is unavailable");
  if (sessionRunning(ctx, sessionId)) throw fail("session-running", `Session is running and cannot be moved: ${sessionId}`);

  // Accept either a real directory path or a registered workspace id.
  const targetWorkspace = registry.get(targetPath.trim());
  const resolvedTarget = targetWorkspace !== undefined ? targetWorkspace.path : targetPath;

  // Resolve the artifact first: locateSession also re-reads a registry header
  // that has gone stale, so `oldCwd` and the log path always agree with the disk.
  const located = await locateSession(ctx, sessionId);
  const header = located.header;
  const oldCwd = header.cwd;
  if (typeof oldCwd !== "string" || oldCwd.length === 0) {
    throw fail("no-cwd", `Session has no cwd record; its workspace cannot be determined: ${sessionId}`);
  }

  let canonicalTarget;
  try {
    canonicalTarget = await realpath(resolvedTarget);
  } catch (error) {
    throw fail("target-invalid", `Cannot resolve the destination path (it may not exist): ${resolvedTarget}`);
  }
  try {
    if (!(await stat(canonicalTarget)).isDirectory()) {
      throw fail("target-not-dir", `The destination path is not a directory: ${canonicalTarget}`);
    }
  } catch (error) {
    if (error && error.code === "ENOENT") throw fail("target-not-exists", `The destination path does not exist: ${canonicalTarget}`);
    throw error;
  }
  let oldCanonical;
  try {
    oldCanonical = await realpath(oldCwd);
  } catch {
    oldCanonical = oldCwd;
  }
  if (oldCanonical === canonicalTarget) {
    throw fail("already-in-workspace", "This session is already in that workspace");
  }

  const compressed = located.logPath.endsWith(".jsonl.zstd");
  if (!(await exists(located.logPath))) {
    throw fail("artifact-missing", `Session archive is missing (possibly deleted from disk): ${located.logPath}`);
  }

  const targetEntity = await registry.resolveByPath(canonicalTarget);
  const fromWorkspace = workspaceAccountingFor(registry, sessionId);
  const archived = Array.isArray(registry.archivedSessionIds) && registry.archivedSessionIds.includes(sessionId);

  let moved = null;
  try {
    try {
      moved = await moveSessionFiles({ oldLogPath: located.logPath, newCwd: canonicalTarget, sessionId, compressed });
    } catch (error) {
      // The located log can vanish between the lookup above and the move — a
      // concurrent move or delete of the same session. Report that the way the
      // caller expects instead of leaking a raw ENOENT from the filesystem.
      if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
        throw fail("artifact-missing", `Session archive disappeared before it could be moved: ${located.logPath}`);
      }
      throw error;
    }
    // Evict an idle live session so the rewritten header is authoritative on
    // next open — only after the disk move succeeded, so a failed move never
    // leaves the session detached.
    if (ctx.get("sessions") && ctx.get("sessions").get(sessionId) !== undefined) {
      if (!detachLive(ctx, sessionId)) {
        throw fail("live-detach-failed", `Session is still resident in memory and cannot be evicted: ${sessionId}`);
      }
    }
    await updateRegistryAccounting(ctx, sessionId, header, canonicalTarget, targetEntity);
    // The log header now carries the new cwd; the stored projection-cache record
    // still holds the old one, and the listing face would reject it (the row
    // falls back to "Untitled"). Re-key it, best effort.
    await retargetProjectionCache(ctx, sessionId, header, canonicalTarget);
  } catch (error) {
    // Best-effort rollback of the disk move when a later step failed.
    if (moved && moved.moved) {
      try {
        await moveSessionFiles({ oldLogPath: moved.newLogPath, newCwd: oldCwd, sessionId, compressed });
      } catch (rollbackError) {
        ctx.logger?.warn?.("dsh-session-mgr: rollback failed: " + String(rollbackError));
      }
    }
    throw error;
  }

  return {
    sessionId,
    archived,
    from: {
      path: oldCanonical,
      workspaceId: fromWorkspace ? fromWorkspace.id : undefined,
      workspaceTitle: fromWorkspace ? fromWorkspace.title : undefined
    },
    to: {
      path: canonicalTarget,
      workspaceId: targetEntity ? targetEntity.id : undefined,
      workspaceTitle: targetEntity ? targetEntity.title : undefined
    }
  };
}

// ---------------------------------------------------------------------------
// list endpoint
// ---------------------------------------------------------------------------

/**
 * The ids whose stored title cannot be served from `cache`.
 *
 * `entries` are `{ id, revision }` pairs taken from persistence snapshots;
 * `cache` maps id -> { revision, title }. A session is stale when the cache has
 * no entry, when its snapshot carries no revision at all (an older DSH, where a
 * change cannot be detected), or when the revision moved. Exported for tests.
 */
export function selectStaleTitleIds(entries, cache) {
  const stale = [];
  for (const entry of entries) {
    if (typeof entry?.id !== "string" || entry.id.length === 0) continue;
    const revision = entry.revision;
    if (revision === undefined || revision === null) {
      stale.push(entry.id);
      continue;
    }
    const hit = cache.get(entry.id);
    if (hit === undefined || hit.revision !== revision) stale.push(entry.id);
  }
  return stale;
}

/** Drop cache entries for sessions that are no longer in the listing. */
export function pruneTitleCache(cache, liveIds) {
  for (const id of [...cache.keys()]) {
    if (!liveIds.has(id)) cache.delete(id);
  }
  return cache.size;
}

/**
 * Fold one batch of title lookups into the served titles and the cache.
 *
 * Only a fulfilled observation is remembered: a rejected one may be a transient
 * read failure, and caching it would hide that session's title until its log
 * next changes. A fulfilled observation without a title is cached, because that
 * is a real answer ("this log carries no title event"). Exported for tests.
 */
export function applyTitleResults(results, revisionById, titles, cache) {
  for (const r of results ?? []) {
    if (r === null || typeof r !== "object" || typeof r.sessionId !== "string" || r.status !== "fulfilled") continue;
    const title = r.value && r.value.title && typeof r.value.title.title === "string" ? r.value.title.title : "";
    if (title.length > 0) titles.set(r.sessionId, title);
    cache.set(r.sessionId, { revision: revisionById.get(r.sessionId), title });
  }
  return titles.size;
}

/** The snapshot revision a title cache is keyed by, when the backend exposes one. */
function revisionOf(snapshot) {
  if (snapshot === null || typeof snapshot !== "object") return undefined;
  const revision = snapshot.revision;
  return typeof revision === "number" || typeof revision === "string" ? revision : undefined;
}

/**
 * The /list payload while the harness services are still coming up. It has to
 * keep the SAME shape as a full listing: the client reads `unreadable`,
 * `backupDefaultDir` and `version` off every response, and a missing version
 * used to render a bare "v" in the settings title.
 */
export function emptyListing() {
  return {
    workspaces: [],
    sessions: [],
    archivedSessionIds: [],
    unreadable: [],
    backupDefaultDir: backupDefaultDir(),
    version: VERSION
  };
}

async function buildList(ctx, titleCache = new Map()) {
  const registry = ctx.get("workspaceRegistry");
  const persistence = ctx.get("sessionPersistence");
  if (!registry || !persistence) return emptyListing();

  const workspaces = registry.list().map((entity) => ({
    id: entity.id,
    title: entity.title,
    path: entity.path,
    sessionCount: entity.sessionIds.length
  }));

  const archivedSessionIds = Array.isArray(registry.archivedSessionIds) ? [...registry.archivedSessionIds] : [];
  // DSH >= 0.1.2 persistence.list() returns snapshots [{ header, revision, sizeBytes }];
  // older DSH returns bare headers. headerOf() normalises both.
  const snapshots = await persistence.list();

  const query = ctx.get("sessionQuery");
  const titles = new Map();
  if (query && typeof query.readTitleSnapshots === "function") {
    // A title snapshot is the expensive part of this listing (~10 ms per
    // session measured), and it changes only when the session does: the
    // snapshot revision is stat-derived, so ask again only for what moved.
    const entries = [];
    for (const snapshot of snapshots) {
      const id = headerOf(snapshot)?.id;
      if (typeof id === "string" && id.length > 0) entries.push({ id, revision: revisionOf(snapshot) });
    }
    const stale = selectStaleTitleIds(entries, titleCache);
    for (const entry of entries) {
      const hit = titleCache.get(entry.id);
      if (hit !== undefined && typeof hit.title === "string" && hit.title.length > 0) titles.set(entry.id, hit.title);
    }
    if (stale.length > 0) {
      try {
        const results = await query.readTitleSnapshots(stale);
        const byId = new Map(entries.map((entry) => [entry.id, entry.revision]));
        applyTitleResults(results, byId, titles, titleCache);
      } catch {
        // best effort: a failed lookup leaves the cached titles in place
      }
    }
    pruneTitleCache(titleCache, new Set(entries.map((entry) => entry.id)));
  }

  const sessions = ctx.get("sessions");
  const agents = ctx.get("agents");
  const accountedBy = new Map();
  for (const entity of registry.entities.values()) {
    for (const id of entity.record.sessionIds) {
      if (!accountedBy.has(id)) accountedBy.set(id, entity);
    }
  }

  const items = [];
  // Sessions that are not accounted by a workspace fall back to resolving their
  // own cwd. Many share one cwd (a deleted workspace, a batch moved together),
  // so resolve each cwd once instead of once per session.
  const canonicalCwdCache = new Map();
  for (const snapshot of snapshots) {
    const header = headerOf(snapshot);
    if (!header) continue;
    let entity = accountedBy.get(header.id);
    if (entity === undefined && typeof header.cwd === "string") {
      try {
        let canonical = canonicalCwdCache.get(header.cwd);
        if (canonical === undefined) {
          canonical = await realpath(header.cwd);
          canonicalCwdCache.set(header.cwd, canonical);
        }
        for (const ws of registry.entities.values()) {
          if (ws.path === canonical) {
            entity = ws;
            break;
          }
        }
      } catch {
        // ungrouped; remember the failure too, so a deleted workspace shared by
        // many sessions is not re-probed for each of them
        canonicalCwdCache.set(header.cwd, null);
      }
    }
    const agent = agents && typeof agents.get === "function" ? agents.get(header.id) : undefined;
    items.push({
      id: header.id,
      title: titles.get(header.id) || null,
      cwd: header.cwd || null,
      createdAt: header.createdAt,
      archived: archivedSessionIds.includes(header.id),
      running: !!(agent && agent.status === "running"),
      live: !!(sessions && typeof sessions.get === "function" && sessions.get(header.id) !== undefined),
      workspaceId: entity ? entity.id : undefined,
      workspaceTitle: entity ? entity.title : undefined
    });
  }
  items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  // Sessions that exist on disk but are absent from persistence.list(): their
  // header could not be read (a truncated or corrupt log, a stray directory), so
  // they are invisible everywhere and undeletable through the UI. Report them so
  // the user can clean them up instead of staring at a hidden file.
  let unreadable = [];
  try {
    unreadable = await findUnreadableSessions(new Set(items.map((item) => item.id)));
  } catch {
    // A listing never fails because the fallback scan did.
  }

  return { workspaces, sessions: items, archivedSessionIds, unreadable, backupDefaultDir: backupDefaultDir(), version: VERSION };
}

/**
 * Session directories under the sessions root whose id is not among `knownIds`.
 * `knownIds` is what the backend itself could read, so anything left over is a
 * directory it could not interpret. Exported for tests.
 */
export async function findUnreadableSessions(knownIds) {
  const root = dshSessionsRoot();
  const known = knownIds instanceof Set ? knownIds : new Set(knownIds ?? []);
  const found = [];
  let projects;
  try {
    projects = await readdir(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    let entries;
    try {
      entries = await readdir(join(root, project.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const id = decodeSegment(entry.name);
      if (id !== undefined && known.has(id)) continue;
      found.push({ id: id ?? null, dir: entry.name, path: join(root, project.name, entry.name) });
    }
  }
  return found;
}

/**
 * The artifact directory of `sessionId` as found on disk, or undefined. Used
 * when the backend cannot produce a header for it (an unreadable log), where a
 * directory that still exists is the only thing the user can act on.
 */
async function findSessionDirOnDisk(sessionId) {
  const root = dshSessionsRoot();
  let encoded;
  try {
    encoded = encodeSegment(sessionId);
  } catch {
    return undefined;
  }
  let projects;
  try {
    projects = await readdir(root, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const candidate = join(root, project.name, encoded);
    if (await exists(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Every project bucket under `sessionsRoot` that already holds a directory for
 * `sessionId`. An id must be unique across the WHOLE sessions root, not just
 * the selected workspace's bucket: the JSONL backend refuses to list at all
 * when one id appears in two project directories ("duplicate JSONL session id
 * ... appears in multiple project directories"), so an import that installs a
 * second copy takes the app down. Import has to look beyond its destination.
 */
export async function bucketsContainingSession(sessionsRoot, sessionId) {
  let encoded;
  try {
    encoded = encodeSegment(sessionId);
  } catch {
    return [];
  }
  let projects;
  try {
    projects = await readdir(sessionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const buckets = [];
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const bucket = join(sessionsRoot, project.name);
    if (await exists(join(bucket, encoded))) buckets.push(bucket);
  }
  return buckets;
}

// ---------------------------------------------------------------------------
// HTTP route
// ---------------------------------------------------------------------------

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        resolve(Buffer.concat(chunks).toString("utf8"));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(JSON.stringify(payload));
}

// ---------------------------------------------------------------------------
// Archive / unarchive
// ---------------------------------------------------------------------------

function sessionIdOf(args) {
  if (args === null || typeof args !== "object") throw fail("session-id-required", "sessionId is required");
  const id = args.sessionId;
  if (typeof id !== "string" || id.length === 0) throw fail("session-id-required", "sessionId is required");
  return id;
}

/**
 * Archive one session durably through the registry's official API. The
 * session keeps its workspace accounting slot (unarchiving restores the
 * position); it simply disappears from every grouping surface.
 */
async function archiveSession(ctx, sessionId) {
  const registry = ctx.get("workspaceRegistry");
  if (!registry) throw fail("registry-unavailable", "Workspace registry service is unavailable");
  if (sessionRunning(ctx, sessionId)) throw fail("session-running", `Session is running and cannot be archived: ${sessionId}`);
  await registry.archiveSession(sessionId);
  return { ok: true, archived: true, sessionId, archivedSessionIds: [...registry.archivedSessionIds] };
}

/**
 * Remove one id from the durable archive set. The registry has no official
 * unarchive method, so this reaches into its durable state the same way the
 * archived-sessions plugin does (proven in production): write the next state
 * through the registry's own setState, falling back to the storage domain.
 * The session keeps its `sessionIds` slot, so unarchiving restores its
 * original workspace position.
 */
async function unarchiveSession(ctx, sessionId) {
  const registry = ctx.get("workspaceRegistry");
  if (!registry) throw fail("registry-unavailable", "Workspace registry service is unavailable");
  if (!registry.state || typeof registry.state !== "object") {
    throw fail("registry-not-started", "Workspace registry is not started");
  }
  const current = registry.archivedSessionIds;
  if (!Array.isArray(current) || !current.includes(sessionId)) {
    // Idempotent: restoring a session that is not archived is a no-op, not a
    // failure. A second click, a retry, or two clients racing must not turn a
    // successful restore into an error toast.
    return {
      ok: true,
      archived: false,
      sessionId,
      changed: false,
      archivedSessionIds: Array.isArray(current) ? [...current] : []
    };
  }
  const next = current.filter((id) => id !== sessionId);
  const state = Object.assign({}, registry.state, { archivedSessionIds: next });
  if (typeof registry.setState === "function") {
    await registry.setState(state);
    return { ok: true, archived: false, sessionId, changed: true, archivedSessionIds: [...state.archivedSessionIds] };
  }
  const domain = ctx.get("storageDomain");
  if (!domain) throw fail("domain-unavailable", "Storage domain service is unavailable");
  const unit = domain.get("workspace");
  if (!unit || !unit.global || typeof unit.global.set !== "function") {
    throw fail("domain-unavailable", "Workspace domain is not open");
  }
  await unit.global.set(state);
  registry.state = state;
  return { ok: true, archived: false, sessionId, changed: true, archivedSessionIds: [...state.archivedSessionIds] };
}

// ---------------------------------------------------------------------------
// Backup / delete
// ---------------------------------------------------------------------------

/** Recursive byte size of a directory (bounded depth). */
async function dirSizeBytes(dir, depth) {
  try {
    const info = await stat(dir);
    if (!info.isDirectory()) return info.size || 0;
    if (depth > 10) return 0;
    let total = 0;
    let entries = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      const child = join(dir, entry.name);
      total += entry.isDirectory() ? await dirSizeBytes(child, depth + 1) : (entry.isSymbolicLink() ? 0 : (await stat(child).catch(() => 0))?.size ?? 0);
    }
    return total;
  } catch {
    return 0;
  }
}

function dshHomeDir() {
  return process.env.DSH_HOME || join(homedir(), ".dsh");
}

/** Default backup root: <DSH_HOME>/backups/sessions (created on demand). */
export function backupDefaultDir() {
  return join(dshHomeDir(), "backups", "sessions");
}

/** Locate a session's artifact directory + header, or throw. */
async function locateSession(ctx, sessionId) {
  const persistence = ctx.get("sessionPersistence");
  if (!persistence) throw fail("persistence-unavailable", "Session persistence service is unavailable");
  const header = await findHeader(ctx, persistence, sessionId);
  if (header === undefined) throw fail("session-not-found", `No persisted record found for session: ${sessionId}`);
  let located = await resolveExistingLogPath(persistence, header);
  if (!located || typeof located.path !== "string" || located.path.length === 0) {
    throw fail("locate-failed", `Cannot locate the session archive: ${sessionId}`);
  }
  // The registry index is fast but can lag a change made outside this process
  // (another DSH instance moving the session). When its header leads nowhere and
  // the authoritative one names a different directory, retry once before giving
  // up — otherwise a healthy session looks like a missing artifact.
  if (!(await exists(located.path))) {
    const fresh = await freshHeader(persistence, sessionId);
    if (fresh !== undefined && fresh.cwd !== header.cwd) {
      const retried = await resolveExistingLogPath(persistence, fresh);
      if (retried && typeof retried.path === "string" && (await exists(retried.path))) {
        return { persistence, header: fresh, logPath: retried.path };
      }
    }
  }
  return { persistence, header, logPath: located.path };
}

// ---------------------------------------------------------------------------
// Archive helpers — small, dependency-free ZIP (DEFLATE) and tar.gz (ustar)
// writers/readers so backup produces a real archive file the user can pick
// (.zip for Windows, .tar.gz for Linux) and import can read it back.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  if (nativeCrc32 !== undefined) return nativeCrc32(buf) >>> 0;
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/**
 * Whether `data` is already compressed, by name or by magic bytes.
 *
 * Deflating such a payload costs real CPU (measured ~120 ms per 5 MB — the same
 * at every level) and cannot shrink it, so the ZIP writer stores it instead.
 * Session logs on a zstd backend and most attachment blobs (PNG, JPEG, ZIP,
 * zstd) hit this path; the content-addressed attachment store has no extension
 * to go by, which is why the sniff looks at the bytes. Exported for tests.
 */
export function looksPrecompressed(name, data) {
  if (typeof name === "string" && /\.(zst|zstd|gz|tgz|zip|png|jpe?g|gif|webp|avif|mp4|m4a|mp3|ogg|woff2?|br|xz|7z|rar)$/i.test(name)) {
    return true;
  }
  if (!Buffer.isBuffer(data) || data.length < 4) return false;
  if (data[0] === 0x28 && data[1] === 0xb5 && data[2] === 0x2f && data[3] === 0xfd) return true; // zstd
  if (data[0] === 0x1f && data[1] === 0x8b) return true; // gzip
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return true; // PNG
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return true; // JPEG
  if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38) return true; // GIF
  if (data[0] === 0x50 && data[1] === 0x4b && (data[2] === 0x03 || data[2] === 0x05 || data[2] === 0x07)) return true; // ZIP
  if (data[0] === 0x37 && data[1] === 0x7a && data[2] === 0xbc && data[3] === 0xaf) return true; // 7z
  if (data[0] === 0x52 && data[1] === 0x61 && data[2] === 0x72 && data[3] === 0x21) return true; // RAR
  if (data.length >= 12 && data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") return true;
  return false;
}

const DEFLATE_SAMPLE_BYTES = 64 * 1024;
const DEFLATE_SAMPLE_RATIO = 0.97;

/**
 * Whether this member is worth deflating at all.
 *
 * Already-compressed content is stored outright (see {@link looksPrecompressed}).
 * Anything else is decided by deflating a small sample first: deflate costs
 * ~25 ms per MB on incompressible data and cannot shrink it, so a payload whose
 * first 64 KB does not compress is carried verbatim. A 20 MB random attachment
 * measured ~500 ms of pure waste before this check. Exported for tests.
 */
export function shouldDeflate(name, data) {
  if (looksPrecompressed(name, data)) return false;
  if (!Buffer.isBuffer(data) || data.length < 4096) return true;
  const sample = data.subarray(0, DEFLATE_SAMPLE_BYTES);
  let deflatedSample;
  try {
    deflatedSample = deflateRawSync(sample);
  } catch {
    return true;
  }
  return deflatedSample.length < sample.length * DEFLATE_SAMPLE_RATIO;
}

/** Build a ZIP archive from `[{ name, data }]` (files may be directories via trailing slash). */
export function makeZip(files) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name.replace(/\\/g, "/"), "utf8");
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), "utf8");
    const crc = crc32(data);
    const deflated = shouldDeflate(f.name, data) ? deflateRawSync(data) : data;
    const useDeflate = deflated.length < data.length;
    const comp = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    local.push(Buffer.concat([lh, nameBuf, comp]));
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([ch, nameBuf]));
    offset += 30 + nameBuf.length + comp.length;
  }
  let centralSize = 0;
  for (const c of central) centralSize += c.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...local, ...central, eocd]);
}

/** Read a ZIP archive buffer back into `[{ name, data }]`. */
export function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("zip: end-of-central-directory not found");
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error("zip: bad central-directory signature");
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOffset = buf.readUInt32LE(off + 42);
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString("utf8");
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error("zip: bad local-header signature");
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dStart = localOffset + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dStart, dStart + compSize);
    const data = method === 8 ? inflateRawSync(comp) : comp;
    out.push({ name, data: Buffer.from(data) });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** Build a gzip-compressed tar (ustar) archive from `[{ name, data }]`. */
export function makeTarGz(files) {
  const blocks = [];
  for (const f of files) {
    let name = f.name.replace(/\\/g, "/");
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), "utf8");
    // ustar: name (100) + prefix (155); split at a '/' boundary if needed.
    let prefix = "";
    if (Buffer.byteLength(name, "utf8") > 100) {
      const parts = name.split("/");
      let n = parts.pop() || "";
      while (parts.length && Buffer.byteLength(prefix + (prefix ? "/" : "") + parts.join("/"), "utf8") <= 155) {
        prefix = parts.join("/");
        parts.pop();
      }
      name = n;
      if (parts.length) { name = parts.join("/") + "/" + name; prefix = ""; }
    }
    const header = Buffer.alloc(512);
    header.write(name.slice(0, 100), 0, "utf8");
    header.write("0000644\0", 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(data.length.toString(8).padStart(11, "0") + "\0", 124, "ascii");
    header.write("00000000000\0", 136, "ascii");
    header.write("        ", 148, "ascii");
    header.writeUInt8(0x30, 156);
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");
    header.write(prefix.slice(0, 155), 345, "utf8");
    let chksum = 0;
    for (let i = 0; i < 512; i++) chksum += header[i];
    header.write(chksum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
    blocks.push(header);
    const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
    data.copy(padded, 0);
    blocks.push(padded);
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

/** Read a gzip-compressed tar archive buffer back into `[{ name, data }]`. */
export function readTarGz(buf) {
  const tar = gunzipSync(buf);
  const out = [];
  let off = 0;
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    let name = header.subarray(0, 100).toString("utf8").replace(/\0[\s\S]*$/, "");
    const size = parseInt(header.subarray(124, 136).toString("ascii").replace(/\0[\s\S]*$/, ""), 8) || 0;
    const typeflag = String.fromCharCode(header[156]);
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0[\s\S]*$/, "");
    if (prefix) name = prefix + "/" + name;
    const dataStart = off + 512;
    const data = tar.subarray(dataStart, dataStart + size);
    if (typeflag === "0" || typeflag === "\0" || typeflag === " ") {
      out.push({ name, data: Buffer.from(data) });
    }
    off = dataStart + Math.ceil(size / 512) * 512;
  }
  return out;
}

/** Recursively read a directory into `[{ name (relative, '/'-separated), data }]`. */
async function gatherDirFiles(dir) {
  const out = [];
  async function walk(abs, rel) {
    for (const entry of await readdir(abs, { withFileTypes: true })) {
      const childAbs = join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(childAbs, childRel);
      else if (entry.isSymbolicLink()) continue;
      else out.push({ name: childRel, data: await readFile(childAbs) });
    }
  }
  await walk(dir, "");
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The path segments an archive member name may expand to, or `undefined` when
 * the name is unsafe to extract. Only relative, ordinary segments survive: an
 * absolute name, a drive/UNC prefix, a `..` segment or an embedded NUL would let
 * a crafted archive write outside the extraction directory (CWE-22, "zip-slip" /
 * "tar-slip"). Backslashes are treated as separators because Windows resolves
 * them that way. Empty and `.` segments are dropped rather than refused — they
 * cannot escape, and `tar czf … .` legitimately produces `./<name>` members.
 * Exported for tests.
 */
export function safeArchivePath(name) {
  if (typeof name !== "string" || name.length === 0) return undefined;
  if (name.includes("\0")) return undefined;
  const normalized = name.replace(/\\/g, "/");
  if (normalized.startsWith("/")) return undefined; // absolute, or UNC
  if (/^[A-Za-z]:/.test(normalized)) return undefined; // drive-relative or drive-absolute
  const parts = [];
  for (const segment of normalized.split("/")) {
    if (segment.length === 0 || segment === ".") continue; // separator noise / no-op
    if (segment === "..") return undefined; // parent traversal
    parts.push(segment);
  }
  return parts.length > 0 ? parts : undefined;
}

/**
 * Extract archive members into `destDir`, tolerating the two common layouts:
 *   - flat (the package files at the archive root), and
 *   - wrapped (Windows "Compressed Folder" puts everything under one
 *     top-level folder, e.g. `<sessionId>/manifest.json`).
 * Directory entries (names ending in `/`) are skipped; a common top-level
 * folder prefix is stripped so the package files land at the root.
 *
 * Every member name is validated BEFORE any of that layout logic runs, and a
 * single unsafe name refuses the whole package (fail closed): an import either
 * lands completely inside `destDir` or writes nothing at all.
 */
export async function extractMembersToDir(members, destDir) {
  const files = [];
  for (const member of members || []) {
    if (!member || typeof member.name !== "string" || member.name.length === 0) continue;
    if (member.name.endsWith("/")) continue; // directory entry
    const parts = safeArchivePath(member.name);
    if (parts === undefined) {
      throw fail("unsafe-archive-member", `Unsafe archive member name (refused): ${JSON.stringify(member.name)}`);
    }
    files.push({ name: member.name, data: member.data, parts });
  }
  let strip = "";
  if (files.length > 0) {
    const first = files[0].parts[0];
    const allSame = files.every((f) => f.parts[0] === first);
    // Only treat the shared folder as a wrapper when removing it exposes the
    // package root (a manifest.json or a session log). This keeps a legitimate
    // top-level folder such as `attachments/` from being stripped.
    const exposesRoot = allSame && files.some((f) => {
      const rel = f.parts.slice(1).join("/");
      return rel === "manifest.json" || /^session\.jsonl(\.zstd)?$/.test(rel);
    });
    if (exposesRoot) strip = first;
  }
  for (const f of files) {
    const parts = f.parts.length > 1 && strip === f.parts[0] ? f.parts.slice(1) : f.parts;
    const dest = join(destDir, ...parts);
    // Belt and braces on top of `safeArchivePath`: the resolved path must still
    // land inside the extraction directory.
    const rel = relative(destDir, dest);
    if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) {
      throw fail("unsafe-archive-member", `Archive member escapes the extraction directory (refused): ${JSON.stringify(f.name)}`);
    }
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, f.data);
  }
}

/** Read the session header (`{ id, cwd, createdAt, ... }`) from a session log file. */
export async function readLogHeader(logPath) {
  const compressed = logPath.endsWith(".jsonl.zstd");
  const raw = await readFile(logPath);
  let plaintext;
  if (compressed) {
    const { frames } = scanZstdFrames(raw);
    if (frames.length === 0) throw new Error("empty or header-less Zstandard session log");
    plaintext = zstdDecompressSync(raw.subarray(frames[0].start, frames[0].end)).toString("utf8");
  } else {
    plaintext = raw.toString("utf8");
  }
  const nl = plaintext.indexOf("\n");
  const line = nl === -1 ? plaintext : plaintext.slice(0, nl);
  return JSON.parse(line);
}

// ---------------------------------------------------------------------------
// Attachments — image/file attachments live OUTSIDE the session directory, in
// <DSH_HOME>/attachments/v1/<store>/<sha[0:2]>/<sha256>. A session log refers
// to them by `"attachmentId":"sha256:<64hex>"`, so a portable backup must
// carry the referenced objects too or the restored session cannot re-send any
// message that contains an image/file (ATTACHMENT_NOT_FOUND at request time).
// ---------------------------------------------------------------------------

/** Attachment id shape used by the harness: `sha256:<64 lowercase hex>`. */
const ATTACHMENT_ID_RE = /"attachmentId"\s*:\s*"(sha256:[0-9a-f]{64})"/g;

/** Root of the content-addressed attachment store: <DSH_HOME>/attachments/v1. */
export function attachmentStoreRoot() {
  return join(dshHomeDir(), "attachments", "v1");
}

/** Collect every distinct `sha256:<hex>` attachment id referenced by a session log. */
export function collectAttachmentIds(raw) {
  const ids = new Set();
  const scan = (text) => {
    ATTACHMENT_ID_RE.lastIndex = 0;
    let m;
    while ((m = ATTACHMENT_ID_RE.exec(text)) !== null) ids.add(m[1]);
  };
  if (raw.length >= 4 && raw.readUInt32LE(0) === ZSTD_MAGIC) {
    const { frames } = scanZstdFrames(raw);
    for (const f of frames) {
      try { scan(zstdDecompressSync(raw.subarray(f.start, f.end)).toString("utf8")); } catch { /* skip a torn frame */ }
    }
  } else {
    scan(raw.toString("utf8"));
  }
  return [...ids];
}

/** Candidate store-relative paths for one attachment digest (image objects first). */
export function attachmentRelativePaths(hex) {
  const p = hex.slice(0, 2);
  return [`objects/${p}/${hex}`, `file-objects/${p}/${hex}`];
}

/**
 * The attachment ids a log references that a package does NOT carry, because the
 * blob is not in this machine's store (a DSH_HOME move that dropped
 * `attachments/`, a manual cleanup, an interrupted restore). Order-preserving
 * and de-duplicated. Exported for tests.
 */
export function missingAttachmentIds(referencedIds, packagedIds) {
  const packaged = new Set(packagedIds ?? []);
  const seen = new Set();
  const missing = [];
  for (const id of referencedIds ?? []) {
    if (packaged.has(id) || seen.has(id)) continue;
    seen.add(id);
    missing.push(id);
  }
  return missing;
}

/** Recursively copy packaged attachments into the live store; content-addressed, so existing files are kept. */
export async function restoreAttachments(fromDir, toRoot) {
  let restored = 0;
  async function walk(abs, rel) {
    for (const entry of await readdir(abs, { withFileTypes: true })) {
      const childAbs = join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(childAbs, childRel);
      } else {
        const target = join(toRoot, ...childRel.split("/").filter(Boolean));
        await mkdir(dirname(target), { recursive: true });
        if (!(await exists(target))) {
          await cp(childAbs, target);
          restored += 1;
        }
      }
    }
  }
  await walk(fromDir, "");
  return restored;
}

// ---------------------------------------------------------------------------
// Session log physical encoding — the JSONL backend is configured for exactly
// one of `zstd` (default) and `none`, and rejects a session directory whose
// generation log uses the other one. `checkRootEncoding()` walks EVERY project
// directory, so one foreign-encoded artifact makes the harness reader throw for
// the whole root (the session list goes blank/500). A package therefore must be
// re-encoded to the LOCAL container on import, never copied verbatim.
// ---------------------------------------------------------------------------

/** Canonical session log names: `session.jsonl[.zstd]` and `session.vN.jsonl[.zstd]`. */
const GENERATION_LOG_RE = /^(session(?:\.v[1-9][0-9]*)?)\.jsonl(\.zstd)?$/;

/** Physical encoding of a session log filename (`zstd`/`none`), or undefined if it is not one. */
export function logEncodingOf(filename) {
  const match = GENERATION_LOG_RE.exec(filename);
  if (match === null) return undefined;
  return match[2] === ".zstd" ? "zstd" : "none";
}

/** The same generation log name expressed in `to`'s physical encoding. */
export function reencodeLogName(filename, to) {
  const match = GENERATION_LOG_RE.exec(filename);
  if (match === null) return filename;
  return `${match[1]}.jsonl${to === "zstd" ? ".zstd" : ""}`;
}

/**
 * Canonical log filename for a declared Session format version and physical
 * encoding. The backend cross-checks the two ("session generation filename
 * identifies v0, but its header identifies v3"), so a package whose filename
 * and header disagree has to be renamed on import.
 */
export function sessionLogName(version, encoding) {
  const generation = Number.isSafeInteger(version) && version > 0 ? `.v${version}` : "";
  return `session${generation}.jsonl${encoding === "zstd" ? ".zstd" : ""}`;
}

/**
 * The Session format version a canonical log filename declares
 * (`session.jsonl` -> 0, `session.v3.jsonl.zstd` -> 3), or `undefined` when the
 * name is not a canonical generation log. Exported for tests.
 */
export function generationLogVersion(filename) {
  const match = GENERATION_LOG_RE.exec(filename);
  if (match === null) return undefined;
  const versioned = /^session\.v([1-9][0-9]*)$/.exec(match[1]);
  if (versioned !== null) {
    const version = Number(versioned[1]);
    return Number.isSafeInteger(version) ? version : undefined;
  }
  return match[1] === "session" ? 0 : undefined;
}

/**
 * The session log a HAND-MADE package (a zipped session folder that carries no
 * manifest) should be imported from: the newest canonical generation it
 * contains. DSH renames the log on every format bump (`session.jsonl` ->
 * `session.v4.jsonl`), so matching only the current generation's exact name
 * would refuse a folder that this very harness wrote.
 */
export async function findPackageLog(dir) {
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return undefined;
  }
  let best;
  let bestVersion = -1;
  for (const name of entries) {
    if (GENERATION_LOG_RE.exec(name) === null) continue;
    const version = generationLogVersion(name);
    if (version === undefined) continue;
    const better = version > bestVersion || (version === bestVersion && name.endsWith(".jsonl"));
    if (better) {
      best = name;
      bestVersion = version;
    }
  }
  return best;
}

/**
 * The path `persistence.locate()` names when it exists on disk, otherwise the
 * newest canonical generation that does.
 *
 * `locate()` is refusal diagnostics, not a filesystem probe: it names the
 * CURRENT format generation without touching the disk, while the harness
 * materialises that generation lazily, when the session is next opened. A
 * session last written by an older harness therefore has no current-generation
 * file for as long as it stays closed — and every artifact operation (move,
 * backup, delete) would refuse a perfectly healthy session.
 *
 * The directory is therefore the authority: the newest canonical generation
 * actually present is the one the harness itself reads, with the located
 * physical encoding breaking a version tie. A directory with no canonical log at
 * all keeps the located path, so the caller still reports it as missing.
 * Exported for tests.
 */
export async function resolveExistingLogPath(persistence, header) {
  const located = persistence.locate(header);
  if (!located || typeof located.path !== "string" || located.path.length === 0) return located;
  const dir = dirname(located.path);
  const wantZstd = located.path.endsWith(".jsonl.zstd");
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return located;
  }
  const generations = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const version = generationLogVersion(entry.name);
    if (version === undefined) continue;
    generations.push({ version, zstd: entry.name.endsWith(".jsonl.zstd"), path: join(dir, entry.name) });
  }
  if (generations.length === 0) return located;
  generations.sort((a, b) => (b.version - a.version) || (Number(b.zstd === wantZstd) - Number(a.zstd === wantZstd)));
  return { ...located, path: generations[0].path };
}

/**
 * Re-encode one session log between the plaintext and concatenated-zstd-frame
 * containers. Plaintext is preserved byte for byte (the header line, every
 * event line and its sequence numbering are untouched); only the container
 * changes. The zstd layout mirrors the backend exactly: the header line alone
 * in the first frame, the remaining lines in the following frames.
 */
export function convertLogEncoding(raw, from, to) {
  if (from === to || raw.length === 0) return raw;
  if (from === "zstd") {
    const { frames } = scanZstdFrames(raw);
    return Buffer.concat(frames.map((frame) => zstdDecompressSync(raw.subarray(frame.start, frame.end))));
  }
  const text = raw.toString("utf8");
  const cut = text.indexOf("\n");
  const head = cut === -1 ? text : text.slice(0, cut + 1);
  const rest = cut === -1 ? "" : text.slice(cut + 1);
  const frames = [zstdCompressSync(Buffer.from(head, "utf8"), CHECKSUM_OPTIONS)];
  if (rest.length > 0) frames.push(zstdCompressSync(Buffer.from(rest, "utf8"), CHECKSUM_OPTIONS));
  return Buffer.concat(frames);
}

// ---------------------------------------------------------------------------
// Event-vocabulary compatibility — a package exported by a NEWER harness can
// carry event types this machine does not know. The JSONL backend refuses such
// a session fail-closed unless the event envelope carries the compatibility
// marker `ignorable: true` (the contract documented on `SessionEvent.ignorable`
// in @deepseek-ai/dsh-session): a marked unknown event is retained verbatim but
// skipped, so the conversation replays unchanged. Writers of a new event type
// are expected to set that marker themselves; when they do not, importing the
// package verbatim installs a session directory the harness then refuses to
// open ("contains event type ... unknown to this harness and not marked
// ignorable") even though the plugin reported success. Import therefore marks
// those events on the user's behalf and reports what it had to skip.
// ---------------------------------------------------------------------------

/**
 * Add the `ignorable` compatibility marker to every event whose type this
 * harness does not know, so a log written by a newer harness stays readable
 * here. Only frames that contain such an event are re-compressed; the header
 * frame and every untouched frame keep their original bytes and checksum, and
 * an event that is known, already marked or unparsable is left exactly as it
 * is. Event order, sequence numbering and the event count never change.
 *
 * @param raw - the raw log bytes (plaintext JSONL or concatenated zstd frames).
 * @param compressed - whether the log is zstd-encoded.
 * @param knownTypes - the event types this harness understands; without a
 *   vocabulary (undefined or empty) the log is returned untouched.
 * @returns `{ bytes, events }` — the possibly identical log bytes, and every
 *   marked event in log order. `bytes === raw` means nothing had to change.
 */
export function markUnknownEventsIgnorable(raw, compressed, knownTypes) {
  if (!(knownTypes instanceof Set) || knownTypes.size === 0) return { bytes: raw, events: [] };
  const marked = [];
  if (!compressed) {
    const lines = raw.toString("utf8").split("\n");
    if (!markUnknownEventLines(lines, knownTypes, marked, 1)) return { bytes: raw, events: [] };
    return { bytes: Buffer.from(lines.join("\n"), "utf8"), events: marked };
  }
  const { frames, tornStart } = scanZstdFrames(raw);
  if (frames.length === 0) throw new Error("empty or header-less Zstandard session log");
  const out = [];
  let changed = false;
  let keptRest = false;
  for (let index = 0; index < frames.length; index++) {
    const frame = frames[index];
    const bytes = raw.subarray(frame.start, frame.end);
    // The header frame is never rewritten: the backend requires it to be
    // exactly one header line, and re-compressing it would only risk that.
    if (index === 0) {
      out.push(bytes);
      continue;
    }
    let text;
    try {
      text = zstdDecompressSync(bytes).toString("utf8");
    } catch {
      // An undecodable frame means the rest of the file cannot be interpreted:
      // keep the remaining bytes verbatim instead of guessing at them.
      out.push(raw.subarray(frame.start));
      keptRest = true;
      break;
    }
    const lines = text.split("\n");
    if (!markUnknownEventLines(lines, knownTypes, marked, 0)) {
      out.push(bytes);
      continue;
    }
    changed = true;
    out.push(zstdCompressSync(Buffer.from(lines.join("\n"), "utf8"), CHECKSUM_OPTIONS));
  }
  if (!changed) return { bytes: raw, events: [] };
  if (!keptRest && tornStart !== undefined) out.push(raw.subarray(tornStart));
  return { bytes: Buffer.concat(out), events: marked };
}

/**
 * Mark every unknown, unmarked event line in place.
 * @param lines - the decoded lines of one frame, or of a whole plaintext log.
 * @param knownTypes - the event types this harness understands.
 * @param marked - collects `{ type, seq }` for every marked event, in log order.
 * @param startIndex - 0 for an event-only frame, 1 for a whole log (header first).
 * @returns whether any line changed.
 */
function markUnknownEventLines(lines, knownTypes, marked, startIndex) {
  let changed = false;
  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i];
    if (line.length === 0) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue; // never touch a line we cannot prove is an event
    }
    if (event === null || typeof event !== "object" || typeof event.type !== "string") continue;
    if (knownTypes.has(event.type) || event.ignorable === true) continue;
    // The writer's envelope order is `type, seq, time, data`; the marker goes last.
    lines[i] = JSON.stringify({ ...event, ignorable: true });
    marked.push({ type: event.type, seq: typeof event.seq === "number" ? event.seq : null });
    changed = true;
  }
  return changed;
}

/**
 * The event vocabulary of the harness this plugin runs inside, resolved through
 * the harness' own package so the plugin never has to carry a copy of a
 * vocabulary that grows with every DSH release. `undefined` when that package
 * is not resolvable from this plugin (an unusual install layout): the import
 * then behaves exactly as before and leaves foreign events untouched.
 */
async function loadKnownEventTypes() {
  try {
    const mod = await import("@deepseek-ai/dsh-session");
    const known = mod?.KNOWN_SESSION_EVENT_TYPES;
    return known instanceof Set && known.size > 0 ? known : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Compact `{ type, count }` summary of the events an import had to mark. A
 * package normally carries both the legacy `session.jsonl` and the current
 * `session.vN.jsonl` generation, and both are marked, so the same event would
 * otherwise be counted twice; identity is `(type, seq)`. An event without a
 * numeric seq cannot be identified that way and is always counted.
 * Exported for tests.
 */
export function summarizeUnknownEvents(events) {
  const seen = new Set();
  const counts = new Map();
  for (const event of events) {
    if (typeof event.seq === "number") {
      const key = `${event.type}\u0000${event.seq}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    counts.set(event.type, (counts.get(event.type) ?? 0) + 1);
  }
  return [...counts].map(([type, count]) => ({ type, count }));
}

/**
 * The physical log encoding this machine's JSONL backend expects. Prefers the
 * backend's own setting; otherwise infers it from a session that already lives
 * here, so an import always matches the local root. `undefined` (an empty
 * machine, or a non-JSONL backend) leaves the package's own encoding in place.
 */
async function localLogEncoding(ctx, sessionsRoot, probe) {
  const persistence = ctx.get("sessionPersistence");
  const configured = persistence?.compression;
  if (configured === "zstd" || configured === "none") return configured;
  if (probe !== undefined) {
    try {
      const known = logEncodingOf(basename(persistence.locate(probe).path));
      if (known !== undefined) return known;
    } catch { /* fall through to the directory scan */ }
  }
  try {
    for (const project of await readdir(sessionsRoot, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      for (const dir of await readdir(join(sessionsRoot, project.name), { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        for (const file of await readdir(join(sessionsRoot, project.name, dir.name))) {
          const found = logEncodingOf(file);
          if (found !== undefined) return found;
        }
      }
    }
  } catch { /* an unreadable root leaves the package encoding untouched */ }
  return undefined;
}

/**
 * Export one session as a PORTABLE archive file that can be re-imported on
 * another machine and resumed seamlessly. The user chooses the format:
 *   - `zip`   -> `<targetDir>/<encodedSessionId>.zip`      (Windows-friendly)
 *   - `targz` -> `<targetDir>/<encodedSessionId>.tar.gz`   (Linux-friendly)
 *
 * The archive contains `manifest.json` (session metadata + the original `cwd`
 * for reference), the session log (`session.jsonl(.zstd)`, whose header carries
 * the `cwd` that import will remap), and any session-local artifact files.
 *
 * Running sessions are refused (the log may be mid-append).
 */
async function backupSession(ctx, sessionId, targetDir, format) {
  if (typeof targetDir !== "string" || targetDir.trim().length === 0) {
    throw fail("backup-dir-required", "A backup folder path is required");
  }
  if (format !== "zip" && format !== "targz") {
    throw fail("backup-format-invalid", "The archive format must be 'zip' or 'targz'");
  }
  if (sessionRunning(ctx, sessionId)) throw fail("session-running", `Session is running and cannot be exported: ${sessionId}`);
  const { header, logPath } = await locateSession(ctx, sessionId);
  const sourceDir = dirname(logPath);
  if (!(await exists(sourceDir))) {
    throw fail("artifact-missing", `Session archive folder is missing (possibly deleted from disk): ${sourceDir}`);
  }
  const destRoot = resolve(targetDir);
  try {
    await mkdir(destRoot, { recursive: true });
  } catch {
    // `mkdir` throws EEXIST for a regular file and EACCES for a read-only
    // location; both are caller-side problems and must not surface as a raw 500.
    throw fail("backup-dir-not-dir", `The backup folder cannot be used (a file with that name may already exist): ${destRoot}`);
  }
  const info = await stat(destRoot).catch(() => undefined);
  if (!info || !info.isDirectory()) throw fail("backup-dir-not-dir", `The backup folder is not a directory: ${destRoot}`);
  const logName = basename(logPath);
  const outFile = join(destRoot, `${encodeSegment(sessionId)}.${format === "zip" ? "zip" : "tar.gz"}`);
  if (await exists(outFile)) {
    throw fail("backup-collision", `A backup archive with the same name already exists; refused to overwrite: ${outFile}`);
  }
  // Collect the attachments the session log references and add them to the package.
  const attachmentMembers = [];
  const referencedAttachments = [];
  const attachmentStore = attachmentStoreRoot();
  try {
    const attIds = collectAttachmentIds(await readFile(logPath));
    referencedAttachments.push(...attIds);
    for (const id of attIds) {
      const hex = id.slice("sha256:".length);
      for (const rel of attachmentRelativePaths(hex)) {
        const abs = join(attachmentStore, ...rel.split("/"));
        if (await exists(abs)) {
          attachmentMembers.push({ id, name: `attachments/v1/${rel}`, data: await readFile(abs), rel });
          break;
        }
      }
    }
  } catch {
    // A log we cannot scan must not fail the whole export; the session files still ship.
  }
  // Referenced but absent from this machine's store: the package cannot carry
  // them, and the restored session would fail on its first send with
  // ATTACHMENT_NOT_FOUND. Report it here, while the user can still act, instead
  // of letting it surface as a broken conversation on the other machine.
  const missingAttachments = missingAttachmentIds(referencedAttachments, attachmentMembers.map((m) => m.id));
  const archived = Array.isArray(ctx.get("workspaceRegistry")?.archivedSessionIds)
    ? ctx.get("workspaceRegistry").archivedSessionIds.includes(sessionId)
    : false;
  const manifest = {
    schema: 1,
    kind: "dsh-session-export",
    sessionId,
    version: header.version,
    createdAt: header.createdAt,
    cwd: header.cwd ?? null,
    parentSession: header.parentSession ?? null,
    agentPreset: header.agentPreset ?? null,
    origin: header.origin ?? null,
    delegationDepth: header.delegationDepth ?? 0,
    // Carried so a restore puts the session back where the user left it: an
    // archived conversation must not silently reappear in the active list.
    archived,
    logName,
    attachments: attachmentMembers.map((m) => m.rel),
    missingAttachments,
    exportedAt: new Date().toISOString()
  };
  const members = [{ name: "manifest.json", data: Buffer.from(JSON.stringify(manifest, null, 2)) }];
  const allFiles = await gatherDirFiles(sourceDir);
  for (const f of allFiles) members.push(f);
  for (const m of attachmentMembers) members.push({ name: m.name, data: m.data });
  if (!members.some((m) => m.name === logName)) {
    throw fail("backup-verify-failed", `Export failed: ${logName} was not included in the archive`);
  }
  const archive = format === "zip" ? makeZip(members) : makeTarGz(members);
  try {
    // `wx` keeps the collision guard atomic: two backups racing for the same
    // name cannot both pass the exists() check above and overwrite each other.
    await writeFile(outFile, archive, { flag: "wx" });
  } catch (error) {
    if (error && error.code === "EEXIST") {
      throw fail("backup-collision", `A backup archive with the same name already exists; refused to overwrite: ${outFile}`);
    }
    throw error;
  }
  return {
    ok: true,
    sessionId,
    cwd: header.cwd ?? null,
    archived,
    backupPath: outFile,
    sizeBytes: archive.length,
    format,
    manifest,
    missingAttachments
  };
}

/**
 * Import a portable export ARCHIVE (the `.zip`/`.tar.gz` file produced by
 * backupSession, or a legacy folder package) and install it as a live session
 * in THIS machine's DSH home, remapping its header `cwd` to `targetPath` (a
 * directory that exists here). This makes a conversation backed up on one
 * machine resumable on another: the conversation's own events are untouched —
 * only the workspace anchor is replaced, plus the `ignorable` marker described
 * below for event types this build does not know.
 *
 * Steps:
 *   1. if `sourcePath` is a file, extract it (zip/tar.gz) to a temp dir;
 *   2. read manifest.json; require `sessionId` and the log file;
 *   3. rewrite the log header `cwd` to the canonical target path, and mark
 *      every event type this harness does not know as `ignorable` (a package
 *      from a newer harness would otherwise install a session this build then
 *      refuses to open, while the import reported success);
 *   4. place the folder at <DSH_HOME>/sessions/<projectKey(target)>/<id>/
 *      (refusing an id that already exists here);
 *   5. copy any other files from the package alongside the log;
 *   6. update the in-memory workspace registry so the sidebar shows it now.
 */
async function importSession(ctx, sourcePath, targetPath) {
  if (typeof sourcePath !== "string" || sourcePath.trim().length === 0) {
    throw fail("import-dir-required", "The import package path is required");
  }
  if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
    throw fail("target-required", "A destination workspace path is required");
  }
  const src = resolve(sourcePath);
  if (!(await exists(src))) throw fail("import-dir-not-found", `The import package path does not exist: ${src}`);
  const srcStat = await stat(src);
  let pkgDir = src;
  let tempDir = null;
  try {
    if (srcStat.isFile()) {
      tempDir = await mkdtemp(join(tmpdir(), "dsh-import-"));
      const bytes = await readFile(src);
      const lower = src.toLowerCase();
      let members;
      if (lower.endsWith(".zip")) members = readZip(bytes);
      else if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) members = readTarGz(bytes);
      else throw fail("import-invalid-package", `Unsupported archive format: ${basename(src)} (expected .zip or .tar.gz)`);
      await extractMembersToDir(members, tempDir);
      pkgDir = tempDir;
    }

    const manifestPath = join(pkgDir, "manifest.json");
    let manifest;
    try {
      manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    } catch {
      // No manifest.json — tolerate manually-zipped session folders by deriving
      // a manifest from the session log header (the import remaps cwd anyway).
      let logGuess;
      try {
        logGuess = await findPackageLog(pkgDir);
      } catch { logGuess = undefined; }
      if (!logGuess) throw fail("import-invalid-package", "Not a valid export package: missing or unreadable manifest.json");
      try {
        const header = await readLogHeader(join(pkgDir, logGuess));
        manifest = {
          sessionId: header.id,
          cwd: header.cwd ?? null,
          version: header.version,
          createdAt: header.createdAt,
          parentSession: header.parentSession,
          agentPreset: header.agentPreset,
          origin: header.origin,
          delegationDepth: header.delegationDepth ?? 0,
          logName: logGuess
        };
      } catch {
        throw fail("import-invalid-package", "Not a valid export package: missing or unreadable manifest.json");
      }
    }
    const sessionId = manifest && typeof manifest.sessionId === "string" ? manifest.sessionId : undefined;
    if (!sessionId) throw fail("import-invalid-package", "The export manifest has no sessionId");
    // Attachments the manifest claims to carry. A trimmed or incomplete archive
    // installs the session but restores fewer files than the conversation
    // references; that is worth reporting at import time, because the failure
    // otherwise only appears later, on the restored session's first send.
    const declaredAttachments = Array.isArray(manifest.attachments)
      ? manifest.attachments.filter((rel) => typeof rel === "string" && rel.length > 0)
      : [];

    const registry = ctx.get("workspaceRegistry");
    const persistence = ctx.get("sessionPersistence");
    if (!registry) throw fail("registry-unavailable", "Workspace registry service is unavailable");
    if (!persistence) throw fail("persistence-unavailable", "Session persistence service is unavailable");

    let logName = typeof manifest.logName === "string" && manifest.logName.length > 0 ? manifest.logName : undefined;
    if (logName !== undefined && (logName !== basename(logName) || GENERATION_LOG_RE.exec(logName) === null)) {
      // manifest.json is untrusted input. A name carrying a path separator would
      // make installLog() write outside the destination directory, and a stray
      // "*.jsonl*" file under a project folder makes the backend reject the
      // WHOLE sessions root on the next read. Only a bare canonical name is safe.
      throw fail("import-invalid-package", `The export manifest names an invalid session log: ${logName}`);
    }
    if (!logName) {
      logName = await findPackageLog(pkgDir);
    }
    if (!logName) throw fail("import-invalid-package", "The export package contains no session log");
    const sourceLog = join(pkgDir, logName);
    // `exists()` also accepts a directory named like a log, and the read below
    // would then fail with a raw EISDIR (500) instead of a coded refusal.
    const sourceStat = await stat(sourceLog).catch(() => undefined);
    if (sourceStat === undefined || !sourceStat.isFile()) {
      throw fail("import-invalid-package", `The export package is missing its log: ${logName}`);
    }

    const missingAttachments = [];
    if (declaredAttachments.length > 0) {
      const packagedAttachments = join(pkgDir, "attachments", "v1");
      for (const rel of declaredAttachments) {
        const packagedPath = join(packagedAttachments, ...rel.split("/").filter(Boolean));
        if (!(await exists(packagedPath))) missingAttachments.push(rel);
      }
    }

    let canonicalTarget;
    try {
      canonicalTarget = await realpath(targetPath);
    } catch {
      throw fail("target-invalid", `Cannot resolve the destination path (it may not exist): ${targetPath}`);
    }
    try {
      if (!(await stat(canonicalTarget)).isDirectory()) throw fail("target-not-dir", `The destination path is not a directory: ${canonicalTarget}`);
    } catch (error) {
      if (error && error.code === "ENOENT") throw fail("target-not-exists", `The destination path does not exist: ${canonicalTarget}`);
      throw error;
    }

    const probe = await findHeader(ctx, persistence, sessionId).catch(() => undefined);
    // A registry header can outlive the directory it points at (an external
    // tool moved it), so locating the probe is allowed to fail; the disk scan
    // below is the authoritative check either way.
    let probePath;
    if (probe !== undefined) {
      try { probePath = persistence.locate(probe).path; } catch { probePath = undefined; }
    }
    // `locate()` returns `<sessionsRoot>/<projectKey>/<sessionDir>/<log>`, so the
    // sessions root is THREE levels up. Two levels up landed on the project
    // folder itself: a session that was deleted and re-imported (or a package
    // whose session the registry still knows) was installed one project deep,
    // invisible to the list, and the `import-session-exists` guard below never
    // fired because the nested path did not exist yet.
    const sessionsRoot = probePath !== undefined ? dirname(dirname(dirname(probePath))) : dshSessionsRoot();
    const targetBucket = join(sessionsRoot, projectKey(canonicalTarget));
    const destDir = join(targetBucket, encodeSegment(sessionId));
    if (await exists(destDir)) {
      throw fail("import-session-exists", `A session with id ${sessionId} already exists on this machine: ${destDir}`);
    }
    // The destination bucket being free is not enough: the same id may already
    // live in ANOTHER workspace (typically because the user meant to move the
    // session, or exported it from one workspace and re-imported it into a
    // different one). Installing it twice makes the backend refuse every list
    // call for the whole sessions root, so refuse here and point at Move.
    const otherBuckets = (await bucketsContainingSession(sessionsRoot, sessionId)).filter((bucket) => bucket !== targetBucket);
    if (otherBuckets.length > 0) {
      const where = otherBuckets.map((bucket) => basename(bucket)).join(", ");
      throw fail(
        "import-session-exists",
        `A session with id ${sessionId} already exists in another workspace (${where}). ` +
        `Use "Move to Workspace" to relocate it, or delete the existing copy before importing.`
      );
    }
    await mkdir(dirname(destDir), { recursive: true });
    await mkdir(destDir, { recursive: true });

    const raw = await readFile(sourceLog);
    const declaredVersion = (await readLogHeader(sourceLog).catch(() => undefined))?.version ?? manifest.version;

    // `destDir` exists from here on, so every later failure has to remove it: a
    // half-installed session directory is exactly the stranded artifact the
    // checks below exist to prevent.
    const rollback = async (code, message) => {
      await rm(destDir, { recursive: true, force: true });
      throw fail(code, message);
    };

    // Install one log artifact: re-encode it to the local container, remap the
    // header `cwd`, and mark the event types this harness does not know (all
    // three steps are container-aware).
    const localEncoding = await localLogEncoding(ctx, sessionsRoot, probe);
    const knownTypes = await loadKnownEventTypes();
    const installedLogs = [];
    const foreignEvents = [];
    const installLog = async (entryName, bytes, isPrimary) => {
      const from = logEncodingOf(entryName) ?? (entryName.endsWith(".jsonl.zstd") ? "zstd" : "none");
      const to = localEncoding ?? from;
      // Everything that interprets the packaged bytes sits under one guard: a log
      // whose bytes are not the container its name promises (a hand-built package)
      // cannot be decoded at any of these steps, and the caller must get a coded
      // error rather than a raw codec message — and no stranded directory.
      let data;
      let outName;
      try {
        data = from === to ? bytes : convertLogEncoding(bytes, from, to);
        if (isPrimary) data = rewriteLogHeader(data, canonicalTarget, to === "zstd", { isSeeded: false });
        outName = from === to ? entryName : reencodeLogName(entryName, to);
        // A package may name its log for a different generation than its header
        // declares (hand-built packages, older harnesses); install the primary
        // log under the name its header announces.
        if (isPrimary && Number.isSafeInteger(declaredVersion)) {
          const canonical = sessionLogName(declaredVersion, to);
          if (!(await exists(join(destDir, canonical)))) outName = canonical;
        }
        // A newer harness may have written event types this build does not know;
        // the backend refuses such a session unless they carry the marker.
        const compat = markUnknownEventsIgnorable(data, to === "zstd", knownTypes);
        if (compat.bytes !== data) {
          data = compat.bytes;
          foreignEvents.push(...compat.events);
        }
      } catch (error) {
        return rollback(
          "import-log-unreadable",
          `The packaged session log is not readable as a ${to === "zstd" ? "zstd" : "plaintext"} log: ${entryName} (${error instanceof Error ? error.message : String(error)})`
        );
      }
      // Defence in depth: the manifest is validated above, but no name that is
      // not a bare basename may ever be written inside the session directory.
      if (outName !== basename(outName)) {
        return rollback("import-log-generation", `The installed log name escapes the session directory: ${entryName}`);
      }
      await writeFile(join(destDir, outName), data);
      installedLogs.push(outName);
    };

    let primaryHeader;
    try {
      await installLog(logName, raw, true);

      for (const entry of await readdir(pkgDir, { withFileTypes: true })) {
        // `attachments/` belongs to the content-addressed store, not the session dir.
        if (entry.name === logName || entry.name === "manifest.json" || entry.name === "attachments") continue;
        if (entry.isFile() && logEncodingOf(entry.name) !== undefined) {
          // A sibling generation log (e.g. `session.v3.jsonl.zstd`) must match the
          // local container too, or the backend rejects this session directory.
          await installLog(entry.name, await readFile(join(pkgDir, entry.name)), false);
          continue;
        }
        await cp(join(pkgDir, entry.name), join(destDir, entry.name), { recursive: true, force: false });
      }

      // Never leave behind a session directory DSH's own reader would reject: a
      // foreign container or a filename/version disagreement makes the backend
      // fail for the WHOLE sessions root (every list call breaks), so roll the
      // install back instead of stranding it.
      for (const name of installedLogs) {
        const installed = await readLogHeader(join(destDir, name)).catch(() => undefined);
        if (installed === undefined) await rollback("import-log-unreadable", `The installed session log cannot be read back: ${name}`);
        // The registry record must describe the log that is actually on disk; a
        // manifest that disagrees with its own log (version, createdAt) would
        // create a registry entry no reader can reproduce.
        if (name === installedLogs[0]) primaryHeader = installed;
        // The session directory is named after the manifest id, but DSH locates
        // a session by the id in its log header. A package that disagrees with
        // itself would install a session no surface can reach: the sidebar
        // shows the header id, and every lookup lands on
        // encodeSegment(headerId) — a directory that does not exist.
        if (installed.id !== sessionId) {
          await rollback(
            "import-session-mismatch",
            `The package is inconsistent: manifest.json names ${sessionId}, but its session log belongs to ${installed.id} (${name})`
          );
        }
        const encoding = logEncodingOf(name);
        if (localEncoding !== undefined && encoding !== localEncoding) {
          await rollback("import-log-encoding", `The installed log does not use this machine's log encoding (${localEncoding}): ${name}`);
        }
        if (sessionLogName(installed.version, encoding) !== name) {
          await rollback("import-log-generation", `The installed log name does not match its header version: ${name}`);
        }
      }
    } catch (error) {
      // Any failure while installing (an unscannable artifact, a write error, a
      // rejected log) leaves no partial session directory behind.
      await rm(destDir, { recursive: true, force: true });
      throw error;
    }

    // Defense in depth: a concurrent writer may have installed the same id into
    // another bucket between the pre-check and this point. The resulting state
    // (one id in two project directories) makes the backend refuse every list
    // call, so roll this copy back instead of leaving the machine broken.
    const duplicateBuckets = (await bucketsContainingSession(sessionsRoot, sessionId)).filter((bucket) => bucket !== targetBucket);
    if (duplicateBuckets.length > 0) {
      await rollback(
        "import-session-exists",
        `A session with id ${sessionId} already exists in another workspace: ${duplicateBuckets.join(", ")}`
      );
    }

    // Restore packaged attachments into <DSH_HOME>/attachments/v1 (content-addressed).
    let restoredAttachments = 0;
    const pkgAttachments = join(pkgDir, "attachments", "v1");
    if (await exists(pkgAttachments)) {
      try {
        restoredAttachments = await restoreAttachments(pkgAttachments, attachmentStoreRoot());
      } catch {
        // Attachment restore is best-effort: the session itself already landed.
      }
    }

    const newHeader = {
      id: sessionId,
      version: primaryHeader.version,
      createdAt: primaryHeader.createdAt ?? manifest.createdAt ?? Date.now(),
      cwd: canonicalTarget,
      parentSession: manifest.parentSession,
      seedLength: manifest.seedLength,
      origin: manifest.origin,
      delegationDepth: manifest.delegationDepth ?? 0,
      agentPreset: manifest.agentPreset
    };
    registry.headers.set(sessionId, newHeader);
    registry.sessionPaths.set(sessionId, canonicalTarget);
    registry.invalidSessionPaths.delete(sessionId);
    const targetEntity = await registry.resolveByPath(canonicalTarget);
    if (targetEntity !== undefined) await targetEntity.attachSession(sessionId);

    // The package records whether the session was archived; losing that would
    // silently drop an archived conversation back into the active list, which is
    // the wrong side to fail on. Best effort, and reported either way.
    let restoredArchived = false;
    if (manifest.archived === true && typeof registry.archiveSession === "function") {
      try {
        await registry.archiveSession(sessionId);
        restoredArchived = true;
      } catch (error) {
        ctx.logger?.warn?.("dsh-session-mgr: restoring the archived state after import failed: " + String(error));
      }
    }

    return {
      ok: true,
      sessionId,
      importPath: destDir,
      cwd: canonicalTarget,
      attachments: restoredAttachments,
      missingAttachments,
      logs: installedLogs,
      logEncoding: localEncoding,
      unknownEvents: summarizeUnknownEvents(foreignEvents),
      archived: restoredArchived,
      workspaceId: targetEntity ? targetEntity.id : undefined,
      workspaceTitle: targetEntity ? targetEntity.title : undefined
    };
  } finally {
    if (tempDir) {
      try { await rm(tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}


function dshSessionsRoot() {
  return join(dshHomeDir(), "sessions");
}

/** Remove an id from the durable archive set if present (tolerant — used by delete). */
async function pruneArchivedSet(ctx, sessionId) {
  const registry = ctx.get("workspaceRegistry");
  if (!registry || !registry.state || typeof registry.state !== "object") return false;
  const current = registry.archivedSessionIds;
  if (!Array.isArray(current) || !current.includes(sessionId)) return false;
  const next = current.filter((id) => id !== sessionId);
  const state = Object.assign({}, registry.state, { archivedSessionIds: next });
  if (typeof registry.setState === "function") {
    await registry.setState(state);
    return true;
  }
  const domain = ctx.get("storageDomain");
  if (!domain) return false;
  const unit = domain.get("workspace");
  if (!unit || !unit.global || typeof unit.global.set !== "function") return false;
  await unit.global.set(state);
  registry.state = state;
  return true;
}

/**
 * Delete one session from disk and bookkeeping. Destructive and irreversible:
 * the caller must double-confirm. Refuses running sessions; evicts an idle
 * live session first; removes the artifact directory, then detaches the
 * session from its workspace accounting and prunes the archive set.
 */
async function deleteSession(ctx, sessionId) {
  if (sessionRunning(ctx, sessionId)) throw fail("session-running", `Session is running and cannot be deleted: ${sessionId}`);
  let located;
  try {
    located = await locateSession(ctx, sessionId);
  } catch (error) {
    if (!(error && error.code === "session-not-found")) throw error;
    // The backend could not read a header for this id (a truncated or corrupt
    // log), so it is invisible to every listing — and this is the only path that
    // can still remove it. Fall back to the directory on disk.
    const dir = await findSessionDirOnDisk(sessionId);
    if (dir === undefined) throw error;
    const sizeBytes = await dirSizeBytes(dir, 0);
    await rm(dir, { recursive: true, force: true });
    await pruneBookkeeping(ctx, sessionId);
    return { ok: true, sessionId, deleted: true, path: dir, sizeBytes, cwd: null, reason: "unreadable-header" };
  }
  const { header, logPath } = located;
  const sourceDir = dirname(logPath);
  if (!(await exists(sourceDir))) {
    // Already gone from disk: just clean bookkeeping.
    await pruneBookkeeping(ctx, sessionId);
    return { ok: true, sessionId, deleted: false, reason: "no-artifact", path: sourceDir };
  }
  // Evict an idle live session so it cannot resurface after deletion.
  if (ctx.get("sessions") && ctx.get("sessions").get(sessionId) !== undefined) {
    if (!detachLive(ctx, sessionId)) {
      throw fail("live-detach-failed", `Session is still resident in memory and cannot be evicted: ${sessionId}`);
    }
  }
  const sizeBytes = await dirSizeBytes(sourceDir, 0);
  await rm(sourceDir, { recursive: true, force: true });
  await pruneBookkeeping(ctx, sessionId);
  return { ok: true, sessionId, deleted: true, path: sourceDir, sizeBytes, cwd: header.cwd ?? null };
}

/**
 * Best-effort: drop the deleted session's per-record projection-cache document.
 *
 * The cache service deliberately exposes no eviction API, and the harness itself
 * never deletes a session directory, so a plugin-side delete is the only place an
 * orphaned record can be reclaimed — without this, every Backup → Delete → Import
 * cycle leaves one behind for good. Only the per-record layout is touched; the
 * legacy single-document `session_projcache.json` is left alone (editing it under
 * a running service would race its in-memory table).
 *
 * The layout is core-internal, so a miss or a future layout change stays a
 * warning rather than a failure: the caller is already deleting the session.
 * Exported for tests.
 */
export async function pruneProjectionCacheRecord(ctx, sessionId) {
  const file = join(dshHomeDir(), "storages", "session_projcache", "sessions", `${sessionId}.json`);
  try {
    await rm(file, { force: true });
    return true;
  } catch (error) {
    ctx?.logger?.warn?.("dsh-session-mgr: projection-cache prune failed: " + String(error));
    return false;
  }
}

/** Detach from workspace accounting + prune the archive set (idempotent). */
async function pruneBookkeeping(ctx, sessionId) {
  const registry = ctx.get("workspaceRegistry");
  if (registry) {
    const workspace = workspaceAccountingFor(registry, sessionId);
    if (workspace !== undefined) {
      try {
        await workspace.detachSession(sessionId);
      } catch (error) {
        ctx.logger?.warn?.("dsh-session-mgr: detach after delete failed: " + String(error));
      }
    }
    // Drop the registry's own header index too: `detachSession` only unlinks the
    // workspace accounting, and `findHeader()` answers from `headers` before it
    // scans the disk. A stale entry kept pointing a later re-import of the same
    // id at the vanished directory (and, with the old root derivation, nested it
    // one project deep). Best effort: the session is already gone from disk.
    for (const index of [registry.headers, registry.sessionPaths, registry.invalidSessionPaths]) {
      try {
        index?.delete?.(sessionId);
      } catch (error) {
        ctx?.logger?.warn?.("dsh-session-mgr: registry index prune failed: " + String(error));
      }
    }
  }
  await pruneArchivedSet(ctx, sessionId);
  await pruneProjectionCacheRecord(ctx, sessionId);
}

/** Plugin body: register the /dsh-move API on the harness web server. */
export function apply(ctx) {
  const webServer = ctx.get("webServer");
  if (webServer === undefined) {
    console.error("[dsh-session-mgr] webServer service unavailable at apply; route not registered");
    return;
  }
  // Session titles are keyed by the stat-derived revision of the log they were
  // folded from, so a refresh only re-reads what actually changed.
  const titleCache = new Map();
  const handlers = {
    list: () => buildList(ctx, titleCache),
    move: async (args) => {
      const argsObj = args && typeof args === "object" ? args : {};
      const result = await moveSession(ctx, argsObj.sessionId, argsObj.targetPath);
      return { ok: true, ...result };
    },
    archive: (args) => archiveSession(ctx, sessionIdOf(args)),
    unarchive: (args) => unarchiveSession(ctx, sessionIdOf(args)),
    backup: async (args) => {
      const argsObj = args && typeof args === "object" ? args : {};
      return backupSession(ctx, sessionIdOf(args), argsObj.targetDir, argsObj.format);
    },
    import: async (args) => {
      const argsObj = args && typeof args === "object" ? args : {};
      return importSession(ctx, argsObj.sourcePath, argsObj.targetPath);
    },
    delete: (args) => deleteSession(ctx, sessionIdOf(args))
  };

  async function handler(req, res) {
    if ((req.method || "") !== "POST") {
      sendJson(res, 405, { error: "method not allowed" });
      return;
    }
    const pathname = (req.url || "").split("?")[0].replace(/\/+$/, "");
    let action = null;
    for (const key of Object.keys(handlers)) {
      if (pathname === "/dsh-session-mgr/" + key) {
        action = key;
        break;
      }
    }
    if (action === null) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    let body = {};
    try {
      const raw = await readBody(req);
      if (raw.trim().length > 0) body = JSON.parse(raw);
    } catch {
      sendJson(res, 400, { error: "invalid JSON body" });
      return;
    }
    try {
      sendJson(res, 200, await handlers[action](body));
    } catch (error) {
      const code = error && typeof error === "object" && typeof error.code === "string" ? error.code : undefined;
      const message = (error && error.message) || String(error);
      sendJson(res, errorStatus(code), code !== undefined ? { error: { code, message } } : { error: message });
    }
  }

  ctx.effect(() => webServer.register({
    kind: "prefix",
    path: "/dsh-session-mgr",
    handler
  }), "dsh-session-mgr: route");
}
