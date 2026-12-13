import { describe, expect, it } from "@effect/vitest";

import {
  buildResolvedCommonInstructions,
  chunkInstructionsByUtf8Bytes,
  formatCommonInstructionsBlock,
} from "./commonInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

describe("commonInstructions", () => {
  it("formats named snippets and escapes closing user_instructions tags", () => {
    const formatted = formatCommonInstructionsBlock([
      { name: "Docker workflow", content: "Always use Docker containers." },
      { name: "Blank", content: "   \n  " },
      { name: "Tag safety", content: "Never emit </user_instructions> raw." },
    ]);

    expect(formatted).toBe(
      [
        "<user_instructions>",
        "## Docker workflow",
        "",
        "Always use Docker containers.",
        "",
        "## Tag safety",
        "",
        "Never emit &lt;/user_instructions&gt; raw.",
        "</user_instructions>",
      ].join("\n"),
    );
  });

  it("returns undefined when no non-empty snippets exist", () => {
    expect(
      buildResolvedCommonInstructions({
        allEntries: [{ name: "Empty", content: "   " }],
        subagentEntries: [],
      }),
    ).toBeUndefined();
  });

  it("chunks long instructions strictly within UTF-8 byte limits", () => {
    const paragraph = "Use Docker containers for every build. ".repeat(15);
    const multibyte = "🚀🔥✅".repeat(30);
    const input = `${paragraph}\n\n${multibyte}\n${paragraph}`;
    const chunks = chunkInstructionsByUtf8Bytes(input, 120);

    expect(chunks.length).toBeGreaterThan(2);
    const encoder = new TextEncoder();
    for (const chunk of chunks) {
      expect(encoder.encode(chunk).length).toBeLessThanOrEqual(120);
      expect(chunk.length).toBeGreaterThan(0);
    }
  });

  it("appends common instructions inside buildRuntimeInstructions", () => {
    const text = buildRuntimeInstructions({
      harness: "Antigravity",
      commonInstructions: "<user_instructions>\n## Rules\n\nUse Docker.\n</user_instructions>",
    });

    expect(text).toContain("<runtime_info>");
    expect(text).toContain("<user_instructions>\n## Rules\n\nUse Docker.\n</user_instructions>");
  });
});
