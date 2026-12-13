import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ForwardCompatibleArray, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { CommonInstructionTarget, matchesCommonInstructionTarget } from "./commonInstructions.ts";
import type { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import type { ServerProviderSkill } from "./server.ts";

/**
 * Centrally managed skills that T3 Code injects across all matching provider sessions,
 * mirroring how `mcpServers` works without editing providers' own config files.
 */

const CENTRAL_SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const CENTRAL_SKILL_NAME_MAX_CHARS = 64;

export const CentralSkillName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CENTRAL_SKILL_NAME_MAX_CHARS),
  Schema.isPattern(CENTRAL_SKILL_NAME_PATTERN),
);
export type CentralSkillName = typeof CentralSkillName.Type;

export const CentralSkillConfig = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  description: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Inline `SKILL.md` markdown content (with or without YAML frontmatter). */
  content: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Optional local folder path (`~/...` or absolute) containing a `SKILL.md` file. */
  directoryPath: Schema.optionalKey(TrimmedNonEmptyString),
  /** Empty applies to every provider; otherwise matches any listed driver or instance. */
  targets: ForwardCompatibleArray(CommonInstructionTarget).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
});
export type CentralSkillConfig = typeof CentralSkillConfig.Type;

export const CentralSkills = Schema.Record(CentralSkillName, CentralSkillConfig);
export type CentralSkills = typeof CentralSkills.Type;

/**
 * Per-project sparse override for a central skill.
 * Supplying `content` or `directoryPath` adds or replaces the skill for the project;
 * supplying only `enabled` toggles an inherited environment skill on or off.
 */
export const CentralSkillProjectOverride = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  description: Schema.optionalKey(Schema.String),
  content: Schema.optionalKey(Schema.String),
  directoryPath: Schema.optionalKey(TrimmedNonEmptyString),
  targets: Schema.optionalKey(ForwardCompatibleArray(CommonInstructionTarget)),
});
export type CentralSkillProjectOverride = typeof CentralSkillProjectOverride.Type;

export const CentralSkillProjectOverrides = Schema.Record(
  CentralSkillName,
  CentralSkillProjectOverride,
);
export type CentralSkillProjectOverrides = typeof CentralSkillProjectOverrides.Type;

/**
 * Merges environment-global central skills with a project's sparse overrides by skill name.
 */
export function mergeProjectCentralSkills(
  environment: CentralSkills,
  project: CentralSkillProjectOverrides | undefined,
): CentralSkills {
  if (project === undefined) return environment;
  const merged: Record<string, CentralSkillConfig> = { ...environment };
  for (const [name, entry] of Object.entries(project)) {
    const inherited = Object.hasOwn(environment, name) ? environment[name] : undefined;
    if (entry.content !== undefined || entry.directoryPath !== undefined) {
      merged[name] = {
        enabled: entry.enabled,
        description: entry.description ?? inherited?.description ?? "",
        content: entry.content ?? inherited?.content ?? "",
        ...(entry.directoryPath !== undefined
          ? { directoryPath: entry.directoryPath }
          : inherited?.directoryPath !== undefined && entry.content === undefined
            ? { directoryPath: inherited.directoryPath }
            : {}),
        targets: entry.targets ?? inherited?.targets ?? [],
      };
      continue;
    }
    if (inherited !== undefined) {
      merged[name] = {
        ...inherited,
        enabled: entry.enabled,
        ...(entry.description !== undefined ? { description: entry.description } : {}),
        ...(entry.targets !== undefined ? { targets: entry.targets } : {}),
      };
    }
  }
  return merged as CentralSkills;
}

/**
 * Converts enabled central skills matching `provider` into `ServerProviderSkill` entries
 * so the `$` composer autocomplete and `/` slash menu surface them on every provider.
 */
export function centralSkillsAsProviderSkills(input: {
  readonly centralSkills: CentralSkills;
  readonly disabledSkills?: ReadonlyArray<string> | undefined;
  readonly provider: {
    readonly driver?: ProviderDriverKind | undefined;
    readonly instanceId?: ProviderInstanceId | undefined;
  };
}): ReadonlyArray<ServerProviderSkill> {
  const disabledSet = new Set(
    (input.disabledSkills ?? []).map((name) => name.trim().toLowerCase()),
  );
  const result: Array<ServerProviderSkill> = [];
  for (const [name, config] of Object.entries(input.centralSkills)) {
    if (!config.enabled) continue;
    if (disabledSet.has(name.toLowerCase())) continue;
    if (!matchesCommonInstructionTarget(config, input.provider)) continue;
    const description = config.description.trim();
    result.push({
      name,
      ...(description.length > 0 ? { description } : {}),
      path: config.directoryPath
        ? `${config.directoryPath}/SKILL.md`
        : `t3://central-skills/${name}/SKILL.md`,
      scope: "personal",
      enabled: true,
    });
  }
  return [...result].sort((left, right) => left.name.localeCompare(right.name));
}
