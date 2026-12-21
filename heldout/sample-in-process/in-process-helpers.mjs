// HELD OUT. Shared by the in-process sample suite. This folder never enters a task package.
//
// This suite shows the weaker mode: the test files are copied next to the submission and the
// submission's code is loaded into the test process. It is kept for pure libraries, which have no
// process boundary to test across. The fixture is tests/fixtures/heldout-in-process/.

import plainAssert from 'node:assert';
import assert from 'node:assert/strict';
import nodeTest from 'node:test';

// The submission is loaded into this process, after this file. These objects are shared by
// everything in the process, so they are frozen first: code under test can then not swap an
// assertion, or the test function, for one that always passes.
for (const shared of [assert, plainAssert, nodeTest]) Object.freeze(shared);

export async function loadSlugify() {
  const module = await import(new URL('../src/slug.mjs', import.meta.url).href);
  assert.equal(typeof module.slugify, 'function', 'src/slug.mjs must export a function named slugify');
  return module.slugify;
}
