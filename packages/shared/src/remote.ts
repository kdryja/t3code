import * as Schema from "effect/Schema";

import { parseUrl } from "./url.ts";

const PAIRING_TOKEN_PARAM = "token";
const HOSTED_PAIRING_HOST_PARAM = "host";
const HOSTED_PAIRING_LABEL_PARAM = "label";
const PAIRING_APP_LINK_PARAM = "pairingUrl";
const APP_LINK_PROTOCOL = /^t3code(?:-[a-z0-9-]+)?:$/;
const SUPPORTED_REMOTE_BACKEND_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);

export const readHashParams = (url: URL): URLSearchParams =>
  new URLSearchParams(url.hash.startsWith("#") ? url.hash.slice(1) : url.hash);

export class RemoteBackendUrlMissingError extends Schema.TaggedError<RemoteBackendUrlMissingError>()(
  "RemoteBackendUrlMissingError",
  {},
) {
  override get message(): string {
    return "Enter a backend URL.";
  }
}

export class RemotePairingUrlInvalidError extends Schema.TaggedError<RemotePairingUrlInvalidError>()(
  "RemotePairingUrlInvalidError",
  {
    cause: Schema.optional(Schema.Defect()),
    protocol: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return "Pairing URL is invalid.";
  }
}

export class RemoteBackendUrlInvalidError extends Schema.TaggedError<RemoteBackendUrlInvalidError>()(
  "RemoteBackendUrlInvalidError",
  {
    source: Schema.Literals(["direct-host", "hosted-pairing-host"]),
    cause: Schema.optional(Schema.Defect()),
    protocol: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return "Backend URL is invalid.";
  }
}

export class RemotePairingTokenMissingError extends Schema.TaggedError<RemotePairingTokenMissingError>()(
  "RemotePairingTokenMissingError",
  { host: Schema.String },
) {
  override get message(): string {
    return "Pairing URL is missing its token.";
  }
}

export class RemotePairingCodeMissingError extends Schema.TaggedError<RemotePairingCodeMissingError>()(
  "RemotePairingCodeMissingError",
  { host: Schema.String },
) {
  override get message(): string {
    return "Enter a pairing code.";
  }
}

export const RemotePairingTargetError = Schema.Union([
  RemoteBackendUrlMissingError,
  RemotePairingUrlInvalidError,
  RemoteBackendUrlInvalidError,
  RemotePairingTokenMissingError,
  RemotePairingCodeMissingError,
]);
export type RemotePairingTargetError = typeof RemotePairingTargetError.Type;

const hasSupportedRemoteBackendProtocol = (url: URL): boolean =>
  SUPPORTED_REMOTE_BACKEND_PROTOCOLS.has(url.protocol);

const normalizeRemoteBaseUrl = (
  rawValue: string,
  source: RemoteBackendUrlInvalidError["source"],
): URL => {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    throw new RemoteBackendUrlMissingError();
  }

  const withoutLeadingSlashes = trimmed.replace(/^\/+/, "");
  const normalizedInput = /^[a-zA-Z][a-zA-Z\d+-]*:\/\//.test(withoutLeadingSlashes)
    ? withoutLeadingSlashes
    : `https://${withoutLeadingSlashes}`;
  let url: URL;
  try {
    url = new URL(normalizedInput);
  } catch (cause) {
    throw new RemoteBackendUrlInvalidError({ source, cause });
  }
  if (!hasSupportedRemoteBackendProtocol(url)) {
    throw new RemoteBackendUrlInvalidError({
      source,
      protocol: url.protocol,
    });
  }
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url;
};

const toHttpBaseUrl = (url: URL): string => {
  const next = new URL(url.toString());
  if (next.protocol === "ws:") {
    next.protocol = "http:";
  } else if (next.protocol === "wss:") {
    next.protocol = "https:";
  }
  next.pathname = "/";
  next.search = "";
  next.hash = "";
  return next.toString();
};

const toWsBaseUrl = (url: URL): string => {
  const next = new URL(url.toString());
  if (next.protocol === "http:") {
    next.protocol = "ws:";
  } else if (next.protocol === "https:") {
    next.protocol = "wss:";
  }
  next.pathname = "/";
  next.search = "";
  next.hash = "";
  return next.toString();
};

export interface ResolvedRemotePairingTarget {
  readonly credential: string;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
}

export interface HostedPairingRequest {
  readonly host: string;
  readonly token: string;
  readonly label: string;
}

