
import assert from 'node:assert/strict';
import test from 'node:test';
import { isNsfwContent, filterNsfwCatalogItems, fetchRawCatalogItems } from './catalog.js';
import { Wrapper } from './wrapper.js';
import { ExtrasParser } from '../utils/extras.js';

test('nonpaged TV rows load once without synthetic skip', async (t) => {
  const ctx = {
    addons: [{ instanceId: 'tv', manifestUrl: 'https://example.com/manifest.json',
      preset: { type: 'scrapist-tv' } }],
    manifests: { tv: { catalogs: [{ id: 'one', type: 'tv' }] } },
    userData: {},
  } as unknown as Parameters<typeof fetchRawCatalogItems>[0];
  const calls = t.mock.method(Wrapper.prototype, 'getCatalog', async () => [
    { id: 'station', name: 'News', type: 'tv' },
  ]);
  const page = (skip: number) => fetchRawCatalogItems(ctx, 'tv', 'one', 'tv', new ExtrasParser('skip=' + skip));
  assert.equal((await page(0)).items.length, 1);
  assert.equal((await page(1)).items.length, 0);
  assert.equal(calls.mock.callCount(), 1);
  assert.ok(!calls.mock.calls[0].arguments[2]);
});
import type { MetaPreview } from '../db/schemas.js';

test('isNsfwContent flags adult keywords in title, description, or genres', () => {
  assert.equal(isNsfwContent({ name: 'Clean Show', genres: ['Action', 'Drama'] }), false);
  assert.equal(isNsfwContent({ name: 'Secret Erotica Film', genres: ['Drama'] }), true);
  assert.equal(isNsfwContent({ name: 'Animation Special', genres: ['Hentai'] }), true);
  assert.equal(isNsfwContent({ name: 'Documentary', description: 'Explicit porn scene analysis', genres: ['Documentary'] }), true);
  assert.equal(isNsfwContent({ name: 'Adult Movie', isAdult: true }), true);
});

test('filterNsfwCatalogItems removes NSFW items while keeping clean ones', () => {
  const items: MetaPreview[] = [
    { id: 'tt1480669', type: 'series', name: 'Tower Prep', poster: 'https://img.com/tp.jpg' },
    { id: 'tt9999999', type: 'movie', name: 'Brazzers Special 18+', poster: 'https://img.com/xxx.jpg' },
    { id: 'tt0120338', type: 'movie', name: 'Titanic', poster: 'https://img.com/titanic.jpg' },
  ];
  const filtered = filterNsfwCatalogItems(items);
  assert.equal(filtered.length, 2);
  assert.deepEqual(filtered.map(i => i.name), ['Tower Prep', 'Titanic']);
});
