import { Alert, AlertDescription } from "../ui/alert";
import type { AuthSessionState } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import React, { startTransition, useEffect, useEffectEvent, useRef, useState } from "react";

import { connectPairing } from "../../connection/onboarding";
import {
  peekPairingTokenFromUrl,
  stripPairingTokenFromUrl,
  submitServerAuthCredential,
} from "../../environments/primary";
import { readHostedPairingRequest } from "../../hostedPairing";
import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import { useAtomCommand } from "../../state/use-atom-command";
import { m, type MessageResolver } from "../../i18n/messages";

export function PairingPendingSurface() {
  const gt = useGT();
  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt`Pairing with this environment`}
        description={gt`Validating the pairing link and preparing your session.`}
      />
    </StandalonePage>
  );
}

export function PairingRouteSurface({
  auth,
  initialErrorMessage,
  onAuthenticated,
}: {
  auth: AuthSessionState["auth"];
  initialErrorMessage?: string;
  onAuthenticated: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [autoPairToken] = useState(peekPairingTokenFromUrl);
  const [oauthUrlError] = useState(() => peekOauthErrorFromUrl());
  const [credential, setCredential] = useState(autoPairToken ?? "");
  const [errorMessage, setErrorMessage] = useState(
    () => initialErrorMessage ?? (oauthUrlError ? describeOauthError(oauthUrlError, messages) : ""),
  );
  const [isSubmitting, setIsSubmitting] = useState(false);
  const autoSubmitAttemptedRef = useRef(false);
  const oauthErrorStrippedRef = useRef(false);

  const submitCredential = async (nextCredential: string) => {
    setIsSubmitting(true);
    setErrorMessage("");

    const submitError = await submitServerAuthCredential(nextCredential).then(
      () => null,
      (error) => errorMessageFromUnknown(error),
    );

    setIsSubmitting(false);

    if (submitError) {
      setErrorMessage(submitError);
      return;
    }

    startTransition(() => {
      onAuthenticated();
    });
  };

  const handleSubmit = async (event?: React.SubmitEvent<HTMLFormElement>) => {
    event?.preventDefault();
    await submitCredential(credential);
  };

  const autoSubmit = useEffectEvent((token: string) => {
    void submitCredential(token);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- strips the pairing token from the URL and submits it once when the route carries one
  useEffect(() => {
    if (!autoPairToken || autoSubmitAttemptedRef.current) {
      return;
    }

    autoSubmitAttemptedRef.current = true;
    stripPairingTokenFromUrl();
    autoSubmit(autoPairToken);
  }, [autoPairToken]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cleans oauth_error query parameter once read
  useEffect(() => {
    if (!oauthUrlError || oauthErrorStrippedRef.current) {
      return;
    }
    oauthErrorStrippedRef.current = true;
    stripOauthErrorFromUrl();
  }, [oauthUrlError]);

  const hasOauth = auth.bootstrapMethods.includes("oauth-oidc") && auth.oauth !== undefined;
  const hasPairingForm =
    !hasOauth ||
    auth.bootstrapMethods.includes("one-time-token") ||
    auth.bootstrapMethods.includes("desktop-bootstrap");

  const startOauthLogin = () => {
    if (!auth.oauth) return;
    const currentPath = `${window.location.pathname}${window.location.search}`;
    const returnTo =
      currentPath.startsWith("/") && !currentPath.startsWith("//") ? currentPath : "/";
    const url = new URL(auth.oauth.startPath, window.location.origin);
    url.searchParams.set("returnTo", returnTo);
    window.location.assign(url.toString());
  };

  return (
    <StandalonePage>
      <StandalonePageHeader
        title={hasOauth ? gt`Sign in to this environment` : gt`Pair with this environment`}
        description={describeAuthGate(auth.bootstrapMethods, messages, auth.oauth?.displayName)}
      />

      {hasOauth && auth.oauth ? (
        <div className="mt-6 space-y-3">
          <Button
            className="w-full"
            disabled={isSubmitting}
            onClick={startOauthLogin}
            size="sm"
            type="button"
          >
            {gt`Sign in with ${{ provider: auth.oauth.displayName }}`}
          </Button>
          {!hasPairingForm && errorMessage ? (
            <Alert variant="error">
              <AlertDescription>{errorMessage}</AlertDescription>
            </Alert>
          ) : null}
        </div>
      ) : null}

      {hasPairingForm ? (
        <form className="mt-6 space-y-4" onSubmit={(event) => void handleSubmit(event)}>
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="pairing-token">
              <T>Pairing token</T>
            </label>
            <Input
              id="pairing-token"
              autoCapitalize="none"
              autoComplete="off"
              autoCorrect="off"
              disabled={isSubmitting}
              nativeInput
              onChange={(event) => setCredential(event.currentTarget.value)}
              placeholder={gt`Paste a one-time token or pairing secret`}
              spellCheck={false}
              value={credential}
            />
          </div>

          {errorMessage ? (
            <Alert variant="error">
              <AlertDescription>{errorMessage}</AlertDescription>
            </Alert>
          ) : null}

          <div className="flex flex-wrap gap-2">
            <Button
              disabled={isSubmitting}
              size="sm"
              type="submit"
              variant={hasOauth ? "outline" : "default"}
            >
              {isSubmitting ? gt`Pairing...` : gt`Continue`}
            </Button>
            <Button
              disabled={isSubmitting}
              onClick={() => window.location.reload()}
              size="sm"
              variant="outline"
            >
              <T>Reload app</T>
            </Button>
          </div>
        </form>
      ) : null}

      <div className="mt-6 rounded-lg border border-border/70 bg-background/55 px-3 py-3 text-xs leading-relaxed text-muted-foreground">
        {describeSupportedMethods(auth.bootstrapMethods, messages, auth.oauth?.displayName)}
      </div>
    </StandalonePage>
  );
}

export function HostedPairingRouteSurface() {
  const connectPairingEnvironment = useAtomCommand(connectPairing, {
    reportFailure: false,
  });
  const [request] = useState(readHostedPairingRequest);
  // The origin shows the scheme along with the host.
  const [origin] = useState(() => {
    if (!request) return null;
    try {
      return new URL(
        resolveRemotePairingTarget({ host: request.host, pairingCode: request.token }).httpBaseUrl,
      ).origin;
    } catch {
      return null;
    }
  });
  const gt = useGT();
  const [status, setStatus] = useState<"confirm" | "pairing" | "paired" | "error">(
    origin ? "confirm" : "error",
  );
  const [message, setMessage] = useState(() =>
    origin
      ? m(msg("This link adds a backend to this browser. Continue only if you trust it."))
      : request
        ? m(msg("This pairing link has an invalid backend host."))
        : m(msg("This pairing link is missing its backend host or token.")),
  );
  const [canRetry, setCanRetry] = useState(false);
  // Nothing is sent to the link's host until the user confirms.
  // The token stays in the URL until then: the root route picks this page from it.
  const tokenSubmittedRef = useRef(false);

  const submitHostedPairingRequest = async () => {
    if (!request) {
      setStatus("error");
      setMessage(gt`This pairing link is missing its backend host or token.`);
      setCanRetry(false);
      return;
    }

    if (tokenSubmittedRef.current) {
      setStatus("error");
      setMessage(
        gt`This one-time pairing token was already submitted. Request a new pairing link.`,
      );
      setCanRetry(false);
      return;
    }

    setStatus("pairing");
    setMessage(gt`Connecting to this backend.`);
    setCanRetry(false);
    tokenSubmittedRef.current = true;
    stripPairingTokenFromUrl();

    const result = await connectPairingEnvironment({
      host: request.host,
      pairingCode: request.token,
    });
    if (result._tag === "Success") {
      setStatus("paired");
      setMessage(
        request.label
          ? gt`${{ environment: request.label }} is saved in this browser.`
          : gt`The environment is saved in this browser.`,
      );
      return;
    }

    tokenSubmittedRef.current = false;
    setStatus("error");
    setCanRetry(true);
    setMessage(
      gt`${{ error: errorMessageFromUnknown(squashAtomCommandFailure(result)) }} If the backend accepted this one-time token, request a new pairing link before retrying.`,
    );
  };

  return (
    <StandalonePage>
      <StandalonePageHeader
        title={
          status === "paired"
            ? gt`Backend paired`
            : status === "error"
              ? gt`Pairing failed`
              : status === "confirm"
                ? gt`Add this backend?`
                : gt`Pairing backend`
        }
        description={message}
      />

      {request ? (
        <div className="mt-5 rounded-lg border border-border/70 bg-background/55 px-3 py-3 text-xs leading-relaxed text-muted-foreground">
          <T>
            Host:{" "}
            <span className="font-mono text-foreground/80">
              <Var>{origin ?? request.host}</Var>
            </span>
          </T>
        </div>
      ) : null}

      {status === "error" ? (
        <Alert variant="error" className="mt-5">
          <AlertDescription>
            <T>
              Verify the backend is reachable from this browser, supports CORS for hosted clients,
              and is served over HTTPS when opening this page from HTTPS.
            </T>
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="mt-6 flex flex-wrap gap-2">
        {status === "confirm" ? (
          <>
            <Button size="sm" onClick={() => void submitHostedPairingRequest()}>
              <T>Add backend</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                stripPairingTokenFromUrl();
                window.location.href = "/";
              }}
            >
              <T>Cancel</T>
            </Button>
          </>
        ) : status === "pairing" ? (
          <Button disabled size="sm">
            <T>Pairing...</T>
          </Button>
        ) : canRetry ? (
          <Button size="sm" onClick={() => void submitHostedPairingRequest()}>
            <T>Try again</T>
          </Button>
        ) : null}
        {status === "paired" ? (
          <Button size="sm" variant="outline" onClick={() => (window.location.href = "/")}>
            <T>Open app</T>
          </Button>
        ) : null}
      </div>
    </StandalonePage>
  );
}

function errorMessageFromUnknown(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }

  return m(msg("Authentication failed."));
}

function peekOauthErrorFromUrl(): string | null {
  if (typeof window === "undefined") return null;
  const value = new URLSearchParams(window.location.search).get("oauth_error")?.trim();
  return value && value.length > 0 ? value : null;
}

function stripOauthErrorFromUrl(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (!url.searchParams.has("oauth_error")) return;
  url.searchParams.delete("oauth_error");
  window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}

function describeOauthError(code: string, resolve: MessageResolver): string {
  switch (code) {
    case "access_denied":
      return resolve(
        msg(
          "Sign-in succeeded at your identity provider, but your account is not on this server's allowlist.",
        ),
      );
    case "invalid_state":
      return resolve(
        msg("The sign-in session expired or did not match. Please try signing in again."),
      );
    case "token_exchange_failed":
      return resolve(msg("Could not exchange the authorization code with the identity provider."));
    case "invalid_id_token":
      return resolve(msg("Could not verify the identity token returned by the provider."));
    case "session_error":
      return resolve(msg("Could not start a local T3 Code session after sign-in."));
    default:
      return resolve(msg("Single sign-on failed. Please try again."));
  }
}

function describeAuthGate(
  bootstrapMethods: ReadonlyArray<string>,
  resolve: MessageResolver,
  oauthDisplayName?: string,
): string {
  if (bootstrapMethods.includes("oauth-oidc")) {
    if (bootstrapMethods.includes("one-time-token")) {
      return resolve(
        msg("Sign in with your identity provider or enter a pairing token to connect."),
      );
    }
    return oauthDisplayName
      ? resolve(
          msg("Sign in with your configured identity provider to connect to this environment."),
        )
      : resolve(msg("Sign in with your identity provider to connect to this environment."));
  }

  if (bootstrapMethods.includes("desktop-bootstrap")) {
    return resolve(
      msg("This environment expects a trusted pairing credential before the app can connect."),
    );
  }

  return resolve(msg("Enter a pairing token to start a session with this environment."));
}

function describeSupportedMethods(
  bootstrapMethods: ReadonlyArray<string>,
  resolve: MessageResolver,
  oauthDisplayName?: string,
): string {
  if (bootstrapMethods.includes("oauth-oidc")) {
    if (bootstrapMethods.includes("one-time-token")) {
      return oauthDisplayName
        ? resolve(
            msg(
              "Single sign-on and one-time pairing tokens are both accepted for this environment.",
            ),
          )
        : resolve(
            msg(
              "Single sign-on and one-time pairing tokens are both accepted for this environment.",
            ),
          );
    }
    return resolve(
      msg("This environment requires single sign-on via its configured OAuth/OIDC provider."),
    );
  }

  if (
    bootstrapMethods.includes("desktop-bootstrap") &&
    bootstrapMethods.includes("one-time-token")
  ) {
    return resolve(
      msg(
        "Desktop-managed pairing and one-time pairing tokens are both accepted for this environment.",
      ),
    );
  }

  if (bootstrapMethods.includes("desktop-bootstrap")) {
    return resolve(
      msg(
        "This environment is desktop-managed. Open it from the desktop app or paste a bootstrap credential if one was issued explicitly.",
      ),
    );
  }

  return resolve(
    msg(
      "This environment accepts one-time pairing tokens. Pairing links can open this page directly, or you can paste the token here.",
    ),
  );
}
