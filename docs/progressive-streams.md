# Progressive stream results

Opt-in for clients that want results as they arrive. The ordinary Stremio
`/stream/{type}/{id}.json` route is unchanged.

## Request

Take the manifest base URL and use

    {base}/stream-progressive/{type}/{id}.ndjson?pv=2

| Query     | Meaning                                                    |
| --------- | ---------------------------------------------------------- |
| `pv=2`    | Keyed changes (below). Without it, full snapshots (v1).    |
| `fresh=1` | Do not reuse a result finished in the last 60 s (refresh). |

The body is NDJSON: one JSON object per line. Ignore blank lines (heartbeats,
every 15 s when idle). The response is gzip-compressed, flushed per batch, when
the request sends `Accept-Encoding: gzip`.

## Events

Every event has `event` and an increasing `seq`.

- `hello`: `version: 2`, `heartbeatMs`, `joined` (true if the scrape was already
  running or just finished). A server without v2 replies `version: 1`.
- `source`: `id`, `name`, `state` (`running`, `done`, `empty`, `error`, `cut_off`),
  `count` (raw results, before filtering), `ms`, `error` (a kind, not a message).
- `patch`: `upsert: [{k, stream}]`, `remove: [k]`, and `order: [k]` when the
  order changed. `stream` is a normal Stremio stream object.
- `complete`: `state` (`ok`, or `partial` if a source failed), `total`,
  `failed` (source ids), `elapsedMs`. Authoritative even when `total` is 0.
- `error`: `code`, `retryable`. Keep what is on screen and offer a retry.

A response that ends with neither `complete` nor `error` was cut off.

## Applying a patch

Apply a whole line before redrawing:

    remove each k; set streams[k] = stream for each upsert;
    if order exists, order = it
    visible list = order.map(k => streams[k])

The server filters, deduplicates, sorts and limits; do not re-sort. Ignore
unknown events and fields.

## Reconnecting

Request the same URL again and start from an empty map. The first patch carries
everything found so far. The scrape keeps running for 20 s after the last
reader leaves (a `partial` result stays for 20 s too), and identical requests (same configuration, title and client
address) share one scrape.

## Recommended client behaviour

- Render the first patch at once; batch later redraws (about 100 ms).
- Keep focus and scroll anchored to a key, not a position. If the focused row
  is removed, focus its neighbour.
- Once the user is moving through the list, do not move the focused row: add
  new rows below it or behind a "new results" button until `complete`.
- Use an idle timeout of about three heartbeats, not a total timeout.
- If the progressive request fails, fetch `.json` and replace the list.

`tools/progressive-client.mjs` is a reference implementation and measuring tool.
