import * as DateTime from "effect/DateTime";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";
import type * as Electron from "electron";

// `*://` matches only http and https, so WebSocket schemes are listed separately.
const REMOTE_REQUEST_URL_PATTERNS = ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"];
const INTERNAL_T3_COOKIE_NAME_PATTERN = /^(?:__(?:host|secure)-)?t3_/i;

export interface MainWindowRequestHeaderPolicy {
  readonly desktopOrigin: string;
  readonly mainWebContentsId: number;
  readonly clerkFrontendApiHostname?: string | undefined;
  readonly devServerOrigin?: string | undefined;
  readonly isDevelopment: boolean;
}

export interface MainWindowRequestHeaderDetails {
  readonly url: string;
  readonly webContentsId?: number | undefined;
  readonly frame?: { readonly parent: unknown } | null | undefined;
  readonly requestHeaders: Record<string, string>;
}

export interface ProxyCookieRecord {
  readonly name: string;
  readonly value: string;
  readonly domain?: string | undefined;
  readonly hostOnly?: boolean | undefined;
  readonly path?: string | undefined;
  readonly secure?: boolean | undefined;
  readonly expirationDate?: number | undefined;
}

function normalizeHostname(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.$/, "");
}

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    Result.match(NetAddress.ipFromString(hostname), {
      onSuccess: NetAddress.isLoopback,
      onFailure: () => false,
    })
  );
}

function toHttpOrigin(url: URL): string {
  if (url.protocol === "ws:") {
    return `http://${url.host}`;
  }
  if (url.protocol === "wss:") {
    return `https://${url.host}`;
  }
  return url.origin;
}

function isSubframe(details: MainWindowRequestHeaderDetails): boolean {
  try {
    return details.frame != null && details.frame.parent !== null;
  } catch {
    return true;
  }
}

function hasExactDesktopOriginHeader(
  requestHeaders: Record<string, string>,
  desktopOrigin: string,
): boolean {
  let matched = false;
  for (const [name, value] of Object.entries(requestHeaders)) {
    if (name.toLowerCase() !== "origin") continue;
    if (value !== desktopOrigin) return false;
    matched = true;
  }
  return matched;
}

function shouldPreserveOriginHeader(policy: MainWindowRequestHeaderPolicy, url: URL): boolean {
  const hostname = normalizeHostname(url.hostname);
  if (
    policy.clerkFrontendApiHostname !== undefined &&
    hostname === normalizeHostname(policy.clerkFrontendApiHostname)
  ) {
    return true;
  }
  if (!policy.isDevelopment) return false;
  if (policy.devServerOrigin !== undefined && toHttpOrigin(url) === policy.devServerOrigin) {
    return true;
  }
  return isLoopbackHostname(hostname);
}

/**
 * Returns true for T3 Code's own browser session / OIDC cookies, which must never be injected onto
 * cross-origin Desktop API requests so DPoP client authentication stays authoritative.
 */
export function isInternalT3CookieName(name: string): boolean {
  return INTERNAL_T3_COOKIE_NAME_PATTERN.test(name.trim());
}

export function isAuthentikProxyCookieName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return normalized.startsWith("authentik_proxy") || normalized.startsWith("ak_proxy");
}

export function cookieMatchesRequestUrl(
  cookie: ProxyCookieRecord,
  url: URL,
  nowEpochMs: number = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): boolean {
  if (!cookie.name || isInternalT3CookieName(cookie.name)) return false;
  if (cookie.expirationDate !== undefined && cookie.expirationDate * 1000 <= nowEpochMs) {
    return false;
  }
  const isSecure = url.protocol === "https:" || url.protocol === "wss:";
  if (cookie.secure && !isSecure) return false;

  const rawDomain = (cookie.domain ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!rawDomain) return false;
  const requestHost = normalizeHostname(url.hostname);
  if (rawDomain.startsWith(".")) {
    const bare = rawDomain.slice(1);
    if (requestHost !== bare && !requestHost.endsWith(rawDomain)) return false;
  } else if (cookie.hostOnly === false) {
    if (requestHost !== rawDomain && !requestHost.endsWith(`.${rawDomain}`)) return false;
  } else if (requestHost !== rawDomain) {
    return false;
  }

  const cookiePath = cookie.path && cookie.path.length > 0 ? cookie.path : "/";
  const requestPath = url.pathname && url.pathname.length > 0 ? url.pathname : "/";
  if (cookiePath !== "/") {
    if (requestPath !== cookiePath) {
      const prefix = cookiePath.endsWith("/") ? cookiePath : `${cookiePath}/`;
      if (!requestPath.startsWith(prefix)) return false;
    }
  }
  return true;
}

function shouldAttachProxyCookies(policy: MainWindowRequestHeaderPolicy, url: URL): boolean {
  if (
    url.protocol !== "http:" &&
    url.protocol !== "https:" &&
    url.protocol !== "ws:" &&
    url.protocol !== "wss:"
  ) {
    return false;
  }
  const hostname = normalizeHostname(url.hostname);
  if (isLoopbackHostname(hostname)) return false;
  if (
    policy.clerkFrontendApiHostname !== undefined &&
    hostname === normalizeHostname(policy.clerkFrontendApiHostname)
  ) {
    return false;
  }
  if (policy.devServerOrigin !== undefined && toHttpOrigin(url) === policy.devServerOrigin) {
    return false;
  }
  return true;
}

function proxyCookieKey(cookie: ProxyCookieRecord): string {
  return `${(cookie.domain ?? "").toLowerCase()}|${cookie.path ?? "/"}|${cookie.name}`;
}

/**
 * Strips Electron's synthetic `Origin` (`t3code://app`) and `Sec-Fetch-*` headers on outbound
 * main-window requests so origin-checking reverse proxies treat Desktop like native T3 clients.
 */
