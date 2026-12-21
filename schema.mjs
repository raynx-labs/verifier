// The report body `rx-verify/1` as data, and a validator for it. No imports: the platform can use
// this very file to check what it receives, so the two sides cannot drift apart silently.
//
// Includes Addendum A3 of the contract: `baseSha` (the commit the verifier diffed against) and
// `heldout.mode` (black_box, in_process or none).

export const SCHEMA_ID = 'rx-verify/1';

export const LIMITS = Object.freeze({
  // Each limit is at most what the platform's receiver takes (raynxai-internship-platform,
  // src/core/verify.ts, validateReport). A body this file accepts is never refused there for size.
  maxFindings: 400,
  maxBodyBytes: 512 * 1024,
  maxEvidence: 240,
  maxTitle: 200,
  maxWhy: 600,
  maxFix: 600,
  maxPath: 400,
  maxSummary: 300,
  maxDetail: 300,
  maxMessage: 200,
  maxRef: 200,
  maxChecks: 40,
  maxCriteria: 60,
  maxChangedFiles: 2000,
  maxCommits: 500,
  maxProtected: 300,
  maxCopies: 100,
  maxExtraWorkflows: 50,
  maxAiSessions: 200,
  maxTool: 60,
  maxModels: 12,
  maxModelName: 80,
  maxRequirements: 60,
  maxBenchmarks: 60,
  maxTypeBar: 10,
  maxUnit: 20,
});

/** The check ids the contract names. A task may add its own; see CHECK_ID_PATTERN. */
export const CHECK_IDS = Object.freeze(['build', 'unit_tests', 'integration_tests', 'lint', 'format', 'heldout_tests', 'coverage', 'secret_scan', 'dependency_audit', 'code_rules', 'integrity', 'ai_sessions']);
export const CHECK_ID_PATTERN = '^[a-z][a-z0-9_]{1,40}$';
export const CHECK_STATUSES = Object.freeze(['pass', 'fail', 'neutral', 'skipped']);
export const CATEGORIES = Object.freeze(['architecture', 'tests', 'maintainability', 'reliability', 'performance', 'security', 'style', 'css', 'infra', 'honesty', 'integrity', 'ai_use']);
export const SEVERITIES = Object.freeze(['major', 'minor', 'suggestion']);
export const HELDOUT_MODES = Object.freeze(['black_box', 'in_process', 'none']);
export const CRITERION_STATUSES = Object.freeze(['pass', 'fail']);
export const PROTECTED_STATUSES = Object.freeze(['unchanged', 'modified', 'missing']);
export const CALLER_STATUSES = Object.freeze(['unchanged', 'modified']);
export const TASK_FILE_SOURCES = Object.freeze(['platform', 'repository']);
export const OWN_PROJECT_TYPES = Object.freeze(['cli', 'frontend', 'mobile', 'tool']);
export const OWN_STATUSES = Object.freeze(['pass', 'fail', 'not_run']);
export const BENCHMARK_OPS = Object.freeze(['<=', '<', '>=', '>']);
export const MEASURE_HOWS = Object.freeze(['printed', 'wall_time', 'none']);
export const AI_FLAGS = Object.freeze(['malformed_lines', 'mixed_sessions', 'duplicate_ids', 'timestamps_backwards', 'tool_call_without_result', 'scripted_prompts', 'secrets_redacted', 'outside_task_window']);

const HEX40 = '^[0-9a-f]{40}$';
const HEX64 = '^[0-9a-f]{64}$';
const RULE_ID = '^([a-z_]+)\\.([a-z0-9]+(?:-[a-z0-9]+)*)$';

const path = { type: 'string', format: 'path', minLength: 1, maxLength: LIMITS.maxPath };
const count = { type: 'integer', min: 0 };

/**
 * The body, as plain data. Every object lists its keys in the contract's order; a key that is not
 * listed is refused. `required` defaults to every key of the object unless `optional` names some.
 * Patterns are regular expression sources, so this object survives JSON.stringify.
 */
