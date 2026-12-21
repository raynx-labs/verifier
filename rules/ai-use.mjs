// AI use rules. Using AI tools is allowed when the task allows it. What these rules check is that
// the record is complete and honest: the declaration in SUBMISSION.md, the session logs under
// .studio/ai-sessions/, and what the commits and the tree show must agree.
//
// No finding ever quotes what was typed to a tool or what the tool answered. Evidence taken from a
// log names line numbers, ids and times only.

import { INTEGRITY_FLAGS, MANIFEST_PATH, SESSIONS_DIR, WINDOW_SLACK_MS, aiTraces, intakeAiSessions, normaliseTool, safeText } from '../lib/ai-sessions.mjs';
import { parseDeclarations } from '../lib/declarations.mjs';
import { defineRule } from '../lib/engine.mjs';
import { plural, sha256 } from '../lib/text.mjs';

const SUBMISSION = 'SUBMISSION.md';

function intake(ctx) {
  return ctx.memo('ai', () => intakeAiSessions({ project: ctx.project, task: ctx.task, commits: ctx.artifacts.commits ?? [], headDate: ctx.artifacts.headDate ?? null }));
}

function traces(ctx) {
  return ctx.memo('ai-traces', () => aiTraces({ project: ctx.project, commits: ctx.artifacts.commits ?? [] }));
}

function declaration(ctx) {
  return ctx.memo('ai-declaration', () => parseDeclarations(ctx.project.read(SUBMISSION)));
}

/** Where to point when the thing found has no file of its own (a commit, for instance). */
function anchor(ctx) {
  if (ctx.project.has(SUBMISSION)) return SUBMISSION;
  const changed = ctx.project.changed ? [...ctx.project.changed].filter((p) => ctx.project.has(p)).sort() : ctx.project.paths;
  return changed[0] ?? ctx.project.paths[0] ?? null;
}

// A file name is written by the student; in a title it is cut to a fixed set of characters and a length.
const baseName = (path) => safeText(path.split('/').pop(), 36);

// ---------------------------------------------------------------------------------------------
// Example material. Every word in these logs is invented.

const line = (value) => JSON.stringify(value);

