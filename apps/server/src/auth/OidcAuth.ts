import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Cookies from "effect/http/Cookies";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import { requestUrl } from "../requestUrl.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import type { OidcAuthConfig } from "./OidcAuthConfig.ts";
import * as SessionStore from "./SessionStore.ts";
import { deriveAuthClientMetadata } from "./utils.ts";

export const OIDC_START_PATH = "/auth/oauth/start";
export const OIDC_CALLBACK_PATH = "/auth/oauth/callback";
export const OIDC_TX_COOKIE_NAME = "t3_oauth_tx";

const OIDC_TX_TTL_SECONDS = 10 * 60;
const OIDC_DISCOVERY_TTL_MS = 15 * 60 * 1000;
const OIDC_JWKS_TTL_MS = 15 * 60 * 1000;
const JWT_CLOCK_SKEW_SECONDS = 60;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

type SubtleCryptoKey = Awaited<ReturnType<typeof globalThis.crypto.subtle.importKey>>;
type SubtleImportAlgorithm = Parameters<typeof globalThis.crypto.subtle.importKey>[2];
type SubtleVerifyAlgorithm = Parameters<typeof globalThis.crypto.subtle.verify>[0];
type SubtleImportJwkFn = (
  format: "jwk",
  keyData: JwkKey,
  algorithm: SubtleImportAlgorithm,
  extractable: boolean,
  keyUsages: ReadonlyArray<"verify">,
) => Promise<SubtleCryptoKey>;