export const REPORT_SCHEMA = Object.freeze({
  type: 'object',
  // ownProject: only in the report of an own project (task.json kind "own_project"), absent otherwise.
  // similarity: a MinHash sketch of the added code (lib/similarity.mjs), absent when too little was added.
  optional: ['ownProject', 'similarity'],
  keys: {
    schema: { type: 'string', enum: [SCHEMA_ID] },
    taskId: { type: 'string', pattern: '^RX-\\d{1,7}$', hint: 'must be a task id such as RX-101' },
    repository: { type: 'string', pattern: '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})/[A-Za-z0-9._-]{1,100}$', maxLength: 140, hint: 'must be owner/name' },
    sha: { type: 'string', pattern: HEX40, hint: 'must be 40 lower-case hex characters' },
    baseSha: { type: 'string', pattern: HEX40, hint: 'must be 40 lower-case hex characters' },
    ref: { type: 'string', pattern: '^refs/[^\\s]+$', maxLength: LIMITS.maxRef, hint: 'must start with refs/' },
    runId: { type: 'string', pattern: '^(\\d{1,20}|local-[A-Za-z0-9._-]{1,60})$', hint: 'must be a string of digits' },
    runAttempt: { type: 'integer', min: 1 },
    verifier: {
      type: 'object',
      keys: {
        version: { type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+(-[0-9A-Za-z.-]+)?$', hint: 'must be a version such as 1.0.0' },
        rules: { type: 'string', pattern: '^\\d{4}\\.\\d{1,2}\\.\\d+$', hint: 'must look like 2026.12.1' },
      },
    },
    startedAt: { type: 'string', format: 'iso-utc' },
    finishedAt: { type: 'string', format: 'iso-utc' },
    checks: {
      type: 'array',
      maxItems: LIMITS.maxChecks,
      uniqueBy: 'id',
      items: {
        type: 'object',
        keys: {
          id: { type: 'string', pattern: CHECK_ID_PATTERN, hint: 'must be a check id in lower case with underscores' },
          status: { type: 'string', enum: [...CHECK_STATUSES] },
          summary: { type: 'string', format: 'line', minLength: 1, maxLength: LIMITS.maxSummary },
          durationMs: count,
          // true when the check could not run for a reason outside the submission (no container image,
          // the platform not answering). Only with status fail, so that it never reads as a pass.
          // The platform asks for a new run and blames nothing on the work.
          infra: { type: 'boolean' },
        },
        optional: ['infra'],
      },
    },
    heldout: {
      type: 'object',
      keys: {
        mode: { type: 'string', enum: [...HELDOUT_MODES] },
        total: count,
        passed: count,
        criteria: {
          type: 'array',
          maxItems: LIMITS.maxCriteria,
          uniqueBy: 'criterion',
          items: {
            type: 'object',
            optional: ['feedback'],
            keys: {
              criterion: { type: 'string', pattern: '^C\\d{1,4}$', hint: 'must look like C1' },
              status: { type: 'string', enum: [...CRITERION_STATUSES] },
              detail: { type: 'string', maxLength: LIMITS.maxDetail },
              // Only on a failed criterion: the author's public words and counts (lib/heldout.mjs feedbackFor).
              feedback: {
                type: 'object',
                optional: ['checks', 'expected', 'observed', 'hint'],
                keys: {
                  checks: { type: 'string', maxLength: 200 },
                  expected: { type: 'string', maxLength: 200 },
                  observed: { type: 'string', maxLength: 200 },
                  hint: { type: 'string', maxLength: 200 },
                },
              },
            },
          },
        },
      },
    },
    findings: {
      type: 'array',
      maxItems: LIMITS.maxFindings,
      items: {
        type: 'object',
        keys: {
          rule: { type: 'string', pattern: RULE_ID, maxLength: 100, hint: 'must look like category.kebab-name' },
          category: { type: 'string', enum: [...CATEGORIES] },
          severity: { type: 'string', enum: [...SEVERITIES] },
          blocking: { type: 'boolean' },
          title: { type: 'string', format: 'line', minLength: 1, maxLength: LIMITS.maxTitle },
          file: path,
          line: { type: 'integer', min: 1 },
          endLine: { type: 'integer', min: 1 },
          evidence: { type: 'string', minLength: 1, maxLength: LIMITS.maxEvidence },
          why: { type: 'string', minLength: 1, maxLength: LIMITS.maxWhy },
          fix: { type: 'string', minLength: 1, maxLength: LIMITS.maxFix },
        },
      },
    },
    integrity: {
      type: 'object',
      // taskFile: which task.json the verifier worked from (rx-task/1). "platform": the studio's copy,
      // fetched with the run's identity token; status compares the repository's task.json with it.
      // "repository": no copy was on file or it could not be fetched, so the repository's own file was
      // used, and the platform does not accept the work without a person.
      optional: ['taskFile'],
      keys: {
        protected: {
          type: 'array',
          maxItems: LIMITS.maxProtected,
          items: { type: 'object', keys: { path, status: { type: 'string', enum: [...PROTECTED_STATUSES] } } },
        },
        copies: {
          type: 'array',
          maxItems: LIMITS.maxCopies,
          items: { type: 'object', keys: { path, copyOf: path, similarity: { type: 'number', min: 0, max: 1 } } },
        },
        extraWorkflows: { type: 'array', maxItems: LIMITS.maxExtraWorkflows, items: path },
        callerWorkflow: { type: 'string', enum: [...CALLER_STATUSES] },
        taskFile: {
          type: 'object',
          keys: {
            source: { type: 'string', enum: [...TASK_FILE_SOURCES] },
            sha256: { type: 'string', pattern: HEX64, hint: 'must be 64 lower-case hex characters' },
            status: { type: 'string', enum: [...PROTECTED_STATUSES] },
          },
        },
      },
    },
    changedFiles: { type: 'array', maxItems: LIMITS.maxChangedFiles, items: path },
    commits: {
      type: 'array',
      maxItems: LIMITS.maxCommits,
      items: {
        type: 'object',
        keys: {
          sha: { type: 'string', pattern: HEX40, hint: 'must be 40 lower-case hex characters' },
          author: { type: 'string', maxLength: 100 },
          date: { type: 'string', format: 'iso' },
          message: { type: 'string', format: 'line', maxLength: LIMITS.maxMessage },
        },
      },
    },
    stats: {
      type: 'object',
      optional: ['coverage'],
      keys: {
        files: count,
        linesAdded: count,
        linesRemoved: count,
        testFiles: count,
        testCases: count,
        coverage: { type: 'object', keys: { lines: { type: 'number', min: 0, max: 1 } } },
      },
    },
    aiSessions: {
      type: 'array',
      maxItems: LIMITS.maxAiSessions,
      items: {
        type: 'object',
        keys: {
          path,
          tool: { type: 'string', minLength: 1, maxLength: LIMITS.maxTool },
          models: { type: 'array', maxItems: LIMITS.maxModels, items: { type: 'string', minLength: 1, maxLength: LIMITS.maxModelName } },
          turns: count,
          userTurns: count,
          toolCalls: count,
          firstAt: { type: 'string', format: 'iso' },
          lastAt: { type: 'string', format: 'iso' },
          ownWorkMinutes: { type: 'number', min: 0 },
          sha256: { type: 'string', pattern: HEX64, hint: 'must be 64 lower-case hex characters' },
          bytes: count,
          flags: { type: 'array', maxItems: AI_FLAGS.length, unique: true, items: { type: 'string', enum: [...AI_FLAGS] } },
        },
      },
    },
    similarity: {
      type: 'object',
      keys: {
        scheme: { type: 'string', enum: ['minhash/1'] },
        shingles: count,
        hashes: { type: 'array', minItems: 64, maxItems: 64, items: { type: 'integer', min: 0, max: 4294967295 } },
      },
    },
    // An own project is judged on its own tests and benchmarks (lib/own-project.mjs). There are no held-out tests.
    ownProject: {
      type: 'object',
      keys: {
        type: { type: 'string', enum: [...OWN_PROJECT_TYPES] },
        passed: { type: 'boolean' },
        judgedOn: { type: 'string', enum: ['own_tests'] },
        requirements: {
          type: 'array',
          maxItems: LIMITS.maxRequirements,
          uniqueBy: 'id',
          items: {
            type: 'object',
            keys: {
              id: { type: 'string', pattern: '^R\\d{1,4}$', hint: 'must look like R1' },
              tests: count,
              status: { type: 'string', enum: [...CRITERION_STATUSES] },
            },
          },
        },
        tests: {
          type: 'object',
          keys: {
            base: { type: 'string', pattern: HEX40, hint: 'must be 40 lower-case hex characters' },
            onBase: { type: 'string', enum: [...OWN_STATUSES] },
            onHead: { type: 'string', enum: [...OWN_STATUSES] },
          },
        },
        benchmarks: {
          type: 'array',
          maxItems: LIMITS.maxBenchmarks,
          uniqueBy: 'id',
          items: {
            type: 'object',
            keys: {
              id: { type: 'string', pattern: '^B\\d{1,4}$', hint: 'must look like B1' },
              op: { type: 'string', enum: [...BENCHMARK_OPS] },
              target: { type: 'number' },
              unit: { type: 'string', minLength: 1, maxLength: LIMITS.maxUnit },
              measured: { type: 'number', nullable: true },
              how: { type: 'string', enum: [...MEASURE_HOWS] },
              status: { type: 'string', enum: [...OWN_STATUSES] },
            },
          },
        },
        typeBar: {
          type: 'array',
          maxItems: LIMITS.maxTypeBar,
          uniqueBy: 'id',
          items: {
            type: 'object',
            keys: {
              id: { type: 'string', pattern: CHECK_ID_PATTERN, hint: 'must be an id in lower case with underscores' },
              status: { type: 'string', enum: [...OWN_STATUSES] },
              summary: { type: 'string', format: 'line', minLength: 1, maxLength: LIMITS.maxSummary },
            },
          },
        },
      },
    },
    truncated: { type: 'boolean' },
  },
  /** Checks that span more than one field. validateReport applies them after the walk above. */
  rules: [
    'finishedAt is not earlier than startedAt',
    'runId starts with local- only when repository starts with local/',
    'findings[].rule starts with its category',
    'findings[].blocking is false when severity is suggestion',
    'findings[].endLine is not smaller than line',
    'heldout.passed is not larger than heldout.total',
    'ownProject.passed is true only when every requirement and benchmark passes, the tests fail on the base and pass on the head, and every typeBar item passes',
    'the serialised body is at most 524288 bytes',
  ],
});

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const ISO_ANY = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:?\d{2})$/;

