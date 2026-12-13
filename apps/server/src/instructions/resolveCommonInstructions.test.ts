import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { resolveCommonInstructions } from "./resolveCommonInstructions.ts";

const PROJECT_ID = ProjectId.make("project-1");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const ACP_DRIVER = ProviderDriverKind.make("acpRegistry");
const CLAUDE_INSTANCE = ProviderInstanceId.make("claudeAgent");
const HERMES_INSTANCE = ProviderInstanceId.make("acp-hermes");
const OTHER_ACP_INSTANCE = ProviderInstanceId.make("acp-other");

const NodeFsPathLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

describe("resolveCommonInstructions", () => {
  it.effect("filters by enabled flag, provider instance target, and subagent inheritance", () =>
    Effect.gen(function* () {
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        commonInstructions: [
          {
            id: "global-all",
            name: "Global rule",
            enabled: true,
            content: "Prefer Docker.",
            targets: [],
            inheritInSubagents: true,
          },
          {
            id: "hermes-only",
            name: "Hermes rule",
            enabled: true,
            content: "Hermes specific note.",
            targets: [{ type: "instance", instanceId: HERMES_INSTANCE }],
            inheritInSubagents: false,
          },
          {
            id: "disabled-rule",
            name: "Disabled",
            enabled: false,
            content: "Should not appear.",
            targets: [],
            inheritInSubagents: true,
          },
        ],
      };

      const forHermesRoot = yield* resolveCommonInstructions({
        settings,
        projectId: null,
        cwd: null,
        provider: { driver: ACP_DRIVER, instanceId: HERMES_INSTANCE },
        isSubagent: false,
      });
      expect(forHermesRoot?.text).toContain("Prefer Docker.");
      expect(forHermesRoot?.text).toContain("Hermes specific note.");
      expect(forHermesRoot?.text).not.toContain("Should not appear.");
      expect(forHermesRoot?.subagentText).toContain("Prefer Docker.");
      expect(forHermesRoot?.subagentText).not.toContain("Hermes specific note.");

      const forHermesSubagent = yield* resolveCommonInstructions({
        settings,
        projectId: null,
        cwd: null,
        provider: { driver: ACP_DRIVER, instanceId: HERMES_INSTANCE },
        isSubagent: true,
      });
      expect(forHermesSubagent?.text).toContain("Prefer Docker.");
      expect(forHermesSubagent?.text).not.toContain("Hermes specific note.");

      const forOtherAcp = yield* resolveCommonInstructions({
        settings,
        projectId: null,
        cwd: null,
        provider: { driver: ACP_DRIVER, instanceId: OTHER_ACP_INSTANCE },
        isSubagent: false,
      });
      expect(forOtherAcp?.text).toContain("Prefer Docker.");
      expect(forOtherAcp?.text).not.toContain("Hermes specific note.");
    }),
  );

  it.effect("applies project append, disabledSnippetIds, and replace overrides", () =>
    Effect.gen(function* () {
      const base: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        commonInstructions: [
          {
            id: "s1",
            name: "Global 1",
            enabled: true,
            content: "First global",
            targets: [],
            inheritInSubagents: true,
          },
          {
            id: "s2",
            name: "Global 2",
            enabled: true,
            content: "Second global",
            targets: [],
            inheritInSubagents: true,
          },
        ],
        projectSettingsOverrides: {
          [PROJECT_ID]: {
            commonInstructions: {
              mode: "append",
              disabledSnippetIds: ["s1"],
              snippets: [
                {
                  id: "p1",
                  name: "Project rule",
                  enabled: true,
                  content: "Only in project 1",
                  targets: [],
                  inheritInSubagents: true,
                },
              ],
            },
          },
        },
      };

      const appended = yield* resolveCommonInstructions({
        settings: base,
        projectId: PROJECT_ID,
        cwd: null,
        provider: { driver: CLAUDE_DRIVER, instanceId: CLAUDE_INSTANCE },
        isSubagent: false,
      });
      expect(appended?.text).not.toContain("First global");
      expect(appended?.text).toContain("Second global");
      expect(appended?.text).toContain("Only in project 1");

      const replacedSettings: ServerSettings = {
        ...base,
        projectSettingsOverrides: {
          [PROJECT_ID]: {
            commonInstructions: {
              mode: "replace",
              disabledSnippetIds: [],
              snippets: [
                {
                  id: "p-only",
                  name: "Exclusive",
                  enabled: true,
                  content: "Replaces global.",
                  targets: [],
                  inheritInSubagents: true,
                },
              ],
            },
          },
        },
      };

      const replaced = yield* resolveCommonInstructions({
        settings: replacedSettings,
        projectId: PROJECT_ID,
        cwd: null,
        provider: { driver: CLAUDE_DRIVER, instanceId: CLAUDE_INSTANCE },
        isSubagent: false,
      });
      expect(replaced?.text).toContain("Replaces global.");
      expect(replaced?.text).not.toContain("Second global");
    }),
  );

  it.effect("reads optional filePath relative to cwd and ignores missing files gracefully", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(dir, "CUSTOM.md"), "File-backed instruction.");
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        commonInstructions: [
          {
            id: "from-file",
            name: "From file",
            enabled: true,
            content: "",
            filePath: "CUSTOM.md",
            targets: [],
            inheritInSubagents: true,
          },
          {
            id: "missing-file",
            name: "Missing",
            enabled: true,
            content: "",
            filePath: "DOES_NOT_EXIST.md",
            targets: [],
            inheritInSubagents: true,
          },
        ],
      };
      const result = yield* resolveCommonInstructions({
        settings,
        projectId: null,
        cwd: dir,
        provider: { driver: CLAUDE_DRIVER, instanceId: CLAUDE_INSTANCE },
        isSubagent: false,
        fileSystem: fs,
        path,
        homeDirectory: dir,
      });

      expect(result?.text).toContain("File-backed instruction.");
      expect(result?.text).not.toContain("Missing");
    }).pipe(Effect.scoped, Effect.provide(NodeFsPathLayer)),
  );
});
