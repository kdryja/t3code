import { describe, expect, it } from "vite-plus/test";

import { locateExcerptLines } from "./reviewCommentFormat.ts";

describe("locateExcerptLines", () => {
  it("locates verbatim single-line and multi-line selections", () => {
    const source = ["# Plan", "", "First paragraph line.", "Second paragraph line.", "Third."].join(
      "\n",
    );
    expect(locateExcerptLines(source, "Second paragraph line.")).toEqual({
      startLine: 4,
      endLine: 4,
    });
    expect(locateExcerptLines(source, "First paragraph line.\nSecond paragraph line.")).toEqual({
      startLine: 3,
      endLine: 4,
    });
  });

  it("locates rendered Markdown selections across headings, bold, links, and lists", () => {
    const source = [
      "## Architecture",
      "",
      "- [x] Use **shared** `review-comment` chips from [docs](https://example.com).",
      "- Keep `snake_case_name` untouched.",
      "",
      "> Remember to preserve existing drafts.",
    ].join("\n");

    expect(
      locateExcerptLines(
        source,
        "Use shared review-comment chips from docs.\nKeep snake_case_name untouched.",
      ),
    ).toEqual({
      startLine: 3,
      endLine: 4,
    });

    expect(locateExcerptLines(source, "Architecture\nUse shared review-comment chips")).toEqual({
      startLine: 1,
      endLine: 3,
    });

    expect(locateExcerptLines(source, "Remember to preserve existing drafts.")).toEqual({
      startLine: 6,
      endLine: 6,
    });
  });

  it("returns null for empty or unmatched selections", () => {
    expect(locateExcerptLines("# Hello\nWorld", "   ")).toBeNull();
    expect(locateExcerptLines("# Hello\nWorld", "Not present anywhere")).toBeNull();
  });
});
