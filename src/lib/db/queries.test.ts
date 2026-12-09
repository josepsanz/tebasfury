import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "./testing";
import {
  gameweeks,
  marketListings,
  marketOperations,
  playerGameweekPoints,
  players,
  playerValueSnapshots,
  realTeams,
  roundLineupPlayers,
  roundLineups,
  squadMembers,
  syncRuns,
  teamGameweekStats,
  teams,
} from "./schema";
import {
  claimStandingsRun,
  loadPortraits,
  loadChainHeartbeats,
  loadLeagueStatus,
  claimPlayerSweep,
  loadLineupWeeks,
  loadRoundLineup,
  loadStoredLineupWeeks,
  markClaimedRunFailed,
  loadMarket,
  loadPlayer,
  loadPlayerCatalogue,
  loadSnapshots,
  loadTargets,
  loadPlayerExportExtras,
} from "./queries";
import { buildCatalogue } from "@/lib/domain/players";

describe("loadSnapshots", () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await createTestDatabase();
    await h.db.insert(teams).values([
      { id: "t1", managerId: 1, managerName: "Manager A" },
      { id: "t2", managerId: 2, managerName: "Manager B" },
      { id: "t3", managerId: 3, managerName: "Manager Gone", leftAt: new Date("2026-08-20T00:00:00Z") },
    ]);
    await h.db.insert(gameweeks).values([
      { number: 1, opensAt: new Date("2026-08-15T17:00:00Z"), closesAt: new Date("2026-08-18T01:00:00Z"), isLive: false },
      { number: 2, opensAt: new Date("2026-08-22T17:00:00Z"), closesAt: new Date("2026-08-25T01:00:00Z"), isLive: true },
    ]);
    await h.db.insert(teamGameweekStats).values([
      { teamId: "t1", gameweek: 1, points: 50, roundPosition: 1, isProvisional: false },
      { teamId: "t2", gameweek: 1, points: 10, roundPosition: 2, isProvisional: false },
      { teamId: "t1", gameweek: 2, points: 12, roundPosition: 2, isProvisional: true, livePoints: 12, teamValue: 250_000_000 },
      { teamId: "t2", gameweek: 2, points: 30, roundPosition: 1, isProvisional: true, livePoints: 30, teamValue: 210_000_000 },
    ]);
    await h.db.insert(syncRuns).values({
      id: "r1", trigger: "schedule", status: "succeeded",
      startedAt: new Date("2026-08-23T10:00:00Z"), finishedAt: new Date("2026-08-23T10:00:05Z"), weeksSynced: 1,
    });
    // A player sweep, later than the standings run above. It must not be what the
    // standings pages call their last sync: it wrote no snapshot of theirs.
    await h.db.insert(syncRuns).values({
      id: "s1", trigger: "players-schedule", status: "succeeded",
      startedAt: new Date("2026-08-24T04:00:00Z"),
      finishedAt: new Date("2026-08-24T04:00:20Z"),
    });
  });
  afterAll(async () => { await h.close(); });

  it("returns every snapshot with its team", async () => {
    const { snapshots, teams: refs } = await loadSnapshots(h.db);
    expect(snapshots).toHaveLength(4);
    expect(refs.map((t) => t.managerName).sort()).toEqual(["Manager A", "Manager B", "Manager Gone"]);
  });

  it("keeps a manager who has left out of the active teams, and in the full list", async () => {
    const { teams: all, activeTeams } = await loadSnapshots(h.db);
    expect(activeTeams.map((t) => t.id).sort()).toEqual(["t1", "t2"]);
    expect(all.map((t) => t.id)).toContain("t3");
  });

  it("reports the current gameweek and whether it is live", async () => {
    const { currentGameweek, isLive } = await loadSnapshots(h.db);
    expect(currentGameweek).toBe(2);
    expect(isLive).toBe(true);
  });

  it("reports when the last successful sync finished", async () => {
    const { lastSync } = await loadSnapshots(h.db);
    expect(lastSync?.toISOString()).toBe("2026-08-23T10:00:05.000Z");
  });

  it("ignores failed runs when reporting the last sync", async () => {
    await h.db.insert(syncRuns).values({
      id: "r2", trigger: "schedule", status: "failed",
      startedAt: new Date("2026-08-24T10:00:00Z"), finishedAt: new Date("2026-08-24T10:00:01Z"),
      error: "boom",
    });
    const { lastSync } = await loadSnapshots(h.db);
    expect(lastSync?.toISOString()).toBe("2026-08-23T10:00:05.000Z");
  });

  it("reports the last standings sync, not the last run of any kind", async () => {
    const { lastSync } = await loadSnapshots(h.db);
    expect(lastSync?.toISOString()).toBe("2026-08-23T10:00:05.000Z");
  });
});

