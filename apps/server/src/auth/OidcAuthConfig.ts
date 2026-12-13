import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export type OidcProviderPreset =
  | "oidc"
  | "authentik"
  | "google"
  | "github"
  | "keycloak"
  | "authelia"
  | "okta";

export interface OidcAuthConfig {
  readonly provider: OidcProviderPreset;
  readonly displayName: string;
  readonly issuer?: string | undefined;
  readonly authorizationUrl?: string | undefined;
  readonly tokenUrl?: string | undefined;
  readonly userinfoUrl?: string | undefined;
  readonly jwksUrl?: string | undefined;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly scopes: ReadonlyArray<string>;
  readonly publicOrigin?: string | undefined;
  readonly allowedEmails: ReadonlyArray<string>;
  readonly allowedDomains: ReadonlyArray<string>;
  readonly allowedSubjects: ReadonlyArray<string>;
  readonly allowedGroups: ReadonlyArray<string>;
  readonly groupsClaim: string;
  readonly disablePairingToken: boolean;
}

export interface ParsedOidcAuthConfig {
  readonly config?: OidcAuthConfig | undefined;
  readonly warning?: string | undefined;
}

interface ProviderPresetDefaults {
  readonly displayName: string;
  readonly issuer?: string;
  readonly authorizationUrl?: string;
  readonly tokenUrl?: string;
  readonly userinfoUrl?: string;
  readonly scopes: ReadonlyArray<string>;
}

const PROVIDER_PRESETS: Record<OidcProviderPreset, ProviderPresetDefaults> = {
  oidc: {
    displayName: "SSO",
    scopes: ["openid", "email", "profile"],
  },
  authentik: {
    displayName: "Authentik",
    scopes: ["openid", "email", "profile", "groups"],
  },
  google: {
    displayName: "Google",
    issuer: "https://accounts.google.com",
    scopes: ["openid", "email", "profile"],
  },
  github: {
    displayName: "GitHub",
    authorizationUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    userinfoUrl: "https://api.github.com/user",
    scopes: ["read:user", "user:email"],
  },
  keycloak: {
    displayName: "Keycloak",
    scopes: ["openid", "email", "profile"],
  },
  authelia: {
    displayName: "Authelia",
    scopes: ["openid", "email", "profile", "groups"],
  },
  okta: {
    displayName: "Okta",
    scopes: ["openid", "email", "profile", "groups"],
  },
};

const VALID_PROVIDERS = new Set<string>(Object.keys(PROVIDER_PRESETS));

function readEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  suffix: string,
): string | undefined {
  const primary = env[`T3_OAUTH_${suffix}`]?.trim();
  if (primary !== undefined && primary.length > 0) return primary;
  const fallback = env[`T3CODE_OAUTH_${suffix}`]?.trim();
  if (fallback !== undefined && fallback.length > 0) return fallback;
  return undefined;
}

