import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestDatabase, type TestDatabase } from "@/lib/db/testing";
import { leagueCredentials } from "@/lib/db/schema";
import { loadRefreshToken, saveRefreshToken } from "./credentials";
import {
  CredentialError,
  createClient,
  getAccessToken,
  getActivity,
  getCurrentWeek,
  getLineup,
  getMarket,
  MAX_ACTIVITY_PAGES,
  getPlayers,
  getSquad,
  getStanding,
  isManagerGone,
  LaLigaApiError,
} from "./index";
import live from "./__fixtures__/standing-live.json";
import marketFixture from "./__fixtures__/market.json";
import settled from "./__fixtures__/standing-settled.json";
import weekFixture from "./__fixtures__/week-current.json";
import playersFixture from "./__fixtures__/players.json";
import squadFixture from "./__fixtures__/squad.json";
import lineupWeekFixture from "./__fixtures__/lineup-week.json";

// `getEnv()` validates the whole application configuration as a single
// object, so exercising CREDENTIALS_KEY here still requires stubbing the
// other required variables with dummy values — none of them are read by
// this module.
process.env.DATABASE_URL = "postgres://user:pass@host/db";
process.env.BETTER_AUTH_SECRET = "x".repeat(32);
process.env.BETTER_AUTH_URL = "http://localhost:3000";
process.env.GOOGLE_CLIENT_ID = "google-client-id";
process.env.GOOGLE_CLIENT_SECRET = "google-client-secret";
process.env.ADMIN_EMAIL = "owner@example.com";
process.env.LALIGA_LEAGUE_ID = "test-league";
process.env.QSTASH_TOKEN = "qstash-token";
process.env.QSTASH_CURRENT_SIGNING_KEY = "sig-current";
process.env.QSTASH_NEXT_SIGNING_KEY = "sig-next";

process.env.CREDENTIALS_KEY = Buffer.alloc(32, 5).toString("base64");

