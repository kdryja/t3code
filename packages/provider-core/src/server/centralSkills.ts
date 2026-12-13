import { canonicalJsonDigest } from "@t3tools/contracts";

import type { ResolvedCommonInstructions } from "./commonInstructions.ts";

/**
 * Shared helpers for centrally managed T3 Code skills: frontmatter normalization,
 * progressive-disclosure catalog formatting, `$skill-name` mention detection, and
 * combining central skill instructions with common instructions.
 */

export interface ResolvedCentralSkill {
  readonly name: string;
  readonly description: string;
  readonly skillDir: string;
  readonly skillFilePath: string;
  readonly body: string;
}

export interface ResolvedCentralSkillBundle {
  readonly skills: ReadonlyArray<ResolvedCentralSkill>;
  readonly claudePluginDir: string | undefined;
  readonly catalogText: string;
  readonly fingerprint: string;
}

const FRONTMATTER_REGEX = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const CLOSING_CENTRAL_SKILLS_TAG = /<\/central_skills>/gi;
const CLOSING_INVOKED_SKILLS_TAG = /<\/invoked_central_skills?>/gi;
const SKILL_MENTION_REGEX = /(?:^|[\s([{"'])(\$[a-zA-Z0-9][a-zA-Z0-9_-]*)(?=$|[\s.,;:!?)\]}"'])/g;

function sanitizeTagContent(value: string, closingTag: RegExp): string {
  return value.replaceAll(closingTag, (match) => match.replace("<", "&lt;").replace(">", "&gt;"));
}

function toSingleLine(value: string): string {
  return value.replaceAll(/[\r\n]+/g, " ").trim();
}

function yamlSingleLineQuote(value: string): string {
  const normalized = toSingleLine(value);
  return JSON.stringify(normalized);
}

/**
 * Extracts optional YAML frontmatter (`name`, `description`) and markdown body from a `SKILL.md` file.
 */
export function parseSkillFrontmatter(rawContent: string): {
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly body: string;
} {
  const match = FRONTMATTER_REGEX.exec(rawContent);
  if (match === null) {
    return { body: rawContent.trim() };
  }
  const frontmatter = match[1] ?? "";
  const body = rawContent.slice(match[0].length).trim();

  let name: string | undefined;
  let description: string | undefined;

  const lines = frontmatter.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const keyMatch = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line);
    if (keyMatch === null) continue;
    const key = keyMatch[1]?.toLowerCase();
    const rawValue = (keyMatch[2] ?? "").trim();

    let value = rawValue;
    if (rawValue === "|" || rawValue === ">" || rawValue === "|-" || rawValue === ">-") {
      const blockLines: Array<string> = [];
      while (index + 1 < lines.length) {
        const nextLine = lines[index + 1] ?? "";
        if (/^\s+/.test(nextLine) || nextLine.trim() === "") {
          blockLines.push(nextLine.trim());
          index += 1;
        } else {
          break;
        }
      }
      value = blockLines.filter((entry) => entry.length > 0).join(" ");
    } else if (
      (rawValue.startsWith('"') && rawValue.endsWith('"')) ||
      (rawValue.startsWith("'") && rawValue.endsWith("'"))
    ) {
      value = rawValue.slice(1, -1);
    }

    const trimmedValue = value.trim();
    if (trimmedValue.length === 0) continue;
    if (key === "name") {
      name = trimmedValue;
    } else if (key === "description") {
      description = trimmedValue;
    }
  }

  return {
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    body,
  };
}

/**
 * Ensures an inline managed skill has valid YAML frontmatter (`name` + `description`) so
 * native skill loaders (such as Claude plugin discovery) parse it reliably.
 */
export function ensureSkillFrontmatter(input: {
  readonly name: string;
  readonly description: string;
  readonly content: string;
}): string {
  const trimmed = input.content.trim();
  if (FRONTMATTER_REGEX.test(trimmed)) {
    return `${trimmed}\n`;
  }
  const description = input.description.trim() || `Central skill ${input.name}`;
  const header = [
    "---",
    `name: ${input.name}`,
    `description: ${yamlSingleLineQuote(description)}`,
    "---",
  ].join("\n");
  return trimmed.length > 0 ? `${header}\n\n${trimmed}\n` : `${header}\n`;
}

/**
 * Formats a concise progressive-disclosure catalog of centrally managed skills for
 * providers that discover skills via instructions and read `SKILL.md` on demand.
 */
export function formatCentralSkillsCatalog(skills: ReadonlyArray<ResolvedCentralSkill>): string {
  if (skills.length === 0) return "";
  const lines: Array<string> = [
    "<central_skills>",
    "The following centrally managed T3 Code skills are available across providers. If a skill applies to the user's request, read its SKILL.md file at the exact path below before proceeding (or follow any inline <invoked_central_skill> block already provided for this turn).",
  ];
  for (const skill of skills) {
    const description = sanitizeTagContent(
      toSingleLine(skill.description),
      CLOSING_CENTRAL_SKILLS_TAG,
    );
    const filePath = sanitizeTagContent(
      toSingleLine(skill.skillFilePath),
      CLOSING_CENTRAL_SKILLS_TAG,
    );
    lines.push(
      description.length > 0
        ? `- ${skill.name} (${filePath}): ${description}`
        : `- ${skill.name} (${filePath})`,
    );
  }
  lines.push("</central_skills>");
  return lines.join("\n");
}

/**
 * Finds central skills explicitly mentioned via `$skill-name` in the user's turn message.
 */
export function extractInvokedCentralSkills(
  promptText: string,
  skills: ReadonlyArray<ResolvedCentralSkill>,
): ReadonlyArray<ResolvedCentralSkill> {
  if (promptText.trim().length === 0 || skills.length === 0) return [];
  const byLowerName = new Map(skills.map((skill) => [skill.name.toLowerCase(), skill] as const));
  const invoked: Array<ResolvedCentralSkill> = [];
  const seen = new Set<string>();

  for (const match of promptText.matchAll(SKILL_MENTION_REGEX)) {
    const token = match[1];
    if (!token) continue;
    const normalized = token.slice(1).toLowerCase();
    if (seen.has(normalized)) continue;
    const skill = byLowerName.get(normalized);
    if (skill !== undefined) {
      seen.add(normalized);
      invoked.push(skill);
    }
  }
  return invoked;
}

/**
 * Formats explicitly invoked `$skill-name` skill bodies for inline injection on the current turn.
 */
export function formatInvokedCentralSkills(skills: ReadonlyArray<ResolvedCentralSkill>): string {
  if (skills.length === 0) return "";
  const blocks: Array<string> = [];
  for (const skill of skills) {
    const body = sanitizeTagContent(skill.body.trim(), CLOSING_INVOKED_SKILLS_TAG);
    if (body.length === 0) continue;
    const safePath = toSingleLine(skill.skillFilePath).replaceAll('"', "&quot;");
    blocks.push(
      `<invoked_central_skill name="${skill.name}" path="${safePath}">\n${body}\n</invoked_central_skill>`,
    );
  }
  if (blocks.length === 0) return "";
  return `<invoked_central_skills>\n${blocks.join("\n\n")}\n</invoked_central_skills>`;
}

/**
 * Appends central skill catalog / invoked skill text onto `ResolvedCommonInstructions`,
 * updating `text`, `subagentText` (catalog only), and `fingerprint`.
 */
export function mergeCommonInstructionsWithCentralSkills(input: {
  readonly commonInstructions: ResolvedCommonInstructions | undefined;
  readonly catalogText: string;
  readonly invokedText?: string | undefined;
}): ResolvedCommonInstructions | undefined {
  const catalog = input.catalogText.trim();
  const invoked = input.invokedText?.trim() ?? "";
  if (catalog.length === 0 && invoked.length === 0) {
    return input.commonInstructions;
  }
  const baseText = input.commonInstructions?.text.trim() ?? "";
  const baseSubagentText = input.commonInstructions?.subagentText.trim() ?? "";

  const text = [baseText, catalog, invoked].filter((part) => part.length > 0).join("\n\n");
  const subagentText = [baseSubagentText, catalog].filter((part) => part.length > 0).join("\n\n");
  if (text.length === 0 && subagentText.length === 0) return undefined;

  return {
    text,
    subagentText,
    fingerprint: canonicalJsonDigest({ text, subagentText }),
  };
}
