import { resolveRemoteHttpOrigin } from "@t3tools/shared/remote";

export interface AndroidClientCertInfo {
  readonly alias: string | null;
  readonly valid: boolean;
  readonly subject: string | null;
  readonly issuer: string | null;
  readonly notAfterEpochMs: number | null;
}

export type ClientCertSummaryParts =
  | { readonly kind: "none" }
  | { readonly kind: "unavailable"; readonly alias: string }
  | {
      readonly kind: "valid";
      readonly label: string;
      readonly expiryDate: string | null;
    };

export function resolveProxySessionTarget(
  rawHostOrUrl: string,
): { readonly origin: string; readonly url: string; readonly host: string } | null {
  const origin = resolveRemoteHttpOrigin(rawHostOrUrl);
  if (!origin) return null;
  try {
    const parsed = new URL(origin);
    if (!parsed.hostname) return null;
    return {
      origin,
      url: `${origin}/`,
      host: parsed.hostname,
    };
  } catch {
    return null;
  }
}

export function resolveHttpsRemoteOrigin(rawHostOrUrl: string): string | null {
  const origin = resolveRemoteHttpOrigin(rawHostOrUrl);
  if (!origin) return null;
  return origin.startsWith("https://") ? origin : null;
}

export function extractCommonName(dn: string | null): string | null {
  if (!dn) return null;
  const match = /(?:^|,)\s*CN=([^,]+)/i.exec(dn);
  const value = match?.[1]?.trim();
  return value && value.length > 0 ? value : null;
}

export function describeClientCert(info: AndroidClientCertInfo): ClientCertSummaryParts {
  if (!info.alias) return { kind: "none" };
  if (!info.valid) return { kind: "unavailable", alias: info.alias };
  const cn = extractCommonName(info.subject);
  const label =
    cn && cn.toLowerCase() !== info.alias.toLowerCase() ? `${info.alias} (${cn})` : info.alias;
  const expiryDate =
    info.notAfterEpochMs !== null && Number.isFinite(info.notAfterEpochMs)
      ? new Date(info.notAfterEpochMs).toISOString().slice(0, 10)
      : null;
  return { kind: "valid", label, expiryDate };
}
