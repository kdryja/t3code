import { describe, expect, it } from "vite-plus/test";

import {
  describeClientCert,
  extractCommonName,
  resolveHttpsRemoteOrigin,
  resolveProxySessionTarget,
} from "./proxyAuthHelpers";

describe("proxyAuthHelpers", () => {
  it("resolves proxy session targets from hostnames and URLs", () => {
    expect(resolveProxySessionTarget("t3code.home.dryja.dev")).toEqual({
      origin: "https://t3code.home.dryja.dev",
      url: "https://t3code.home.dryja.dev/",
      host: "t3code.home.dryja.dev",
    });
    expect(resolveProxySessionTarget("https://t3code.home.dryja.dev/threads/123")).toEqual({
      origin: "https://t3code.home.dryja.dev",
      url: "https://t3code.home.dryja.dev/",
      host: "t3code.home.dryja.dev",
    });
    expect(resolveProxySessionTarget("")).toBeNull();
  });

  it("distinguishes HTTPS remote origins from plain HTTP LAN addresses", () => {
    expect(resolveHttpsRemoteOrigin("t3code.home.dryja.dev")).toBe("https://t3code.home.dryja.dev");
    expect(resolveHttpsRemoteOrigin("https://t3code.home.dryja.dev")).toBe(
      "https://t3code.home.dryja.dev",
    );
    expect(resolveHttpsRemoteOrigin("192.168.1.10:3773")).toBeNull();
    expect(resolveHttpsRemoteOrigin("http://localhost:3773")).toBeNull();
  });

  it("extracts common names and describes client certificates", () => {
    expect(extractCommonName("CN=kdryja-phone, O=Homelab")).toBe("kdryja-phone");
    expect(extractCommonName("O=Homelab, CN=Konrad Dryja, C=DE")).toBe("Konrad Dryja");
    expect(extractCommonName("O=Homelab")).toBeNull();

    expect(
      describeClientCert({
        alias: null,
        valid: false,
        subject: null,
        issuer: null,
        notAfterEpochMs: null,
      }),
    ).toEqual({ kind: "none" });

    expect(
      describeClientCert({
        alias: "kdryja",
        valid: false,
        subject: null,
        issuer: null,
        notAfterEpochMs: null,
      }),
    ).toEqual({ kind: "unavailable", alias: "kdryja" });

    expect(
      describeClientCert({
        alias: "kdryja",
        valid: true,
        subject: "CN=Konrad Dryja,O=Homelab",
        issuer: "CN=Homelab CA",
        notAfterEpochMs: Date.UTC(2036, 4, 1),
      }),
    ).toEqual({
      kind: "valid",
      label: "kdryja (Konrad Dryja)",
      expiryDate: "2036-05-01",
    });
  });
});
