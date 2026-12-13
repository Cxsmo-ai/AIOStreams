import assert from 'node:assert/strict';
import test from 'node:test';
import { hasTrueSpec } from './apply.js';

test('only confirmed TrueSpec takes precedence over metadata fallback', () => {
  assert.equal(
    hasTrueSpec({ extra: { torrentClaw: { trueSpec: true } } }),
    true
  );
  for (const trueSpec of [false, undefined, 'false']) {
    assert.equal(hasTrueSpec({ extra: { torrentClaw: { trueSpec } } }), false);
  }
  assert.equal(hasTrueSpec({}), false);
});
