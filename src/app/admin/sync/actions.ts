"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { cookies } from "next/headers";
import { saveRefreshToken } from "@/lib/fantasy-client/credentials";
import {
  APP_CLIENT_ID,
  buildAuthorizeUrl,
  createPkce,
  exchangeAuthCode,
  extractAuthCode,
} from "@/lib/fantasy-client/sign-in";
import { CredentialError, createClient } from "@/lib/fantasy-client";
import { getEnv } from "@/lib/env";
import { requirePermission } from "@/lib/auth/guards";
import { addAllowedEmails, existingAllowedEmails, removeAllowedEmail } from "@/lib/access";
import { parseAllowlist } from "@/lib/auth/allowlist";
import { setPariah } from "@/lib/pariah";
import { runSync } from "@/lib/sync";
import { nextPlayerSweepAfterFailure } from "@/lib/sync/next-run";
import { runPlayerSweep } from "@/lib/sync/players";
import { failureMessage, runAndSchedule } from "@/lib/sync/scheduled-run";
import { CREDENTIAL_RECOVERY_MESSAGE } from "./credential-state";

/** Enough to catch a typo, not a validator. Google decides what actually exists. */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type ActionResult = { ok: true; message: string } | { ok: false; message: string };

/**
 * Where the PKCE verifier waits between the two halves of the sign-in.
 *
 * HttpOnly and scoped to this page: it is half of a credential, and nothing but the
 * second action ever needs to read it. Fifteen minutes is far longer than a sign-in takes
 * and far shorter than anything worth stealing it for.
 */
const VERIFIER_COOKIE = "laliga-pkce";
const VERIFIER_TTL_SECONDS = 15 * 60;

/**
 * The first half of replacing the credential: a sign-in link for LaLiga's APP client.
 *
 * Only that client's tokens are accepted by the API since 2026-11-11 — see `sign-in.ts`.
 */
export async function startLaLigaSignIn(): Promise<{ url: string }> {
  await requirePermission({ sync: ["trigger"] });
  const { verifier, challenge, state } = createPkce();
  (await cookies()).set(VERIFIER_COOKIE, verifier, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/admin/sync",
    maxAge: VERIFIER_TTL_SECONDS,
  });
  return { url: buildAuthorizeUrl({ challenge, state }) };
}

/**
 * The second half: redeem the code the admin pasted, store the refresh token, and prove
 * it with one authenticated call before saying it worked.
 */
export async function completeLaLigaSignIn(formData: FormData): Promise<ActionResult> {
  const session = await requirePermission({ sync: ["trigger"] });
  const store = await cookies();
  const verifier = store.get(VERIFIER_COOKIE)?.value;
  if (!verifier) {
    return {
      ok: false,
      message: "The sign-in link has expired or was opened elsewhere. Press “Open LaLiga sign-in” again.",
    };
  }

  const code = extractAuthCode(String(formData.get("signInCode") ?? ""));
  if (!code) {
    return {
      ok: false,
      message:
        "No LaLiga sign-in code found in that. Paste the value of the hidden “code” input, " +
        "or the whole page or network export that contains it.",
    };
  }

  let refreshToken: string;
  try {
    refreshToken = await exchangeAuthCode({ code, verifier });
  } catch (error) {
    return { ok: false, message: failureMessage(error) };
  }
  store.delete({ name: VERIFIER_COOKIE, path: "/admin/sync" });

  await saveRefreshToken(db, { refreshToken, clientId: APP_CLIENT_ID, updatedBy: session.user.id });
  revalidatePath("/admin/sync");

  try {
    const client = await createClient(db, getEnv().LALIGA_LEAGUE_ID);
    await client.getMarket();
  } catch (error) {
    return {
      ok: false,
      message: `The credential was stored, but LaLiga still refuses it: ${failureMessage(error)}`,
    };
  }
  return { ok: true, message: "Credential stored and accepted by LaLiga. Syncing can resume." };
}

