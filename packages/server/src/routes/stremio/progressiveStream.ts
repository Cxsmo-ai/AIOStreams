import { Router, Request, Response, NextFunction } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import {
  AIOStreams,
  AIOStreamResponse,
  config as appConfig,
  createLogger,
  progressiveStreamAliases,
  progressiveStreamKey,
  shortHash,
  StremioTransformer,
  type ParsedStream,
  type ProgressiveSource,
} from '@aiostreams/core';
import { trackResource } from '../../middlewares/analytics.js';
import {
  observeProgressiveResponse,
  startProgressiveHeartbeat,
  waitForProgressiveDrain,
  PROGRESSIVE_HEARTBEAT_INTERVAL_MS,
} from './progressiveStreamLifecycle.js';
import { fingerprintProgressiveStreams } from './progressiveFingerprint.js';
import {
  DeltaReader,
  ProgressiveJobRegistry,
  type DeltaEntry,
  type ProgressiveJob,
} from './progressiveDelta.js';
import { createLineSink } from './progressiveSink.js';

const router: Router = Router();
const logger = createLogger('server');

/** Shortest gap between two patches to one reader; the first is immediate. */
const PATCH_INTERVAL_MS = 150;

const jobs = new ProgressiveJobRegistry({
  graceMs: 20_000,
  resultTtlMs: 60_000,
  maxJobs: 200,
});

interface StreamParams {
  type: string;
  id: string;
}

type ProgressiveEvent =
  | { event: 'hello'; version: 1 }
  | {
      event: 'snapshot';
      complete: false;
      streams: AIOStreamResponse['streams'];
    }
  | {
      event: 'complete';
      complete: true;
      streams: AIOStreamResponse['streams'];
    };

interface ResolveHandlers {
  isStopped: () => boolean;
  onSources?: (sources: ProgressiveSource[]) => void;
  onStreams: (
    streams: AIOStreamResponse['streams'],
    sourceOf: Map<object, ParsedStream>,
    complete: boolean
  ) => Promise<void> | void;
}

function wantsStreamData(req: Pick<Request, 'headers' | 'requestIp'>): boolean {
  const setting = appConfig.api.provideStreamData;
  if (setting === null) {
    return req.headers['user-agent']?.includes('AIOStreams/') ?? false;
  }
  return typeof setting === 'boolean'
    ? setting
    : setting.includes(req.requestIp || '');
}

/** Run one scrape, reporting each filtered view and finally the full result. */
async function resolveProgressive(
  userData: NonNullable<Request['userData']>,
  { type, id }: StreamParams,
  provideStreamData: boolean,
  signal: AbortSignal,
  handlers: ResolveHandlers,
  earlySubtitles = false
): Promise<void> {
  const stopped = () => signal.aborted || handlers.isStopped();
  const transformer = new StremioTransformer(userData);
  const aiostreams = await new AIOStreams(userData).initialise();
  if (stopped()) return;
  const disableAutoplay = await aiostreams.shouldStopAutoPlay(type, id);
  if (stopped()) return;

  // Added to the first rows that can have them: adding them only at the end
  // changed, and so re-sent, every row.
  let subtitleLookup: Promise<void> | undefined;
  let subtitles:
    | Awaited<ReturnType<typeof StremioTransformer.loadUniversalSubtitles>>
    | undefined;

  const transform = async (
    response: Parameters<StremioTransformer['transformStreams']>[0],
    complete: boolean
  ) => {
    const context = aiostreams.getStreamContext();
    if (!context) return false;
    const sourceOf = new Map<object, ParsedStream>();
    const formatterContext = context.toFormatterContext(response.data.streams);
    if (earlySubtitles && formatterContext.title) {
      subtitleLookup ??= StremioTransformer.loadUniversalSubtitles(
        formatterContext
      ).then((found) => {
        subtitles = found;
      });
      // Never hold back a partial view for them.
      if (complete) await subtitleLookup;
    }
    const transformed = await transformer.transformStreams(
      response,
      formatterContext,
      {
        provideStreamData,
        disableAutoplay,
        includeUniversalSubtitles: complete,
        universalSubtitles: subtitles,
        onStream: (output, source) => sourceOf.set(output, source),
      }
    );
    if (stopped()) return true;
    await handlers.onStreams(transformed.streams, sourceOf, complete);
    return true;
  };

  const response = await aiostreams.getStreams(
    id,
    type,
    false,
    async (partial) => {
      if (stopped()) return;
      if (partial.sources) handlers.onSources?.(partial.sources);
      if (partial.sourcesOnly) return;
      // Partial provider failures must not become clickable error cards; the
      // final response carries the authoritative errors.
      await transform({ ...partial, errors: [] }, false);
    },
    signal
  );
  if (stopped()) return;
  if (!(await transform(response, true))) {
    throw new Error('Stream context not available');
  }
}