describe("getAccessToken", () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await createTestDatabase();
  });
  afterAll(async () => {
    await h.close();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("throws a CredentialError when nothing is stored", async () => {
    await expect(getAccessToken(h.db)).rejects.toBeInstanceOf(CredentialError);
  });

  it("exchanges the stored token and persists the rotation", async () => {
    await saveRefreshToken(h.db, { refreshToken: "old", clientId: "cid", updatedBy: "u" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ access_token: "at", refresh_token: "new", expires_in: 86400 }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    expect(await getAccessToken(h.db)).toBe("at");
    expect((await loadRefreshToken(h.db))?.refreshToken).toBe("new");
  });

  it("keeps the previous token when the response omits a new one", async () => {
    await saveRefreshToken(h.db, { refreshToken: "keep-me", clientId: "cid", updatedBy: "u" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ access_token: "at", expires_in: 86400 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await getAccessToken(h.db);
    expect((await loadRefreshToken(h.db))?.refreshToken).toBe("keep-me");
  });

  it("throws a CredentialError when the provider rejects the token", async () => {
    await saveRefreshToken(h.db, { refreshToken: "expired", clientId: "cid", updatedBy: "u" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })),
    );

    await expect(getAccessToken(h.db)).rejects.toBeInstanceOf(CredentialError);
  });

  // Last in this block: it leaves the stored credential unreadable on purpose.
  it("throws a CredentialError when the stored credential cannot be decrypted", async () => {
    await saveRefreshToken(h.db, { refreshToken: "sealed", clientId: "cid", updatedBy: "u" });
    await h.db
      .update(leagueCredentials)
      .set({ refreshTokenSealed: "AAAA.BBBB.CCCC" })
      .where(eq(leagueCredentials.id, "league"));

    // A rotated CREDENTIALS_KEY used to escape as a plain Error, so the admin page's
    // "the credential needs re-bootstrapping" branch never fired for it and the
    // screen showed `Unsupported state or unable to authenticate data` instead.
    await expect(getAccessToken(h.db)).rejects.toBeInstanceOf(CredentialError);
  });
});

type FetchCall = [string, RequestInit];

/**
 * A `fetch` stub that serves one page per call and an empty page ever after.
 *
 * `getActivity` walks pages until one comes back empty, so a stub that answers every
 * call with the same body would spin to the safety cap instead of finishing.
 */
function stubPages(pages: unknown[]) {
  let call = 0;
  const mock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => {
    const body = pages[call] ?? [];
    call += 1;
    return new Response(JSON.stringify(body), { status: 200 });
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}

/** A `fetch` stub typed by parameters, so `mock.calls` carries the URL and init. */
function stubFetch(body: unknown, status = 200) {
  const mock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
    async () => new Response(JSON.stringify(body), { status }),
  );
  vi.stubGlobal("fetch", mock);
  return mock;
}

describe("data calls", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("parses the current week", async () => {
    stubFetch(weekFixture, 200);
    const week = await getCurrentWeek("at");
    expect(week.number).toBe(4);
    expect(week.isLive).toBe(true);
    expect(week.opensAt.toISOString()).toBe("2026-09-04T19:00:00.000Z");
    expect(week.closesAt.toISOString()).toBe("2026-09-08T01:00:00.000Z");
  });

  it("sends the access token as a bearer credential", async () => {
    const fetchMock = stubFetch(live, 200);
    await getStanding("my-token", "018012894");
    const [, init] = fetchMock.mock.calls[0] as FetchCall;
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer my-token");
  });

  it("asks for a specific gameweek when one is given", async () => {
    const fetchMock = stubFetch(live, 200);
    await getStanding("at", "018012894", 3);
    expect(fetchMock.mock.calls[0][0]).toContain("/standing/3");
  });

  it("asks for the live table when no gameweek is given", async () => {
    const fetchMock = stubFetch(live, 200);
    await getStanding("at", "018012894");
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/standing$/);
  });

  it("throws when the API answers with an error", async () => {
    stubFetch({ code: 404, message: "Not Found" }, 404);
    await expect(getStanding("at", "nope")).rejects.toThrowError(/404/);
  });

  it("throws when the response no longer matches the schema", async () => {
    stubFetch([{ unexpected: true }], 200);
    await expect(getStanding("at", "018012894")).rejects.toThrowError();
  });

  it("carries what the API objected to into the error, not only that it objected", async () => {
    stubFetch({ code: 400, message: "leagueId is not a number" }, 400);
    await expect(getStanding("at", "nope")).rejects.toThrowError(/leagueId is not a number/);
  });
});

/**
 * The two standing endpoints disagree about what `points` means, and this mapping is
 * the only place that knows. Both cases are pinned against the real captures.
 */
describe("the standing mapping", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads a live week's own score from livePoints, not from the season total", async () => {
    stubFetch(live, 200);
    const { rows } = await getStanding("at", "018012894");

    // The leader's entry: `points` 184 is the season including the round in play;
    // `teamPoints` 141 is the season before it; the round is worth 43.
    const leader = rows.find((r) => r.teamId === "9000019");
    expect(leader?.weekPoints).toBe(43);
    expect(leader?.livePoints).toBe(43);
    expect(leader?.teamPoints).toBe(141);
    expect(rows.map((r) => r.weekPoints)).toEqual(live.map((e) => e.livePoints));
  });

  it("records no round position for a live week, whose position is the table's", async () => {
    stubFetch(live, 200);
    const { rows } = await getStanding("at", "018012894");
    expect(rows.every((r) => r.roundPosition === null)).toBe(true);
  });

  it("reads a settled week's own score and its rank within the round", async () => {
    stubFetch(settled, 200);
    const { rows } = await getStanding("at", "018012894", 3);
    expect(rows.map((r) => r.weekPoints)).toEqual(settled.map((e) => e.points));
    expect(rows.map((r) => r.roundPosition)).toEqual(settled.map((e) => e.position));
    expect(rows.every((r) => r.livePoints === null)).toBe(true);
  });

  it("hands back the undecoded response, so the archive keeps what the parse drops", async () => {
    stubFetch(live, 200);
    const { raw } = await getStanding("at", "018012894");
    expect(raw).toEqual(live);
  });
});

