import { Router } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { discSession, discLink } from '@aiostreams/core';

const router: Router = Router();
router.use('/:key', async (req, res) => {
  res.set({
    'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  const session = discSession(req.params.key);
  if (!session) return res.sendStatus(404);
  const files = session.disc.files;
  const root = req.baseUrl;
  try {
    const path = req.path
      .split('/')
      .filter(Boolean)
      .map(decodeURIComponent)
      .join('/');
    const file = files.get(path);
    const dir = path ? path + '/' : '';
    if (!file && ![...files.keys()].some((k) => k.startsWith(dir)))
      return res.sendStatus(404);
    res.set({
      DAV: '1',
      Allow: 'OPTIONS, GET, HEAD, PROPFIND',
      'Accept-Ranges': 'bytes',
    });
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    if (req.method === 'PROPFIND') {
      const depth = req.get('depth') ?? '1';
      if (depth !== '0' && depth !== '1') return res.sendStatus(403);
      const names = new Set([path]);
      if (!file && depth === '1')
        for (const k of files.keys())
          if (k.startsWith(dir))
            names.add(dir + k.slice(dir.length).split('/')[0]);
      const entries = [...names].map((n) => {
        const entry = files.get(n);
        const href =
          root +
          '/' +
          n.split('/').map(encodeURIComponent).join('/') +
          (!entry && n ? '/' : '');
        const props = entry
          ? '<D:resourcetype/><D:getcontentlength>' +
            entry.size +
            '</D:getcontentlength>'
          : '<D:resourcetype><D:collection/></D:resourcetype>';
        return (
          '<D:response><D:href>' +
          href +
          '</D:href><D:propstat><D:prop>' +
          props +
          '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>'
        );
      });
      return res
        .status(207)
        .type('application/xml')
        .send(
          '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">' +
            entries.join('') +
            '</D:multistatus>'
        );
    }
    if (!['GET', 'HEAD'].includes(req.method)) return res.sendStatus(405);
    if (!file)
      return req.method === 'HEAD'
        ? res.status(200).end()
        : res.sendStatus(405);
    res.type(/\.m2ts$/i.test(path) ? 'video/mp2t' : 'application/octet-stream');
    const range = req.range(file.size);
    if (
      range !== undefined &&
      (typeof range === 'number' ||
        range.type !== 'bytes' ||
        range.length !== 1)
    ) {
      return res
        .status(416)
        .set('Content-Range', 'bytes */' + file.size)
        .end();
    }
    const part = range?.[0];
    const expected = part
      ? 'bytes ' + part.start + '-' + part.end + '/' + file.size
      : undefined;
    const length = part ? part.end - part.start + 1 : file.size;
    const headers = () => {
      res.status(part ? 206 : 200).set('Content-Length', String(length));
      if (expected) res.set('Content-Range', expected);
    };
    if (req.method === 'HEAD' || !length) {
      headers();
      return res.end();
    }
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const read = async (renew: boolean) =>
      fetch(await discLink(session, file.id, renew), {
        signal: controller.signal,
        redirect: 'error',
        headers: {
          'Accept-Encoding': 'identity',
          ...(part ? { Range: 'bytes=' + part.start + '-' + part.end } : {}),
        },
      });
    let response = await read(false);
    if ([401, 403].includes(response.status)) {
      await response.body?.cancel();
      response = await read(true);
    }
    if (
      !response.body ||
      response.status !== (part ? 206 : 200) ||
      (expected && response.headers.get('content-range') !== expected) ||
      (response.headers.has('content-length') &&
        Number(response.headers.get('content-length')) !== length)
    ) {
      console.warn(
        '[disc] upstream response',
        response.status,
        Number(response.headers.get('content-length')),
        length
      );
      await response.body?.cancel();
      return res.sendStatus(502);
    }
    headers();
    await pipeline(
      Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      res
    );
  } catch (err) {
    console.warn(
      '[disc] read failed',
      err instanceof Error ? err.name : 'unknown'
    );
    if (!res.headersSent) res.sendStatus(502);
    else res.destroy();
  }
});
export default router;
