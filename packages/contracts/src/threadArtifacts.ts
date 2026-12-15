import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  PlanId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const ThreadArtifactKind = Schema.Literals([
  "artifact",
  "plan",
  "html",
  "image",
  "media",
  "document",
]);
export type ThreadArtifactKind = typeof ThreadArtifactKind.Type;

export const ThreadArtifactSource = Schema.Literals([
  "antigravity_brain",
  "proposed_plan",
  "file_change",
  "tool_output",
]);
export type ThreadArtifactSource = typeof ThreadArtifactSource.Type;

export const ThreadArtifactPlanStatus = Schema.Literals([
  "draft",
  "active",
  "completed",
  "superseded",
]);
export type ThreadArtifactPlanStatus = typeof ThreadArtifactPlanStatus.Type;

export const ThreadArtifact = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  kind: ThreadArtifactKind,
  source: ThreadArtifactSource,
  /** Absolute path on the environment host when backed by a file on disk. */
  path: Schema.NullOr(TrimmedNonEmptyString),
  /** Friendly workspace-relative or short display path when backed by a file. */
  displayPath: Schema.NullOr(TrimmedNonEmptyString),
  /** Optional summary (for example from Antigravity *.metadata.json or a plan excerpt). */
  summary: Schema.NullOr(Schema.String),
  /** Inline markdown body when the artifact is not backed by a file on disk (proposed_plan). */
  markdown: Schema.optionalKey(Schema.String),
  /** Associated plan id when source === "proposed_plan". */
  planId: Schema.optionalKey(PlanId),
  /** Associated plan status when source === "proposed_plan". */
  planStatus: Schema.optionalKey(ThreadArtifactPlanStatus),
  /** File size in bytes when known. */
  byteLength: Schema.optionalKey(NonNegativeInt),
  /** ISO-8601 UTC timestamp of latest update/creation. */
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type ThreadArtifact = typeof ThreadArtifact.Type;

export const ThreadsListArtifactsInput = Schema.Struct({
  threadId: ThreadId,
});
export type ThreadsListArtifactsInput = typeof ThreadsListArtifactsInput.Type;

export const ThreadsListArtifactsResult = Schema.Struct({
  threadId: ThreadId,
  artifacts: Schema.Array(ThreadArtifact),
});
export type ThreadsListArtifactsResult = typeof ThreadsListArtifactsResult.Type;

export class ThreadArtifactsError extends Schema.TaggedError<ThreadArtifactsError>()(
  "ThreadArtifactsError",
  {
    threadId: ThreadId,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
