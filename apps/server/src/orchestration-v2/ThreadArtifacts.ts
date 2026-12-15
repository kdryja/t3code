import {
  ThreadArtifactsError,
  type IsoDateTime,
  type ThreadArtifact,
  type ThreadArtifactKind,
  type ThreadId,
  type ThreadsListArtifactsResult,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";

const MAX_ARTIFACTS = 50;
const MAX_MARKDOWN_HEAD_BYTES = 64 * 1024;
const MAX_TITLE_LENGTH = 120;
const MAX_SUMMARY_LENGTH = 220;

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".avif"]);
const HTML_EXTENSIONS = new Set([".html", ".htm"]);
const MEDIA_EXTENSIONS = new Set([
  ".pdf",
  ".mp4",
  ".webm",
  ".mov",
  ".mp3",
  ".wav",
  ".m4a",
  ".epub",
]);
const MARKDOWN_EXTENSIONS = new Set([".md", ".mdx"]);

const IGNORED_PATH_SEGMENTS = new Set([
  "node_modules",
  ".git",
  ".system_generated",
  ".user_uploaded",
  "scratch",
]);

const IGNORED_FILENAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "agents.md",
  "claude.md",
]);

const AntigravityArtifactMetadataSchema = Schema.Struct({
  summary: Schema.optional(Schema.NullOr(Schema.String)),
  updatedAt: Schema.optional(Schema.NullOr(Schema.String)),
  userFacing: Schema.optional(Schema.NullOr(Schema.Boolean)),
  requestFeedback: Schema.optional(Schema.NullOr(Schema.Boolean)),
});
const decodeAntigravityMetadata = Schema.decodeEffect(
  Schema.fromJsonString(AntigravityArtifactMetadataSchema),
);

function normalizeSlashes(value: string): string {
  return value.replaceAll("\\", "/");
}

function fileExtensionLower(filePath: string): string {
  const normalized = normalizeSlashes(filePath);
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot).toLowerCase();
}

