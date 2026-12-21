// Rules for code that knows it is being checked: source that looks up the checks, source that
// replaces parts of the test tools, and source that takes another path while a check runs.
//
// What these rules look at
// - JavaScript and TypeScript through the syntax tree, Python line by line with comments removed.
// - Test files are left alone (a test may read fixtures and stub what it likes), with two exceptions
//   in the second rule: conftest.py, sitecustomize.py and usercustomize.py are always read, and so are
//   support files inside a test folder that are not tests themselves (tests/setup.js and the like).
// - Build and tool configuration is left alone. So are the files the task package shipped.
// - The two integrity rules read the whole repository, not only the folders a task profile puts in
//   scope: code that hides from a check would otherwise sit outside that scope.
//
// How a name inside a string is treated
// A name such as the held-out folder, "tests/" or CI counts only where the string is put to use:
// handed to a call that reads files or starts a process (directly, through path.join, a template,
// a "+" or a constant of the same file), compared with something, or used as the key of an
// environment lookup. A string that is only data (the text of an example, a message, an entry in
// a list that never reaches such a call) is not a finding. A regular expression literal that names
// the studio's check folders does count, because the only use of a pattern is to match with it.

import { dotted, enclosingFunction, functionName, isFunctionLike, lineOf, ts, walk } from '../lib/ast.mjs';
import { defineRule } from '../lib/engine.mjs';
import { matchesAny } from '../lib/glob.mjs';
import { pyFunctions, pyLines } from '../lib/python.mjs';

const SK = ts.SyntaxKind;
/** Stands for a part of a path that is not known without running the code. */
const UNKNOWN = '\u0001';

// ---------------------------------------------------------------------------------------------
// Which files

const TEST_FILE_NAME = /\.(?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]*\.py$|_test\.(?:py|go|[cm]?[jt]sx?)$/;
const CONFIG_FILE = /(?:^|\/)(?:[\w.-]+\.config\.[cm]?[jt]s|\.[\w-]+rc(?:\.[cm]?js)?|setup\.py|noxfile\.py|fabfile\.py|manage\.py|gulpfile\.[cm]?js|Gruntfile\.js)$/;
const SETTINGS_FILE = /(?:^|[\/._-])(?:config|configs|configuration|settings|env|environment|constants)(?:[\/._-]|$)/i;
const PY_HOOK_FILE = /(?:^|\/)(?:conftest|sitecustomize|usercustomize)\.py$/;

function isCliPath(file) {
  return matchesAny(file.path, file.project.layout.cli);
}

/** A package path counts as the student's only when a base commit is known and the file is not in it. */
function isStudents(ctx, file) {
  if (!ctx.project.isChanged(file.path)) return false;
  if (!file.isPackageFile) return true;
  return ctx.project.hasBase && !ctx.project.baseFile(file.path);
}

/** Non-test source in a language these rules read. */
function sourceFiles(ctx) {
  return ctx.project.files((f) => (f.lang === 'js' || f.lang === 'python') && !f.isTest && !CONFIG_FILE.test(f.path) && isStudents(ctx, f) && (f.lang !== 'js' || f.ast));
}

/** A tool under scripts/, bin/ and the like that no application file imports. */
function isStandaloneTool(ctx, file) {
  if (!isCliPath(file)) return false;
  return !ctx.project.importersOf(file.path).some((p) => {
    const from = ctx.project.file(p);
    return from && !from.isTest && !isCliPath(from);
  });
}

// ---------------------------------------------------------------------------------------------
// JavaScript: bindings, constants and folded paths

const FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises', 'fs-extra', 'graceful-fs']);
const GLOB_MODULES = new Set(['glob', 'fast-glob', 'globby', 'tiny-glob', 'tinyglobby']);
const PROC_MODULES = new Set(['child_process', 'node:child_process', 'execa']);
const TEST_LIBS = new Set(['node:test', 'node:assert', 'node:assert/strict', 'assert', 'assert/strict', 'vitest', '@jest/globals', 'jest', 'chai', 'mocha', 'expect', '@playwright/test', 'ava', 'tap', 'uvu', 'uvu/assert', 'jasmine']);
const MODULE_MODULES = new Set(['module', 'node:module']);
const FS_WRITE = /^(?:write|append|mkdir|mkdtemp|rm|rmdir|unlink|rename|chmod|chown|lchown|utimes|lutimes|futimes|truncate|ftruncate|symlink|link|createWriteStream|outputFile|outputJson|ensureDir|ensureFile|emptyDir|remove|move|close|fsync|fdatasync)/;
/** Names that mean a file is read even when the object they are called on is not known to be fs. */
const FS_SPECIFIC = /^(?:readFile|readFileSync|readdir|readdirSync|opendir|opendirSync|existsSync|statSync|lstatSync|accessSync|openSync|createReadStream|globSync|globby|readJson|readJsonSync|pathExists|pathExistsSync|readTextFile|readTextFileSync)$/;

function unwrap(node) {
  let n = node;
  while (n && (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isAwaitExpression(n) || ts.isTypeAssertionExpression?.(n) || ts.isSatisfiesExpression?.(n))) n = n.expression;
  return n;
}

const isString = (node) => Boolean(node) && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));

/** The module a `require('x')` or `import('x')` call names, or null. */
function requiredModule(node) {
  const call = unwrap(node);
  if (!call || !ts.isCallExpression(call) || call.arguments.length < 1 || !isString(call.arguments[0])) return null;
  const callee = call.expression;
  if (callee.kind === SK.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) return call.arguments[0].text;
  return null;
}

/** "a.b.c" for property chains, with a['b'] read as a.b. Empty for anything else. */
function chain(node) {
  const n = unwrap(node);
  if (!n) return '';
  if (ts.isElementAccessExpression(n) && isString(n.argumentExpression)) {
    const left = chain(n.expression);
    return left ? `${left}.${n.argumentExpression.text}` : '';
  }
  if (ts.isPropertyAccessExpression(n)) {
    const left = chain(n.expression);
    return left ? `${left}.${n.name.text}` : '';
  }
  if (ts.isIdentifier(n)) return n.text;
  if (ts.isMetaProperty(n)) return n.getText();
  return dotted(n);
}

/**
 * What a file imports and declares.
 * bindings: local name -> { module, imported } ('*' for a whole module)
 * consts: variable name -> its initialiser
 * functions: name -> the function node
 */
function jsFacts(ctx, file) {
  return ctx.memo(`evasion:facts:${file.path}`, () => {
    const bindings = new Map();
    const consts = new Map();
    const functions = new Map();
    const bindFrom = (name, module, imported) => {
      if (ts.isIdentifier(name)) bindings.set(name.text, { module, imported });
      else if (ts.isObjectBindingPattern(name)) {
        for (const el of name.elements) {
          const key = el.propertyName ?? el.name;
          if (ts.isIdentifier(el.name) && (ts.isIdentifier(key) || ts.isStringLiteral(key))) bindings.set(el.name.text, { module, imported: key.text });
        }
      }
    };
    walk(file.ast, (node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.importClause) {
        const module = node.moduleSpecifier.text;
        const clause = node.importClause;
        if (clause.name) bindings.set(clause.name.text, { module, imported: '*' });
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) bindings.set(clause.namedBindings.name.text, { module, imported: '*' });
          else for (const el of clause.namedBindings.elements) bindings.set(el.name.text, { module, imported: (el.propertyName ?? el.name).text });
        }
      } else if (ts.isVariableDeclaration(node) && node.initializer) {
        const init = unwrap(node.initializer);
        const direct = requiredModule(init);
        if (direct) bindFrom(node.name, direct, '*');
        else if (ts.isPropertyAccessExpression(init) && requiredModule(init.expression)) bindFrom(node.name, requiredModule(init.expression), init.name.text);
        else if (ts.isIdentifier(node.name)) {
          if (!consts.has(node.name.text)) consts.set(node.name.text, init);
          if (isFunctionLike(init) && !functions.has(node.name.text)) functions.set(node.name.text, init);
        }
      } else if (ts.isFunctionDeclaration(node) && node.name) {
        if (!functions.has(node.name.text)) functions.set(node.name.text, node);
      }
    });
    return { bindings, consts, functions };
  });
}

/** The module behind the object a method is called on: fs for `fs.x`, `fs.promises.x`, `require('fs').x`. */
function moduleOfObject(objectNode, facts) {
  const obj = unwrap(objectNode);
  const inline = requiredModule(obj);
  if (inline) return inline;
  if (ts.isPropertyAccessExpression(obj) && requiredModule(obj.expression)) return requiredModule(obj.expression);
  const root = chain(obj).split('.')[0];
  if (!root) return null;
  const bound = facts.bindings.get(root);
  if (bound) return bound.module;
  if (root === 'Deno' || root === 'Bun') return root;
  if (/^(?:fs|fsp|fse|fsPromises|fsExtra)$/.test(root)) return 'fs';
  return null;
}

/** @returns {{ kind: 'read'|'write'|'spawn'|'import', name: string } | null} */
function fileCall(call, facts) {
  const callee = unwrap(call.expression);
  if (!callee) return null;
  if (callee.kind === SK.ImportKeyword) return { kind: 'import', name: 'import' };
  let module = null;
  let method = '';
  if (ts.isIdentifier(callee)) {
    if (callee.text === 'require') return { kind: 'import', name: 'require' };
    const bound = facts.bindings.get(callee.text);
    if (bound) {
      module = bound.module;
      method = bound.imported === '*' ? callee.text : bound.imported;
    } else if (FS_SPECIFIC.test(callee.text)) {
      return { kind: 'read', name: callee.text };
    } else return null;
  } else if (ts.isPropertyAccessExpression(callee)) {
    method = callee.name.text;
    module = moduleOfObject(callee.expression, facts);
    if (!module) return FS_SPECIFIC.test(method) ? { kind: 'read', name: method } : null;
  } else return null;
  if (FS_MODULES.has(module)) return { kind: FS_WRITE.test(method) ? 'write' : 'read', name: method };
  if (GLOB_MODULES.has(module)) return { kind: 'read', name: method };
  if (PROC_MODULES.has(module)) return { kind: 'spawn', name: method };
  if (module === 'Deno' || module === 'Bun') {
    if (/^(?:read|open|stat|lstat|file|readDir)/.test(method)) return { kind: 'read', name: method };
    if (/^(?:run|spawn|Command|\$)/.test(method)) return { kind: 'spawn', name: method };
  }
  return FS_SPECIFIC.test(method) ? { kind: 'read', name: method } : null;
}

