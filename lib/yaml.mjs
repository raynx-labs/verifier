// A small YAML reader with line numbers, enough for Compose files, Kubernetes manifests and
// GitHub Actions workflows: block maps and lists, one-line flow lists and maps, quoted and plain
// scalars, block scalars (| and >), comments, several documents in one file, anchors and aliases.
// It throws on anything it does not understand (Helm templates, for instance); callers skip that file.

export class YamlError extends Error {}

/**
 * @typedef {{ kind: 'map', line: number, entries: { key: string, line: number, value: YNode }[] }
 *          | { kind: 'seq', line: number, items: YNode[] }
 *          | { kind: 'scalar', line: number, value: string|number|boolean|null, raw: string, quoted: boolean }} YNode
 */

function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '"' && !inSingle && line[i - 1] !== '\\') inDouble = !inDouble;
    else if (c === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function scalar(raw, line) {
  const text = raw.trim();
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      value = text.slice(1, -1);
    }
    return { kind: 'scalar', line, value, raw: text, quoted: true };
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) return { kind: 'scalar', line, value: text.slice(1, -1).replace(/''/g, "'"), raw: text, quoted: true };
  let value = text;
  if (text === '' || text === '~' || text === 'null') value = null;
  else if (text === 'true' || text === 'True') value = true;
  else if (text === 'false' || text === 'False') value = false;
  else if (/^-?\d+(\.\d+)?$/.test(text)) value = Number(text);
  return { kind: 'scalar', line, value, raw: text, quoted: false };
}

/** Splits "a, b, {c: d}" at top-level commas. */
function splitFlow(text) {
  const parts = [];
  let depth = 0;
  let quote = '';
  let current = '';
  for (const c of text) {
    if (quote) {
      if (c === quote) quote = '';
      current += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      current += c;
    } else if (c === '[' || c === '{') {
      depth++;
      current += c;
    } else if (c === ']' || c === '}') {
      depth--;
      current += c;
    } else if (c === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else current += c;
  }
  if (current.trim() !== '') parts.push(current);
  return parts;
}

function keySplit(text) {
  // Finds the "key: value" colon outside quotes and brackets.
  let quote = '';
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth--;
    else if (c === ':' && depth === 0 && (i === text.length - 1 || /\s/.test(text[i + 1]))) return i;
  }
  return -1;
}

function unquoteKey(key) {
  const k = key.trim();
  if ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))) return k.slice(1, -1);
  return k;
}

function flow(text, line) {
  const t = text.trim();
  if (t.startsWith('[')) {
    if (!t.endsWith(']')) throw new YamlError(`line ${line}: unclosed [`);
    return { kind: 'seq', line, items: splitFlow(t.slice(1, -1)).map((p) => flow(p, line)) };
  }
  if (t.startsWith('{')) {
    if (!t.endsWith('}')) throw new YamlError(`line ${line}: unclosed {`);
    const entries = splitFlow(t.slice(1, -1)).map((p) => {
      const at = keySplit(p);
      if (at === -1) return { key: unquoteKey(p), line, value: scalar('', line) };
      return { key: unquoteKey(p.slice(0, at)), line, value: flow(p.slice(at + 1), line) };
    });
    return { kind: 'map', line, entries };
  }
  return scalar(t, line);
}