function toEntries(
  streams: AIOStreamResponse['streams'],
  sourceOf: Map<object, ParsedStream>
): DeltaEntry[] {
  return streams.map((stream) => {
    const source = sourceOf.get(stream);
    return {
      // Error and statistics cards have no source stream.
      key: source
        ? progressiveStreamKey(source)
        : shortHash(`${stream.name}\u0000${stream.description}`),
      aliases: source && progressiveStreamAliases(source),
      json: JSON.stringify(stream),
    };
  });
}

function setStreamingHeaders(res: Response): void {
  res.status(200);
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Connection', 'keep-alive');
}

/** Protocol v2: see docs/progressive-streams.md. */
async function serveDelta(
  req: Request<StreamParams>,
  res: Response
): Promise<void> {
  const { type, id } = req.params;
  const userData = req.userData!;
  const provideStreamData = wantsStreamData(req);
  const jobKey = createHash('sha256')
    .update(
      JSON.stringify([userData, type, id, provideStreamData, req.requestIp])
    )
    .digest('hex');

  setStreamingHeaders(res);
  const sink = createLineSink(req, res);
  res.flushHeaders();

  const { job, joined, release } = jobs.acquire(
    jobKey,
    async (job: ProgressiveJob, signal) => {
      try {
        await resolveProgressive(
          userData,
          { type, id },
          provideStreamData,
          signal,
          {
            isStopped: () => false,
            onSources: (sources) => job.setSources(sources),
            onStreams: (streams, sourceOf, complete) => {
              const entries = toEntries(streams, sourceOf);
              if (complete) job.complete(entries);
              else job.setEntries(entries);
            },
          },
          true
        );
      } catch (error) {
        if (!signal.aborted) {
          logger.warn(
            { code: 'PROGRESSIVE_REQUEST_FAILED' },
            'progressive stream request failed'
          );
        }
        job.fail();
      }
    },
    req.query.fresh === '1'
  );

  let closed = false;
  let wake: (() => void) | undefined;
  const notify = () => wake?.();
  const unsubscribe = job.subscribe(notify);
  const lifecycle = observeProgressiveResponse(res, () => {
    closed = true;
    notify();
  });

  try {
    const reader = new DeltaReader();
    await sink.write(
      `${JSON.stringify({ event: 'hello', version: 2, seq: 0, joined, heartbeatMs: PROGRESSIVE_HEARTBEAT_INTERVAL_MS })}\n`
    );
    while (!closed) {
      const version = job.version;
      const lines = reader.frames(job);
      if (lines.length) await sink.write(`${lines.join('\n')}\n`);
      if (reader.done) break;
      if (lines.some((line) => line.startsWith('{"event":"patch"'))) {
        // Let changes collect instead of sending one patch per provider batch.
        await new Promise((resolve) => setTimeout(resolve, PATCH_INTERVAL_MS));
      }
      if (closed || job.version !== version) continue;
      const idle = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(
          () => resolve(true),
          PROGRESSIVE_HEARTBEAT_INTERVAL_MS
        );
        wake = () => {
          clearTimeout(timer);
          resolve(false);
        };
      });
      wake = undefined;
      if (idle) await sink.write('\n');
    }
    sink.end();
  } catch {
    // The reader went away mid-write; the shared job decides what happens next.
  } finally {
    unsubscribe();
    lifecycle.dispose();
    release();
  }
}

router.use(trackResource('stream'));

