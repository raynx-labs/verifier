// Turns what the stages produced into the two things a run hands over: report.json (the body
// `rx-verify/1`, see ../schema.mjs) and report.md (the same content, written for the student).
//
// Nothing here reads a clock, a file or the network. The same input gives the same bytes.

import { AI_FLAGS, LIMITS, SCHEMA_ID, serialisedBytes } from '../schema.mjs';
import { OWN_RULE_IDS } from './own-project.mjs';

const SEVERITY_RANK = { major: 0, minor: 1, suggestion: 2 };
const OWN_RULES = new Set(Object.values(OWN_RULE_IDS));
const LINES_LISTED = 8;
/** What stays of the long lists before any finding is dropped to fit the size limit. */
const FLOOR = { copies: 50, aiSessions: 20 };
const ROOT = '.';
const NO_EVIDENCE = '(no text on this line)';

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function rank(severity) {
  return SEVERITY_RANK[severity] ?? 3;
}

function compareFindings(a, b) {
  return (
    (a.blocking === true ? 0 : 1) - (b.blocking === true ? 0 : 1)
    || rank(a.severity) - rank(b.severity)
    || compareText(String(a.file ?? ''), String(b.file ?? ''))
    || (Number(a.line) || 0) - (Number(b.line) || 0)
    || compareText(String(a.rule ?? ''), String(b.rule ?? ''))
  );
}

/**
 * Orders findings the way the student should read them: what blocks first, then by severity
 * (major, minor, suggestion), then by file, line and rule id. Stable; the input is not changed.
 */
export function sortFindings(findings) {
  return [...(findings ?? [])].sort(compareFindings);
}

/** Cuts text to `max` characters, ending in "..." when something was cut, never inside a character pair. */
function cut(value, max) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  let head = text.slice(0, Math.max(0, max - 3));
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  return `${head.trimEnd()}...`;
}

function oneLine(value) {
  return String(value ?? '').replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

function firstLine(value) {
  return String(value ?? '').split(/\r?\n/)[0].trim();
}

/** A repository path the schema will take: no leading slash, no "..", no control characters. */
function cleanPath(value) {
  // eslint-disable-next-line no-control-regex
  let text = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '?').replace(/^\/+/, '');
  text = text.split('/').map((part) => (part === '..' ? '_' : part)).join('/');
  if (text.trim() === '') return ROOT;
  return cut(text, LIMITS.maxPath);
}

function wholeNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

/**
 * Several findings of one rule in one file become one finding, except those of the own project rules. The first place (lowest line) is
 * kept as the finding; the title says how many places there are and lists their lines.
 * The result keeps the position of the first member of each group. The input is not changed.
 */