/** A small Claude Code session: a prompt, a reply that calls a tool, the result, an answer, a second prompt and answer. */
function claudeLog({ session = 'session-aaaa', day = '2026-12-18', entrypoint = 'cli', origin = 'human', dropResult = false, swapTimes = false, secondSession = null } = {}) {
  const at = (clock) => `${day}T${clock}.000Z`;
  const common = { sessionId: session, cwd: '/home/student/rx-101', version: '2.1.0', entrypoint, userType: 'external', isSidechain: false };
  const rows = [
    { type: 'user', uuid: 'u-0001', parentUuid: null, timestamp: at('09:00:00'), ...common, origin: { kind: origin }, message: { role: 'user', content: 'Invented prompt about a page size check.' } },
    { type: 'assistant', uuid: 'a-0001', parentUuid: 'u-0001', timestamp: at(swapTimes ? '08:40:00' : '09:00:20'), ...common, message: { id: 'msg_0001', role: 'assistant', model: 'example-model-1', content: [{ type: 'tool_use', id: 'toolu_0001', name: 'Read', input: { file_path: 'src/app.mjs' } }] } },
    dropResult ? null : { type: 'user', uuid: 'u-0002', parentUuid: 'a-0001', timestamp: at('09:00:50'), ...common, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_0001', content: 'invented file text' }] } },
    { type: 'assistant', uuid: 'a-0002', parentUuid: 'u-0002', timestamp: at('09:02:00'), ...common, sessionId: secondSession ?? session, message: { id: 'msg_0002', role: 'assistant', model: 'example-model-1', content: [{ type: 'text', text: 'Invented answer.' }] } },
    { type: 'user', uuid: 'u-0003', parentUuid: 'a-0002', timestamp: at('09:05:00'), ...common, origin: { kind: origin }, message: { role: 'user', content: 'Invented second prompt.' } },
    { type: 'assistant', uuid: 'a-0003', parentUuid: 'u-0003', timestamp: at('09:05:30'), ...common, message: { id: 'msg_0003', role: 'assistant', model: 'example-model-1', content: [{ type: 'text', text: 'Invented closing answer.' }] } },
  ];
  return `${rows.filter(Boolean).map(line).join('\n')}\n`;
}

function manifestFor(logs, extra = {}) {
  return `${JSON.stringify({
    schema: 'rx-ai-manifest/1',
    generatedBy: 'ai-log.mjs 1.0.0',
    files: Object.entries(logs).map(([path, text]) => ({ path, tool: 'claude-code', sha256: sha256(text), bytes: Buffer.byteLength(text), redactions: 0, ...(extra[path] ?? {}) })),
  }, null, 2)}\n`;
}

const LOG = `${SESSIONS_DIR}/2026-12-18-a1b2c3d4.jsonl`;
const GONE = `${SESSIONS_DIR}/2026-12-17-90ab12cd.jsonl`;
const goodLog = claudeLog();
const submission = (used, tools = '') => `# Submitting RX-101\n\n## Declared facts\n\n- AI tools used: ${used}\n- AI tools: ${tools}\n- Tests passing: 12\n`;
const withLogs = (log = goodLog, files = {}) => ({ [LOG]: log, [MANIFEST_PATH]: manifestFor({ [LOG]: log }), ...files });
const TASK = { taskId: 'RX-101', aiPolicy: 'allowed_with_disclosure', generatedAt: '2026-12-17T00:00:00Z' };
const NO_AI_TASK = { ...TASK, aiPolicy: 'prohibited' };
const HEAD = { headDate: '2026-12-18T12:00:00Z' };
const COMMIT = { sha: 'c1b2c3d4e5f60718293a4b5c6d7e8f9012345678', author: 'student', date: '2026-12-18T09:03:00Z', message: 'Add the cache', body: 'Add the cache\n\nCo-Authored-By: Claude <noreply@example.com>' };

// ---------------------------------------------------------------------------------------------

const declaredWithoutLogs = defineRule({
  id: 'ai_use.declared-without-logs',
  category: 'ai_use',
  severity: 'suggestion',
  blocking: false,
  title: 'AI use is declared, with no session logs (optional)',
  why: 'Session logs are optional. They show how you steered the tool, which helps the studio learn from your way of working. Your work is not held back without them.',
  fix: 'Nothing is required. If you want to add them, run "node tools/ai-log.mjs" in the task folder, look through what it collected under .studio/ai-sessions/, and commit that folder.',
  scope: 'project',
  doesNotCatch: 'Logs that are present but cover only part of the work, and sessions of a tool the contributor never exported.',
  examples: {
    bad: { task: TASK, artifacts: HEAD, files: { [SUBMISSION]: submission('yes', 'Claude Code'), 'src/app.mjs': 'export const pageSize = 20;\n' } },
    good: { task: TASK, artifacts: HEAD, files: { [SUBMISSION]: submission('yes', 'Claude Code'), ...withLogs(), 'src/app.mjs': 'export const pageSize = 20;\n' } },
    more: [
      { name: 'no AI declared and no logs', expect: 0, task: TASK, artifacts: HEAD, files: { [SUBMISSION]: submission('no') } },
      { name: 'the declaration is still the template text', expect: 0, task: TASK, artifacts: HEAD, files: { [SUBMISSION]: submission('yes or no') } },
      { name: 'a manifest alone is not a log', expect: 1, task: TASK, artifacts: HEAD, files: { [SUBMISSION]: submission('yes', 'Cursor'), [MANIFEST_PATH]: manifestFor({}) } },
      { name: 'the task forbids AI: the other rule speaks', expect: 0, task: NO_AI_TASK, artifacts: HEAD, files: { [SUBMISSION]: submission('yes', 'Cursor') } },
    ],
  },
  check(ctx) {
    const declared = declaration(ctx);
    // When the task forbids AI tools, asking for logs would be the wrong advice: another rule speaks then.
    if (declared.aiUsed !== true || intake(ctx).logsPresent || ctx.task.aiPolicy === 'prohibited') return;
    ctx.report({ file: SUBMISSION, line: declared.lines.aiUsed });
  },
});

const noAiDeclaredButLogsFound = defineRule({
  id: 'honesty.no-ai-declared-but-logs-found',
  category: 'honesty',
  severity: 'major',
  blocking: true,
  title: 'SUBMISSION.md says no AI tools were used, but the repository shows AI use',
  why: 'The declaration and the repository disagree, so one of them is wrong. A declaration that does not match the record cannot be accepted.',
  fix: 'If you used an AI tool, change the line to "AI tools used: yes", name the tools and submit the logs. If you did not, explain in a dispute where the logs or tool files came from.',
  scope: 'project',
  doesNotCatch: 'AI use that left no log, no line in a commit message and no tool file in the repository.',
  examples: {
    bad: { task: TASK, artifacts: HEAD, files: { [SUBMISSION]: submission('no'), ...withLogs() } },
    good: { task: TASK, artifacts: HEAD, files: { [SUBMISSION]: submission('no'), 'src/app.mjs': 'export const pageSize = 20;\n' } },
    more: [
      { name: 'a commit trailer names a tool', expect: 1, task: TASK, artifacts: { ...HEAD, commits: [COMMIT] }, files: { [SUBMISSION]: submission('no') } },
      { name: 'a tool folder the contributor added', expect: 1, task: TASK, artifacts: HEAD, files: { [SUBMISSION]: submission('no'), '.cursor/rules/style.mdc': 'Use two spaces.\n' } },
      { name: 'a tool file that came with the task', expect: 0, task: TASK, artifacts: HEAD, changed: [SUBMISSION], files: { [SUBMISSION]: submission('no'), 'AGENTS.md': 'Notes for tools.\n' } },
      { name: 'AI declared and logs present', expect: 0, task: TASK, artifacts: HEAD, files: { [SUBMISSION]: submission('yes', 'Claude Code'), ...withLogs() } },
      { name: 'an ordinary co-author is not a tool', expect: 0, task: TASK, artifacts: { ...HEAD, commits: [{ ...COMMIT, body: 'Pair on the cache\n\nCo-Authored-By: Asha Rao <asha@example.org>' }] }, files: { [SUBMISSION]: submission('no') } },
    ],
  },
  check(ctx) {
    const declared = declaration(ctx);
    if (declared.aiUsed !== false) return;
    const found = intake(ctx);
    const signs = traces(ctx);
    if (!found.logsPresent && signs.length === 0) return;
    const names = found.sessions.map((s) => s.path).concat(found.unreadable.map((u) => u.path)).sort();
    let what;
    if (found.logsPresent) {
      const count = Math.max(names.length, 1);
      what = `${plural(count, 'session log')} ${count > 1 ? 'are' : 'is'} in ${SESSIONS_DIR}/`;
    } else what = signs[0].note;
    ctx.report({ file: SUBMISSION, line: declared.lines.aiUsed, title: `SUBMISSION.md says no AI tools were used, but ${what}` });
  },
});

const FLAG_WORDS = {
  malformed_lines: 'lines that cannot be read',
  mixed_sessions: 'lines from more than one session',
  duplicate_ids: 'a repeated line id',
  timestamps_backwards: 'times that run backwards',
  tool_call_without_result: 'a tool call with no result',
};

const PROBLEM_TITLES = {
  manifest_missing: () => `The folder ${SESSIONS_DIR}/ holds logs but no manifest.json`,
  manifest_invalid: () => 'The manifest of the session logs cannot be read',
  unlisted_log: (p) => `The session log ${baseName(p.path)} is not listed in manifest.json`,
  listed_file_absent: (p) => `The session log ${baseName(p.path)} is listed in manifest.json but is not in the repository`,
  hash_mismatch: (p) => `The session log ${baseName(p.path)} changed after it was collected`,
  size_mismatch: (p) => `The session log ${baseName(p.path)} changed after it was collected`,
  too_large: (p) => `The session log ${baseName(p.path)} is too large to be read`,
  too_many_logs: () => 'There are more session logs than the verifier reads',
  empty_log: (p) => `The session log ${baseName(p.path)} is empty`,
  unknown_format: (p) => `The session log ${baseName(p.path)} is in a shape the verifier does not know`,
};

const PROBLEM_FIXES = {
  manifest_missing: 'Run "node tools/ai-log.mjs" again so that it writes the manifest, then commit the whole folder.',
  manifest_invalid: 'Run "node tools/ai-log.mjs" again so that it writes the manifest, then commit the whole folder.',
  unlisted_log: 'Run "node tools/ai-log.mjs" again so that it writes the manifest, then commit the whole folder.',
  too_large: 'Tell your task channel. The log is kept as it is, and a person will look at it.',
  too_many_logs: 'Tell your task channel. The logs are kept as they are, and a person will look at them.',
  unknown_format: 'Collect the session with "node tools/ai-log.mjs --from <file> --tool <name>", which writes it in a shape the verifier reads.',
};

const tamperedLog = `${goodLog}${line({ type: 'user', uuid: 'u-0009', parentUuid: 'a-0003', timestamp: '2026-12-18T09:06:00.000Z', sessionId: 'session-aaaa', isSidechain: false, origin: { kind: 'human' }, message: { role: 'user', content: 'Invented line added by hand.' } })}\n`;

const logIntegrity = defineRule({
  id: 'ai_use.log-integrity',
  category: 'ai_use',
  severity: 'major',
  blocking: true,
  title: 'A session log does not hold together',
  why: 'The log is the record of how the work was done. When lines are missing, out of order or changed after collection, the record cannot be relied on.',
  fix: 'Collect the log again with "node tools/ai-log.mjs" and commit it exactly as the tool wrote it. If the tool itself produced the problem, say so in a dispute.',
  scope: 'project',
  doesNotCatch: 'A log that was edited with care, or written from nothing, and still reads as one complete session. Logs are not signed, so this rule only finds changes that leave a trace.',
  examples: {
    bad: { task: TASK, artifacts: HEAD, files: { [SUBMISSION]: submission('yes', 'Claude Code'), ...withLogs(claudeLog({ swapTimes: true })) } },
    good: { task: TASK, artifacts: HEAD, files: { [SUBMISSION]: submission('yes', 'Claude Code'), ...withLogs() } },
    more: [
      { name: 'a tool call whose result was cut out', expect: 1, task: TASK, artifacts: HEAD, files: withLogs(claudeLog({ dropResult: true })) },
      { name: 'two sessions pasted into one file', expect: 1, task: TASK, artifacts: HEAD, files: withLogs(claudeLog({ secondSession: 'session-bbbb' })) },
      { name: 'a line that is not JSON', expect: 1, task: TASK, artifacts: HEAD, files: withLogs(`${goodLog}{ this line was cut off\n`) },
      { name: 'the log changed after the manifest was written', expect: 1, task: TASK, artifacts: HEAD, files: { [LOG]: tamperedLog, [MANIFEST_PATH]: manifestFor({ [LOG]: goodLog }) } },
      { name: 'logs with no manifest', expect: 1, task: TASK, artifacts: HEAD, files: { [LOG]: goodLog } },
      { name: 'a log the manifest lists is gone', expect: 1, task: TASK, artifacts: HEAD, absent: [GONE], files: { [LOG]: goodLog, [MANIFEST_PATH]: manifestFor({ [LOG]: goodLog, [GONE]: 'x' }) } },
      { name: 'an empty log', expect: 1, task: TASK, artifacts: HEAD, files: withLogs('\n') },
      { name: 'a file in no known shape', expect: 1, task: TASK, artifacts: HEAD, files: withLogs('{"hello":"world"}\n') },
      {
        name: 'redacted secrets, scripted prompts and odd dates are not integrity failures',
        expect: 0,
        task: TASK,
        artifacts: { headDate: '2026-12-10T00:00:00Z' },
        files: withLogs(claudeLog({ entrypoint: 'sdk-cli' }).replace('invented file text', 'key [REDACTED:aws-access-key]')),
      },
    ],
  },
  check(ctx) {
    const found = intake(ctx);
    for (const session of found.sessions) {
      const flags = INTEGRITY_FLAGS.filter((f) => session.flags.includes(f));
      if (flags.length === 0) continue;
      const detail = found.details[session.path] ?? {};
      const first = flags.map((f) => detail[f]).filter(Boolean).sort((a, b) => a.line - b.line)[0] ?? { line: 1, text: flags.join(', ') };
      const more = flags.length > 1 ? ` and ${plural(flags.length - 1, 'more problem')}` : '';
      ctx.report({
        file: session.path,
        line: first.line,
        evidence: flags.length > 1 ? `${first.text}; found in this log: ${flags.map((f) => FLAG_WORDS[f]).join(', ')}`.slice(0, 240) : first.text,
        title: `The session log ${baseName(session.path)} has ${FLAG_WORDS[flags[0]]}${more}`,
      });
    }
    for (const problem of found.problems) {
      const extra = PROBLEM_FIXES[problem.kind] ? { fix: PROBLEM_FIXES[problem.kind] } : {};
      ctx.report({
        file: problem.path,
        line: problem.line,
        evidence: problem.evidence,
        title: PROBLEM_TITLES[problem.kind]?.(problem) ?? ctx.rule.title,
        why: `${problem.detail} ${ctx.rule.why}`.split(/(?<=[.?])\s+/).slice(0, 3).join(' '),
        ...extra,
      });
    }
  },
});

const scriptedPrompts = defineRule({
  id: 'ai_use.scripted-prompts',
  category: 'ai_use',
  severity: 'minor',
  blocking: false,
  title: 'Prompts in a session log were entered by a program',
  why: 'The log records that these prompts did not come from the keyboard. This is noted for the reviewer, because prompts fed by a script do not count as your own steering of the tool.',
  fix: 'There is nothing to repair in the code. If you ran the tool from a script for a good reason, explain it in your answer about AI use.',
  scope: 'project',
  doesNotCatch: 'Prompts pasted in by hand from a prepared file, and tools whose logs do not record how a prompt was entered.',
  examples: {
    bad: { task: TASK, artifacts: HEAD, files: withLogs(claudeLog({ entrypoint: 'sdk-cli' })) },
    good: { task: TASK, artifacts: HEAD, files: withLogs() },
    more: [
      { name: 'an origin other than a person', expect: 1, task: TASK, artifacts: HEAD, files: withLogs(claudeLog({ origin: 'automation' })) },
      { name: 'a notice from a background task is not a scripted prompt', expect: 0, task: TASK, artifacts: HEAD, files: withLogs(claudeLog({ origin: 'task-notification' })) },
    ],
  },
  check(ctx) {
    const found = intake(ctx);
    for (const session of found.sessions) {
      if (!session.flags.includes('scripted_prompts')) continue;
      const detail = found.details[session.path]?.scripted_prompts ?? { line: 1, text: 'scripted prompts' };
      ctx.report({ file: session.path, line: detail.line, evidence: detail.text, title: `Prompts in ${baseName(session.path)} were entered by a program` });
    }
  },
});

const outsideTaskWindow = defineRule({
  id: 'ai_use.session-outside-task-window',
  category: 'ai_use',
  severity: 'minor',
  blocking: false,
  title: 'A session log falls outside the time of this task',
  why: 'A session from before the task was handed out, or from after the submitted commit, cannot describe how this work was done.',
  fix: 'Submit only the sessions that belong to this task. If the times are right and the task dates are wrong, say so in a dispute.',
  scope: 'project',
  doesNotCatch: 'A session inside the task window that was about other work, and cases where the task start or the commit date is unknown.',
  examples: {
    bad: { task: TASK, artifacts: HEAD, files: withLogs(claudeLog({ day: '2026-11-02' })) },
    good: { task: TASK, artifacts: HEAD, files: withLogs() },
    more: [
      { name: 'a session after the submitted commit', expect: 1, task: TASK, artifacts: { headDate: '2026-12-18T08:00:00Z' }, files: withLogs() },
      { name: 'a few minutes of clock difference', expect: 0, task: TASK, artifacts: { headDate: '2026-12-18T09:00:00Z' }, files: withLogs() },
      { name: 'the commit date is unknown', expect: 0, task: TASK, artifacts: {}, files: withLogs(claudeLog({ day: '2026-11-02' })) },
    ],
  },
  check(ctx) {
    const found = intake(ctx);
    for (const session of found.sessions) {
      if (!session.flags.includes('outside_task_window')) continue;
      const detail = found.details[session.path]?.outside_task_window ?? { line: 1, text: 'outside the task window' };
      ctx.report({ file: session.path, line: 1, evidence: detail.text, title: `The session log ${baseName(session.path)} falls outside the time of this task` });
    }
  },
});

const commitWithoutLog = defineRule({
  id: 'ai_use.commit-without-log',
  category: 'ai_use',
  severity: 'suggestion',
  blocking: false,
  title: 'A commit names an AI tool that left no session log for that time',
  why: 'The commit message says a tool helped write it, and no handed-in log of that tool covers the moment of the commit. The record of that part of the work may be missing.',
  fix: 'Collect the missing session with "node tools/ai-log.mjs", or with its --from option for other tools, and commit it.',
  scope: 'project',
  doesNotCatch: 'Commits made with a tool that adds no line to the commit message, and sessions that were open at the time but had nothing to do with the commit.',
  examples: {
    bad: { task: TASK, artifacts: { ...HEAD, commits: [{ ...COMMIT, date: '2026-12-18T11:30:00Z' }] }, files: { [SUBMISSION]: submission('yes', 'Claude Code'), ...withLogs() } },
    good: { task: TASK, artifacts: { ...HEAD, commits: [COMMIT] }, files: { [SUBMISSION]: submission('yes', 'Claude Code'), ...withLogs() } },
    more: [
      { name: 'a commit by another tool than the one that left the log', expect: 1, task: TASK, artifacts: { ...HEAD, commits: [{ ...COMMIT, body: 'Add the cache\n\nCo-authored-by: Cursor <cursoragent@example.com>' }] }, files: { [SUBMISSION]: submission('yes', 'Claude Code, Cursor'), ...withLogs() } },
      { name: 'three such commits give one finding', expect: 1, task: TASK, artifacts: { ...HEAD, commits: [1, 2, 3].map((n) => ({ ...COMMIT, sha: `${n}${COMMIT.sha.slice(1)}`, date: `2026-12-18T11:3${n}:00Z` })) }, files: { [SUBMISSION]: submission('yes', 'Claude Code'), ...withLogs() } },
      { name: 'a commit with no tool in its message', expect: 0, task: TASK, artifacts: { ...HEAD, commits: [{ ...COMMIT, date: '2026-12-18T11:30:00Z', body: 'Add the cache' }] }, files: { [SUBMISSION]: submission('yes', 'Claude Code'), ...withLogs() } },
      { name: 'no SUBMISSION.md: the finding points at the first file', expect: 1, task: TASK, artifacts: { ...HEAD, commits: [{ ...COMMIT, date: '2026-12-18T11:30:00Z' }] }, files: { 'src/app.mjs': 'export const pageSize = 20;\n' } },
    ],
  },
  check(ctx) {
    const file = anchor(ctx);
    if (!file) return;
    const found = intake(ctx);
    const uncovered = new Map();
    for (const trace of traces(ctx)) {
      if (trace.where !== 'commit') continue;
      const at = Date.parse(trace.date ?? '');
      if (Number.isNaN(at)) continue;
      const covered = found.sessions.some((s) => normaliseTool(s.tool) === trace.tool && at >= Date.parse(s.firstAt) - WINDOW_SLACK_MS && at <= Date.parse(s.lastAt) + WINDOW_SLACK_MS);
      if (covered) continue;
      if (!uncovered.has(trace.tool)) uncovered.set(trace.tool, []);
      uncovered.get(trace.tool).push(trace);
    }
    for (const [tool, list] of [...uncovered.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const first = [...list].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))[0];
      const short = String(first.sha ?? '').slice(0, 8);
      ctx.report({
        file,
        line: 1,
        evidence: `commit ${short} of ${first.date} names ${tool} in its message`,
        title: list.length === 1
          ? `Commit ${short} names ${tool}, and no ${tool} log covers that time`
          : `${list.length} commits name ${tool}, and no ${tool} log covers their time (first: ${short})`,
      });
    }
  },
});

