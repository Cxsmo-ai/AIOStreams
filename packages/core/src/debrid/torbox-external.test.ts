import assert from 'node:assert/strict';
import test from 'node:test';
import type { ParsedStream } from '../db/schemas.js';
import { externalTorboxHash } from './torbox-external.js';

const hash = 'a'.repeat(40);
const stream = (type: string, url: string) =>
  ({ url, addon: { preset: { type } } }) as unknown as ParsedStream;

test('reads a hash only from links whose layout is known', () => {
  assert.equal(
    externalTorboxHash(stream('meteor', `https://m.test/p/x/${hash}?a=1`)),
    hash
  );
  assert.equal(
    externalTorboxHash(stream('unknown', `https://m.test/p/${hash}`)),
    undefined
  );
  // Two candidates: no way to tell which is the torrent.
  assert.equal(
    externalTorboxHash(
      stream('comet', `https://m.test/${hash}/${'b'.repeat(40)}`)
    ),
    undefined
  );
});
