import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import {
  evaluateOidcAllowlist,
  makeLayerRoutes,
  OIDC_CALLBACK_PATH,
  OIDC_START_PATH,
  OIDC_TX_COOKIE_NAME,
  sanitizePairRedirect,
  sanitizeReturnTo,
} from "./OidcAuth.ts";
import { parseOidcAuthConfig, type OidcAuthConfig } from "./OidcAuthConfig.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const textEncoder = new TextEncoder();

async function createRsaTestSigner(kid: string) {
  const keyPair = await globalThis.crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const publicJwk = await globalThis.crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const jwks = {
    keys: [{ ...publicJwk, kid, use: "sig", alg: "RS256" }],
  };
  const signJwt = async (claims: Record<string, unknown>) => {
    const header = Base64Url.encode(
      textEncoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid })),
    );
    const payload = Base64Url.encode(textEncoder.encode(JSON.stringify(claims)));
    const signingInput = textEncoder.encode(`${header}.${payload}`);
    const sig = await globalThis.crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      keyPair.privateKey,
      signingInput,
    );
    return `${header}.${payload}.${Base64Url.encode(new Uint8Array(sig))}`;
  };
  return { jwks, signJwt };
}

function makeTestWebHandler(oauth: OidcAuthConfig, fetchFn: typeof globalThis.fetch) {
  const baseServices = Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer);
  const configLayer = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const base = yield* ServerConfig.ServerConfig;
      return { ...base, oauth } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-oidc-test-" })));

  const secretStoreLayer = ServerSecretStore.layer.pipe(
    Layer.provide(configLayer),
    Layer.provide(baseServices),
  );
  const envIdentityLayer = ServerEnvironment.layerIdentity.pipe(
    Layer.provide(configLayer),
    Layer.provide(baseServices),
  );
  const authLayer = EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(secretStoreLayer),
    Layer.provide(envIdentityLayer),
    Layer.provide(configLayer),
    Layer.provide(baseServices),
  );
  const httpPlatformLayer = HttpPlatform.layer.pipe(
    Layer.provideMerge(baseServices),
    Layer.provideMerge(Etag.layerWeak),
  );

  const routes = makeLayerRoutes({ fetchFn }).pipe(
    Layer.provideMerge(authLayer),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(secretStoreLayer),
    Layer.provideMerge(httpPlatformLayer),
    Layer.provideMerge(baseServices),
  );
  return HttpRouter.toWebHandler(routes, { disableLogger: true });
}

function extractCookieValue(
  setCookieHeaders: ReadonlyArray<string>,
  name: string,
): string | undefined {
  for (const header of setCookieHeaders) {
    const firstPart = header.split(";", 1)[0]?.trim() ?? "";
    if (firstPart.startsWith(`${name}=`)) {
      return firstPart.slice(name.length + 1);
    }
  }
  return undefined;
}

