import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, harness } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  harness: {
    // The app-wide error slot other features (composer sends, branch refreshes) write to.
    pendingConnectionError: null as string | null,
    connectPress: vi.fn(),
    isFocused: true,
    navigation: {
      canGoBack: () => true,
      goBack: vi.fn(),
      dispatch: vi.fn(),
      isFocused: () => harness.isFocused,
    },
    leaveSettingsPage: vi.fn(),
    haptics: vi.fn(async () => {}),
    openAuthSessionAsync: vi.fn(),
    proxyAuthAvailable: false,
    openProxyAuthSession: vi.fn(),
    chooseClientCert: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Platform: { OS: "ios" },
  View: Children,
  Pressable: Children,
  Linking: { openSettings: vi.fn() },
  StyleSheet: { absoluteFill: {} },
}));
vi.mock("react-native-svg", () => ({
  default: Children,
  Defs: Children,
  RadialGradient: Children,
  Rect: () => null,
  Stop: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: vi.fn() },
  useIsFocused: () => harness.isFocused,
  useNavigation: () => harness.navigation,
  useRoute: () => ({ name: "ConnectionsNew" }),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
vi.mock("@clerk/expo", () => ({ useAuth: () => ({ isLoaded: false, isSignedIn: false }) }));
vi.mock("expo-camera", () => ({
  CameraView: () => null,
  useCameraPermissions: () => [null, vi.fn()],
}));
vi.mock("expo-haptics", () => ({
  notificationAsync: harness.haptics,
  NotificationFeedbackType: { Success: "success", Error: "error" },
}));
vi.mock("expo-linking", () => ({
  createURL: (path: string) => `t3code-fork://${path}`,
}));
vi.mock("expo-web-browser", () => ({
  openAuthSessionAsync: harness.openAuthSessionAsync,
}));
vi.mock("../../native/proxyAuth", () => ({
  isAndroidProxyAuthAvailable: () => harness.proxyAuthAvailable,
  openAndroidProxyAuthSession: harness.openProxyAuthSession,
  chooseAndroidClientCert: harness.chooseClientCert,
  resolveHttpsRemoteOrigin: (raw: string) =>
    raw.includes("dryja.dev") ? `https://${raw.replace(/^https?:\/\//, "").split("/")[0]}` : null,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/ListRow", () => ({ ListRow: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
  }: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onChange={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../components/ui/FrostedCutout", () => ({ FrostedCutout: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../lib/useUniwindTheme", () => ({ useUniwindTheme: () => ({}) }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: ({
    children,
    actions,
  }: {
    children?: ReactNode;
    actions?: ReadonlyArray<{ disabled?: boolean; onPress?: () => void }>;
  }) => (
    <>
      <button
        aria-label="submit"
        disabled={actions?.[0]?.disabled}
        onClick={actions?.[0]?.onPress}
      />
      {children}
    </>
  ),
}));
vi.mock("../settings/settings-navigation", () => ({
  leaveSettingsPage: harness.leaveSettingsPage,
  openSettings: vi.fn(),
}));
vi.mock("../layout/workspace/workspace-selection-store", () => ({
  workspaceHasColumns: () => false,
}));
vi.mock("../cloud/publicConfig", () => ({ hasCloudPublicConfig: () => false }));
vi.mock("../layout/account-presentation", () => ({ openAccount: vi.fn() }));
vi.mock("./CloudEnvironmentRows", () => ({ CloudEnvironmentRows: () => null }));
vi.mock("./environmentSections", () => ({
  splitEnvironmentSections: () => ({ connectedCloudEnvironments: [] }),
}));
vi.mock("./devAutoConnect", () => ({
  autoConnectReport: () => ({ connecting: false, error: null }),
  devAutoConnectAttemptAtom: {},
  pairingLinksAllowed: () => __DEV__,
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  setPendingConnectionError: (message: string | null) => {
    harness.pendingConnectionError = message;
  },
  useRemoteConnections: () => ({
    connectionPairingUrl: "",
    connectedEnvironments: [],
    pairingConnectionError: harness.pendingConnectionError,
    onChangeConnectionPairingUrl: vi.fn(),
    onConnectPress: harness.connectPress,
    onSetEnvironmentEnabled: vi.fn(),
    onRemoveEnvironmentPress: vi.fn(),
  }),
}));

import { ConnectionsNewRouteScreen } from "./ConnectionsNewRouteScreen";

it("splits a pasted pairing link and preserves the code during address edits", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.pendingConnectionError = null;
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    const address = container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
    const code = container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!;
    const enter = (input: HTMLInputElement, value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    enter(code, "manual-code");
    enter(address, "  http://100.82.53.91:3773/pair#token=test-pairing-code\n");
    expect(address.value).toBe("http://100.82.53.91:3773");
    expect(code.value).toBe("test-pairing-code");

    enter(code, "replacement-code");
    for (const value of ["", "100.82.53.92:3773", "http://100.82.53.92:3773/"]) {
      enter(address, value);
      expect(address.value).toBe(value);
      expect(code.value).toBe("replacement-code");
    }
  } finally {
    act(() => root.unmount());
  }
});

it("offers OIDC sign-in when the entered server advertises auth.oauth and pairs via callback", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  vi.useFakeTimers();
  harness.connectPress.mockReset();
  harness.connectPress.mockResolvedValue({ ok: true, error: null });
  harness.openAuthSessionAsync.mockReset();
  harness.openAuthSessionAsync.mockResolvedValue({
    type: "success",
    url: `t3code-fork://oauth-pair?pairingUrl=${encodeURIComponent("https://t3code.home.dryja.dev/pair#token=oidc-pair-secret")}`,
  });
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      JSON.stringify({
        auth: {
          oauth: {
            displayName: "Authentik",
            startPath: "/auth/oauth/start",
          },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );

  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    const address = container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        address,
        "t3code.home.dryja.dev",
      );
      address.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });

    const buttons = [...container.querySelectorAll("button")];
    const oauthButton = buttons.find((button) =>
      button.textContent?.includes("Sign in with Authentik"),
    );
    expect(oauthButton).toBeDefined();

    await act(async () => {
      oauthButton!.click();
    });

    expect(harness.openAuthSessionAsync).toHaveBeenCalledWith(
      "https://t3code.home.dryja.dev/auth/oauth/start?client=pair&appRedirect=t3code-fork%3A%2F%2Foauth-pair",
      "t3code-fork://oauth-pair",
    );
    expect(harness.connectPress).toHaveBeenCalledWith(
      "https://t3code.home.dryja.dev/pair#token=oidc-pair-secret",
      undefined,
    );
  } finally {
    fetchSpy.mockRestore();
    vi.useRealTimers();
    act(() => root.unmount());
  }
});

