import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ForwardCompatibleArray, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/**
 * Named, toggleable instruction snippets injected across T3 Code providers.
 *
 * Snippets can apply to every provider (empty `targets`), or be filtered to
 * specific driver kinds (e.g. `claudeAgent`, `antigravity`) or individual
 * provider instances (e.g. a specific Hermes ACP instance).
 */

export const CommonInstructionTarget = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("driver"),
    driver: ProviderDriverKind,
  }),
  Schema.Struct({
    type: Schema.Literal("instance"),
    instanceId: ProviderInstanceId,
  }),
]);
export type CommonInstructionTarget = typeof CommonInstructionTarget.Type;

export const CommonInstructionSnippet = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  content: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Optional file path (`~/...`, absolute, or project-relative) loaded dynamically. */
  filePath: Schema.optionalKey(TrimmedNonEmptyString),
  /** Empty applies to every provider; otherwise matches any listed driver or instance. */
  targets: ForwardCompatibleArray(CommonInstructionTarget).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Whether delegated child threads and native subagents inherit this snippet. */
  inheritInSubagents: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type CommonInstructionSnippet = typeof CommonInstructionSnippet.Type;

export const CommonInstructionSnippets = ForwardCompatibleArray(CommonInstructionSnippet);
export type CommonInstructionSnippets = typeof CommonInstructionSnippets.Type;

export const CommonInstructionsMergeMode = Schema.Literals(["append", "replace"]);
export type CommonInstructionsMergeMode = typeof CommonInstructionsMergeMode.Type;

/**
 * Project-level override for common instructions:
 * - `append`: keeps environment snippets (minus `disabledSnippetIds`) and appends `snippets`
 *   (or replaces a same-id inherited snippet).
 * - `replace`: ignores environment snippets and uses only `snippets`.
 */
export const CommonInstructionsProjectOverride = Schema.Struct({
  mode: CommonInstructionsMergeMode.pipe(Schema.withDecodingDefault(Effect.succeed("append"))),
  disabledSnippetIds: ForwardCompatibleArray(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  snippets: CommonInstructionSnippets.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type CommonInstructionsProjectOverride = typeof CommonInstructionsProjectOverride.Type;

export function matchesCommonInstructionTarget(
  snippet: Pick<CommonInstructionSnippet, "targets">,
  provider: {
    readonly driver?: ProviderDriverKind | undefined;
    readonly instanceId?: ProviderInstanceId | undefined;
  },
): boolean {
  if (snippet.targets.length === 0) return true;
  return snippet.targets.some((target) =>
    target.type === "driver"
      ? provider.driver !== undefined && target.driver === provider.driver
      : provider.instanceId !== undefined && target.instanceId === provider.instanceId,
  );
}

/**
 * Merges environment-global snippets with a project's override.
 * Disabled global snippets remain present with `enabled: false` in `append` mode so callers can
 * inspect them, while effective prompt resolution skips any disabled snippet.
 */
export function mergeProjectCommonInstructions(
  environment: ReadonlyArray<CommonInstructionSnippet>,
  project: CommonInstructionsProjectOverride | undefined,
): ReadonlyArray<CommonInstructionSnippet> {
  if (project === undefined) return environment;
  const disabledIds = new Set(project.disabledSnippetIds);
  if (project.mode === "replace") {
    return project.snippets.map((snippet) =>
      disabledIds.has(snippet.id) ? { ...snippet, enabled: false } : snippet,
    );
  }
  const projectById = new Map(project.snippets.map((snippet) => [snippet.id, snippet]));
  const merged: Array<CommonInstructionSnippet> = [];
  for (const snippet of environment) {
    const overridden = projectById.get(snippet.id);
    if (overridden !== undefined) {
      merged.push(disabledIds.has(overridden.id) ? { ...overridden, enabled: false } : overridden);
      projectById.delete(snippet.id);
      continue;
    }
    merged.push(disabledIds.has(snippet.id) ? { ...snippet, enabled: false } : snippet);
  }
  for (const snippet of projectById.values()) {
    merged.push(disabledIds.has(snippet.id) ? { ...snippet, enabled: false } : snippet);
  }
  return merged;
}