describe("OidcAuthConfig & helpers", () => {
  it("fails closed when credentials or allowlists are missing", () => {
    expect(parseOidcAuthConfig({})).toEqual({});

    const missingAllowlist = parseOidcAuthConfig({
      T3_OAUTH_PROVIDER: "authentik",
      T3_OAUTH_ISSUER: "https://auth.example.com/application/o/t3code/",
      T3_OAUTH_CLIENT_ID: "client-1",
      T3_OAUTH_CLIENT_SECRET: "secret-1",
    });
    expect(missingAllowlist.config).toBeUndefined();
    expect(missingAllowlist.warning).toContain("fail-closed");

    const validAuthentik = parseOidcAuthConfig({
      T3CODE_OAUTH_PROVIDER: "authentik",
      T3CODE_OAUTH_ISSUER: "https://auth.example.com/application/o/t3code/",
      T3CODE_OAUTH_CLIENT_ID: "client-1",
      T3CODE_OAUTH_CLIENT_SECRET: "secret-1",
      T3CODE_OAUTH_ALLOWED_GROUPS: "t3code-admins, dev-team",
      T3CODE_OAUTH_DISABLE_PAIRING_TOKEN: "true",
    });
    expect(validAuthentik.warning).toBeUndefined();
    expect(validAuthentik.config?.displayName).toBe("Authentik");
    expect(validAuthentik.config?.scopes).toContain("groups");
    expect(validAuthentik.config?.allowedGroups).toEqual(["t3code-admins", "dev-team"]);
    expect(validAuthentik.config?.disablePairingToken).toBe(true);
  });

  it("enforces verified emails for email/domain allowlists and matches groups/subjects", () => {
    const baseConfig: OidcAuthConfig = {
      provider: "authentik",
      displayName: "Authentik",
      issuer: "https://auth.example.com/application/o/t3code",
      clientId: "cid",
      clientSecret: "csec",
      scopes: ["openid", "email", "profile", "groups"],
      allowedEmails: ["alice@example.com"],
      allowedDomains: ["trusted.dev"],
      allowedSubjects: ["sub-999"],
      allowedGroups: ["homelab-admins"],
      groupsClaim: "groups",
      disablePairingToken: false,
    };

    expect(
      evaluateOidcAllowlist(baseConfig, {
        subject: "u1",
        email: "alice@example.com",
        emailVerified: false,
        groups: [],
      }),
    ).toBe(false);
    expect(
      evaluateOidcAllowlist(baseConfig, {
        subject: "u1",
        email: "alice@example.com",
        emailVerified: true,
        groups: [],
      }),
    ).toBe(true);
    expect(
      evaluateOidcAllowlist(baseConfig, {
        subject: "u2",
        email: "bob@trusted.dev",
        emailVerified: true,
        groups: [],
      }),
    ).toBe(true);
    expect(
      evaluateOidcAllowlist(baseConfig, {
        subject: "u3",
        email: "carol@other.org",
        emailVerified: true,
        groups: ["homelab-admins"],
      }),
    ).toBe(true);
    expect(
      evaluateOidcAllowlist(baseConfig, {
        subject: "sub-999",
        emailVerified: false,
        groups: [],
      }),
    ).toBe(true);
    expect(
      evaluateOidcAllowlist(baseConfig, {
        subject: "u4",
        email: "mallory@other.org",
        emailVerified: true,
        groups: ["users"],
      }),
    ).toBe(false);
  });

  it("blocks open redirects in sanitizeReturnTo", () => {
    expect(sanitizeReturnTo("/threads/123?tab=diff")).toBe("/threads/123?tab=diff");
    expect(sanitizeReturnTo("//evil.example/steal")).toBe("/");
    expect(sanitizeReturnTo("https://evil.example")).toBe("/");
    expect(sanitizeReturnTo("/\\evil.example")).toBe("/");
    expect(sanitizeReturnTo(null)).toBe("/");
  });
});

