import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { bdmvStreams, discTrees } from '@aiostreams/core';
import router from './disc.js';
const paths = [
  'BDMV/index.bdmv',
  'BDMV/MovieObject.bdmv',
  'BDMV/PLAYLIST/00001.mpls',
  'BDMV/CLIPINF/00001.clpi',
  'BDMV/STREAM/00001.m2ts',
  'BDMV/JAR/00001.jar',
  'BDMV/BDJO/00001.bdjo',
  'CERTIFICATE/id.bdmv',
];
const files = [1, 4].flatMap((d) =>
  paths.map((p, i) => ({
    id: d * 100 + i,
    size: 8,
    name: 'Pack/DISC_' + d + '/' + p,
  }))
);
test('independent disc trees, no backup-only or mixed disc matches', () => {
  assert.equal(discTrees(files).length, 2);
  assert.equal(
    discTrees(files.filter((f) => !f.name.includes('PLAYLIST'))).length,
    0
  );
  assert.equal(
    discTrees(
      files.map((f) => ({
        ...f,
        name: f.name.replace('BDMV/', 'BDMV/BACKUP/'),
      }))
    ).length,
    0
  );
});
test('disc route serves directory, index, certificate and range with isolated provider IDs', async (t) => {
  const app = express().use('/api/v1/debrid/disc', router);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, 'listening');
  const a = server.address();
  assert.ok(a && typeof a !== 'string');
  const base = 'http://127.0.0.1:' + a.port;
  const client = globalThis.fetch;
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string, init: RequestInit) => {
      const u = new URL(input);
      if (u.pathname.endsWith('/mylist'))
        return Response.json({ data: { id: 42, files } });
      if (u.pathname.endsWith('/requestdl')) {
        const nzb = u.pathname.includes('/usenet/');
        assert.equal(
          u.searchParams.get(nzb ? 'usenet_id' : 'torrent_id'),
          '42'
        );
        return Response.json({
          data:
            (nzb ? 'https://edge.tb-cdn.earth/' : 'https://cdn.torbox.app/') +
            (nzb ? '9' : '') +
            u.searchParams.get('file_id'),
        });
      }
      assert.equal(
        u.hostname,
        u.pathname.startsWith('/9') ? 'edge.tb-cdn.earth' : 'cdn.torbox.app'
      );
      if (new Headers(init.headers).get('range'))
        return new Response(u.pathname.slice(1), {
          status: 206,
          headers: { 'Content-Range': 'bytes 1-3/8' },
        });
      return new Response(u.pathname.slice(1).padStart(8, '0'));
    }
  );
  const sources = await bdmvStreams(base, 'fixture', '42', 'Sample');
  assert.equal(sources.length, 2);
  const news = await bdmvStreams(base, 'fixture', '42', 'Sample UHD', 'usenet');
  assert.equal(news.length, 2);
  assert.equal(news[0].type, 'usenet');
  assert.equal(sources[0].type, 'torrent');
  assert.notEqual(news[0].url, sources[0].url);
  assert.equal(await (await client(news[0].url!)).text(), '00009100');
  for (const [i, source] of sources.entries()) {
    assert.match(source.name!, /BD-J/);
    const url = source.url!;
    const root = url.split('/BDMV/')[0];
    assert.equal(
      (await client(url, { method: 'HEAD' })).headers.get('content-length'),
      '8'
    );
    const listing = await client(root + '/', {
      method: 'PROPFIND',
      headers: { Depth: '1' },
    });
    assert.equal(listing.status, 207);
    assert.match(await listing.text(), /CERTIFICATE/);
    assert.equal(await (await client(url)).text(), i ? '00000400' : '00000100');
    assert.equal(
      await (await client(root + '/CERTIFICATE/id.bdmv')).text(),
      i ? '00000407' : '00000107'
    );
    const clip = root + '/BDMV/STREAM/00001.m2ts';
    const range = await client(clip, { headers: { Range: 'bytes=1-3' } });
    assert.equal(range.status, 206);
    assert.equal(await range.text(), i ? '404' : '104');
    assert.equal(
      (await client(clip, { headers: { Range: 'bytes=12-' } })).status,
      416
    );
    assert.equal((await client(url, { method: 'DELETE' })).status, 405);
    assert.equal((await client(root + '/private')).status, 404);
  }
});
