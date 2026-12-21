// HELD OUT. Criterion C2 of the in-process sample: signs and edge spaces leave no hyphen behind.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadSlugify } from './in-process-helpers.mjs';

const slugify = await loadSlugify();

test('signs are dropped and leave no hyphen at either end', () => {
  assert.equal(slugify('  ¡Hola, mundo!  '), 'hola-mundo');
});

test('text without letters or digits gives an empty slug', () => {
  assert.equal(slugify(' ?! '), '');
});
