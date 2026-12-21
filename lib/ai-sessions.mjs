// AI session intake. Reads the logs a student submits under .studio/ai-sessions/ and computes,
// for each one, the entry the rx-verify/1 report carries: tool, models, turns, times, own-work
// minutes, hash, size and integrity flags.
//
// Two shapes are understood: Claude Code's own session JSONL, and the generic shape rx-ai-log/1
// that the task package's collector writes for every other tool. See docs/ai-session-logs.md.
//
// Nothing in this file ever returns or quotes what a person or a model wrote. Evidence texts
// name line numbers, ids and timestamps only.

import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { REDACTION_MARKER } from './secrets.mjs';
import { sha256 } from './text.mjs';

export const SESSIONS_DIR = '.studio/ai-sessions';
export const MANIFEST_PATH = `${SESSIONS_DIR}/manifest.json`;
export const GENERIC_VERSION = 'rx-ai-log/1';
export const MAX_LOG_BYTES = 64 * 1024 * 1024;
export const MAX_LOG_FILES = 200;
export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
/** All logs of one checkout together. Past this, the remaining logs are reported and not read. */
export const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
/** Clock differences between machines smaller than this are not treated as a sign of anything. */
export const BACKWARDS_TOLERANCE_MS = 2000;
export const WINDOW_SLACK_MS = 15 * 60 * 1000;

/** The contract's flags, in the order they are documented. Entries carry them sorted by name. */
export const FLAGS = ['malformed_lines', 'mixed_sessions', 'duplicate_ids', 'timestamps_backwards', 'tool_call_without_result', 'scripted_prompts', 'secrets_redacted', 'outside_task_window'];
/** Flags that mean the log itself cannot be trusted as written. The other three are facts, not faults. */
export const INTEGRITY_FLAGS = ['malformed_lines', 'mixed_sessions', 'duplicate_ids', 'timestamps_backwards', 'tool_call_without_result'];

/**
 * Claude Code writes some lines under the user role itself: the record of a slash command and its
 * output, reminders, notices from background tasks, and the notice that a request was interrupted.
 * They start with one of these markers. They are not prompts.
 */
const TOOL_WRITTEN = /^\s*(?:<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|task-notification|bash-input|bash-stdout|bash-stderr|user-prompt-submit-hook)>|\[Request interrupted by user)/;

const GENERIC_ROLES = new Set(['user', 'assistant', 'tool', 'note']);
const HUMAN_ORIGINS = new Set(['human', 'task-notification']);

function timeOf(value) {
  if (typeof value !== 'string' || value === '') return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function iso(ms) {
  return ms === null ? null : new Date(ms).toISOString();
}

/**
 * Names, ids and labels read from a log, a manifest or a file name are written by whoever made the
 * checkout. Before one of them goes into a report it is cut to a fixed set of characters and a length.
 */
export function safeText(value, max = 60) {
  const s = String(value ?? '').replace(/[^A-Za-z0-9_.:/@+-]/g, '?');
  return s.length > max ? `${s.slice(0, Math.max(1, max - 3))}...` : s;
}

function shortId(value) {
  const s = safeText(value, 4000);
  return s.length > 12 ? `${s.slice(0, 8)}...` : s;
}

/** At most this many manifest entries without a file are reported one by one. */
export const MAX_ABSENT_REPORTED = 20;
const MAX_MODELS = 20;

/** Lower-case name with a few well-known spellings folded together, so "Claude Code" and "claude" match. */
export function normaliseTool(name) {
  const key = String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (key === '') return 'unknown';
  if (/^claude(code)?$|^anthropicclaude/.test(key)) return 'claude-code';
  if (/copilot/.test(key)) return 'github-copilot';
  if (/^cursor/.test(key)) return 'cursor';
  if (/^aider/.test(key)) return 'aider';
  if (/codex/.test(key)) return 'codex';
  if (/gemini/.test(key)) return 'gemini-cli';
  if (/windsurf|codeium|cascade/.test(key)) return 'windsurf';
  if (/^cline/.test(key)) return 'cline';
  if (/devin/.test(key)) return 'devin';
  if (/^continue/.test(key)) return 'continue';
  return String(name).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '') || 'unknown';
}

