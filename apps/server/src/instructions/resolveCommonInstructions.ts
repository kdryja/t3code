import {
  matchesCommonInstructionTarget,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  buildResolvedCommonInstructions,
  type CommonInstructionEntry,
  type ResolvedCommonInstructions,
} from "@t3tools/provider-core/server/commonInstructions";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

const MAX_INSTRUCTION_FILE_BYTES = 64 * 1024;

export interface ResolveCommonInstructionsInput {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly cwd: string | null;
  readonly provider: {
    readonly driver: ProviderDriverKind;
    readonly instanceId: ProviderInstanceId;
  };
  /** True when the thread is a delegated subagent child (`delegate_task` or native child). */
  readonly isSubagent: boolean;
  readonly fileSystem?: FileSystem.FileSystem | undefined;
  readonly path?: Path.Path | undefined;
  readonly homeDirectory?: string | undefined;
}

const readSnippetFile = Effect.fn("resolveCommonInstructions.readSnippetFile")(function* (
  rawPath: string,
  input: Pick<ResolveCommonInstructionsInput, "cwd" | "fileSystem" | "path" | "homeDirectory">,
) {
  const { fileSystem, path } = input;
  if (fileSystem === undefined || path === undefined) return "";
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return "";
  const expanded =
    input.homeDirectory !== undefined && input.homeDirectory.length > 0
      ? expandHomePath(trimmed, input.homeDirectory)
      : trimmed;
  if (expanded.startsWith("~")) return "";
  const resolved = path.isAbsolute(expanded)
    ? expanded
    : input.cwd !== null && input.cwd.length > 0
      ? path.resolve(input.cwd, expanded)
      : undefined;
  if (resolved === undefined) return "";

  const info = yield* fileSystem.stat(resolved).pipe(Effect.orElseSucceed(() => undefined));
  if (info?.type !== "File" || Number(info.size) > MAX_INSTRUCTION_FILE_BYTES) {
    return "";
  }
  return yield* fileSystem.readFileString(resolved).pipe(Effect.orElseSucceed(() => ""));
});

/**
 * Resolves enabled common instruction snippets for a specific thread/project/provider,
 * loading optional file-backed snippets safely without failing turns on missing files.
 */
export const resolveCommonInstructions = Effect.fn("resolveCommonInstructions")(function* (
  input: ResolveCommonInstructionsInput,
): Effect.fn.Return<ResolvedCommonInstructions | undefined> {
  const effective = resolveProjectSettings(input.settings, input.projectId).settings;
  const snippets = effective.commonInstructions;
  if (snippets.length === 0) return undefined;

  const allEntries: Array<CommonInstructionEntry> = [];
  const subagentEntries: Array<CommonInstructionEntry> = [];

  for (const snippet of snippets) {
    if (!snippet.enabled) continue;
    if (!matchesCommonInstructionTarget(snippet, input.provider)) continue;
    if (input.isSubagent && !snippet.inheritInSubagents) continue;

    const inlineContent = snippet.content.trim();
    const fileContent =
      snippet.filePath !== undefined
        ? (yield* readSnippetFile(snippet.filePath, input)).trim()
        : "";
    const combined = [inlineContent, fileContent].filter((part) => part.length > 0).join("\n\n");
    if (combined.length === 0) continue;

    const entry: CommonInstructionEntry = { name: snippet.name, content: combined };
    allEntries.push(entry);
    if (snippet.inheritInSubagents) {
      subagentEntries.push(entry);
    }
  }

  return buildResolvedCommonInstructions({ allEntries, subagentEntries });
});