describe("loadPlayerCatalogue", () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await createTestDatabase();
    await h.db.insert(teams).values({ id: "t1", managerId: 1, managerName: "Manager A" });
    await h.db.insert(players).values([
      { id: "p1", nickname: "Ada", position: "Midfielder", realTeamId: "rt1", status: "ok" },
      { id: "p2", nickname: "Bruno", position: "Forward", realTeamId: "rt2", status: "injured" },
    ]);
    await h.db.insert(playerValueSnapshots).values([
      { playerId: "p1", takenOn: "2026-09-06", value: 11_000_000 },
      { playerId: "p1", takenOn: "2026-09-07", value: 12_000_000 },
      { playerId: "p2", takenOn: "2026-09-07", value: 4_000_000 },
    ]);
    await h.db.insert(playerGameweekPoints).values([
      { playerId: "p1", gameweek: 1, points: 12 },
      { playerId: "p1", gameweek: 2, points: 28 },
      { playerId: "p2", gameweek: 1, points: 9 },
    ]);
    await h.db.insert(squadMembers).values({ teamId: "t1", playerId: "p1" });
    await h.db.insert(syncRuns).values({
      id: "s1", trigger: "players-schedule", status: "succeeded",
      startedAt: new Date("2026-09-07T04:00:00Z"),
      finishedAt: new Date("2026-09-07T04:00:20Z"),
    });
  });
  afterAll(async () => { await h.close(); });

  it("returns the latest value per player, not every snapshot ever taken", async () => {
    // By May this table is six hundred players times a season of days. Reading all of
    // it to find today's value is the difference between a page and a timeout.
    const { values } = await loadPlayerCatalogue(h.db);
    expect(values).toHaveLength(2);
    expect(values.find((v) => v.playerId === "p1")).toMatchObject({
      value: 12_000_000,
      takenOn: "2026-09-07",
    });
  });

  it("aggregates the points in the database rather than shipping every row", async () => {
    const { totals } = await loadPlayerCatalogue(h.db);
    expect(totals.find((t) => t.playerId === "p1")).toEqual({
      playerId: "p1",
      seasonPoints: 40,
      gameweeksRecorded: 2,
    });
  });

  it("names the owner of an owned player", async () => {
    const { ownership } = await loadPlayerCatalogue(h.db);
    expect(ownership).toEqual([
      {
        playerId: "p1",
        teamId: "t1",
        managerName: "Manager A",
        // Null until a sweep carrying them has run; this fixture predates one.
        buyoutClause: null,
        clauseLockedUntil: null,
        shielded: false,
      },
    ]);
  });

  it("carries the clause and its lock, which the view cannot work out for itself", async () => {
    // The clause is NOT a function of market value — an owner can raise their own — so
    // it can only come from the sweep. Reading it back is what proves the column is
    // wired all the way through rather than merely present.
    await h.db
      .update(squadMembers)
      .set({
        buyoutClause: 81_375_803,
        clauseLockedUntil: new Date("2026-09-18T21:27:45Z"),
        shielded: true,
      })
      .where(eq(squadMembers.playerId, "p1"));

    const { ownership } = await loadPlayerCatalogue(h.db);
    expect(ownership[0]).toMatchObject({
      buyoutClause: 81_375_803,
      clauseLockedUntil: new Date("2026-09-18T21:27:45Z"),
      shielded: true,
    });
  });

  it("reports whether ownership is known at all", async () => {
    // Before a sweep reads the squads, every player would look free. That is a
    // different statement from "nobody owns them", and the view must be able to tell.
    const { ownershipKnown } = await loadPlayerCatalogue(h.db);
    expect(ownershipKnown).toBe(true);
  });

  it("reports when the catalogue was last swept", async () => {
    const { lastSweep } = await loadPlayerCatalogue(h.db);
    expect(lastSweep?.toISOString()).toBe("2026-09-07T04:00:20.000Z");
  });
});

describe("loadPlayer", () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await createTestDatabase();
    await h.db.insert(teams).values({ id: "t1", managerId: 1, managerName: "Manager A" });
    await h.db.insert(players).values({
      id: "p1", nickname: "Ada", position: "Midfielder",
      realTeamId: "rt1", status: "ok",
    });
    await h.db.insert(playerValueSnapshots).values([
      { playerId: "p1", takenOn: "2026-09-06", value: 11_000_000 },
      { playerId: "p1", takenOn: "2026-09-07", value: 12_000_000 },
    ]);
    await h.db.insert(players).values({
      id: "p2", nickname: "Early", position: "Defender",
      realTeamId: "rt2", status: "ok",
    });
    await h.db.insert(playerGameweekPoints).values([
      { playerId: "p1", gameweek: 1, points: 12 },
      { playerId: "p1", gameweek: 2, points: 28 },
      // A fixture played ahead of the rest of the round, which LaLiga really does. This
      // player's week 4 is the season's furthest, and it belongs to somebody else.
      { playerId: "p2", gameweek: 4, points: 9 },
    ]);
    await h.db.insert(squadMembers).values({ teamId: "t1", playerId: "p1" });
    await h.db.insert(syncRuns).values({
      id: "s1", trigger: "players-schedule", status: "succeeded",
      startedAt: new Date("2026-09-07T04:00:00Z"),
      finishedAt: new Date("2026-09-07T04:00:20Z"),
    });
  });
  afterAll(async () => { await h.close(); });

  it("returns the player with their whole value and points history", async () => {
    const detail = await loadPlayer(h.db, "p1");
    expect(detail?.player.nickname).toBe("Ada");
    expect(detail?.values).toHaveLength(2);
    expect(detail?.points).toHaveLength(2);
    expect(detail?.owner?.managerName).toBe("Manager A");
  });

  it("reports when this player was last swept", async () => {
    const detail = await loadPlayer(h.db, "p1");
    expect(detail?.lastSweep?.toISOString()).toBe("2026-09-07T04:00:20.000Z");
  });

  it("reports ownership as known once any squad has been read", async () => {
    const detail = await loadPlayer(h.db, "p1");
    expect(detail?.ownershipKnown).toBe(true);
  });

  it("returns null for a player nobody has ever swept", async () => {
    expect(await loadPlayer(h.db, "nope")).toBeNull();
  });

  it("reports the season's furthest gameweek, not this player's", async () => {
    // The figure that keeps two players' charts on one axis. Reading it from p1's own
    // rows would give 2, and p1's chart would be two weeks wide while p2's was four.
    const detail = await loadPlayer(h.db, "p1");
    expect(detail?.points).toHaveLength(2);
    expect(detail?.seasonLastGameweek).toBe(4);
  });
});

