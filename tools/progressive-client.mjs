#!/usr/bin/env node
/**
 * Reference client for progressive results (docs/progressive-streams.md) and a
 * measuring tool.
 *
 *   node tools/progressive-client.mjs <manifest-url> <titles.txt> [--v1] [--compare] [--out report.json]
 *
 * titles.txt holds one "<type> <id> [label]" per line. URLs are never printed.
 */
import { readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { pathToFileURL } from 'node:url';

export function createView() {
  const streams = new Map();
  let order = [];
  return {
    apply(event) {
      if (event.event === 'patch') {
        for (const key of event.remove) streams.delete(key);
        for (const { k, stream } of event.upsert) streams.set(k, stream);
        if (event.order) order = event.order;
      } else if (event.event === 'snapshot' || event.streams) {
        // v1 carries no keys; identify rows the way a naive client would.
        streams.clear();
        order = event.streams.map((s) =>
          [s.url, s.infoHash, s.fileIdx, s.name, s.description].join('\u0000')
        );
        event.streams.forEach((s, i) => streams.set(order[i], s));
      }
    },
    keys: () => [...order],
    list: () => order.map((key) => streams.get(key)),
  };
}

function get(url, headers, signal) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https:') ? https : http;
    client.get(url, { headers, signal }, resolve).on('error', reject);
  });
}

/** Read one progressive response, calling onEvent for every line. */
export async function readProgressive(url, onEvent, { signal } = {}) {
  const res = await get(url, { 'accept-encoding': 'gzip' }, signal);
  if (res.statusCode !== 200) throw new Error(`http-${res.statusCode}`);
  let wireBytes = 0;
  res.on('data', (chunk) => (wireBytes += chunk.length));
  const body =
    res.headers['content-encoding'] === 'gzip'
      ? // pipeline, unlike pipe, fails the reader when the connection drops.
        pipeline(res, createGunzip(), () => {})
      : res;
  let buffer = '';
  let rawBytes = 0;
  body.setEncoding('utf8');
  for await (const chunk of body) {
    rawBytes += Buffer.byteLength(chunk);
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) onEvent(JSON.parse(line));
    }
  }
  return { wireBytes, rawBytes };
}

export async function measure(base, type, id, { v1 = false } = {}) {
  const view = createView();
  const started = performance.now();
  const at = () => Math.round(performance.now() - started);
  const result = {
    firstResultMs: null,
    completeMs: null,
    updates: 0,
    total: 0,
    state: 'truncated',
    sources: {},
    ghosts: 0,
    seqGaps: 0,
    focusMoves: 0,
  };
  const everShown = new Set();
  let seq = 0;
  let top;
  const url = `${base}/stream-progressive/${type}/${encodeURIComponent(id)}.ndjson?fresh=1${v1 ? '' : '&pv=2'}`;
  const bytes = await readProgressive(url, (event) => {
    if (event.seq !== undefined && event.event !== 'hello') {
      if (event.seq !== seq + 1) result.seqGaps++;
      seq = event.seq;
    }
    if (event.event === 'source')
      result.sources[event.name] = [event.state, event.count, event.ms];
    if (event.event === 'error') result.state = 'error';
    view.apply(event);
    const keys = view.keys();
    if (event.event === 'patch' || event.event === 'snapshot') {
      result.updates++;
      if (keys.length) result.firstResultMs ??= at();
      for (const key of keys) everShown.add(key);
      // How often the first row changed: what a viewer about to press OK feels.
      if (top !== undefined && keys[0] !== top) result.focusMoves++;
      top = keys[0];
    }
    if (event.event === 'complete') {
      result.completeMs = at();
      result.firstResultMs ??= keys.length ? result.completeMs : null;
      result.state = event.state ?? 'ok';
    }
  });
  const final = new Set(view.keys());
  result.total = final.size;
  result.ghosts = [...everShown].filter((key) => !final.has(key)).length;
  return { ...result, ...bytes, final: view.list() };
}

/** Streams that identify the same playable thing, ignoring per-request URLs. */
const signature = (s) =>
  `${s.name}\u0000${s.description}\u0000${s.infoHash ?? ''}`;

async function main(argv) {
  const [manifest, list] = argv.filter((a) => !a.startsWith('--'));
  if (!manifest || !list)
    throw new Error(
      'usage: <manifest-url> <titles.txt> [--v1] [--compare] [--out file]'
    );
  const base = manifest.replace(/\/manifest\.json.*$/, '');
  const out = argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : null;
  const rows = [];
  for (const line of (await readFile(list, 'utf8')).split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue;
    const [type, id, ...label] = line.split(/\s+/);
    const row = { title: label.join(' ') || id, type, id };
    try {
      const { final, ...measured } = await measure(base, type, id, {
        v1: argv.includes('--v1'),
      });
      Object.assign(row, measured);
      if (argv.includes('--compare')) {
        const started = performance.now();
        const json = await (
          await fetch(`${base}/stream/${type}/${encodeURIComponent(id)}.json`)
        ).json();
        row.jsonMs = Math.round(performance.now() - started);
        row.jsonTotal = json.streams.length;
        const plain = new Set(json.streams.map(signature));
        const progressive = new Set(final.map(signature));
        row.onlyJson = [...plain].filter((s) => !progressive.has(s)).length;
        row.onlyProgressive = [...progressive].filter(
          (s) => !plain.has(s)
        ).length;
      }
    } catch (error) {
      row.state = `failed:${error.message.replace(/https?:\/\/\S+/g, '<url>')}`;
    }
    rows.push(row);
    console.log(
      `${row.title.padEnd(34)} ${String(row.state).padEnd(9)} first=${row.firstResultMs ?? '-'} done=${row.completeMs ?? '-'} n=${row.total ?? '-'} updates=${row.updates ?? '-'} wire=${row.wireBytes ?? '-'} raw=${row.rawBytes ?? '-'} ghosts=${row.ghosts ?? '-'} top=${row.focusMoves ?? '-'}` +
        (row.jsonMs
          ? ` json=${row.jsonMs}ms/${row.jsonTotal} diff=-${row.onlyJson}/+${row.onlyProgressive}`
          : '')
    );
    if (out) await writeFile(out, JSON.stringify(rows, null, 1));
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main(process.argv.slice(2));
}