function fileBaseName(filePath: string): string {
  const normalized = normalizeSlashes(filePath).replace(/\/+$/, "");
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

function hasIgnoredSegment(filePath: string): boolean {
  const segments = normalizeSlashes(filePath).split("/").filter(Boolean);
  for (const segment of segments) {
    if (IGNORED_PATH_SEGMENTS.has(segment.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function isPlanPath(filePath: string): boolean {
  const normalized = normalizeSlashes(filePath).toLowerCase();
  return (
    MARKDOWN_EXTENSIONS.has(fileExtensionLower(normalized)) &&
    (normalized.includes("/.claude/plans/") || normalized.includes("/plans/"))
  );
}

export function classifyCuratedArtifactPath(
  filePath: string,
): { readonly kind: ThreadArtifactKind; readonly priority: number } | null {
  const normalized = normalizeSlashes(filePath).trim();
  if (normalized.length === 0) return null;
  if (hasIgnoredSegment(normalized)) return null;

  const baseLower = fileBaseName(normalized).toLowerCase();
  if (
    baseLower.length === 0 ||
    baseLower.startsWith(".") ||
    baseLower.endsWith(".metadata.json") ||
    IGNORED_FILENAMES.has(baseLower)
  ) {
    return null;
  }

  if (isPlanPath(normalized)) {
    return { kind: "plan", priority: 2 };
  }

  const ext = fileExtensionLower(normalized);
  if (HTML_EXTENSIONS.has(ext)) {
    return { kind: "html", priority: 3 };
  }
  if (IMAGE_EXTENSIONS.has(ext)) {
    return { kind: "image", priority: 3 };
  }
  if (MEDIA_EXTENSIONS.has(ext)) {
    return { kind: "media", priority: 3 };
  }
  if (MARKDOWN_EXTENSIONS.has(ext)) {
    return { kind: "document", priority: 4 };
  }
  return null;
}

function classifyAntigravityBrainKind(filePath: string): ThreadArtifactKind {
  const ext = fileExtensionLower(filePath);
  if (MARKDOWN_EXTENSIONS.has(ext)) return "artifact";
  if (HTML_EXTENSIONS.has(ext)) return "html";
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (MEDIA_EXTENSIONS.has(ext)) return "media";
  return "document";
}

function truncate(value: string, maxLength: number): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, maxLength - 1).trimEnd()}…`;
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_~]+/g, "")
    .trim();
}

export function extractMarkdownHeadingAndSummary(
  markdown: string,
  fallbackTitle: string,
): { readonly title: string; readonly summary: string | null } {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let index = 0;

  // Skip YAML frontmatter if present.
  if (lines[0]?.trim() === "---") {
    index = 1;
    while (index < lines.length && lines[index]?.trim() !== "---") {
      index += 1;
    }
    if (index < lines.length) {
      index += 1;
    }
  }

  let title: string | null = null;
  let summary: string | null = null;
  let inCodeFence = false;

  for (; index < lines.length; index += 1) {
    const raw = lines[index] ?? "";
    const trimmed = raw.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || trimmed.length === 0) continue;

    const headingMatch = /^#{1,2}\s+(.+)$/.exec(trimmed);
    if (headingMatch?.[1]) {
      if (title === null) {
        const cleaned = stripInlineMarkdown(headingMatch[1].replace(/\s+#+\s*$/, ""));
        if (cleaned.length > 0) {
          title = truncate(cleaned, MAX_TITLE_LENGTH);
        }
      }
      continue;
    }

    if (
      summary === null &&
      !trimmed.startsWith("#") &&
      !trimmed.startsWith("> [!") &&
      !/^[-*_]{3,}$/.test(trimmed) &&
      !trimmed.startsWith("|")
    ) {
      const cleaned = stripInlineMarkdown(trimmed.replace(/^[-*+]\s+|^>\s+/, ""));
      if (cleaned.length > 0) {
        summary = truncate(cleaned, MAX_SUMMARY_LENGTH);
      }
    }

    if (title !== null && summary !== null) break;
  }

  return {
    title: title ?? truncate(fallbackTitle, MAX_TITLE_LENGTH),
    summary,
  };
}

function formatFriendlyFilenameTitle(filePath: string): string {
  const base = fileBaseName(filePath);
  const ext = fileExtensionLower(base);
  if (MARKDOWN_EXTENSIONS.has(ext) && base.length > ext.length) {
    const stem = base.slice(0, -ext.length);
    const spaced = stem.replace(/[_-]+/g, " ").trim();
    if (spaced.length > 0) {
      return truncate(spaced, MAX_TITLE_LENGTH);
    }
  }
  return truncate(base || "Artifact", MAX_TITLE_LENGTH);
}

export function formatArtifactDisplayPath(input: {
  readonly absPath: string;
  readonly workspaceRoot: string | null;
  readonly brainRoot?: string | null;
}): string {
  const absNorm = normalizeSlashes(input.absPath);
  if (input.brainRoot) {
    const brainNorm = normalizeSlashes(input.brainRoot).replace(/\/+$/, "");
    if (absNorm.startsWith(`${brainNorm}/`)) {
      return `brain/${absNorm.slice(brainNorm.length + 1)}`;
    }
  }
  if (input.workspaceRoot) {
    const wsNorm = normalizeSlashes(input.workspaceRoot).replace(/\/+$/, "");
    if (absNorm.startsWith(`${wsNorm}/`)) {
      return absNorm.slice(wsNorm.length + 1);
    }
  }
  const claudePlansIdx = absNorm.indexOf("/.claude/plans/");
  if (claudePlansIdx >= 0) {
    return absNorm.slice(claudePlansIdx + 1);
  }
  const segments = absNorm.split("/").filter(Boolean);
  if (segments.length <= 2) return absNorm;
  return `…/${segments.slice(-2).join("/")}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectPathStringsFromRecord(
  value: unknown,
  keys: ReadonlyArray<string>,
  target: Set<string>,
): void {
  if (!isPlainRecord(value)) return;
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      target.add(candidate.trim());
    }
  }
}

const ABSOLUTE_MEDIA_PATH_PATTERN =
  /(?:^|[\s(`"'])((\/[^\s`"'<>|]+?\.(?:png|jpe?g|webp|gif|svg|html?|pdf|md|mdx)))(?=$|[\s)`"',.;:!?])/gi;

export function extractToolArtifactPaths(
  toolName: string | null,
  input: unknown,
  output: unknown,
): ReadonlyArray<string> {
  const lowerTool = (toolName ?? "").toLowerCase();
  const candidates = new Set<string>();

  if (
    lowerTool.includes("html_preview") ||
    lowerTool.includes("html_render") ||
    lowerTool.includes("write_file") ||
    lowerTool.includes("edit_file")
  ) {
    const pathKeys = ["path", "Path", "filePath", "file_path", "htmlPath", "outputPath"];
    collectPathStringsFromRecord(input, pathKeys, candidates);
    collectPathStringsFromRecord(output, pathKeys, candidates);
  }

  if (
    lowerTool.includes("image") ||
    lowerTool.includes("html_preview") ||
    lowerTool.includes("html_render")
  ) {
    const textSources: string[] = [];
    if (typeof output === "string") {
      textSources.push(output);
    } else if (isPlainRecord(output)) {
      for (const key of ["path", "filePath", "outputPath", "text", "result", "message"]) {
        const val = output[key];
        if (typeof val === "string") textSources.push(val);
      }
      if (Array.isArray(output.paths)) {
        for (const item of output.paths) {
          if (typeof item === "string" && item.trim().length > 0) {
            candidates.add(item.trim());
          }
        }
      }
    }
    for (const text of textSources) {
      for (const match of text.matchAll(ABSOLUTE_MEDIA_PATH_PATTERN)) {
        const matchedPath = match[1]?.trim();
        if (matchedPath) candidates.add(matchedPath);
      }
    }
  }

  return [...candidates];
}

function toIsoDateTime(value: string | Date | DateTime.Utc | null | undefined): IsoDateTime | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const parsed = DateTime.make(value);
    return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : null;
  }
  if (value instanceof Date) {
    const parsed = DateTime.make(value);
    return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : null;
  }
  return DateTime.formatIso(value);
}

function isoSortMillis(iso: IsoDateTime | null): number {
  if (iso === null) return 0;
  const parsed = DateTime.make(iso);
  return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : 0;
}

function isSafeNativeSessionSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\")
  );
}

