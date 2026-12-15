import { assert, describe, it } from "@effect/vitest";

import {
  chooseClientCertificate,
  cookieRemovalUrl,
  formatCertificateChoiceLabel,
  isGlobalProxyCookieName,
  matchesCallbackScheme,
  parseAllowedAuthStartUrl,
  summarizeProxyCookies,
  type ClientCertificateCandidate,
} from "./DesktopProxyAuth.ts";

const CERT_A: ClientCertificateCandidate = {
  subjectName: "CN=kdryja",
  issuerName: "CN=Homelab CA",
  fingerprint: "sha256/AAAA",
  validExpiry: Math.floor(Date.UTC(2036, 4, 1) / 1000),
};

const CERT_B: ClientCertificateCandidate = {
  subjectName: "CN=work-cert",
  issuerName: "CN=Corp CA",
  fingerprint: "sha256/BBBB",
  validExpiry: Math.floor(Date.UTC(2028, 0, 15) / 1000),
};

describe("DesktopProxyAuth helpers", () => {
  it("selects matching preferred cert, single cert automatically, or prompts when ambiguous", () => {
    assert.deepEqual(chooseClientCertificate([], null), { kind: "none" });
    assert.deepEqual(chooseClientCertificate([CERT_A], null), { kind: "selected", cert: CERT_A });
    assert.deepEqual(chooseClientCertificate([CERT_A, CERT_B], "sha256/BBBB"), {
      kind: "selected",
      cert: CERT_B,
    });
    assert.deepEqual(chooseClientCertificate([CERT_A, CERT_B], "sha256/MISSING"), {
      kind: "prompt",
    });
    assert.deepEqual(chooseClientCertificate([CERT_A, CERT_B], null), { kind: "prompt" });
  });

  it("formats readable client certificate chooser labels", () => {
    assert.strictEqual(
      formatCertificateChoiceLabel(CERT_A),
      "CN=kdryja (Issuer: CN=Homelab CA · Expires: 2036-05-01)",
    );
  });

  it("validates http(s) auth URLs and custom callback schemes", () => {
    assert.strictEqual(
      parseAllowedAuthStartUrl("https://t3code.home.dryja.dev/auth/oauth/start")?.href,
      "https://t3code.home.dryja.dev/auth/oauth/start",
    );
    assert.isNull(parseAllowedAuthStartUrl("file:///etc/passwd"));
    assert.isNull(parseAllowedAuthStartUrl("javascript:alert(1)"));

    assert.isTrue(matchesCallbackScheme("t3code://pair?pairingUrl=abc", "t3code"));
    assert.isTrue(matchesCallbackScheme("t3code://pair?pairingUrl=abc", "t3code:"));
    assert.isFalse(matchesCallbackScheme("https://t3code.home.dryja.dev/", "t3code"));
    assert.isFalse(matchesCallbackScheme("t3code://pair", null));
  });

  it("summarizes proxy cookies without counting internal T3 cookies", () => {
    assert.deepEqual(
      summarizeProxyCookies([
        { name: "t3_session_abc" },
        { name: "__Host-t3_oidc_tx" },
        { name: "authentik_proxy_9wk" },
        { name: "techaro.lol-anubis-auth" },
        { name: "authentik_proxy_9wk" },
      ]),
      {
        hasCookies: true,
        hasAuthentikProxyCookie: true,
        cookieNames: ["authentik_proxy_9wk", "techaro.lol-anubis-auth"],
      },
    );

    assert.isTrue(isGlobalProxyCookieName("authentik_proxy_123"));
    assert.isTrue(isGlobalProxyCookieName("techaro.lol-anubis-auth"));
    assert.isFalse(isGlobalProxyCookieName("__session"));

    assert.strictEqual(
      cookieRemovalUrl({ domain: ".dryja.dev", path: "/", secure: true }),
      "https://dryja.dev/",
    );
    assert.strictEqual(
      cookieRemovalUrl({ domain: "t3code.home.dryja.dev", path: "/outpost", secure: false }),
      "http://t3code.home.dryja.dev/outpost",
    );
  });
});
