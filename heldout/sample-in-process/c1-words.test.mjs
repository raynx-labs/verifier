// HELD OUT. Criterion C1 of the in-process sample: words are joined in lower case by single hyphens.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadSlugify } from './in-process-helpers.mjs';

const slugify = await loadSlugify();

test('words are joined by one hyphen in lower case', () => {
  assert.equal(slugify('Paginated List Endpoint'), 'paginated-list-endpoint');
});

test('several spaces in a row give one hyphen', () => {
  assert.equal(slugify('two   wide    gaps'), 'two-wide-gaps');
});