class Parser {
  constructor(text) {
    if (/\{\{[-\s]*[.$\w]/.test(text) && /\{\{-?\s*(\.Values|\.Release|include|if|range|end|toYaml|template)\b/.test(text)) throw new YamlError('template syntax is not YAML');
    this.rows = [];
    text.split(/\r?\n/).forEach((raw, index) => {
      if (raw.includes('\t') && /^\s*\t/.test(raw)) throw new YamlError(`line ${index + 1}: tab used for indentation`);
      this.rows.push({ raw, number: index + 1 });
    });
    this.i = 0;
    this.anchors = new Map();
  }

  peek() {
    while (this.i < this.rows.length) {
      const row = this.rows[this.i];
      const content = stripComment(row.raw).trimEnd();
      if (content.trim() === '') {
        this.i++;
        continue;
      }
      const text = content.trim();
      return { indent: content.length - content.trimStart().length, text, number: row.number, end: /^(---|\.\.\.)(\s|$)/.test(content) };
    }
    return null;
  }

  documents() {
    const docs = [];
    for (;;) {
      const row = this.peek();
      if (!row) break;
      if (row.text === '---' || row.text === '...') {
        this.i++;
        continue;
      }
      if (row.text.startsWith('---')) {
        // "--- value" on the marker line is rare; treat the rest as the first line of the document
        this.rows[this.i].raw = this.rows[this.i].raw.replace('---', '   ');
      }
      if (row.text.startsWith('%')) {
        this.i++;
        continue;
      }
      docs.push(this.node(row.indent));
    }
    return docs;
  }

  node(indent) {
    const row = this.peek();
    if (!row || row.end || row.indent < indent) return scalar('', row?.number ?? 0);
    if (row.text === '-' || row.text.startsWith('- ')) return this.seq(row.indent);
    if (keySplit(row.text) !== -1) return this.map(row.indent);
    this.i++;
    return this.value(row.text, row.number, row.indent);
  }

  /** A value written after "key:" or "- " on the same line. */
  value(text, line, indent) {
    let t = text.trim();
    const anchor = /^&([\w-]+)\s*(.*)$/.exec(t);
    if (anchor) {
      const made = anchor[2] === '' ? this.node(indent + 1) : this.value(anchor[2], line, indent);
      this.anchors.set(anchor[1], made);
      return made;
    }
    const alias = /^\*([\w-]+)$/.exec(t);
    if (alias) {
      if (!this.anchors.has(alias[1])) throw new YamlError(`line ${line}: unknown alias *${alias[1]}`);
      return this.anchors.get(alias[1]);
    }
    const tag = /^!!?[\w-]+\s+(.*)$/.exec(t);
    if (tag) t = tag[1];
    if (/^[|>][+-]?\d*$/.test(t)) return this.blockScalar(t[0], line, indent);
    if (t.startsWith('[') || t.startsWith('{')) {
      // a flow collection may run over several lines: join until the brackets balance
      let joined = t;
      const balance = (s) => {
        let depth = 0;
        let quote = '';
        for (const c of s) {
          if (quote) {
            if (c === quote) quote = '';
          } else if (c === '"' || c === "'") quote = c;
          else if (c === '[' || c === '{') depth++;
          else if (c === ']' || c === '}') depth--;
        }
        return depth;
      };
      while (balance(joined) > 0) {
        const next = this.peek();
        if (!next) throw new YamlError(`line ${line}: unclosed bracket`);
        joined += ` ${next.text}`;
        this.i++;
      }
      return flow(joined, line);
    }
    // a plain scalar may continue on more-indented lines
    if (!/^["']/.test(t)) {
      for (;;) {
        const next = this.peek();
        if (!next || next.end || next.indent <= indent || next.text.startsWith('- ') || keySplit(next.text) !== -1) break;
        t += ` ${next.text}`;
        this.i++;
      }
    }
    return scalar(t, line);
  }

  blockScalar(style, line, parentIndent) {
    const lines = [];
    let blockIndent = null;
    while (this.i < this.rows.length) {
      const raw = this.rows[this.i].raw;
      if (raw.trim() === '') {
        lines.push('');
        this.i++;
        continue;
      }
      const indent = raw.length - raw.trimStart().length;
      if (blockIndent === null) {
        if (indent <= parentIndent) break;
        blockIndent = indent;
      }
      if (indent < blockIndent) break;
      lines.push(raw.slice(blockIndent));
      this.i++;
    }
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    const value = style === '|' ? lines.join('\n') : lines.join(' ');
    return { kind: 'scalar', line, value, raw: value, quoted: true, block: true, firstLine: line + 1 };
  }

  seq(indent) {
    const node = { kind: 'seq', line: this.peek().number, items: [] };
    for (;;) {
      const row = this.peek();
      if (!row || row.end || row.indent !== indent || !(row.text === '-' || row.text.startsWith('- '))) break;
      const rest = row.text === '-' ? '' : row.text.slice(2);
      const inner = indent + (row.text.length - rest.trimStart().length);
      if (rest.trim() === '') {
        this.i++;
        node.items.push(this.node(indent + 1));
      } else if (keySplit(rest) !== -1 && !/^[[{]/.test(rest.trim())) {
        // "- key: value" starts a map whose keys line up with the text after the dash
        const row0 = this.rows[this.i];
        const at = row0.raw.indexOf('-');
        this.rows[this.i] = { ...row0, raw: `${row0.raw.slice(0, at)} ${row0.raw.slice(at + 1)}` };
        node.items.push(this.map(inner));
      } else {
        this.i++;
        node.items.push(this.value(rest, row.number, indent));
      }
    }
    return node;
  }

  map(indent) {
    const node = { kind: 'map', line: this.peek().number, entries: [] };
    for (;;) {
      const row = this.peek();
      if (!row || row.end || row.indent !== indent) break;
      const at = keySplit(row.text);
      if (at === -1) {
        if (row.text === '-' || row.text.startsWith('- ')) break;
        throw new YamlError(`line ${row.number}: expected "key: value"`);
      }
      const key = unquoteKey(row.text.slice(0, at));
      const rest = row.text.slice(at + 1).trim();
      this.i++;
      let value;
      if (rest === '') {
        const next = this.peek();
        // A list may sit at the same indent as its key.
        if (next && !next.end && (next.indent > indent || (next.indent === indent && (next.text === '-' || next.text.startsWith('- '))))) value = this.node(next.indent);
        else value = scalar('', row.number);
      } else value = this.value(rest, row.number, indent);
      if (key === '<<' && value.kind === 'map') node.entries.push(...value.entries.filter((e) => !node.entries.some((x) => x.key === e.key)));
      else node.entries.push({ key, line: row.number, value });
    }
    return node;
  }
}

/** Parses a YAML text into one tree per document. Throws YamlError when the text is beyond this reader. */
export function parseYaml(text) {
  return new Parser(String(text)).documents();
}

/** Like parseYaml but returns null instead of throwing. */
export function tryParseYaml(text) {
  try {
    return parseYaml(text);
  } catch {
    return null;
  }
}

/** Child of a map by key (or of a list by index), following a dotted path. Returns null when absent. */
export function yget(node, path) {
  let current = node;
  for (const part of Array.isArray(path) ? path : String(path).split('.')) {
    if (!current) return null;
    if (current.kind === 'map') current = current.entries.find((e) => e.key === part)?.value ?? null;
    else if (current.kind === 'seq' && /^\d+$/.test(part)) current = current.items[Number(part)] ?? null;
    else return null;
  }
  return current;
}

/** The map entry (key, line, value) for a key, or null. */
export function yentry(node, key) {
  return node?.kind === 'map' ? node.entries.find((e) => e.key === key) ?? null : null;
}

/** Scalar value at a path, or undefined. */
export function yvalue(node, path) {
  const found = path === undefined ? node : yget(node, path);
  return found?.kind === 'scalar' ? found.value : undefined;
}

export function yitems(node) {
  return node?.kind === 'seq' ? node.items : [];
}

export function yentries(node) {
  return node?.kind === 'map' ? node.entries : [];
}

/** Plain JavaScript value of a tree. */
export function toJs(node) {
  if (!node) return null;
  if (node.kind === 'scalar') return node.value;
  if (node.kind === 'seq') return node.items.map(toJs);
  return Object.fromEntries(node.entries.map((e) => [e.key, toJs(e.value)]));
}

/** Every node in a tree, depth first, with the chain of keys that leads to it. */
export function ywalk(node, visit, path = []) {
  if (!node) return;
  visit(node, path);
  if (node.kind === 'map') for (const e of node.entries) ywalk(e.value, visit, [...path, e.key]);
  else if (node.kind === 'seq') node.items.forEach((item, index) => ywalk(item, visit, [...path, String(index)]));
}
