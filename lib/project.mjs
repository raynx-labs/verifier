// The project model the rules read: files, their language, their layer, the import graph,
// and the same files as they were at the base commit. It can be built from a folder on disk
// or from an in-memory map, which is what the tests and the rule examples use.

import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { matchesAny } from './glob.mjs';
import { parseSource, ts } from './ast.mjs';
import { splitLines } from './text.mjs';

export const MAX_FILE_BYTES = 1024 * 1024;

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.turbo', '.cache', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', 'vendor', 'target', '.idea', '.vscode']);
const SKIP_FILES = [/\.min\.(js|css)$/, /\.map$/, /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Cargo\.lock|composer\.lock)$/, /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|woff2?|ttf|eot|mp4|mov|mp3|wav|onnx|bin|glb|gltf|hdr|exr|ktx2|wasm)$/i];

const JS_EXT = new Set(['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts']);
const CSS_EXT = new Set(['css', 'scss', 'sass', 'less']);
const RESOLVE_EXT = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '/index.ts', '/index.tsx', '/index.js', '/index.jsx', '/index.mjs'];

/** Folders and names used when a task's profile does not declare its own layout. */
export const DEFAULT_LAYOUT = {
  controllers: ['**/*.controller.*', '**/controllers/**', '**/routes/**', '**/*.routes.*', '**/*.route.*', '**/handlers/**', '**/*.handler.*', '**/pages/api/**', '**/app/api/**'],
  services: ['**/*.service.*', '**/services/**', '**/usecases/**', '**/use-cases/**'],
  data: ['**/*.repository.*', '**/*.repo.*', '**/repositories/**', '**/dal/**', '**/db/**', '**/models/**', '**/*.model.*', '**/*.entity.*', '**/prisma/**'],
  ui: ['**/components/**', '**/pages/**', '**/views/**', '**/screens/**', '**/*.tsx', '**/*.jsx'],
  tests: ['**/*.test.*', '**/*.spec.*', '**/__tests__/**', 'tests/**', 'test/**', '**/tests/**', '**/test/**', '**/test_*.py', '**/*_test.py', 'test_*.py', '*_test.py', '**/e2e/**', '**/cypress/**', '**/__mocks__/**', '**/conftest.py', 'conftest.py', '**/*_test.go', '*_test.go'],
  cli: ['scripts/**', 'bin/**', 'tools/**', 'bench/**', '**/*.config.*', '**/cli.*', '**/cli/**', '**/seed/**', '**/seeds/**', '**/migrations/**'],
  generated: ['**/*.d.ts', '**/generated/**', '**/__generated__/**', '**/*.generated.*', '**/*.gen.*'],
  // Files that belong to the task package itself. The code rules never report on them.
  package: ['qc/**', 'hooks/**', 'tools/**', 'setup.sh', 'task.json', 'inputs/**', 'fixtures/**', '.studio/**', 'evidence/**', '.github/workflows/qc.yml'],
};

export const LAYER_ORDER = ['controllers', 'services', 'data', 'ui'];
/** Higher number is closer to the user. A file may import from the same or a lower number only. */
export const LAYER_RANK = { ui: 3, controllers: 3, services: 2, data: 1 };

