import { CredentialError } from "@/lib/fantasy-client";
import type { SyncResult } from "./index";
import { CREDENTIAL_FAILURE_INTERVAL_MS, nextRunAfterFailure } from "./next-run";

/**
 * `booked` says whether the failed run's successor reached QStash. It decides the
 * endpoint's answer (`failureStatus`): a chain that has its successor must not also ask
 * QStash to retry, or the retry books a second one.
 */
export type ScheduledRun<T extends { nextRunAt: Date } = SyncResult> =
  | { status: "succeeded"; result: T }
  | { status: "failed"; error: unknown; booked: boolean };

/**
 * Runs a sync and books its successor — whether or not the run worked.
 *
 * The self-scheduling chain is the only scheduler in the design. There is no cron: if
 * a run publishes nothing, nothing ever calls `/api/sync` again. A Zod parse error
 * after the next API change, a 5xx from LaLiga, a Neon blip, an expired credential or
 * a function timeout would all have ended it. QStash's delivery retries buy hours;
 * after that the portal stops syncing for good, silently, and only a person pressing
 * "Sync now" brings it back.
 *
 * So the successor is booked on both paths, and the caller still gets the failure to
 * report. It is booked ONCE: until 2026-11-17 the endpoint also answered 500 so that
 * QStash would retry the delivery, and every retry was a fresh run that booked a
 * successor of its own. One failed delivery became four chains, each failure multiplied
 * them again, and in six days of an expired credential they spent QStash's daily quota
 * by dawn — taking the watchdog's schedule down with it. `failureStatus` now asks for a
 * retry only when the booking itself failed, when it is the one recovery left.
 *
 * A credential failure backs off to `CREDENTIAL_FAILURE_INTERVAL_MS` at least: no retry
 * can fix it, only a person can, and the chain only needs to be alive when they do.
 *
 * The rebooking is itself allowed to fail without masking the original error: if
 * QStash is the thing that is down, there is nothing further to try, and the daily
 * cap in `decideNextRun` is what the next successful run restores.
 *
 * Generic over the run's result because there are two cadences now — the ten-minute
 * standings chain and the daily player sweep — and the reasoning above is identical
 * for both. `nextAfterFailure` is what differs: an hour for the sweep, five minutes
 * for the standings chain, whose live window is what a lost schedule would miss.
 */
export async function runAndSchedule<T extends { nextRunAt: Date }>(deps: {
  run: () => Promise<T>;
  schedule: (at: Date) => Promise<void>;
  now: Date;
  nextAfterFailure?: (now: Date) => Date;
}): Promise<ScheduledRun<T>> {
  try {
    const result = await deps.run();
    await deps.schedule(result.nextRunAt);
    return { status: "succeeded", result };
  } catch (error) {
    try {
      await deps.schedule(retryAt(error, deps.now, deps.nextAfterFailure ?? nextRunAfterFailure));
      return { status: "failed", error, booked: true };
    } catch {
      // Nothing left to do here. The run's own error is the one worth reporting.
      return { status: "failed", error, booked: false };
    }
  }
}

function retryAt(error: unknown, now: Date, nextAfterFailure: (now: Date) => Date): Date {
  const next = nextAfterFailure(now);
  if (!(error instanceof CredentialError)) return next;
  const floor = now.getTime() + CREDENTIAL_FAILURE_INTERVAL_MS;
  return next.getTime() >= floor ? next : new Date(floor);
}

/**
 * The HTTP status a QStash-delivered endpoint answers for a failed run.
 *
 * 2xx means "do not retry". That is right whenever the successor is booked — the booking
 * IS the retry, and a QStash retry on top of it forks the chain. Only a run whose booking
 * was lost needs QStash to deliver it again, so only that one answers 500.
 */
export function failureStatus(outcome: { booked: boolean }): number {
  return outcome.booked ? 200 : 500;
}

/** The text a caller shows for a failed run. */
export function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
