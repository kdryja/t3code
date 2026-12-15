import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadArtifact, ThreadId } from "@t3tools/contracts";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import {
  ChevronDownIcon,
  FileTextIcon,
  FilmIcon,
  GlobeIcon,
  ImageIcon,
  LayersIcon,
  ListChecksIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { ComposerThreadTarget } from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { environmentThreadDetails } from "../../state/threads";
import ChatMarkdown from "../ChatMarkdown";
import { MarkdownSelectionCommentToolbar } from "../files/SelectionCommentPopover";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";

const DEFAULT_VISIBLE_COUNT = 5;

function ArtifactKindIcon({ kind }: { readonly kind: ThreadArtifact["kind"] }) {
  switch (kind) {
    case "artifact":
      return <LayersIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />;
    case "plan":
      return <ListChecksIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />;
    case "html":
      return <GlobeIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />;
    case "image":
      return <ImageIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />;
    case "media":
      return <FilmIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />;
    case "document":
      return <FileTextIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />;
  }
}

const ARTIFACT_KIND_LABEL = {
  artifact: msg({ context: "thread artifact badge" })`Artifact`,
  plan: msg({ context: "thread artifact badge" })`Plan`,
  html: msg({ context: "thread artifact badge" })`HTML`,
  image: msg({ context: "thread artifact badge" })`Image`,
  media: msg({ context: "thread artifact badge" })`Media`,
  document: msg({ context: "thread artifact badge" })`Doc`,
} satisfies Record<ThreadArtifact["kind"], string | Msg>;

function artifactBadgeMessage(artifact: ThreadArtifact): string | Msg {
  if (artifact.source === "antigravity_brain") return ARTIFACT_KIND_LABEL.artifact;
  return ARTIFACT_KIND_LABEL[artifact.kind];
}

function inlineArtifactFilePath(artifact: ThreadArtifact): string {
  if (artifact.path !== null) return artifact.path;
  const slug = artifact.title
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, " ");
  if (slug.length === 0) return "plan.md";
  return slug.toLowerCase().endsWith(".md") ? slug : `${slug}.md`;
}

export function ThreadDetailsArtifacts(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly cwd: string | null;
  readonly compact: boolean;
}) {
  return (
    <TooltipProvider>
      <ThreadDetailsArtifactsInner key={`${props.environmentId}:${props.threadId}`} {...props} />
    </TooltipProvider>
  );
}

