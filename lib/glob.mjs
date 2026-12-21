// Small path matcher: exact paths, folders, and globs with *, ? and **.

const GLOB_CHARS = /[*?]/;

export function normalisePath(p) {
  return String(p).trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/{2,}/g, '/');
}

export function globToRegExp(glob) {
  let g = normalisePath(glob);
  if (g.endsWith('/')) g += '**';
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

/** True when `path` is the pattern, is inside the pattern's folder, or matches its glob. */
export function matches(path, pattern) {
  const p = normalisePath(path);
  const g = normalisePath(pattern);
  if (!g) return false;
  if (!GLOB_CHARS.test(g)) {
    const folder = g.replace(/\/$/, '');
    return p === folder || p.startsWith(`${folder}/`);
  }
  return globToRegExp(g).test(p);
}

export function matchesAny(path, patterns) {
  return patterns.some((pattern) => matches(path, pattern));
}
