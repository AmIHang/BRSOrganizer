import type { Core, ExternalSource, SourceStatus, SyncResult } from '@brsorganizer/core';
import type { Logger } from 'pino';

export interface SyncAllResult {
  results: SyncResult[];
  status: SourceStatus;
}

export interface Scheduler {
  start(): void;
  stop(): void;
  /** Runs a sync now; concurrent callers share the same run. Re-arms the timer afterwards. */
  runNow(): Promise<SyncAllResult>;
  nextRunAt(): Date | null;
  /** Re-reads the interval (after a settings change). `runSoon` also syncs shortly. */
  reschedule(options?: { runSoon?: boolean }): void;
}

export interface SchedulerOptions {
  core: Core;
  logger: Logger;
  /** Delay of the first sync after start and of `runSoon`. */
  initialDelayMs?: number;
  /**
   * Is the user working on a PR right now (e.g. a local clone)? Then the PR sources are also
   * synced every `fastIntervalMs` between the full syncs.
   */
  activePrs?: () => boolean;
  fastIntervalMs?: number;
}

const PR_SOURCES: readonly ExternalSource[] = ['github', 'tfs'];

export function createScheduler({
  core,
  logger,
  initialDelayMs = 3_000,
  activePrs = () => false,
  fastIntervalMs = 60_000,
}: SchedulerOptions): Scheduler {
  let timer: NodeJS.Timeout | null = null;
  let next: Date | null = null;
  let nextFull = 0;
  let running: Promise<SyncAllResult> | null = null;
  let started = false;

  const intervalMs = () => core.settings.get().syncIntervalMinutes * 60_000;
  // Timer bookkeeping runs on the same clock as setTimeout; `next` is shown via the core clock.
  const nowMs = () => Date.now();

  const log = (r: SyncAllResult) => {
    for (const res of r.results) {
      const fields = {
        source: res.source,
        added: res.added,
        updated: res.updated,
        closed: res.closed,
        reopened: res.reopened,
      };
      if (res.ok) logger.info(fields, 'sync finished');
      else logger.warn({ ...fields, error: res.error }, 'sync failed');
    }
    return r;
  };

  /** `fullDelayMs` moves the next full sync; without it only the fast lane is re-planned. */
  const arm = (fullDelayMs?: number) => {
    if (!started) return;
    if (timer) clearTimeout(timer);
    if (fullDelayMs !== undefined) nextFull = nowMs() + fullDelayMs;
    const untilFull = Math.max(0, nextFull - nowMs());
    const delayMs = activePrs() ? Math.min(fastIntervalMs, untilFull) : untilFull;
    next = new Date(core.clock.now().getTime() + delayMs);
    timer = setTimeout(() => {
      if (nowMs() >= nextFull) {
        runNow().catch((err: unknown) => logger.error({ err }, 'scheduled sync crashed'));
      } else {
        runFast();
      }
    }, delayMs);
    timer.unref();
  };

  const runFast = () => {
    timer = null;
    void core
      .syncAll(PR_SOURCES)
      .then(log)
      .catch((err: unknown) => logger.error({ err }, 'fast PR sync crashed'))
      .finally(() => {
        if (!running) arm();
      });
  };

  const runNow = (): Promise<SyncAllResult> => {
    if (running) return running;
    if (timer) clearTimeout(timer);
    timer = null;
    next = null;
    running = core
      .syncAll()
      .then(log)
      .finally(() => {
        running = null;
        arm(intervalMs());
      });
    return running;
  };

  return {
    start() {
      if (started) return;
      started = true;
      arm(initialDelayMs);
    },
    stop() {
      started = false;
      if (timer) clearTimeout(timer);
      timer = null;
      next = null;
    },
    runNow,
    nextRunAt: () => next,
    reschedule(options = {}) {
      if (running) return; // re-armed when the current run finishes
      arm(options.runSoon ? initialDelayMs : intervalMs());
    },
  };
}