function typeName(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a list';
  if (typeof value === 'object') return 'an object';
  if (typeof value === 'number') return 'a number';
  if (typeof value === 'string') return 'text';
  if (typeof value === 'boolean') return 'true or false';
  return typeof value;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function pathProblem(value) {
  if (value.startsWith('/')) return 'must be a path inside the repository, not an absolute path';
  if (value.split('/').includes('..')) return 'must not contain ".."';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return 'must not contain control characters';
  return null;
}

function checkString(spec, value, where, errors) {
  if (typeof value !== 'string') {
    errors.push(`${where}: must be text, got ${typeName(value)}`);
    return;
  }
  if (spec.enum && !spec.enum.includes(value)) {
    errors.push(`${where}: must be ${spec.enum.length === 1 ? `"${spec.enum[0]}"` : `one of ${spec.enum.join(', ')}`}`);
    return;
  }
  if (spec.minLength !== undefined && value.trim().length < spec.minLength) {
    errors.push(`${where}: must not be empty`);
    return;
  }
  if (spec.maxLength !== undefined && value.length > spec.maxLength) {
    errors.push(`${where}: must be at most ${spec.maxLength} characters, got ${value.length}`);
    return;
  }
  if (spec.pattern && !new RegExp(spec.pattern).test(value)) {
    errors.push(`${where}: ${spec.hint ?? `must match ${spec.pattern}`}`);
    return;
  }
  if (spec.format === 'iso-utc' && (!ISO_UTC.test(value) || Number.isNaN(Date.parse(value)))) errors.push(`${where}: must be a UTC time such as 2026-12-18T10:00:00.000Z`);
  else if (spec.format === 'iso' && (!ISO_ANY.test(value) || Number.isNaN(Date.parse(value)))) errors.push(`${where}: must be an ISO 8601 time such as 2026-12-18T10:00:00Z`);
  else if (spec.format === 'line' && /[\r\n]/.test(value)) errors.push(`${where}: must be one line`);
  else if (spec.format === 'path') {
    const problem = pathProblem(value);
    if (problem) errors.push(`${where}: ${problem}`);
  }
}

function checkNumber(spec, value, where, errors) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    errors.push(`${where}: must be a number, got ${typeName(value)}`);
    return;
  }
  if (spec.type === 'integer' && !Number.isInteger(value)) {
    errors.push(`${where}: must be a whole number`);
    return;
  }
  if (spec.min !== undefined && value < spec.min) errors.push(`${where}: must be at least ${spec.min}`);
  else if (spec.max !== undefined && value > spec.max) errors.push(`${where}: must be at most ${spec.max}`);
}