interface RankedArtifact {
  readonly artifact: ThreadArtifact;
  readonly priority: number;
  readonly sortMillis: number;
}

const readMarkdownHead = Effect.fn("ThreadArtifacts.readMarkdownHead")(function* (
  filePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(filePath).pipe(Effect.orElseSucceed(() => null));
  if (bytes === null) return null;
  const slice =
    bytes.byteLength > MAX_MARKDOWN_HEAD_BYTES ? bytes.subarray(0, MAX_MARKDOWN_HEAD_BYTES) : bytes;
  return new TextDecoder("utf-8", { fatal: false }).decode(slice);
});

export const collectThreadArtifacts = Effect.fn("ThreadArtifacts.collect")(function* (input: {
  readonly threadId: ThreadId;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly workspaceRoot: string | null;
  readonly stateDir: string;
  readonly isServerInternalPath?: (filePath: string) => Effect.Effect<boolean>;
}): Effect.fn.Return<
  ThreadsListArtifactsResult,
  ThreadArtifactsError,
  FileSystem.FileSystem | Path.Path | Digest.Digest
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;

  const byCanonicalPath = new Map<string, RankedArtifact>();
  const nonFileArtifacts: RankedArtifact[] = [];

  const upsertFileArtifact = (canonicalPath: string, entry: RankedArtifact) => {
    const existing = byCanonicalPath.get(canonicalPath);
    if (!existing) {
      byCanonicalPath.set(canonicalPath, entry);
      return;
    }
    // Prefer higher-priority source (lower number: antigravity_brain=1 < plan=2 < tool=3 < doc=4),
    // or fresher updatedAt when priority ties.
    if (
      entry.priority < existing.priority ||
      (entry.priority === existing.priority && entry.sortMillis > existing.sortMillis)
    ) {
      byCanonicalPath.set(canonicalPath, {
        ...entry,
        artifact: {
          ...entry.artifact,
          summary: entry.artifact.summary ?? existing.artifact.summary,
        },
      });
    }
  };

  // 1. Antigravity native brain artifacts (<profileDir>/antigravity-acp/brain/<nativeId>/*).
  const seenBrainDirs = new Set<string>();
  for (const providerThread of input.projection.providerThreads) {
    if (providerThread.driver !== "antigravity") continue;
    const nativeId = providerThread.nativeThreadRef?.nativeId?.trim();
    if (!nativeId || !isSafeNativeSessionSegment(nativeId)) continue;

    const dirs = yield* resolveAntigravityInstanceDirectories(
      input.stateDir,
      providerThread.providerInstanceId,
    ).pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(Path.Path, path),
      Effect.orElseSucceed(() => null),
    );
    if (dirs === null) continue;

    const brainDir = path.join(dirs.profile, "antigravity-acp", "brain", nativeId);
    if (seenBrainDirs.has(brainDir)) continue;
    seenBrainDirs.add(brainDir);

    const entries = yield* fs.readDirectory(brainDir).pipe(Effect.orElseSucceed(() => null));
    if (entries === null) continue;

    for (const entryName of entries) {
      if (
        entryName.startsWith(".") ||
        entryName === "scratch" ||
        entryName.startsWith("task-") ||
        entryName.endsWith(".metadata.json")
      ) {
        continue;
      }
      const absPath = path.join(brainDir, entryName);
      const stat = yield* fs.stat(absPath).pipe(Effect.orElseSucceed(() => null));
      if (stat === null || stat.type !== "File") continue;

      const metaPath = `${absPath}.metadata.json`;
      const metadata = yield* fs.readFileString(metaPath).pipe(
        Effect.flatMap(decodeAntigravityMetadata),
        Effect.orElseSucceed(() => null),
      );
      if (metadata?.userFacing === false) continue;

      const kind = classifyAntigravityBrainKind(absPath);
      let title = formatFriendlyFilenameTitle(absPath);
      let summary = metadata?.summary?.trim()
        ? truncate(metadata.summary, MAX_SUMMARY_LENGTH)
        : null;

      if (MARKDOWN_EXTENSIONS.has(fileExtensionLower(absPath))) {
        const md = yield* readMarkdownHead(absPath);
        if (md !== null) {
          const parsed = extractMarkdownHeadingAndSummary(md, title);
          title = parsed.title;
          summary ??= parsed.summary;
        }
      }

      const updatedAt =
        toIsoDateTime(metadata?.updatedAt) ??
        toIsoDateTime(Option.getOrUndefined(stat.mtime)) ??
        toIsoDateTime(providerThread.updatedAt);
      const canonical = path.resolve(absPath);
      const byteLength = Number(stat.size);

      upsertFileArtifact(canonical, {
        priority: 1,
        sortMillis: isoSortMillis(updatedAt),
        artifact: {
          id: `brain:${canonical}`,
          title,
          kind,
          source: "antigravity_brain",
          path: canonical,
          displayPath: formatArtifactDisplayPath({
            absPath: canonical,
            workspaceRoot: input.workspaceRoot,
            brainRoot: brainDir,
          }),
          summary,
          ...(Number.isSafeInteger(byteLength) && byteLength >= 0 ? { byteLength } : {}),
          updatedAt,
        },
      });
    }
  }

  // 2. Proposed plans from orchestrationV2 projection (Claude, Codex, Antigravity).
  const planUpdatedAtByRunId = new Map<string, IsoDateTime>();
  for (const item of input.projection.turnItems) {
    if (item.type === "proposed_plan" && item.runId !== null) {
      const iso = toIsoDateTime(item.updatedAt);
      if (iso !== null) {
        planUpdatedAtByRunId.set(String(item.runId), iso);
      }
    }
  }

  for (const plan of input.projection.plans) {
    if (plan.kind !== "proposed_plan") continue;
    const markdown = plan.markdown.trim();
    if (markdown.length === 0) continue;
    const parsed = extractMarkdownHeadingAndSummary(markdown, "Implementation plan");
    const updatedAt =
      (plan.runId !== null ? planUpdatedAtByRunId.get(String(plan.runId)) : undefined) ??
      toIsoDateTime(input.projection.thread.updatedAt);
    const priority = plan.status === "active" || plan.status === "draft" ? 1 : 2;
    nonFileArtifacts.push({
      priority,
      sortMillis: isoSortMillis(updatedAt),
      artifact: {
        id: `plan:${plan.id}`,
        title: parsed.title,
        kind: "plan",
        source: "proposed_plan",
        path: null,
        displayPath: null,
        summary: parsed.summary,
        markdown: plan.markdown,
        planId: plan.id,
        planStatus: plan.status,
        updatedAt,
      },
    });
  }

  // 3. Curated produced files & tool visuals from thread turn items.
  const isServerInternal = input.isServerInternalPath ?? (() => Effect.succeed(false));
  const candidateFiles = new Map<
    string,
    {
      readonly source: "file_change" | "tool_output";
      readonly updatedAt: IsoDateTime | null;
      readonly kind: ThreadArtifactKind;
      readonly priority: number;
    }
  >();

  const registerCandidatePath = (
    rawPath: string,
    source: "file_change" | "tool_output",
    updatedAt: IsoDateTime | null,
  ) => {
    const trimmed = rawPath.trim();
    if (trimmed.length === 0) return;
    const resolved = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : input.workspaceRoot !== null
        ? path.resolve(input.workspaceRoot, trimmed)
        : null;
    if (resolved === null) return;

    const classified = classifyCuratedArtifactPath(resolved);
    if (classified === null) return;

    const existing = candidateFiles.get(resolved);
    const nextPriority =
      source === "tool_output" ? Math.min(classified.priority, 3) : classified.priority;
    if (
      !existing ||
      nextPriority < existing.priority ||
      isoSortMillis(updatedAt) > isoSortMillis(existing.updatedAt)
    ) {
      candidateFiles.set(resolved, {
        source,
        updatedAt: updatedAt ?? existing?.updatedAt ?? null,
        kind: classified.kind,
        priority: nextPriority,
      });
    }
  };

  for (const item of input.projection.turnItems) {
    const itemUpdatedAt = toIsoDateTime(item.updatedAt);
    if (item.type === "file_change") {
      registerCandidatePath(item.fileName, "file_change", itemUpdatedAt);
      if (item.changes) {
        for (const change of item.changes) {
          if (change.path) {
            registerCandidatePath(change.path, "file_change", itemUpdatedAt);
          }
        }
      }
      continue;
    }
    if (item.type === "dynamic_tool") {
      if (item.viewedImagePath) {
        registerCandidatePath(item.viewedImagePath, "tool_output", itemUpdatedAt);
      }
      for (const extracted of extractToolArtifactPaths(item.toolName, item.input, item.output)) {
        registerCandidatePath(extracted, "tool_output", itemUpdatedAt);
      }
    }
  }

  for (const [canonical, candidate] of candidateFiles) {
    if (byCanonicalPath.has(canonical)) continue;
    const blocked = yield* isServerInternal(canonical).pipe(Effect.orElseSucceed(() => true));
    if (blocked) continue;
    const stat = yield* fs.stat(canonical).pipe(Effect.orElseSucceed(() => null));
    if (stat === null || stat.type !== "File") continue;

    let title = formatFriendlyFilenameTitle(canonical);
    let summary: string | null = null;
    if (MARKDOWN_EXTENSIONS.has(fileExtensionLower(canonical))) {
      const md = yield* readMarkdownHead(canonical);
      if (md !== null) {
        const parsed = extractMarkdownHeadingAndSummary(md, title);
        title = parsed.title;
        summary = parsed.summary;
      }
    }

    const updatedAt = toIsoDateTime(Option.getOrUndefined(stat.mtime)) ?? candidate.updatedAt;
    const byteLength = Number(stat.size);

    upsertFileArtifact(canonical, {
      priority: candidate.priority,
      sortMillis: isoSortMillis(updatedAt),
      artifact: {
        id: `${candidate.source}:${canonical}`,
        title,
        kind: candidate.kind,
        source: candidate.source,
        path: canonical,
        displayPath: formatArtifactDisplayPath({
          absPath: canonical,
          workspaceRoot: input.workspaceRoot,
        }),
        summary,
        ...(Number.isSafeInteger(byteLength) && byteLength >= 0 ? { byteLength } : {}),
        updatedAt,
      },
    });
  }

  const combined = [...byCanonicalPath.values(), ...nonFileArtifacts];
  combined.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.sortMillis !== b.sortMillis) return b.sortMillis - a.sortMillis;
    return a.artifact.title.localeCompare(b.artifact.title);
  });

  return {
    threadId: input.threadId,
    artifacts: combined.slice(0, MAX_ARTIFACTS).map((entry) => entry.artifact),
  };
});

export function makeThreadArtifactsError(
  threadId: ThreadId,
  message: string,
  cause?: unknown,
): ThreadArtifactsError {
  return new ThreadArtifactsError({ threadId, message, cause });
}