/**
 * The catalogue as it arrives: quoted numbers, and a `weekPoints` array whose entries
 * name their own gameweek. The fixture's JSON type is a union of the entries that do
 * and do not carry `lastSeasonPoints`, which is awkward to read through; this names
 * the fields the assertions below actually use.
 */
type CapturedPlayer = {
  id: string;
  nickname: string;
  positionId: string;
  playerStatus: string;
  marketValue: string;
  points: number;
  weekPoints: { weekNumber: number; points: number }[];
  image: string;
  teamId: string;
};
const captured = playersFixture as CapturedPlayer[];

/**
 * The catalogue's own shape is what these pin. Its `weekPoints` arrays are sparse and
 * unordered — in the capture two clubs had played their gameweek-6 fixture and not
 * their fourth, gameweek 5 appears nowhere, and 179 of the 836 players' arrays are
 * not in ascending order — so the gameweek an entry names is the only safe way to
 * read it, and that is what the mapping produces.
 */
describe("the players mapping", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("maps every captured player into a domain row", async () => {
    stubFetch(playersFixture, 200);
    const rows = await getPlayers("at");
    expect(rows).toHaveLength(captured.length);
    expect(rows.every((r) => typeof r.id === "string" && r.id.length > 0)).toBe(true);
    expect(rows.every((r) => typeof r.nickname === "string")).toBe(true);
  });

  it("hands on numbers where the catalogue quoted them", async () => {
    // `marketValue` arrives as "46122750". A string would reach a numeric column and
    // sort as text, which puts 9,298,946 above 46,122,750.
    stubFetch(playersFixture, 200);
    const rows = await getPlayers("at");
    expect(rows.map((r) => r.marketValue)).toEqual(captured.map((p) => Number(p.marketValue)));
    expect(rows.map((r) => r.realTeamId)).toEqual(captured.map((p) => p.teamId));
  });

  it("names the position rather than handing on the API's id", async () => {
    // A number is not something a catalogue can print. The map lives in the client
    // because deciding what a field MEANS is this directory's whole job. An id the
    // map does not know falls through as a digit, and this is what catches it.
    stubFetch(playersFixture, 200);
    const rows = await getPlayers("at");
    expect(rows.every((r) => /^[A-Za-z]/.test(r.position))).toBe(true);
  });

  it("keeps the API's own word for availability", async () => {
    stubFetch(playersFixture, 200);
    const rows = await getPlayers("at");
    const statuses = new Set(captured.map((p) => p.playerStatus));
    expect(new Set(rows.map((r) => r.status))).toEqual(statuses);
  });

  it("files each score under the gameweek the API named, not under its place in the array", async () => {
    // Remiro's four scores arrive as gameweeks 2, 1, 3 and 6: his club had played its
    // sixth fixture and not its fourth. Read by index, his 10-point gameweek 6 would
    // be filed as gameweek 4 — which is the season's history quietly falsified.
    stubFetch(playersFixture, 200);
    const rows = await getPlayers("at");

    expect(captured.find((p) => p.id === "274")?.weekPoints.map((w) => w.weekNumber)).toEqual(
      [2, 1, 3, 6],
    );
    expect(rows.find((r) => r.id === "274")?.weekPoints).toEqual([
      { week: 1, points: 4 },
      { week: 2, points: 8 },
      { week: 3, points: 4 },
      { week: 6, points: 10 },
    ]);
  });

  it("orders every player's gameweeks ascending, however they arrived", async () => {
    // Not cosmetic: a caller charting the array in the order it arrived would draw a
    // season that jumps backwards for 179 of the 836 players in the capture.
    stubFetch(playersFixture, 200);
    const rows = await getPlayers("at");
    for (const [i, row] of rows.entries()) {
      expect(row.weekPoints.map((w) => w.week)).toEqual(
        captured[i].weekPoints.map((w) => w.weekNumber).sort((a, b) => a - b),
      );
    }
  });

  it("loses no score on the way through, and they still sum to the season total", async () => {
    // The sum identity holds for all 836 players in the capture. It is the evidence
    // that `weekPoints` is the whole of a player's season, so a shape change breaks a
    // test rather than a season's history.
    stubFetch(playersFixture, 200);
    const rows = await getPlayers("at");
    for (const [i, row] of rows.entries()) {
      expect(row.weekPoints).toHaveLength(captured[i].weekPoints.length);
      expect(row.weekPoints.reduce((s, w) => s + w.points, 0)).toBe(captured[i].points);
    }
  });

  it("asks the competition's catalogue endpoint", async () => {
    const fetchMock = stubFetch(playersFixture, 200);
    await getPlayers("at");
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/competition\/1\/players$/);
  });

  it("throws when the response no longer matches the schema", async () => {
    stubFetch([{ unexpected: true }], 200);
    await expect(getPlayers("at")).rejects.toThrowError();
  });

  it("throws rather than guess when a score loses the gameweek it belongs to", async () => {
    // The shape the brief assumed: a bare array of numbers. If the API ever sends it,
    // there is no honest way to know which gameweek each number is, so it fails here.
    const withoutLabels = captured.map((p) => ({
      ...p,
      weekPoints: p.weekPoints.map((w) => w.points),
    }));
    stubFetch(withoutLabels, 200);
    await expect(getPlayers("at")).rejects.toThrowError();
  });
});