describe("OidcAuth HTTP flow", () => {
  it.live(
    "completes Authentik OIDC login with PKCE, JWKS verification, groups allowlist, and rejects bad state/nonce/disallowed user",
    () =>
      Effect.gen(function* () {
        const signer = yield* Effect.promise(() => createRsaTestSigner("test-kid-1"));
        const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        const issuer = "https://auth.example.com/application/o/t3code";
        let capturedNonce = "";
        let nextUserGroups: ReadonlyArray<string> = ["t3code-users"];
        let overrideNonce: string | undefined;

        const mockFetch: typeof globalThis.fetch = async (input) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (url === `${issuer}/.well-known/openid-configuration`) {
            return new Response(
              JSON.stringify({
                issuer,
                authorization_endpoint: `${issuer}/authorize/`,
                token_endpoint: `${issuer}/token/`,
                userinfo_endpoint: `${issuer}/userinfo/`,
                jwks_uri: `${issuer}/jwks/`,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url === `${issuer}/jwks/`) {
            return new Response(JSON.stringify(signer.jwks), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url === `${issuer}/token/`) {
            const idToken = await signer.signJwt({
              iss: issuer,
              sub: "authentik-user-42",
              aud: "t3code-client",
              exp: nowSeconds + 300,
              iat: nowSeconds,
              nonce: overrideNonce ?? capturedNonce,
              email: "konrad@dryja.dev",
              email_verified: true,
              name: "Konrad",
            });
            return new Response(
              JSON.stringify({
                access_token: "access-token-123",
                id_token: idToken,
                token_type: "Bearer",
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url === `${issuer}/userinfo/`) {
            return new Response(
              JSON.stringify({
                sub: "authentik-user-42",
                groups: nextUserGroups,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response("Not Found", { status: 404 });
        };

        const oauthConfig: OidcAuthConfig = {
          provider: "authentik",
          displayName: "Authentik",
          issuer,
          clientId: "t3code-client",
          clientSecret: "t3code-secret",
          scopes: ["openid", "email", "profile", "groups"],
          publicOrigin: "https://t3.example.com",
          allowedEmails: [],
          allowedDomains: [],
          allowedSubjects: [],
          allowedGroups: ["t3code-users"],
          groupsClaim: "groups",
          disablePairingToken: false,
        };

        const web = makeTestWebHandler(oauthConfig, mockFetch);
        yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));

        // 1. Happy path start -> callback
        const startRes = yield* Effect.promise(() =>
          web.handler(new Request(`https://t3.example.com${OIDC_START_PATH}?returnTo=%2Fsettings`)),
        );
        expect(startRes.status).toBe(302);
        const authRedirect = new URL(startRes.headers.get("location")!);
        expect(authRedirect.origin + authRedirect.pathname).toBe(`${issuer}/authorize/`);
        expect(authRedirect.searchParams.get("code_challenge_method")).toBe("S256");
        const state = authRedirect.searchParams.get("state")!;
        capturedNonce = authRedirect.searchParams.get("nonce")!;
        const startCookies = startRes.headers.getSetCookie();
        const txCookie = extractCookieValue(startCookies, OIDC_TX_COOKIE_NAME);
        expect(txCookie).toBeDefined();
        expect(
          startCookies.some(
            (entry) => entry.startsWith(`${OIDC_TX_COOKIE_NAME}=`) && entry.includes("Max-Age=600"),
          ),
        ).toBe(true);

        const callbackRes = yield* Effect.promise(() =>
          web.handler(
            new Request(
              `https://t3.example.com${OIDC_CALLBACK_PATH}?code=auth-code-1&state=${encodeURIComponent(state)}`,
              {
                headers: { cookie: `${OIDC_TX_COOKIE_NAME}=${txCookie}` },
              },
            ),
          ),
        );
        expect(callbackRes.status).toBe(302);
        expect(callbackRes.headers.get("location")).toBe("/settings");
        const setCookies = callbackRes.headers.getSetCookie();
        expect(
          setCookies.some(
            (entry) => entry.includes(`${OIDC_TX_COOKIE_NAME}=`) && entry.includes("Max-Age=0"),
          ),
        ).toBe(true);
        expect(
          setCookies.some(
            (entry) => entry.includes("t3_") && !entry.startsWith(`${OIDC_TX_COOKIE_NAME}=`),
          ),
        ).toBe(true);

        // 2. Bad state rejected
        const badStateRes = yield* Effect.promise(() =>
          web.handler(
            new Request(
              `https://t3.example.com${OIDC_CALLBACK_PATH}?code=auth-code-1&state=wrong-state`,
              { headers: { cookie: `${OIDC_TX_COOKIE_NAME}=${txCookie}` } },
            ),
          ),
        );
        expect(badStateRes.status).toBe(302);
        expect(badStateRes.headers.get("location")).toBe("/?oauth_error=invalid_state");

        // 3. Nonce mismatch rejected
        overrideNonce = "wrong-nonce";
        const badNonceRes = yield* Effect.promise(() =>
          web.handler(
            new Request(
              `https://t3.example.com${OIDC_CALLBACK_PATH}?code=auth-code-1&state=${encodeURIComponent(state)}`,
              { headers: { cookie: `${OIDC_TX_COOKIE_NAME}=${txCookie}` } },
            ),
          ),
        );
        expect(badNonceRes.headers.get("location")).toBe("/?oauth_error=invalid_id_token");
        overrideNonce = undefined;

        // 4. Disallowed group rejected (fail-closed)
        nextUserGroups = ["unrelated-group"];
        const deniedRes = yield* Effect.promise(() =>
          web.handler(
            new Request(
              `https://t3.example.com${OIDC_CALLBACK_PATH}?code=auth-code-1&state=${encodeURIComponent(state)}`,
              { headers: { cookie: `${OIDC_TX_COOKIE_NAME}=${txCookie}` } },
            ),
          ),
        );
        expect(deniedRes.headers.get("location")).toBe("/?oauth_error=access_denied");
      }),
  );

  it.effect("supports GitHub OAuth preset via /user and /user/emails", () =>
    Effect.gen(function* () {
      const mockFetch: typeof globalThis.fetch = async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://github.com/login/oauth/access_token") {
          return new Response(JSON.stringify({ access_token: "gho_test_token" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === "https://api.github.com/user") {
          return new Response(JSON.stringify({ id: 777, login: "kdryja", name: "Konrad" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === "https://api.github.com/user/emails") {
          return new Response(
            JSON.stringify([
              { email: "unverified@dryja.dev", primary: false, verified: false },
              { email: "konrad@dryja.dev", primary: true, verified: true },
            ]),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Not Found", { status: 404 });
      };

      const parsed = parseOidcAuthConfig({
        T3_OAUTH_PROVIDER: "github",
        T3_OAUTH_CLIENT_ID: "gh-client",
        T3_OAUTH_CLIENT_SECRET: "gh-secret",
        T3_OAUTH_PUBLIC_ORIGIN: "https://t3.example.com",
        T3_OAUTH_ALLOWED_EMAILS: "konrad@dryja.dev",
      });
      expect(parsed.config).toBeDefined();

      const web = makeTestWebHandler(parsed.config!, mockFetch);
      yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));

      const startRes = yield* Effect.promise(() =>
        web.handler(new Request(`https://t3.example.com${OIDC_START_PATH}`)),
      );
      expect(startRes.status).toBe(302);
      const authUrl = new URL(startRes.headers.get("location")!);
      expect(authUrl.origin + authUrl.pathname).toBe("https://github.com/login/oauth/authorize");
      const state = authUrl.searchParams.get("state")!;
      const txCookie = extractCookieValue(startRes.headers.getSetCookie(), OIDC_TX_COOKIE_NAME)!;

      const callbackRes = yield* Effect.promise(() =>
        web.handler(
          new Request(
            `https://t3.example.com${OIDC_CALLBACK_PATH}?code=gh-code&state=${encodeURIComponent(state)}`,
            { headers: { cookie: `${OIDC_TX_COOKIE_NAME}=${txCookie}` } },
          ),
        ),
      );
      expect(callbackRes.status).toBe(302);
      expect(callbackRes.headers.get("location")).toBe("/");
      expect(
        callbackRes.headers
          .getSetCookie()
          .some((entry) => entry.includes("t3_") && !entry.startsWith(`${OIDC_TX_COOKIE_NAME}=`)),
      ).toBe(true);
    }),
  );

  it("sanitizes native app pairing redirects strictly to t3code* pair schemes", () => {
    expect(sanitizePairRedirect("t3code://pair")).toBe("t3code://pair");
    expect(sanitizePairRedirect("t3code-fork://oauth-pair")).toBe("t3code-fork://oauth-pair");
    expect(sanitizePairRedirect("t3code-fork:///oauth-pair")).toBe("t3code-fork:///oauth-pair");
    expect(sanitizePairRedirect("t3code-dev://pair?ignored=1#frag")).toBe("t3code-dev://pair");
    expect(sanitizePairRedirect("https://evil.example/pair")).toBeUndefined();
    expect(sanitizePairRedirect("javascript:alert(1)")).toBeUndefined();
    expect(sanitizePairRedirect("t3code://evil/path")).toBeUndefined();
    expect(sanitizePairRedirect("t3code://user@pair")).toBeUndefined();
    expect(sanitizePairRedirect("")).toBeUndefined();
  });

  it.effect("mints a one-time pairing credential and redirects to t3code* appRedirect", () =>
    Effect.gen(function* () {
      const mockFetch: typeof globalThis.fetch = async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://github.com/login/oauth/access_token") {
          return new Response(JSON.stringify({ access_token: "gho_pair_token" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === "https://api.github.com/user") {
          return new Response(JSON.stringify({ id: 777, login: "kdryja", name: "Konrad" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === "https://api.github.com/user/emails") {
          return new Response(
            JSON.stringify([{ email: "konrad@dryja.dev", primary: true, verified: true }]),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Not Found", { status: 404 });
      };

      const parsed = parseOidcAuthConfig({
        T3_OAUTH_PROVIDER: "github",
        T3_OAUTH_CLIENT_ID: "gh-client",
        T3_OAUTH_CLIENT_SECRET: "gh-secret",
        T3_OAUTH_PUBLIC_ORIGIN: "https://t3.example.com",
        T3_OAUTH_ALLOWED_EMAILS: "konrad@dryja.dev",
      });
      const web = makeTestWebHandler(parsed.config!, mockFetch);
      yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));

      // Reject non-t3code appRedirect values up front.
      const invalidRes = yield* Effect.promise(() =>
        web.handler(
          new Request(
            `https://t3.example.com${OIDC_START_PATH}?client=pair&appRedirect=${encodeURIComponent("https://evil.example/steal")}`,
          ),
        ),
      );
      expect(invalidRes.status).toBe(400);

      // Mobile / desktop deep-link flow.
      const startRes = yield* Effect.promise(() =>
        web.handler(
          new Request(
            `https://t3.example.com${OIDC_START_PATH}?client=pair&appRedirect=${encodeURIComponent("t3code-fork://oauth-pair")}`,
          ),
        ),
      );
      expect(startRes.status).toBe(302);
      const authUrl = new URL(startRes.headers.get("location")!);
      const state = authUrl.searchParams.get("state")!;
      const txCookie = extractCookieValue(startRes.headers.getSetCookie(), OIDC_TX_COOKIE_NAME)!;

      // Provider error redirects back to appRedirect so Custom Tabs dismisses cleanly.
      const errorRes = yield* Effect.promise(() =>
        web.handler(
          new Request(
            `https://t3.example.com${OIDC_CALLBACK_PATH}?error=access_denied&state=${encodeURIComponent(state)}`,
            { headers: { cookie: `${OIDC_TX_COOKIE_NAME}=${txCookie}` } },
          ),
        ),
      );
      expect(errorRes.status).toBe(302);
      expect(errorRes.headers.get("location")).toBe(
        "t3code-fork://oauth-pair?oauth_error=access_denied",
      );

      // Successful callback mints a pairing credential and redirects with pairingUrl.
      const callbackRes = yield* Effect.promise(() =>
        web.handler(
          new Request(
            `https://t3.example.com${OIDC_CALLBACK_PATH}?code=gh-code&state=${encodeURIComponent(state)}`,
            { headers: { cookie: `${OIDC_TX_COOKIE_NAME}=${txCookie}` } },
          ),
        ),
      );
      expect(callbackRes.status).toBe(302);
      const location = callbackRes.headers.get("location")!;
      expect(location.startsWith("t3code-fork://oauth-pair?pairingUrl=")).toBe(true);
      const redirected = new URL(location);
      const pairingUrl = redirected.searchParams.get("pairingUrl")!;
      expect(pairingUrl.startsWith("https://t3.example.com/pair#token=")).toBe(true);
      expect(pairingUrl.split("#token=")[1]!.length).toBeGreaterThan(10);

      // Browser handoff (no appRedirect) renders a no-store HTML page with the pairing code.
      const browserStartRes = yield* Effect.promise(() =>
        web.handler(new Request(`https://t3.example.com${OIDC_START_PATH}?client=pair`)),
      );
      expect(browserStartRes.status).toBe(302);
      const browserState = new URL(browserStartRes.headers.get("location")!).searchParams.get(
        "state",
      )!;
      const browserTx = extractCookieValue(
        browserStartRes.headers.getSetCookie(),
        OIDC_TX_COOKIE_NAME,
      )!;
      const htmlRes = yield* Effect.promise(() =>
        web.handler(
          new Request(
            `https://t3.example.com${OIDC_CALLBACK_PATH}?code=gh-code&state=${encodeURIComponent(browserState)}`,
            { headers: { cookie: `${OIDC_TX_COOKIE_NAME}=${browserTx}` } },
          ),
        ),
      );
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("content-type")).toContain("text/html");
      expect(htmlRes.headers.get("cache-control")).toBe("no-store");
      const body = yield* Effect.promise(() => htmlRes.text());
      expect(body).toContain("Open in T3 Code Desktop");
      expect(body).toContain("t3code://pair?pairingUrl=");
    }),
  );
});
