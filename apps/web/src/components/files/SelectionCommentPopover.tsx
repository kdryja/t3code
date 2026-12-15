import {
  COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS,
  COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { MessageCircleIcon, QuoteIcon } from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { type ComposerThreadTarget, useComposerDraftStore } from "~/composerDraftStore";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { useOwnerWindow } from "~/lib/ownerWindow";
import {
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
} from "~/lib/selectionActions";
import { isMacPlatform } from "~/lib/utils";
import { MARKDOWN_CHROME_SELECTOR, mathWrapperOf } from "~/markdown-clipboard";
import { buildExcerptReviewComment } from "~/reviewCommentContext";
import { textDirection } from "~/textDirection";

import { Button } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { nextFileCommentId } from "./fileCommentAnnotations";
import {
  type FileSelectionPlacement,
  resolveVisibleSelectionPlacement,
} from "./FileSelectionToolbar";

const CONTROL_SELECTOR = "button, input, textarea, select, [role=button], [contenteditable]";
const EXCLUDED_SELECTOR = `${CONTROL_SELECTOR}, ${MARKDOWN_CHROME_SELECTOR}, [hidden], [aria-hidden=true], script, style, template, noscript, svg`;
const BLOCK_SELECTOR =
  "address, article, aside, blockquote, dd, div, dl, dt, figcaption, figure, footer, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, table, td, th, tr, ul";

function excludedAncestor(node: Node): Element | null {
  const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
  return element?.closest(EXCLUDED_SELECTOR) ?? null;
}

function isUnselectableText(text: Text): boolean {
  const element = mathWrapperOf(text.parentElement) ?? text.parentElement;
  if (element?.closest(MARKDOWN_CHROME_SELECTOR)) return true;
  const view = element?.ownerDocument?.defaultView;
  return !!element && !!view && view.getComputedStyle(element).userSelect === "none";
}

function extractSelectionText(container: HTMLElement, range: Range): string {
  const parts: string[] = [];
  let pendingBreak = false;

  const append = (value: string) => {
    if (value.length === 0) return;
    if (pendingBreak && parts.length > 0) {
      parts.push("\n");
    }
    pendingBreak = false;
    parts.push(value);
  };

  const visit = (node: Node) => {
    if (!range.intersectsNode(node)) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node as Text;
      if (text.length === 0 || isUnselectableText(text)) return;
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : text.length;
      if (start < end) {
        append(text.data.slice(start, end));
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as Element;
    if (element.matches(EXCLUDED_SELECTOR)) return;
    const block = element.matches(BLOCK_SELECTOR);
    if (block || element.tagName === "BR") pendingBreak = true;
    if (element.matches("[data-markdown-math]")) {
      append(element.getAttribute("data-markdown-copy")?.trim() ?? "");
    } else {
      for (const child of element.childNodes) {
        visit(child);
      }
    }
    if (block) pendingBreak = true;
  };

  visit(container);
  return parts.join("").trim();
}

export interface CapturedMarkdownSelection {
  readonly text: string;
  readonly placement: FileSelectionPlacement;
}

export function captureMarkdownSelection(
  container: HTMLElement,
  selection: Selection | null,
): CapturedMarkdownSelection | null {
  if (selection === null || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  if (
    range.collapsed ||
    !container.contains(range.startContainer) ||
    !container.contains(range.endContainer) ||
    excludedAncestor(range.startContainer) !== null ||
    excludedAncestor(range.endContainer) !== null
  ) {
    return null;
  }
  const text = extractSelectionText(container, range);
  if (text.length === 0) return null;
  const bounds = container.getBoundingClientRect();
  const placement = resolveVisibleSelectionPlacement(bounds, Array.from(range.getClientRects()));
  if (!placement) return null;
  return { text, placement };
}

function fileBasename(filePath: string): string {
  return filePath.split(/[\\/]/).at(-1) || filePath;
}

function applyFixedViewportPosition(element: HTMLElement, x: number, y: number): void {
  element.style.left = "0px";
  element.style.top = "0px";
  const origin = element.getBoundingClientRect();
  element.style.left = `${x - origin.left}px`;
  element.style.top = `${y - origin.top}px`;
}

function resolvePopoverPortalTarget(
  container: HTMLElement | null | undefined,
  portalContainer: HTMLElement | null | undefined,
  fallbackBody: HTMLElement,
): HTMLElement {
  const dialogPopup = container?.closest<HTMLElement>('[data-slot="dialog-popup"]');
  return dialogPopup ?? portalContainer ?? fallbackBody;
}

export function FloatingSelectionCommentPopover({
  placement,
  filePath,
  rangeLabel,
  excerpt,
  portalTarget,
  onSave,
  onSaveAndSend,
  onCancel,
}: {
  readonly placement: FileSelectionPlacement;
  readonly filePath: string;
  readonly rangeLabel?: string | undefined;
  readonly excerpt: string;
  readonly portalTarget?: HTMLElement | null | undefined;
  readonly onSave: (comment: string) => void;
  readonly onSaveAndSend?: ((comment: string) => void) | undefined;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const [comment, setComment] = useState("");
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const commentTooLong = comment.length > COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS;
  const saveShortcut = "↵";
  const sendShortcut = isMacPlatform(navigator.platform) ? "⌘↵" : "Ctrl+↵";
  const canSend = onSaveAndSend !== undefined && !commentTooLong;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the comment field and places the floating popover beside the selection before paint
  useLayoutEffect(() => {
    const popover = popoverRef.current;
    if (!popover) return;
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    const maxWidth = Math.min(
      360,
      resolveSelectionToolbarMaxWidth({ bounds: placement.bounds, viewport }),
    );
    popover.style.left = "0px";
    popover.style.width = `${Math.max(240, maxWidth)}px`;
    const position = resolveSelectionToolbarPosition({
      ...placement,
      size: { width: popover.offsetWidth, height: popover.offsetHeight },
      viewport,
    });
    applyFixedViewportPosition(popover, position.x, position.y);
  }, [placement, view]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the textarea on mount so the user can type immediately
  useLayoutEffect(() => {
    textareaRef.current?.focus({ preventScroll: true });
  }, []);

  const handleOutsidePointerDown = useEffectEvent((event: PointerEvent) => {
    const popover = popoverRef.current;
    if (!popover) return;
    if (popover.contains(event.target as Node)) return;
    if (comment.trim().length === 0) {
      onCancel();
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes an empty comment popover when the user clicks outside
  useEffect(() => {
    view.document.addEventListener("pointerdown", handleOutsidePointerDown, true);
    return () => {
      view.document.removeEventListener("pointerdown", handleOutsidePointerDown, true);
    };
  }, [view]);

  const submitSave = () => {
    if (commentTooLong) return;
    onSave(comment);
  };

  const submitAndSend = () => {
    if (commentTooLong) return;
    (onSaveAndSend ?? onSave)(comment);
  };

  const previewText = excerpt.replace(/\s+/g, " ").trim();

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={gt`Comment on selection`}
      data-artifact-comment-popover=""
      className="fixed z-[60] rounded-xl border border-border bg-popover p-2.5 text-popover-foreground shadow-xl"
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
          event.preventDefault();
          onCancel();
        }
      }}
    >
      <div className="mb-2 rounded-md border border-border/70 bg-muted/40 px-2 py-1.5">
        <div className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
          <span className="truncate font-mono">{fileBasename(filePath)}</span>
          {rangeLabel ? <span className="shrink-0 opacity-75">· {rangeLabel}</span> : null}
        </div>
        {previewText.length > 0 ? (
          <p
            className="mt-0.5 line-clamp-2 text-xs text-foreground/85"
            dir={textDirection(previewText)}
          >
            {previewText}
          </p>
        ) : null}
      </div>
      <textarea
        ref={textareaRef}
        aria-label={gt`Comment on selected text`}
        aria-invalid={commentTooLong || undefined}
        placeholder={gt`Add a comment...`}
        rows={2}
        dir={textDirection(comment)}
        className="field-sizing-content block max-h-40 min-h-16 w-full resize-none rounded-md bg-transparent px-1 py-1 text-sm outline-none placeholder:text-muted-foreground"
        value={comment}
        onChange={(event) => setComment(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.altKey &&
            !event.nativeEvent.isComposing &&
            event.keyCode !== 229
          ) {
            event.preventDefault();
            if (event.metaKey || event.ctrlKey) {
              submitAndSend();
            } else {
              submitSave();
            }
          }
        }}
      />
      {commentTooLong ? (
        <p role="status" className="pt-1 text-xs text-destructive">
          <T>
            Comments can contain up to{" "}
            <Var>{COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS.toLocaleString(locale)}</Var> characters.
          </T>
        </p>
      ) : null}
      <div className="mt-2 flex items-center justify-end gap-1.5">
        <Button variant="ghost-muted" size="xs" tabIndex={-1} onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <SharedTooltipTrigger
          disabled={commentTooLong}
          label={gt`Save to composer (${{ shortcut: saveShortcut }})`}
          render={<Button size="xs" disabled={commentTooLong} onClick={submitSave} />}
        >
          {commentTooLong ? (
            gt`Shorten comment`
          ) : (
            <>
              {gt({ context: "verb, saves the comment" })`Save`}
              {canSend ? (
                <span aria-hidden="true" className="hidden text-primary-foreground/70 sm:inline">
                  {saveShortcut}
                </span>
              ) : null}
            </>
          )}
        </SharedTooltipTrigger>
        {canSend ? (
          <SharedTooltipTrigger
            label={gt`Save and send (${{ shortcut: sendShortcut }})`}
            render={
              <Button
                variant="outline"
                size="xs"
                disabled={commentTooLong}
                onClick={submitAndSend}
              />
            }
          >
            {gt({ context: "verb, saves the comment and sends the message" })`Send`}
            <span aria-hidden="true" className="hidden text-muted-foreground sm:inline">
              {sendShortcut}
            </span>
          </SharedTooltipTrigger>
        ) : null}
      </div>
    </div>,
    portalTarget ?? portalContainer ?? view.document.body,
  );
}

export function MarkdownSelectionCommentToolbar({
  container,
  filePath,
  rawContents,
  composerDraftTarget,
  disabled = false,
  resetKey,
  onAfterSend,
}: {
  readonly container: HTMLElement | null;
  readonly filePath: string;
  readonly rawContents?: string | undefined;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly disabled?: boolean;
  readonly resetKey?: string | number;
  readonly onAfterSend?: (() => void) | undefined;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const submitComposerDraft = useComposerDraftStore((store) => store.submitComposerDraft);

  const [activeSelection, setActiveSelection] = useState<{
    readonly container: HTMLElement;
    readonly resetKey: string | number | undefined;
    readonly value: CapturedMarkdownSelection;
  } | null>(null);
  const [commentTarget, setCommentTarget] = useState<CapturedMarkdownSelection | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);

  const isStale =
    activeSelection !== null &&
    (disabled ||
      container === null ||
      activeSelection.container !== container ||
      activeSelection.resetKey !== resetKey);
  if (isStale) {
    setActiveSelection(null);
  }
  const selection = isStale || commentTarget !== null ? null : (activeSelection?.value ?? null);

  const readSelection = useEffectEvent(() => {
    if (!container) return null;
    return captureMarkdownSelection(container, view.getSelection());
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the floating toolbar DOM node and places it beside the selection before paint
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    toolbar.style.left = "0px";
    toolbar.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: selection.placement.bounds, viewport })}px`;
    const position = resolveSelectionToolbarPosition({
      ...selection.placement,
      size: { width: toolbar.offsetWidth, height: toolbar.offsetHeight },
      viewport,
    });
    applyFixedViewportPosition(toolbar, position.x, position.y);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes pointer, scroll, keyboard, and selection events on the rendered Markdown container
  useEffect(() => {
    if (!container || disabled || commentTarget !== null) return;
    const clear = () => setActiveSelection(null);
    const update = () => {
      const next = readSelection();
      setActiveSelection(next ? { container, resetKey, value: next } : null);
    };
    const actions = observeSelectionActions({
      element: container,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;
    view.document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      view.document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [commentTarget, container, disabled, resetKey, view]);

  const commitComment = (
    captured: CapturedMarkdownSelection,
    commentText: string,
    send: boolean,
  ) => {
    const record = buildExcerptReviewComment({
      id: nextFileCommentId(),
      filePath,
      selectedText: captured.text,
      text: commentText,
      contents: rawContents,
    });
    addReviewComment(composerDraftTarget, record);
    view.getSelection()?.removeAllRanges();
    setCommentTarget(null);
    setActiveSelection(null);
    if (send) {
      submitComposerDraft(composerDraftTarget);
      onAfterSend?.();
    }
  };

  if (commentTarget !== null) {
    const previewComment = buildExcerptReviewComment({
      id: "preview",
      filePath,
      selectedText: commentTarget.text,
      text: "",
      contents: rawContents,
    });
    return (
      <FloatingSelectionCommentPopover
        placement={commentTarget.placement}
        filePath={filePath}
        rangeLabel={previewComment.rangeLabel}
        excerpt={commentTarget.text}
        portalTarget={resolvePopoverPortalTarget(container, portalContainer, view.document.body)}
        onCancel={() => setCommentTarget(null)}
        onSave={(text) => commitComment(commentTarget, text, false)}
        onSaveAndSend={(text) => commitComment(commentTarget, text, true)}
      />
    );
  }

  if (!selection || disabled) return null;

  const tooLong = selection.text.length > COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS;

  const dismiss = () => {
    actionsRef.current?.cancel();
    setActiveSelection(null);
  };

  const handleQuote = () => {
    if (tooLong) return;
    const current = readSelection() ?? selection;
    dismiss();
    commitComment(current, "", false);
  };

  const handleComment = () => {
    if (tooLong) return;
    const current = readSelection() ?? selection;
    dismiss();
    setCommentTarget(current);
  };

  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={gt`Selection actions`}
      data-markdown-selection-toolbar=""
      className="fixed z-[60] flex flex-wrap gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
      onPointerDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={tooLong}
        aria-label={tooLong ? gt`Selection is too long to quote` : gt`Quote selection in composer`}
        onClick={handleQuote}
      >
        <QuoteIcon aria-hidden="true" />
        {tooLong
          ? gt`Shorten selection`
          : gt({ context: "verb, quotes selected text into the prompt" })`Quote`}
      </Button>
      {!tooLong ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label={gt`Comment on selection`}
          onClick={handleComment}
        >
          <MessageCircleIcon aria-hidden="true" />
          {gt({ context: "verb, adds a comment on selected text" })`Comment`}
        </Button>
      ) : null}
    </div>,
    resolvePopoverPortalTarget(container, portalContainer, view.document.body),
  );
}
