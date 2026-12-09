import { eq, lt } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type * as schema from "@/lib/db/schema";
import { gameweeks, rawSyncPayloads, syncRuns, teamGameweekStats, teams } from "@/lib/db/schema";
import { openRound } from "@/lib/necroporra";
import type { FantasyClient, Gameweek, StandingRow } from "@/lib/fantasy-client";
import { reconcileDepartures } from "./departures";
import { describeFailure } from "./failure";
import { decideNextRun } from "./next-run";

/**
 * The production database is `neon-http`, tests run against an in-process
 * PGlite instance (see `createTestDatabase`). Both extend Drizzle's
 * `PgDatabase` with a different driver-specific query-result kind, so this
 * type is generic over that to accept either without `any`.
 */
type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export type SyncResult = { weeksSynced: number[]; nextRunAt: Date };

const PAYLOAD_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * One sync run.
 *
 * Writes are plain sequential awaits — never wrapped in a database transaction and
 * never sent as a single batch: transactions work in tests but fail in production,
 * batching does the reverse. The upserts are idempotent, so a run that dies halfway
 * is corrected by the next one.
 *
 * Everything this reads about LaLiga arrives already mapped by `lib/fantasy-client/`.
 * No API-shaped type reaches here on purpose: the client is the only place that knows
 * what a field means, and the one time a raw entry crossed that line, the difference
 * between "the season so far" and "this week's score" crossed with it unexamined.
 */
export async function runSync(deps: {
  db: Db;
  client: FantasyClient;
  now: Date;
  runId: string;
  /**
   * Who asked for this run, and it is read back as much as it is written: `claimStandingsRun`
   * and the status bar tell the standings cadence from the sweep's by this string, and the
   * admin history prints it. `wake` is the watchdog reviving a chain that had stopped.
   */
  trigger: "schedule" | "manual" | "wake";
}): Promise<SyncResult> {
  const { db, client, now, runId, trigger } = deps;

  // `onConflictDoNothing` because the scheduled endpoint has already written this row:
  // there, the insert IS the collapse guard (`claimStandingsRun`), and it happens before
  // a client is built so that two deliveries cannot both get past it. Every other caller
  // — the manual button, the tests — still creates the row here.
  await db
    .insert(syncRuns)
    .values({ id: runId, trigger, status: "running" })
    .onConflictDoNothing();

  try {
    const week = await client.getCurrentWeek();

    // The Necroporra's round, opened from data this run already has. Deliberately here
    // rather than on a chain of its own: a second scheduled chain is a second thing that
    // can silently die, and this one already runs at least daily. `openRound` is
    // idempotent and refuses to reopen a round that has closed.
    //
    // Before the standings work below, and outside it: a week whose standings are not
    // yet worth recording is exactly the week whose poll needs to be open. Ordered so
    // that a failure to open the poll cannot cost us a sync — it throws into the same
    // catch, which marks the run failed and lets the chain retry, and the standings
    // upserts are idempotent anyway.
    await openRound(db, { gameweek: week.number, closesAt: week.opensAt, now });

    const existing = await db.select().from(teamGameweekStats);
    const settled = new Set(
      existing.filter((r) => !r.isProvisional).map((r) => r.gameweek),
    );

    // Every week up to the current one that we do not already hold as settled.
    const wanted: number[] = [];
    for (let w = 1; w <= week.number; w += 1) if (!settled.has(w)) wanted.push(w);

    const weeksSynced: number[] = [];
    for (const w of wanted) {
      const isCurrent = w === week.number;
      const live = isCurrent && week.isLive;
      const { rows, raw } = await client.getStanding(live ? undefined : w);
      if (rows.length === 0) continue;
      if (isCurrent && !live && !hasBeenPlayed(week, rows, now)) continue;

      // Only the current week's dates are reported, so a backfilled week leaves them
      // null; a later run that finds it current fills them in. Overwriting a known
      // pair with nulls is what the conditional spread avoids.
      const dates = isCurrent ? { opensAt: week.opensAt, closesAt: week.closesAt } : {};
      await db
        .insert(gameweeks)
        .values({ number: w, isLive: live, ...dates })
        .onConflictDoUpdate({ target: gameweeks.number, set: { isLive: live, ...dates } });

      for (const write of upsertTeams(db, rows)) await write;
      // Only the current week's table says who belongs to the league now.
      if (isCurrent) await reconcileDepartures(db, rows.map((r) => r.teamId), now);
      for (const write of upsertStats(db, rows, w, live)) await write;
      await db.insert(rawSyncPayloads).values({
        id: `${runId}-${w}`,
        endpoint: `standing/${live ? "live" : w}`,
        payload: raw,
      });

      weeksSynced.push(w);
    }

    // A settled round is not final: LaLiga revises one when a postponed fixture is played
    // weeks later (round 6, measured 2026-12-09), and the loop above never asks for a
    // settled week again. The table's season total is the cheap witness — one call — and
    // only between rounds, because while a round is live that total leaves the round out.
    // We cannot tell WHICH round moved, so a disagreement re-reads them all.
    const revised = week.isLive ? [] : await roundsToReread(db, client);
    if (revised.length > 0) {
      for (const w of revised) {
        if (weeksSynced.includes(w)) continue;
        const { rows, raw } = await client.getStanding(w);
        if (rows.length === 0) continue;
        for (const write of upsertStats(db, rows, w, false)) await write;
        await db.insert(rawSyncPayloads).values({
          id: `${runId}-${w}`,
          endpoint: `standing/${w}`,
          payload: raw,
        });
        weeksSynced.push(w);
      }
      weeksSynced.sort((a, b) => a - b);
    }

    await prunePayloads(db, now);

    const nextRunAt = decideNextRun(week, now);
    await db.update(syncRuns).set({
      status: "succeeded", finishedAt: new Date(), weeksSynced: weeksSynced.length,
    }).where(eq(syncRuns.id, runId));

    return { weeksSynced, nextRunAt };
  } catch (error) {
    await db.update(syncRuns).set({
      status: "failed",
      finishedAt: new Date(),
      error: describeFailure(error),
    }).where(eq(syncRuns.id, runId));
    throw error;
  }
}