function parseCsvList(raw: string | undefined, lowercase = false): ReadonlyArray<string> {
  if (raw === undefined || raw.trim().length === 0) return [];
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const normalized = lowercase ? trimmed.toLowerCase() : trimmed;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function parseScopes(
  raw: string | undefined,
  fallback: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const parts = raw
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return parts.length > 0 ? [...new Set(parts)] : fallback;
}

function parseBoolean(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function normalizeOrigin(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function validateHttpUrl(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

const OAUTH_ENV_SUFFIXES = [
  "PROVIDER",
  "DISPLAY_NAME",
  "ISSUER",
  "AUTHORIZATION_URL",
  "TOKEN_URL",
  "USERINFO_URL",
  "JWKS_URL",
  "CLIENT_ID",
  "CLIENT_SECRET",
  "SCOPES",
  "PUBLIC_ORIGIN",
  "ALLOWED_EMAILS",
  "ALLOWED_DOMAINS",
  "ALLOWED_SUBJECTS",
  "ALLOWED_GROUPS",
  "GROUPS_CLAIM",
  "DISABLE_PAIRING_TOKEN",
] as const;

/**
 * Parses self-hosted OAuth2/OIDC configuration from environment variables.
 * Enforces fail-closed validation: OAuth only activates when credentials, endpoints/issuer,
 * and at least one allowlist constraint are all configured.
 */
export function parseOidcAuthConfig(
  env: Readonly<Record<string, string | undefined>>,
): ParsedOidcAuthConfig {
  const anySet = OAUTH_ENV_SUFFIXES.some((suffix) => readEnvValue(env, suffix) !== undefined);
  if (!anySet) return {};

  const rawProvider = readEnvValue(env, "PROVIDER")?.toLowerCase() ?? "oidc";
  if (!VALID_PROVIDERS.has(rawProvider)) {
    return {
      warning: `OAuth login disabled: unsupported T3_OAUTH_PROVIDER "${rawProvider}". Supported values: ${Object.keys(PROVIDER_PRESETS).join(", ")}.`,
    };
  }
  const provider = rawProvider as OidcProviderPreset;
  const preset = PROVIDER_PRESETS[provider];

  const clientId = readEnvValue(env, "CLIENT_ID");
  const clientSecret = readEnvValue(env, "CLIENT_SECRET");
  if (clientId === undefined || clientSecret === undefined) {
    return {
      warning:
        "OAuth login disabled: both T3_OAUTH_CLIENT_ID and T3_OAUTH_CLIENT_SECRET must be set.",
    };
  }

  const rawIssuer = readEnvValue(env, "ISSUER") ?? preset.issuer;
  const issuer = validateHttpUrl(rawIssuer);
  if (rawIssuer !== undefined && issuer === undefined) {
    return {
      warning: `OAuth login disabled: invalid T3_OAUTH_ISSUER URL "${rawIssuer}".`,
    };
  }

  const authorizationUrl = validateHttpUrl(
    readEnvValue(env, "AUTHORIZATION_URL") ?? preset.authorizationUrl,
  );
  const tokenUrl = validateHttpUrl(readEnvValue(env, "TOKEN_URL") ?? preset.tokenUrl);
  const userinfoUrl = validateHttpUrl(readEnvValue(env, "USERINFO_URL") ?? preset.userinfoUrl);
  const jwksUrl = validateHttpUrl(readEnvValue(env, "JWKS_URL"));

  if (issuer === undefined && (authorizationUrl === undefined || tokenUrl === undefined)) {
    return {
      warning:
        "OAuth login disabled: configure T3_OAUTH_ISSUER (for OIDC discovery) or both T3_OAUTH_AUTHORIZATION_URL and T3_OAUTH_TOKEN_URL.",
    };
  }

  const rawPublicOrigin = readEnvValue(env, "PUBLIC_ORIGIN");
  const publicOrigin = normalizeOrigin(rawPublicOrigin);
  if (rawPublicOrigin !== undefined && publicOrigin === undefined) {
    return {
      warning: `OAuth login disabled: invalid T3_OAUTH_PUBLIC_ORIGIN "${rawPublicOrigin}".`,
    };
  }

  const allowedEmails = parseCsvList(readEnvValue(env, "ALLOWED_EMAILS"), true);
  const allowedDomains = parseCsvList(readEnvValue(env, "ALLOWED_DOMAINS"), true).map((domain) =>
    domain.startsWith("@") ? domain.slice(1) : domain,
  );
  const allowedSubjects = parseCsvList(readEnvValue(env, "ALLOWED_SUBJECTS"), false);
  const allowedGroups = parseCsvList(readEnvValue(env, "ALLOWED_GROUPS"), false);

  if (
    allowedEmails.length === 0 &&
    allowedDomains.length === 0 &&
    allowedSubjects.length === 0 &&
    allowedGroups.length === 0
  ) {
    return {
      warning:
        "OAuth login disabled (fail-closed): set at least one allowlist via T3_OAUTH_ALLOWED_EMAILS, T3_OAUTH_ALLOWED_DOMAINS, T3_OAUTH_ALLOWED_SUBJECTS, or T3_OAUTH_ALLOWED_GROUPS.",
    };
  }

  const displayName = readEnvValue(env, "DISPLAY_NAME") ?? preset.displayName;
  const scopes = parseScopes(readEnvValue(env, "SCOPES"), preset.scopes);
  const groupsClaim = readEnvValue(env, "GROUPS_CLAIM") ?? "groups";
  const disablePairingToken = parseBoolean(readEnvValue(env, "DISABLE_PAIRING_TOKEN"));

  return {
    config: {
      provider,
      displayName,
      ...(issuer !== undefined ? { issuer } : {}),
      ...(authorizationUrl !== undefined ? { authorizationUrl } : {}),
      ...(tokenUrl !== undefined ? { tokenUrl } : {}),
      ...(userinfoUrl !== undefined ? { userinfoUrl } : {}),
      ...(jwksUrl !== undefined ? { jwksUrl } : {}),
      clientId,
      clientSecret,
      scopes,
      ...(publicOrigin !== undefined ? { publicOrigin } : {}),
      allowedEmails,
      allowedDomains,
      allowedSubjects,
      allowedGroups,
      groupsClaim,
      disablePairingToken,
    },
  };
}

/** Reads `T3_OAUTH_*` / `T3CODE_OAUTH_*` through Effect's `Config` provider. */
export const readOidcAuthConfigFromEnv: Effect.Effect<ParsedOidcAuthConfig> = Effect.gen(
  function* () {
    const record: Record<string, string | undefined> = {};
    for (const suffix of OAUTH_ENV_SUFFIXES) {
      for (const prefix of ["T3_OAUTH_", "T3CODE_OAUTH_"] as const) {
        const key = `${prefix}${suffix}`;
        const value = yield* Config.String(key).pipe(
          Config.option,
          Effect.orElseSucceed(() => Option.none<string>()),
        );
        if (Option.isSome(value)) {
          record[key] = value.value;
        }
      }
    }
    return parseOidcAuthConfig(record);
  },
);