export async function triggerSyncNow(): Promise<ActionResult> {
  await requirePermission({ sync: ["trigger"] });

  const now = new Date();
  const runId = randomUUID();
  // This button syncs. It does NOT book a successor, and that is a change made on
  // 2026-09-14 after watching it fork the chain in production: a manual run that books one
  // starts a SECOND chain, offset from the first by however long ago the button was
  // pressed, and the collapse guard in `/api/sync` only catches deliveries within two
  // minutes of each other — sized for twins born milliseconds apart, useless against five
  // minutes of offset. The league then paid for two of every call, exactly as it had that
  // morning for a different reason.
  //
  // Booking was only ever here to revive a chain that had died. `/api/sync/wake` does that
  // now, from outside, every half hour — so the button can go back to meaning what it says.
  const outcome = await runAndSchedule({
    now,
    schedule: async () => {},
    run: async () => {
      const client = await createClient(db, getEnv().LALIGA_LEAGUE_ID);
      return runSync({ db, client, now, runId, trigger: "manual" });
    },
  });

  if (outcome.status === "failed") {
    if (outcome.error instanceof CredentialError) {
      return { ok: false, message: CREDENTIAL_RECOVERY_MESSAGE };
    }
    return { ok: false, message: failureMessage(outcome.error) };
  }

  revalidatePath("/standings");
  revalidatePath("/progress");
  revalidatePath("/admin/sync");
  const { weeksSynced, nextRunAt } = outcome.result;
  return {
    ok: true,
    message: `Synced ${weeksSynced.length} gameweek(s). Next run at ${nextRunAt.toISOString()}.`,
  };
}

export async function triggerPlayerSweepNow(): Promise<ActionResult> {
  await requirePermission({ sync: ["trigger"] });

  const now = new Date();
  const runId = randomUUID();
  // No successor booked, for the reason the standings button above gives at length: the
  // buttons sync, the chains schedule themselves, and the watchdog revives whichever has
  // stopped. Because this run books nothing, it is also invisible to the chain's
  // collapse claim (`claimPlayerSweep` never counts `players-manual`): were it
  // counted, an afternoon press would stand the 19:45 firing down with nothing booked
  // after it, and the chain would lie dead until the watchdog's next pass.
  const outcome = await runAndSchedule({
    now,
    schedule: async () => {},
    nextAfterFailure: nextPlayerSweepAfterFailure,
    run: async () => {
      const client = await createClient(db, getEnv().LALIGA_LEAGUE_ID);
      return runPlayerSweep({ db, client, now, runId, trigger: "players-manual" });
    },
  });

  if (outcome.status === "failed") {
    if (outcome.error instanceof CredentialError) {
      return { ok: false, message: CREDENTIAL_RECOVERY_MESSAGE };
    }
    return { ok: false, message: failureMessage(outcome.error) };
  }

  revalidatePath("/players");
  revalidatePath("/market");
  revalidatePath("/admin/sync");
  const {
    playersSynced,
    squadsSynced,
    squadsSkipped,
    droppedSquadPlayers,
    squadsDeparted,
    realTeamsKnown,
    operationsCaptured,
    lineupsFailed,
    droppedLineupPlayers,
    marketFailed,
    nextRunAt,
  } = outcome.result;
  // The counts below are usually all zero and add nothing when they are — they only
  // appear when there is something an operator would want to see: a squad that looked
  // implausible and was left alone, a player id the catalogue did not recognise, or a
  // lineup that failed and is silently retried next sweep — see `captureLineups`,
  // which is the one place that failure is otherwise invisible.
  const notes = [
    squadsDeparted > 0 ? `${squadsDeparted} manager(s) found to have left the league` : null,
    squadsSkipped > 0 ? `${squadsSkipped} squad(s) left unchanged (empty response)` : null,
    droppedSquadPlayers > 0 ? `${droppedSquadPlayers} unknown squad id(s) dropped` : null,
    lineupsFailed > 0 ? `${lineupsFailed} lineup(s) failed (retried next sweep)` : null,
    droppedLineupPlayers > 0 ? `${droppedLineupPlayers} unknown lineup id(s) dropped` : null,
    marketFailed ? "market read failed (previous market kept)" : null,
  ].filter((note): note is string => note !== null);

  return {
    ok: true,
    // Club coverage is reported on every sweep rather than joining `notes`, which
    // appear only when non-zero. Ruling 1 accepts the coverage may never be complete,
    // and a number that shows up only when something is wrong cannot show a gap
    // closing.
    message:
      `Swept ${playersSynced} players and ${squadsSynced} squads, ` +
      `${realTeamsKnown} clubs known, ${operationsCaptured} operations captured` +
      (notes.length > 0 ? ` (${notes.join(", ")})` : "") +
      `. Next sweep at ${nextRunAt.toISOString()}.`,
  };
}

