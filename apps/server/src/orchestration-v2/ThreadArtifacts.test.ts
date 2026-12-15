import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import {
  classifyCuratedArtifactPath,
  collectThreadArtifacts,
  extractMarkdownHeadingAndSummary,
  extractToolArtifactPaths,
  formatArtifactDisplayPath,
} from "./ThreadArtifacts.ts";

const TestLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

function makeProjection(
  overrides: Partial<OrchestrationV2ThreadProjection> = {},
): OrchestrationV2ThreadProjection {
  const now = DateTime.makeUnsafe("2026-12-15T20:00:00.000Z");
  return {
    thread: {
      id: ThreadId.make("thread-1"),
      projectId: ProjectId.make("project-1"),
      title: "Test thread",
      createdAt: now,
      updatedAt: now,
      worktreePath: null,
    } as OrchestrationV2ThreadProjection["thread"],
    runs: [],
    nodes: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    attempts: [],
    turnItems: [],
    messages: [],
    pendingRequests: [],
    plans: [],
    checkpoints: [],
    subagents: [],
    handoffs: [],
    workflows: [],
    ...overrides,
  } as OrchestrationV2ThreadProjection;
}

describe("ThreadArtifacts helpers", () => {
  it("classifies curated artifact paths and ignores source code and noise", () => {
    expect(classifyCuratedArtifactPath("/home/t3/.claude/plans/my-plan.md")?.kind).toBe("plan");
    expect(classifyCuratedArtifactPath("/tmp/chart.html")?.kind).toBe("html");
    expect(classifyCuratedArtifactPath("/tmp/render.png")?.kind).toBe("image");
    expect(classifyCuratedArtifactPath("/tmp/report.pdf")?.kind).toBe("media");
    expect(classifyCuratedArtifactPath("/repo/docs/architecture.md")?.kind).toBe("document");

    expect(classifyCuratedArtifactPath("/repo/src/index.ts")).toBeNull();
    expect(classifyCuratedArtifactPath("/repo/package.json")).toBeNull();
    expect(classifyCuratedArtifactPath("/repo/AGENTS.md")).toBeNull();
    expect(classifyCuratedArtifactPath("/repo/node_modules/pkg/README.md")).toBeNull();
    expect(classifyCuratedArtifactPath("/brain/abc/foo.md.metadata.json")).toBeNull();
    expect(classifyCuratedArtifactPath("/brain/abc/.system_generated/log.md")).toBeNull();
  });

  it("extracts heading title and summary from markdown with frontmatter", () => {
    const md = [
      "---",
      "title: ignored",
      "---",
      "",
      "# Fork Plan",
      "",
      "Blueprint for adding **artifacts** to [Thread Details](file:///foo).",
      "",
      "## Next section",
    ].join("\n");
    expect(extractMarkdownHeadingAndSummary(md, "fallback")).toEqual({
      title: "Fork Plan",
      summary: "Blueprint for adding artifacts to Thread Details.",
    });
  });

  it("extracts paths from html_preview and image tool outputs", () => {
    expect(
      extractToolArtifactPaths("html_preview", { path: "/tmp/chart.html" }, undefined),
    ).toEqual(["/tmp/chart.html"]);
    expect(
      extractToolArtifactPaths("image-generator", {}, "Saved image to /tmp/out/hero.png."),
    ).toEqual(["/tmp/out/hero.png"]);
  });

  it("formats concise display paths for brain, workspace, and external files", () => {
    expect(
      formatArtifactDisplayPath({
        absPath: "/state/brain/conv-1/plan.md",
        workspaceRoot: "/repo",
        brainRoot: "/state/brain/conv-1",
      }),
    ).toBe("brain/plan.md");
    expect(
      formatArtifactDisplayPath({
        absPath: "/repo/docs/guide.md",
        workspaceRoot: "/repo",
      }),
    ).toBe("docs/guide.md");
    expect(
      formatArtifactDisplayPath({
        absPath: "/home/t3/.claude/plans/plan-a.md",
        workspaceRoot: "/repo",
      }),
    ).toBe(".claude/plans/plan-a.md");
  });
});

