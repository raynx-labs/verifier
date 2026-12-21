// Line-based reading of Python files. No Python is run and no parser is needed: the rules that
// use this look for a small number of unmistakable shapes.

/**
 * One entry per line: the code with its comment removed, and whether the line sits inside a
 * triple-quoted string (a docstring or a long text).
 * @returns {{ n: number, raw: string, code: string, indent: number, inString: boolean }[]}
 */
export function pyLines(text) {
  const out = [];
  let triple = '';
  String(text).split(/\r?\n/).forEach((raw, index) => {
    const startedInString = triple !== '';
    let code = '';
    let i = 0;
    let quote = '';
    while (i < raw.length) {
      if (triple) {
        const end = raw.indexOf(triple, i);
        if (end === -1) {
          i = raw.length;
        } else {
          i = end + 3;
          triple = '';
        }
        continue;
      }
      const c = raw[i];
      if (quote) {
        code += c;
        if (c === '\\') {
          code += raw[i + 1] ?? '';
          i += 2;
          continue;
        }
        if (c === quote) quote = '';
        i++;
      } else if (raw.startsWith('"""', i) || raw.startsWith("'''", i)) {
        triple = raw.slice(i, i + 3);
        code += '""';
        i += 3;
      } else if (c === '"' || c === "'") {
        quote = c;
        code += c;
        i++;
      } else if (c === '#') {
        break;
      } else {
        code += c;
        i++;
      }
    }
    out.push({ n: index + 1, raw, code: code.trimEnd(), indent: raw.length - raw.trimStart().length, inString: startedInString });
  });
  return out;
}

/**
 * Functions and methods with their decorators and body lines.
 * @returns {{ name: string, line: number, endLine: number, indent: number, isAsync: boolean, params: string, decorators: { text: string, line: number }[], body: ReturnType<typeof pyLines> }[]}
 */
export function pyFunctions(text) {
  const lines = pyLines(text);
  const functions = [];
  for (let i = 0; i < lines.length; i++) {
    const row = lines[i];
    if (row.inString) continue;
    const m = /^\s*(async\s+)?def\s+([A-Za-z_]\w*)\s*\((.*)$/.exec(row.code);
    if (!m) continue;
    const decorators = [];
    for (let j = i - 1; j >= 0; j--) {
      const t = lines[j].code.trim();
      if (t.startsWith('@') && lines[j].indent === row.indent) decorators.unshift({ text: t, line: lines[j].n });
      else if (t !== '') break;
    }
    // the signature may run over several lines: find the line that ends it
    let k = i;
    let params = m[3];
    while (k < lines.length - 1 && !/:\s*$/.test(lines[k].code)) {
      k++;
      params += ` ${lines[k].code.trim()}`;
    }
    const body = [];
    let end = k;
    for (let j = k + 1; j < lines.length; j++) {
      const next = lines[j];
      if (next.code.trim() === '' || next.inString) {
        body.push(next);
        continue;
      }
      if (next.indent <= row.indent) break;
      body.push(next);
      end = j;
    }
    while (body.length && body[body.length - 1].n > lines[end].n) body.pop();
    functions.push({ name: m[2], line: row.n, endLine: lines[end].n, indent: row.indent, isAsync: Boolean(m[1]), params: params.replace(/\)\s*(->.*)?:\s*$/, ''), decorators, body });
  }
  return functions;
}

/** True when a Python test file or function name follows the pytest or unittest convention. */
export function isPyTestFunction(fn) {
  return /^test_|^test$/.test(fn.name);
}