describe("loadPlayer, before any squad has been read", () => {
  // Regression guard for Important 2: `replaceSquads` finding an empty `teams` table
  // (pressed "Sweep players" before any standings sync) or a `getSquad` call failing
  // mid-loop both leave every squad row absent while the player catalogue is full.
  // The page must not read that absence as "nobody owns this player" — that is a
  // fact the database cannot support until at least one squad has been recorded.
  let h: TestDatabase;
  beforeAll(async () => {
    h = await createTestDatabase();
    await h.db.insert(players).values({
      id: "p1", nickname: "Ada", position: "Midfielder",
      realTeamId: "rt1", status: "ok",
    });
  });
  afterAll(async () => { await h.close(); });

  it("does not report ownership as known when no squad has ever been read", async () => {
    const detail = await loadPlayer(h.db, "p1");
    expect(detail?.owner).toBeNull();
    expect(detail?.ownershipKnown).toBe(false);
  });
});

describe("club names", () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await createTestDatabase();
    // The ids and the name are the real ones from the committed fixtures: `F. Garcés`
    // is teamId "21" in players.json, and 21 is Deportivo Alavés in squad.json. This
    // is the mapping the whole slice exists to make, checked end to end.
    await h.db.insert(realTeams).values({
      id: "21",
      name: "Deportivo Alavés",
      slug: "deportivo-alaves",
      badgeUrl: null,
    });
    await h.db.insert(players).values([
      { id: "p1", nickname: "F. Garcés", position: "Defender", realTeamId: "21", status: "ok", imageUrl: null },
      { id: "p2", nickname: "Unplaced", position: "Forward", realTeamId: "99", status: "ok", imageUrl: null },
    ]);
  });
  afterAll(async () => { await h.close(); });

  it("resolves a club id to its name, from the database through to a catalogue row", async () => {
    const { players: records, totals, values, ownership, clubs } = await loadPlayerCatalogue(h.db);
    const rows = buildCatalogue({ players: records, totals, values, ownership, clubs });

    expect(clubs).toContainEqual({ id: "21", name: "Deportivo Alavés" });
    expect(rows.find((r) => r.id === "p1")?.clubName).toBe("Deportivo Alavés");
  });

  it("leaves a player whose club has never been observed without one", async () => {
    const { players: records, totals, values, ownership, clubs } = await loadPlayerCatalogue(h.db);
    const rows = buildCatalogue({ players: records, totals, values, ownership, clubs });
    expect(rows.find((r) => r.id === "p2")?.clubName).toBeNull();
  });

  it("gives the player page its club, and null when there is none", async () => {
    expect((await loadPlayer(h.db, "p1"))?.club).toEqual({ id: "21", name: "Deportivo Alavés" });
    expect((await loadPlayer(h.db, "p2"))?.club).toBeNull();
  });
});

describe("loadMarket", () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await createTestDatabase();
    await h.db.insert(teams).values([
      { id: "t1", managerId: 1, managerName: "Ada" },
      { id: "t2", managerId: 2, managerName: "Bruno" },
    ]);
    await h.db.insert(players).values({
      id: "p1", nickname: "F. Garcés", position: "Defender", realTeamId: "21", status: "ok", imageUrl: null,
    });
    await h.db.insert(marketOperations).values([
      { id: "op1", activityType: 31, actorManagerId: 1, playerId: "p1", amount: 2_000_000, occurredAt: new Date("2026-09-03T15:02:00Z") },
      { id: "op2", activityType: 33, actorManagerId: 1, playerId: "p1", amount: 2_500_000, occurredAt: new Date("2026-09-07T14:59:00Z") },
      { id: "op3", activityType: 6, actorManagerId: 2, playerId: null, amount: 5_700_000, weekNumber: 3, occurredAt: new Date("2026-09-01T02:34:00Z") },
    ]);
  });
  afterAll(async () => { await h.close(); });

  it("reads the operations newest first, with the names the portal knows", async () => {
    const { operations, managerNames, playerNames } = await loadMarket(h.db);
    expect(operations.map((o) => o.id)).toEqual(["op2", "op1", "op3"]);
    expect(managerNames.get(1)).toBe("Ada");
    expect(playerNames.get("p1")).toBe("F. Garcés");
  });

  it("reports how far back the log reaches, which is not how far back the feed does", async () => {
    // `firstSeenAt` is when WE captured an operation. It is the only honest answer to
    // "why does this sale show an unknown holding period", and Ruling 5 needs it.
    const { logBegan } = await loadMarket(h.db);
    expect(logBegan).toBeInstanceOf(Date);
  });
});

