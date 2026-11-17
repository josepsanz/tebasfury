import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialError } from "./errors";
import {
  APP_CLIENT_ID,
  APP_REDIRECT_URI,
  buildAuthorizeUrl,
  createPkce,
  exchangeAuthCode,
  extractAuthCode,
} from "./sign-in";

// The shape of the B2C authorization code: a compact JWE, five dot-separated parts.
const CODE = "eyJraWQiOiJDandF.Qd13102bBVunYh6B1Hs55.gNEx9VjAQ7j2Itxt.9SHQFaH6pMPgJ2Dk-_x.kXyd14o8b5YrJfyRdwkIfg";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createPkce", () => {
  it("pairs a verifier with its S256 challenge", () => {
    const { verifier, challenge, state } = createPkce();

    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect(state).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("buildAuthorizeUrl", () => {
  it("asks for the APP client, and for the code in a page rather than a redirect", () => {
    const url = new URL(buildAuthorizeUrl({ challenge: "abc", state: "s1" }));
    const q = url.searchParams;

    expect(url.origin + url.pathname).toBe(
      "https://login.laliga.es/laligadspprob2c.onmicrosoft.com/oauth2/v2.0/authorize",
    );
    expect(q.get("client_id")).toBe(APP_CLIENT_ID);
    expect(q.get("redirect_uri")).toBe(APP_REDIRECT_URI);
    // A browser cannot follow `authredirect://`; form_post leaves the code in a page the
    // Network tab keeps, which is the only reason a desktop browser can finish this.
    expect(q.get("response_mode")).toBe("form_post");
    expect(q.get("code_challenge")).toBe("abc");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("scope")).toBe(`openid ${APP_CLIENT_ID} offline_access`);
    expect(q.get("state")).toBe("s1");
  });
});

describe("extractAuthCode", () => {
  it("takes a bare code as it is", () => {
    expect(extractAuthCode(`  ${CODE}\n`)).toBe(CODE);
  });

  it("finds the code in the form_post page", () => {
    const html =
      "<form id='auto' method='post' action='authredirect://com.lfp.laligafantasy/'><div>" +
      "<input type='hidden' name='state' id='state' value='5459d877685e401b'/>" +
      `<input type='hidden' name='code' id='code' value='${CODE}'/></div></form>`;
    expect(extractAuthCode(html)).toBe(CODE);
  });

  it("finds it in a whole network export, past Google's own code", () => {
    // How the owner actually got one on 2026-11-17. The export also holds Google's code in
    // the `authresp` URL, and that one is useless here: it must not be the one picked.
    const har = JSON.stringify({
      log: {
        entries: [
          { request: { url: "https://login.laliga.es/x/oauth2/authresp?state=a&code=4%2F0AUn6Hd9K9&scope=email" } },
          {
            response: {
              content: {
                text: `<input type='hidden' name='code' id='code' value='${CODE}'/>`,
              },
            },
          },
        ],
      },
    });
    expect(extractAuthCode(har)).toBe(CODE);
  });

  it("finds it in the app redirect, if a browser does show one", () => {
    expect(extractAuthCode(`authredirect://com.lfp.laligafantasy?state=s1&code=${CODE}`)).toBe(CODE);
  });

  it("finds nothing in text without a LaLiga code", () => {
    expect(extractAuthCode("https://login.laliga.es/x/oauth2/authresp?code=4%2F0AUn6Hd9K9")).toBeNull();
    expect(extractAuthCode("hello")).toBeNull();
  });
});

describe("exchangeAuthCode", () => {
  it("redeems the code with its verifier for a refresh token", async () => {
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
      async () => new Response(JSON.stringify({ access_token: "at", refresh_token: "rt" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(exchangeAuthCode({ code: CODE, verifier: "v1" })).resolves.toBe("rt");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain("/oauth2/v2.0/token?p=B2C_1A_5ULAIP_PARAMETRIZED_SIGNIN");
    const body = new URLSearchParams(String(init?.body));
    expect(Object.fromEntries(body)).toMatchObject({
      grant_type: "authorization_code",
      client_id: APP_CLIENT_ID,
      code: CODE,
      code_verifier: "v1",
      redirect_uri: APP_REDIRECT_URI,
    });
  });

  it("names a refused code as the credential state, with the provider's reason", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ error: "invalid_grant", error_description: "AADB2C90080: The provided grant has expired." }),
            { status: 400 },
          ),
      ),
    );

    const error = await exchangeAuthCode({ code: CODE, verifier: "v1" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CredentialError);
    expect((error as Error).message).toContain("AADB2C90080");
  });

  it("refuses a response without a refresh token", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ access_token: "at" }), { status: 200 })));
    await expect(exchangeAuthCode({ code: CODE, verifier: "v1" })).rejects.toBeInstanceOf(CredentialError);
  });
});
