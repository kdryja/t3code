import type {
  DesktopProxyAuthSessionInput,
  DesktopProxyAuthSessionResult,
  DesktopProxyClientCertInfo,
  DesktopProxyCookieStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  isAuthentikProxyCookieName,
  isInternalT3CookieName,
} from "../window/RemoteRequestHeaders.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const PROXY_AUTH_SETTINGS_FILENAME = "proxy-auth.json";

class ProxyCertDialogError extends Schema.TaggedError<ProxyCertDialogError>()(
  "ProxyCertDialogError",
  { cause: Schema.Defect() },
) {}

const PersistedProxyAuthSchema = Schema.Struct({
  selectedFingerprint: Schema.NullOr(Schema.String),
});
const decodePersistedProxyAuth = Schema.decodeEffect(
  Schema.fromJsonString(PersistedProxyAuthSchema),
);

export interface ClientCertificateCandidate {
  readonly subjectName: string;
  readonly issuerName: string;
  readonly fingerprint: string;
  readonly validExpiry: number;
}

export type ClientCertificateChoice<T extends ClientCertificateCandidate> =
  | { readonly kind: "none" }
  | { readonly kind: "selected"; readonly cert: T }
  | { readonly kind: "prompt" };

export function chooseClientCertificate<T extends ClientCertificateCandidate>(
  list: ReadonlyArray<T>,
  preferredFingerprint: string | null,
): ClientCertificateChoice<T> {
  if (list.length === 0) return { kind: "none" };
  if (preferredFingerprint) {
    const matched = list.find((cert) => cert.fingerprint === preferredFingerprint);
    if (matched) return { kind: "selected", cert: matched };
  }
  if (list.length === 1 && list[0]) {
    return { kind: "selected", cert: list[0] };
  }
  return { kind: "prompt" };
}

export function formatCertificateChoiceLabel(cert: ClientCertificateCandidate): string {
  const subject = cert.subjectName.trim() || cert.fingerprint;
  const issuer = cert.issuerName.trim();
  const expiry =
    Number.isFinite(cert.validExpiry) && cert.validExpiry > 0
      ? DateTime.formatIsoDateUtc(DateTime.makeUnsafe(cert.validExpiry * 1000))
      : null;
  const details = [issuer ? `Issuer: ${issuer}` : null, expiry ? `Expires: ${expiry}` : null]
    .filter((entry): entry is string => entry !== null)
    .join(" · ");
  return details ? `${subject} (${details})` : subject;
}

export function parseAllowedAuthStartUrl(rawUrl: string): URL | null {
  const parsed = URL.parse(rawUrl.trim());
  if (!parsed) return null;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return parsed;
}

export function matchesCallbackScheme(rawUrl: string, callbackScheme: string | null): boolean {
  if (!callbackScheme) return false;
  const normalized = callbackScheme.trim().toLowerCase().replace(/:$/, "");
  if (!normalized) return false;
  const parsed = URL.parse(rawUrl);
  return parsed !== null && parsed.protocol.toLowerCase() === `${normalized}:`;
}

export function summarizeProxyCookies(
  cookies: ReadonlyArray<{ readonly name: string }>,
): DesktopProxyCookieStatus {
  const seen = new Set<string>();
  const cookieNames: string[] = [];
  for (const cookie of cookies) {
    const name = cookie.name.trim();
    if (!name || isInternalT3CookieName(name) || seen.has(name)) continue;
    seen.add(name);
    cookieNames.push(name);
  }
  return {
    hasCookies: cookieNames.length > 0,
    hasAuthentikProxyCookie: cookieNames.some(isAuthentikProxyCookieName),
    cookieNames,
  };
}

export function isGlobalProxyCookieName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (
    isAuthentikProxyCookieName(lower) ||
    lower.includes("anubis") ||
    lower === "cf_authorization" ||
    lower === "authelia_session" ||
    lower.startsWith("_oauth2_proxy")
  );
}

export function cookieRemovalUrl(cookie: {
  readonly domain?: string | undefined;
  readonly path?: string | undefined;
  readonly secure?: boolean | undefined;
}): string | null {
  const domain = (cookie.domain ?? "").trim().replace(/^\./, "");
  if (!domain) return null;
  const scheme = cookie.secure ? "https" : "http";
  const path = cookie.path && cookie.path.startsWith("/") ? cookie.path : "/";
  return `${scheme}://${domain}${path}`;
}

