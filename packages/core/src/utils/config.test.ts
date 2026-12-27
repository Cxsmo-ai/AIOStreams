import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
// Load the core entry point first; config.ts and the services import each other.
import '../index.js';
import { validateOption, type Option } from './config.js';
import { UserDataSchema } from '../db/schemas.js';
import { encryptString } from './crypto.js';

const encrypted = (value: string) => encryptString(value).data!;
const url = 'http://altmount:8080';

describe('service credential schema compatibility', () => {
  it('normalizes boolean service controls to their persisted string values', () => {
    const parsed = UserDataSchema.shape.services?.parse([
      {
        id: 'deepbrid',
        enabled: true,
        credentials: { apiKey: 'test-key', preCache: true },
      },
    ]);
    assert.equal(parsed?.[0]?.credentials.preCache, 'true');
  });

  it('does not coerce booleans supplied for text credentials', () => {
    const parsed = UserDataSchema.shape.services?.safeParse([
      { id: 'deepbrid', enabled: true, credentials: { apiKey: true, preCache: true } },
    ]);
    assert.equal(parsed?.success, false);
  });
});

const option = (type: 'string' | 'password' | 'url', extra = {}): Option =>
  ({ id: 'url', name: 'URL', type, required: true, ...extra }) as Option;

describe('validateOption', () => {
  for (const type of ['string', 'password', 'url'] as const) {
    it(`never decrypts a ${type} value`, () => {
      const value = encrypted(url);
      assert.equal(validateOption(option(type), value), value);
    });

    it(`puts a forced value in place of a ${type} one`, () => {
      const forced = encrypted(url);
      assert.equal(
        validateOption(option(type, { forced }), 'http://other'),
        forced
      );
    });
  }

  it('leaves plain values alone', () => {
    assert.equal(validateOption(option('string'), url), url);
  });
});