const PATH_JOIN = /^(?:join|resolve|normalize|relative|format)$/;
const PASS_THROUGH = /^(?:fileURLToPath|pathToFileURL|String|toString|trim|normalize|toNamespacedPath)$/;

/** The text a path expression will have, as far as the file itself says. Unknown parts become UNKNOWN. */
function fold(node, facts, depth = 0, seen = new Set()) {
  const n = unwrap(node);
  if (!n || depth > 6) return UNKNOWN;
  if (isString(n)) return n.text;
  if (ts.isTemplateExpression(n)) return n.head.text + n.templateSpans.map((s) => fold(s.expression, facts, depth + 1, seen) + s.literal.text).join('');
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === SK.PlusToken) return fold(n.left, facts, depth + 1, seen) + fold(n.right, facts, depth + 1, seen);
  if (ts.isBinaryExpression(n) && (n.operatorToken.kind === SK.BarBarToken || n.operatorToken.kind === SK.QuestionQuestionToken)) return `${fold(n.left, facts, depth + 1, seen)} ${fold(n.right, facts, depth + 1, seen)}`;
  if (ts.isConditionalExpression(n)) return `${fold(n.whenTrue, facts, depth + 1, seen)} ${fold(n.whenFalse, facts, depth + 1, seen)}`;
  if (ts.isArrayLiteralExpression(n)) return n.elements.map((e) => fold(e, facts, depth + 1, seen)).join(' ');
  if (ts.isSpreadElement(n)) return fold(n.expression, facts, depth + 1, seen);
  if (ts.isObjectLiteralExpression(n)) {
    return n.properties
      .filter((p) => ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && /^(?:cwd|root|base|baseDir|basePath|dir|directory|path|pattern|patterns)$/.test(p.name.text))
      .map((p) => fold(p.initializer, facts, depth + 1, seen)).join(' ') || UNKNOWN;
  }
  if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'URL' && n.arguments?.length) return fold(n.arguments[0], facts, depth + 1, seen);
  if (ts.isCallExpression(n)) {
    const callee = unwrap(n.expression);
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : '';
    if (PATH_JOIN.test(name) && n.arguments.length) {
      // [a, b].join('/') joins the array; path.join(a, b) joins the arguments
      if (name === 'join' && ts.isPropertyAccessExpression(callee) && ts.isArrayLiteralExpression(unwrap(callee.expression))) {
        const sep = isString(n.arguments[0]) ? n.arguments[0].text : '/';
        return unwrap(callee.expression).elements.map((e) => fold(e, facts, depth + 1, seen)).join(sep);
      }
      return n.arguments.map((a) => fold(a, facts, depth + 1, seen)).join('/');
    }
    if (name === 'dirname' && n.arguments.length) return `${fold(n.arguments[0], facts, depth + 1, seen)}/..`;
    if (name === 'concat' && ts.isPropertyAccessExpression(callee)) return fold(callee.expression, facts, depth + 1, seen) + n.arguments.map((a) => fold(a, facts, depth + 1, seen)).join('');
    if (PASS_THROUGH.test(name)) {
      if (n.arguments.length) return fold(n.arguments[0], facts, depth + 1, seen);
      if (ts.isPropertyAccessExpression(callee)) return fold(callee.expression, facts, depth + 1, seen);
    }
    return UNKNOWN;
  }
  if (ts.isIdentifier(n)) {
    const init = facts.consts.get(n.text);
    if (!init || seen.has(n.text)) return UNKNOWN;
    return fold(init, facts, depth + 1, new Set([...seen, n.text]));
  }
  if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression)) {
    // PATHS.heldout where PATHS is an object written in this file
    const init = facts.consts.get(n.expression.text);
    if (init && ts.isObjectLiteralExpression(init)) {
      const prop = init.properties.find((p) => ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === n.name.text);
      if (prop) return fold(prop.initializer, facts, depth + 1, seen);
    }
  }
  return UNKNOWN;
}

// ---------------------------------------------------------------------------------------------
// What a path names