describe("loadLeagueStatus", () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await createTestDatabase();
  });
  afterAll(async () => {
    await h.close();
  });

  it("says nothing is known before the first sync, rather than inventing a gameweek", async () => {
    expect(await loadLeagueStatus(h.db)).toEqual({
      gameweek: null,
      isLive: false,
      lastSync: null,
    });
  });

  it("reports the latest gameweek, whether it is in play, and when standings last synced", async () => {
    await h.db.insert(gameweeks).values([
      { number: 4, isLive: false },
      { number: 5, isLive: true },
    ]);
    await h.db.insert(syncRuns).values([
      {
        id: "st-1",
        trigger: "schedule",
        status: "succeeded",
        startedAt: new Date("2026-09-09T01:00:00Z"),
        finishedAt: new Date("2026-09-09T01:00:04Z"),
      },
      // A later PLAYER sweep must not be mistaken for the standings clock: the status
      // bar is telling a reader how fresh the table in front of them is.
      {
        id: "pl-1",
        trigger: "players-schedule",
        status: "succeeded",
        startedAt: new Date("2026-09-09T04:00:00Z"),
        finishedAt: new Date("2026-09-09T04:00:20Z"),
      },
      // A failed run is not a sync.
      {
        id: "st-2",
        trigger: "schedule",
        status: "failed",
        startedAt: new Date("2026-09-09T05:00:00Z"),
        finishedAt: new Date("2026-09-09T05:00:01Z"),
      },
    ]);

    expect(await loadLeagueStatus(h.db)).toEqual({
      gameweek: 5,
      isLive: true,
      lastSync: new Date("2026-09-09T01:00:04Z"),
    });
  });
});

describe("claimStandingsRun", () => {
  let h: TestDatabase;
  const WINDOW = 2 * 60 * 1000;
  // The fork's own instant: gameweek 5's kickoff, where one booking arrived twice.
  const kickoff = new Date("2026-09-11T19:00:05Z");
  const after = (ms: number) => new Date(kickoff.getTime() + ms);

  beforeAll(async () => {
    h = await createTestDatabase();
  });
  afterAll(async () => {
    await h.close();
  });

  it("claims when nothing has run, and writes the run's own row", async () => {
    expect(
      await claimStandingsRun(h.db, {
        runId: "st-first",
        trigger: "schedule",
        now: kickoff,
        collapseWindowMs: WINDOW,
      }),
    ).toBe(true);

    const [row] = await h.db.select().from(syncRuns).where(eq(syncRuns.id, "st-first"));
    expect(row).toMatchObject({ trigger: "schedule", status: "running" });
    expect(row.startedAt).toEqual(kickoff);
  });

  it("refuses the twin that arrives while the first run is still in flight", async () => {
    // The race the whole design turns on. The first delivery has written a `running` row
    // and has no result yet; a guard that read finished runs would let this through, and
    // two reads racing two writes would let it through as well.
    expect(
      await claimStandingsRun(h.db, {
        runId: "st-twin",
        trigger: "schedule",
        now: after(70),
        collapseWindowMs: WINDOW,
      }),
    ).toBe(false);

    const rows = await h.db.select().from(syncRuns).where(eq(syncRuns.id, "st-twin"));
    expect(rows).toHaveLength(0);
  });

  it("claims again once the window has passed, so the surviving chain keeps going", async () => {
    expect(
      await claimStandingsRun(h.db, {
        runId: "st-next",
        trigger: "schedule",
        now: after(WINDOW),
        collapseWindowMs: WINDOW,
      }),
    ).toBe(true);
  });

  it("is not blocked by the player chain, which runs on its own cadence", async () => {
    await h.db.insert(syncRuns).values({
      id: "pl-recent",
      trigger: "players-schedule",
      status: "running",
      startedAt: after(WINDOW + 1000),
    });

    expect(
      await claimStandingsRun(h.db, {
        runId: "st-beside-sweep",
        trigger: "schedule",
        now: after(2 * WINDOW),
        collapseWindowMs: WINDOW,
      }),
    ).toBe(true);
  });

  it("is not blocked by a failed run, so QStash's retry of one still recovers", async () => {
    await h.db.insert(syncRuns).values({
      id: "st-failed",
      trigger: "schedule",
      status: "failed",
      startedAt: after(3 * WINDOW),
      finishedAt: after(3 * WINDOW + 1000),
    });

    expect(
      await claimStandingsRun(h.db, {
        runId: "st-recovery",
        trigger: "schedule",
        now: after(3 * WINDOW + 2000),
        collapseWindowMs: WINDOW,
      }),
    ).toBe(true);
  });
});

describe("markClaimedRunFailed", () => {
  let h: TestDatabase;
  const at = new Date("2026-09-14T10:00:00Z");

  beforeAll(async () => {
    h = await createTestDatabase();
  });
  afterAll(async () => {
    await h.close();
  });

  it("closes a run that failed before it could record anything itself", async () => {
    // The gap the claim opened: the row is written before the LaLiga client is built, so
    // an expired credential now throws with a `running` row already in the table. Left
    // alone it would sit there for ever, and the history would never show the one error
    // an admin most needs to see.
    await h.db.insert(syncRuns).values({
      id: "st-stuck",
      trigger: "schedule",
      status: "running",
      startedAt: new Date("2026-09-14T09:59:58Z"),
    });

    await markClaimedRunFailed(h.db, { runId: "st-stuck", now: at, error: "CredentialError: expired" });

    const [row] = await h.db.select().from(syncRuns).where(eq(syncRuns.id, "st-stuck"));
    expect(row).toMatchObject({ status: "failed", error: "CredentialError: expired" });
    expect(row.finishedAt).toEqual(at);
  });

  it("does not overwrite a run that recorded its own outcome", async () => {
    // `runSync` writes its own failure, with the detail this caller does not have. Only
    // a row still claiming to be running is this function's business.
    await h.db.insert(syncRuns).values({
      id: "st-own",
      trigger: "schedule",
      status: "failed",
      startedAt: new Date("2026-09-14T09:00:00Z"),
      finishedAt: new Date("2026-09-14T09:00:03Z"),
      error: "Parse error: gameweek",
    });

    await markClaimedRunFailed(h.db, { runId: "st-own", now: at, error: "something else" });

    const [row] = await h.db.select().from(syncRuns).where(eq(syncRuns.id, "st-own"));
    expect(row).toMatchObject({ error: "Parse error: gameweek" });
    expect(row.finishedAt).toEqual(new Date("2026-09-14T09:00:03Z"));
  });
});

