import {
  canonicalJsonDigest,
  matchesCommonInstructionTarget,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import {
  ensureSkillFrontmatter,
  formatCentralSkillsCatalog,
  parseSkillFrontmatter,
  type ResolvedCentralSkill,
  type ResolvedCentralSkillBundle,
} from "@t3tools/provider-core/server/centralSkills";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { applyThreadToolOverrides, isSkillDisabled } from "@t3tools/shared/agentTools";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

const MAX_SKILL_FILE_BYTES = 128 * 1024;
const CLAUDE_PLUGIN_MANIFEST = JSON.stringify(
  {
    name: "t3code-central-skills",
    description: "Centrally managed T3 Code skills",
    version: "1.0.0",
  },
  null,
  2,
);

export interface ResolveCentralSkillsInput {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly threadOverrides?: ThreadToolOverrides | undefined;
  readonly cwd: string | null;
  readonly provider: {
    readonly driver: ProviderDriverKind;
    readonly instanceId: ProviderInstanceId;
  };
  readonly stateDir?: string | undefined;
  readonly fileSystem?: FileSystem.FileSystem | undefined;
  readonly path?: Path.Path | undefined;
  readonly homeDirectory?: string | undefined;
  /** True for Claude sessions so a local `.claude-plugin` bundle is materialized. */
  readonly materializeClaudePlugin?: boolean | undefined;
}

const resolveDirectoryPath = (
  rawPath: string,
  input: Pick<ResolveCentralSkillsInput, "cwd" | "path" | "homeDirectory">,
): string | undefined => {
  const { path } = input;
  if (path === undefined) return undefined;
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return undefined;
  const expanded =
    input.homeDirectory !== undefined && input.homeDirectory.length > 0
      ? expandHomePath(trimmed, input.homeDirectory)
      : trimmed;
  if (expanded.startsWith("~")) return undefined;
  if (path.isAbsolute(expanded)) return expanded;
  if (input.cwd !== null && input.cwd.length > 0) {
    return path.resolve(input.cwd, expanded);
  }
  return undefined;
};

const writeFileIfChanged = Effect.fn("CentralSkillMaterializer.writeFileIfChanged")(function* (
  fileSystem: FileSystem.FileSystem,
  filePath: string,
  contents: string,
) {
  const existing = yield* fileSystem
    .readFileString(filePath)
    .pipe(Effect.orElseSucceed(() => undefined));
  if (existing === contents) return;
  yield* fileSystem.writeFileString(filePath, contents);
});

const materializeClaudePluginDirectory = Effect.fn(
  "CentralSkillMaterializer.materializeClaudePluginDirectory",
)(function* (input: {
  readonly skills: ReadonlyArray<ResolvedCentralSkill>;
  readonly stateDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  if (input.skills.length === 0) return undefined;
  const digest = canonicalJsonDigest(
    input.skills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      skillDir: skill.skillDir,
      skillFilePath: skill.skillFilePath,
      body: skill.body,
    })),
  );

  const pluginRoot = input.path.join(input.stateDir, "runtime-skills", digest);
  const manifestDir = input.path.join(pluginRoot, ".claude-plugin");
  const skillsRoot = input.path.join(pluginRoot, "skills");

  yield* input.fileSystem.makeDirectory(manifestDir, { recursive: true });
  yield* input.fileSystem.makeDirectory(skillsRoot, { recursive: true });
  yield* writeFileIfChanged(
    input.fileSystem,
    input.path.join(manifestDir, "plugin.json"),
    `${CLAUDE_PLUGIN_MANIFEST}\n`,
  );

  for (const skill of input.skills) {
    const targetLink = input.path.join(skillsRoot, skill.name);
    const exists = yield* input.fileSystem
      .exists(targetLink)
      .pipe(Effect.orElseSucceed(() => false));
    if (exists) continue;
    const symlinkResult = yield* input.fileSystem.symlink(skill.skillDir, targetLink).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!symlinkResult) {
      yield* input.fileSystem.makeDirectory(targetLink, { recursive: true });
      const rawSkill = yield* input.fileSystem
        .readFileString(skill.skillFilePath)
        .pipe(Effect.orElseSucceed(() => ""));
      if (rawSkill.length > 0) {
        yield* writeFileIfChanged(
          input.fileSystem,
          input.path.join(targetLink, "SKILL.md"),
          rawSkill,
        );
      }
    }
  }

  return pluginRoot;
});