describe("collectThreadArtifacts", () => {
  it.effect(
    "collects Antigravity brain artifacts, proposed plans, and curated file changes with dedup",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-artifacts-test-" });
        const stateDir = path.join(tempRoot, "state");
        const workspaceRoot = path.join(tempRoot, "repo");
        yield* fs.makeDirectory(workspaceRoot, { recursive: true });

        const instanceId = ProviderInstanceId.make("antigravity-main");
        const nativeSessionId = "conv-1234";
        const agyDirs = yield* resolveAntigravityInstanceDirectories(stateDir, instanceId);
        const brainDir = path.join(agyDirs.profile, "antigravity-acp", "brain", nativeSessionId);
        yield* fs.makeDirectory(path.join(brainDir, "scratch"), { recursive: true });

        const brainPlan = path.join(brainDir, "fork_plan.md");
        yield* fs.writeFileString(brainPlan, "# Fork Blueprint\n\nDetailed plan.\n");
        yield* fs.writeFileString(
          `${brainPlan}.metadata.json`,
          JSON.stringify({
            summary: "Custom metadata summary",
            updatedAt: "2026-12-15T21:00:00.000Z",
            userFacing: true,
          }),
        );

        // Hidden non-user-facing artifact must be excluded.
        const hiddenArtifact = path.join(brainDir, "internal.md");
        yield* fs.writeFileString(hiddenArtifact, "# Hidden\n");
        yield* fs.writeFileString(
          `${hiddenArtifact}.metadata.json`,
          JSON.stringify({ userFacing: false }),
        );

        // Scratch files must be excluded.
        yield* fs.writeFileString(path.join(brainDir, "scratch", "tmp.md"), "# Scratch\n");

        // Workspace curated doc + source file (source file must be excluded).
        const docPath = path.join(workspaceRoot, "docs", "report.md");
        yield* fs.makeDirectory(path.dirname(docPath), { recursive: true });
        yield* fs.writeFileString(docPath, "# Perf Report\n\nLatency dropped by 40%.\n");
        const codePath = path.join(workspaceRoot, "src", "app.ts");
        yield* fs.makeDirectory(path.dirname(codePath), { recursive: true });
        yield* fs.writeFileString(codePath, "export const ok = true;\n");

        const now = DateTime.makeUnsafe("2026-12-15T20:30:00.000Z");
        const projection = makeProjection({
          providerThreads: [
            {
              id: ProviderThreadId.make("pt-1"),
              driver: ProviderDriverKind.make("antigravity"),
              providerInstanceId: instanceId,
              providerSessionId: null,
              appThreadId: ThreadId.make("thread-1"),
              ownerNodeId: null,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("antigravity"),
                nativeId: nativeSessionId,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              pendingBackgroundTasks: [],
              contextUsage: null,
              nativeMetadata: null,
              goal: null,
              createdAt: now,
              updatedAt: now,
            },
          ],
          plans: [
            {
              id: PlanId.make("plan-1"),
              threadId: ThreadId.make("thread-1"),
              runId: null,
              nodeId: NodeId.make("node-1"),
              status: "active",
              kind: "proposed_plan",
              markdown: "# Migration Plan\n\nStep-by-step migration guide.",
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make("item-1"),
              type: "file_change",
              fileName: brainPlan,
              updatedAt: now,
            } as OrchestrationV2ThreadProjection["turnItems"][number],
            {
              id: TurnItemId.make("item-2"),
              type: "file_change",
              fileName: "docs/report.md",
              updatedAt: now,
            } as OrchestrationV2ThreadProjection["turnItems"][number],
            {
              id: TurnItemId.make("item-3"),
              type: "file_change",
              fileName: "src/app.ts",
              updatedAt: now,
            } as OrchestrationV2ThreadProjection["turnItems"][number],
          ],
        });

        const result = yield* collectThreadArtifacts({
          threadId: ThreadId.make("thread-1"),
          projection,
          workspaceRoot,
          stateDir,
        });

        expect(
          result.artifacts.map((a) => ({ title: a.title, kind: a.kind, source: a.source })),
        ).toEqual([
          { title: "Fork Blueprint", kind: "artifact", source: "antigravity_brain" },
          { title: "Migration Plan", kind: "plan", source: "proposed_plan" },
          { title: "Perf Report", kind: "document", source: "file_change" },
        ]);
        expect(result.artifacts[0]?.summary).toBe("Custom metadata summary");
        expect(result.artifacts[0]?.displayPath).toBe("brain/fork_plan.md");
        expect(result.artifacts[1]?.markdown).toContain("Step-by-step migration guide.");
        expect(result.artifacts[2]?.displayPath).toBe("docs/report.md");
      }).pipe(Effect.provide(TestLayer)),
  );
});