class OidcRemoteError extends Schema.TaggedError<OidcRemoteError>()("OidcRemoteError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {}

export type OidcErrorCode =
  | "provider_error"
  | "invalid_state"
  | "token_exchange_failed"
  | "invalid_id_token"
  | "access_denied"
  | "session_error";

export interface OidcIdentity {
  readonly subject: string;
  readonly email?: string | undefined;
  readonly emailVerified: boolean;
  readonly name?: string | undefined;
  readonly groups: ReadonlyArray<string>;
}

export interface OidcDiscoveryDocument {
  readonly issuer: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly userinfo_endpoint?: string | undefined;
  readonly jwks_uri?: string | undefined;
}

interface JwkKey {
  readonly kty?: string | undefined;
  readonly kid?: string | undefined;
  readonly use?: string | undefined;
  readonly alg?: string | undefined;
  readonly [key: string]: unknown;
}

interface JwksDocument {
  readonly keys: ReadonlyArray<JwkKey>;
}

interface OidcTransactionPayload {
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly returnTo: string;
  readonly exp: number;
}

interface OidcCacheState {
  discovery?: { readonly value: OidcDiscoveryDocument; readonly expiresAt: number } | undefined;
  jwks?: { readonly value: JwksDocument; readonly expiresAt: number } | undefined;
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function randomBase64Url(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(buf);
  return Base64Url.encode(buf);
}

function decodeBase64UrlBytes(value: string): Uint8Array<ArrayBuffer> | undefined {
  const decoded = Base64Url.decode(value);
  if (decoded._tag === "Failure") return undefined;
  const copy = new Uint8Array(new ArrayBuffer(decoded.success.byteLength));
  copy.set(decoded.success);
  return copy;
}

function decodeBase64UrlJson(value: string): Record<string, unknown> | undefined {
  const bytes = decodeBase64UrlBytes(value);
  if (bytes === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(textDecoder.decode(bytes));
    return isJsonRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function timingSafeEqualStrings(left: string, right: string): boolean {
  const a = textEncoder.encode(left);
  const b = textEncoder.encode(right);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) {
    diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return diff === 0;
}

async function computePkceS256Challenge(verifier: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", textEncoder.encode(verifier));
  return Base64Url.encode(new Uint8Array(digest));
}

async function createTransactionSigningKey(): Promise<SubtleCryptoKey> {
  const raw = new Uint8Array(32);
  globalThis.crypto.getRandomValues(raw);
  return globalThis.crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

async function sealTransactionCookie(
  key: SubtleCryptoKey,
  payload: OidcTransactionPayload,
): Promise<string> {
  const body = Base64Url.encode(textEncoder.encode(JSON.stringify(payload)));
  const signature = await globalThis.crypto.subtle.sign("HMAC", key, textEncoder.encode(body));
  return `${body}.${Base64Url.encode(new Uint8Array(signature))}`;
}

async function openTransactionCookie(
  key: SubtleCryptoKey,
  rawCookie: string | undefined,
  nowSeconds: number,
): Promise<OidcTransactionPayload | undefined> {
  if (rawCookie === undefined) return undefined;
  const dotIndex = rawCookie.indexOf(".");
  if (dotIndex <= 0 || dotIndex !== rawCookie.lastIndexOf(".")) return undefined;
  const body = rawCookie.slice(0, dotIndex);
  const sigBytes = decodeBase64UrlBytes(rawCookie.slice(dotIndex + 1));
  if (sigBytes === undefined) return undefined;

  const valid = await globalThis.crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes,
    textEncoder.encode(body),
  );
  if (!valid) return undefined;

  const parsed = decodeBase64UrlJson(body);
  if (parsed === undefined) return undefined;
  if (
    typeof parsed.state !== "string" ||
    typeof parsed.nonce !== "string" ||
    typeof parsed.codeVerifier !== "string" ||
    typeof parsed.returnTo !== "string" ||
    typeof parsed.exp !== "number"
  ) {
    return undefined;
  }
  if (nowSeconds > parsed.exp) return undefined;
  return {
    state: parsed.state,
    nonce: parsed.nonce,
    codeVerifier: parsed.codeVerifier,
    returnTo: sanitizeReturnTo(parsed.returnTo),
    exp: parsed.exp,
  };
}

/** Ensures `returnTo` stays strictly same-origin relative to prevent open redirects. */
export function sanitizeReturnTo(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return "/";
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    /[\r\n\0]/.test(trimmed)
  ) {
    return "/";
  }
  return trimmed;
}

function normalizeIssuer(issuer: string): string {
  return issuer.trim().replace(/\/+$/, "");
}

function extractStringList(value: unknown): ReadonlyArray<string> {
  if (Array.isArray(value)) {
    return value
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    return value
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  return [];
}

/**
 * Evaluates the fail-closed OIDC allowlist against a verified identity.
 * Email and domain rules require `emailVerified === true`.
 */
export function evaluateOidcAllowlist(config: OidcAuthConfig, identity: OidcIdentity): boolean {
  if (
    config.allowedEmails.length === 0 &&
    config.allowedDomains.length === 0 &&
    config.allowedSubjects.length === 0 &&
    config.allowedGroups.length === 0
  ) {
    return false;
  }

  if (config.allowedSubjects.includes(identity.subject)) {
    return true;
  }

  if (identity.emailVerified && identity.email !== undefined) {
    const normalizedEmail = identity.email.trim().toLowerCase();
    if (config.allowedEmails.includes(normalizedEmail)) {
      return true;
    }
    const atIndex = normalizedEmail.lastIndexOf("@");
    if (atIndex > 0) {
      const domain = normalizedEmail.slice(atIndex + 1);
      if (config.allowedDomains.includes(domain)) {
        return true;
      }
    }
  }

  if (config.allowedGroups.length > 0 && identity.groups.length > 0) {
    const allowedGroupSet = new Set(config.allowedGroups);
    if (identity.groups.some((group) => allowedGroupSet.has(group))) {
      return true;
    }
  }

  return false;
}

function jwtImportAndVerifyParams(alg: string):
  | {
      readonly importParams: SubtleImportAlgorithm;
      readonly verifyParams: SubtleVerifyAlgorithm;
      readonly expectedKty: string;
    }
  | undefined {
  switch (alg) {
    case "RS256":
      return {
        importParams: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        verifyParams: "RSASSA-PKCS1-v1_5",
        expectedKty: "RSA",
      };
    case "RS384":
      return {
        importParams: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" },
        verifyParams: "RSASSA-PKCS1-v1_5",
        expectedKty: "RSA",
      };
    case "RS512":
      return {
        importParams: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" },
        verifyParams: "RSASSA-PKCS1-v1_5",
        expectedKty: "RSA",
      };
    case "PS256":
      return {
        importParams: { name: "RSA-PSS", hash: "SHA-256" },
        verifyParams: { name: "RSA-PSS", saltLength: 32 },
        expectedKty: "RSA",
      };
    case "PS384":
      return {
        importParams: { name: "RSA-PSS", hash: "SHA-384" },
        verifyParams: { name: "RSA-PSS", saltLength: 48 },
        expectedKty: "RSA",
      };
    case "PS512":
      return {
        importParams: { name: "RSA-PSS", hash: "SHA-512" },
        verifyParams: { name: "RSA-PSS", saltLength: 64 },
        expectedKty: "RSA",
      };
    case "ES256":
      return {
        importParams: { name: "ECDSA", namedCurve: "P-256" },
        verifyParams: { name: "ECDSA", hash: "SHA-256" },
        expectedKty: "EC",
      };
    case "ES384":
      return {
        importParams: { name: "ECDSA", namedCurve: "P-384" },
        verifyParams: { name: "ECDSA", hash: "SHA-384" },
        expectedKty: "EC",
      };
    case "ES512":
      return {
        importParams: { name: "ECDSA", namedCurve: "P-521" },
        verifyParams: { name: "ECDSA", hash: "SHA-512" },
        expectedKty: "EC",
      };
    case "EdDSA":
      return {
        importParams: { name: "Ed25519" },
        verifyParams: { name: "Ed25519" },
        expectedKty: "OKP",
      };
    default:
      return undefined;
  }
}

/** Verifies an OIDC `id_token` signature against JWKS and validates core OIDC claims. */
export async function verifyOidcIdToken(input: {
  readonly idToken: string;
  readonly expectedIssuer: string;
  readonly expectedAudience: string;
  readonly expectedNonce: string;
  readonly nowSeconds: number;
  readonly loadJwks: (forceRefresh: boolean) => Promise<JwksDocument>;
}): Promise<Record<string, unknown> | undefined> {
  const parts = input.idToken.split(".");
  if (parts.length !== 3) return undefined;
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  if (!encodedHeader || !encodedPayload || !encodedSignature) return undefined;

  const header = decodeBase64UrlJson(encodedHeader);
  const claims = decodeBase64UrlJson(encodedPayload);
  const signatureBytes = decodeBase64UrlBytes(encodedSignature);
  if (header === undefined || claims === undefined || signatureBytes === undefined) {
    return undefined;
  }

  const alg = typeof header.alg === "string" ? header.alg : "";
  const algSpec = jwtImportAndVerifyParams(alg);
  if (algSpec === undefined) return undefined;
  const kid = typeof header.kid === "string" ? header.kid : undefined;

  const findCandidateKeys = (jwks: JwksDocument): ReadonlyArray<JwkKey> =>
    jwks.keys.filter((key) => {
      if (key.kty !== algSpec.expectedKty) return false;
      if (key.use !== undefined && key.use !== "sig") return false;
      if (kid !== undefined && key.kid !== undefined && key.kid !== kid) return false;
      if (kid !== undefined && key.kid === undefined) return false;
      return true;
    });

  let jwks = await input.loadJwks(false);
  let candidates = findCandidateKeys(jwks);
  if (candidates.length === 0) {
    jwks = await input.loadJwks(true);
    candidates = findCandidateKeys(jwks);
  }
  if (candidates.length === 0) return undefined;

  const signingInput = textEncoder.encode(`${encodedHeader}.${encodedPayload}`);
  let verified = false;
  for (const key of candidates) {
    try {
      const importJwk = globalThis.crypto.subtle.importKey.bind(
        globalThis.crypto.subtle,
      ) as unknown as SubtleImportJwkFn;
      const cryptoKey = await importJwk("jwk", key, algSpec.importParams, false, ["verify"]);
      if (
        await globalThis.crypto.subtle.verify(
          algSpec.verifyParams,
          cryptoKey,
          signatureBytes,
          signingInput,
        )
      ) {
        verified = true;
        break;
      }
    } catch {
      continue;
    }
  }
  if (!verified) return undefined;

  if (
    typeof claims.iss !== "string" ||
    normalizeIssuer(claims.iss) !== normalizeIssuer(input.expectedIssuer)
  ) {
    return undefined;
  }

  const aud = claims.aud;
  if (typeof aud === "string") {
    if (aud !== input.expectedAudience) return undefined;
  } else if (Array.isArray(aud)) {
    const audiences = aud.filter((entry): entry is string => typeof entry === "string");
    if (!audiences.includes(input.expectedAudience)) return undefined;
    if (audiences.length > 1 && claims.azp !== input.expectedAudience) return undefined;
  } else {
    return undefined;
  }

  if (typeof claims.exp !== "number" || input.nowSeconds > claims.exp + JWT_CLOCK_SKEW_SECONDS) {
    return undefined;
  }
  if (typeof claims.nbf === "number" && input.nowSeconds + JWT_CLOCK_SKEW_SECONDS < claims.nbf) {
    return undefined;
  }

  if (
    typeof claims.nonce !== "string" ||
    !timingSafeEqualStrings(claims.nonce, input.expectedNonce)
  ) {
    return undefined;
  }
  if (typeof claims.sub !== "string" || claims.sub.trim().length === 0) {
    return undefined;
  }

  return claims;
}

function resolvePublicOrigin(
  config: OidcAuthConfig,
  request: HttpServerRequest.HttpServerRequest,
): string | undefined {
  if (config.publicOrigin !== undefined) return config.publicOrigin;
  const parsed = requestUrl(request);
  return Option.isSome(parsed) ? parsed.value.origin : undefined;
}

function isSecureOrigin(
  config: OidcAuthConfig,
  request: HttpServerRequest.HttpServerRequest,
): boolean {
  if (config.publicOrigin !== undefined) {
    return config.publicOrigin.startsWith("https://");
  }
  return Option.exists(requestUrl(request), (url) => url.protocol === "https:");
}

function redirectWithCookies(
  location: string,
  cookies: Cookies.Cookies,
): HttpServerResponse.HttpServerResponse {
  const response = HttpServerResponse.empty({
    status: 302,
    headers: {
      location,
      "cache-control": "no-store",
      pragma: "no-cache",
    },
  });
  return HttpServerResponse.mergeCookies(response, cookies);
}

function clearTxCookie(secure: boolean): Cookies.Cookies {
  const result = Cookies.set(Cookies.empty, OIDC_TX_COOKIE_NAME, "", {
    httpOnly: true,
    path: "/auth/oauth",
    sameSite: "lax",
    secure,
    maxAge: 0,
  });
  return result._tag === "Success" ? result.success : Cookies.empty;
}

function errorRedirect(
  code: OidcErrorCode,
  secure: boolean,
): HttpServerResponse.HttpServerResponse {
  return redirectWithCookies(`/?oauth_error=${encodeURIComponent(code)}`, clearTxCookie(secure));
}

export interface OidcRouteHandlersOptions {
  readonly fetchFn?: typeof globalThis.fetch | undefined;
}

/**
 * Builds the `GET /auth/oauth/start` and `GET /auth/oauth/callback` handlers with an
 * isolated signing key and discovery/JWKS cache.
 */
export function makeOidcRouteHandlers(options?: OidcRouteHandlersOptions) {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const cache: OidcCacheState = {};
  let signingKeyPromise: Promise<SubtleCryptoKey> | undefined;

  const getSigningKey = (): Promise<SubtleCryptoKey> => {
    signingKeyPromise ??= createTransactionSigningKey();
    return signingKeyPromise;
  };

  const fetchJson = async (url: string, init?: RequestInit): Promise<unknown> => {
    const response = await fetchFn(url, {
      ...init,
      redirect: "error",
    });
    if (!response.ok) return undefined;
    return response.json();
  };

  const fetchJsonRecord = async (
    url: string,
    init?: RequestInit,
  ): Promise<Record<string, unknown> | undefined> => {
    const raw = await fetchJson(url, init);
    return isJsonRecord(raw) ? raw : undefined;
  };

  const loadDiscovery = async (
    config: OidcAuthConfig,
    nowMs: number,
    forceRefresh = false,
  ): Promise<OidcDiscoveryDocument | undefined> => {
    if (config.issuer === undefined) {
      if (config.authorizationUrl === undefined || config.tokenUrl === undefined) return undefined;
      return {
        issuer: config.provider,
        authorization_endpoint: config.authorizationUrl,
        token_endpoint: config.tokenUrl,
        ...(config.userinfoUrl !== undefined ? { userinfo_endpoint: config.userinfoUrl } : {}),
        ...(config.jwksUrl !== undefined ? { jwks_uri: config.jwksUrl } : {}),
      };
    }

    if (!forceRefresh && cache.discovery !== undefined && nowMs < cache.discovery.expiresAt) {
      return cache.discovery.value;
    }

    const discoveryUrl = `${normalizeIssuer(config.issuer)}/.well-known/openid-configuration`;
    const raw = await fetchJsonRecord(discoveryUrl, {
      headers: { accept: "application/json" },
    });
    if (raw === undefined) return undefined;
    const authorizationEndpoint =
      config.authorizationUrl ??
      (typeof raw.authorization_endpoint === "string" ? raw.authorization_endpoint : undefined);
    const tokenEndpoint =
      config.tokenUrl ?? (typeof raw.token_endpoint === "string" ? raw.token_endpoint : undefined);
    const issuer = typeof raw.issuer === "string" ? raw.issuer : config.issuer;
    if (authorizationEndpoint === undefined || tokenEndpoint === undefined) return undefined;

    const doc: OidcDiscoveryDocument = {
      issuer,
      authorization_endpoint: authorizationEndpoint,
      token_endpoint: tokenEndpoint,
      userinfo_endpoint:
        config.userinfoUrl ??
        (typeof raw.userinfo_endpoint === "string" ? raw.userinfo_endpoint : undefined),
      jwks_uri: config.jwksUrl ?? (typeof raw.jwks_uri === "string" ? raw.jwks_uri : undefined),
    };
    cache.discovery = { value: doc, expiresAt: nowMs + OIDC_DISCOVERY_TTL_MS };
    return doc;
  };

  const loadJwks = async (
    jwksUri: string,
    nowMs: number,
    forceRefresh: boolean,
  ): Promise<JwksDocument> => {
    if (!forceRefresh && cache.jwks !== undefined && nowMs < cache.jwks.expiresAt) {
      return cache.jwks.value;
    }
    const raw = await fetchJsonRecord(jwksUri, { headers: { accept: "application/json" } });
    if (raw === undefined || !Array.isArray(raw.keys)) {
      return { keys: [] };
    }
    const keys = raw.keys.filter(isJsonRecord) as ReadonlyArray<JwkKey>;
    const doc: JwksDocument = { keys };
    cache.jwks = { value: doc, expiresAt: nowMs + OIDC_JWKS_TTL_MS };
    return doc;
  };

  const resolveGitHubIdentity = async (
    config: OidcAuthConfig,
    accessToken: string,
  ): Promise<OidcIdentity | undefined> => {
    const userUrl = config.userinfoUrl ?? "https://api.github.com/user";
    const headers = {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${accessToken}`,
      "user-agent": "t3code-oidc",
    };
    const rawUser = await fetchJsonRecord(userUrl, { headers });
    if (rawUser === undefined) return undefined;
    const id = rawUser.id;
    if (typeof id !== "number" && typeof id !== "string") return undefined;

    let email: string | undefined;
    let emailVerified = false;
    const emailsUrl = `${userUrl.replace(/\/+$/, "")}/emails`;
    const rawEmails = await fetchJson(emailsUrl, { headers }).catch(() => undefined);
    if (Array.isArray(rawEmails)) {
      const typedEmails = rawEmails.filter(
        (entry): entry is Record<string, unknown> =>
          isJsonRecord(entry) && typeof entry.email === "string",
      );
      const primaryVerified = typedEmails.find(
        (entry) => entry.primary === true && entry.verified === true,
      );
      const anyVerified = typedEmails.find((entry) => entry.verified === true);
      const chosen = primaryVerified ?? anyVerified;
      if (chosen !== undefined && typeof chosen.email === "string") {
        email = chosen.email.trim().toLowerCase();
        emailVerified = true;
      }
    }

    const name =
      typeof rawUser.name === "string" && rawUser.name.trim().length > 0
        ? rawUser.name.trim()
        : typeof rawUser.login === "string" && rawUser.login.trim().length > 0
          ? rawUser.login.trim()
          : undefined;

    return {
      subject: String(id),
      ...(email !== undefined ? { email } : {}),
      emailVerified,
      ...(name !== undefined ? { name } : {}),
      groups: [],
    };
  };

  const tryRemote = <A>(operation: string, run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) => new OidcRemoteError({ operation, cause }),
    });

  const handleStart = Effect.fn("OidcAuth.start")(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const oauth = config.oauth;
    if (oauth === undefined) {
      return HttpServerResponse.text("OAuth login is not configured.", { status: 404 });
    }

    const secure = isSecureOrigin(oauth, request);
    const origin = resolvePublicOrigin(oauth, request);
    if (origin === undefined) {
      return errorRedirect("provider_error", secure);
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const discovery = yield* tryRemote("discovery", () => loadDiscovery(oauth, nowMs)).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (discovery === undefined) {
      yield* Effect.logWarning("OAuth start failed: could not load provider discovery metadata.", {
        provider: oauth.provider,
      });
      return errorRedirect("provider_error", secure);
    }

    const reqUrl = requestUrl(request);
    const returnTo = sanitizeReturnTo(
      Option.isSome(reqUrl) ? reqUrl.value.searchParams.get("returnTo") : "/",
    );
    const state = randomBase64Url(32);
    const nonce = randomBase64Url(32);
    const codeVerifier = randomBase64Url(48);
    const codeChallenge = yield* Effect.promise(() => computePkceS256Challenge(codeVerifier));
    const nowSeconds = Math.floor(nowMs / 1000);
    const txPayload: OidcTransactionPayload = {
      state,
      nonce,
      codeVerifier,
      returnTo,
      exp: nowSeconds + OIDC_TX_TTL_SECONDS,
    };

    const key = yield* Effect.promise(getSigningKey);
    const sealed = yield* Effect.promise(() => sealTransactionCookie(key, txPayload));
    const cookieResult = Cookies.set(Cookies.empty, OIDC_TX_COOKIE_NAME, sealed, {
      httpOnly: true,
      path: "/auth/oauth",
      sameSite: "lax",
      secure,
      maxAge: Duration.seconds(OIDC_TX_TTL_SECONDS),
    });
    if (cookieResult._tag === "Failure") {
      return errorRedirect("session_error", secure);
    }

    const redirectUri = `${origin}${OIDC_CALLBACK_PATH}`;
    const authUrl = new URL(discovery.authorization_endpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", oauth.clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("scope", oauth.scopes.join(" "));
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    if (oauth.provider !== "github") {
      authUrl.searchParams.set("nonce", nonce);
    }

    return redirectWithCookies(authUrl.toString(), cookieResult.success);
  });

  const handleCallback = Effect.fn("OidcAuth.callback")(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* SessionStore.SessionStore;
    const oauth = config.oauth;
    if (oauth === undefined) {
      return HttpServerResponse.text("OAuth login is not configured.", { status: 404 });
    }

    const secure = isSecureOrigin(oauth, request);
    const reqUrl = requestUrl(request);
    if (Option.isNone(reqUrl)) {
      return errorRedirect("invalid_state", secure);
    }

    const params = reqUrl.value.searchParams;
    const providerError = params.get("error");
    if (providerError !== null && providerError.length > 0) {
      yield* Effect.logWarning("OAuth provider returned an error on callback.", {
        provider: oauth.provider,
        error: providerError,
      });
      return errorRedirect(
        providerError === "access_denied" ? "access_denied" : "provider_error",
        secure,
      );
    }

    const code = params.get("code")?.trim() ?? "";
    const state = params.get("state")?.trim() ?? "";
    if (code.length === 0 || state.length === 0) {
      return errorRedirect("invalid_state", secure);
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const nowSeconds = Math.floor(nowMs / 1000);
    const key = yield* Effect.promise(getSigningKey);
    const txCookieValue = request.cookies[OIDC_TX_COOKIE_NAME];
    const tx = yield* Effect.promise(() => openTransactionCookie(key, txCookieValue, nowSeconds));
    if (tx === undefined || !timingSafeEqualStrings(tx.state, state)) {
      return errorRedirect("invalid_state", secure);
    }

    const origin = resolvePublicOrigin(oauth, request);
    if (origin === undefined) {
      return errorRedirect("provider_error", secure);
    }
    const discovery = yield* tryRemote("discovery", () => loadDiscovery(oauth, nowMs)).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (discovery === undefined) {
      return errorRedirect("provider_error", secure);
    }

    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: `${origin}${OIDC_CALLBACK_PATH}`,
      client_id: oauth.clientId,
      client_secret: oauth.clientSecret,
      code_verifier: tx.codeVerifier,
    });
    const tokenResponse = yield* tryRemote("token_exchange", () =>
      fetchJsonRecord(discovery.token_endpoint, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: tokenBody.toString(),
      }),
    ).pipe(Effect.orElseSucceed(() => undefined));

    const accessToken =
      tokenResponse !== undefined && typeof tokenResponse.access_token === "string"
        ? tokenResponse.access_token
        : undefined;
    if (tokenResponse === undefined || accessToken === undefined) {
      yield* Effect.logWarning("OAuth token exchange failed.", { provider: oauth.provider });
      return errorRedirect("token_exchange_failed", secure);
    }

    let identity: OidcIdentity | undefined;
    if (oauth.provider === "github") {
      identity = yield* tryRemote("github_userinfo", () =>
        resolveGitHubIdentity(oauth, accessToken),
      ).pipe(Effect.orElseSucceed(() => undefined));
      if (identity === undefined) {
        return errorRedirect("invalid_id_token", secure);
      }
    } else {
      const idToken =
        typeof tokenResponse.id_token === "string" ? tokenResponse.id_token : undefined;
      if (idToken === undefined || discovery.jwks_uri === undefined) {
        yield* Effect.logWarning("OIDC callback missing id_token or jwks_uri.", {
          provider: oauth.provider,
        });
        return errorRedirect("invalid_id_token", secure);
      }
      const jwksUri = discovery.jwks_uri;
      const claims = yield* tryRemote("verify_id_token", () =>
        verifyOidcIdToken({
          idToken,
          expectedIssuer: discovery.issuer,
          expectedAudience: oauth.clientId,
          expectedNonce: tx.nonce,
          nowSeconds,
          loadJwks: (forceRefresh) => loadJwks(jwksUri, nowMs, forceRefresh),
        }),
      ).pipe(Effect.orElseSucceed(() => undefined));
      if (claims === undefined) {
        yield* Effect.logWarning("OIDC id_token verification failed.", {
          provider: oauth.provider,
        });
        return errorRedirect("invalid_id_token", secure);
      }

      const userinfoRecord =
        discovery.userinfo_endpoint !== undefined
          ? yield* tryRemote("userinfo", () =>
              fetchJsonRecord(discovery.userinfo_endpoint!, {
                headers: {
                  accept: "application/json",
                  authorization: `Bearer ${accessToken}`,
                },
              }),
            ).pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
      if (
        userinfoRecord !== undefined &&
        typeof userinfoRecord.sub === "string" &&
        userinfoRecord.sub !== claims.sub
      ) {
        return errorRedirect("invalid_id_token", secure);
      }

      const rawEmail =
        typeof claims.email === "string"
          ? claims.email
          : typeof userinfoRecord?.email === "string"
            ? userinfoRecord.email
            : undefined;
      const emailVerified =
        claims.email_verified === true ||
        (claims.email_verified === undefined && userinfoRecord?.email_verified === true);
      const rawName =
        typeof claims.name === "string"
          ? claims.name
          : typeof userinfoRecord?.name === "string"
            ? userinfoRecord.name
            : typeof claims.preferred_username === "string"
              ? claims.preferred_username
              : typeof userinfoRecord?.preferred_username === "string"
                ? userinfoRecord.preferred_username
                : undefined;

      const groups = [
        ...new Set([
          ...extractStringList(claims[oauth.groupsClaim]),
          ...extractStringList(userinfoRecord?.[oauth.groupsClaim]),
        ]),
      ];

      identity = {
        subject: claims.sub as string,
        ...(rawEmail !== undefined ? { email: rawEmail.trim().toLowerCase() } : {}),
        emailVerified,
        ...(rawName !== undefined && rawName.trim().length > 0 ? { name: rawName.trim() } : {}),
        groups,
      };
    }

    if (!evaluateOidcAllowlist(oauth, identity)) {
      yield* Effect.logWarning("OAuth sign-in denied by allowlist policy.", {
        provider: oauth.provider,
        subject: identity.subject,
        emailVerified: identity.emailVerified,
      });
      return errorRedirect("access_denied", secure);
    }

    const previousCredential = EnvironmentAuth.selectRequestCredential(
      request,
      sessions.cookieName,
      sessions.legacyCookieName,
    );
    const displayIdentity = identity.email ?? identity.name ?? identity.subject;
    const issued = yield* serverAuth
      .issueOidcBrowserSession({
        subject: `oidc:${oauth.provider}:${identity.subject}`,
        label: `${displayIdentity} via ${oauth.displayName}`,
        requestMetadata: deriveAuthClientMetadata({ request }),
        ...(previousCredential &&
        EnvironmentAuth.isBrowserCookieCredential(previousCredential.source)
          ? { previousSessionToken: previousCredential.token }
          : {}),
      })
      .pipe(
        Effect.tapError((cause) =>
          Effect.logError("Failed to issue T3 browser session after OAuth sign-in.", { cause }),
        ),
        Effect.orElseSucceed(() => undefined),
      );
    if (issued === undefined) {
      return errorRedirect("session_error", secure);
    }

    const withClearedTx = clearTxCookie(secure);
    const withSessionCookie = Cookies.set(withClearedTx, issued.cookieName, issued.sessionToken, {
      httpOnly: true,
      path: "/",
      sameSite: "lax",
      secure,
      expires: DateTime.toDate(issued.response.expiresAt),
    });
    if (withSessionCookie._tag === "Failure") {
      return errorRedirect("session_error", secure);
    }

    return redirectWithCookies(tx.returnTo, withSessionCookie.success);
  });

  return {
    handleStart,
    handleCallback,
  };
}

export const makeLayerRoutes = (options?: OidcRouteHandlersOptions) => {
  const handlers = makeOidcRouteHandlers(options);
  return Layer.mergeAll(
    HttpRouter.add("GET", OIDC_START_PATH, handlers.handleStart()),
    HttpRouter.add("GET", OIDC_CALLBACK_PATH, handlers.handleCallback()),
  );
};

export const layerRoutes = makeLayerRoutes();
