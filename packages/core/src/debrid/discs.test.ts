import test from 'node:test';
import assert from 'node:assert/strict';
import { discImages, discLabel } from './discs.js';
test('season disc images retain exact provider indexes without samples or partial files', () => {
  const files = [
    'Disc1.ISO',
    'Disc2.iso',
    'sample.iso',
    'feature.mkv',
    'partial.iso',
    'BDMV/STREAM/00001.m2ts',
  ].map((name, index) => ({ name, index, size: 1000, complete: index !== 4 }));
  assert.deepEqual(
    discImages([...files, ...files]).map((f) => f.index),
    [0, 1]
  );
});
test('disc labels require file evidence, never promising menu playback', () => {
  const release =
    'The.Sopranos.Season.1.UHD.BluRay.2160p.HEVC.Atmos.TrueHD7.1-MTeam';
  assert.equal(
    discLabel('Disc1.iso', release),
    'UHD Blu-ray ISO · Disc 1 · Interactive menus unverified'
  );
  assert.equal(discLabel(release + '.mkv', release), '');
  assert.equal(
    discLabel('BDMV/STREAM/00001.m2ts', release),
    'M2TS clip · No interactive menus'
  );
  assert.equal(discLabel('DVD.iso'), 'Disc ISO · Interactive menus unverified');
});
