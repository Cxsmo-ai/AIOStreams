import assert from 'node:assert/strict';
import test from 'node:test';
import { proxiedPlayKey } from './play.js';

test('proxied play dedupe keys do not retain signed URLs', () => {
  const signedUrl =
    'https://media.example.invalid/path?token=synthetic-secret&expires=123';
  const key = proxiedPlayKey('btih:synthetic-identity', signedUrl);

  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(key.includes('synthetic-secret'), false);
  assert.equal(key.includes('media.example.invalid'), false);
});

test('proxied play dedupe keys remain stable and distinguish identities', () => {
  const url = 'https://media.example.invalid/file?signature=one';

  assert.equal(
    proxiedPlayKey('release-a', url),
    proxiedPlayKey('release-a', url)
  );
  assert.notEqual(
    proxiedPlayKey('release-a', url),
    proxiedPlayKey('release-b', url)
  );
  assert.notEqual(
    proxiedPlayKey('release-a', url),
    proxiedPlayKey('release-a', `${url}-different`)
  );
});
