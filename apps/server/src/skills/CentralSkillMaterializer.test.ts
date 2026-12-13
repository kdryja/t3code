import { describe, expect, it } from "@effect/vitest";
import { NodeFileSystem, NodePath } from "@effect/platform-node";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { resolveCentralSkills } from "./CentralSkillMaterializer.ts";

const NodeTestLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

describe("CentralSkillMaterializer", () => {
  it.effect(
    "materializes inline and folder skills, respects targets, and builds Claude plugin dir",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-central-skills-" });
        const stateDir = path.join(rootDir, "state");
        const folderSkillDir = path.join(rootDir, "folder-skill");
        yield* fileSystem.makeDirectory(folderSkillDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(folderSkillDir, "SKILL.md"),
          `---
name: homelab-ops
description: Manage homelab docker stack
---

Always check docker ps before restarting.
`,
        );

        const projectId = ProjectId.make("project-1");
        const settings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          centralSkills: {
            "global-skill": {
              enabled: true,
              description: "Shared inline skill",
              content: "Follow the shared checklist.",
              targets: [],
            },
            "homelab-ops": {
              enabled: true,
              description: "",
              content: "",
              directoryPath: folderSkillDir,
              targets: [{ type: "driver", driver: ProviderDriverKind.make("claudeAgent") }],
            },
            "hermes-only": {
              enabled: true,
              description: "Hermes prompt helper",
              content: "Use Hermes workflow.",
              targets: [{ type: "instance", instanceId: ProviderInstanceId.make("hermes-agent") }],
            },
          },
          projectSettingsOverrides: {
            [projectId]: {
              centralSkills: {
                "project-skill": {
                  enabled: true,
                  description: "Project-specific skill",
                  content: "Run project scripts.",
                  targets: [],
                },
              },
            },
          },
        };

        const claudeBundle = yield* resolveCentralSkills({
          settings,
          projectId,
          cwd: rootDir,
          provider: {
            driver: ProviderDriverKind.make("claudeAgent"),
            instanceId: ProviderInstanceId.make("claudeAgent"),
          },
          stateDir,
          fileSystem,
          path,
          materializeClaudePlugin: true,
        });

        expect(claudeBundle).toBeDefined();
        expect(claudeBundle?.skills.map((skill) => skill.name)).toEqual([
          "global-skill",
          "homelab-ops",
          "project-skill",
        ]);
        expect(claudeBundle?.skills.find((s) => s.name === "homelab-ops")?.description).toBe(
          "Manage homelab docker stack",
        );
        expect(claudeBundle?.claudePluginDir).toBeDefined();
        const pluginManifestExists = yield* fileSystem.exists(
          path.join(claudeBundle!.claudePluginDir!, ".claude-plugin", "plugin.json"),
        );
        expect(pluginManifestExists).toBe(true);
        const linkedSkillExists = yield* fileSystem.exists(
          path.join(claudeBundle!.claudePluginDir!, "skills", "global-skill", "SKILL.md"),
        );
        expect(linkedSkillExists).toBe(true);

        const materializedInline = yield* fileSystem.readFileString(
          path.join(stateDir, "central-skills", "global-skill", "SKILL.md"),
        );
        expect(materializedInline).toContain("name: global-skill");
        expect(materializedInline).toContain("Follow the shared checklist.");

        const hermesBundle = yield* resolveCentralSkills({
          settings,
          projectId,
          cwd: rootDir,
          provider: {
            driver: ProviderDriverKind.make("acpRegistry"),
            instanceId: ProviderInstanceId.make("hermes-agent"),
          },
          stateDir,
          fileSystem,
          path,
          threadOverrides: {
            skills: {
              "global-skill": false,
            },
          },
        });

        expect(hermesBundle?.skills.map((skill) => skill.name)).toEqual([
          "hermes-only",
          "project-skill",
        ]);
        expect(hermesBundle?.claudePluginDir).toBeUndefined();
        expect(hermesBundle?.catalogText).toContain("<central_skills>");
        expect(hermesBundle?.catalogText).toContain("hermes-only");
      }).pipe(Effect.provide(NodeTestLayer)),
  );
});