export function collapseFindings(findings) {
  const groups = new Map();
  for (const finding of findings ?? []) {
    // An own project finding is about one requirement, benchmark or item of the type's bar, each with a title
    // of its own, so two of them are never one repeated finding.
    const apart = OWN_RULES.has(finding.rule) ? `\u0000${finding.line}\u0000${finding.title}` : '';
    const key = `${finding.rule}\u0000${finding.file}${apart}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(finding);
  }
  const out = [];
  for (const members of groups.values()) {
    if (members.length === 1) {
      out.push(members[0]);
      continue;
    }
    const ordered = [...members].sort((a, b) => (Number(a.line) || 0) - (Number(b.line) || 0));
    const first = ordered[0];
    const lines = [...new Set(ordered.map((finding) => Number(finding.line) || 0))];
    const listed = lines.slice(0, LINES_LISTED).join(', ');
    const more = lines.length > LINES_LISTED ? ` and ${lines.length - LINES_LISTED} more` : '';
    const suffix = lines.length === 1 ? ` (${members.length} times on line ${listed})` : ` (${members.length} places in this file: lines ${listed}${more})`;
    const severity = ordered.reduce((best, finding) => (rank(finding.severity) < rank(best) ? finding.severity : best), first.severity);
    out.push({
      ...first,
      severity,
      blocking: severity !== 'suggestion' && members.some((finding) => finding.blocking === true),
      title: `${cut(oneLine(first.title), LIMITS.maxTitle - suffix.length)}${suffix}`,
    });
  }
  return out;
}

/** Keeps the first `max` findings. Sort them first, so that what is cut is what matters least. */
export function capFindings(findings, max = LIMITS.maxFindings) {
  const list = findings ?? [];
  return { findings: list.slice(0, max), truncated: list.length > max };
}

function cleanFinding(finding) {
  const line = Math.max(1, wholeNumber(finding.line, 1));
  const evidence = cut(String(finding.evidence ?? '').trim(), LIMITS.maxEvidence);
  return {
    rule: finding.rule,
    category: finding.category,
    severity: finding.severity,
    blocking: finding.blocking === true,
    title: cut(oneLine(finding.title), LIMITS.maxTitle),
    file: cleanPath(finding.file),
    line,
    endLine: Math.max(line, wholeNumber(finding.endLine, line)),
    evidence: evidence === '' ? NO_EVIDENCE : evidence,
    why: cut(String(finding.why ?? '').trim(), LIMITS.maxWhy),
    fix: cut(String(finding.fix ?? '').trim(), LIMITS.maxFix),
  };
}

function cleanCheck(check) {
  return {
    id: check.id,
    status: check.status,
    summary: cut(oneLine(check.summary), LIMITS.maxSummary),
    durationMs: Math.max(0, wholeNumber(check.durationMs, 0)),
    ...(check.infra === true && check.status === 'fail' ? { infra: true } : {}),
  };
}

/** The public words of a failed criterion (lib/heldout.mjs feedbackFor): four short lines at most. */
function cleanFeedback(feedback) {
  const out = {};
  for (const key of ['checks', 'expected', 'observed', 'hint']) if (typeof feedback?.[key] === 'string' && feedback[key].trim()) out[key] = cut(feedback[key].trim(), 200);
  return out;
}

function cleanHeldout(heldout) {
  const source = heldout ?? { mode: 'none', total: 0, passed: 0, criteria: [] };
  const criteria = (source.criteria ?? []).map((entry) => ({
    criterion: entry.criterion,
    status: entry.status,
    detail: cut(String(entry.detail ?? '').trim(), LIMITS.maxDetail),
    ...(entry.feedback && entry.status === 'fail' ? { feedback: cleanFeedback(entry.feedback) } : {}),
  }));
  return { mode: source.mode, total: source.total, passed: source.passed, criteria };
}

function cleanIntegrity(integrity) {
  const source = integrity ?? {};
  return {
    protected: (source.protected ?? []).map((entry) => ({ path: cleanPath(entry.path), status: entry.status })),
    copies: (source.copies ?? []).map((entry) => ({
      path: cleanPath(entry.path),
      copyOf: cleanPath(entry.copyOf),
      similarity: typeof entry.similarity === 'number' ? Math.round(entry.similarity * 1000) / 1000 : entry.similarity,
    })),
    extraWorkflows: (source.extraWorkflows ?? []).map(cleanPath),
    callerWorkflow: source.callerWorkflow,
    ...(source.taskFile ? { taskFile: { source: source.taskFile.source, sha256: source.taskFile.sha256, status: source.taskFile.status } } : {}),
  };
}

function cleanCommit(commit) {
  return {
    sha: commit.sha,
    author: cut(oneLine(commit.author), 100),
    date: commit.date,
    message: cut(firstLine(commit.message), LIMITS.maxMessage),
  };
}

function cleanStats(stats) {
  const source = stats ?? {};
  const out = {
    files: source.files,
    linesAdded: source.linesAdded,
    linesRemoved: source.linesRemoved,
    testFiles: source.testFiles,
    testCases: source.testCases,
  };
  if (source.coverage && typeof source.coverage.lines === 'number') out.coverage = { lines: source.coverage.lines };
  return out;
}

function cleanSession(session) {
  const models = [...new Set((session.models ?? []).map((model) => cut(String(model), LIMITS.maxModelName)).filter((model) => model.trim() !== ''))];
  const flags = AI_FLAGS.filter((flag) => (session.flags ?? []).includes(flag));
  return {
    path: cleanPath(session.path),
    tool: cut(oneLine(session.tool), LIMITS.maxTool),
    models: models.slice(0, LIMITS.maxModels),
    turns: session.turns,
    userTurns: session.userTurns,
    toolCalls: session.toolCalls,
    firstAt: session.firstAt,
    lastAt: session.lastAt,
    ownWorkMinutes: session.ownWorkMinutes,
    sha256: session.sha256,
    bytes: session.bytes,
    flags,
  };
}

/** The report's `ownProject`: the contract's fields only, in its order. The stage's own words (commands, details) stay out. */
function cleanOwnProject(own) {
  const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 1000) / 1000 : value);
  return {
    type: own.type,
    passed: own.passed === true,
    judgedOn: own.judgedOn ?? 'own_tests',
    requirements: (own.requirements ?? []).slice(0, LIMITS.maxRequirements).map((r) => ({ id: r.id, tests: r.tests, status: r.status })),
    tests: { base: own.tests?.base, onBase: own.tests?.onBase, onHead: own.tests?.onHead },
    benchmarks: (own.benchmarks ?? []).slice(0, LIMITS.maxBenchmarks).map((b) => ({
      id: b.id,
      op: b.op,
      target: b.target,
      unit: cut(oneLine(b.unit), LIMITS.maxUnit),
      measured: b.measured === null || b.measured === undefined ? null : number(b.measured),
      how: b.how,
      status: b.status,
    })),
    typeBar: (own.typeBar ?? []).slice(0, LIMITS.maxTypeBar).map((t) => ({ id: t.id, status: t.status, summary: cut(oneLine(t.summary), LIMITS.maxSummary) })),
  };
}

function capList(list, max, state) {
  if (list.length <= max) return list;
  state.truncated = true;
  return list.slice(0, max);
}

/**
 * Removes entries from the end of `list` (those `removable` accepts, down to `floor` entries) until
 * the body fits. `state.bytes` is kept exact: an entry costs its own bytes plus one comma, except
 * the last entry left in a list, which has no comma.
 */
function shrink(list, state, { floor = 0, removable = null } = {}) {
  let index = list.length - 1;
  while (state.bytes > LIMITS.maxBodyBytes && list.length > floor && index >= 0) {
    if (removable && !removable(list[index])) {
      index--;
      continue;
    }
    const [gone] = list.splice(index, 1);
    state.bytes -= serialisedBytes(gone) + (list.length > 0 ? 1 : 0);
    if (!state.truncated) {
      state.truncated = true;
      state.bytes -= 1; // "true" is one byte shorter than "false"
    }
    state.dropped++;
    index--;
  }
}

/**
 * Builds the report body and says what had to be left out.
 *
 * Findings are sorted, collapsed and capped at 400. Every text is cut to its limit. Keys a finding
 * carries beyond the contract's eleven are dropped, and so are commit message bodies. When the
 * body is larger than 512 KB the long lists the student's own files fill (changed files, commits,
 * unchanged protected files, then copies and session logs beyond a floor) are shortened first, and
 * only then findings, the least important first, so that many long file names cannot push a
 * finding out of the report.
 *
 * Values the caller must supply (ids, shas, times, statuses, counts) are passed through as given:
 * a missing one is reported by validateReport, it is never made up here.
 *
 * @returns {{ body: object, notes: { findingsFound: number, findingsAfterCollapse: number, findingsShown: number, truncated: boolean } }}
 */
export function assembleReportWithNotes(input) {
  const state = { truncated: false, bytes: 0, dropped: 0 };
  const found = input.findings ?? [];
  const collapsed = sortFindings(collapseFindings(sortFindings(found.map(cleanFinding))));
  const capped = capFindings(collapsed, LIMITS.maxFindings);
  if (capped.truncated) state.truncated = true;

  const body = {
    schema: SCHEMA_ID,
    taskId: input.taskId,
    repository: input.repository,
    sha: input.sha,
    baseSha: input.baseSha,
    ref: input.ref,
    runId: input.runId === undefined || input.runId === null ? input.runId : String(input.runId),
    runAttempt: typeof input.runAttempt === 'string' && /^\d+$/.test(input.runAttempt) ? Number(input.runAttempt) : input.runAttempt,
    verifier: { version: input.verifier?.version, rules: input.verifier?.rules },
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    checks: (input.checks ?? []).map(cleanCheck),
    heldout: cleanHeldout(input.heldout),
    findings: capped.findings,
    integrity: cleanIntegrity(input.integrity),
    changedFiles: capList((input.changedFiles ?? []).map(cleanPath), LIMITS.maxChangedFiles, state),
    commits: capList((input.commits ?? []).map(cleanCommit), LIMITS.maxCommits, state),
    stats: cleanStats(input.stats),
    aiSessions: capList((input.aiSessions ?? []).map(cleanSession), LIMITS.maxAiSessions, state),
    ...(input.similarity ? { similarity: { scheme: input.similarity.scheme, shingles: input.similarity.shingles, hashes: [...input.similarity.hashes] } } : {}),
    ...(input.ownProject ? { ownProject: cleanOwnProject(input.ownProject) } : {}),
    truncated: false,
  };
  body.integrity.protected = capList(body.integrity.protected, LIMITS.maxProtected, state);
  body.integrity.copies = capList(body.integrity.copies, LIMITS.maxCopies, state);
  body.integrity.extraWorkflows = capList(body.integrity.extraWorkflows, LIMITS.maxExtraWorkflows, state);
  body.truncated = state.truncated;

  state.bytes = serialisedBytes(body);
  if (state.bytes > LIMITS.maxBodyBytes) {
    shrink(body.changedFiles, state);
    shrink(body.commits, state);
    shrink(body.integrity.protected, state, { removable: (entry) => entry.status === 'unchanged' });
    shrink(body.integrity.copies, state, { floor: FLOOR.copies });
    shrink(body.aiSessions, state, { floor: FLOOR.aiSessions });
    shrink(body.findings, state, { removable: (finding) => finding.blocking !== true });
    shrink(body.integrity.copies, state);
    shrink(body.aiSessions, state);
    shrink(body.integrity.extraWorkflows, state);
    shrink(body.findings, state);
    shrink(body.integrity.protected, state);
    body.truncated = state.truncated;
  }

  return {
    body,
    notes: { findingsFound: found.length, findingsAfterCollapse: collapsed.length, findingsShown: body.findings.length, truncated: body.truncated },
  };
}

/** The report body `rx-verify/1`, keys in the contract's order. See assembleReportWithNotes. */
export function assembleReport(input) {
  return assembleReportWithNotes(input).body;
}

/**
 * What the body says about blocking, in numbers. The platform decides; this only counts.
 * @returns {{ blocking: number, failedChecks: string[], heldoutFailed: number, clean: boolean }}
 */
export function verdict(body) {
  const blocking = (body.findings ?? []).filter((finding) => finding.blocking === true).length;
  const failedChecks = (body.checks ?? []).filter((check) => check.status === 'fail' && check.infra !== true).map((check) => check.id);
  const criteriaFailed = (body.heldout?.criteria ?? []).filter((entry) => entry.status === 'fail').length;
  const byCount = Math.max(0, (Number(body.heldout?.total) || 0) - (Number(body.heldout?.passed) || 0));
  const heldoutFailed = Math.max(criteriaFailed, byCount);
  const notRun = (body.checks ?? []).filter((check) => check.infra === true).map((check) => check.id);
  return { blocking, failedChecks, heldoutFailed, notRun, clean: blocking === 0 && failedChecks.length === 0 && heldoutFailed === 0 && notRun.length === 0 };
}

// ---------------------------------------------------------------------------------------------
// report.md

const CHECK_NAMES = {
  build: 'Build',
  unit_tests: 'Unit tests',
  integration_tests: 'Integration tests',
  lint: 'Lint',
  format: 'Formatting',
  heldout_tests: "The studio's own tests",
  coverage: 'Test coverage',
  secret_scan: 'Secret scan',
  dependency_audit: 'Dependency audit',
  code_rules: 'Code rules',
  integrity: 'Protected files',
  ai_sessions: 'AI session logs',
  own_project: 'Own project',
};
const STATUS_WORDS = { pass: 'passed', fail: 'failed', neutral: 'nothing to judge', skipped: 'not part of this task' };
const MODE_WORDS = {
  black_box: 'They ran from outside, against your running program.',
  in_process: 'They ran inside the same process as your code, which is a weaker kind of proof than running from outside.',
  none: 'This run had none of them.',
};
const FLAG_WORDS = {
  malformed_lines: 'lines that cannot be read',
  mixed_sessions: 'more than one session in one file',
  duplicate_ids: 'repeated message ids',
  timestamps_backwards: 'times that run backwards',
  tool_call_without_result: 'a tool call with no result',
  scripted_prompts: 'prompts entered by a program',
  secrets_redacted: 'secrets that were removed',
  outside_task_window: 'times outside this task',
};

function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

const RETURN_MARK = String.fromCharCode(0x21b5);
const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);
const LINE_SEPARATORS = new RegExp(`[${String.fromCharCode(0x2028)}${String.fromCharCode(0x2029)}]`, 'g');

/** Text shown as code. Nothing inside is read as Markdown or HTML; line breaks become a mark. */
function code(value, { table = false } = {}) {
  // eslint-disable-next-line no-control-regex
  let text = String(value ?? '').replace(/\r\n?|\n/g, ` ${RETURN_MARK} `).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(LINE_SEPARATORS, ' ');
  if (text.trim() === '') text = '(blank)';
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const fence = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') || (text.startsWith(' ') && text.endsWith(' ')) ? ' ' : '';
  const span = `${fence}${pad}${text}${pad}${fence}`;
  return table ? span.replace(/\|/g, '\\|') : span;
}

function escapePlain(text) {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/&(?=#?[0-9A-Za-z]+;)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([`*_[\]|~])/g, '\\$1')
    .replace(/(^|[^0-9A-Za-z])@(?=\w)/g, `$1@${ZERO_WIDTH_SPACE}`);
}