it("offers Android proxy/Authentik sign-in via native WebView when /api/auth/session probe is gated", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  vi.useFakeTimers();
  harness.proxyAuthAvailable = true;
  harness.connectPress.mockReset();
  harness.connectPress.mockResolvedValue({ ok: true, error: null });
  harness.openProxyAuthSession.mockReset();
  harness.openProxyAuthSession.mockResolvedValue({
    status: "success",
    url: `t3code-fork://oauth-pair?pairingUrl=${encodeURIComponent("https://t3code.home.dryja.dev/pair#token=proxy-webview-secret")}`,
    hasCookies: true,
    hasAuthentikProxyCookie: true,
  });
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response("<html>Authentik Login</html>", { status: 200 }));

  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    const address = container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        address,
        "t3code.home.dryja.dev",
      );
      address.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });

    const buttons = [...container.querySelectorAll("button")];
    const proxyButton = buttons.find((button) =>
      button.textContent?.includes("Sign in via proxy / Authentik"),
    );
    expect(proxyButton).toBeDefined();

    await act(async () => {
      proxyButton!.click();
    });

    expect(harness.openProxyAuthSession).toHaveBeenCalledWith({
      mode: "oauth-pair",
      startUrl:
        "https://t3code.home.dryja.dev/auth/oauth/start?client=pair&appRedirect=t3code-fork%3A%2F%2Foauth-pair",
      targetHost: "t3code.home.dryja.dev",
      callbackScheme: "t3code-fork",
    });
    expect(harness.connectPress).toHaveBeenCalledWith(
      "https://t3code.home.dryja.dev/pair#token=proxy-webview-secret",
      undefined,
    );
  } finally {
    harness.proxyAuthAvailable = false;
    fetchSpy.mockRestore();
    vi.useRealTimers();
    act(() => root.unmount());
  }
});