describe("the squad mapping", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns one player id per squad entry, dropping none", async () => {
    // Dropping an entry would quietly shrink a squad and make an owned player look
    // free, so the count is asserted rather than the ids alone.
    stubFetch(squadFixture, 200);
    const squad = await getSquad("at", "018012894", "9000019");
    expect(squad.holdings).toHaveLength(squadFixture.players.length);
    expect(squad.holdings.every((h) => typeof h.playerId === "string" && h.playerId.length > 0)).toBe(
      true,
    );
    expect(squad.teamId).toBe("9000019");
  });

  it("asks for the team inside the league", async () => {
    const fetchMock = stubFetch(squadFixture, 200);
    await getSquad("at", "018012894", "9000019");
    expect(fetchMock.mock.calls[0][0]).toContain("/leagues/018012894/teams/9000019");
  });

  it("returns the clubs named in the squad, deduplicated", async () => {
    // The committed fixture's 15 entries name 10 distinct clubs — several players
    // share one. A squad's clubs are a set, not a list parallel to its players.
    stubFetch(squadFixture, 200);
    const squad = await getSquad("at", "018012894", "9000019");
    expect(squad.realTeams).toHaveLength(10);
    expect(squad.realTeams).toContainEqual({
      id: "14",
      name: "Rayo Vallecano",
      slug: "rayo-vallecano",
      badgeUrl:
        "https://assets-fantasy.llt-services.com/teambadge/t184/color/t184_rayo-vallecano.png",
    });
  });

  it("learns no club, rather than throwing, when an entry carries no team", async () => {
    // Every entry in the one capture carries `team`, but one capture is not a
    // specification. A response that omits it must leave the club unlearned — never
    // fail the sweep for that team.
    stubFetch({ id: "9000019", players: [{ playerMaster: { id: "p1" } }] }, 200);
    const squad = await getSquad("at", "018012894", "9000019");
    expect(squad.holdings.map((h) => h.playerId)).toEqual(["p1"]);
    expect(squad.realTeams).toEqual([]);
  });

  it("says so, in a way a caller can branch on, when the manager has left the league", async () => {
    // The body captured on 2026-09-25, verbatim. The message must still carry it: it is
    // what `sync_runs.error` records for every refusal the sweep does not expect.
    const body = {
      code: 400,
      message:
        "Sorry, It is not possible to make this operation because the manager does not belong to this league anymore",
      errorCode: "030.01.24",
    };
    stubFetch(body, 400);

    const error = await getSquad("at", "018012894", "38143526").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(LaLigaApiError);
    expect(error).toMatchObject({ status: 400, errorCode: "030.01.24" });
    expect((error as Error).message).toContain("does not belong to this league anymore");
    expect(isManagerGone(error)).toBe(true);
  });

  it("does not read any other refusal as a departure", async () => {
    stubFetch({ code: 400, message: "Something else", errorCode: "030.01.01" }, 400);
    const coded = await getSquad("at", "018012894", "9000019").catch((e: unknown) => e);
    expect(isManagerGone(coded)).toBe(false);

    vi.stubGlobal("fetch", vi.fn(async () => new Response("Bad gateway", { status: 502 })));
    const plain = await getSquad("at", "018012894", "9000019").catch((e: unknown) => e);
    expect(plain).toMatchObject({ status: 502, errorCode: null });
    expect(isManagerGone(plain)).toBe(false);
  });

  it("names a 401 as the credential state, not an ordinary refusal", async () => {
    // From 2026-11-11 the API refused every token the WEB client issued while the token
    // exchange itself kept succeeding, so nothing upstream of here said "credential". Six
    // days of history read "LaLiga API answered 401" and the admin page never offered the fix.
    stubFetch({ message: "Invalid credentials" }, 401);

    const error = await getSquad("at", "018012894", "38143526").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(CredentialError);
    expect((error as Error).message).toContain("Invalid credentials");
  });
});