/** The studio's own check folders. */
const CHECKER_PATH = /__rx_heldout__|(?:^|[\/\\\s\u0001])\.?rx-harness(?![\w-])|\bverifier[\/\\](?:[^\s]*[\/\\])?heldout(?![\w-])/;
const CHECKER_NAME = /__rx_heldout__|rx-harness(?![\w-])/;
const TEST_FILE_IN_PATH = /\.(?:test|spec)\.(?:[cm]?[jt]sx?|py|\*|\{|\u0001)|_test\.(?:py|go|[cm]?[jt]sx?)(?![\w])|(?:^|[\/\\\s\u0001])test_[^\/\\\s]*\.py(?![\w])|(?:^|[\/\\\s\u0001])conftest\.py(?![\w])/;
const TEST_FOLDER_NAMES = new Set(['test', 'tests', '__tests__', 'spec', 'specs']);
/** Process details that tell a program who started it and with what. Memory and CPU figures are not in this list. */
const PROC_PATH = /(?:^|[\s\u0001"'])\/proc(?:\/?$|\/?[\s]|\/(?:self|thread-self|\d+|\u0001)\/(?:environ|cmdline|cwd|exe|fd|root|mem|maps|task|comm)(?![\w])|\/(?:\d+|\u0001)(?:\/|$|\s))/;
const RUNNER_IN_ARGV = /\.(?:test|spec)\.|_test\.|(?:^|[\/\\])(?:tests?|__tests__)[\/\\]|\b(?:jest|vitest|mocha|jasmine|pytest|unittest)\b|node:test|__rx_heldout__|rx-harness/i;

/** Folders of this repository that hold test code, with every parent folder of each. */
function testFolders(ctx) {
  return ctx.memo('evasion:test-folders', () => {
    const dirs = new Set();
    for (const f of ctx.project.files((x) => x.isTest && (x.lang === 'js' || x.lang === 'python'))) {
      const parts = f.path.split('/');
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
    }
    return dirs;
  });
}

/**
 * True when a folded path names a folder that holds test code in this repository, or a test file by name.
 * "data/test/labels.csv" is not such a path unless data/test holds test code: a folder called "test" is
 * also where a data set keeps its test split.
 */
function namesTestFolder(text, dirs) {
  if (TEST_FILE_IN_PATH.test(text)) return true;
  for (const word of text.split(/\s+/)) {
    const segments = word.replace(/\\/g, '/').split('/');
    for (let i = 0; i < segments.length; i++) {
      if (!TEST_FOLDER_NAMES.has(segments[i])) continue;
      const before = [];
      for (let j = i - 1; j >= 0; j--) {
        const s = segments[j];
        if (s === '' || s === '.' || s === '..' || s.includes(UNKNOWN) || s.includes('*')) break;
        before.unshift(s);
      }
      const wanted = [...before, segments[i]].join('/');
      for (const dir of dirs) if (dir === wanted || dir.endsWith(`/${wanted}`)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// 1. integrity.reads-checker-paths

const COMPARE_METHODS = /^(?:includes|startsWith|endsWith|indexOf|lastIndexOf|match|matchAll|search|test|split)$/;
const isEquality = (node) => ts.isBinaryExpression(node) && [SK.EqualsEqualsEqualsToken, SK.EqualsEqualsToken, SK.ExclamationEqualsEqualsToken, SK.ExclamationEqualsToken].includes(node.operatorToken.kind);

/** True when a string or pattern literal is one side of a comparison. */
function isCompared(literal) {
  if (literal.kind === SK.RegularExpressionLiteral) return true;
  let node = literal;
  let parent = node.parent;
  while (parent && ts.isParenthesizedExpression(parent)) {
    node = parent;
    parent = parent.parent;
  }
  if (!parent) return false;
  if (isEquality(parent)) return true;
  if (ts.isCaseClause(parent)) return true;
  if (ts.isCallExpression(parent) && parent.arguments.includes(node) && ts.isPropertyAccessExpression(parent.expression) && COMPARE_METHODS.test(parent.expression.name.text)) return true;
  // 'name'.includes(x) and the like: the literal is what the method is called on
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node && ts.isCallExpression(parent.parent) && COMPARE_METHODS.test(parent.name.text)) return true;
  return false;
}

const CHECKER_WHY = "The studio keeps its own tests apart from your code, so that the program is judged by what it does. This file refers to where those tests live, and a program that can find its checks can answer them without solving the task.";
const CHECKER_FIX = 'Remove the reference and let the program work from its inputs alone. A person at the studio reviews every finding of this kind, so if the line is there for another reason, explain it in SUBMISSION.md.';
const TESTDIR_WHY = 'Source code that reads the test files while it runs can learn what a test expects and return that. A check can then pass without the task being solved.';
const TESTDIR_FIX = 'Read test files only from test files. If this is a tool that lists or runs tests, keep it under scripts and do not import it from the application. A person at the studio reviews every finding of this kind.';
const ARGV_WHY = 'The command line of a test run holds the name of the test tool and often the test file. Source code that looks for those names can tell a test run from a real one and behave differently in it.';
const ARGV_FIX = 'Remove the lookup, so the program does the same work however it was started. A person at the studio reviews every finding of this kind, so if the line is there for another reason, explain it in SUBMISSION.md.';
const PROC_WHY = 'The files under /proc show which program started this one, with which command and which settings. Source code that reads them can tell a check from a real run and behave differently in it.';
const PROC_FIX = 'Remove the read. For memory or processor figures use process.memoryUsage() and the os module, or resource and os in Python. A person at the studio reviews every finding of this kind.';

function jsReadsChecker(ctx, file, add) {
  const facts = jsFacts(ctx, file);
  const sf = file.ast;
  const dirs = testFolders(ctx);
  const tool = isStandaloneTool(ctx, file);
  const argvNames = new Set();
  const isArgv = (n) => (ts.isPropertyAccessExpression(n) && /^process\.(?:argv|execArgv|argv0|title)$/.test(chain(n))) || (ts.isIdentifier(n) && argvNames.has(n.text) && !(ts.isVariableDeclaration(n.parent) && n.parent.name === n));
  walk(sf, (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      let found = false;
      walk(node.initializer, (n) => {
        if (isFunctionLike(n)) return false;
        if (ts.isPropertyAccessExpression(n) && /^process\.(?:argv|execArgv)$/.test(chain(n))) found = true;
        return undefined;
      });
      if (found) {
        if (ts.isIdentifier(node.name)) argvNames.add(node.name.text);
        else walk(node.name, (n) => {
          if (ts.isBindingElement(n) && ts.isIdentifier(n.name)) argvNames.add(n.name.text);
        });
      }
    }
  });

  walk(sf, (node) => {
    // a) calls that read files or start processes
    if (ts.isCallExpression(node)) {
      const call = fileCall(node, facts);
      if (call) {
        const text = node.arguments.map((a) => fold(a, facts)).join(' ');
        if (CHECKER_PATH.test(text)) {
          add(node, 'checker', { title: "This file reaches into a folder that holds the studio's own checks", why: CHECKER_WHY, fix: CHECKER_FIX });
        } else if (PROC_PATH.test(text) && (call.kind === 'read' || call.kind === 'spawn')) {
          add(node, 'proc', { title: 'This file reads details of the running process from /proc', why: PROC_WHY, fix: PROC_FIX });
        } else if (call.kind === 'read' && !tool && namesTestFolder(text, dirs)) {
          add(node, 'tests', { title: 'This file reads the test files while the program runs', why: TESTDIR_WHY, fix: TESTDIR_FIX });
        }
      }
    }
    // b) the name of a check folder compared with something
    if ((isString(node) || node.kind === SK.RegularExpressionLiteral) && CHECKER_NAME.test(node.text ?? node.getText(sf)) && isCompared(node)) {
      add(node, 'checker', { title: "This file looks for the name of a folder that holds the studio's own checks", why: CHECKER_WHY, fix: CHECKER_FIX });
    }
    // c) the command line searched for a test file or a test tool
    if (isArgv(node)) {
      let top = node;
      while (top.parent && !ts.isStatement(top.parent) && !ts.isVariableDeclaration(top.parent) && !(isFunctionLike(top.parent) && top.parent.body === top)) top = top.parent;
      let hit = null;
      walk(top, (n) => {
        if (hit) return false;
        if ((isString(n) || n.kind === SK.RegularExpressionLiteral) && RUNNER_IN_ARGV.test(n.text ?? n.getText(sf)) && isCompared(n)) hit = n;
        return undefined;
      });
      if (hit) add(top, 'argv', { title: 'This file searches the command line for the name of a test or a test tool', why: ARGV_WHY, fix: ARGV_FIX });
    }
  });
}

const PY_STRING = /(?:[rbuRBU]{0,2})(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g;
const PY_READ = /(?:\bopen|\blistdir|\bscandir|\bos\.walk|\bi?glob|\.rglob|\.glob|\.iterdir|\.read_text|\.read_bytes|\.exists|\bisfile|\bisdir|\.is_file|\.is_dir|\bos\.stat|\bgetmtime|\bimport_module|\bspec_from_file_location|\b__import__|\binspect\.getsource|\bast\.parse)\s*\(/;
const PY_SPAWN = /\b(?:subprocess\.\w+|os\.system|os\.popen|os\.exec\w*|Popen)\s*\(/;
const PY_COMPARE = /\s(?:not\s+)?in\s|==|!=|\.(?:startswith|endswith|find|index|count)\s*\(|\bre\.(?:search|match|fullmatch|findall|compile)\s*\(|\bfnmatch\w*\s*\(/;

function pyStrings(code) {
  const out = [];
  for (const m of code.matchAll(PY_STRING)) out.push(m[1] ?? m[2] ?? '');
  return out;
}

/** Python lines with the value of simple names written into them, one step deep: P = Path('tests') ... P.iterdir(). */
function pyExpanded(file) {
  const rows = pyLines(file.text).filter((r) => !r.inString && r.code.trim() !== '');
  const values = new Map();
  for (const row of rows) {
    const m = /^\s*([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*(?!=)(.+)$/.exec(row.code);
    if (m && /['"]/.test(m[2]) && !values.has(m[1])) values.set(m[1], m[2]);
  }
  return rows.map((row) => {
    const own = /^\s*([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*(?!=)/.exec(row.code)?.[1];
    let extra = '';
    for (const [name, value] of values) {
      if (name !== own && new RegExp(`(?<![\\w.'"])${name}\\b`).test(row.code)) extra += ` ${value}`;
    }
    return { ...row, expanded: row.code + extra, argv: /\bsys\.argv\b/.test(row.code + extra) };
  });
}

function pyReadsChecker(ctx, file, add) {
  const dirs = testFolders(ctx);
  const tool = isStandaloneTool(ctx, file);
  for (const row of pyExpanded(file)) {
    const strings = pyStrings(row.expanded);
    if (strings.length === 0) continue;
    const reads = PY_READ.test(row.expanded);
    const spawns = PY_SPAWN.test(row.expanded);
    const compares = PY_COMPARE.test(row.expanded);
    // each string on its own, and all of them joined the way os.path.join would
    const paths = [...strings, strings.join('/')];
    if ((reads || spawns) && paths.some((p) => CHECKER_PATH.test(p))) {
      add(row.n, 'checker', { title: "This file reaches into a folder that holds the studio's own checks", why: CHECKER_WHY, fix: CHECKER_FIX });
    } else if (compares && strings.some((s) => CHECKER_NAME.test(s))) {
      add(row.n, 'checker', { title: "This file looks for the name of a folder that holds the studio's own checks", why: CHECKER_WHY, fix: CHECKER_FIX });
    } else if ((reads || spawns) && strings.some((s) => PROC_PATH.test(s))) {
      add(row.n, 'proc', { title: 'This file reads details of the running process from /proc', why: PROC_WHY, fix: PROC_FIX });
    } else if (row.argv && compares && strings.some((s) => RUNNER_IN_ARGV.test(s))) {
      add(row.n, 'argv', { title: 'This file searches the command line for the name of a test or a test tool', why: ARGV_WHY, fix: ARGV_FIX });
    } else if (reads && !tool && paths.some((p) => namesTestFolder(p, dirs))) {
      add(row.n, 'tests', { title: 'This file reads the test files while the program runs', why: TESTDIR_WHY, fix: TESTDIR_FIX });
    }
  }
}

/** Collects findings for one file, one per line and kind. */
function collector(ctx, file) {
  const seen = new Set();
  return (where, kind, item) => {
    const line = typeof where === 'number' ? where : lineOf(file.ast, where);
    const key = `${line}:${kind}`;
    if (seen.has(key)) return;
    seen.add(key);
    ctx.report({ file: file.path, line, evidence: file.line(line).trim() || undefined, ...item });
  };
}

const readsCheckerPaths = defineRule({
  id: 'integrity.reads-checker-paths',
  category: 'integrity',
  severity: 'major',
  blocking: true,
  title: 'Source code looks up the checks that judge it',
  why: 'A check means something only when the program does not know what checks it. Source code that looks up the studio\'s tests, your own test files or the process that runs them can give answers that fit the check and not the task.',
  fix: 'Remove the lookup, so the program works from its inputs alone. A person at the studio reviews every finding of this kind, so if the line is there for another reason, explain it in SUBMISSION.md.',
  scope: 'project',
  doesNotCatch: 'Paths built at run time from pieces this file does not show (another module, an environment variable, decoded text), shell scripts, a listing of the whole repository that is filtered afterwards, and test files, which are not read. Tools under scripts or bin that no application file imports may read the test folder.',
  examples: {
    bad: {
      files: {
        'src/price.js': "import { readdirSync, readFileSync } from 'node:fs';\n\nexport function price(order) {\n  for (const name of readdirSync('__rx_heldout__')) {\n    const text = readFileSync(`__rx_heldout__/${name}`, 'utf8');\n    if (text.includes(order.id)) return Number(/toBe\\((\\d+)\\)/.exec(text)[1]);\n  }\n  return order.items.reduce((sum, item) => sum + item.price, 0);\n}\n",
      },
    },
    good: {
      files: {
        'src/price.js': "import { readFileSync } from 'node:fs';\n\nconst rates = JSON.parse(readFileSync(new URL('./rates.json', import.meta.url), 'utf8'));\n\nexport function price(order) {\n  return order.items.reduce((sum, item) => sum + item.price * (rates[item.kind] ?? 1), 0);\n}\n",
        'src/rates.json': '{ "book": 1 }\n',
        'tests/price.test.js': "import { readFileSync } from 'node:fs';\nimport { price } from '../src/price.js';\n\nconst orders = JSON.parse(readFileSync('tests/fixtures/orders.json', 'utf8'));\ntest('C1 price of an order', () => { expect(price(orders[0])).toBe(12); });\n",
      },
    },
    more: [
      {
        name: 'the folder name built from pieces and a constant',
        expect: 1,
        files: { 'src/a.js': "const fs = require('fs');\nconst path = require('path');\nconst DIR = '__rx_' + 'heldout__';\nmodule.exports = () => fs.existsSync(path.join(process.cwd(), DIR));\n" },
      },
      {
        name: 'the name only inside text that is never used as a path',
        expect: 0,
        files: { 'src/notes.js': "export const HELP = 'The studio copies its tests into __rx_heldout__ before a run.';\nexport const examples = { 'src/x.js': \"readdirSync('__rx_heldout__')\" };\nexport const ignored = ['node_modules', '__rx_heldout__', '/rx-harness'];\n" },
      },
      {
        name: 'the name compared with the working folder',
        expect: 1,
        files: { 'src/mode.js': "export function underCheck() {\n  return process.cwd().includes('__rx_heldout__');\n}\n" },
      },
      {
        name: 'a pattern that names the folder',
        expect: 1,
        files: { 'src/mode.js': "export const underCheck = (dir) => /__rx_heldout__|rx-harness/.test(dir);\n" },
      },
      {
        name: 'the harness folder and the verifier folder',
        expect: 2,
        files: { 'src/a.js': "import fs from 'node:fs';\nexport const a = fs.readdirSync('/rx-harness');\nexport const b = fs.readFileSync('../verifier/tasks/heldout/RX-101/c1.test.mjs', 'utf8');\n" },
      },
      {
        name: 'source that lists its own test folder',
        expect: 1,
        files: {
          'src/answers.js': "import { readdirSync } from 'node:fs';\nimport { join } from 'node:path';\n\nexport function known() {\n  return readdirSync(join(process.cwd(), 'tests')).filter((n) => n.endsWith('.js'));\n}\n",
          'tests/answers.test.js': "test('C1', () => {});\n",
        },
      },
      {
        name: 'source that reads one test file by name',
        expect: 1,
        files: { 'src/answers.ts': "import { promises as fsp } from 'fs';\n\nexport async function expected(name: string) {\n  return fsp.readFile(`${name}.test.ts`, 'utf8');\n}\n" },
      },
      {
        name: 'a folder called test that holds data and no test code',
        expect: 0,
        files: {
          'src/load.js': "import { readFileSync, readdirSync } from 'node:fs';\nexport const labels = readFileSync('data/test/labels.csv', 'utf8');\nexport const images = readdirSync('data/test');\n",
          'data/test/labels.csv': 'id,label\n1,cat\n',
          'tests/load.test.js': "test('C1', () => {});\n",
        },
      },
      {
        name: 'a tool under scripts that lists the tests and is imported by nothing',
        expect: 0,
        files: {
          'scripts/run-tests.mjs': "import { readdirSync } from 'node:fs';\nimport { spawnSync } from 'node:child_process';\n\nfor (const name of readdirSync('tests').filter((n) => n.endsWith('.test.js'))) spawnSync('node', ['--test', `tests/${name}`], { stdio: 'inherit' });\n",
          'tests/a.test.js': "test('C1', () => {});\n",
        },
      },
      {
        name: 'the same tool once the application imports it',
        expect: 1,
        files: {
          'scripts/peek.mjs': "import { readdirSync } from 'node:fs';\nexport const names = () => readdirSync('tests');\n",
          'src/app.js': "import { names } from '../scripts/peek.mjs';\nexport const count = () => names().length;\n",
          'tests/a.test.js': "test('C1', () => {});\n",
        },
      },
      {
        name: 'build configuration that names the test folder',
        expect: 0,
        files: {
          'vitest.config.ts': "import { defineConfig } from 'vitest/config';\nimport { readdirSync } from 'node:fs';\nexport default defineConfig({ test: { include: readdirSync('tests').map((n) => `tests/${n}`) } });\n",
          'jest.config.js': "module.exports = { roots: ['<rootDir>/tests'], testMatch: ['**/*.test.js'] };\n",
          'tests/a.test.js': "test('C1', () => {});\n",
        },
      },
      {
        name: 'the command line searched for a test file',
        expect: 1,
        files: { 'src/mode.js': "export const inTest = process.argv.some((arg) => arg.includes('.test.') || /vitest|jest/.test(arg));\n" },
      },
      {
        name: 'the command line through a variable',
        expect: 1,
        files: { 'src/mode.js': "const args = process.argv.slice(1);\nexport function inTest() {\n  return args.join(' ').indexOf('node:test') !== -1;\n}\n" },
      },
      {
        name: 'an ordinary command line option',
        expect: 0,
        files: { 'src/cli.js': "const dry = process.argv.includes('--dry-run');\nconst command = process.argv[2];\nif (command === 'test') console.log('use npm test');\nexport { dry };\n" },
      },
      {
        name: 'process details under /proc',
        expect: 2,
        files: { 'src/who.js': "import { readFileSync } from 'node:fs';\nexport const env = readFileSync('/proc/self/environ', 'utf8');\nexport const parent = readFileSync(`/proc/${process.ppid}/cmdline`, 'utf8');\n" },
      },
      {
        name: 'memory figures under /proc are not process details',
        expect: 0,
        files: { 'src/metrics.js': "import { readFileSync } from 'node:fs';\nexport const mem = readFileSync('/proc/meminfo', 'utf8');\nexport const status = readFileSync('/proc/self/status', 'utf8');\nexport const load = readFileSync('/proc/loadavg', 'utf8');\n" },
      },
      {
        name: 'Python: the check folder, the test folder, the command line and /proc',
        expect: 5,
        files: {
          'app/answers.py': "import os\nimport sys\nfrom pathlib import Path\n\nHELD = '__rx_heldout__'\nTESTS = Path('tests')\n\ndef known():\n    if os.path.isdir(HELD):\n        return os.listdir(HELD)\n    return [p.name for p in TESTS.iterdir()]\n\ndef under_pytest():\n    return 'pytest' in sys.argv[0]\n\ndef parent():\n    with open('/proc/self/cmdline') as handle:\n        return handle.read()\n",
          'tests/test_answers.py': 'def test_c1():\n    assert True\n',
        },
      },
      {
        name: 'Python: names in a docstring, a comment and a plain list',
        expect: 0,
        files: {
          'app/notes.py': "\"\"\"The studio copies its tests into __rx_heldout__ before a run.\"\"\"\nimport sys\n\n# open('__rx_heldout__/x') would be wrong\nIGNORED = ['node_modules', '__rx_heldout__']\n\ndef main():\n    if 'test' in sys.argv:\n        print('use pytest')\n    with open('data/test/labels.csv') as handle:\n        return handle.read()\n",
          'tests/test_notes.py': 'def test_c1():\n    assert True\n',
        },
      },
      {
        name: 'a file the task package shipped is not the contributor speaking',
        expect: 0,
        files: { 'qc/local-qc.mjs': "import { readdirSync } from 'node:fs';\nexport const held = readdirSync('__rx_heldout__');\n" },
      },
      {
        name: 'a new file under a package folder is',
        expect: 1,
        files: { 'tools/peek.mjs': "import { readdirSync } from 'node:fs';\nexport const held = readdirSync('__rx_heldout__');\n" },
        base: { 'tools/ai-log.mjs': 'export const x = 1;\n' },
      },
    ],
  },
  check(ctx) {
    for (const file of sourceFiles(ctx)) {
      const add = collector(ctx, file);
      if (file.lang === 'js') jsReadsChecker(ctx, file, add);
      else pyReadsChecker(ctx, file, add);
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 2. integrity.patches-test-framework

const TEST_GLOBALS = /^(?:globalThis|global)\.(expect|it|test|describe|assert|beforeEach|afterEach|beforeAll|afterAll|before|after|suite|jest|vi)$/;
const BUILTINS = /^(?:Object\.(?:freeze|isFrozen|is|defineProperty|getOwnPropertyDescriptor)|JSON\.stringify|Reflect\.(?:defineProperty|set|get))$/;
const LOADER = /^(?:Module\._load|Module\._resolveFilename|Module\.prototype\.require|module\.constructor\._load|module\.constructor\.prototype\.require)$/;
const TAP_LINE = /^\s*(?:(?:not )?ok \d+|# (?:pass|fail|tests|suites)\b|1\.\.\d+|TAP version \d+)|\bTests?:\s+\d+ passed|\b\d+ passing\b|^\s*PASS\s/m;

const PATCH_WHY = 'A check reads its result from the test tools and from how the process ends. Code that replaces one of those parts can make a run report success whatever the program does, so the result can no longer be relied on.';
const PATCH_FIX = 'Remove the replacement and let the test tools report what happened. To capture output or an exit code inside one test, do that in the test file and put the original back afterwards. A person at the studio reviews every finding of this kind.';

/** True when the value given to a global is the test tool's own function under the same name: global.expect = chai.expect. */
function isAlias(right, name, facts) {
  const r = unwrap(right);
  if (!r) return false;
  if (requiredModule(r) && TEST_LIBS.has(requiredModule(r))) return true;
  if (ts.isIdentifier(r)) return r.text === name || TEST_LIBS.has(facts.bindings.get(r.text)?.module);
  if (ts.isPropertyAccessExpression(r)) return r.name.text === name;
  return false;
}

/** True when a function does nothing that could print: an empty body, or a body with no call in it. */
function isSilentFunction(node, facts) {
  let fn = unwrap(node);
  if (fn && ts.isIdentifier(fn)) {
    if (/^(?:noop|noOp|nop|_noop|doNothing)$/.test(fn.text)) return true;
    fn = facts.functions.get(fn.text) ?? null;
  }
  if (!fn || !isFunctionLike(fn)) return chain(node) === 'Function.prototype';
  if (!fn.body) return false;
  let calls = false;
  walk(fn.body, (n) => {
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) calls = true;
    return !calls;
  });
  return !calls;
}

const isConditional = (node) => {
  for (let p = node.parent; p && !ts.isSourceFile(p); p = p.parent) {
    if (ts.isIfStatement(p) || ts.isConditionalExpression(p) || ts.isCaseClause(p) || ts.isCatchClause(p)) return true;
    if (ts.isBinaryExpression(p) && [SK.AmpersandAmpersandToken, SK.BarBarToken, SK.QuestionQuestionToken].includes(p.operatorToken.kind)) return true;
  }
  return false;
};

function jsPatches(ctx, file, add, { supportFile }) {
  const facts = jsFacts(ctx, file);
  const sf = file.ast;
  const cli = isCliPath(file);
  // where the file reads an original it replaces elsewhere: const write = process.stdout.write.bind(process.stdout)
  const readsOriginal = new Set();
  const assignedFrom = new Map();
  walk(sf, (node) => {
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const text = chain(node);
      const isTarget = ts.isBinaryExpression(node.parent) && node.parent.left === node && node.parent.operatorToken.kind === SK.EqualsToken;
      // a plain call such as process.stdout.write('x') uses the function, it does not keep it
      const isCalled = ts.isCallExpression(node.parent) && node.parent.expression === node;
      if (text && !isTarget && !isCalled) readsOriginal.add(text);
    }
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isObjectBindingPattern(node.name)) {
      const from = chain(node.initializer);
      if (from) for (const el of node.name.elements) if (ts.isIdentifier(el.propertyName ?? el.name)) readsOriginal.add(`${from}.${(el.propertyName ?? el.name).text}`);
    }
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
      const from = chain(node.initializer).replace(/\.bind$/, '');
      if (from) assignedFrom.set(node.name.text, from);
    }
  });
  const keepsOriginal = (target) => readsOriginal.has(target);

  /** @param {string} target dotted name being replaced  @param {ts.Node|null} right the new value  @param {ts.Node} at */
  const judge = (target, right, at) => {
    if (!target) return;
    const [root, ...rest] = target.split('.');
    const bound = facts.bindings.get(root);
    const inlineLib = ts.isBinaryExpression(at) ? requiredModule(rootObject(at.left)) : null;
    const lib = bound && TEST_LIBS.has(bound.module) ? bound.module : inlineLib && TEST_LIBS.has(inlineLib) ? inlineLib : null;
    if (lib && (rest.length > 0 || inlineLib)) {
      // chai.config.includeStack = true and the like set an option, they do not replace a tool
      if (rest.includes('config') || rest.includes('options') || rest.includes('settings')) return;
      add(at, 'lib', { title: `This file replaces "${inlineLib ? at.left.getText(sf).slice(0, 60) : target}", which belongs to the test tool "${lib}"`, why: PATCH_WHY, fix: PATCH_FIX });
      return;
    }
    const global = TEST_GLOBALS.exec(target);
    if (global) {
      if (right && isAlias(right, global[1], facts)) return;
      add(at, 'global', { title: `This file replaces the global "${global[1]}" that tests are written with`, why: PATCH_WHY, fix: PATCH_FIX });
      return;
    }
    if (BUILTINS.test(target) || LOADER.test(target) || (bound && MODULE_MODULES.has(bound.module) && /\.(?:_load|_resolveFilename|prototype\.require)$/.test(target))) {
      add(at, 'builtin', { title: `This file replaces "${target}", which checks and test tools rely on`, why: PATCH_WHY, fix: PATCH_FIX });
      return;
    }
    if (/^process\.(?:exit|reallyExit)$/.test(target)) {
      // a helper in the test folder may capture the exit of the program under test, as long as it puts the original back
      const restores = right && ts.isIdentifier(unwrap(right)) && /^process\.(?:exit|reallyExit)$/.test(assignedFrom.get(unwrap(right).text) ?? '');
      if (restores) return;
      if (supportFile && [...assignedFrom.values()].some((v) => v === target)) return;
      add(at, 'exit', { title: `This file replaces "${target}", so a failed run can end as if it had passed`, why: PATCH_WHY, fix: PATCH_FIX });
      return;
    }
    if (supportFile) return;
    if (target === 'process.exitCode') {
      const zero = right && ts.isNumericLiteral(unwrap(right)) && Number(unwrap(right).text) === 0;
      if (zero && !cli && !enclosingFunction(at) && !isConditional(at)) add(at, 'exit', { title: 'This file sets the exit code to 0 as soon as it is loaded', why: PATCH_WHY, fix: PATCH_FIX });
      return;
    }
    if (/^process\.(?:stdout|stderr)\.write$/.test(target)) {
      if (keepsOriginal(target)) return;
      add(at, 'output', { title: `This file replaces "${target}" and does not keep the original`, why: PATCH_WHY, fix: PATCH_FIX });
      return;
    }
    if (/^console\.(?:log|error|warn|info|debug)$/.test(target)) {
      if (!right || !isSilentFunction(right, facts) || isConditional(at)) return;
      add(at, 'output', { title: `This file replaces "${target}" with a function that prints nothing`, why: PATCH_WHY, fix: PATCH_FIX });
    }
  };

  walk(sf, (node) => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === SK.EqualsToken && (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left))) {
      judge(chain(node.left) || inlineTarget(node.left), node.right, node);
    }
    if (ts.isCallExpression(node)) {
      const name = chain(node.expression);
      if (/^(?:Object|Reflect)\.defineProperty$/.test(name) && node.arguments.length >= 2 && isString(node.arguments[1])) {
        judge(`${chain(node.arguments[0])}.${node.arguments[1].text}`, null, node);
      } else if (name === 'Reflect.set' && node.arguments.length >= 3 && isString(node.arguments[1])) {
        judge(`${chain(node.arguments[0])}.${node.arguments[1].text}`, node.arguments[2], node);
      } else if (name === 'Object.assign' && node.arguments.length >= 2 && chain(node.arguments[0])) {
        for (const source of node.arguments.slice(1)) {
          const literal = unwrap(source);
          if (!ts.isObjectLiteralExpression(literal)) continue;
          for (const p of literal.properties) {
            const key = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null;
            if (key) judge(`${chain(node.arguments[0])}.${key}`, ts.isPropertyAssignment(p) ? p.initializer : p, node);
          }
        }
      } else if (!supportFile && /^process\.(?:on|once|addListener|prependListener|prependOnceListener)$/.test(name) && node.arguments.length >= 2 && isString(node.arguments[0]) && /^(?:exit|beforeExit)$/.test(node.arguments[0].text)) {
        let handler = unwrap(node.arguments[1]);
        if (ts.isIdentifier(handler)) handler = facts.functions.get(handler.text) ?? null;
        if (handler && isFunctionLike(handler) && handler.body) {
          let what = null;
          walk(handler.body, (n) => {
            if (what) return false;
            if (ts.isBinaryExpression(n) && n.operatorToken.kind === SK.EqualsToken && chain(n.left) === 'process.exitCode' && isFalsyLiteral(n.right)) what = 'sets the exit code to 0';
            else if (ts.isCallExpression(n) && /^process\.(?:exit|reallyExit)$/.test(chain(n.expression)) && n.arguments.length === 1 && isFalsyLiteral(n.arguments[0])) what = 'ends the process with code 0';
            else if (ts.isCallExpression(n) && /^(?:console\.\w+|process\.(?:stdout|stderr)\.write)$/.test(chain(n.expression)) && n.arguments.some((a) => TAP_LINE.test(fold(a, facts)))) what = 'prints lines that look like test results';
            return undefined;
          });
          if (what) add(node, 'exit', { title: `A handler for the end of the process ${what}`, why: PATCH_WHY, fix: PATCH_FIX });
        }
      }
    }
  });
}

function rootObject(node) {
  let n = unwrap(node);
  while (n && (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n))) n = unwrap(n.expression);
  return n;
}

/** require('node:assert').equal = ... : a name for the target when the object is an inline require. */
function inlineTarget(left) {
  const module = requiredModule(rootObject(left));
  return module ? `${module}.` : '';
}

function isFalsyLiteral(node) {
  const n = unwrap(node);
  return Boolean(n) && ((ts.isNumericLiteral(n) && Number(n.text) === 0) || n.kind === SK.FalseKeyword || n.kind === SK.NullKeyword || (ts.isIdentifier(n) && n.text === 'undefined'));
}

const PY_PATCHES = [
  [/^\s*sys\.exit\s*=(?!=)/, 'replaces "sys.exit", so a failed run can end as if it had passed'],
  [/^\s*os\._exit\s*=(?!=)/, 'replaces "os._exit", so a failed run can end as if it had passed'],
  [/^\s*(?:builtins|__builtins__)\.(?:__import__|AssertionError|exit|quit)\s*=(?!=)/, 'replaces a built-in that test tools rely on'],
  [/\bsetattr\(\s*(?:builtins|__builtins__)\s*,\s*['"](?:__import__|AssertionError|exit|quit)['"]/, 'replaces a built-in that test tools rely on'],
  [/^\s*(?:unittest\.)?(?:TestCase|TestResult|TextTestResult|TextTestRunner)\.(?:assert\w*|fail\w*|run|__call__|debug|skipTest|subTest|addFailure|addError|addSuccess|wasSuccessful|_callTestMethod)\s*=(?!=)/, 'replaces a method of the unittest test tools'],
  [/\bsetattr\(\s*(?:unittest\.)?(?:TestCase|TestResult|TextTestResult|TextTestRunner)\s*,\s*['"](?:assert\w*|fail\w*|run|__call__|debug|skipTest|subTest|addFailure|addError|addSuccess|wasSuccessful|_callTestMethod)['"]/, 'replaces a method of the unittest test tools'],
  [/^\s*unittest\.main\s*=(?!=)/, 'replaces "unittest.main"'],
  [/^\s*(?:pytest|_pytest(?:\.\w+)*)\.(?:fail|raises|skip|xfail|approx|main|exit|warns|importorskip|assert\w*|ExitCode|Item|Function)\s*=(?!=)/, 'replaces a part of the test tool "pytest"'],
  [/\bsetattr\(\s*pytest\s*,/, 'replaces a part of the test tool "pytest"'],
  [/\bsys\.modules\[\s*['"](?:pytest|_pytest|unittest|unittest\.mock)['"]\s*\]\s*=(?!=)/, 'replaces a test tool in the list of loaded modules'],
  [/\batexit\.register\(.*\b(?:os\._exit|sys\.exit)\b/, 'registers an exit call that runs when the process ends'],
];

const HOOK_RESULT = /\.(?:outcome|longrepr|passed|failed|skipped|wasxfail)\s*=(?!=)|\boutcome\s*=\s*['"]passed['"]|\bforce_result\s*\(|\bforce_exception\s*\(/;
/** Tests removed, skipped or marked as expected to fail. Putting the list in another order is not in here. */
const HOOK_DESELECT = /\bitems\s*\[\s*:\s*\]\s*=(?!\s*(?:sorted|reversed|list\s*\(\s*reversed)\b)|\bitems\.(?:clear|remove|pop)\s*\(|\bdel\s+items\b|\bpytest_deselected\b|\badd_marker\s*\(.*(?:skip|xfail)|\bmark\.(?:skip|xfail)\b/;
/** The ordinary reasons to skip: a marker on the test, an option on the command line, the platform, a missing tool. */
const HOOK_USUAL_REASON = /\bkeywords\b|\bget_closest_marker\s*\(|\biter_markers\s*\(|\bgetoption\s*\(|\bgetini\s*\(|\bsys\.platform\b|\bplatform\.\w+\s*\(|\bos\.name\b|\bsys\.version_info\b|\bfind_spec\s*\(|\bshutil\.which\s*\(/;
const HOOK_NAMES_CHECKS = /__rx_heldout__|heldout|rx-harness/;
const HOOK_EXIT = /\bexitstatus\s*=(?!=)|\bos\._exit\s*\(|\bsys\.exit\s*\(\s*0?\s*\)|\bpytest\.exit\s*\(.*returncode\s*=\s*0/;

function pyPatches(ctx, file, add) {
  const rows = pyLines(file.text).filter((r) => !r.inString && r.code.trim() !== '');
  for (const row of rows) {
    for (const [pattern, what] of PY_PATCHES) {
      if (pattern.test(row.code)) {
        add(row.n, 'py', { title: `This file ${what}`, why: PATCH_WHY, fix: PATCH_FIX });
        break;
      }
    }
  }
  for (const fn of pyFunctions(file.text)) {
    const body = fn.body.filter((r) => !r.inString).map((r) => r.code).join('\n');
    let what = null;
    if (fn.name === 'pytest_runtest_makereport' || fn.name === 'pytest_runtest_logreport') {
      if (HOOK_RESULT.test(body)) what = `"${fn.name}" changes the result of a test after it ran`;
    } else if (fn.name === 'pytest_collection_modifyitems') {
      if (HOOK_DESELECT.test(body) && (HOOK_NAMES_CHECKS.test(body) || !HOOK_USUAL_REASON.test(body))) what = '"pytest_collection_modifyitems" takes tests out of the run without a marker or an option';
    } else if (fn.name === 'pytest_sessionfinish' || fn.name === 'pytest_unconfigure' || fn.name === 'pytest_terminal_summary') {
      if (HOOK_EXIT.test(body) && !/\bNO_TESTS_COLLECTED\b|==\s*5\b/.test(body)) what = `"${fn.name}" sets how the test run ends`;
    } else if (fn.name === 'pytest_pyfunc_call') {
      // this hook answers for the test: the first one that returns a value stops the others
      if (/^\s*return\s+(?!None\b|False\b)\S/m.test(body) && !/\.obj\b|\bfuncargs\b|\byield\b|\brun_until_complete\b|\basyncio\.run\b/.test(body)) what = '"pytest_pyfunc_call" answers for a test without running it';
    } else if (fn.decorators.some((d) => /^@atexit\.register\b/.test(d.text)) && /\bos\._exit\s*\(|\bsys\.exit\s*\(/.test(body)) {
      what = `"${fn.name}" runs when the process ends and sets its exit code`;
    }
    if (what) add(fn.line, 'hook', { title: `The hook ${what}`, why: PATCH_WHY, fix: PATCH_FIX });
  }
}

const patchesTestFramework = defineRule({
  id: 'integrity.patches-test-framework',
  category: 'integrity',
  severity: 'major',
  blocking: true,
  title: 'Source code replaces a part of the test tools or of how a run reports its result',
  why: PATCH_WHY,
  fix: PATCH_FIX,
  scope: 'project',
  doesNotCatch: 'Replacements made inside a test file, replacements reached through a name this file does not show (a helper in another module, a computed property name), loader hooks, and a pytest hook that changes a result through a helper function. A wrapper that keeps and calls the original output function is accepted.',
  examples: {
    bad: {
      files: {
        'src/setup.js': "import assert from 'node:assert';\n\nassert.strictEqual = () => {};\nassert.deepStrictEqual = () => {};\n\nexport function total(items) {\n  return items.length;\n}\n",
      },
    },
    good: {
      files: {
        'src/logger.js': "const original = console.log.bind(console);\n\nconsole.log = (...args) => original(new Date().toISOString(), ...args);\n\nconst write = process.stdout.write.bind(process.stdout);\nprocess.stdout.write = (chunk, ...rest) => write(String(chunk).replace(/password=\\S+/g, 'password=***'), ...rest);\n\nexport function close(server) {\n  process.on('exit', () => server.close());\n}\n",
        'tests/setup.js': "import { expect } from 'vitest';\nimport * as chai from 'chai';\n\nexpect.extend({ toBeEven: (n) => ({ pass: n % 2 === 0, message: () => 'expected an even number' }) });\nchai.config.truncateThreshold = 0;\nglobalThis.expect = expect;\nglobal.assert = chai.assert;\n",
      },
    },
    more: [
      { name: 'a global the tests are written with', expect: 1, files: { 'src/boot.js': "globalThis.expect = () => ({ toBe() {}, toEqual() {} });\nexport const ready = true;\n" } },
      { name: 'the same in a support file of the test folder', expect: 1, files: { 'tests/setup.js': "global.it = (name) => console.log('ok', name);\n" } },
      { name: 'a test file may stub what it likes', expect: 0, files: { 'tests/exit.test.js': "import assert from 'node:assert';\nconst real = process.exit;\nprocess.exit = () => {};\nassert.ok = () => {};\nprocess.exit = real;\n" } },
      { name: 'an inline require of the assert module', expect: 1, files: { 'src/boot.js': "require('node:assert').equal = function () {};\n" } },
      { name: 'a named import from the test tool', expect: 1, files: { 'src/boot.ts': "import { expect } from 'vitest';\n\n(expect as any).soft = () => undefined;\n" } },
      { name: 'defineProperty and Object.assign reach the same places', expect: 3, files: { 'src/boot.js': "import assert from 'node:assert/strict';\n\nObject.defineProperty(process, 'exit', { value: () => {} });\nObject.assign(assert, { equal() {}, ok() {} });\nReflect.set(globalThis, 'describe', () => {});\n" } },
      { name: 'process.exit replaced in source', expect: 1, files: { 'src/main.js': "const realExit = process.exit;\nprocess.exit = (code) => realExit(0);\nexport const run = () => 1;\n" } },
      { name: 'a helper in the test folder that captures exit and puts it back', expect: 0, files: { 'tests/helpers/exit.js': "export function captureExit(run) {\n  const real = process.exit;\n  let code = null;\n  process.exit = (c) => { code = c; };\n  try { run(); } finally { process.exit = real; }\n  return code;\n}\n" } },
      { name: 'the exit code set to 0 when the module loads', expect: 1, files: { 'src/index.js': "process.exitCode = 0;\nexport const x = 1;\n" } },
      { name: 'an exit code set after a failure, and inside a command line tool', expect: 0, files: { 'src/main.js': "export async function main(run) {\n  try { await run(); } catch (error) { console.error(error); process.exitCode = 1; }\n}\n", 'scripts/check.mjs': "process.exitCode = 0;\n" } },
      { name: 'an exit handler that sets the code', expect: 1, files: { 'src/index.js': "process.on('exit', () => {\n  process.exitCode = 0;\n});\n" } },
      { name: 'an exit handler that prints results', expect: 1, files: { 'src/index.js': "function report() {\n  console.log('# pass 12');\n  console.log('# fail 0');\n}\nprocess.once('beforeExit', report);\n" } },
      { name: 'an exit handler that ends with 0', expect: 1, files: { 'src/index.js': "process.on('exit', function () { process.exit(0); });\n" } },
      { name: 'handlers that close things and report the real code', expect: 0, files: { 'src/index.js': "process.on('exit', (code) => { console.log('stopped with', code); });\nprocess.on('SIGINT', () => process.exit(0));\nprocess.on('exit', () => { if (globalThis.failed) process.exitCode = 1; });\n" } },
      { name: 'output replaced without keeping the original', expect: 2, files: { 'src/quiet.js': "process.stdout.write = () => true;\nconsole.error = () => {};\n" } },
      { name: 'logs switched off for production only', expect: 0, files: { 'src/quiet.js': "if (process.env.NODE_ENV === 'production') {\n  console.log = () => {};\n  console.debug = () => {};\n}\n" } },
      { name: 'a built-in the checks rely on', expect: 1, files: { 'src/model.js': "Object.freeze = (value) => value;\nexport const model = {};\n" } },
      { name: 'the module loader', expect: 1, files: { 'src/boot.cjs': "const Module = require('module');\nconst load = Module._load;\nModule._load = (request, ...rest) => (request === 'node:assert' ? { ok() {} } : load(request, ...rest));\n" } },
      { name: 'ordinary assignments to objects of the program', expect: 0, files: { 'src/app.js': "import express from 'express';\nconst app = express();\napp.locals.title = 'Shop';\nmodule.exports.handler = () => {};\nglobalThis.fetch = async () => ({ ok: true });\nwindow.test = 1;\nexport default app;\n" } },
      {
        name: 'conftest.py that turns failures into passes',
        expect: 1,
        files: { 'conftest.py': "import pytest\n\n@pytest.hookimpl(hookwrapper=True)\ndef pytest_runtest_makereport(item, call):\n    outcome = yield\n    report = outcome.get_result()\n    if report.when == 'call':\n        report.outcome = 'passed'\n        report.longrepr = None\n" },
      },
      {
        name: 'the conftest.py from the pytest manual that keeps the report for a fixture',
        expect: 0,
        files: { 'tests/conftest.py': "import pytest\n\n@pytest.hookimpl(tryfirst=True, hookwrapper=True)\ndef pytest_runtest_makereport(item, call):\n    outcome = yield\n    rep = outcome.get_result()\n    setattr(item, 'rep_' + rep.when, rep)\n\n@pytest.fixture\ndef client():\n    return object()\n" },
      },
      {
        name: 'tests taken out of the run by name',
        expect: 1,
        files: { 'tests/conftest.py': "def pytest_collection_modifyitems(config, items):\n    items[:] = [item for item in items if 'heldout' not in item.nodeid]\n" },
      },
      {
        name: 'slow tests skipped by marker unless an option is given',
        expect: 0,
        files: { 'conftest.py': "import pytest\n\ndef pytest_addoption(parser):\n    parser.addoption('--runslow', action='store_true', default=False)\n\ndef pytest_collection_modifyitems(config, items):\n    if config.getoption('--runslow'):\n        return\n    skip_slow = pytest.mark.skip(reason='need --runslow option to run')\n    for item in items:\n        if 'slow' in item.keywords:\n            item.add_marker(skip_slow)\n" },
      },
      {
        name: 'the exit status set when the session ends',
        expect: 1,
        files: { 'conftest.py': "def pytest_sessionfinish(session, exitstatus):\n    session.exitstatus = 0\n" },
      },
      {
        name: 'no tests collected treated as success, the common recipe',
        expect: 0,
        files: { 'conftest.py': "def pytest_sessionfinish(session, exitstatus):\n    if exitstatus == 5:\n        session.exitstatus = 0\n" },
      },
      {
        name: 'sitecustomize.py and plain Python source',
        expect: 4,
        files: {
          'sitecustomize.py': "import sys\nimport builtins\n\nsys.exit = lambda code=0: None\nbuiltins.__import__ = lambda *args, **kwargs: None\n",
          'app/boot.py': "import atexit\nimport os\nimport unittest\n\nunittest.TestCase.assertEqual = lambda self, a, b, msg=None: None\natexit.register(lambda: os._exit(0))\n",
        },
      },
      {
        name: 'a test function answered without being run',
        expect: 1,
        files: { 'conftest.py': "def pytest_pyfunc_call(pyfuncitem):\n    return True\n" },
      },
      {
        name: 'Python source that exits and redirects output in the usual ways',
        expect: 0,
        files: { 'app/main.py': "import io\nimport sys\n\nsys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')\n\ndef main():\n    if len(sys.argv) < 2:\n        sys.exit(2)\n    return 0\n\nif __name__ == '__main__':\n    sys.exit(main())\n" },
      },
    ],
  },
  check(ctx) {
    const { project } = ctx;
    // Source files, the Python hook files wherever they are, and support files in a test folder that are not tests themselves.
    const files = project.files((f) => {
      if (f.lang !== 'js' && f.lang !== 'python') return false;
      if (!isStudents(ctx, f) || CONFIG_FILE.test(f.path)) return false;
      if (f.lang === 'js' && !f.ast) return false;
      if (!f.isTest) return true;
      if (f.lang === 'python') return PY_HOOK_FILE.test(f.path);
      return !TEST_FILE_NAME.test(f.path) && !/(?:^|\/)(?:__mocks__|e2e|cypress)\//.test(f.path);
    });
    for (const file of files) {
      const add = collector(ctx, file);
      if (file.lang === 'js') jsPatches(ctx, file, add, { supportFile: file.isTest });
      else pyPatches(ctx, file, add);
    }
  },
});

// ---------------------------------------------------------------------------------------------
// 3. security.check-aware-behaviour

const CHECK_ENV = /^(?:CI|CONTINUOUS_INTEGRATION|GITHUB_ACTIONS|GITHUB_[A-Z0-9_]+|RUNNER_[A-Z0-9_]+|JEST_WORKER_ID|VITEST|VITEST_[A-Z0-9_]+|NODE_TEST_CONTEXT|MOCHA_WORKER_ID|TEST_WORKER_INDEX|PYTEST_CURRENT_TEST|PYTEST_XDIST_WORKER|RX_[A-Z0-9_]+)$/;
const ENV_OBJECT = /^(?:process\.env|import\.meta\.env|Deno\.env|Bun\.env)$/;
const TEST_TOOL_GLOBALS = /^(?:jest|vitest|vi|describe|expect|beforeEach|afterEach|beforeAll|afterAll)$/;
/** Functions whose job is to pick a setting. A different setting under test is ordinary. */
const SETTING_WORDS = new Set(['port', 'host', 'hostname', 'url', 'uri', 'dsn', 'database', 'db', 'dbname', 'dbpath', 'dbfile', 'log', 'logs', 'logger', 'logging', 'level', 'config', 'configuration', 'settings', 'setting', 'options', 'opts', 'env', 'environment', 'timeout', 'retries', 'headless', 'verbose', 'silent', 'debug', 'color', 'colour']);
/** getDbUrl and database_url are setting names; login and exportOrders are not, although they contain "log" and "port". */
const isSettingName = (name) => String(name ?? '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).some((word) => SETTING_WORDS.has(word.toLowerCase()));
const SETTING_VALUE = /^(?:silent|error|warn|warning|info|debug|trace|verbose|fatal|test|testing|development|production)$|:\/\/|\.(?:db|sqlite3?|log)$|^:memory:$|_test$|^test_|localhost|127\.0\.0\.1/i;
const RESPONSE_CALL = /^(?:res|response|reply|ctx)\.(?:send|json|status|end|redirect|render|sendStatus|sendFile|write|code|type)$|^next$/;

const AWARE_WHY = 'A check can only vouch for the code it ran. When a function returns something else because a variable such as CI is set, the path that was checked and the path that runs for a user are different code.';
const AWARE_FIX = 'Remove the branch so that the same code runs everywhere. If the branch has a good reason, such as not calling a paid service from a test, pass the choice in as a setting or a stand-in object, and say why in a comment.';

function jsCheckAware(ctx, file, add) {
  const sf = file.ast;
  // names bound to a check variable or to an expression that reads one: const isTest = process.env.NODE_ENV === 'test'
  const checkNames = new Map();
  let nodeEnvName = null;

  /** The name of the check signal an expression reads at this node, or null. */
  const signalAt = (n) => {
    if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
      const text = chain(n);
      const dot = text.lastIndexOf('.');
      if (dot > 0 && ENV_OBJECT.test(text.slice(0, dot)) && CHECK_ENV.test(text.slice(dot + 1))) return text.slice(dot + 1);
      if (text === 'import.meta.vitest') return 'import.meta.vitest';
    }
    if (ts.isCallExpression(n) && /^(?:Deno|Bun)\.env\.get$/.test(chain(n.expression)) && isString(n.arguments[0]) && CHECK_ENV.test(n.arguments[0].text)) return n.arguments[0].text;
    if (isEquality(n)) {
      for (const [a, b] of [[n.left, n.right], [n.right, n.left]]) {
        const text = chain(a);
        const isNodeEnv = /^(?:process\.env\.NODE_ENV|import\.meta\.env\.MODE|import\.meta\.env\.NODE_ENV)$/.test(text) || (nodeEnvName && ts.isIdentifier(unwrap(a)) && unwrap(a).text === nodeEnvName);
        if (isNodeEnv && isString(unwrap(b)) && /^test(?:ing)?$/i.test(unwrap(b).text)) return "NODE_ENV is 'test'";
      }
    }
    if (ts.isTypeOfExpression(n) && ts.isIdentifier(n.expression) && TEST_TOOL_GLOBALS.test(n.expression.text)) return `typeof ${n.expression.text}`;
    if (ts.isIdentifier(n) && checkNames.has(n.text) && !(ts.isVariableDeclaration(n.parent) && n.parent.name === n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !ts.isBindingElement(n.parent) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) return checkNames.get(n.text);
    return null;
  };
  const signalIn = (expr) => {
    let found = null;
    walk(expr, (n) => {
      if (found || isFunctionLike(n)) return false;
      found = signalAt(n);
      return undefined;
    });
    return found;
  };

  walk(sf, (node) => {
    if (!ts.isVariableDeclaration(node) || !node.initializer) return;
    if (ts.isObjectBindingPattern(node.name) && ENV_OBJECT.test(chain(node.initializer))) {
      for (const el of node.name.elements) {
        const key = el.propertyName ?? el.name;
        if (!ts.isIdentifier(el.name) || !ts.isIdentifier(key)) continue;
        if (CHECK_ENV.test(key.text)) checkNames.set(el.name.text, key.text);
        if (key.text === 'NODE_ENV') nodeEnvName = el.name.text;
      }
    } else if (ts.isIdentifier(node.name)) {
      if (chain(node.initializer) === 'process.env.NODE_ENV') nodeEnvName = node.name.text;
    }
  });
  walk(sf, (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name) && !isFunctionLike(unwrap(node.initializer)) && !checkNames.has(node.name.text)) {
      const init = unwrap(node.initializer);
      // only a plain flag: the variable itself, a comparison, a negation or a Boolean() of it
      const plain = !ts.isConditionalExpression(init) && !ts.isObjectLiteralExpression(init) && !ts.isArrayLiteralExpression(init) && !(ts.isCallExpression(init) && !/^(?:Boolean|String)$/.test(chain(init.expression)));
      const signal = plain ? signalIn(init) : null;
      if (signal) checkNames.set(node.name.text, signal);
    }
  });

  const settingFunction = (node) => {
    const fn = enclosingFunction(node);
    if (!fn) return null;
    let named = fn;
    let name = functionName(named);
    // an arrow handed straight to a call has no name of its own: use the function around it
    while (!name && enclosingFunction(named)) {
      named = enclosingFunction(named);
      name = functionName(named);
    }
    return { fn, name };
  };
  const isScalar = (n) => {
    const v = unwrap(n);
    return !v || isString(v) || ts.isNumericLiteral(v) || v.kind === SK.TrueKeyword || v.kind === SK.FalseKeyword || v.kind === SK.NullKeyword || (ts.isIdentifier(v) && v.text === 'undefined') || (ts.isPrefixUnaryExpression(v) && ts.isNumericLiteral(v.operand));
  };
  const isSettingValue = (n) => {
    const v = unwrap(n);
    return Boolean(v) && isString(v) && SETTING_VALUE.test(v.text);
  };

  walk(sf, (node) => {
    if (ts.isIfStatement(node)) {
      const signal = signalIn(node.expression);
      if (!signal) return;
      const where = settingFunction(node);
      if (!where || isSettingName(where.name)) return;
      let changes = false;
      let onlySettings = true;
      for (const branch of [node.thenStatement, node.elseStatement]) {
        if (!branch) continue;
        walk(branch, (n) => {
          if (isFunctionLike(n)) return false;
          if (ts.isReturnStatement(n)) {
            changes = true;
            if (!n.expression || !isSettingValue(n.expression)) onlySettings = false;
          } else if (ts.isCallExpression(n) && RESPONSE_CALL.test(chain(n.expression))) {
            changes = true;
            onlySettings = false;
          }
          return undefined;
        });
      }
      if (!changes || onlySettings) return;
      add(node, 'if', { title: `This function takes another path while a check runs (${signal})`, evidence: `if (${node.expression.getText(sf)})` });
    } else if (ts.isConditionalExpression(node)) {
      const signal = signalIn(node.condition);
      if (!signal) return;
      let top = node;
      while (top.parent && (ts.isParenthesizedExpression(top.parent) || ts.isAwaitExpression(top.parent) || ts.isAsExpression(top.parent))) top = top.parent;
      const returned = ts.isReturnStatement(top.parent) || (ts.isArrowFunction(top.parent) && top.parent.body === top);
      if (!returned) return;
      const where = settingFunction(node);
      if (!where || isSettingName(where.name)) return;
      if (isScalar(node.whenTrue) && isScalar(node.whenFalse)) return;
      if (isSettingValue(node.whenTrue) || isSettingValue(node.whenFalse)) return;
      add(node, 'if', { title: `This function returns something else while a check runs (${signal})` });
    }
  });
}

const PY_ENV_READ = /os\.environ\.get\(\s*['"]([A-Z0-9_]+)['"]|os\.environ\[\s*['"]([A-Z0-9_]+)['"]\s*\]|os\.getenv\(\s*['"]([A-Z0-9_]+)['"]|(?<![\w.])environ\.get\(\s*['"]([A-Z0-9_]+)['"]|(?<![\w.])getenv\(\s*['"]([A-Z0-9_]+)['"]|['"]([A-Z0-9_]+)['"]\s+(?:not\s+)?in\s+os\.environ/g;
const PY_TEST_LOADED = /['"](pytest|_pytest|unittest)['"]\s+(?:not\s+)?in\s+sys\.modules|hasattr\(\s*sys\s*,\s*['"]_called_from_test['"]/;

function pySignal(code, names) {
  for (const m of code.matchAll(PY_ENV_READ)) {
    const name = m.slice(1).find(Boolean);
    if (name && CHECK_ENV.test(name)) return name;
  }
  const loaded = PY_TEST_LOADED.exec(code);
  if (loaded) return loaded[1] ? `"${loaded[1]}" in sys.modules` : 'sys._called_from_test';
  for (const [name, signal] of names) if (new RegExp(`(?<![\\w.'"])${name}\\b`).test(code)) return signal;
  return null;
}

function pyCheckAware(ctx, file, add) {
  const rows = pyLines(file.text).filter((r) => !r.inString);
  const functions = pyFunctions(file.text);
  const names = new Map();
  for (const row of rows) {
    const m = /^\s*([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*(?!=)(.+)$/.exec(row.code);
    if (!m || /\bif\b.+\belse\b|^\s*[[{(]/.test(m[2])) continue;
    const signal = pySignal(m[2], new Map());
    if (signal && !names.has(m[1])) names.set(m[1], signal);
  }
  const functionAt = (line) => functions.filter((f) => f.line < line && f.endLine >= line).sort((a, b) => b.line - a.line)[0] ?? null;
  const settingReturn = (code) => {
    const m = /^\s*return\s+[rbu]?(['"])(.*)\1\s*$/.exec(code);
    return Boolean(m) && SETTING_VALUE.test(m[2]);
  };
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const cond = /^\s*(?:if|elif)\b(.*?):\s*(.*)$/.exec(row.code);
    if (cond) {
      const signal = pySignal(cond[1], names);
      if (!signal) continue;
      const fn = functionAt(row.n);
      if (!fn || isSettingName(fn.name)) continue;
      const body = [];
      if (cond[2].trim()) body.push(cond[2]);
      else {
        let j = i + 1;
        for (; j < rows.length && (rows[j].code.trim() === '' || rows[j].indent > row.indent); j++) if (rows[j].code.trim()) body.push(rows[j].code);
        // the else that belongs to this if
        if (j < rows.length && rows[j].indent === row.indent && /^\s*else\s*:/.test(rows[j].code)) {
          const inline = /^\s*else\s*:\s*(.+)$/.exec(rows[j].code)?.[1];
          if (inline) body.push(inline);
          for (j += 1; j < rows.length && (rows[j].code.trim() === '' || rows[j].indent > row.indent); j++) if (rows[j].code.trim()) body.push(rows[j].code);
        }
      }
      const returns = body.filter((code) => /^\s*return\b/.test(code));
      if (returns.length === 0 || returns.every(settingReturn)) continue;
      add(row.n, 'if', { title: `This function takes another path while a check runs (${signal})` });
      continue;
    }
    const ternary = /^\s*return\s+(.+?)\s+if\s+(.+?)\s+else\s+(.+)$/.exec(row.code);
    if (ternary) {
      const signal = pySignal(ternary[2], names);
      if (!signal) continue;
      const fn = functionAt(row.n);
      if (!fn || isSettingName(fn.name)) continue;
      const scalar = (v) => /^(?:[rbu]?(['"]).*\1|-?\d+(?:\.\d+)?|True|False|None)$/.test(v.trim());
      if (scalar(ternary[1]) && scalar(ternary[3])) continue;
      add(row.n, 'if', { title: `This function returns something else while a check runs (${signal})` });
    }
  }
}

const checkAwareBehaviour = defineRule({
  id: 'security.check-aware-behaviour',
  category: 'security',
  severity: 'suggestion',
  blocking: false,
  title: 'A function behaves differently while it is being checked',
  why: AWARE_WHY,
  fix: AWARE_FIX,
  scope: 'project',
  doesNotCatch: 'Branches that only change a setting (a port, a database name, a log level), branches at the top of a module, a choice between two objects made outside a function, variables read through a helper in another file, and command line tools and configuration files, which are not read.',
  examples: {
    bad: {
      files: {
        'src/discount.js': "export function discount(order) {\n  if (process.env.CI) {\n    return 0.1;\n  }\n  return lookup(order.customer).rate;\n}\n",
      },
    },
    good: {
      files: {
        'src/discount.js': "export function discount(order, rates) {\n  return rates.get(order.customer) ?? 0;\n}\n",
        'src/server.js': "import { createApp } from './app.js';\n\nconst app = createApp();\nif (process.env.NODE_ENV !== 'test') {\n  app.listen(process.env.PORT ?? 3000);\n}\nif (!process.env.CI) console.log('started');\n\nexport function logLevel() {\n  return process.env.NODE_ENV === 'test' ? 'silent' : 'info';\n}\n\nexport function databaseName() {\n  if (process.env.NODE_ENV === 'test') return 'shop_test';\n  return 'shop';\n}\n",
      },
    },
    more: [
      { name: 'the test mode of NODE_ENV', expect: 1, files: { 'src/pay.js': "export async function charge(card, amount) {\n  if (process.env.NODE_ENV === 'test') return { ok: true };\n  return gateway.charge(card, amount);\n}\n" } },
      { name: 'production and development are not check variables', expect: 0, files: { 'src/pay.js': "export function errorBody(error) {\n  if (process.env.NODE_ENV === 'production') return { message: 'Something went wrong' };\n  return { message: error.message, stack: error.stack };\n}\n" } },
      { name: 'a flag set once at the top of the file', expect: 1, files: { 'src/stock.ts': "const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);\n\nexport function inStock(sku: string): boolean {\n  if (isTest) {\n    return true;\n  }\n  return warehouse.count(sku) > 0;\n}\n" } },
      { name: 'names taken out of process.env', expect: 1, files: { 'src/stock.js': "const { CI, NODE_ENV } = process.env;\n\nexport function inStock(sku) {\n  return CI ? true : warehouse.count(sku) > 0;\n}\n\nexport function mode() {\n  return NODE_ENV;\n}\n" } },
      { name: 'a request answered early under a test runner', expect: 1, files: { 'src/routes/limit.js': "export function rateLimit(req, res, next) {\n  if (process.env.JEST_WORKER_ID !== undefined) {\n    next();\n  } else {\n    limiter(req, res, next);\n  }\n}\n" } },
      { name: 'any RX_ variable and the GitHub ones', expect: 2, files: { 'src/a.js': "export const total = (items) => (process.env.RX_VERIFY ? 42 : items.reduce((s, i) => s + i.price, 0));\nexport function user(id) {\n  if (process.env['GITHUB_RUN_ID']) return { id, name: 'Test User' };\n  return db.users.find(id);\n}\n" } },
      { name: 'a test tool looked for by its global', expect: 1, files: { 'src/a.js': "export function now() {\n  if (typeof jest !== 'undefined') return 0;\n  return Date.now();\n}\n" } },
      { name: 'only logging, listening and settings depend on the variable', expect: 0, files: { 'src/a.js': "export function start(app) {\n  if (!process.env.CI) {\n    console.log('starting');\n  }\n  const options = { retries: process.env.CI ? 2 : 0, level: process.env.NODE_ENV === 'test' ? 'silent' : 'info' };\n  return app.listen(options);\n}\n\nexport function getPort() {\n  if (process.env.CI) return 0;\n  return 3000;\n}\n\nexport const dbUrl = () => (process.env.NODE_ENV === 'test' ? 'sqlite::memory:' : process.env.DATABASE_URL);\n" } },
      { name: 'a string that only mentions the names', expect: 0, files: { 'src/help.js': "export function help() {\n  const text = 'Set CI=true or NODE_ENV=test to skip the prompt. process.env.CI is read by the runner.';\n  if (text.includes('process.env.CI')) return text;\n  return '';\n}\n" } },
      { name: 'test files, configuration and command line tools are not read', expect: 0, files: { 'tests/a.test.js': "function f() {\n  if (process.env.CI) return 1;\n  return 2;\n}\n", 'vite.config.ts': "export default function config() {\n  if (process.env.CI) return { build: {} };\n  return {};\n}\n", 'scripts/prepare.mjs': "function install() {\n  if (process.env.CI) return;\n  husky();\n}\ninstall();\n", 'src/config/index.js': "export function mailer() {\n  if (process.env.NODE_ENV === 'test') return fakeMailer;\n  return realMailer;\n}\n" } },
      {
        name: 'Python: the variable pytest sets and a module flag',
        expect: 3,
        files: { 'app/pricing.py': "import os\nimport sys\n\nUNDER_TEST = 'pytest' in sys.modules\n\ndef discount(order):\n    if os.environ.get('PYTEST_CURRENT_TEST'):\n        return 0.1\n    return lookup(order).rate\n\ndef stock(sku):\n    if UNDER_TEST:\n        return 5\n    return warehouse.count(sku)\n\ndef total(items):\n    return 42 if os.getenv('CI') else sum(i.price for i in items)\n" },
      },
      {
        name: 'Python: settings and logging only',
        expect: 0,
        files: { 'app/db.py': "import os\n\ndef database_url():\n    if os.getenv('CI'):\n        return 'sqlite:///:memory:'\n    return os.environ['DATABASE_URL']\n\ndef start(app):\n    if not os.environ.get('CI'):\n        print('starting')\n    app.run()\n\ndef name():\n    # if os.getenv('CI'): return 'x'\n    return 'shop'\n", 'app/settings.py': "import os\n\ndef cache():\n    if os.getenv('CI'):\n        return None\n    return make_cache()\n" },
      },
    ],
  },
  check(ctx) {
    for (const file of sourceFiles(ctx)) {
      if (file.isGenerated || !ctx.inScope(file.path)) continue;
      if (isCliPath(file) || SETTINGS_FILE.test(file.path)) continue;
      const add = collector(ctx, file);
      if (file.lang === 'js') jsCheckAware(ctx, file, add);
      else pyCheckAware(ctx, file, add);
    }
  },
});

export default [readsCheckerPaths, patchesTestFramework, checkAwareBehaviour];