export class DesktopProxyAuth extends Context.Service<
  DesktopProxyAuth,
  {
    readonly getClientCertInfo: Effect.Effect<DesktopProxyClientCertInfo>;
    readonly resetClientCertSelection: Effect.Effect<DesktopProxyClientCertInfo>;
    readonly getCookieStatus: (url: string) => Effect.Effect<DesktopProxyCookieStatus>;
    readonly clearProxyCookies: (url?: string | null) => Effect.Effect<boolean>;
    readonly openAuthSession: (
      input: DesktopProxyAuthSessionInput,
    ) => Effect.Effect<DesktopProxyAuthSessionResult>;
  }
>()("@t3tools/desktop/app/DesktopProxyAuth") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const fs = yield* FileSystem.FileSystem;

  const settingsPath = environment.path.join(environment.stateDir, PROXY_AUTH_SETTINGS_FILENAME);
  let selectedFingerprint: string | null = null;
  let activeCert: {
    readonly subject: string | null;
    readonly issuer: string | null;
    readonly fingerprint: string | null;
    readonly expiryEpochMs: number | null;
    readonly observedHost: string | null;
  } = {
    subject: null,
    issuer: null,
    fingerprint: null,
    expiryEpochMs: null,
    observedHost: null,
  };
  let activeAuthWindow: Electron.BrowserWindow | null = null;

  const readPersistedFingerprint = fs.readFileString(settingsPath).pipe(
    Effect.flatMap(decodePersistedProxyAuth),
    Effect.map((decoded) => decoded.selectedFingerprint),
    Effect.orElseSucceed(() => null),
  );
  selectedFingerprint = yield* readPersistedFingerprint;

  const persistFingerprint = (nextFingerprint: string | null) => {
    selectedFingerprint = nextFingerprint;
    const payload = JSON.stringify({ selectedFingerprint: nextFingerprint }, null, 2);
    return fs
      .makeDirectory(environment.stateDir, { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(settingsPath, payload)), Effect.ignore);
  };

  const currentClientCertInfo = (): DesktopProxyClientCertInfo => ({
    selectedFingerprint,
    activeSubject: activeCert.subject,
    activeIssuer: activeCert.issuer,
    activeFingerprint: activeCert.fingerprint,
    activeExpiryEpochMs: activeCert.expiryEpochMs,
    observedHost: activeCert.observedHost,
  });

  const recordActiveCert = (cert: Electron.Certificate, url: string) => {
    const parsed = URL.parse(url);
    activeCert = {
      subject: cert.subjectName?.trim() || null,
      issuer: cert.issuerName?.trim() || null,
      fingerprint: cert.fingerprint?.trim() || null,
      expiryEpochMs:
        Number.isFinite(cert.validExpiry) && cert.validExpiry > 0 ? cert.validExpiry * 1000 : null,
      observedHost: parsed?.hostname ?? null,
    };
  };

  const runPromise = Effect.runPromiseWith(
    yield* Effect.context<FileSystem.FileSystem | ElectronWindow.ElectronWindow>(),
  );

  // Handle mTLS client certificate requests across the main window and the in-app proxy auth window.
  yield* electronApp.on<
    [
      Electron.Event,
      Electron.WebContents,
      string,
      Electron.Certificate[],
      (certificate?: Electron.Certificate) => void,
    ]
  >("select-client-certificate", (event, _webContents, url, list, callback) => {
    event.preventDefault();
    const choice = chooseClientCertificate(list, selectedFingerprint);
    if (choice.kind === "none") {
      callback();
      return;
    }
    if (choice.kind === "selected") {
      recordActiveCert(choice.cert, url);
      callback(choice.cert);
      return;
    }
    const host = URL.parse(url)?.hostname ?? url;
    const buttons = [...list.map(formatCertificateChoiceLabel), "Cancel"];
    const cancelId = buttons.length - 1;
    void runPromise(
      Effect.gen(function* () {
        const parent = yield* electronWindow.focusedMainOrFirst;
        const options: Electron.MessageBoxOptions = {
          type: "question",
          title: "Select Client Certificate",
          message: `Choose a client certificate for ${host}`,
          detail: "This server requested a client certificate from your system certificate store.",
          buttons,
          cancelId,
          defaultId: 0,
        };
        const result = yield* Effect.tryPromise({
          try: () =>
            Option.isSome(parent)
              ? Electron.dialog.showMessageBox(parent.value, options)
              : Electron.dialog.showMessageBox(options),
          catch: (cause) => new ProxyCertDialogError({ cause }),
        });
        const picked =
          result.response >= 0 && result.response < list.length ? list[result.response] : undefined;
        if (!picked) {
          callback();
          return;
        }
        yield* persistFingerprint(picked.fingerprint);
        recordActiveCert(picked, url);
        callback(picked);
      }).pipe(
        Effect.catch(() =>
          Effect.sync(() => {
            callback();
          }),
        ),
      ),
    );
  });

  const readCookieStatusPromise = async (url: string): Promise<DesktopProxyCookieStatus> => {
    const parsed = parseAllowedAuthStartUrl(url);
    if (!parsed) {
      return { hasCookies: false, hasAuthentikProxyCookie: false, cookieNames: [] };
    }
    try {
      const cookies = await Electron.session.defaultSession.cookies.get({ url: parsed.toString() });
      return summarizeProxyCookies(cookies);
    } catch {
      return { hasCookies: false, hasAuthentikProxyCookie: false, cookieNames: [] };
    }
  };

  const closePooledConnections = async () => {
    const session = Electron.session.defaultSession as Electron.Session & {
      closeAllConnections?: () => Promise<void>;
    };
    if (typeof session.closeAllConnections === "function") {
      await session.closeAllConnections().catch(() => undefined);
    }
  };

  const openAuthSession = Effect.fn("DesktopProxyAuth.openAuthSession")(function* (
    input: DesktopProxyAuthSessionInput,
  ) {
    const startUrl = parseAllowedAuthStartUrl(input.startUrl);
    if (!startUrl) {
      return {
        status: "cancelled",
        url: null,
        hasCookies: false,
        hasAuthentikProxyCookie: false,
      } satisfies DesktopProxyAuthSessionResult;
    }

    if (activeAuthWindow && !activeAuthWindow.isDestroyed()) {
      activeAuthWindow.focus();
      const status = yield* Effect.promise(() => readCookieStatusPromise(startUrl.toString()));
      return {
        status: "cancelled",
        url: null,
        hasCookies: status.hasCookies,
        hasAuthentikProxyCookie: status.hasAuthentikProxyCookie,
      } satisfies DesktopProxyAuthSessionResult;
    }

    const targetHost = (input.targetHost?.trim() || startUrl.hostname).toLowerCase();
    const callbackScheme = input.callbackScheme?.trim() || null;
    const parent = yield* electronWindow.focusedMainOrFirst;

    return yield* Effect.callback<DesktopProxyAuthSessionResult>((resume) => {
      let settled = false;
      let seenExternalHost = false;

      const authWindow = new Electron.BrowserWindow({
        width: 540,
        height: 740,
        ...(Option.isSome(parent) ? { parent: parent.value } : {}),
        autoHideMenuBar: true,
        title: targetHost ? `Sign in · ${targetHost}` : "Sign in",
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          session: Electron.session.defaultSession,
        },
      });
      activeAuthWindow = authWindow;

      const settle = (status: "success" | "cancelled", callbackUrl: string | null) => {
        if (settled) return;
        settled = true;
        if (activeAuthWindow === authWindow) {
          activeAuthWindow = null;
        }
        const finalize = async (): Promise<DesktopProxyAuthSessionResult> => {
          await Electron.session.defaultSession.cookies.flushStore().catch(() => undefined);
          const cookieStatus = await readCookieStatusPromise(startUrl.toString());
          return {
            status,
            url: callbackUrl,
            hasCookies: cookieStatus.hasCookies,
            hasAuthentikProxyCookie: cookieStatus.hasAuthentikProxyCookie,
          };
        };
        if (!authWindow.isDestroyed()) {
          authWindow.close();
        }
        void finalize().then((result) => resume(Effect.succeed(result)));
      };

      const maybeInterceptCallback = (candidateUrl: string): boolean => {
        if (input.mode !== "oauth-pair") return false;
        if (!matchesCallbackScheme(candidateUrl, callbackScheme)) return false;
        settle("success", candidateUrl);
        return true;
      };

      authWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (maybeInterceptCallback(url)) {
          return { action: "deny" };
        }
        const allowed = parseAllowedAuthStartUrl(url);
        if (allowed) {
          void authWindow.loadURL(allowed.toString());
        }
        return { action: "deny" };
      });

      authWindow.webContents.on("will-redirect", (event, url) => {
        if (maybeInterceptCallback(url)) {
          event.preventDefault();
        }
      });

      authWindow.webContents.on("will-navigate", (event, url) => {
        if (maybeInterceptCallback(url)) {
          event.preventDefault();
          return;
        }
        if (parseAllowedAuthStartUrl(url) === null) {
          event.preventDefault();
        }
      });

      authWindow.webContents.on("did-start-navigation", (_event, url, _isInPlace, isMainFrame) => {
        if (!isMainFrame) return;
        const parsed = URL.parse(url);
        const host = parsed?.hostname.toLowerCase();
        if (host && targetHost && host !== targetHost) {
          seenExternalHost = true;
        }
        if (host && !authWindow.isDestroyed()) {
          authWindow.setTitle(`Sign in · ${host}`);
        }
      });

      authWindow.webContents.on("did-finish-load", () => {
        if (settled || input.mode !== "proxy-session" || authWindow.isDestroyed()) return;
        const currentUrl = authWindow.webContents.getURL();
        const parsed = URL.parse(currentUrl);
        if (!parsed) return;
        if (parsed.hostname.toLowerCase() !== targetHost) return;
        if (parsed.pathname.startsWith("/outpost.goauthentik.io/")) return;

        void (async () => {
          const cookieStatus = await readCookieStatusPromise(currentUrl);
          if (settled || authWindow.isDestroyed()) return;
          if (!seenExternalHost && !cookieStatus.hasAuthentikProxyCookie) return;
          const ready = await authWindow.webContents
            .executeJavaScript(
              "Boolean(!document.getElementById('anubis_challenge') && !document.querySelector('ak-flow-executor') && !(document.title && document.title.toLowerCase().includes('not a bot')))",
            )
            .catch(() => false);
          if (!settled && ready === true) {
            settle("success", currentUrl);
          }
        })();
      });

      authWindow.on("closed", () => {
        if (activeAuthWindow === authWindow) {
          activeAuthWindow = null;
        }
        settle("cancelled", null);
      });

      void authWindow.loadURL(startUrl.toString()).catch(() => {
        // Navigation errors such as ERR_ABORTED on callback redirect are expected.
      });

      return Effect.sync(() => {
        if (!settled && !authWindow.isDestroyed()) {
          authWindow.close();
        }
      });
    });
  });

  return DesktopProxyAuth.of({
    getClientCertInfo: Effect.sync(currentClientCertInfo),
    resetClientCertSelection: Effect.gen(function* () {
      yield* persistFingerprint(null);
      activeCert = {
        subject: null,
        issuer: null,
        fingerprint: null,
        expiryEpochMs: null,
        observedHost: null,
      };
      yield* Effect.promise(closePooledConnections);
      return currentClientCertInfo();
    }),
    getCookieStatus: Effect.fn("DesktopProxyAuth.getCookieStatus")(function* (url) {
      return yield* Effect.promise(() => readCookieStatusPromise(url));
    }),
    clearProxyCookies: Effect.fn("DesktopProxyAuth.clearProxyCookies")(function* (url) {
      return yield* Effect.promise(async () => {
        try {
          const cookiesApi = Electron.session.defaultSession.cookies;
          const targetUrl = url ? parseAllowedAuthStartUrl(url) : null;
          const cookies = targetUrl
            ? await cookiesApi.get({ url: targetUrl.toString() })
            : await cookiesApi.get({});
          for (const cookie of cookies) {
            if (isInternalT3CookieName(cookie.name)) continue;
            if (!targetUrl && !isGlobalProxyCookieName(cookie.name)) continue;
            const removal = cookieRemovalUrl(cookie);
            if (!removal) continue;
            await cookiesApi.remove(removal, cookie.name).catch(() => undefined);
          }
          await cookiesApi.flushStore().catch(() => undefined);
          await closePooledConnections();
          return true;
        } catch {
          return false;
        }
      });
    }),
    openAuthSession,
  });
});

export const layer = Layer.effect(DesktopProxyAuth, make);