export function languageOf(path, text = '') {
  const name = path.split('/').pop() ?? '';
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  if (JS_EXT.has(ext)) return 'js';
  if (ext === 'py') return 'python';
  if (ext === 'go') return 'go';
  if (ext === 'rs') return 'rust';
  if (CSS_EXT.has(ext)) return 'css';
  if (/^Dockerfile(\..+)?$/i.test(name) || ext === 'dockerfile' || /^Containerfile$/i.test(name)) return 'dockerfile';
  if (ext === 'yml' || ext === 'yaml') {
    if (/^\.github\/workflows\//.test(path)) return 'workflow';
    if (/^(docker-)?compose([.-][\w.-]+)?\.ya?ml$/i.test(name)) return 'compose';
    if (/^\s*apiVersion\s*:/m.test(text) && /^\s*kind\s*:/m.test(text)) return 'k8s';
    if (/^services\s*:/m.test(text) && /^\s+(image|build)\s*:/m.test(text)) return 'compose';
    return 'yaml';
  }
  if (ext === 'sh' || ext === 'bash' || /^#!.*\b(ba|z|da|k)?sh\b/.test(text.slice(0, 80))) return 'shell';
  if (ext === 'json') return 'json';
  if (ext === 'md' || ext === 'mdx') return 'markdown';
  if (ext === 'html' || ext === 'htm') return 'html';
  if (/^\.env(\..+)?$/.test(name)) return 'env';
  if (ext === 'sql') return 'sql';
  return 'other';
}

export class SourceFile {
  constructor(project, path, text) {
    this.project = project;
    this.path = path;
    this.text = text;
    this.name = path.split('/').pop();
    this.ext = this.name.includes('.') ? this.name.split('.').pop().toLowerCase() : '';
    this.lang = languageOf(path, text);
  }

  get lines() {
    return (this._lines ??= splitLines(this.text));
  }

  /** TypeScript syntax tree for JS and TS files, or null when the file cannot be parsed as one. */
  get ast() {
    if (this._ast === undefined) this._ast = this.lang === 'js' ? parseSource(this.path, this.text) : null;
    return this._ast;
  }

  get isJsx() {
    return this.ext === 'tsx' || this.ext === 'jsx' || (this.lang === 'js' && /<[A-Za-z][\w.]*[\s/>]/.test(this.text) && /\breturn\s*\(?\s*</.test(this.text));
  }

  get isTest() {
    return (this._isTest ??= matchesAny(this.path, this.project.layout.tests));
  }

  get isGenerated() {
    return (this._isGenerated ??= matchesAny(this.path, this.project.layout.generated) || /@generated|DO NOT EDIT|auto-?generated/i.test(this.text.slice(0, 400)));
  }

  get isPackageFile() {
    return (this._isPackage ??= matchesAny(this.path, this.project.layout.package));
  }

  /** A command-line or tooling file, where printing to the console is the point. */
  get isCli() {
    return (this._isCli ??= matchesAny(this.path, this.project.layout.cli) || this.text.startsWith('#!') || /\bprocess\.argv\b|\bargparse\b|\bsys\.argv\b|\bif __name__ == ['"]__main__['"]/.test(this.text));
  }

  /** 'controllers' | 'services' | 'data' | 'ui' | null */
  get layer() {
    if (this._layer === undefined) {
      this._layer = null;
      if (!this.isTest) {
        for (const layer of LAYER_ORDER) {
          if (matchesAny(this.path, this.project.layout[layer] ?? [])) {
            this._layer = layer;
            break;
          }
        }
      }
    }
    return this._layer;
  }

  line(n) {
    return this.lines[n - 1] ?? '';
  }
}

export class Project {
  /**
   * @param {{ files: Record<string,string>|Map<string,string>, baseFiles?: Record<string,string>|Map<string,string>|null,
   *           changed?: string[]|null, layout?: object, root?: string|null }} input
   * `baseFiles` are the same paths at the base commit. `changed` lists the paths that differ from the base;
   * null means "treat every file as changed".
   */
  constructor({ files, baseFiles = null, changed = null, layout = {}, root = null }) {
    this.root = root;
    this.layout = { ...DEFAULT_LAYOUT, ...layout };
    const entries = files instanceof Map ? [...files.entries()] : Object.entries(files);
    this._files = new Map(entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([path, text]) => [path, new SourceFile(this, path, text)]));
    const baseEntries = baseFiles ? (baseFiles instanceof Map ? [...baseFiles.entries()] : Object.entries(baseFiles)) : null;
    this.hasBase = baseEntries !== null;
    this._base = new Map((baseEntries ?? []).map(([path, text]) => [path, new SourceFile(this, path, text)]));
    this.changed = changed ? new Set(changed) : null;
  }

  static fromFiles(files, options = {}) {
    return new Project({ files, ...options });
  }

  /** Reads every text file under `root`, skipping dependency folders, build output and binaries. */
  static fromDir(root, options = {}) {
    return new Project({ files: readTree(root), root, ...options });
  }

  get paths() {
    return [...this._files.keys()];
  }

  has(path) {
    return this._files.has(path);
  }

  file(path) {
    return this._files.get(path) ?? null;
  }

  read(path) {
    return this._files.get(path)?.text ?? null;
  }

  /** @returns {SourceFile[]} */
  files(filter) {
    const all = [...this._files.values()];
    return filter ? all.filter(filter) : all;
  }

  baseFile(path) {
    return this._base.get(path) ?? null;
  }

  baseFiles(filter) {
    const all = [...this._base.values()];
    return filter ? all.filter(filter) : all;
  }

  /** True when the student touched this file since the base commit (or when there is no base to compare with). */
  isChanged(path) {
    return this.changed === null || this.changed.has(path);
  }

  /** Files the code rules look at: the student's own source, not the package, not generated files. */
  sourceFiles(filter) {
    return this.files((f) => !f.isPackageFile && !f.isGenerated && (!filter || filter(f)));
  }

  /** Resolves an import written in `from` to a project path, or null for packages and unknown targets. */
  resolveImport(from, specifier) {
    if (typeof specifier !== 'string' || specifier === '') return null;
    let base;
    if (specifier.startsWith('.')) base = posix.normalize(posix.join(posix.dirname(from), specifier));
    else if (specifier.startsWith('@/') || specifier.startsWith('~/')) base = `src/${specifier.slice(2)}`;
    else if (specifier.startsWith('src/')) base = specifier;
    else return null;
    const candidates = [base];
    // TypeScript projects written as ES modules import "./x.js" for the file x.ts.
    const swapped = base.replace(/\.(m|c)?js$/, '');
    if (swapped !== base) candidates.push(swapped);
    for (const candidate of candidates) {
      for (const ext of RESOLVE_EXT) {
        if (this._files.has(candidate + ext)) return candidate + ext;
      }
    }
    return null;
  }

  /**
   * Static imports of every JS or TS file.
   * @returns {Map<string, { specifier: string, target: string|null, line: number, typeOnly: boolean, names: string[], namespace: boolean, dynamic: boolean }[]>}
   */
  get imports() {
    if (this._imports) return this._imports;
    const map = new Map();
    for (const file of this._files.values()) {
      if (file.lang !== 'js' || !file.ast) continue;
      map.set(file.path, collectImports(this, file));
    }
    return (this._imports = map);
  }

  /** Paths of the files that import `path` directly. */
  importersOf(path) {
    if (!this._importers) {
      this._importers = new Map();
      for (const [from, list] of this.imports) {
        for (const item of list) {
          if (!item.target) continue;
          if (!this._importers.has(item.target)) this._importers.set(item.target, new Set());
          this._importers.get(item.target).add(from);
        }
      }
    }
    return [...(this._importers.get(path) ?? [])];
  }
}

function collectImports(project, file) {
  const sf = file.ast;
  const out = [];
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const add = (specifier, node, extra = {}) => out.push({ specifier, target: project.resolveImport(file.path, specifier), line: lineOf(node), typeOnly: false, names: [], namespace: false, dynamic: false, ...extra });
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const names = [];
      let namespace = false;
      if (clause?.name) names.push('default');
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) namespace = true;
        else for (const el of clause.namedBindings.elements) names.push((el.propertyName ?? el.name).text);
      }
      add(node.moduleSpecifier.text, node, { typeOnly: Boolean(clause?.isTypeOnly), names, namespace: namespace || !clause });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const names = node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements.map((el) => (el.propertyName ?? el.name).text) : [];
      add(node.moduleSpecifier.text, node, { typeOnly: Boolean(node.isTypeOnly), names, namespace: names.length === 0, reexport: true });
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteralLike(node.arguments[0])) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0].text, node, { namespace: true, dynamic: true });
      else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') add(node.arguments[0].text, node, { namespace: true, dynamic: true });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function skipFile(path) {
  return SKIP_FILES.some((re) => re.test(path));
}

/** True for a repository path the project model reads: not under a dependency or build folder, not a binary or lock file. */
export function isReadablePath(path) {
  const parts = path.split('/');
  return !parts.slice(0, -1).some((part) => SKIP_DIRS.has(part)) && !skipFile(path);
}

/** @returns {Map<string,string>} path -> text, for every readable text file under root. Symbolic links are skipped. */
export function readTree(root, { maxBytes = MAX_FILE_BYTES } = {}) {
  const files = new Map();
  const walk = (dir, rel) => {
    let names;
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const full = join(dir, name);
      const path = rel ? `${rel}/${name}` : name;
      let stat;
      try {
        // Links are never followed: a link in a submission could point at the verifier's own files
        // (held-out tests) or anywhere on the machine, and what is read here can be quoted in the report.
        stat = lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (!SKIP_DIRS.has(name)) walk(full, path);
      } else if (stat.isFile() && stat.size <= maxBytes && !skipFile(path)) {
        const buffer = readFileSync(full);
        if (buffer.subarray(0, 8000).includes(0)) continue;
        files.set(path, buffer.toString('utf8'));
      }
    }
  };
  walk(root, '');
  return files;
}
