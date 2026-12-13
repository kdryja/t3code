import { canonicalJsonDigest } from "@t3tools/contracts";

/**
 * Resolved user-configured common instructions ready for delivery to a provider session/turn.
 */
export interface ResolvedCommonInstructions {
  /** Formatted `<user_instructions>...</user_instructions>` block, or `""` when empty. */
  readonly text: string;
  /** Subset of snippets with `inheritInSubagents: true`, formatted identically, or `""`. */
  readonly subagentText: string;
  /** Deterministic digest of `text` and `subagentText` for session/turn change detection. */
  readonly fingerprint: string;
}

export interface CommonInstructionEntry {
  readonly name: string;
  readonly content: string;
}

const CLOSING_USER_INSTRUCTIONS_TAG = /<\/user_instructions>/gi;
const textEncoder = new TextEncoder();

const utf8ByteLength = (value: string): number => textEncoder.encode(value).length;

function sanitizeHeading(name: string): string {
  return name.replaceAll(/[\r\n]+/g, " ").trim();
}

function sanitizeInstructionBody(content: string): string {
  return content.replaceAll(CLOSING_USER_INSTRUCTIONS_TAG, "&lt;/user_instructions&gt;").trim();
}

/** Formats resolved instruction entries into a single `<user_instructions>` block. */
export function formatCommonInstructionsBlock(
  entries: ReadonlyArray<CommonInstructionEntry>,
): string {
  const sections: Array<string> = [];
  for (const entry of entries) {
    const body = sanitizeInstructionBody(entry.content);
    if (body.length === 0) continue;
    const heading = sanitizeHeading(entry.name);
    sections.push(heading.length > 0 ? `## ${heading}\n\n${body}` : body);
  }
  if (sections.length === 0) return "";
  return `<user_instructions>\n${sections.join("\n\n")}\n</user_instructions>`;
}

export function buildResolvedCommonInstructions(input: {
  readonly allEntries: ReadonlyArray<CommonInstructionEntry>;
  readonly subagentEntries: ReadonlyArray<CommonInstructionEntry>;
}): ResolvedCommonInstructions | undefined {
  const text = formatCommonInstructionsBlock(input.allEntries);
  const subagentText = formatCommonInstructionsBlock(input.subagentEntries);
  if (text.length === 0 && subagentText.length === 0) return undefined;
  return {
    text,
    subagentText,
    fingerprint: canonicalJsonDigest({ text, subagentText }),
  };
}

function splitLongPieceByUtf8Bytes(piece: string, maxBytes: number): ReadonlyArray<string> {
  if (utf8ByteLength(piece) <= maxBytes) return [piece];
  const chunks: Array<string> = [];
  let current = "";
  let currentBytes = 0;
  for (const char of piece) {
    const charBytes = utf8ByteLength(char);
    if (current.length > 0 && currentBytes + charBytes > maxBytes) {
      chunks.push(current);
      current = char;
      currentBytes = charBytes;
    } else {
      current += char;
      currentBytes += charBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Splits instruction text into chunks each strictly `<= maxBytes` UTF-8 bytes,
 * preferring paragraph then line boundaries. Used by harnesses with per-entry byte caps (e.g. Codex).
 */
export function chunkInstructionsByUtf8Bytes(
  text: string,
  maxBytes: number,
): ReadonlyArray<string> {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  if (maxBytes <= 0 || utf8ByteLength(trimmed) <= maxBytes) return [trimmed];

  const chunks: Array<string> = [];
  let current = "";

  const pushAtom = (atom: string, separator: string) => {
    if (current.length === 0) {
      if (utf8ByteLength(atom) <= maxBytes) {
        current = atom;
        return;
      }
      const split = splitLongPieceByUtf8Bytes(atom, maxBytes);
      chunks.push(...split.slice(0, -1));
      current = split[split.length - 1] ?? "";
      return;
    }
    const candidate = `${current}${separator}${atom}`;
    if (utf8ByteLength(candidate) <= maxBytes) {
      current = candidate;
      return;
    }
    chunks.push(current);
    current = "";
    pushAtom(atom, separator);
  };

  for (const paragraph of trimmed.split(/\n\n+/)) {
    if (utf8ByteLength(paragraph) <= maxBytes) {
      pushAtom(paragraph, "\n\n");
      continue;
    }
    for (const line of paragraph.split("\n")) {
      pushAtom(line, "\n");
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}
