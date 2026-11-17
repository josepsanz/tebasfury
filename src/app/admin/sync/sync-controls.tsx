"use client";

import { useState, useTransition } from "react";
import {
  completeLaLigaSignIn,
  startLaLigaSignIn,
  triggerPlayerSweepNow,
  triggerSyncNow,
  type ActionResult,
} from "./actions";
import { buttonLabel, type Busy } from "./button-label";

export function SyncControls({
  hasCredential,
  lastPlayerSweep,
}: {
  hasCredential: boolean;
  lastPlayerSweep: Date | null;
}) {
  const [result, setResult] = useState<ActionResult | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [pending, startTransition] = useTransition();

  const run = (which: Exclude<Busy, null>, action: () => Promise<ActionResult>) => {
    setBusy(which);
    startTransition(async () => setResult(await action()));
  };

  return (
    <div className="mt-6 space-y-6">
      <form
        action={(formData) => run("credential", () => completeLaLigaSignIn(formData))}
        className="space-y-3"
      >
        <h2 className="text-sm font-medium">Replace the LaLiga credential</h2>
        <ol
          className="list-decimal space-y-1 pl-5 text-sm"
          style={{ color: "var(--board-ink-dim)" }}
        >
          <li>
            Open the browser&rsquo;s Network tab and turn on Persist Logs, then open the
            sign-in and log in with the league&rsquo;s Google account.
          </li>
          <li>
            The page ends blank, or the browser asks for an app to open a link. In the
            Network tab, open the last <code>authresp</code> request and copy the value of
            the hidden <code>code</code> input from its response. Exporting the whole log
            and pasting that works too.
          </li>
          <li>Paste it here within ten minutes and store it.</li>
        </ol>
        <button
          type="button"
          disabled={pending}
          onClick={async () => {
            // Opened before the await, while the click still counts as one: a window
            // opened after it is a popup, and browsers block those.
            const tab = window.open("", "_blank");
            const { url } = await startLaLigaSignIn();
            if (tab) {
              tab.opener = null;
              tab.location.href = url;
            } else {
              window.location.href = url;
            }
          }}
          className="board-button"
        >
          Open LaLiga sign-in
        </button>
        <label htmlFor="signInCode" className="sr-only">
          Sign-in code
        </label>
        <textarea
          id="signInCode"
          name="signInCode"
          rows={3}
          className="w-full rounded-md border px-3 py-2 font-mono text-xs"
          style={{ background: "transparent", color: "var(--board-ink)" }}
          placeholder="The code, the page that holds it, or the exported network log"
        />
        <button type="submit" disabled={pending} className="board-button">
          Store credential
        </button>
      </form>

      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          disabled={pending || !hasCredential}
          onClick={() => run("sync", triggerSyncNow)}
          className="board-button board-button-primary"
        >
          {buttonLabel("sync", pending, busy)}
        </button>

        <button
          type="button"
          disabled={pending || !hasCredential}
          onClick={() => run("sweep", triggerPlayerSweepNow)}
          className="board-button"
        >
          {buttonLabel("sweep", pending, busy)}
        </button>
      </div>

      <p className="text-[11px]" style={{ color: "var(--board-ink-dim)" }}>
        {lastPlayerSweep
          ? `Last successful sweep: ${lastPlayerSweep.toISOString()}`
          : "Players have never been swept."}
      </p>

      {result && (
        <p
          role="status"
          className="text-sm"
          style={result.ok ? undefined : { color: "var(--board-alert)" }}
        >
          {result.message}
        </p>
      )}
    </div>
  );
}