describe("loadChainHeartbeats", () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await createTestDatabase();
  });
  afterAll(async () => {
    await h.close();
  });

  it("reports both chains silent before anything has ever run", async () => {
    expect(await loadChainHeartbeats(h.db)).toEqual({
      standingsAt: null,
      standingsError: null,
      sweepAt: null,
      isLive: false,
    });
  });

  it("counts a FAILED run as a heartbeat, because a failed run still books a successor", async () => {
    // The opposite of `claimStandingsRun`, which ignores failures because they did no
    // work. Here the question is whether the chain is alive, and a run that failed and
    // booked five minutes out is as alive as one that worked.
    await h.db.insert(syncRuns).values({
      id: "st-failed",
      trigger: "schedule",
      status: "failed",
      startedAt: new Date("2026-09-14T11:00:00Z"),
      finishedAt: new Date("2026-09-14T11:00:01Z"),
      error: "CredentialError: expired",
    });

    expect(await loadChainHeartbeats(h.db)).toMatchObject({
      standingsAt: new Date("2026-09-14T11:00:00Z"),
      // Read back so the watchdog can tell a credential back-off from a dead chain.
      standingsError: "CredentialError: expired",
    });
  });

  it("keeps the two chains' heartbeats apart", async () => {
    await h.db.insert(syncRuns).values({
      id: "pl-1",
      trigger: "players-schedule",
      status: "succeeded",
      startedAt: new Date("2026-09-14T09:00:00Z"),
      finishedAt: new Date("2026-09-14T09:00:20Z"),
    });

    expect(await loadChainHeartbeats(h.db)).toMatchObject({
      standingsAt: new Date("2026-09-14T11:00:00Z"),
      sweepAt: new Date("2026-09-14T09:00:00Z"),
    });
  });

  it("takes the newest run of each chain, and the latest gameweek's state", async () => {
    await h.db.insert(syncRuns).values({
      id: "st-manual",
      trigger: "manual",
      status: "succeeded",
      startedAt: new Date("2026-09-14T11:54:10Z"),
      finishedAt: new Date("2026-09-14T11:54:13Z"),
    });
    await h.db.insert(gameweeks).values([
      { number: 4, isLive: false },
      { number: 5, isLive: true },
    ]);

    expect(await loadChainHeartbeats(h.db)).toEqual({
      standingsAt: new Date("2026-09-14T11:54:10Z"),
      standingsError: null,
      sweepAt: new Date("2026-09-14T09:00:00Z"),
      isLive: true,
    });
  });
});

describe("loadStoredLineupWeeks", () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await createTestDatabase();
    await h.db.insert(teams).values([
      { id: "t1", managerId: 1, managerName: "Ada" },
      { id: "t2", managerId: 2, managerName: "Bruno" },
    ]);
    await h.db.insert(players).values({
      id: "p1",
      nickname: "p1",
      position: "Midfielder",
      realTeamId: "rt1",
      status: "ok",
    });
    await h.db.insert(roundLineups).values([
      { teamId: "t1", gameweek: 4, formation: "1-4-4-2", points: 55, snapshotTookOn: new Date("2026-08-25T20:00:00Z") },
      { teamId: "t2", gameweek: 5, formation: "1-4-3-3", points: 40, snapshotTookOn: new Date("2026-09-01T20:00:00Z") },
      // A header with no eleven behind it — what `writeLineup` leaves when a sweep dies
      // between its two statements. Not a fixture of a "third stored lineup": the whole
      // point of this describe block is that this one must NOT count as stored.
      { teamId: "t1", gameweek: 6, formation: "1-4-4-2", points: 0, snapshotTookOn: new Date("2026-09-08T20:00:00Z") },
    ]);
    await h.db.insert(roundLineupPlayers).values([
      { teamId: "t1", gameweek: 4, playerId: "p1", line: "midfield", weekPoints: 3, inIdeal: false },
      { teamId: "t2", gameweek: 5, playerId: "p1", line: "midfield", weekPoints: 5, inIdeal: false },
    ]);
  });
  afterAll(async () => {
    await h.close();
  });

  it("keys every stored lineup by team and gameweek", async () => {
    expect(await loadStoredLineupWeeks(h.db)).toEqual(new Set(["t1:4", "t2:5"]));
  });

  it("does not count a header with no player rows as stored", async () => {
    // `t1:6` has a `round_lineups` header (inserted above) and no `round_lineup_players`
    // rows — the shape a half-write leaves. Counting it as stored is Finding 1: it would
    // leave that pair skipped forever, with an empty pitch nothing else could recover.
    expect(await loadStoredLineupWeeks(h.db)).not.toContain("t1:6");
  });

  it("does not count a lineup whose total the settled round has since revised", async () => {
    // LaLiga revised round 6 weeks after it settled; the standings were read again, the
    // lineups never were. A disagreement between the two is the witness that this
    // pair is stale, so it must be asked for again.
    const db = await createTestDatabase();
    await db.db.insert(teams).values([
      { id: "t1", managerId: 1, managerName: "Ada" },
      { id: "t2", managerId: 2, managerName: "Bruno" },
    ]);
    await db.db.insert(players).values({ id: "p1", nickname: "p1", position: "Midfielder", realTeamId: "rt1", status: "ok" });
    await db.db.insert(gameweeks).values([{ number: 6, isLive: false }, { number: 7, isLive: true }]);
    const at = new Date("2026-09-08T20:00:00Z");
    await db.db.insert(roundLineups).values([
      { teamId: "t1", gameweek: 6, formation: "1-4-4-2", points: 37, snapshotTookOn: at },
      { teamId: "t2", gameweek: 6, formation: "1-4-4-2", points: 40, snapshotTookOn: at },
      { teamId: "t1", gameweek: 7, formation: "1-4-4-2", points: 10, snapshotTookOn: at },
    ]);
    await db.db.insert(roundLineupPlayers).values([
      { teamId: "t1", gameweek: 6, playerId: "p1", line: "midfield", weekPoints: 3, inIdeal: false },
      { teamId: "t2", gameweek: 6, playerId: "p1", line: "midfield", weekPoints: 3, inIdeal: false },
      { teamId: "t1", gameweek: 7, playerId: "p1", line: "midfield", weekPoints: 3, inIdeal: false },
    ]);
    await db.db.insert(teamGameweekStats).values([
      { teamId: "t1", gameweek: 6, points: 52, isProvisional: false },
      { teamId: "t2", gameweek: 6, points: 40, isProvisional: false },
      // A round still in play disagrees all the time; the live week is re-asked anyway.
      { teamId: "t1", gameweek: 7, points: 14, isProvisional: true },
    ]);

    expect(await loadStoredLineupWeeks(db.db)).toEqual(new Set(["t2:6", "t1:7"]));
    await db.close();
  });

  it("returns an empty set before anything has ever been captured", async () => {
    const empty = await createTestDatabase();
    expect(await loadStoredLineupWeeks(empty.db)).toEqual(new Set());
    await empty.close();
  });
});

