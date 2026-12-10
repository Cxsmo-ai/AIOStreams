import assert from 'node:assert/strict';
import test from 'node:test';
import { fingerprintProgressiveStreams } from './progressiveFingerprint.js';

test('identical progressive snapshots have identical fingerprints', () => {
  const streams = [{ name: 'Example', url: 'https://example.invalid/video' }];

  assert.equal(
    fingerprintProgressiveStreams(streams),
    fingerprintProgressiveStreams(structuredClone(streams))
  );
});

test('fingerprint notices NZB and native Usenet transport changes', () => {
  const first = [
    { name: 'Example', nzbUrl: 'https://example.invalid/one.nzb' },
  ];
  const second = [
    { name: 'Example', nzbUrl: 'https://example.invalid/two.nzb' },
  ];

  assert.notEqual(
    fingerprintProgressiveStreams(first),
    fingerprintProgressiveStreams(second)
  );
});

test('fingerprint notices torrent, streamData and subtitle changes', () => {
  const base = {
    name: 'Example',
    infoHash: 'a'.repeat(40),
    streamData: { service: { id: 'deepbrid', cached: false } },
    subtitles: [{ lang: 'en', url: 'https://example.invalid/subtitle.vtt' }],
  };

  assert.notEqual(
    fingerprintProgressiveStreams([base]),
    fingerprintProgressiveStreams([
      { ...base, streamData: { service: { id: 'deepbrid', cached: true } } },
    ])
  );
  assert.notEqual(
    fingerprintProgressiveStreams([base]),
    fingerprintProgressiveStreams([{ ...base, subtitles: [] }])
  );
  assert.notEqual(
    fingerprintProgressiveStreams([base]),
    fingerprintProgressiveStreams([{ ...base, fileIdx: 1 }])
  );
});

test('fingerprint notices ordering and late arrivals', () => {
  const first = [{ name: 'First' }];
  const cumulative = [{ name: 'First' }, { name: 'Late' }];

  assert.notEqual(
    fingerprintProgressiveStreams(first),
    fingerprintProgressiveStreams(cumulative)
  );
  assert.notEqual(
    fingerprintProgressiveStreams(cumulative),
    fingerprintProgressiveStreams([...cumulative].reverse())
  );
});
