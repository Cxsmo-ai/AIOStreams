/**
 * Runs `run` one value at a time, keeping only the newest value that arrives
 * while a run is in progress. Progressive snapshots are cumulative, so the
 * skipped ones carry nothing the newest one does not.
 */
export function createLatestOnlyRunner<T>(
  run: (value: T) => Promise<void> | void
) {
  let pending: { value: T } | undefined;
  let active: Promise<void> | undefined;
  let failure: { error: unknown } | undefined;
  let closed = false;

  const start = (): void => {
    active = (async () => {
      try {
        while (pending) {
          const { value } = pending;
          pending = undefined;
          await run(value);
        }
      } catch (error) {
        failure = { error };
        pending = undefined;
      }
    })().then(() => {
      active = undefined;
      if (pending) start();
    });
  };

  return {
    push(value: T): void {
      if (failure) throw failure.error;
      if (closed) return;
      pending = { value };
      if (!active) start();
    },
    /** Drop anything not yet started and wait for the run in progress. */
    async close(): Promise<void> {
      closed = true;
      pending = undefined;
      await active;
      if (failure) throw failure.error;
    },
  };
}