describe("the activity mapping", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const entry = (over: Record<string, unknown> = {}) => ({
    id: "44515638",
    activityTypeId: 1,
    user1Id: 11577824,
    user2Id: 9890566,
    playerMasterId: 1730,
    amount: 1758321,
    createdAt: "2026-09-07T21:32:04+02:00",
    ...over,
  });

  it("maps an operation across the boundary", async () => {
    stubPages([[entry()]]);
    const rows = await getActivity("at", "018012894");
    expect(rows).toEqual([
      {
        id: "44515638",
        activityType: 1,
        actorManagerId: 11577824,
        counterpartyManagerId: 9890566,
        playerId: "1730",
        amount: 1758321,
        weekNumber: null,
        occurredAt: new Date("2026-09-07T19:32:04.000Z"),
      },
    ]);
  });

  it("skips an entry that names no manager, rather than failing the whole feed", async () => {
    // Captured 2026-09-25, verbatim: type 10, two days after La Agustineta 96 left, with
    // no user, player or amount. Requiring `user1Id` turned it into NaN and failed the
    // sweep. With no manager there is nothing the market log could attach it to.
    stubPages([
      [
        entry(),
        { activityTypeId: 10, id: "71854043", createdAt: "2026-09-23T19:11:33+02:00" },
        entry({ id: "44515639", user1Id: null }),
      ],
    ]);
    const rows = await getActivity("at", "018012894");
    expect(rows.map((r) => r.id)).toEqual(["44515638"]);
  });

  it("turns every field a type omits into null rather than undefined", async () => {
    // The sweep writes these straight into nullable columns; `undefined` would be a
    // different write, and the three types that omit different fields would each
    // produce a different bug.
    stubPages([
      [{ id: "1", activityTypeId: 6, user1Id: 5, weekNumber: 3, amount: 5_700_000, createdAt: "2026-09-01T04:34:34+02:00" }],
    ]);
    const [row] = await getActivity("at", "018012894");
    expect(row.counterpartyManagerId).toBeNull();
    expect(row.playerId).toBeNull();
    expect(row.weekNumber).toBe(3);
  });

  it("reads the offset the API sends rather than assuming UTC", async () => {
    // `+02:00` at 21:32 is 19:32 UTC. Dropping the offset would shift every holding
    // period by two hours, which on a 120-hour rule is how a compliant sale becomes a
    // violation.
    stubPages([[entry()]]);
    const [row] = await getActivity("at", "018012894");
    expect(row.occurredAt.toISOString()).toBe("2026-09-07T19:32:04.000Z");
  });

  it("asks the league's own activity path", async () => {
    const fetchMock = stubPages([[entry()]]);
    await getActivity("at", "018012894");
    expect(fetchMock.mock.calls[0][0]).toContain("/leagues/018012894/activity");
  });

  it("walks pages until one comes back empty, and keeps them in order", async () => {
    // The whole season lives behind a path segment: page 0 is the recent window, page 1
    // everything before it. Two pages held 423 operations back to 11 August when this
    // was measured, against the 105 page 0 alone returns.
    const fetchMock = stubPages([
      [entry({ id: "recent" })],
      [entry({ id: "older" }), entry({ id: "oldest" })],
    ]);

    const rows = await getActivity("at", "018012894");

    expect(rows.map((r) => r.id)).toEqual(["recent", "older", "oldest"]);
    expect(fetchMock.mock.calls[0][0]).toContain("/activity/0");
    expect(fetchMock.mock.calls[1][0]).toContain("/activity/1");
    // Three calls, not two: the empty third page is what says the history has ended.
    expect(fetchMock.mock.calls[2][0]).toContain("/activity/2");
    expect(fetchMock.mock.calls).toHaveLength(3);
  });

  it("treats an empty first page as a league with no operations, not a failure", async () => {
    const fetchMock = stubPages([[]]);
    await expect(getActivity("at", "018012894")).resolves.toEqual([]);
    expect(fetchMock.mock.calls).toHaveLength(1);
  });

  it("stops at the safety cap rather than walking for ever", async () => {
    // Guards against a response that never comes back empty. Nothing is lost by
    // stopping: the pages beyond the cap are the oldest, and every earlier sweep
    // already wrote them.
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
      async () => new Response(JSON.stringify([entry()]), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const rows = await getActivity("at", "018012894");

    expect(fetchMock.mock.calls).toHaveLength(MAX_ACTIVITY_PAGES);
    expect(rows).toHaveLength(MAX_ACTIVITY_PAGES);
  });
});

