import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import {
  chooseAndroidClientCert,
  clearAndroidClientCert,
  clearAndroidProxyCookies,
  describeClientCert,
  getAndroidClientCertInfo,
  getAndroidProxyCookieStatus,
  isAndroidProxyAuthAvailable,
  openAndroidProxyAuthSession,
  resolveProxySessionTarget,
  type AndroidClientCertInfo,
  type AndroidProxyCookieStatus,
} from "../../native/proxyAuth";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";
import { SettingsSection } from "../settings/components/SettingsSection";

interface DirectProxyEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly url: string;
  readonly host: string;
}

async function loadProxyState(targetsKey: string): Promise<{
  readonly cert: AndroidClientCertInfo;
  readonly cookiesById: Readonly<Record<string, AndroidProxyCookieStatus>>;
}> {
  const parsedTargets = targetsKey
    ? targetsKey.split("\n").map((line) => {
        const sep = line.indexOf("\t");
        return { id: line.slice(0, sep), url: line.slice(sep + 1) };
      })
    : [];
  const [cert, entries] = await Promise.all([
    getAndroidClientCertInfo(),
    Promise.all(
      parsedTargets.map(
        async (target) => [target.id, await getAndroidProxyCookieStatus(target.url)] as const,
      ),
    ),
  ]);
  const cookiesById: Record<string, AndroidProxyCookieStatus> = {};
  for (const [id, status] of entries) {
    cookiesById[id] = status;
  }
  return { cert, cookiesById };
}

async function runSelectCert(
  host: string | null,
): Promise<
  | { readonly ok: true; readonly cert: AndroidClientCertInfo | null }
  | { readonly ok: false; readonly message: string | null }
> {
  try {
    const cert = await chooseAndroidClientCert(host);
    return { ok: true, cert };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error && error.message ? error.message : null,
    };
  }
}

async function runProxySessionSignIn(
  target: DirectProxyEnvironment,
): Promise<
  | { readonly ok: true; readonly completed: boolean }
  | { readonly ok: false; readonly message: string | null }
> {
  try {
    const result = await openAndroidProxyAuthSession({
      mode: "proxy-session",
      startUrl: target.url,
      targetHost: target.host,
    });
    return { ok: true, completed: result.status === "success" };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error && error.message ? error.message : null,
    };
  }
}