function ThreadDetailsArtifactsInner({
  environmentId,
  threadId,
  composerDraftTarget,
  cwd,
  compact,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly cwd: string | null;
  readonly compact: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const threadRef = { environmentId, threadId };
  const query = useEnvironmentQuery(
    filesystemEnvironment.threadArtifacts({
      environmentId,
      input: { threadId },
    }),
  );
  const sequence = useAtomValue(environmentThreadDetails.sequenceAtom(threadRef));
  const lastSequenceRef = useRef<number | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [previewArtifact, setPreviewArtifact] = useState<ThreadArtifact | null>(null);
  const [planMarkdownContainer, setPlanMarkdownContainer] = useState<HTMLDivElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes thread artifacts when the thread stream advances
  useEffect(() => {
    if (lastSequenceRef.current === null) {
      lastSequenceRef.current = sequence;
      return;
    }
    if (lastSequenceRef.current === sequence) return;
    lastSequenceRef.current = sequence;
    const timer = setTimeout(() => {
      query.refresh();
    }, 600);
    return () => clearTimeout(timer);
  }, [sequence, query]);

  const artifacts = query.data?.artifacts ?? [];
  if (artifacts.length === 0) return null;

  const openArtifact = (artifact: ThreadArtifact) => {
    if (artifact.path !== null) {
      useRightPanelStore.getState().openFile(threadRef, artifact.path);
      return;
    }
    if (artifact.markdown !== undefined) {
      setPreviewArtifact(artifact);
    }
  };

  const count = (
    <span className="text-2xs font-medium text-muted-foreground tabular-nums">
      {artifacts.length}
    </span>
  );

  const planDialog = (
    <Dialog
      open={previewArtifact !== null}
      onOpenChange={(open) => {
        if (!open) setPreviewArtifact(null);
      }}
    >
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{previewArtifact?.title ?? gt`Artifact`}</DialogTitle>
          {previewArtifact?.summary ? (
            <DialogDescription>{previewArtifact.summary}</DialogDescription>
          ) : null}
        </DialogHeader>
        <DialogPanel>
          {previewArtifact?.markdown ? (
            <div ref={setPlanMarkdownContainer}>
              <ChatMarkdown
                text={previewArtifact.markdown}
                cwd={cwd ?? undefined}
                threadRef={threadRef}
                environmentId={environmentId}
              />
              <MarkdownSelectionCommentToolbar
                container={planMarkdownContainer}
                filePath={inlineArtifactFilePath(previewArtifact)}
                rawContents={previewArtifact.markdown}
                composerDraftTarget={composerDraftTarget}
                resetKey={previewArtifact.id}
                onAfterSend={() => setPreviewArtifact(null)}
              />
            </div>
          ) : null}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );

  if (compact) {
    const lead = artifacts[0];
    if (!lead) return null;
    return (
      <>
        <ThreadDetailsSection
          headingId="thread-details-artifacts-heading"
          title={gt`Artifacts`}
          showHeading={false}
          data-thread-details-compact-rows
        >
          <ThreadDetailsControl
            size="xs"
            variant="ghost"
            part="row"
            panel
            onClick={() => openArtifact(lead)}
          >
            <ArtifactKindIcon kind={lead.kind} />
            <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
              {lead.title}
            </span>
            {count}
          </ThreadDetailsControl>
        </ThreadDetailsSection>
        {planDialog}
      </>
    );
  }

  const hasOverflow = artifacts.length > DEFAULT_VISIBLE_COUNT;
  const shown = expanded || !hasOverflow ? artifacts : artifacts.slice(0, DEFAULT_VISIBLE_COUNT);

  return (
    <>
      <ThreadDetailsSection
        headingId="thread-details-artifacts-heading"
        title={gt`Artifacts`}
        actions={
          <div className="flex items-center gap-0.5">
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Refresh artifacts`}
              onClick={query.refresh}
            >
              <RefreshCwIcon aria-hidden className="size-3" />
            </Button>
            {hasOverflow ? (
              <Button
                variant="ghost-muted"
                size="micro"
                aria-expanded={expanded}
                aria-label={
                  expanded
                    ? gt`Collapse artifacts`
                    : gt`Show all ${{ count: artifacts.length }} artifacts`
                }
                onClick={() => setExpanded((value) => !value)}
              >
                {count}
                <ChevronDownIcon
                  aria-hidden
                  className={cn("size-3 shrink-0 transition-transform", !expanded && "-rotate-90")}
                />
              </Button>
            ) : (
              <span className="px-1">{count}</span>
            )}
          </div>
        }
      >
        <ul data-thread-details-artifacts-list className="flex flex-col gap-0.5">
          {shown.map((artifact) => {
            const tooltipLines = [artifact.displayPath, artifact.summary].filter(
              (line): line is string => Boolean(line && line.trim().length > 0),
            );
            const row = (
              <ThreadDetailsControl
                size="xs"
                variant="ghost"
                part="row"
                panel
                onClick={() => openArtifact(artifact)}
              >
                <ArtifactKindIcon kind={artifact.kind} />
                <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                  {artifact.title}
                </span>
                <span className="shrink-0 text-3xs text-muted-foreground/70">
                  {m(artifactBadgeMessage(artifact))}
                </span>
              </ThreadDetailsControl>
            );
            return (
              <li key={artifact.id}>
                {tooltipLines.length > 0 ? (
                  <Tooltip>
                    <TooltipTrigger render={row} />
                    <TooltipPopup side="left" className="max-w-72">
                      <div className="flex flex-col gap-1">
                        {artifact.displayPath ? (
                          <div className="font-mono text-3xs text-muted-foreground">
                            {artifact.displayPath}
                          </div>
                        ) : null}
                        {artifact.summary ? (
                          <div className="text-xs leading-snug">{artifact.summary}</div>
                        ) : null}
                      </div>
                    </TooltipPopup>
                  </Tooltip>
                ) : (
                  row
                )}
              </li>
            );
          })}
        </ul>
      </ThreadDetailsSection>
      {planDialog}
    </>
  );
}