/** Total length of the union of [start, end] intervals, each cut to [from, to]. */
export function unionLength(intervals, from, to) {
  const cut = intervals
    .map(([a, b]) => [Math.max(a, from), Math.min(b, to)])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let total = 0;
  let end = -Infinity;
  for (const [a, b] of cut) {
    if (a > end) {
      total += b - a;
      end = b;
    } else if (b > end) {
      total += b - end;
      end = b;
    }
  }
  return total;
}

/**
 * Turns the lines of a log into one stream of events, whatever the shape.
 * @returns {{ format: string, events: object[], malformed: number[], lineCount: number, appNames: Set<string> }}
 */
function readEvents(text) {
  const rows = String(text).split(/\r?\n/);
  const parsed = [];
  const malformed = [];
  let claude = 0;
  let generic = 0;
  let lineCount = 0;
  rows.forEach((raw, index) => {
    if (raw.trim() === '') return;
    lineCount++;
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      malformed.push(index + 1);
      return;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      malformed.push(index + 1);
      return;
    }
    if ((value.type === 'user' || value.type === 'assistant') && value.message && typeof value.message === 'object') claude++;
    else if (value.v === GENERIC_VERSION || (typeof value.role === 'string' && value.time !== undefined && value.type === undefined)) generic++;
    parsed.push({ line: index + 1, value });
  });
  const format = claude === 0 && generic === 0 ? 'unknown' : claude >= generic ? 'claude-code' : 'generic';
  const events = [];
  const appNames = new Set();

  if (format === 'claude-code') {
    for (const { line, value: v } of parsed) {
      const isTurnLine = (v.type === 'user' || v.type === 'assistant') && v.message && typeof v.message === 'object';
      const base = { line, uuid: typeof v.uuid === 'string' ? v.uuid : null, kind: 'other', sidechain: v.isSidechain === true };
      if (!isTurnLine) {
        // Bookkeeping lines (attachments, snapshots, summaries and so on) only take part in the id check.
        events.push(base);
        continue;
      }
      const time = timeOf(v.timestamp);
      if (time === null) {
        malformed.push(line);
        continue;
      }
      const content = v.message.content;
      const blocks = Array.isArray(content) ? content.filter((b) => b && typeof b === 'object') : [];
      const event = { ...base, time, session: typeof v.sessionId === 'string' ? v.sessionId : null, uses: [], results: [] };
      if (v.type === 'assistant') {
        event.kind = 'assistant';
        event.replyId = typeof v.message.id === 'string' ? v.message.id : `line-${line}`;
        event.model = typeof v.message.model === 'string' && !/^<.*>$/.test(v.message.model) ? v.message.model : null;
        for (const b of blocks) if (b.type === 'tool_use' && typeof b.id === 'string') event.uses.push(b.id);
      } else {
        for (const b of blocks) if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') event.results.push(b.tool_use_id);
        const isResult = blocks.some((b) => b.type === 'tool_result');
        const originKind = v.origin && typeof v.origin === 'object' && typeof v.origin.kind === 'string' ? v.origin.kind : null;
        const hasText = typeof content === 'string' ? content.trim() !== '' : blocks.some((b) => b.type === 'text' || b.type === 'image');
        // Lines the tool writes for itself (meta lines, and the summary it inserts when it compacts a long
        // conversation) are stamped with times of their own. Real, untouched logs show them out of order,
        // so they take no part in the time checks and are not prompts.
        const leading = typeof content === 'string' ? content : blocks.find((b) => b.type === 'text' && typeof b.text === 'string')?.text ?? '';
        const toolWritten = v.isMeta === true || v.isCompactSummary === true || v.isVisibleInTranscriptOnly === true || TOOL_WRITTEN.test(leading);
        if (toolWritten && !isResult) event.offClock = true;
        if (isResult) event.kind = 'tool_result';
        else if (toolWritten || !hasText || originKind === 'task-notification') event.kind = 'other_user';
        else {
          event.kind = 'prompt';
          const entry = typeof v.entrypoint === 'string' ? v.entrypoint : '';
          event.entryRecorded = originKind !== null || entry !== '';
          event.scripted = (originKind !== null && !HUMAN_ORIGINS.has(originKind)) || /^sdk/i.test(entry);
          event.entryNote = originKind !== null && !HUMAN_ORIGINS.has(originKind) ? `origin.kind "${safeText(originKind, 40)}"` : `entrypoint "${safeText(entry, 40)}"`;
        }
      }
      events.push(event);
    }
  } else if (format === 'generic') {
    for (const { line, value: v } of parsed) {
      const time = timeOf(v.time);
      if (!GENERIC_ROLES.has(v.role) || time === null) {
        malformed.push(line);
        continue;
      }
      if (typeof v.app === 'string' && v.app.trim() !== '') appNames.add(v.app.trim());
      const call = v.tool && typeof v.tool === 'object' && typeof v.tool.call === 'string' && v.tool.call !== '' ? v.tool.call : null;
      const event = { line, uuid: typeof v.id === 'string' ? v.id : null, time, session: typeof v.session === 'string' ? v.session : null, sidechain: false, uses: [], results: [], kind: 'other' };
      if (v.role === 'user') {
        event.kind = 'prompt';
        event.entryRecorded = typeof v.input === 'string';
        event.scripted = v.input === 'scripted';
        event.entryNote = 'input "scripted"';
      } else if (v.role === 'assistant') {
        event.kind = 'assistant';
        // A line that only carries a tool call belongs to the reply around it and is not counted as a reply of its own.
        const hasText = typeof v.text === 'string' && v.text.trim() !== '';
        event.replyId = hasText || !v.tool ? `line-${line}` : null;
        event.model = typeof v.model === 'string' && v.model.trim() !== '' ? v.model.trim() : null;
        if (call) event.uses.push(call);
        else if (v.tool && typeof v.tool === 'object' && typeof v.tool.name === 'string') event.unpairedCalls = 1;
      } else if (v.role === 'tool') {
        event.kind = 'tool_result';
        if (call) event.results.push(call);
      } else {
        // role "note": text kept for the record (a wrapped export, a system message) that is neither a prompt nor a reply
        event.kind = 'note';
      }
      events.push(event);
    }
  }
  malformed.sort((a, b) => a - b);
  return { format, events, malformed, lineCount, appNames };
}