export function ProxyAuthSettingsSection(props: {
  readonly environments: readonly ConnectedEnvironmentSummary[];
  readonly onReconnect: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const available = isAndroidProxyAuthAvailable();
  const directEnvironments: DirectProxyEnvironment[] = [];
  for (const environment of props.environments) {
    if (environment.isRelayManaged) continue;
    const target = resolveProxySessionTarget(environment.displayUrl);
    if (!target) continue;
    directEnvironments.push({
      environmentId: environment.environmentId,
      label: environment.environmentLabel,
      url: target.url,
      host: target.host,
    });
  }
  const targetsKey = directEnvironments
    .map((entry) => `${entry.environmentId}\t${entry.url}`)
    .join("\n");
  const [certInfo, setCertInfo] = useState<AndroidClientCertInfo | null>(null);
  const [cookiesById, setCookiesById] = useState<
    Readonly<Record<string, AndroidProxyCookieStatus>>
  >({});
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const mountedRef = useRef(true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount state for async native calls
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Android KeyChain certificate and WebView cookie status from native storage
  useEffect(() => {
    if (!available) return;
    let cancelled = false;
    void loadProxyState(targetsKey).then((state) => {
      if (cancelled || !mountedRef.current) return;
      setCertInfo(state.cert);
      setCookiesById(state.cookiesById);
    });
    return () => {
      cancelled = true;
    };
  }, [available, targetsKey]);

  if (!available) return null;

  const refreshState = () => {
    void loadProxyState(targetsKey).then((state) => {
      if (!mountedRef.current) return;
      setCertInfo(state.cert);
      setCookiesById(state.cookiesById);
    });
  };

  const defaultHost = directEnvironments[0]?.host ?? null;
  const certSummary = (() => {
    if (!certInfo) return gt`Checking…`;
    const parts = describeClientCert(certInfo);
    if (parts.kind === "none") return gt`None selected`;
    if (parts.kind === "unavailable") {
      return gt`${{ alias: parts.alias }} (unavailable, select again)`;
    }
    return parts.expiryDate
      ? gt`${{ label: parts.label }} · expires ${{ date: parts.expiryDate }}`
      : parts.label;
  })();
  const hasCert = Boolean(certInfo?.alias);
  const anyProxyCookies = Object.values(cookiesById).some((status) => status.hasCookies);

  const handleSelectCert = () => {
    if (busyAction !== null) return;
    setBusyAction("select-cert");
    void runSelectCert(defaultHost).then((outcome) => {
      if (!mountedRef.current) return;
      setBusyAction(null);
      if (!outcome.ok) {
        Dialog.alert(
          gt`Client certificate`,
          outcome.message ?? gt`Could not open certificate chooser.`,
        );
        return;
      }
      if (outcome.cert !== null) {
        setCertInfo(outcome.cert);
        for (const environment of directEnvironments) {
          props.onReconnect(environment.environmentId);
        }
      }
    });
  };

  const handleClearCert = () => {
    if (busyAction !== null) return;
    setBusyAction("clear-cert");
    void clearAndroidClientCert().then((next) => {
      if (!mountedRef.current) return;
      setBusyAction(null);
      setCertInfo(next);
    });
  };

  const handleProxySignIn = (target: DirectProxyEnvironment) => {
    if (busyAction !== null) return;
    setBusyAction(`proxy:${target.environmentId}`);
    void runProxySessionSignIn(target).then((outcome) => {
      if (!mountedRef.current) return;
      setBusyAction(null);
      refreshState();
      if (!outcome.ok) {
        Dialog.alert(gt`Proxy sign-in`, outcome.message ?? gt`Could not open proxy sign-in.`);
        return;
      }
      if (outcome.completed) {
        props.onReconnect(target.environmentId);
      }
    });
  };

  const handleClearCookies = () => {
    if (busyAction !== null) return;
    Dialog.alert(
      gt`Clear proxy cookies?`,
      gt`This signs out of Authentik or other reverse-proxy sessions stored for this app. Saved T3 Code pairings stay intact.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Clear`,
          style: "destructive",
          onPress: () => {
            setBusyAction("clear-cookies");
            void clearAndroidProxyCookies().then(() => {
              if (!mountedRef.current) return;
              setBusyAction(null);
              refreshState();
            });
          },
        },
      ],
    );
  };

  return (
    <View className="mt-5 gap-3">
      <SettingsSection title={gt`Proxy & client certificate`}>
        <ListActionRow
          icon="globe"
          label={hasCert ? gt`Change client certificate` : gt`Select client certificate`}
          description={certSummary}
          loading={busyAction === "select-cert"}
          disabled={busyAction !== null}
          onPress={handleSelectCert}
        />
        {hasCert ? (
          <ListActionRow
            icon="trash"
            tone="danger"
            label={gt`Remove client certificate`}
            loading={busyAction === "clear-cert"}
            disabled={busyAction !== null}
            onPress={handleClearCert}
          />
        ) : null}
        {directEnvironments.map((target) => {
          const status = cookiesById[target.environmentId];
          const description = status?.hasAuthentikProxyCookie
            ? `${target.host} · ${gt`Authentik proxy session active`}`
            : status?.hasCookies
              ? `${target.host} · ${gt`Proxy cookies saved`}`
              : `${target.host} · ${gt`Not signed in through proxy`}`;
          return (
            <ListActionRow
              key={target.environmentId}
              icon={
                status?.hasAuthentikProxyCookie ? "person.fill.checkmark" : "person.crop.circle"
              }
              label={
                directEnvironments.length > 1
                  ? gt`Sign in through proxy (${{ environment: target.label }})`
                  : gt`Sign in through proxy`
              }
              description={description}
              loading={busyAction === `proxy:${target.environmentId}`}
              disabled={busyAction !== null}
              onPress={() => handleProxySignIn(target)}
            />
          );
        })}
        {anyProxyCookies || directEnvironments.length > 0 ? (
          <ListActionRow
            icon="trash"
            tone="danger"
            label={gt`Clear proxy cookies`}
            loading={busyAction === "clear-cookies"}
            disabled={busyAction !== null}
            onPress={handleClearCookies}
          />
        ) : null}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        {gt`Use your Android KeyChain client certificate for mutual TLS and sign in through Authentik or other reverse proxies without turning on a VPN.`}
      </Text>
    </View>
  );
}
