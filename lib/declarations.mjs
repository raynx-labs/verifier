// Reads the "Declared facts" block of SUBMISSION.md: the few statements a student makes that the
// verifier can recompute. The task package's pre-push hook reads the same lines.

const FIELDS = {
  aiUsed: /^\s*[-*]\s*AI tools used\s*:\s*(.*)$/i,
  aiTools: /^\s*[-*]\s*AI tools\s*:\s*(.*)$/i,
  testsPassing: /^\s*[-*]\s*Tests passing\s*:\s*(.*)$/i,
  testsFailing: /^\s*[-*]\s*Tests failing\s*:\s*(.*)$/i,
  filesChanged: /^\s*[-*]\s*Files changed\s*:\s*(.*)$/i,
  criteriaDone: /^\s*[-*]\s*Criteria done\s*:\s*(.*)$/i,
};

function yesNo(value) {
  const v = value.trim().toLowerCase().replace(/[.`*_]/g, '');
  if (/^(yes|y|true)$/.test(v)) return true;
  if (/^(no|n|none|false)$/.test(v)) return false;
  return null;
}

function count(value) {
  const m = /^\s*`?(\d{1,6})`?\s*$/.exec(value);
  return m ? Number(m[1]) : null;
}

/**
 * @param {string|null} text the content of SUBMISSION.md
 * @returns {{ present: boolean, aiUsed: boolean|null, aiTools: string[], testsPassing: number|null, testsFailing: number|null,
 *            filesChanged: number|null, criteriaDone: string[]|null, lines: Record<string, number>, raw: Record<string, string> }}
 * A line that is missing or still holds the template's placeholder gives null: no claim was made.
 */
export function parseDeclarations(text) {
  const out = { present: false, aiUsed: null, aiTools: [], testsPassing: null, testsFailing: null, filesChanged: null, criteriaDone: null, lines: {}, raw: {} };
  if (typeof text !== 'string') return out;
  let inComment = false;
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.includes('<!--')) inComment = true;
    const wasComment = inComment;
    if (line.includes('-->')) inComment = false;
    if (wasComment) return;
    for (const [key, re] of Object.entries(FIELDS)) {
      const m = re.exec(line);
      if (!m || out.lines[key]) continue;
      out.present = true;
      out.lines[key] = index + 1;
      out.raw[key] = m[1].trim();
    }
  });
  const raw = out.raw;
  if (raw.aiUsed !== undefined) out.aiUsed = yesNo(raw.aiUsed);
  if (raw.aiTools) out.aiTools = raw.aiTools.split(/[,;]/).map((s) => s.trim()).filter((s) => s && !/^(none|n\/a|-)$/i.test(s));
  if (raw.testsPassing !== undefined) out.testsPassing = count(raw.testsPassing);
  if (raw.testsFailing !== undefined) out.testsFailing = count(raw.testsFailing);
  if (raw.filesChanged !== undefined) out.filesChanged = count(raw.filesChanged);
  if (raw.criteriaDone) {
    const ids = raw.criteriaDone.match(/\bC\d+\b/gi);
    out.criteriaDone = ids ? [...new Set(ids.map((s) => s.toUpperCase()))] : /^(none|-)$/i.test(raw.criteriaDone) ? [] : null;
  }
  return out;
}