/**
 * Whether the week the API still calls "current" has actually been played, and may
 * therefore be recorded as settled.
 *
 * Whether `week/current` waits for a round to open before naming it is not verified,
 * and cannot be probed from here — so the code has to be safe under either reading. A
 * round named early and written settled would land in the settled set for good: never
 * fetched again when it does go live, its live table lost and its team value null for
 * ever. That is the same permanent hole the provisional/settled split exists to
 * prevent, reached by a different door.
 *
 * Both signals must agree before we believe the round happened: its closing time is
 * behind us, and somebody scored something.
 */
function hasBeenPlayed(week: Gameweek, rows: StandingRow[], now: Date): boolean {
  const closed = week.closesAt.getTime() <= now.getTime();
  return closed && rows.some((row) => row.weekPoints !== 0);
}

export function upsertTeams(db: Db, rows: StandingRow[]) {
  return rows.map((row) =>
    db.insert(teams).values({
      id: row.teamId,
      managerId: row.managerId,
      managerName: row.managerName,
    }).onConflictDoUpdate({
      target: teams.id,
      set: { managerName: row.managerName },
    }),
  );
}

/**
 * `teamValue` and `teamPoints` describe CURRENT state — verified identical between a
 * past gameweek's response and today's — so they are only truthful for the week we
 * are observing live. A backfilled week writes null for both.
 *
 * When a live week later settles, the update deliberately does NOT touch those two
 * columns: the value we recorded while the week was live is the only reading we will
 * ever have for it, and overwriting it with null would destroy the very history this
 * slice exists to build.
 */
function upsertStats(db: Db, rows: StandingRow[], gameweek: number, live: boolean) {
  return rows.map((row) => {
    const measured = {
      teamId: row.teamId,
      gameweek,
      points: row.weekPoints,
      roundPosition: row.roundPosition,
      livePoints: row.livePoints,
      isProvisional: live,
      syncedAt: new Date(),
    };

    return db
      .insert(teamGameweekStats)
      .values({
        ...measured,
        teamValue: live ? row.teamValue : null,
        teamPoints: live ? row.teamPoints : null,
      })
      .onConflictDoUpdate({
        target: [teamGameweekStats.teamId, teamGameweekStats.gameweek],
        set: live
          ? { ...measured, teamValue: row.teamValue, teamPoints: row.teamPoints }
          : measured,
      });
  });
}

/**
 * Every settled round we hold, when the table's season total disagrees with their sum
 * for any team it names; otherwise none.
 *
 * Only teams the table names: a manager who has left keeps their rounds here and is
 * missing there. Only settled rows: a provisional one is a round still in play, which
 * the total leaves out.
 */
async function roundsToReread(db: Db, client: FantasyClient): Promise<number[]> {
  const { rows } = await client.getStanding();
  if (rows.length === 0) return [];

  const held = (await db.select().from(teamGameweekStats)).filter((r) => !r.isProvisional);
  const sums = new Map<string, number>();
  for (const r of held) sums.set(r.teamId, (sums.get(r.teamId) ?? 0) + r.points);

  const drifted = rows.some((row) => (sums.get(row.teamId) ?? 0) !== row.teamPoints);
  return drifted ? [...new Set(held.map((r) => r.gameweek))].sort((a, b) => a - b) : [];
}

/** Drops raw payloads past the retention window. They exist to debug a shape change, not to accumulate. */
async function prunePayloads(db: Db, now: Date) {
  const cutoff = new Date(now.getTime() - PAYLOAD_RETENTION_MS);
  await db.delete(rawSyncPayloads).where(lt(rawSyncPayloads.fetchedAt, cutoff));
}