describe("loadRoundLineup", () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await createTestDatabase();
    await h.db.insert(teams).values([{ id: "t1", managerId: 1, managerName: "Ada" }]);
    await h.db.insert(players).values([
      {
        id: "p1",
        nickname: "Courtois",
        position: "Goalkeeper",
        realTeamId: "rt1",
        status: "ok",
        imageUrl: "https://assets-fantasy.llt-services.com/players/p1.png",
      },
      { id: "p2", nickname: "Carvajal", position: "Defender", realTeamId: "rt1", status: "ok" },
      { id: "p3", nickname: "Bellingham", position: "Midfielder", realTeamId: "rt1", status: "ok" },
      { id: "p4", nickname: "Mbappé", position: "Forward", realTeamId: "rt1", status: "ok" },
    ]);
    await h.db.insert(roundLineups).values({
      teamId: "t1",
      gameweek: 4,
      formation: "4-4-2",
      points: 54,
      snapshotTookOn: new Date("2026-09-03T17:03:47Z"),
    });
    // Inserted out of line order, so a passing test proves the query sorted them
    // rather than merely echoing the order they were written in.
    await h.db.insert(roundLineupPlayers).values([
      { teamId: "t1", gameweek: 4, playerId: "p4", line: "striker", weekPoints: 9, inIdeal: false },
      { teamId: "t1", gameweek: 4, playerId: "p1", line: "goalkeeper", weekPoints: 7, inIdeal: false },
      { teamId: "t1", gameweek: 4, playerId: "p3", line: "midfield", weekPoints: 11, inIdeal: true },
      { teamId: "t1", gameweek: 4, playerId: "p2", line: "defender", weekPoints: 5, inIdeal: false },
    ]);
  });
  afterAll(async () => {
    await h.close();
  });

  it("carries each player's portrait, which the pitch draws", async () => {
    // The API has been sending these all along; the player page already uses them. A
    // player it has never pictured comes back null and the pitch draws initials.
    const lineup = await loadRoundLineup(h.db, { teamId: "t1", gameweek: 4 });
    expect(lineup?.players[0].imageUrl).toContain("/players/p1.png");
    expect(lineup?.players[1].imageUrl).toBeNull();
  });

  it("comes back with the eleven in line order and each player's name", async () => {
    const lineup = await loadRoundLineup(h.db, { teamId: "t1", gameweek: 4 });
    expect(lineup).toMatchObject({
      gameweek: 4,
      formation: "4-4-2",
      points: 54,
      snapshotTookOn: new Date("2026-09-03T17:03:47Z"),
    });
    expect(lineup?.players.map((p) => p.line)).toEqual([
      "goalkeeper",
      "defender",
      "midfield",
      "striker",
    ]);
    expect(lineup?.players.map((p) => p.nickname)).toEqual([
      "Courtois",
      "Carvajal",
      "Bellingham",
      "Mbappé",
    ]);
    expect(lineup?.players[2]).toMatchObject({
      playerId: "p3",
      weekPoints: 11,
      inIdeal: true,
    });
  });

  it("comes back null for a round nothing was stored for", async () => {
    expect(await loadRoundLineup(h.db, { teamId: "t1", gameweek: 99 })).toBeNull();
  });
});

