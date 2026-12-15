import { connectionCatalogDisplayUrl } from "@t3tools/client-runtime/connection";
import type {
  DesktopProxyClientCertInfo,
  DesktopProxyCookieStatus,
  EnvironmentId,
} from "@t3tools/contracts";
import { resolveRemoteHttpOrigin } from "@t3tools/shared/remote";
import { T, useGT } from "gt-react";
import { LogInIcon, ShieldCheckIcon, Trash2Icon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { environmentCatalog } from "~/connection/catalog";
import { isLoopbackHostname } from "~/environments/primary/target";
import type { EnvironmentPresentation } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

interface DirectHttpsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly url: string;
  readonly host: string;
}

function resolveDirectHttpsTarget(
  environment: EnvironmentPresentation,
): DirectHttpsEnvironment | null {
  if (environment.entry.target._tag !== "BearerConnectionTarget") return null;
  const displayUrl = connectionCatalogDisplayUrl(environment.entry);
  if (!displayUrl) return null;
  const origin = resolveRemoteHttpOrigin(displayUrl);
  if (!origin || !origin.startsWith("https://")) return null;
  const parsed = URL.parse(origin);
  if (!parsed || !parsed.hostname || isLoopbackHostname(parsed.hostname)) return null;
  return {
    environmentId: environment.environmentId,
    label: environment.label,
    url: `${origin}/`,
    host: parsed.hostname,
  };
}

async function fetchDesktopProxyState(targetsKey: string): Promise<{
  readonly cert: DesktopProxyClientCertInfo | null;
  readonly cookiesById: Readonly<Record<string, DesktopProxyCookieStatus>>;
}> {
  const proxyAuth = window.desktopBridge?.proxyAuth;
  if (!proxyAuth) {
    return { cert: null, cookiesById: {} };
  }
  const parsedTargets = targetsKey
    ? targetsKey.split("\n").map((line) => {
        const sep = line.indexOf("\t");
        return { id: line.slice(0, sep), url: line.slice(sep + 1) };
      })
    : [];
  const [cert, entries] = await Promise.all([
    proxyAuth.getClientCertInfo().catch(() => null),
    Promise.all(
      parsedTargets.map(async (target) => {
        const status = await proxyAuth
          .getCookieStatus(target.url)
          .catch((): DesktopProxyCookieStatus => ({
            hasCookies: false,
            hasAuthentikProxyCookie: false,
            cookieNames: [],
          }));
        return [target.id, status] as const;
      }),
    ),
  ]);
  const cookiesById: Record<string, DesktopProxyCookieStatus> = {};
  for (const [id, status] of entries) {
    cookiesById[id] = status;
  }
  return { cert, cookiesById };
}