export function stripDesktopOriginHeaders(
  policy: MainWindowRequestHeaderPolicy,
  details: MainWindowRequestHeaderDetails,
): Record<string, string> | undefined {
  if (details.webContentsId !== policy.mainWebContentsId) return undefined;
  if (isSubframe(details)) return undefined;
  if (!hasExactDesktopOriginHeader(details.requestHeaders, policy.desktopOrigin)) {
    return undefined;
  }

  const parsedUrl = URL.parse(details.url);
  if (parsedUrl === null || shouldPreserveOriginHeader(policy, parsedUrl)) {
    return undefined;
  }

  const nextHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(details.requestHeaders)) {
    const lowerName = name.toLowerCase();
    if (lowerName === "origin" || lowerName.startsWith("sec-fetch-")) continue;
    nextHeaders[name] = value;
  }
  return nextHeaders;
}

/**
 * Merges matching reverse-proxy / anti-bot cookies (e.g. Authentik ForwardAuth `authentik_proxy_*`
 * and Anubis cookies) from Electron's session store onto outbound main-window HTTP and WebSocket
 * requests, while excluding T3 Code's own internal cookies so DPoP stays authoritative.
 */
export function attachProxyCookiesToHeaders(
  policy: MainWindowRequestHeaderPolicy,
  details: MainWindowRequestHeaderDetails,
  cookies: Iterable<ProxyCookieRecord>,
  nowEpochMs: number = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): Record<string, string> | undefined {
  if (details.webContentsId !== policy.mainWebContentsId) return undefined;
  if (isSubframe(details)) return undefined;

  const parsedUrl = URL.parse(details.url);
  if (parsedUrl === null || !shouldAttachProxyCookies(policy, parsedUrl)) {
    return undefined;
  }

  const matched: ProxyCookieRecord[] = [];
  for (const cookie of cookies) {
    if (cookieMatchesRequestUrl(cookie, parsedUrl, nowEpochMs)) {
      matched.push(cookie);
    }
  }
  if (matched.length === 0) return undefined;

  let existingHeaderKey = "Cookie";
  let existingHeaderValue = "";
  for (const [name, value] of Object.entries(details.requestHeaders)) {
    if (name.toLowerCase() === "cookie") {
      existingHeaderKey = name;
      existingHeaderValue = value;
      break;
    }
  }

  const existingNames = new Set<string>();
  const parts: string[] = [];
  if (existingHeaderValue.trim().length > 0) {
    for (const pair of existingHeaderValue.split(";")) {
      const trimmed = pair.trim();
      if (!trimmed) continue;
      parts.push(trimmed);
      const eq = trimmed.indexOf("=");
      if (eq > 0) {
        existingNames.add(trimmed.slice(0, eq).trim());
      }
    }
  }

  // Prefer more-specific paths first per RFC 6265 ordering when names collide.
  matched.sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0));
  let added = false;
  for (const cookie of matched) {
    if (existingNames.has(cookie.name)) continue;
    existingNames.add(cookie.name);
    parts.push(`${cookie.name}=${cookie.value}`);
    added = true;
  }
  if (!added) return undefined;

  return {
    ...details.requestHeaders,
    [existingHeaderKey]: parts.join("; "),
  };
}

export function applyMainWindowRemoteRequestHeaders(
  policy: MainWindowRequestHeaderPolicy,
  details: MainWindowRequestHeaderDetails,
  cookies: Iterable<ProxyCookieRecord>,
  nowEpochMs: number = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): Record<string, string> | undefined {
  const stripped = stripDesktopOriginHeaders(policy, details);
  const currentHeaders = stripped ?? details.requestHeaders;
  const withCookies = attachProxyCookiesToHeaders(
    policy,
    { ...details, requestHeaders: currentHeaders },
    cookies,
    nowEpochMs,
  );
  return withCookies ?? stripped;
}

export function installMainWindowRemoteRequestHeaderPolicy(
  session: Pick<Electron.Session, "webRequest"> & {
    readonly cookies?: Pick<Electron.Cookies, "get" | "on" | "removeListener">;
  },
  policy: MainWindowRequestHeaderPolicy,
): () => void {
  const cookieStore = new Map<string, ProxyCookieRecord>();
  const recordCookie = (cookie: ProxyCookieRecord) => {
    if (!cookie.name || isInternalT3CookieName(cookie.name)) return;
    cookieStore.set(proxyCookieKey(cookie), {
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      hostOnly: cookie.hostOnly,
      path: cookie.path,
      secure: cookie.secure,
      expirationDate: cookie.expirationDate,
    });
  };

  let detached = false;
  const onCookieChanged = (
    _event: Electron.Event,
    cookie: Electron.Cookie,
    _cause: string,
    removed: boolean,
  ) => {
    if (detached) return;
    const key = proxyCookieKey(cookie);
    if (removed) {
      cookieStore.delete(key);
    } else {
      recordCookie(cookie);
    }
  };

  if (session.cookies) {
    session.cookies.on("changed", onCookieChanged);
    void session.cookies.get({}).then(
      (initialCookies) => {
        if (detached) return;
        for (const cookie of initialCookies) {
          recordCookie(cookie);
        }
      },
      () => undefined,
    );
  }

  session.webRequest.onBeforeSendHeaders(
    { urls: REMOTE_REQUEST_URL_PATTERNS },
    (details, callback) => {
      const requestHeaders = applyMainWindowRemoteRequestHeaders(
        policy,
        details,
        cookieStore.values(),
      );
      callback(requestHeaders === undefined ? {} : { requestHeaders });
    },
  );
  return () => {
    detached = true;
    session.cookies?.removeListener("changed", onCookieChanged);
    session.webRequest.onBeforeSendHeaders(null);
  };
}