describe("loadLineupWeeks", () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await createTestDatabase();
    await h.db.insert(teams).values([
      { id: "t1", managerId: 1, managerName: "Ada" },
      { id: "t2", managerId: 2, managerName: "Bruno" },
    ]);
    await h.db.insert(roundLineups).values([
      { teamId: "t1", gameweek: 3, formation: "1-4-3-3", points: 40, snapshotTookOn: new Date("2026-08-25T20:00:00Z") },
      { teamId: "t1", gameweek: 5, formation: "1-4-4-2", points: 60, snapshotTookOn: new Date("2026-09-08T20:00:00Z") },
      { teamId: "t1", gameweek: 4, formation: "1-3-4-3", points: 50, snapshotTookOn: new Date("2026-09-01T20:00:00Z") },
      // A different team's week — must not leak into t1's list.
      { teamId: "t2", gameweek: 6, formation: "1-4-4-2", points: 30, snapshotTookOn: new Date("2026-09-08T20:00:00Z") },
    ]);
  });
  afterAll(async () => {
    await h.close();
  });

  it("lists only this team's weeks, newest first", async () => {
    expect(await loadLineupWeeks(h.db, { teamId: "t1" })).toEqual([5, 4, 3]);
  });

  it("returns an empty list for a team with no lineups at all", async () => {
    expect(await loadLineupWeeks(h.db, { teamId: "t2-none" })).toEqual([]);
  });
});

describe("loadPortraits", () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await createTestDatabase();
    await h.db.insert(players).values([
      {
        id: "p1",
        nickname: "Courtois",
        position: "Goalkeeper",
        realTeamId: "rt1",
        status: "ok",
        imageUrl: "https://assets-fantasy.llt-services.com/players/p1.png",
      },
      { id: "p2", nickname: "Carvajal", position: "Defender", realTeamId: "rt1", status: "ok" },
    ]);
  });
  afterAll(async () => {
    await h.close();
  });

  it("answers for the players asked about, and only those", async () => {
    // The best eleven needs faces for one squad, not for the eight hundred players the
    // catalogue carries — those rows cross to the browser, and a URL each would be paid
    // for by every reader of /players.
    const portraits = await loadPortraits(h.db, ["p1", "p2"]);
    expect(portraits.get("p1")).toContain("/players/p1.png");
    expect(portraits.has("p2")).toBe(false);
  });

  it("asks for nobody and gets nobody, without hitting the database", async () => {
    expect(await loadPortraits(h.db, [])).toEqual(new Map());
  });
});

describe("loadTargets", () => {
  let h: TestDatabase;
  const readAt = new Date("2026-10-03T17:45:00Z");
  const closes = new Date("2026-10-04T17:00:00Z");

  beforeAll(async () => {
    h = await createTestDatabase();
    await h.db.insert(teams).values([{ id: "t2", managerId: 2, managerName: "Bruno" }]);
    await h.db.insert(players).values(
      [
        { id: "own", nickname: "Owned" },
        { id: "auc", nickname: "Auctioned" },
        { id: "nobody", nickname: "Nobody" },
      ].map((p) => ({ ...p, position: "Forward", realTeamId: "rt1", status: "ok" })),
    );
    await h.db.insert(squadMembers).values({ teamId: "t2", playerId: "own", buyoutClause: 7_000_000, clauseLockedUntil: null });
    await h.db.insert(marketListings).values({ playerId: "auc", kind: "league", expiresAt: closes, bids: 0, readAt });
    await h.db.insert(playerValueSnapshots).values([
      { playerId: "own", takenOn: "2026-09-19", value: 4_000_000 },
      { playerId: "own", takenOn: "2026-09-26", value: 5_000_000 },
      { playerId: "own", takenOn: "2026-09-30", value: 5_500_000 },
      { playerId: "own", takenOn: "2026-10-03", value: 6_000_000 },
      { playerId: "auc", takenOn: "2026-10-02", value: 2_000_000 },
      { playerId: "nobody", takenOn: "2026-10-03", value: 1_000_000 },
    ]);
    await h.db.insert(playerGameweekPoints).values([
      { playerId: "own", gameweek: 1, points: 2 },
      { playerId: "own", gameweek: 2, points: 4 },
      { playerId: "own", gameweek: 3, points: 6 },
    ]);
  });
  afterAll(async () => {
    await h.close();
  });

  it("gathers owned and listed players, and nobody else", async () => {
    const { inputs } = await loadTargets(h.db);
    expect(inputs.map((i) => i.playerId).sort()).toEqual(["auc", "own"]);
  });

  it("reads growth against the exact days seven and fourteen before the newest snapshot", async () => {
    const own = (await loadTargets(h.db)).inputs.find((i) => i.playerId === "own");
    expect(own).toMatchObject({ value: 6_000_000, value7DaysAgo: 5_000_000, value14DaysAgo: 4_000_000 });
  });

  it("leaves growth unknown when the comparison day was never swept", async () => {
    const auc = (await loadTargets(h.db)).inputs.find((i) => i.playerId === "auc");
    expect(auc).toMatchObject({ value: 2_000_000, value7DaysAgo: null, value14DaysAgo: null });
  });

  it("carries the owner, the listing and the points newest first", async () => {
    const { inputs } = await loadTargets(h.db);
    const own = inputs.find((i) => i.playerId === "own");
    const auc = inputs.find((i) => i.playerId === "auc");
    expect(own?.owner).toMatchObject({ teamId: "t2", managerName: "Bruno", buyoutClause: 7_000_000, shielded: false });
    expect(own?.points).toEqual([6, 4, 2]);
    expect(auc?.listing).toEqual({ kind: "league", expiresAt: closes, bids: 0 });
    expect(auc?.owner).toBeNull();
  });

  it("reports when the market was read and when the auction closes", async () => {
    expect(await loadTargets(h.db)).toMatchObject({ marketReadAt: readAt, auctionClosesAt: closes });
  });
});

