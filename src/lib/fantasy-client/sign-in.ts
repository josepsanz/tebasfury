import { createHash, randomBytes } from "node:crypto";
import { CredentialError } from "./errors";

/**
 * Signing in as LaLiga's mobile app, which is the only client the Fantasy API accepts.
 *
 * Until 2026-11-11 the credential was a refresh token captured from miliga.laliga.com,
 * issued to the WEB client. From that day the API answers `401 Invalid credentials` to
 * every token that client issues, while the token exchange itself keeps succeeding. The
 * app client below still works; Externoak/LaLigaApp found the same thing the same day.
 *
 * The app's redirect is `authredirect://`, which a desktop browser cannot open. Asking for
 * `response_mode=form_post` makes B2C answer with a page holding the code in a hidden
 * input instead of a redirect carrying it, and that page stays in the Network tab, so an
 * admin can copy the code — or the whole exported log — out of it.
 */
export const APP_CLIENT_ID = "af88bcff-1157-40a0-b579-030728aacf0b";
export const APP_REDIRECT_URI = "authredirect://com.lfp.laligafantasy";

const POLICY = "B2C_1A_5ULAIP_PARAMETRIZED_SIGNIN";
const TENANT = "https://login.laliga.es/laligadspprob2c.onmicrosoft.com/oauth2/v2.0";
const SCOPE = `openid ${APP_CLIENT_ID} offline_access`;

/** A PKCE pair, plus the `state` that ties the sign-in to the page that started it. */
export function createPkce(): { verifier: string; challenge: string; state: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge, state: randomBytes(8).toString("hex") };
}

export function buildAuthorizeUrl({ challenge, state }: { challenge: string; state: string }): string {
  const params = new URLSearchParams({
    p: POLICY,
    client_id: APP_CLIENT_ID,
    response_type: "code",
    response_mode: "form_post",
    redirect_uri: APP_REDIRECT_URI,
    scope: SCOPE,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    nonce: state,
  });
  return `${TENANT}/authorize?${params.toString()}`;
}

/** A B2C authorization code: a compact JWE, five base64url parts. */
const B2C_CODE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*){4}$/;

/**
 * The LaLiga authorization code in whatever the admin pasted.
 *
 * Accepts the bare code, the form_post page's HTML, a whole exported network log (HAR),
 * or the `authredirect://` URL. A HAR also carries GOOGLE's code in the `authresp` URL,
 * which is useless here — so a generic `code=` is never read, only the hidden input and
 * the app redirect.
 */
export function extractAuthCode(text: string): string | null {
  const trimmed = text.trim();
  if (B2C_CODE.test(trimmed)) return trimmed;

  const input = trimmed.match(/name=\\?['"]code\\?['"][^>]*?value=\\?['"]([A-Za-z0-9_.-]+)/);
  if (input) return input[1];

  const redirect = trimmed.match(/authredirect:\/\/[^\s"']*?[?&]code=([A-Za-z0-9_.-]+)/);
  if (redirect) return redirect[1];

  return null;
}

/** Redeems an authorization code for the app client's refresh token. */
export async function exchangeAuthCode({
  code,
  verifier,
}: {
  code: string;
  verifier: string;
}): Promise<string> {
  const res = await fetch(`${TENANT}/token?p=${POLICY}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: APP_CLIENT_ID,
      code,
      redirect_uri: APP_REDIRECT_URI,
      code_verifier: verifier,
      scope: SCOPE,
    }),
  });

  const body = (await res.json().catch(() => ({}))) as {
    refresh_token?: string;
    error?: string;
    error_description?: string;
  };

  if (!res.ok) {
    const reason = body.error_description ?? body.error ?? `HTTP ${res.status}`;
    throw new CredentialError(`LaLiga refused the sign-in code: ${reason}`);
  }
  if (!body.refresh_token) throw new CredentialError("The sign-in carried no refresh token");
  return body.refresh_token;
}