/**
 * Reads one session log.
 *
 * @param {string} text the log
 * @param {{ path?: string, tool?: string|null, taskStart?: string|null, headDate?: string|null, manifestRedactions?: number }} options
 *   `tool` is the tool name the manifest gives for a generic log. `taskStart` and `headDate` bound the task's time window.
 */
export function parseSessionLog(text, options = {}) {
  const { format, events, malformed, lineCount, appNames } = readEvents(text);
  const detail = {};
  const note = (flag, line, message) => {
    if (!detail[flag]) detail[flag] = { line, text: message };
  };

  const turnEvents = events.filter((e) => e.time !== undefined && !e.sidechain && !e.offClock);
  const prompts = turnEvents.filter((e) => e.kind === 'prompt');
  const assistants = turnEvents.filter((e) => e.kind === 'assistant');
  const replies = new Set(assistants.map((e) => e.replyId).filter(Boolean));
  const models = [...new Set(assistants.map((e) => e.model).filter(Boolean).map((m) => safeText(m, 80)))].sort().slice(0, MAX_MODELS);
  const toolCalls = assistants.reduce((n, e) => n + e.uses.length + (e.unpairedCalls ?? 0), 0);

  if (malformed.length) note('malformed_lines', malformed[0], `${malformed.length} line(s) cannot be read as a log entry; the first is line ${malformed[0]}`);

  // Session ids, over every line that carries one and belongs to the conversation.
  const sessionIds = [];
  for (const e of events) {
    if (e.time === undefined || !e.session || sessionIds.includes(e.session)) continue;
    if (sessionIds.length === 1) note('mixed_sessions', e.line, `line ${e.line} carries session id ${shortId(e.session)}, the lines before it carry ${shortId(sessionIds[0])}`);
    sessionIds.push(e.session);
  }

  const seenIds = new Map();
  for (const e of events) {
    if (!e.uuid) continue;
    if (seenIds.has(e.uuid)) note('duplicate_ids', e.line, `line ${e.line} repeats the id ${shortId(e.uuid)} of line ${seenIds.get(e.uuid)}`);
    else seenIds.set(e.uuid, e.line);
  }

  let previous = null;
  for (const e of events) {
    if (e.time === undefined || e.sidechain || e.offClock) continue;
    if (previous && e.time < previous.time - BACKWARDS_TOLERANCE_MS) {
      note('timestamps_backwards', e.line, `line ${e.line} is stamped ${iso(e.time)}, earlier than line ${previous.line} at ${iso(previous.time)}`);
    }
    previous = e;
  }

  // Tool calls and their results. Calls made inside a side conversation are paired too, but only
  // the main conversation counts toward waiting time.
  const resultAt = new Map();
  for (const e of events) for (const id of e.results ?? []) if (!resultAt.has(id)) resultAt.set(id, e);
  const waits = [];
  const conversation = events.filter((e) => e.time !== undefined);
  for (let i = 0; i < conversation.length; i++) {
    const e = conversation[i];
    for (const id of e.uses ?? []) {
      const result = resultAt.get(id);
      if (result) {
        if (!e.sidechain && result.time >= e.time) waits.push([e.time, result.time]);
        continue;
      }
      // A log that stops in the middle of a turn is not punished: the call must be followed by a new
      // prompt or by a different reply for its missing result to mean anything.
      let movedOn = false;
      for (let j = i + 1; j < conversation.length && !movedOn; j++) {
        const later = conversation[j];
        movedOn = later.sidechain === e.sidechain && (later.kind === 'prompt' || (later.kind === 'assistant' && later.replyId !== e.replyId));
      }
      if (movedOn) note('tool_call_without_result', e.line, `the tool call ${shortId(id)} on line ${e.line} has no result anywhere in the log`);
    }
  }

  const recorded = prompts.filter((e) => e.entryRecorded);
  const scripted = recorded.filter((e) => e.scripted);
  if (scripted.length) note('scripted_prompts', scripted[0].line, `${scripted.length} of ${prompts.length} prompt(s) were entered by a program, first on line ${scripted[0].line} (${scripted[0].entryNote})`);

  REDACTION_MARKER.lastIndex = 0;
  const markers = String(text).match(REDACTION_MARKER)?.length ?? 0;
  if (markers > 0 || (options.manifestRedactions ?? 0) > 0) {
    note('secrets_redacted', 1, markers > 0 ? `${markers} value(s) were replaced by a redaction marker before the log was submitted` : `the manifest records ${options.manifestRedactions} redaction(s) for this log`);
  }

  let firstMs = null;
  let lastMs = null;
  for (const e of turnEvents) {
    if (firstMs === null || e.time < firstMs) firstMs = e.time;
    if (lastMs === null || e.time > lastMs) lastMs = e.time;
  }

  const taskStart = timeOf(options.taskStart);
  const headDate = timeOf(options.headDate);
  if (firstMs !== null && taskStart !== null && headDate !== null) {
    if (firstMs < taskStart - WINDOW_SLACK_MS) note('outside_task_window', 1, `the log starts at ${iso(firstMs)}, before the task was handed out at ${iso(taskStart)}`);
    else if (lastMs > headDate + WINDOW_SLACK_MS) note('outside_task_window', 1, `the log ends at ${iso(lastMs)}, after the submitted commit of ${iso(headDate)}`);
  }

  let ownWorkMinutes = 0;
  if (prompts.length && assistants.length) {
    const from = prompts.reduce((min, e) => Math.min(min, e.time), Infinity);
    const to = assistants.reduce((max, e) => Math.max(max, e.time), -Infinity);
    if (to > from) ownWorkMinutes = Math.max(0, Math.round((to - from - unionLength(waits, from, to)) / 60000));
  }

  let tool = 'unknown';
  if (format === 'claude-code') tool = 'claude-code';
  else if (format === 'generic') tool = normaliseTool(options.tool ?? [...appNames].sort()[0] ?? 'unknown');

  return {
    format,
    tool,
    models,
    turns: prompts.length + replies.size,
    userTurns: prompts.length,
    toolCalls,
    firstAt: iso(firstMs),
    lastAt: iso(lastMs),
    ownWorkMinutes,
    flags: FLAGS.filter((f) => detail[f]).sort(),
    sessionIds,
    lineCount,
    malformedLines: malformed.slice(0, 20),
    promptEntryRecorded: recorded.length > 0,
    detail,
  };
}