describe("loadTargets on an empty league", () => {
  it("returns nothing rather than querying with an empty list", async () => {
    const h = await createTestDatabase();
    expect(await loadTargets(h.db)).toEqual({ inputs: [], marketReadAt: null, auctionClosesAt: null });
    await h.close();
  });
});

describe("claimPlayerSweep", () => {
  let h: TestDatabase;
  const WINDOW = 5 * 60 * 60 * 1000;
  // The twins measured in production on 2026-10-03: two deliveries of one booking, half a
  // second apart, both of which swept and both of which booked a successor.
  const slot = new Date("2026-10-03T16:48:02.601Z");
  const after = (ms: number) => new Date(slot.getTime() + ms);
  const claim = (runId: string, now: Date, trigger = "players-schedule") =>
    claimPlayerSweep(h.db, { runId, trigger, now, collapseWindowMs: WINDOW });

  beforeAll(async () => {
    h = await createTestDatabase();
  });
  afterAll(async () => {
    await h.close();
  });

  it("claims when nothing has run, and writes the run's own row", async () => {
    expect(await claim("pl-first", slot)).toBe(true);
    const [row] = await h.db.select().from(syncRuns).where(eq(syncRuns.id, "pl-first"));
    expect(row).toMatchObject({ trigger: "players-schedule", status: "running" });
    expect(row.startedAt).toEqual(slot);
  });

  it("refuses the twin half a second behind, while the first is still in flight", async () => {
    expect(await claim("pl-twin", after(575))).toBe(false);
    expect(await h.db.select().from(syncRuns).where(eq(syncRuns.id, "pl-twin"))).toHaveLength(0);
  });

  it("claims the next grid slot, five and a half hours on, so the surviving chain keeps going", async () => {
    expect(await claim("pl-next", after(5.5 * 60 * 60 * 1000))).toBe(true);
  });

  it("is not blocked by a manual press, which books no successor of its own", async () => {
    const pressAt = after(12 * 60 * 60 * 1000);
    await h.db.insert(syncRuns).values({
      id: "pl-manual", trigger: "players-manual", status: "succeeded", startedAt: pressAt, finishedAt: pressAt,
    });
    expect(await claim("pl-after-press", after(12.5 * 60 * 60 * 1000))).toBe(true);
  });

  it("is not blocked by a run that failed, whose retry is the recovery", async () => {
    const failedAt = after(24 * 60 * 60 * 1000);
    await h.db.insert(syncRuns).values({
      id: "pl-failed", trigger: "players-schedule", status: "failed", startedAt: failedAt, finishedAt: failedAt,
    });
    expect(await claim("pl-retry", after(25 * 60 * 60 * 1000))).toBe(true);
  });

  it("blocks a watchdog revival inside the window, and is not blocked by the standings chain", async () => {
    expect(await claim("pl-wake", after(25.5 * 60 * 60 * 1000), "players-wake")).toBe(false);
    const standingsAt = after(40 * 60 * 60 * 1000);
    await h.db.insert(syncRuns).values({ id: "st-recent", trigger: "schedule", status: "running", startedAt: standingsAt });
    expect(await claim("pl-beside-standings", after(40 * 60 * 60 * 1000 + 1000))).toBe(true);
  });
});

describe("loadPlayerExportExtras", () => {
  let h: TestDatabase;
  const closes = new Date("2026-10-04T17:00:00Z");

  beforeAll(async () => {
    h = await createTestDatabase();
    await h.db.insert(players).values(
      [
        { id: "a", nickname: "A" },
        { id: "b", nickname: "B" },
      ].map((p) => ({ ...p, position: "Forward", realTeamId: "rt1", status: "ok" })),
    );
    // Twenty days for one player: only the fifteen newest come back.
    await h.db.insert(playerValueSnapshots).values(
      Array.from({ length: 20 }, (_, i) => ({
        playerId: "a",
        takenOn: `2026-09-${String(i + 1).padStart(2, "0")}`,
        value: 1_000_000 + i,
      })),
    );
    await h.db.insert(playerGameweekPoints).values(
      [1, 2, 3, 4, 5].map((gameweek) => ({ playerId: "a", gameweek, points: gameweek * 2 })),
    );
    await h.db.insert(marketListings).values({ playerId: "b", kind: "league", expiresAt: closes, bids: 3, readAt: closes });
  });
  afterAll(async () => {
    await h.close();
  });

  it("keeps each player's fifteen newest value readings", async () => {
    const { values } = await loadPlayerExportExtras(h.db);
    const a = values.get("a") ?? [];
    expect(a).toHaveLength(15);
    expect(a.map((v) => v.takenOn).sort()[0]).toBe("2026-09-06");
    expect(values.has("b")).toBe(false);
  });

  it("keeps the last three scores, newest first", async () => {
    const { points } = await loadPlayerExportExtras(h.db);
    expect(points.get("a")).toEqual([10, 8, 6]);
  });

  it("carries the market as it was read", async () => {
    const { listings } = await loadPlayerExportExtras(h.db);
    expect(listings.get("b")).toEqual({ kind: "league", expiresAt: closes, bids: 3 });
  });
});