describe("the lineup mapping", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads a week's lineup as a flat eleven", async () => {
    const fetchMock = stubFetch(lineupWeekFixture);
    const lineup = await getLineup("token", "38127827", 4);

    // The measured finding this feature rests on: plain `/lineup` is a 403 for every
    // team, and only the week form is the public record. Pinning the URL here is what
    // would catch a regression back to the private endpoint.
    expect(fetchMock.mock.calls[0][0]).toContain("/lineup/week/4");
    expect(lineup).toMatchObject({ teamId: "38127827", gameweek: 4 });
    expect(lineup.formation).toMatch(/^\d(-\d)+$/);
    expect(lineup.players).toHaveLength(11);
    expect(lineup.players.filter((p) => p.line === "goalkeeper")).toHaveLength(1);
    // The line each player was fielded in is the shape of the pitch, and it is the one
    // thing the flat list would lose.
    expect(new Set(lineup.players.map((p) => p.line))).toEqual(
      new Set(["goalkeeper", "defender", "midfield", "striker"]),
    );
  });

  it("drops a fielded player the API named without an id, and keeps the rest", async () => {
    // Same tolerance `getSquad` applies: one unusable row costs one slot on the pitch and
    // not the lineup, and certainly not the twelve teams read after it.
    stubFetch({
      formation: {
        tacticalFormation: [4, 4, 2],
        goalkeeper: [{ playerMaster: { id: 1, weekPoints: 6 } }],
        defender: [{ playerMaster: { weekPoints: 2 } }],
        midfield: [],
        striker: [],
      },
      points: 8,
      teamSnapshotTookOn: "2026-09-03T19:03:47+02:00",
    });

    const lineup = await getLineup("token", "38127827", 4);

    expect(lineup.players).toHaveLength(1);
    expect(lineup.players[0]).toMatchObject({ playerId: "1", line: "goalkeeper" });
  });
});