/**
 * Ordinary text on one line. Characters that Markdown or HTML would act on are neutralised. A pair
 * of backticks around a short piece stays a code span, because the rules use that for names.
 */
function prose(value, { table = false } = {}) {
  // eslint-disable-next-line no-control-regex
  const text = String(value ?? '').replace(/\s+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  let out = '';
  let rest = text;
  for (;;) {
    const match = /`([^`]+)`/.exec(rest);
    if (!match) break;
    out += escapePlain(rest.slice(0, match.index)) + code(match[1], { table });
    rest = rest.slice(match.index + match[0].length);
  }
  return out + escapePlain(rest);
}

function place(finding) {
  if (finding.file === ROOT) return 'The repository as a whole';
  const range = finding.endLine > finding.line ? ` (through line ${finding.endLine})` : '';
  return `${code(`${finding.file}:${finding.line}`)}${range}`;
}

function renderFinding(finding, number) {
  return [
    `### ${number}. ${prose(finding.title)}`,
    '',
    `Where: ${place(finding)}`,
    '',
    `Evidence: ${code(finding.evidence)}`,
    '',
    `Why it matters: ${prose(finding.why)}`,
    '',
    `What to do: ${prose(finding.fix)}`,
    '',
    `<sub>Rule ${code(finding.rule)}, ${prose(finding.severity)}</sub>`,
    '',
  ];
}