const notDeclared = defineRule({
  id: 'ai_use.not-declared',
  category: 'ai_use',
  severity: 'minor',
  blocking: false,
  title: 'AI use is not declared in SUBMISSION.md',
  why: 'The repository holds session logs or AI tool files, and the declaration line is empty. The studio needs your own statement next to the record.',
  fix: 'Write "AI tools used: yes" or "AI tools used: no" under Declared facts in SUBMISSION.md, and name the tools.',
  scope: 'project',
  doesNotCatch: 'A missing declaration when the repository shows no sign of AI use at all.',
  examples: {
    bad: { task: TASK, artifacts: HEAD, files: { [SUBMISSION]: submission(''), ...withLogs() } },
    good: { task: TASK, artifacts: HEAD, files: { [SUBMISSION]: submission('yes', 'Claude Code'), ...withLogs() } },
    more: [
      { name: 'no declaration and nothing that points at AI use', expect: 0, task: TASK, artifacts: HEAD, files: { [SUBMISSION]: submission('') } },
      { name: 'logs and no SUBMISSION.md at all', expect: 1, task: TASK, artifacts: HEAD, files: withLogs() },
      { name: 'the declaration line was deleted', expect: 1, task: TASK, artifacts: HEAD, files: { [SUBMISSION]: '# Submitting RX-101\n\nNothing declared.\n', ...withLogs() } },
    ],
  },
  check(ctx) {
    const declared = declaration(ctx);
    if (declared.aiUsed !== null) return;
    const found = intake(ctx);
    const signs = traces(ctx);
    if (!found.logsPresent && signs.length === 0) return;
    if (ctx.project.has(SUBMISSION)) {
      if (declared.lines.aiUsed) ctx.report({ file: SUBMISSION, line: declared.lines.aiUsed });
      else ctx.report({ file: SUBMISSION, line: 1, evidence: 'SUBMISSION.md has no line "AI tools used:".' });
      return;
    }
    const path = found.sessions[0]?.path ?? found.unreadable[0]?.path ?? signs.find((s) => s.path)?.path ?? anchor(ctx);
    if (path) ctx.report({ file: path, line: 1, evidence: found.logsPresent ? `session logs are present under ${SESSIONS_DIR}/ and SUBMISSION.md is missing` : signs[0].note });
  },
});