export const getPairingTokenFromUrl = (url: URL): string | null => {
  const hashToken = readHashParams(url).get(PAIRING_TOKEN_PARAM)?.trim() ?? "";
  if (hashToken.length > 0) {
    return hashToken;
  }

  const searchToken = url.searchParams.get(PAIRING_TOKEN_PARAM)?.trim() ?? "";
  return searchToken.length > 0 ? searchToken : null;
};

export const stripPairingTokenFromUrl = (url: URL): URL => {
  const next = new URL(url.toString());
  const hashParams = readHashParams(next);
  if (hashParams.has(PAIRING_TOKEN_PARAM)) {
    hashParams.delete(PAIRING_TOKEN_PARAM);
    next.hash = hashParams.toString();
  }
  next.searchParams.delete(PAIRING_TOKEN_PARAM);
  return next;
};

export const setPairingTokenOnUrl = (url: URL, credential: string): URL => {
  const next = new URL(url.toString());
  next.searchParams.delete(PAIRING_TOKEN_PARAM);
  next.hash = new URLSearchParams([[PAIRING_TOKEN_PARAM, credential]]).toString();
  return next;
};

export const readHostedPairingRequest = (url: URL): HostedPairingRequest | null => {
  const host = url.searchParams.get(HOSTED_PAIRING_HOST_PARAM)?.trim() ?? "";
  const token = getPairingTokenFromUrl(url)?.trim() ?? "";
  const label = url.searchParams.get(HOSTED_PAIRING_LABEL_PARAM)?.trim() ?? "";

  if (!host || !token) {
    return null;
  }

  return {
    host,
    token,
    label,
  };
};

/** Wraps a pairing URL in the `t3code://pair` link that desktop opens and mobile scans. */
export const buildPairingAppLink = (pairingUrl: string): string =>
  `t3code://pair?${new URLSearchParams([[PAIRING_APP_LINK_PARAM, pairingUrl]])}`;

/** Reads the pairing URL from a `t3code://pair` link on any app channel scheme. */
export const readPairingAppLink = (value: string): string | null => {
  const url = parseUrl(value);
  if (!url) return null;
  if (!APP_LINK_PROTOCOL.test(url.protocol) || url.host !== "pair") return null;
  if (url.pathname !== "" && url.pathname !== "/") return null;
  return url.searchParams.get(PAIRING_APP_LINK_PARAM)?.trim() || null;
};

export const resolveRemotePairingTarget = (input: {
  readonly pairingUrl?: string;
  readonly host?: string;
  readonly pairingCode?: string;
}): ResolvedRemotePairingTarget => {
  const pairingUrl = input.pairingUrl?.trim() ?? "";
  if (pairingUrl.length > 0) {
    let url: URL;
    try {
      url = new URL(pairingUrl);
    } catch (cause) {
      throw new RemotePairingUrlInvalidError({ cause });
    }
    if (!hasSupportedRemoteBackendProtocol(url)) {
      throw new RemotePairingUrlInvalidError({
        protocol: url.protocol,
      });
    }
    const hostedPairingRequest = readHostedPairingRequest(url);
    if (hostedPairingRequest) {
      const hostedBackendUrl = normalizeRemoteBaseUrl(
        hostedPairingRequest.host,
        "hosted-pairing-host",
      );
      return {
        credential: hostedPairingRequest.token,
        httpBaseUrl: toHttpBaseUrl(hostedBackendUrl),
        wsBaseUrl: toWsBaseUrl(hostedBackendUrl),
      };
    }

    const credential = getPairingTokenFromUrl(url) ?? "";
    if (!credential) {
      throw new RemotePairingTokenMissingError({ host: url.host });
    }
    return {
      credential,
      httpBaseUrl: toHttpBaseUrl(url),
      wsBaseUrl: toWsBaseUrl(url),
    };
  }

  const host = input.host?.trim() ?? "";
  const pairingCode = input.pairingCode?.trim() ?? "";
  if (!host) {
    throw new RemoteBackendUrlMissingError();
  }
  const normalizedHost = normalizeRemoteBaseUrl(host, "direct-host");
  if (!pairingCode) {
    throw new RemotePairingCodeMissingError({ host: normalizedHost.host });
  }

  return {
    credential: pairingCode,
    httpBaseUrl: toHttpBaseUrl(normalizedHost),
    wsBaseUrl: toWsBaseUrl(normalizedHost),
  };
};

export interface RemoteServerOAuthInfo {
  readonly origin: string;
  readonly displayName: string;
  readonly startPath: string;
}

