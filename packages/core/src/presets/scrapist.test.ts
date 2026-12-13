import test from 'node:test';
import { liveManifest, channelQuery, channelPage } from './scrapistLive.js';

test('IPTV is opt-in, groups round trip and guide extras stay local', async () => {
  const manifestUrl = 'https://scrapist.tv/stremio/fixture/manifest.json';
  const [tv] = await ScrapistTVPreset.generateAddons(user, {
    manifestUrl,
    iptv: true,
  });
  assert.equal(tv.preset.options.iptv, true);
  assert.equal(tv.resultPassthrough, true);
  const catalog = {
    name: 'TV',
    id: 'one',
    type: 'tv',
    extra: [{ name: 'genre', options: ['UK News'] }],
  };
  const source = {
    types: ['tv'],
    resources: ['catalog'],
    catalogs: [catalog],
  } as Manifest;
  const view = liveManifest(source, true);
  assert.equal(view.behaviorHints?.epgProvider, true);
  assert.deepEqual(view.catalogs[0].extra?.[0].options, ['Scrapist · UK News']);
  assert.equal(liveManifest(source).catalogs[0].name, 'TV');
  assert.deepEqual(
    channelQuery(catalog, 'genre=Scrapist · UK News&date=2026-12-13'),
    {
      group: 'Scrapist · UK News',
      extras: 'genre=UK%20News',
      date: '2026-12-13',
    }
  );
  assert.equal(channelQuery(catalog, 'genre=unknown'), null);
  const videos = [
    {
      id: 'p',
      startTime: '2026-12-13T00:00:00Z',
      endTime: '2026-12-13T01:00:00Z',
    },
  ];
  const page = await channelPage(
    [
      { type: 'tv', id: 'c', name: 'News', videos },
      { type: 'movie', id: 'm', name: 'Other' },
    ],
    'Scrapist · UK News',
    '2026-12-13'
  );
  assert.equal(page.length, 1);
  assert.deepEqual(page[0].videos, videos);
  assert.deepEqual(page[0].genres, ['Scrapist · UK News']);
});
import type { Manifest } from '../db/schemas.js';

test('combined manifest exposes only TV and leaves shared data intact', () => {
  const input = {
    id: 'fixture',
    name: 'test',
    version: '1.0.0',
    types: ['movie', 'series', 'tv'],
    resources: [
      'catalog',
      'meta',
      'stream',
      'subtitles',
      { name: 'stream', types: ['movie'] },
    ],
    catalogs: [
      { id: 'a', type: 'movie' },
      { id: 'b', type: 'tv' },
    ],
  } as Manifest;
  const result = liveManifest(input);
  assert.deepEqual(
    result.catalogs?.map((row) => row.id),
    ['b']
  );
  assert.deepEqual(
    result.resources,
    ['catalog', 'meta', 'stream'].map((name) => ({ name, types: ['tv'] }))
  );
  assert.equal(input.catalogs?.length, 2);
});
import { initialiseConfig } from '../config/index.js';
import { initDb, closeDb } from '../db/db.js';
test.after(async () => {
  await closeDb();
});
test.before(async () => {
  await initDb('sqlite::memory:');
  await initialiseConfig();
});
import assert from 'node:assert/strict';
import type { UserData } from '../db/index.js';
import { ScrapistPreset, ScrapistTVPreset } from './scrapist.js';

const user = {
  services: [
    { id: 'torbox', enabled: true, credentials: { apiKey: 'fixture' } },
  ],
} as UserData;

test('Scrapist TV accepts only private Scrapist manifests and keeps formatting', async () => {
  const manifestUrl = 'https://scrapist.tv/stremio/fixture/manifest.json';
  const [tv] = await ScrapistTVPreset.generateAddons(user, { manifestUrl });
  assert.equal(tv.preset.type, 'scrapist-tv');
  assert.equal(tv.formatPassthrough, false);
  assert.ok(tv.resources?.includes('catalog'));
  await assert.rejects(
    ScrapistTVPreset.generateAddons(user, {
      manifestUrl: manifestUrl.replace('scrapist.tv', 'example.org'),
    })
  );
});

test('Scrapist search uses fixed Torznab and configured service', async () => {
  const [addon] = await ScrapistPreset.generateAddons(user, {
    name: 'Scrapist',
    services: ['torbox'],
    apiKey: 'sk_fixture',
    api: { url: 'https://example.org' },
  });
  assert.equal(addon.preset.type, 'scrapist');
  assert.equal(
    addon.preset.options.api.url,
    'https://scrapist.tv/api/torznab/api'
  );
  assert.equal(addon.formatPassthrough, false);
  assert.ok(addon.manifestUrl.includes('/builtins/torznab/'));
});