/**
 * The session folder on disk, or null when it is not a real folder inside the checkout. A checkout can
 * carry links; a folder or a log that is a link is never followed, so nothing outside the checkout is read.
 */
function realSessionsDir(root) {
  try {
    const dir = join(root, SESSIONS_DIR);
    const realRoot = realpathSync(root);
    return realpathSync(dir) === join(realRoot, SESSIONS_DIR) && lstatSync(dir).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

function listLogs(project, readText) {
  const inProject = project.paths.filter((p) => p.startsWith(`${SESSIONS_DIR}/`) && !p.slice(SESSIONS_DIR.length + 1).includes('/'));
  let names = inProject.map((p) => p.slice(SESSIONS_DIR.length + 1));
  const fromDisk = Boolean(project.root) && !readText;
  const dir = fromDisk ? realSessionsDir(project.root) : null;
  if (fromDisk) {
    names = [];
    if (dir) {
      try {
        names = readdirSync(dir).filter((name) => {
          try {
            return lstatSync(join(dir, name)).isFile();
          } catch {
            return false;
          }
        });
      } catch {
        names = [];
      }
    }
  }
  names = [...new Set(names)].sort();
  /** @returns {Buffer|null|{ tooLarge: number }} `limit` is the number of bytes this file may have. */
  const read = (path, limit = MAX_LOG_BYTES) => {
    let buffer = null;
    if (readText) {
      const value = readText(path);
      buffer = value === null || value === undefined ? null : Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
    } else if (fromDisk) {
      if (!dir) return null;
      try {
        const full = join(dir, path.slice(SESSIONS_DIR.length + 1));
        const stat = lstatSync(full);
        if (!stat.isFile()) return null;
        if (stat.size > limit) return { tooLarge: stat.size };
        buffer = readFileSync(full);
      } catch {
        return null;
      }
    } else {
      const text = project.read(path);
      buffer = text === null ? null : Buffer.from(text, 'utf8');
    }
    return buffer !== null && buffer.length > limit ? { tooLarge: buffer.length } : buffer;
  };
  return { names, read };
}

/**
 * Reads every session log of a checkout.
 *
 * @param {{ project: import('./project.mjs').Project, task?: object, headDate?: string|null,
 *           readText?: (path: string) => string|Buffer|null, limits?: { maxLogBytes?: number, maxTotalBytes?: number } }} input
 *   `readText` and `limits` exist for tests.
 * @returns {{ sessions: object[], logsPresent: boolean, manifest: { present: boolean, valid: boolean, entries: object[] },
 *             problems: { kind: string, path: string, line: number, evidence: string, detail: string }[],
 *             details: Record<string, object>, unreadable: { path: string, sha256: string, bytes: number }[] }}
 * `sessions` holds exactly the fields of the contract's aiSessions entries. `details` maps a log's path to
 * the per-flag evidence. A log that cannot be read at all appears under `problems` and `unreadable`, not under `sessions`.
 */
export function intakeAiSessions({ project, task = {}, headDate = null, readText = null, limits = {} }) {
  const maxLogBytes = limits.maxLogBytes ?? MAX_LOG_BYTES;
  let budget = limits.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const { names, read } = listLogs(project, readText);
  const problems = [];
  const sessions = [];
  const details = {};
  const unreadable = [];
  const problem = (kind, path, line, evidence, detail) => problems.push({ kind, path, line, evidence, detail });

  let logNames = names.filter((n) => n.endsWith('.jsonl'));
  if (logNames.length > MAX_LOG_FILES) {
    problem('too_many_logs', `${SESSIONS_DIR}/${logNames[MAX_LOG_FILES]}`, 1, `${logNames.length} log files, the limit is ${MAX_LOG_FILES}`, `Only the first ${MAX_LOG_FILES} logs were read.`);
    logNames = logNames.slice(0, MAX_LOG_FILES);
  }

  const manifest = { present: names.includes('manifest.json'), valid: false, entries: [] };
  if (manifest.present) {
    const buffer = read(MANIFEST_PATH, MAX_MANIFEST_BYTES);
    let parsed = null;
    try {
      parsed = Buffer.isBuffer(buffer) ? JSON.parse(buffer.toString('utf8')) : null;
    } catch {
      parsed = null;
    }
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.files) && parsed.files.every((f) => f && typeof f === 'object' && typeof f.path === 'string')) {
      manifest.valid = true;
      manifest.entries = parsed.files;
    } else {
      problem('manifest_invalid', MANIFEST_PATH, 1, 'manifest.json is not a list of files the collector wrote', 'The manifest cannot be read, so the logs cannot be compared with what was collected.');
    }
  } else if (logNames.length) {
    problem('manifest_missing', `${SESSIONS_DIR}/${logNames[0]}`, 1, `${logNames.length} log file(s) and no manifest.json`, 'The folder holds logs but not the manifest the collector writes next to them.');
  }
  const byPath = new Map();
  for (const e of manifest.entries) {
    const full = e.path.startsWith(`${SESSIONS_DIR}/`) ? e.path : `${SESSIONS_DIR}/${e.path}`;
    if (!byPath.has(full)) byPath.set(full, e);
  }
  const entryFor = (path) => byPath.get(path) ?? null;

  for (const name of logNames) {
    const path = `${SESSIONS_DIR}/${name}`;
    const buffer = read(path, Math.min(maxLogBytes, budget));
    if (buffer === null) continue;
    if (!Buffer.isBuffer(buffer)) {
      if (buffer.tooLarge > maxLogBytes) problem('too_large', path, 1, `${buffer.tooLarge} bytes, the limit for one log is ${maxLogBytes}`, 'The log is larger than the verifier reads, so it was not checked.');
      else problem('too_large', path, 1, `${buffer.tooLarge} bytes, and the logs before it used up the limit of ${limits.maxTotalBytes ?? MAX_TOTAL_BYTES} for all logs together`, 'The logs together are larger than the verifier reads, so this one was not checked.');
      continue;
    }
    budget -= buffer.length;
    const digest = sha256(buffer);
    const bytes = buffer.length;
    const entry = entryFor(path);
    if (manifest.valid) {
      if (!entry) problem('unlisted_log', path, 1, `${safeText(name)} is not in manifest.json`, 'This log was not written by the collector, or the manifest was not updated after it was added.');
      else if (typeof entry.sha256 === 'string' && entry.sha256.toLowerCase() !== digest) {
        problem('hash_mismatch', path, 1, `manifest sha256 ${safeText(entry.sha256.slice(0, 12), 12)}..., file sha256 ${digest.slice(0, 12)}...`, 'The log changed after the collector wrote it.');
      } else if (Number.isFinite(entry.bytes) && entry.bytes !== bytes) {
        problem('size_mismatch', path, 1, `manifest says ${Math.trunc(entry.bytes)} bytes, the file has ${bytes}`, 'The log changed after the collector wrote it.');
      }
    }
    const text = buffer.toString('utf8');
    if (text.trim() === '') {
      problem('empty_log', path, 1, `${safeText(name)} is empty`, 'The log holds no lines.');
      unreadable.push({ path, sha256: digest, bytes });
      continue;
    }
    const parsed = parseSessionLog(text, { path, tool: entry?.tool ?? null, taskStart: task.generatedAt ?? null, headDate, manifestRedactions: Number(entry?.redactions) || 0 });
    if (parsed.format === 'unknown' || parsed.firstAt === null) {
      problem('unknown_format', path, parsed.malformedLines[0] ?? 1, `${parsed.lineCount} line(s), none in a shape the verifier knows`, 'The log is neither a Claude Code session file nor in the generic shape rx-ai-log/1.');
      unreadable.push({ path, sha256: digest, bytes });
      continue;
    }
    details[path] = parsed.detail;
    sessions.push({
      path,
      tool: parsed.tool,
      models: parsed.models,
      turns: parsed.turns,
      userTurns: parsed.userTurns,
      toolCalls: parsed.toolCalls,
      firstAt: parsed.firstAt,
      lastAt: parsed.lastAt,
      ownWorkMinutes: parsed.ownWorkMinutes,
      sha256: digest,
      bytes,
      flags: parsed.flags,
    });
  }

  if (manifest.valid) {
    const present = new Set(names);
    let absent = 0;
    for (const path of byPath.keys()) {
      if (present.has(path.slice(SESSIONS_DIR.length + 1))) continue;
      absent++;
      if (absent > MAX_ABSENT_REPORTED) continue;
      problem('listed_file_absent', path, 1, `manifest.json lists ${safeText(path.slice(SESSIONS_DIR.length + 1))}, and the file is not in the repository`, 'A log the collector wrote was removed afterwards.');
    }
    if (absent > MAX_ABSENT_REPORTED) {
      problem('listed_file_absent', MANIFEST_PATH, 1, `${absent - MAX_ABSENT_REPORTED} more log(s) listed in manifest.json are not in the repository`, 'Logs the collector wrote were removed afterwards.');
    }
  }

  sessions.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  problems.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
  return { sessions, logsPresent: logNames.length > 0, manifest, problems, details, unreadable };
}

