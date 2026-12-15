import { assert, describe, it } from "@effect/vitest";

import {
  applyMainWindowRemoteRequestHeaders,
  attachProxyCookiesToHeaders,
  cookieMatchesRequestUrl,
  isAuthentikProxyCookieName,
  isInternalT3CookieName,
  stripDesktopOriginHeaders,
  type MainWindowRequestHeaderPolicy,
  type ProxyCookieRecord,
} from "./RemoteRequestHeaders.ts";

const packagedPolicy: MainWindowRequestHeaderPolicy = {
  desktopOrigin: "t3code://app",
  mainWebContentsId: 42,
  clerkFrontendApiHostname: "clerk.t3.codes",
  isDevelopment: false,
};

describe("RemoteRequestHeaders", () => {
  it.each(["https://remote.example.com/.well-known/t3/environment"])(
    "strips Origin and Sec-Fetch-* on outbound main-window %s requests",
    (url) => {
      const headers = stripDesktopOriginHeaders(packagedPolicy, {
        url,
        webContentsId: 42,
        frame: { parent: null },
        requestHeaders: {
          Origin: "t3code://app",
          "Sec-Fetch-Site": "cross-site",
          "Sec-Fetch-Mode": "cors",
          "Sec-Fetch-Dest": "empty",
          "sec-fetch-user": "?1",
          Authorization: "Bearer secret",
          DPoP: "proof-jwt",
        },
      });

      assert.deepEqual(headers, {
        Authorization: "Bearer secret",
        DPoP: "proof-jwt",
      });
    },
  );

  it("strips lowercase origin headers and allows null frames (WebSocket upgrades and workers)", () => {
    const headers = stripDesktopOriginHeaders(packagedPolicy, {
      url: "wss://remote.example.com/ws",
      webContentsId: 42,
      frame: null,
      requestHeaders: {
        origin: "t3code://app",
        "Sec-Fetch-Site": "cross-site",
        Upgrade: "websocket",
      },
    });

    assert.deepEqual(headers, {
      Upgrade: "websocket",
    });
  });

  it("preserves headers for Clerk frontend API requests", () => {
    for (const url of ["https://clerk.t3.codes/v1/client", "https://CLERK.T3.CODES./v1/client"]) {
      const headers = stripDesktopOriginHeaders(packagedPolicy, {
        url,
        webContentsId: 42,
        frame: { parent: null },
        requestHeaders: {
          Origin: "t3code://app",
          "Sec-Fetch-Site": "cross-site",
        },
      });
      assert.isUndefined(headers);
    }
  });

  it("never touches sandboxed iframes (Origin: null), subframes, or other webContents", () => {
    assert.isUndefined(
      stripDesktopOriginHeaders(packagedPolicy, {
        url: "https://remote.example.com/api/test",
        webContentsId: 42,
        frame: { parent: null },
        requestHeaders: {
          Origin: "null",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    );

    assert.isUndefined(
      stripDesktopOriginHeaders(packagedPolicy, {
        url: "https://remote.example.com/api/test",
        webContentsId: 42,
        frame: { parent: {} },
        requestHeaders: {
          Origin: "t3code://app",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    );

    assert.isUndefined(
      stripDesktopOriginHeaders(packagedPolicy, {
        url: "https://remote.example.com/api/test",
        webContentsId: 99,
        frame: { parent: null },
        requestHeaders: {
          Origin: "t3code://app",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    );

    assert.isUndefined(
      stripDesktopOriginHeaders(packagedPolicy, {
        url: "https://remote.example.com/api/test",
        webContentsId: undefined,
        frame: null,
        requestHeaders: {
          Origin: "t3code://app",
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    );

    assert.isUndefined(
      stripDesktopOriginHeaders(packagedPolicy, {
        url: "https://remote.example.com/api/test",
        webContentsId: 42,
        frame: { parent: null },
        requestHeaders: {
          "Sec-Fetch-Site": "cross-site",
        },
      }),
    );
  });

  it("attaches matching proxy and Anubis cookies while excluding internal T3 session cookies", () => {
    const now = Date.UTC(2026, 11, 15, 18, 0, 0);
    const futureSec = Math.floor(now / 1000) + 3600;
    const cookies: readonly ProxyCookieRecord[] = [
      {
        name: "authentik_proxy_abc123",
        value: "session-val",
        domain: ".dryja.dev",
        path: "/",
        secure: true,
        expirationDate: futureSec,
      },
      {
        name: "techaro.lol-anubis-auth",
        value: "anubis-jwt",
        domain: "t3code.home.dryja.dev",
        hostOnly: true,
        path: "/",
        secure: true,
        expirationDate: futureSec,
      },
      {
        name: "t3_session_env1",
        value: "must-not-leak",
        domain: "t3code.home.dryja.dev",
        hostOnly: true,
        path: "/",
        secure: true,
        expirationDate: futureSec,
      },
      {
        name: "other_site_cookie",
        value: "nope",
        domain: ".example.com",
        path: "/",
        secure: true,
        expirationDate: futureSec,
      },
    ];

    assert.isTrue(isInternalT3CookieName("t3_session_123"));
    assert.isTrue(isInternalT3CookieName("__Host-t3_oidc_tx"));
    assert.isFalse(isInternalT3CookieName("authentik_proxy_abc123"));
    assert.isTrue(isAuthentikProxyCookieName("authentik_proxy_abc123"));
    assert.isTrue(isAuthentikProxyCookieName("ak_proxy_session"));
    assert.isTrue(
      cookieMatchesRequestUrl(cookies[0]!, new URL("wss://t3code.home.dryja.dev/ws"), now),
    );
    assert.isFalse(
      cookieMatchesRequestUrl(cookies[0]!, new URL("http://t3code.home.dryja.dev/api"), now),
    );

    const httpHeaders = applyMainWindowRemoteRequestHeaders(
      packagedPolicy,
      {
        url: "https://t3code.home.dryja.dev/api/auth/websocket-ticket",
        webContentsId: 42,
        frame: { parent: null },
        requestHeaders: {
          Origin: "t3code://app",
          "Sec-Fetch-Site": "cross-site",
          Authorization: "DPoP access-token",
          DPoP: "proof-jwt",
        },
      },
      cookies,
      now,
    );

    assert.deepEqual(httpHeaders, {
      Authorization: "DPoP access-token",
      DPoP: "proof-jwt",
      Cookie: "authentik_proxy_abc123=session-val; techaro.lol-anubis-auth=anubis-jwt",
    });

    const wsHeaders = attachProxyCookiesToHeaders(
      packagedPolicy,
      {
        url: "wss://t3code.home.dryja.dev/ws?wsTicket=abc",
        webContentsId: 42,
        frame: null,
        requestHeaders: { Upgrade: "websocket" },
      },
      cookies,
      now,
    );
    assert.deepEqual(wsHeaders, {
      Upgrade: "websocket",
      Cookie: "authentik_proxy_abc123=session-val; techaro.lol-anubis-auth=anubis-jwt",
    });

    // Never injects cookies into Clerk or loopback requests.
    assert.isUndefined(
      attachProxyCookiesToHeaders(
        packagedPolicy,
        {
          url: "https://clerk.t3.codes/v1/client",
          webContentsId: 42,
          frame: { parent: null },
          requestHeaders: {},
        },
        cookies,
        now,
      ),
    );
    assert.isUndefined(
      attachProxyCookiesToHeaders(
        packagedPolicy,
        {
          url: "http://127.0.0.1:3773/api/auth/session",
          webContentsId: 42,
          frame: { parent: null },
          requestHeaders: {},
        },
        cookies,
        now,
      ),
    );
  });
});
