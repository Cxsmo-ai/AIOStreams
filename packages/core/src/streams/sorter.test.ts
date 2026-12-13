import assert from 'node:assert/strict';
import test from 'node:test';
import type { Addon, ParsedStream, UserData } from '../db/schemas.js';
import StreamSorter, { orderPreferredSources } from './sorter.js';
import type { StreamContext } from './index.js';

function torrentClaw(
  id: string,
  resolution: string,
  size: number,
  cached: boolean,
  presetId = 'torrentclaw'
): ParsedStream {
  return {
    id,
    addon: {
      name: presetId === 'torrentclaw' ? 'TorrentClaw' : 'TorrentClaw Usenet',
      manifestUrl: 'https://example.com/manifest.json',
      enabled: true,
      preset: {
        id: presetId,
        type: presetId === 'torrentclaw' ? 'torrentclaw' : 'deepbrid-usenet',
        options: {},
      },
      instanceId: presetId,
    } as Addon,
    type: 'debrid',
    service: { id: 'deepbrid', cached },
    size,
    parsedFile: { resolution } as ParsedStream['parsedFile'],
  } as ParsedStream;
}

function sorter(
  global: Array<{ key: string; direction: 'asc' | 'desc' }>,
  presets: Array<{ instanceId: string }> = []
) {
  const userData = {
    sortCriteria: { global },
    preferredResolutions: ['2160p', '1080p', '720p'],
    presets,
  } as UserData;
  return new StreamSorter(userData);
}

const movieContext = { type: 'movie', isAnime: false } as StreamContext;

test('wrapped NZBs keep indexer priority and pins stay within cache tiers', async () => {
  const pinned = sourceStream('uncached', 'Harbrr', false);
  pinned.addon.pinPosition = 'top';
  const nzb = sourceStream('nzb', 'Deepbrid', true);
  nzb.indexer = 'TorrentClaw';
  nzb.nzbUrl = 'https://example.com/fixture.nzb';
  const result = await sorter([]).sort([
    pinned, sourceStream('other', 'Other', true), nzb,
    sourceStream('tc', 'TorrentClaw', true),
  ], movieContext);
  assert.deepEqual(result.map(s => s.id), ['tc', 'nzb', 'other', 'uncached']);
});

function sourceStream(
  id: string,
  name: string,
  cached: boolean,
  presetType = 'custom'
): ParsedStream {
  return {
    id,
    addon: {
      name,
      identifier: name.toLowerCase(),
      manifestUrl: 'https://example.com/manifest.json',
      enabled: true,
      preset: { id, type: presetType, options: {} },
    } as Addon,
    service: { id: 'test', cached },
  } as ParsedStream;
}

test('prioritizes Harbrr, TorrentClaw, then TorrentClaw Usenet; all uncached stay last', () => {
  const result = orderPreferredSources([
    sourceStream('other-u', 'Other Indexer', false),
    sourceStream('tc-u', 'TorrentClaw Usenet', false, 'deepbrid-usenet'),
    sourceStream('harbrr-u', 'Harbrr', false),
    sourceStream('tc-c', 'TorrentClaw', true, 'torrentclaw'),
    sourceStream('other-c', 'Other Indexer', true),
    sourceStream('tc-us-c', 'TorrentClaw Usenet', true, 'deepbrid-usenet'),
    sourceStream('harbrr-c', 'Harbrr', true),
  ]);

  assert.deepEqual(
    result.map((stream) => stream.id),
    ['harbrr-c', 'tc-c', 'tc-us-c', 'other-c', 'harbrr-u', 'tc-u', 'other-u']
  );
});

test('TorrentClaw streams obey configured cached-first ordering', async () => {
  const streams = [
    torrentClaw('uncached-2160', '2160p', 20_000_000_000, false),
    torrentClaw('cached-720', '720p', 2_000_000_000, true),
    torrentClaw('cached-1080-small', '1080p', 4_000_000_000, true),
    torrentClaw('cached-1080-large', '1080p', 8_000_000_000, true),
  ];

  const result = await sorter([
    { key: 'cached', direction: 'desc' },
    { key: 'resolution', direction: 'desc' },
    { key: 'size', direction: 'desc' },
  ]).sort(streams, movieContext);

  assert.deepEqual(
    result.map((stream) => stream.id),
    ['cached-1080-large', 'cached-1080-small', 'cached-720', 'uncached-2160']
  );
});

test('TorrentClaw resolution ordering does not cross configured addon groups', async () => {
  const streams = [
    torrentClaw('torrentclaw-2160', '2160p', 20_000_000_000, true),
    torrentClaw('deepbrid-1080', '1080p', 9_000_000_000, true, 'deepbrid'),
  ];

  const result = await sorter(
    [
      { key: 'addon', direction: 'desc' },
      { key: 'resolution', direction: 'desc' },
      { key: 'size', direction: 'desc' },
    ],
    [{ instanceId: 'torrentclaw' }, { instanceId: 'deepbrid' }]
  ).sort(streams, movieContext);

  assert.deepEqual(
    result.map((stream) => stream.id),
    ['torrentclaw-2160', 'deepbrid-1080']
  );
});