/**
 * Opt-in progressive results as NDJSON for any client that supports it. The
 * ordinary Stremio JSON endpoint is intentionally untouched.
 *
 * `?pv=2` sends keyed changes. Without it, every snapshot is a complete
 * cumulative view and the final event is the authoritative response.
 */
router.get(
  '/:type/:id.ndjson',
  async (req: Request<StreamParams>, res: Response, next: NextFunction) => {
    if (!req.userData) {
      res.status(200).json({
        event: 'complete',
        complete: true,
        streams: [],
      });
      return;
    }
    if (req.query.pv === '2') {
      try {
        await serveDelta(req, res);
      } catch (error) {
        if (!res.headersSent) next(error);
        else res.end();
      }
      return;
    }

    let closed = false;
    let stopHeartbeat = (): void => undefined;
    const controller = new AbortController();
    const requestTraceId = randomUUID();
    const requestStartedAt = Date.now();
    let terminalFrameBytes: number | undefined;
    let terminalFrameQueuedAt: number | undefined;
    let resolutionCompleted = false;

    setStreamingHeaders(res);
    res.flushHeaders();
    res.once('finish', () => {
      if (terminalFrameQueuedAt === undefined) return;
      logger.info(
        {
          requestTraceId,
          terminalFrameBytes,
          terminalWriteElapsedMs: terminalFrameQueuedAt - requestStartedAt,
          responseFinishElapsedMs: Date.now() - requestStartedAt,
        },
        'progressive terminal response finished'
      );
    });
    res.once('close', () => {
      if (res.writableFinished || !resolutionCompleted) return;
      logger.warn(
        {
          requestTraceId,
          terminalFrameQueued: terminalFrameQueuedAt !== undefined,
          terminalFrameBytes,
          terminalWriteElapsedMs:
            terminalFrameQueuedAt === undefined
              ? undefined
              : terminalFrameQueuedAt - requestStartedAt,
          responseCloseElapsedMs: Date.now() - requestStartedAt,
        },
        'progressive terminal response closed before finish'
      );
    });
    const responseLifecycle = observeProgressiveResponse(res, () => {
      closed = true;
      stopHeartbeat();
      controller.abort();
    });

    const writeEvent = async (event: ProgressiveEvent): Promise<void> => {
      if (closed || res.destroyed || res.writableEnded) return;
      const line = `${JSON.stringify(event)}\n`;
      const terminal = event.event === 'complete';
      if (terminal) terminalFrameBytes = Buffer.byteLength(line);
      const accepted = res.write(line);
      if (terminal) terminalFrameQueuedAt = Date.now();
      if (accepted) return;
      await waitForProgressiveDrain(res);
    };

    try {
      await writeEvent({ event: 'hello', version: 1 });
      if (responseLifecycle.isDisconnected()) return;
      if (!closed) stopHeartbeat = startProgressiveHeartbeat(res);

      let lastFingerprint = '';
      await resolveProgressive(
        req.userData,
        req.params,
        wantsStreamData(req),
        controller.signal,
        {
          isStopped: () => responseLifecycle.isDisconnected(),
          onStreams: async (streams, _sourceOf, complete) => {
            if (complete) {
              resolutionCompleted = true;
              await writeEvent({ event: 'complete', complete: true, streams });
              return;
            }
            if (streams.length === 0) return;
            const fingerprint = fingerprintProgressiveStreams(streams);
            if (fingerprint === lastFingerprint) return;
            lastFingerprint = fingerprint;
            await writeEvent({ event: 'snapshot', complete: false, streams });
          },
        }
      );
      if (!res.writableEnded) res.end();
    } catch (error) {
      if (closed || res.writableEnded) return;
      logger.warn(
        {
          requestTraceId,
          code: controller.signal.aborted
            ? 'PROGRESSIVE_REQUEST_ABORTED'
            : 'PROGRESSIVE_REQUEST_FAILED',
        },
        'progressive stream request failed'
      );
      // A client that has already received snapshots can safely fall back to
      // the ordinary endpoint. End the NDJSON response without pretending an
      // empty result is authoritative.
      res.end();
      if (!res.headersSent) next(error);
    } finally {
      stopHeartbeat();
      responseLifecycle.dispose();
    }
  }
);

export default router;