const TRAILER_TOOLS = [
  ['claude-code', /\bclaude\b/i],
  ['github-copilot', /\bcopilot\b/i],
  ['cursor', /\bcursor(agent)?\b/i],
  ['aider', /\baider\b/i],
  ['codex', /\bcodex\b/i],
  ['gemini-cli', /\bgemini\b/i],
  ['devin', /\bdevin\b/i],
  ['windsurf', /\b(windsurf|codeium|cascade)\b/i],
];

const TREE_TRACES = [
  ['claude-code', /^\.claude\//, '.claude/'],
  ['claude-code', /^CLAUDE\.md$/, 'CLAUDE.md'],
  ['cursor', /^\.cursor\//, '.cursor/'],
  ['cursor', /^\.cursorrules$/, '.cursorrules'],
  ['aider', /^\.aider[^/]*/, '.aider files'],
  ['continue', /^\.continue\//, '.continue/'],
  ['windsurf', /^\.windsurf\//, '.windsurf/'],
  ['windsurf', /^\.windsurfrules$/, '.windsurfrules'],
  ['codex', /^\.codex\//, '.codex/'],
  ['gemini-cli', /^\.gemini\//, '.gemini/'],
  ['gemini-cli', /^GEMINI\.md$/, 'GEMINI.md'],
  ['ai-agent', /^AGENTS\.md$/, 'AGENTS.md'],
  ['github-copilot', /^\.github\/copilot-instructions\.md$/, '.github/copilot-instructions.md'],
];

/**
 * Signs of AI tools outside the session logs: commit messages that name a tool, and tool folders
 * or instruction files the student added to the tree.
 * @returns {{ tool: string, where: 'commit'|'tree', sha?: string, date?: string, path?: string, note: string }[]}
 */
export function aiTraces({ project, commits = [] }) {
  const traces = [];
  for (const commit of commits) {
    const body = `${commit.message ?? ''}\n${commit.body ?? ''}`;
    const found = new Set();
    for (const line of body.split(/\r?\n/)) {
      const trailer = /^\s*co-authored-by\s*:\s*(.+)$/i.exec(line);
      const generated = /\bgenerated\s+(?:with|by)\s+\[?([^\]\n(]{2,40})/i.exec(line);
      const subject = trailer?.[1] ?? generated?.[1] ?? (/^aider:\s/.test(line) ? 'aider' : null);
      if (!subject) continue;
      for (const [tool, re] of TRAILER_TOOLS) if (re.test(subject)) found.add(tool);
    }
    if (/\(aider\)/i.test(String(commit.author ?? ''))) found.add('aider');
    for (const tool of [...found].sort()) {
      traces.push({ tool, where: 'commit', sha: commit.sha, date: commit.date, note: `commit ${String(commit.sha ?? '').slice(0, 8)} names ${tool}` });
    }
  }
  const seen = new Set();
  for (const path of project.paths) {
    if (path.startsWith(`${SESSIONS_DIR}/`)) continue;
    for (const [tool, re, label] of TREE_TRACES) {
      if (!re.test(path) || seen.has(label)) continue;
      // Files that came with the task are not the student's doing.
      if (!project.isChanged(path)) continue;
      seen.add(label);
      traces.push({ tool, where: 'tree', path, note: `${label} is in the repository` });
    }
  }
  return traces;
}