describe("createClient", () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await createTestDatabase();
  });
  afterAll(async () => {
    await h.close();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("exchanges the credential once and binds it to every call the client makes", async () => {
    await saveRefreshToken(h.db, { refreshToken: "old", clientId: "cid", updatedBy: "u" });
    let tokenExchanges = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("login.laliga.es")) {
          tokenExchanges += 1;
          return new Response(
            JSON.stringify({ access_token: "at", refresh_token: "new", expires_in: 86400 }),
            { status: 200 },
          );
        }
        if (url.includes("/week/current")) {
          return new Response(JSON.stringify(weekFixture), { status: 200 });
        }
        return new Response(JSON.stringify(live), { status: 200 });
      }),
    );

    const client = await createClient(h.db, "018012894");
    await client.getCurrentWeek();
    await client.getStanding();
    await client.getStanding(3);

    expect(tokenExchanges).toBe(1);
  });
});

describe("getMarket", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const answering = (body: unknown) => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  it("asks the singular league path", async () => {
    const fetchMock = answering(marketFixture);
    await getMarket("token", "8012894");
    expect(fetchMock.mock.calls[0][0]).toContain("/v1/competition/1/league/8012894/market");
  });

  it("maps one entry of each kind from the captured response", async () => {
    answering(marketFixture);
    const rows = await getMarket("token", "8012894");
    const league = rows.find((r) => r.kind === "league");
    const team = rows.find((r) => r.kind === "team");
    expect(league).toMatchObject({ sellerTeamId: null });
    expect(typeof league?.bids).toBe("number");
    expect(league?.expiresAt).toBeInstanceOf(Date);
    expect(Number.isNaN(league?.expiresAt.getTime())).toBe(false);
    expect(team).toMatchObject({ bids: null });
    expect(typeof team?.sellerTeamId).toBe("string");
    expect(typeof team?.playerId).toBe("string");
  });

  it("drops a kind it does not know rather than failing the read", async () => {
    answering([
      { discr: "marketPlayerLeague", playerMaster: { id: "1" }, expirationDate: "2026-10-04T19:00:00+02:00", numberOfBids: 0 },
      { discr: "somethingNew", playerMaster: { id: "2" }, expirationDate: "2026-10-04T19:00:00+02:00" },
    ]);
    const rows = await getMarket("token", "x");
    expect(rows).toEqual([
      { playerId: "1", kind: "league", sellerTeamId: null, expiresAt: new Date("2026-10-04T17:00:00Z"), bids: 0 },
    ]);
  });

  it("keeps a null bid count unknown rather than reading it as no bids", async () => {
    answering([
      { discr: "marketPlayerLeague", playerMaster: { id: "1" }, expirationDate: "2026-10-04T19:00:00+02:00", numberOfBids: null },
    ]);
    const [row] = await getMarket("token", "x");
    expect(row.bids).toBeNull();
  });

  it("drops a team listing that names no seller", async () => {
    answering([
      { discr: "marketPlayerTeam", playerMaster: { id: "3" }, expirationDate: "2026-10-04T19:00:00+02:00" },
    ]);
    expect(await getMarket("token", "x")).toEqual([]);
  });

  it("gives the read a deadline, so a hang cannot outlive the sweep that runs it", async () => {
    // The sweep reads the market last, inside a 300 s function: without a signal a hung
    // socket would take the run down before it booked its successor.
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(marketFixture), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await getMarket("token", "x");
    expect(fetchMock.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });
});
