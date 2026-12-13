import assert from 'node:assert/strict';
import test from 'node:test';
import { initialiseConfig } from '../../config/index.js';
import { closeDb, initDb } from '../../db/db.js';
test.before(async () => {
  await initDb('sqlite::memory:');
  await initialiseConfig();
});
test.after(async () => {
  await closeDb();
});
import { XtreamClient } from './api.js';
import { XtreamAddon } from './addon.js';
import { ManifestSchema, MetaSchema, StreamSchema } from '../../db/schemas.js';

test('Xtream manifest, pagination, search and movie/episode handoff', async (t) => {
  const login = {
    server: 'https://example.invalid',
    username: 'demo',
    password: 'fixture',
  };
  const addon = new XtreamAddon(login);
  t.mock.method(XtreamClient.prototype, 'account', async () => ({
    user_info: { auth: 1 },
  }));
  t.mock.method(XtreamClient.prototype, 'categories', async () => []);
  t.mock.method(
    XtreamClient.prototype,
    'library',
    async (type: string, kind: string) => {
      if (kind === 'categories')
        return [{ category_id: '3', category_name: 'Drama' }];
      if (kind === 'list')
        return Array.from({ length: 101 }, (_, i) => ({
          name: 'Café Noir ' + i,
          category_id: 3,
          series_id: i + 1,
          stream_id: i + 1,
          container_extension: 'mkv',
        }));
      return {
        info: {
          year: 2024,
          duration_secs: 6120,
          video: { height: 1080, codec_name: 'hevc' },
          audio: { codec_name: 'eac3', channel_layout: '5.1' },
        },
        episodes: {
          2: [
            {
              id: 56,
              episode_num: 2,
              title: 'Last',
              container_extension: 'avi',
            },
          ],
          1: [
            {
              id: '44',
              episode_num: '3',
              title: 'First',
              container_extension: 'mp4',
            },
          ],
        },
      };
    }
  );
  const manifest = ManifestSchema.parse(await addon.getManifest());
  assert.deepEqual(manifest.types, ['tv', 'movie', 'series']);
  for (const type of ['movie', 'series']) {
    const page = await addon.getCatalog(
      type,
      'xtream-' + type,
      'genre=Drama&search=cafe%20noir&skip=100'
    );
    assert.ok('metas' in page);
    assert.equal(page.metas.length, 1);
    const id = page.metas[0].id;
    const meta = MetaSchema.parse(await addon.getMeta(type, id));
    if (type === 'series')
      assert.deepEqual(
        meta.videos?.map((v) => v.title),
        ['First', 'Last']
      );
    const target = meta.videos?.[0].id ?? id;
    const streams = await addon.getStreams(type, target);
    assert.equal(
      streams[0].name,
      type === 'movie' ? 'Xtream VOD  •  1080p' : 'Xtream VOD'
    );
    assert.equal(
      streams[0].description,
      type === 'movie'
        ? 'Café Noir 100 (2024)\n1h 42m · HEVC · Dolby Digital Plus 5.1 · MKV'
        : 'Café Noir 100 (2024)\nS01E03 · First\nMP4'
    );
    assert.equal(
      StreamSchema.parse(streams[0]).url,
      login.server +
        '/' +
        type +
        '/demo/fixture/' +
        (type === 'movie' ? '101.mkv' : '44.mp4')
    );
    assert.deepEqual(await addon.getStreams(type, target + ':999'), []);
    assert.deepEqual(
      await new XtreamAddon({
        ...login,
        server: 'https://other.invalid',
      }).getStreams(type, target),
      []
    );
  }
});