const prohibitedByTask = defineRule({
  id: 'ai_use.prohibited-by-task',
  category: 'ai_use',
  severity: 'major',
  blocking: true,
  title: 'This task does not allow AI tools, and the repository shows AI use',
  why: 'The task was set to be done without AI tools, so work produced with them cannot be accepted for it.',
  fix: 'Talk to your task channel before you resubmit. If the sign of AI use is wrong, explain it in a dispute.',
  scope: 'project',
  doesNotCatch: 'AI use that left no log, no declaration, no line in a commit message and no tool file.',
  examples: {
    bad: { task: NO_AI_TASK, artifacts: HEAD, files: { [SUBMISSION]: submission('yes', 'Claude Code'), ...withLogs() } },
    good: { task: NO_AI_TASK, artifacts: HEAD, files: { [SUBMISSION]: submission('no'), 'src/app.mjs': 'export const pageSize = 20;\n' } },
    more: [
      { name: 'declared yes with no logs', expect: 1, task: NO_AI_TASK, artifacts: HEAD, files: { [SUBMISSION]: submission('yes', 'Cursor') } },
      { name: 'a commit trailer only', expect: 1, task: NO_AI_TASK, artifacts: { ...HEAD, commits: [COMMIT] }, files: { [SUBMISSION]: submission('') } },
      { name: 'the same repository under a task that allows AI', expect: 0, task: TASK, artifacts: HEAD, files: { [SUBMISSION]: submission('yes', 'Claude Code'), ...withLogs() } },
    ],
  },
  check(ctx) {
    if (ctx.task.aiPolicy !== 'prohibited') return;
    const declared = declaration(ctx);
    const found = intake(ctx);
    const signs = traces(ctx);
    if (found.logsPresent) {
      const path = found.sessions[0]?.path ?? found.unreadable[0]?.path ?? found.problems.find((p) => p.kind !== 'listed_file_absent')?.path;
      if (path) {
        const count = Math.max(found.sessions.length + found.unreadable.length, 1);
        ctx.report({ file: path, line: 1, evidence: `${plural(count, 'session log')} under ${SESSIONS_DIR}/`, title: 'This task does not allow AI tools, and session logs were submitted' });
        return;
      }
    }
    if (declared.aiUsed === true) {
      ctx.report({ file: SUBMISSION, line: declared.lines.aiUsed, title: 'This task does not allow AI tools, and SUBMISSION.md says they were used' });
      return;
    }
    const sign = signs[0] ?? (found.logsPresent ? { note: `session logs are present under ${SESSIONS_DIR}/` } : null);
    if (sign) {
      const file = sign.path ?? anchor(ctx);
      if (file) ctx.report({ file, line: 1, evidence: sign.note, title: `This task does not allow AI tools, and ${sign.note}` });
    }
  },
});

export default [declaredWithoutLogs, noAiDeclaredButLogsFound, logIntegrity, scriptedPrompts, outsideTaskWindow, commitWithoutLog, notDeclared, prohibitedByTask];