function verdictLine(v, body) {
  if (v.notRun?.length) {
    return `**This run could not check the work: ${plural(v.notRun.length, 'check')} did not run for a reason outside the code.** Run the check again: push a commit with [check] in its message, or press Re-run under Actions.`;
  }
  if (v.clean) {
    const cut = body.truncated ? ' This report was shortened, so read the note below.' : '';
    return `**Nothing here blocks this submission.** The platform makes the final decision when it receives this report.${cut}`;
  }
  const parts = [];
  if (v.blocking > 0) parts.push(`${plural(v.blocking, 'finding')} would block this submission`);
  if (v.failedChecks.length > 0) parts.push(`${plural(v.failedChecks.length, 'check')} failed`);
  if (v.heldoutFailed > 0) parts.push(`${v.heldoutFailed} of the studio's own tests did not pass`);
  const text = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  const tail = v.blocking > 0 ? '' : ' No finding here blocks on its own, but failed checks and tests count too.';
  return `**${text.charAt(0).toUpperCase()}${text.slice(1)}.**${tail} The platform makes the final decision when it receives this report.`;
}

const OWN_TYPE_NAMES = { cli: 'CLI', frontend: 'front end', mobile: 'mobile', tool: 'tool' };
const OWN_STATUS_WORDS = { pass: 'passed', fail: 'failed', not_run: 'not run' };
const HOW_WORDS = { printed: 'printed by the benchmark', wall_time: 'wall time measured by the verifier, median of three runs', none: 'not measured' };