function isIpOrLocalHost(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (bare === "localhost" || bare.includes(":")) return true;
  const octets = bare.split(".");
  return (
    octets.length === 4 && octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)
  );
}

/** Normalizes a host/URL input to an HTTP(S) origin suitable for probing `/api/auth/session`. */
export const resolveRemoteHttpOrigin = (rawHost: string): string | null => {
  const trimmed = rawHost.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const hasScheme = /^[a-zA-Z][a-zA-Z\d+-]*:\/\//.test(trimmed);
  let candidate = trimmed;
  if (!hasScheme) {
    // Avoid probing partial hostnames while the user is still typing.
    if (!trimmed.includes(".") && !trimmed.includes(":") && trimmed.toLowerCase() !== "localhost") {
      return null;
    }
    const bareHost = trimmed.split("/", 1)[0]?.split(":", 1)[0] ?? "";
    const protocol = isIpOrLocalHost(bareHost) ? "http" : "https";
    candidate = `${protocol}://${trimmed}`;
  }
  const parsed = parseUrl(candidate);
  if (!parsed || !hasSupportedRemoteBackendProtocol(parsed) || !parsed.hostname) {
    return null;
  }
  if (!hasScheme && !isIpOrLocalHost(parsed.hostname) && !parsed.hostname.includes(".")) {
    return null;
  }
  const httpUrl = new URL(toHttpBaseUrl(parsed));
  return httpUrl.origin;
};

/** Builds the server OAuth start URL for pairing-token handoff (mobile/desktop). */
export const buildOAuthPairStartUrl = (input: {
  readonly origin: string;
  readonly startPath: string;
  readonly appRedirect?: string | undefined;
}): string => {
  const url = new URL(input.startPath, input.origin);
  url.searchParams.set("client", "pair");
  if (input.appRedirect) {
    url.searchParams.set("appRedirect", input.appRedirect);
  }
  return url.toString();
};

export type OAuthPairCallbackResult =
  | { readonly kind: "paired"; readonly pairingUrl: string }
  | { readonly kind: "error"; readonly code: string };

/** Parses a `t3code*://oauth-pair` or `t3code*://pair` callback returned after OAuth pairing. */
export const readOAuthPairCallbackResult = (value: string): OAuthPairCallbackResult | null => {
  const url = parseUrl(value);
  if (!url || !APP_LINK_PROTOCOL.test(url.protocol)) return null;
  const host = url.hostname.toLowerCase();
  const isPairHost =
    (host === "pair" || host === "oauth-pair") && (url.pathname === "" || url.pathname === "/");
  const isPairPath = host === "" && (url.pathname === "/pair" || url.pathname === "/oauth-pair");
  if (!isPairHost && !isPairPath) return null;

  const pairingUrl = url.searchParams.get(PAIRING_APP_LINK_PARAM)?.trim();
  if (pairingUrl) {
    return { kind: "paired", pairingUrl };
  }
  const errorCode = url.searchParams.get("oauth_error")?.trim();
  if (errorCode) {
    return { kind: "error", code: errorCode };
  }
  return null;
};

/** Probes a remote T3 Code server's public `/api/auth/session` endpoint for OAuth/OIDC support. */
export const probeRemoteServerOAuth = async (
  rawHost: string,
  options?: {
    readonly signal?: AbortSignal | undefined;
    readonly fetchFn?: typeof globalThis.fetch | undefined;
  },
): Promise<RemoteServerOAuthInfo | null> => {
  const origin = resolveRemoteHttpOrigin(rawHost);
  if (origin === null) return null;
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  try {
    const response = await fetchFn(`${origin}/api/auth/session`, {
      method: "GET",
      headers: { accept: "application/json" },
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    });
    if (!response.ok) return null;
    const raw: unknown = await response.json();
    if (typeof raw !== "object" || raw === null) return null;
    const auth = (raw as { readonly auth?: unknown }).auth;
    if (typeof auth !== "object" || auth === null) return null;
    const oauth = (auth as { readonly oauth?: unknown }).oauth;
    if (typeof oauth !== "object" || oauth === null) return null;
    const displayName = (oauth as { readonly displayName?: unknown }).displayName;
    const startPath = (oauth as { readonly startPath?: unknown }).startPath;
    if (
      typeof displayName !== "string" ||
      displayName.trim().length === 0 ||
      typeof startPath !== "string" ||
      !startPath.startsWith("/")
    ) {
      return null;
    }
    return {
      origin,
      displayName: displayName.trim(),
      startPath: startPath.trim(),
    };
  } catch {
    return null;
  }
};
