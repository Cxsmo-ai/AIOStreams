import type { Request, Response } from 'express';
import { createGzip, constants as zlib } from 'node:zlib';
import { waitForProgressiveDrain } from './progressiveStreamLifecycle.js';

/**
 * Line writer with optional gzip that flushes after every batch, so compression
 * never holds results back.
 */
export function createLineSink(
  req: Pick<Request, 'acceptsEncodings'>,
  res: Response
) {
  const gzip =
    req.acceptsEncodings('gzip') === 'gzip' ? createGzip() : undefined;
  res.setHeader('Vary', 'Accept-Encoding');
  if (gzip) {
    res.setHeader('Content-Encoding', 'gzip');
    gzip.pipe(res);
    res.once('close', () => gzip.destroy());
  }

  const open = () => !res.destroyed && !res.writableEnded;

  return {
    async write(text: string): Promise<void> {
      if (!open()) return;
      if (gzip) {
        gzip.write(text);
        await new Promise<void>((resolve) => {
          const done = () => {
            res.off('close', done);
            resolve();
          };
          res.once('close', done);
          gzip.flush(zlib.Z_SYNC_FLUSH, done);
        });
      } else {
        res.write(text);
      }
      if (open() && res.writableNeedDrain) await waitForProgressiveDrain(res);
    },
    end(): void {
      if (!open()) return;
      if (gzip) gzip.end();
      else res.end();
    },
  };
}