/** The "Own project" section of report.md. */
function renderOwnProject(lines, own) {
  lines.push('## Own project', '');
  lines.push('This project was judged on its own tests and benchmarks. There are no held-out tests for an own project.', '');
  lines.push('Requirements:', '');
  for (const r of own.requirements ?? []) {
    lines.push(`* ${prose(r.id)}: ${r.status === 'pass' ? `named in ${plural(Number(r.tests) || 0, 'test file')}` : 'no test names it'}.`);
  }
  if ((own.requirements ?? []).length === 0) lines.push('* None listed.');
  lines.push('');
  const base = own.tests?.onBase;
  const head = own.tests?.onHead;
  const baseWords = base === 'fail' ? 'failed, as they should' : base === 'pass' ? 'passed, so they do not check what the project added' : 'were not run';
  const headWords = head === 'pass' ? 'passed' : head === 'fail' ? 'failed' : 'were not run';
  lines.push(`Tests: on the first commit ${code(String(own.tests?.base ?? '').slice(0, 12))} they ${baseWords}; on this commit they ${headWords}.`, '');
  lines.push('Benchmarks:', '');
  for (const b of own.benchmarks ?? []) {
    const measured = b.measured === null || b.measured === undefined ? 'nothing measured' : `measured ${prose(String(b.measured))} ${prose(b.unit)} (${HOW_WORDS[b.how] ?? prose(b.how)})`;
    const result = b.status === 'pass' ? 'met' : b.status === 'fail' ? 'not met' : 'not run';
    lines.push(`* ${prose(b.id)}: ${measured}, target ${code(`${b.op} ${b.target} ${b.unit}`)}: ${result}.`);
  }
  if ((own.benchmarks ?? []).length === 0) lines.push('* None listed.');
  lines.push('');
  lines.push(`The bar for a ${OWN_TYPE_NAMES[own.type] ?? prose(own.type)} project:`, '');
  for (const item of own.typeBar ?? []) lines.push(`* ${code(item.id)}: ${OWN_STATUS_WORDS[item.status] ?? prose(item.status)}. ${prose(item.summary)}`);
  lines.push('', own.passed ? '**The project meets every point above.**' : 'The project does not meet every point above yet.', '');
}