/**
 * Resolves centrally managed skills for a thread/project/provider, materializes inline skills
 * under `<stateDir>/central-skills/<name>/SKILL.md`, and optionally generates a local Claude
 * plugin directory under `<stateDir>/runtime-skills/<hash>/`.
 */
export const resolveCentralSkills = Effect.fn("resolveCentralSkills")(function* (
  input: ResolveCentralSkillsInput,
): Effect.fn.Return<ResolvedCentralSkillBundle | undefined> {
  const projectSettings = resolveProjectSettings(input.settings, input.projectId).settings;
  const effective = applyThreadToolOverrides(projectSettings, input.threadOverrides);
  const entries = Object.entries(effective.centralSkills);
  if (entries.length === 0) return undefined;

  const { fileSystem, path } = input;
  const resolvedSkills: Array<ResolvedCentralSkill> = [];

  for (const [name, config] of entries.toSorted(([a], [b]) => a.localeCompare(b))) {
    if (!config.enabled) continue;
    if (isSkillDisabled(effective.disabledSkills, name)) continue;
    if (!matchesCommonInstructionTarget(config, input.provider)) continue;

    if (config.directoryPath !== undefined && config.directoryPath.trim().length > 0) {
      if (fileSystem === undefined || path === undefined) continue;
      const skillDir = resolveDirectoryPath(config.directoryPath, input);
      if (skillDir === undefined) continue;
      const skillFilePath = path.join(skillDir, "SKILL.md");
      const stat = yield* fileSystem
        .stat(skillFilePath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (stat?.type !== "File" || Number(stat.size) > MAX_SKILL_FILE_BYTES) continue;
      const rawContent = yield* fileSystem
        .readFileString(skillFilePath)
        .pipe(Effect.orElseSucceed(() => ""));
      if (rawContent.trim().length === 0) continue;
      const parsed = parseSkillFrontmatter(rawContent);
      const description = config.description.trim() || parsed.description || "";
      resolvedSkills.push({
        name,
        description,
        skillDir,
        skillFilePath,
        body: parsed.body,
      });
      continue;
    }

    const rawInline = config.content.trim();
    if (rawInline.length === 0) continue;
    const parsed = parseSkillFrontmatter(rawInline);
    const description = config.description.trim() || parsed.description || "";
    const normalizedFile = ensureSkillFrontmatter({
      name,
      description,
      content: rawInline,
    });

    let skillDir = `t3://central-skills/${name}`;
    let skillFilePath = `t3://central-skills/${name}/SKILL.md`;

    if (
      fileSystem !== undefined &&
      path !== undefined &&
      input.stateDir !== undefined &&
      input.stateDir.length > 0
    ) {
      skillDir = path.join(input.stateDir, "central-skills", name);
      skillFilePath = path.join(skillDir, "SKILL.md");
      const written = yield* fileSystem.makeDirectory(skillDir, { recursive: true }).pipe(
        Effect.andThen(writeFileIfChanged(fileSystem, skillFilePath, normalizedFile)),
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!written) continue;
    }

    resolvedSkills.push({
      name,
      description,
      skillDir,
      skillFilePath,
      body: parsed.body,
    });
  }

  if (resolvedSkills.length === 0) return undefined;

  let claudePluginDir: string | undefined;
  if (
    input.materializeClaudePlugin === true &&
    fileSystem !== undefined &&
    path !== undefined &&
    input.stateDir !== undefined &&
    input.stateDir.length > 0
  ) {
    claudePluginDir = yield* materializeClaudePluginDirectory({
      skills: resolvedSkills,
      stateDir: input.stateDir,
      fileSystem,
      path,
    }).pipe(Effect.orElseSucceed(() => undefined));
  }

  const catalogText = formatCentralSkillsCatalog(resolvedSkills);
  const fingerprint = canonicalJsonDigest({
    skills: resolvedSkills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      skillFilePath: skill.skillFilePath,
      body: skill.body,
    })),
    claudePluginDir,
  });

  return {
    skills: resolvedSkills,
    claudePluginDir,
    catalogText,
    fingerprint,
  };
});
