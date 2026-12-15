import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveProviderSkillsWithCentral } from "./resolveCentralProviderSkills";

const TEST_PROVIDER = {
  driver: "claudeAgent",
  instanceId: "claude-default",
  skills: [
    {
      name: "native-only",
      description: "Native skill",
      path: "/native/SKILL.md",
      enabled: true,
    },
  ],
  slashCommands: [],
  workspaceSnapshots: [],
} as unknown as ServerProvider;

describe("resolveProviderSkillsWithCentral", () => {
  it("merges enabled central skills matching the provider without duplicating native skills", () => {
    const serverSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      centralSkills: {
        "consolidate-memory": {
          enabled: true,
          description: "Trigger Hindsight memory consolidation",
          content: "",
          directoryPath: "/home/t3/.t3/userdata/central-skills/consolidate-memory",
          targets: [],
        },
        "native-only": {
          enabled: true,
          description: "Should not duplicate native",
          content: "Override",
          targets: [],
        },
        "codex-only": {
          enabled: true,
          description: "Only for Codex",
          content: "Codex instructions",
          targets: [{ type: "driver" as const, driver: ProviderDriverKind.make("codex") }],
        },
      },
    };

    const resolved = resolveProviderSkillsWithCentral({
      provider: TEST_PROVIDER,
      cwd: "/repo",
      serverSettings,
    });

    expect(resolved.map((skill) => skill.name)).toEqual(["native-only", "consolidate-memory"]);
    expect(resolved[1]?.description).toBe("Trigger Hindsight memory consolidation");
  });

  it("applies per-project central skill overrides", () => {
    const projectId = ProjectId.make("proj-1");
    const serverSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      centralSkills: {
        "consolidate-memory": {
          enabled: true,
          description: "Global skill",
          content: "body",
          targets: [],
        },
      },
      projectSettingsOverrides: {
        [projectId]: {
          centralSkills: {
            "consolidate-memory": {
              enabled: false,
            },
          },
        },
      },
    };

    const resolved = resolveProviderSkillsWithCentral({
      provider: TEST_PROVIDER,
      cwd: "/repo",
      serverSettings,
      projectId,
    });

    expect(resolved.map((skill) => skill.name)).toEqual(["native-only"]);
  });
});
