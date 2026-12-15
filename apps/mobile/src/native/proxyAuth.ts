import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

import type { AndroidClientCertInfo } from "./proxyAuthHelpers";

export {
  describeClientCert,
  extractCommonName,
  resolveHttpsRemoteOrigin,
  resolveProxySessionTarget,
  type AndroidClientCertInfo,
  type ClientCertSummaryParts,
} from "./proxyAuthHelpers";

export interface AndroidProxyCookieStatus {
  readonly hasCookies: boolean;
  readonly hasAuthentikProxyCookie: boolean;
  readonly cookieNames: readonly string[];
}

export interface AndroidProxyAuthSessionResult {
  readonly status: "success" | "cancelled";
  readonly url: string | null;
  readonly hasCookies: boolean;
  readonly hasAuthentikProxyCookie: boolean;
}

interface NativeT3ProxyAuthModule {
  getClientCertInfo?(): Promise<AndroidClientCertInfo>;
  chooseClientCert?(host: string | null): Promise<AndroidClientCertInfo | null>;
  clearClientCert?(): Promise<AndroidClientCertInfo>;
  getCookieStatus?(url: string): Promise<AndroidProxyCookieStatus>;
  clearProxyCookies?(): Promise<boolean>;
  openAuthSession?(
    mode: "oauth-pair" | "proxy-session",
    startUrl: string,
    targetHost: string | null,
    callbackScheme: string | null,
  ): Promise<AndroidProxyAuthSessionResult>;
}

const EMPTY_CERT_INFO: AndroidClientCertInfo = {
  alias: null,
  valid: false,
  subject: null,
  issuer: null,
  notAfterEpochMs: null,
};

const EMPTY_COOKIE_STATUS: AndroidProxyCookieStatus = {
  hasCookies: false,
  hasAuthentikProxyCookie: false,
  cookieNames: [],
};

function getNativeProxyAuth(): NativeT3ProxyAuthModule | null {
  if (Platform.OS !== "android") return null;
  return requireOptionalNativeModule<NativeT3ProxyAuthModule>("T3ProxyAuth");
}

export function isAndroidProxyAuthAvailable(): boolean {
  const mod = getNativeProxyAuth();
  return (
    mod !== null &&
    typeof mod.openAuthSession === "function" &&
    typeof mod.chooseClientCert === "function"
  );
}

export async function getAndroidClientCertInfo(): Promise<AndroidClientCertInfo> {
  const mod = getNativeProxyAuth();
  if (typeof mod?.getClientCertInfo !== "function") return EMPTY_CERT_INFO;
  return await mod.getClientCertInfo();
}

export async function chooseAndroidClientCert(
  host?: string | null,
): Promise<AndroidClientCertInfo | null> {
  const mod = getNativeProxyAuth();
  if (typeof mod?.chooseClientCert !== "function") return null;
  return await mod.chooseClientCert(host?.trim() ? host.trim() : null);
}

export async function clearAndroidClientCert(): Promise<AndroidClientCertInfo> {
  const mod = getNativeProxyAuth();
  if (typeof mod?.clearClientCert !== "function") return EMPTY_CERT_INFO;
  return await mod.clearClientCert();
}

export async function getAndroidProxyCookieStatus(url: string): Promise<AndroidProxyCookieStatus> {
  const mod = getNativeProxyAuth();
  if (typeof mod?.getCookieStatus !== "function") return EMPTY_COOKIE_STATUS;
  return await mod.getCookieStatus(url);
}

export async function clearAndroidProxyCookies(): Promise<boolean> {
  const mod = getNativeProxyAuth();
  if (typeof mod?.clearProxyCookies !== "function") return false;
  return await mod.clearProxyCookies();
}

export async function openAndroidProxyAuthSession(input: {
  readonly mode: "oauth-pair" | "proxy-session";
  readonly startUrl: string;
  readonly targetHost?: string | null;
  readonly callbackScheme?: string | null;
}): Promise<AndroidProxyAuthSessionResult> {
  const mod = getNativeProxyAuth();
  if (typeof mod?.openAuthSession !== "function") {
    return {
      status: "cancelled",
      url: null,
      hasCookies: false,
      hasAuthentikProxyCookie: false,
    };
  }
  return await mod.openAuthSession(
    input.mode,
    input.startUrl,
    input.targetHost ?? null,
    input.callbackScheme ?? null,
  );
}
