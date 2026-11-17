import { describe, expect, it, vi } from "vitest";
import { CredentialError } from "@/lib/fantasy-client";
import { CREDENTIAL_FAILURE_INTERVAL_MS, FAILURE_INTERVAL_MS } from "./next-run";
import { failureMessage, failureStatus, runAndSchedule } from "./scheduled-run";

const now = new Date("2026-09-08T12:00:00Z");
const nextRunAt = new Date("2026-09-08T12:10:00Z");
const result = { weeksSynced: [4], nextRunAt };

describe("runAndSchedule", () => {
  it("books the successor the run asked for", async () => {
    const schedule = vi.fn<(at: Date) => Promise<void>>(async () => {});
    const outcome = await runAndSchedule({ run: async () => result, schedule, now });

    expect(outcome).toEqual({ status: "succeeded", result });
    expect(schedule).toHaveBeenCalledWith(nextRunAt);
  });

  it("still books a successor when the run fails, or the chain would end there", async () => {
    const schedule = vi.fn<(at: Date) => Promise<void>>(async () => {});
    const outcome = await runAndSchedule({
      run: async () => { throw new Error("upstream is down"); },
      schedule,
      now,
    });

    expect(outcome.status).toBe("failed");
    expect(schedule).toHaveBeenCalledTimes(1);
    const [at] = schedule.mock.calls[0];
    expect(at.getTime() - now.getTime()).toBe(FAILURE_INTERVAL_MS);
  });

  it("reports the run's own error, not a rebooking that also failed", async () => {
    const outcome = await runAndSchedule({
      run: async () => { throw new Error("upstream is down"); },
      schedule: async () => { throw new Error("QStash is down too"); },
      now,
    });

    expect(outcome.status).toBe("failed");
    expect(failureMessage(outcome.status === "failed" ? outcome.error : null))
      .toBe("upstream is down");
  });

  it("treats a run that could not book its successor as failed", async () => {
    const outcome = await runAndSchedule({
      run: async () => result,
      schedule: vi.fn(async () => { throw new Error("QStash refused"); }),
      now,
    });

    expect(outcome.status).toBe("failed");
  });

  it("books the successor with the caller's own failure interval", async () => {
    const booked: Date[] = [];
    const outcome = await runAndSchedule({
      now: new Date("2026-09-07T04:00:00Z"),
      run: async () => {
        throw new Error("the sweep failed");
      },
      schedule: async (at) => {
        booked.push(at);
      },
      nextAfterFailure: (now) => new Date(now.getTime() + 60 * 60 * 1000),
    });

    expect(outcome.status).toBe("failed");
    expect(booked[0].toISOString()).toBe("2026-09-07T05:00:00.000Z");
  });

  it("says whether the successor was booked", async () => {
    const booked = await runAndSchedule({
      run: async () => { throw new Error("upstream is down"); },
      schedule: async () => {},
      now,
    });
    const lost = await runAndSchedule({
      run: async () => { throw new Error("upstream is down"); },
      schedule: async () => { throw new Error("QStash is down too"); },
      now,
    });

    expect(booked).toMatchObject({ status: "failed", booked: true });
    expect(lost).toMatchObject({ status: "failed", booked: false });
  });

  it("backs off for an hour when the credential is what failed", async () => {
    // Nothing a retry does can fix a credential: it needs a person. Five-minute retries
    // only spend the day's QStash quota, which is what took the watchdog down on 2026-11-17.
    const booked: Date[] = [];
    await runAndSchedule({
      run: async () => { throw new CredentialError("LaLiga API refused the access token"); },
      schedule: async (at) => { booked.push(at); },
      now,
    });

    expect(booked[0].getTime() - now.getTime()).toBe(CREDENTIAL_FAILURE_INTERVAL_MS);
  });

  it("never shortens a caller's interval that is already longer than the credential back-off", async () => {
    const booked: Date[] = [];
    await runAndSchedule({
      run: async () => { throw new CredentialError("refused"); },
      schedule: async (at) => { booked.push(at); },
      nextAfterFailure: (at) => new Date(at.getTime() + 3 * CREDENTIAL_FAILURE_INTERVAL_MS),
      now,
    });

    expect(booked[0].getTime() - now.getTime()).toBe(3 * CREDENTIAL_FAILURE_INTERVAL_MS);
  });
});

describe("failureStatus", () => {
  it("answers 2xx when the successor is booked, so QStash does not retry and fork the chain", () => {
    // Each QStash retry is a fresh run with a fresh id, and each booked its own successor:
    // one failed delivery became four chains, and from 2026-11-11 they multiplied until
    // the daily quota of 1000 messages ran out.
    expect(failureStatus({ booked: true })).toBe(200);
  });

  it("answers 500 when nothing was booked, so QStash's retry is the only thing left", () => {
    expect(failureStatus({ booked: false })).toBe(500);
  });
});