/** Walks a value against a piece of REPORT_SCHEMA and adds what it finds to `errors`. */
export function checkAgainst(spec, value, where, errors) {
  const at = where || 'body';
  if (value === null && spec.nullable === true) return;
  if (spec.type === 'object') {
    if (!isPlainObject(value)) {
      errors.push(`${at}: must be an object, got ${typeName(value)}`);
      return;
    }
    const optional = spec.optional ?? [];
    for (const [key, child] of Object.entries(spec.keys)) {
      const here = where ? `${where}.${key}` : key;
      if (value[key] === undefined) {
        if (!optional.includes(key)) errors.push(`${here}: is required`);
        continue;
      }
      checkAgainst(child, value[key], here, errors);
    }
    for (const key of Object.keys(value)) {
      if (!(key in spec.keys)) errors.push(`${where ? `${where}.${key}` : key}: is not a known field`);
    }
  } else if (spec.type === 'array') {
    if (!Array.isArray(value)) {
      errors.push(`${at}: must be a list, got ${typeName(value)}`);
      return;
    }
    if (spec.maxItems !== undefined && value.length > spec.maxItems) errors.push(`${at}: must hold at most ${spec.maxItems} entries, got ${value.length}`);
    if (spec.minItems !== undefined && value.length < spec.minItems) errors.push(`${at}: must hold at least ${spec.minItems} entries, got ${value.length}`);
    const seen = new Set();
    value.forEach((item, index) => {
      checkAgainst(spec.items, item, `${at}[${index}]`, errors);
      const identity = spec.uniqueBy ? item?.[spec.uniqueBy] : spec.unique ? item : undefined;
      if (identity !== undefined && typeof identity !== 'object') {
        if (seen.has(identity)) errors.push(`${at}[${index}]${spec.uniqueBy ? `.${spec.uniqueBy}` : ''}: "${identity}" appears twice`);
        seen.add(identity);
      }
    });
  } else if (spec.type === 'string') checkString(spec, value, at, errors);
  else if (spec.type === 'integer' || spec.type === 'number') checkNumber(spec, value, at, errors);
  else if (spec.type === 'boolean') {
    if (typeof value !== 'boolean') errors.push(`${at}: must be true or false, got ${typeName(value)}`);
  } else {
    errors.push(`${at}: the schema has an unknown type "${spec.type}"`);
  }
}