function section(lines, heading, intro, findings, startAt) {
  if (findings.length === 0) return startAt;
  lines.push(`## ${heading}`, '', intro, '');
  let number = startAt;
  for (const finding of findings) lines.push(...renderFinding(finding, number++));
  return number;
}

/**
 * The report as Markdown for the student.
 * @param {object} body a body from assembleReport
 * @param {{ task?: { id?: string, title?: string }, notes?: { findingsFound?: number, rulesRun?: number, heldoutDetail?: boolean } }} [context]
 *   `notes.findingsFound` lets the shortened report say how many findings there were, `notes.rulesRun` lets
 *   "What passed" count the rules that found nothing, and `notes.heldoutDetail: true` prints the detail of a
 *   failed test of the studio's own (left out by default, so that the tests stay unseen).
 */
export function renderMarkdown(body, { task, notes } = {}) {
  const v = verdict(body);
  const findings = body.findings ?? [];
  const checks = body.checks ?? [];
  const heldout = body.heldout ?? { mode: 'none', total: 0, passed: 0, criteria: [] };
  const integrity = body.integrity ?? {};
  const sessions = body.aiSessions ?? [];
  const lines = [];

  const name = task?.title ? `${task.id ?? body.taskId}: ${task.title}` : String(task?.id ?? body.taskId ?? 'this task');
  lines.push(`# Verifier report for ${prose(name)}`, '');
  lines.push(verdictLine(v, body), '');
  lines.push(
    `Commit ${code(String(body.sha ?? '').slice(0, 12))} on ${code(body.ref)}, compared with ${code(String(body.baseSha ?? '').slice(0, 12))}. `
    + `Verifier ${prose(body.verifier?.version)}, rules ${prose(body.verifier?.rules)}.`,
    '',
  );
  if (body.truncated) {
    const of = Number.isInteger(notes?.findingsFound) && notes.findingsFound > findings.length ? ` of the ${notes.findingsFound} that were found` : '';
    lines.push(
      `This report was shortened to fit the size limit. It shows ${plural(findings.length, 'finding')}${of}, the most important first. `
      + 'Repair these and run the verifier again to see whether any are left.',
      '',
    );
  }

  const blocking = findings.filter((finding) => finding.blocking === true);
  const improve = findings.filter((finding) => finding.blocking !== true && finding.severity !== 'suggestion');
  const suggestions = findings.filter((finding) => finding.blocking !== true && finding.severity === 'suggestion');
  if (findings.length === 0) lines.push('The code rules found nothing to report.', '');
  else lines.push(`In this report: ${blocking.length} that would block, ${improve.length} worth improving and ${plural(suggestions.length, 'suggestion')}.`, '');
  let next = 1;
  next = section(lines, 'Fix before you resubmit', `${blocking.length === 1 ? 'This finding' : `These ${blocking.length} findings`} would block the submission.`, blocking, next);
  next = section(lines, 'Worth improving', `${improve.length === 1 ? 'This does' : 'These do'} not block. A reviewer will still read ${improve.length === 1 ? 'it' : 'them'}.`, improve, next);
  section(lines, 'Suggestions', 'Nothing here blocks. Take what helps.', suggestions, next);

  lines.push('## What passed', '');
  const passedChecks = checks.filter((check) => check.status === 'pass');
  const passedCriteria = (heldout.criteria ?? []).filter((entry) => entry.status === 'pass');
  const passed = [];
  if (passedChecks.length > 0) passed.push(`Checks that passed: ${passedChecks.map((check) => prose(CHECK_NAMES[check.id] ?? check.id)).join(', ')}.`);
  if (passedCriteria.length > 0) passed.push(`Acceptance criteria met in the studio's own tests: ${passedCriteria.map((entry) => prose(entry.criterion)).join(', ')}.`);
  if (Number.isInteger(notes?.rulesRun)) {
    const silent = Math.max(0, notes.rulesRun - new Set(findings.map((finding) => finding.rule)).size);
    passed.push(`${plural(silent, 'rule')} of the ${notes.rulesRun} that ran found nothing.`);
  }
  if (passed.length === 0) passed.push('Nothing is recorded as passed in this run.');
  for (const sentence of passed) lines.push(`* ${sentence}`);
  lines.push('');

  lines.push('## Checks', '');
  if (checks.length === 0) lines.push('No checks ran.', '');
  else {
    lines.push('| Check | Result | Summary |', '| --- | --- | --- |');
    for (const check of checks) lines.push(`| ${prose(CHECK_NAMES[check.id] ?? check.id, { table: true })} | ${STATUS_WORDS[check.status] ?? prose(check.status, { table: true })} | ${prose(check.summary, { table: true })} |`);
    lines.push('');
  }
  if (body.ownProject) renderOwnProject(lines, body.ownProject);
  else if (heldout.mode !== 'none' || (heldout.total ?? 0) > 0) {
    lines.push(`The studio's own tests: ${heldout.passed} of ${heldout.total} passed. ${MODE_WORDS[heldout.mode] ?? ''}`.trim(), '');
    const failed = (heldout.criteria ?? []).filter((entry) => entry.status === 'fail');
    for (const entry of failed) lines.push(`* ${prose(entry.criterion)} did not pass${notes?.heldoutDetail === true && entry.detail ? `: ${code(entry.detail)}` : '.'}`);
    if (failed.length > 0) lines.push('');
  } else {
    lines.push(`The studio's own tests: ${MODE_WORDS.none}`, '');
  }

  lines.push('## Protected files and AI session logs', '');
  const guarded = integrity.protected ?? [];
  const touched = guarded.filter((entry) => entry.status !== 'unchanged');
  if (guarded.length === 0) lines.push('No protected files are recorded for this run.', '');
  else if (touched.length === 0) lines.push(guarded.length === 1 ? 'The 1 protected file is as the studio handed it out.' : `All ${guarded.length} protected files are as the studio handed them out.`, '');
  else {
    lines.push(`${plural(touched.length, 'protected file')} of ${guarded.length} ${touched.length === 1 ? 'is' : 'are'} not as the studio handed ${touched.length === 1 ? 'it' : 'them'} out:`, '');
    for (const entry of touched) lines.push(`* ${code(entry.path)} is ${entry.status === 'missing' ? 'missing' : 'changed'}`);
    lines.push('');
  }
  if (integrity.taskFile?.source === 'platform') {
    if (integrity.taskFile.status === 'unchanged') lines.push('`task.json` is the copy the studio holds on the platform.', '');
    else lines.push(`\`task.json\` is ${integrity.taskFile.status === 'missing' ? 'missing' : 'not the copy the studio holds on the platform'}. The verifier used the studio's copy.`, '');
  } else if (integrity.taskFile?.source === 'repository') {
    lines.push('The platform holds no copy of `task.json` for this task, so the repository\'s own file was used. The work goes to a person.', '');
  }
  if (integrity.callerWorkflow === 'modified') lines.push('The workflow file that calls the verifier was changed.', '');
  if ((integrity.extraWorkflows ?? []).length > 0) {
    lines.push(`Workflow files that the task did not come with: ${integrity.extraWorkflows.map((path) => code(path)).join(', ')}.`, '');
  }
  if ((integrity.copies ?? []).length > 0) {
    lines.push('Files that closely match another file:', '');
    for (const copy of integrity.copies) lines.push(`* ${code(copy.path)} matches ${code(copy.copyOf)} (${Math.round((Number(copy.similarity) || 0) * 100)} percent alike)`);
    lines.push('');
  }
  if (sessions.length === 0) lines.push('No AI session logs were submitted.', '');
  else {
    lines.push(`${plural(sessions.length, 'AI session log')} ${sessions.length === 1 ? 'was' : 'were'} submitted:`, '');
    lines.push('| Log | Tool | Your turns | Minutes of your own work | Notes |', '| --- | --- | --- | --- | --- |');
    for (const session of sessions) {
      const flags = (session.flags ?? []).map((flag) => FLAG_WORDS[flag] ?? prose(flag)).join(', ');
      lines.push(`| ${code(session.path, { table: true })} | ${prose(session.tool, { table: true })} | ${Number(session.userTurns) || 0} | ${Math.round(Number(session.ownWorkMinutes) || 0)} | ${flags || 'none'} |`);
    }
    lines.push('');
  }

  lines.push('## If you disagree with a finding', '');
  lines.push(
    'Every finding can be disputed on the platform. Name the rule id printed under the finding and say why it does not apply to your code. '
    + "Three kinds of result are released only by an administrator's ruling: tests of the studio's own that did not pass or did not run, "
    + 'findings about protected files and other integrity findings, and findings about evidence. '
    + 'For those, a dispute alone does not let the work forward, so a new push that repairs the cause is the quickest way.',
    '',
  );
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}