/**
 * Adds addresses to the sign-in list.
 *
 * Guarded by `access: ["manage"]`, which only the admin role holds — a collaborator who
 * may trigger a sync must not also decide who reaches the league.
 *
 * The reply counts what actually changed rather than what was submitted: pasting five
 * addresses of which three were already there is "2 added", not "5 added". Saying five
 * would be a small lie that costs a real minute the day somebody is bounced.
 */
export async function allowEmails(formData: FormData): Promise<ActionResult> {
  const session = await requirePermission({ access: ["manage"] });

  const emails = parseAllowlist(String(formData.get("emails") ?? ""));
  if (emails.length === 0) return { ok: false, message: "No address was given." };

  const invalid = emails.filter((email) => !EMAIL.test(email));
  if (invalid.length > 0) {
    return { ok: false, message: `Not an email address: ${invalid.join(", ")}` };
  }

  const already = await existingAllowedEmails(db, emails);
  const added = await addAllowedEmails(db, { emails, addedBy: session.user.id });
  revalidatePath("/admin/sync");

  if (added === 0) return { ok: true, message: "Already on the list — nothing to add." };
  const note = already.length > 0 ? ` ${already.length} already there.` : "";
  return { ok: true, message: `${added} added.${note}` };
}

/**
 * Takes one address off the list.
 *
 * This stops them signing in AGAIN; it does not end a session they already hold, which
 * runs for seven days. The screen says so, because a silent seven-day tail on a removal
 * is exactly the kind of thing an owner assumes is instant.
 */
export async function disallowEmail(formData: FormData): Promise<ActionResult> {
  await requirePermission({ access: ["manage"] });

  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  if (email === "") return { ok: false, message: "No address was named." };

  const removed = await removeAllowedEmail(db, email);
  revalidatePath("/admin/sync");

  return removed
    ? { ok: true, message: `${email} removed. Any session they already hold runs until it expires.` }
    : { ok: false, message: "That address was not on the list." };
}

/**
 * Declares a manager a pariah, or pardons one: `pariah` in the form is "true" or "false".
 *
 * Guarded by `access: ["manage"]`, the admin's alone, for the same reason as the sign-in
 * list: deciding who the league shuns is the same size of act as deciding who reaches it.
 * It bites on the pariah's next page load; there is no session to end.
 */
export async function togglePariah(formData: FormData): Promise<ActionResult> {
  await requirePermission({ access: ["manage"] });

  const userId = String(formData.get("userId") ?? "");
  const name = String(formData.get("name") ?? "That manager");
  const pariah = formData.get("pariah") === "true";
  if (userId === "") return { ok: false, message: "No manager was named." };

  const changed = await setPariah(db, { userId, pariah });
  revalidatePath("/admin/sync");

  if (!changed) return { ok: false, message: "Only an ordinary manager can be shunned or pardoned." };
  return {
    ok: true,
    message: pariah ? `${name} is a pariah, from their next page.` : `${name} is pardoned.`,
  };
}