/** Byte length of the body as it is sent: UTF-8 of JSON.stringify with no spacing. */
export function serialisedBytes(body) {
  const text = JSON.stringify(body);
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * Validates a report body.
 * @param {unknown} body the parsed JSON
 * @returns {{ ok: boolean, errors: string[] }} each error is "path: what is wrong"; the first one is the one to show
 */
export function validateReport(body) {
  const errors = [];
  if (!isPlainObject(body)) return { ok: false, errors: [`body: must be an object, got ${typeName(body)}`] };
  checkAgainst(REPORT_SCHEMA, body, '', errors);

  if (typeof body.startedAt === 'string' && typeof body.finishedAt === 'string' && ISO_UTC.test(body.startedAt) && ISO_UTC.test(body.finishedAt)
    && Date.parse(body.finishedAt) < Date.parse(body.startedAt)) {
    errors.push('finishedAt: must not be earlier than startedAt');
  }
  if (typeof body.runId === 'string' && body.runId.startsWith('local-') && !(typeof body.repository === 'string' && body.repository.startsWith('local/'))) {
    errors.push('runId: must be a string of digits (a local run id is allowed only when repository starts with local/)');
  }
  if (Array.isArray(body.checks)) {
    body.checks.forEach((check, index) => {
      if (isPlainObject(check) && check.infra !== undefined && !(check.infra === true && check.status === 'fail')) errors.push(`checks[${index}].infra: only true, and only on a failed check`);
    });
  }
  if (Array.isArray(body.findings)) {
    body.findings.forEach((finding, index) => {
      if (!isPlainObject(finding)) return;
      const where = `findings[${index}]`;
      if (typeof finding.rule === 'string' && typeof finding.category === 'string' && CATEGORIES.includes(finding.category) && !finding.rule.startsWith(`${finding.category}.`)) {
        errors.push(`${where}.rule: must start with its category "${finding.category}."`);
      }
      if (finding.severity === 'suggestion' && finding.blocking === true) errors.push(`${where}.blocking: a suggestion never blocks`);
      if (Number.isInteger(finding.line) && Number.isInteger(finding.endLine) && finding.endLine < finding.line) errors.push(`${where}.endLine: must not be smaller than line`);
    });
  }
  if (isPlainObject(body.heldout) && Number.isInteger(body.heldout.total) && Number.isInteger(body.heldout.passed) && body.heldout.passed > body.heldout.total) {
    errors.push('heldout.passed: must not be larger than heldout.total');
  }
  const own = body.ownProject;
  if (isPlainObject(own) && own.passed === true) {
    const all = (list, test) => Array.isArray(list) && list.every((item) => isPlainObject(item) && test(item));
    const earned = all(own.requirements, (r) => r.status === 'pass') && isPlainObject(own.tests) && own.tests.onBase === 'fail' && own.tests.onHead === 'pass'
      && all(own.benchmarks, (b) => b.status === 'pass') && all(own.typeBar, (t) => t.status === 'pass');
    if (!earned) errors.push('ownProject.passed: must be false unless every requirement, benchmark and typeBar item passes and the tests fail on the base and pass on the head');
  }
  let bytes = 0;
  try {
    bytes = serialisedBytes(body);
  } catch {
    errors.push('body: cannot be written as JSON');
  }
  if (bytes > LIMITS.maxBodyBytes) errors.push(`body: is ${bytes} bytes, larger than the limit of ${LIMITS.maxBodyBytes}`);
  return { ok: errors.length === 0, errors };
}