export function DesktopProxyAuthSettings({
  environments,
}: {
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
}) {
  const gt = useGT();
  const proxyAuth = window.desktopBridge?.proxyAuth;
  const retryNow = useAtomCommand(environmentCatalog.retryNow);

  const directEnvironments: DirectHttpsEnvironment[] = [];
  for (const environment of environments) {
    const target = resolveDirectHttpsTarget(environment);
    if (target) directEnvironments.push(target);
  }
  const targetsKey = directEnvironments
    .map((entry) => `${entry.environmentId}\t${entry.url}`)
    .join("\n");

  const [certInfo, setCertInfo] = useState<DesktopProxyClientCertInfo | null>(null);
  const [cookiesById, setCookiesById] = useState<
    Readonly<Record<string, DesktopProxyCookieStatus>>
  >({});
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const mountedRef = useRef(true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount lifetime for async desktop IPC updates
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads desktop client certificate and proxy cookie state over IPC
  useEffect(() => {
    if (!proxyAuth) return;
    let cancelled = false;
    void fetchDesktopProxyState(targetsKey).then((state) => {
      if (cancelled || !mountedRef.current) return;
      setCertInfo(state.cert);
      setCookiesById(state.cookiesById);
    });
    return () => {
      cancelled = true;
    };
  }, [proxyAuth, targetsKey]);

  if (!proxyAuth) return null;

  const refreshState = () => {
    void fetchDesktopProxyState(targetsKey).then((state) => {
      if (!mountedRef.current) return;
      setCertInfo(state.cert);
      setCookiesById(state.cookiesById);
    });
  };

  const certDescription = (() => {
    if (!certInfo) return gt`Checking system certificate store…`;
    if (certInfo.activeSubject) {
      const expiry =
        certInfo.activeExpiryEpochMs !== null && Number.isFinite(certInfo.activeExpiryEpochMs)
          ? new Date(certInfo.activeExpiryEpochMs).toISOString().slice(0, 10)
          : null;
      return expiry
        ? gt`Active: ${{ subject: certInfo.activeSubject }} · expires ${{ date: expiry }}`
        : gt`Active: ${{ subject: certInfo.activeSubject }}`;
    }
    if (certInfo.selectedFingerprint) {
      return gt`Remembered certificate fingerprint: ${{ fingerprint: certInfo.selectedFingerprint }}`;
    }
    return gt`Automatic from your system certificate store (install your .p12 in Windows Personal certificates).`;
  })();

  const handleResetCert = async () => {
    if (busyAction !== null) return;
    setBusyAction("reset-cert");
    try {
      const next = await proxyAuth.resetClientCertSelection();
      if (!mountedRef.current) return;
      setCertInfo(next);
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: gt`Client certificate selection cleared`,
        }),
      );
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleProxySignIn = async (target: DirectHttpsEnvironment) => {
    if (busyAction !== null) return;
    setBusyAction(`proxy:${target.environmentId}`);
    try {
      const result = await proxyAuth.openAuthSession({
        mode: "proxy-session",
        startUrl: target.url,
        targetHost: target.host,
      });
      if (!mountedRef.current) return;
      refreshState();
      if (result.status === "success" || result.hasAuthentikProxyCookie) {
        void retryNow(target.environmentId);
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: gt`Proxy session updated`,
            description: gt`Reconnecting to ${{ environment: target.label }}.`,
          }),
        );
      }
    } catch (error) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not open proxy sign-in`,
          description: error instanceof Error ? error.message : undefined,
        }),
      );
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleClearCookies = async () => {
    if (busyAction !== null) return;
    const confirmed = await requestConfirmDialog(
      gt`Clear saved Authentik and reverse-proxy cookies for this desktop app? Saved T3 Code pairings stay intact.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    setBusyAction("clear-cookies");
    try {
      for (const target of directEnvironments) {
        await proxyAuth.clearProxyCookies(target.url);
      }
      await proxyAuth.clearProxyCookies(null);
      if (!mountedRef.current) return;
      refreshState();
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: gt`Proxy cookies cleared`,
        }),
      );
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  return (
    <SettingsSection id="desktop-proxy-auth" title={gt`Proxy & client certificate`}>
      <SettingsRow title={gt`Client certificate (mTLS)`} description={certDescription}>
        {certInfo?.selectedFingerprint || certInfo?.activeFingerprint ? (
          <Button
            size="sm"
            variant="outline"
            disabled={busyAction !== null}
            onClick={() => void handleResetCert()}
          >
            <ShieldCheckIcon className="size-3.5" />
            <T>Reset selection</T>
          </Button>
        ) : null}
      </SettingsRow>
      {directEnvironments.map((target) => {
        const status = cookiesById[target.environmentId];
        const statusText = status?.hasAuthentikProxyCookie
          ? gt`${{ host: target.host }} · Authentik proxy session active`
          : status?.hasCookies
            ? gt`${{ host: target.host }} · Proxy cookies saved`
            : gt`${{ host: target.host }} · Not signed in through proxy`;
        return (
          <SettingsRow
            key={target.environmentId}
            title={
              directEnvironments.length > 1
                ? gt`Proxy session (${{ environment: target.label }})`
                : gt`Proxy session`
            }
            description={statusText}
          >
            <Button
              size="sm"
              variant="outline"
              disabled={busyAction !== null}
              onClick={() => void handleProxySignIn(target)}
            >
              <LogInIcon className="size-3.5" />
              <T>Sign in through proxy</T>
            </Button>
          </SettingsRow>
        );
      })}
      <SettingsRow
        title={gt`Reverse-proxy cookies`}
        description={gt`Authentik and Anubis cookies acquired in the desktop sign-in window are attached automatically to remote API and WebSocket requests.`}
      >
        <Button
          size="sm"
          variant="outline"
          disabled={busyAction !== null}
          onClick={() => void handleClearCookies()}
        >
          <Trash2Icon className="size-3.5" />
          <T>Clear cookies</T>
        </Button>
      </SettingsRow>
    </SettingsSection>
  );
}
