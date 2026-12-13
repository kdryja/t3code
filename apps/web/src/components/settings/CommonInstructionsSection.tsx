import {
  AuthSettingsWriteScope,
  matchesCommonInstructionTarget,
  mergeProjectCommonInstructions,
  type CommonInstructionSnippet,
  type CommonInstructionTarget,
  type CommonInstructionsMergeMode,
  type CommonInstructionsProjectOverride,
  type EnvironmentId,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  EyeIcon,
  FileTextIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { useId, useRef, useState } from "react";

import { formatEnvironmentQueryError } from "../../state/query";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

interface SnippetDraft {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly content: string;
  readonly filePath: string;
  readonly targets: ReadonlyArray<CommonInstructionTarget>;
  readonly inheritInSubagents: boolean;
}

type DialogMode =
  | { readonly kind: "add" }
  | { readonly kind: "edit"; readonly snippet: CommonInstructionSnippet };

function providerLabel(provider: ServerProvider): string {
  return provider.displayName ?? provider.instanceId;
}

function makeSnippetId(name: string, existingIds: ReadonlySet<string>): string {
  const base =
    name
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-+|-+$/g, "")
      .slice(0, 40) || "instruction";
  if (!existingIds.has(base)) return base;
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

function targetKey(target: CommonInstructionTarget): string {
  return target.type === "driver" ? `driver:${target.driver}` : `instance:${target.instanceId}`;
}

function targetLabel(
  target: CommonInstructionTarget,
  providers: ReadonlyArray<ServerProvider>,
): string {
  if (target.type === "instance") {
    const matched = providers.find((provider) => provider.instanceId === target.instanceId);
    return matched ? providerLabel(matched) : target.instanceId;
  }
  return target.driver;
}

function formatEffectivePreview(
  snippets: ReadonlyArray<CommonInstructionSnippet>,
  provider: ServerProvider | undefined,
  fileHint: (filePath: string) => string,
): string {
  const sections: Array<string> = [];
  for (const snippet of snippets) {
    if (!snippet.enabled) continue;
    if (
      provider !== undefined &&
      !matchesCommonInstructionTarget(snippet, {
        driver: provider.driver,
        instanceId: provider.instanceId,
      })
    ) {
      continue;
    }
    const parts = [
      snippet.content.trim(),
      snippet.filePath ? fileHint(snippet.filePath) : "",
    ].filter((part) => part.length > 0);
    if (parts.length === 0) continue;
    sections.push(`## ${snippet.name}\n\n${parts.join("\n\n")}`);
  }
  if (sections.length === 0) return "";
  return `<user_instructions>\n${sections.join("\n\n")}\n</user_instructions>`;
}

export function CommonInstructionsSection({
  environmentId,
  settings,
}: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { scope } = useSettingsScope();
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [dialogSession, setDialogSession] = useState<{
    readonly mode: DialogMode;
    readonly id: number;
  } | null>(null);
  const dialogCounter = useRef(0);
  const [showPreview, setShowPreview] = useState(false);
  const [previewInstanceId, setPreviewInstanceId] = useState<string>("all");

  const projectMembers =
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members.filter((member) => member.environmentId === environmentId)
      : [];
  const activeProjectId: ProjectId | null =
    projectMembers.length === 1 ? projectMembers[0]!.id : null;
  const isMultiProjectScope =
    (scope.kind === "project" || scope.kind === "checkout") && activeProjectId === null;

  const globalSnippets = settings?.commonInstructions ?? [];
  const projectOverride: CommonInstructionsProjectOverride | undefined =
    activeProjectId === null
      ? undefined
      : settings?.projectSettingsOverrides[activeProjectId]?.commonInstructions;

  const effectiveSnippets =
    activeProjectId === null
      ? globalSnippets
      : mergeProjectCommonInstructions(globalSnippets, projectOverride);

  const canEdit = canWriteSettings && settings !== null && !isMultiProjectScope;

  const persistGlobal = async (next: ReadonlyArray<CommonInstructionSnippet>) => {
    const result = await updateSettings({
      environmentId,
      input: { patch: { commonInstructions: [...next] } },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't save common instructions`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };

  const persistProjectOverride = async (
    projectId: ProjectId,
    nextOverride: CommonInstructionsProjectOverride | undefined,
  ) => {
    if (settings === null) return;
    const existing = settings.projectSettingsOverrides[projectId] ?? {};
    const { commonInstructions: _previous, ...rest } = existing;
    const nextEntry =
      nextOverride === undefined ? rest : { ...rest, commonInstructions: nextOverride };
    const hasRemaining = Object.values(nextEntry).some((value) => value !== undefined);
    const result = await updateSettings({
      environmentId,
      input: {
        patch: {
          projectSettingsOverrides: {
            [projectId]: hasRemaining ? nextEntry : null,
          },
        },
      },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't save project instructions`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };

  const currentProjectOverride = (): CommonInstructionsProjectOverride =>
    projectOverride ?? { mode: "append", disabledSnippetIds: [], snippets: [] };

  const normalizeProjectOverride = (
    override: CommonInstructionsProjectOverride,
  ): CommonInstructionsProjectOverride | undefined =>
    override.mode === "append" &&
    override.disabledSnippetIds.length === 0 &&
    override.snippets.length === 0
      ? undefined
      : override;

  const handleSaveSnippet = async (draft: SnippetDraft) => {
    const snippet: CommonInstructionSnippet = {
      id: draft.id,
      name: draft.name.trim(),
      enabled: draft.enabled,
      content: draft.content,
      ...(draft.filePath.trim().length > 0 ? { filePath: draft.filePath.trim() } : {}),
      targets: [...draft.targets],
      inheritInSubagents: draft.inheritInSubagents,
    };

    if (activeProjectId === null) {
      const exists = globalSnippets.some((item) => item.id === snippet.id);
      const next = exists
        ? globalSnippets.map((item) => (item.id === snippet.id ? snippet : item))
        : [...globalSnippets, snippet];
      await persistGlobal(next);
      return;
    }

    const base = currentProjectOverride();
    const exists = base.snippets.some((item) => item.id === snippet.id);
    const nextSnippets = exists
      ? base.snippets.map((item) => (item.id === snippet.id ? snippet : item))
      : [...base.snippets, snippet];
    await persistProjectOverride(
      activeProjectId,
      normalizeProjectOverride({ ...base, snippets: nextSnippets }),
    );
  };

  const handleToggleEnabled = async (snippet: CommonInstructionSnippet, nextEnabled: boolean) => {
    if (activeProjectId === null) {
      await persistGlobal(
        globalSnippets.map((item) =>
          item.id === snippet.id ? { ...item, enabled: nextEnabled } : item,
        ),
      );
      return;
    }

    const base = currentProjectOverride();
    const isProjectOwned = base.snippets.some((item) => item.id === snippet.id);
    if (isProjectOwned) {
      const nextSnippets = base.snippets.map((item) =>
        item.id === snippet.id ? { ...item, enabled: nextEnabled } : item,
      );
      const nextDisabled = nextEnabled
        ? base.disabledSnippetIds.filter((id) => id !== snippet.id)
        : base.disabledSnippetIds;
      await persistProjectOverride(
        activeProjectId,
        normalizeProjectOverride({
          ...base,
          snippets: nextSnippets,
          disabledSnippetIds: nextDisabled,
        }),
      );
      return;
    }

    const disabled = new Set(base.disabledSnippetIds);
    if (nextEnabled) disabled.delete(snippet.id);
    else disabled.add(snippet.id);
    await persistProjectOverride(
      activeProjectId,
      normalizeProjectOverride({ ...base, disabledSnippetIds: [...disabled] }),
    );
  };

  const handleDeleteSnippet = async (snippetId: string) => {
    if (activeProjectId === null) {
      await persistGlobal(globalSnippets.filter((item) => item.id !== snippetId));
      return;
    }
    const base = currentProjectOverride();
    await persistProjectOverride(
      activeProjectId,
      normalizeProjectOverride({
        ...base,
        snippets: base.snippets.filter((item) => item.id !== snippetId),
        disabledSnippetIds: base.disabledSnippetIds.filter((id) => id !== snippetId),
      }),
    );
  };

  const handleMoveSnippet = async (snippetId: string, direction: -1 | 1) => {
    const list = activeProjectId === null ? globalSnippets : currentProjectOverride().snippets;
    const index = list.findIndex((item) => item.id === snippetId);
    const target = index + direction;
    if (index === -1 || target < 0 || target >= list.length) return;
    const reordered = [...list];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(target, 0, moved!);
    if (activeProjectId === null) {
      await persistGlobal(reordered);
      return;
    }
    const base = currentProjectOverride();
    await persistProjectOverride(
      activeProjectId,
      normalizeProjectOverride({ ...base, snippets: reordered }),
    );
  };

  const handleMergeModeChange = async (mode: CommonInstructionsMergeMode) => {
    if (activeProjectId === null) return;
    const base = currentProjectOverride();
    await persistProjectOverride(activeProjectId, normalizeProjectOverride({ ...base, mode }));
  };

  const openDialog = (mode: DialogMode) => setDialogSession({ mode, id: ++dialogCounter.current });

  const projectOwnedIds = new Set((projectOverride?.snippets ?? []).map((snippet) => snippet.id));
  const existingIds = new Set([
    ...globalSnippets.map((snippet) => snippet.id),
    ...(projectOverride?.snippets ?? []).map((snippet) => snippet.id),
  ]);

  const previewProvider =
    previewInstanceId === "all"
      ? undefined
      : providers.find((provider) => provider.instanceId === previewInstanceId);
  const previewText = formatEffectivePreview(
    effectiveSnippets,
    previewProvider,
    (filePath) => gt`[Loaded dynamically from ${{ filePath }}]`,
  );
  const previewBytes = new TextEncoder().encode(previewText).length;

  return (
    <SettingsSection
      id="common-instructions"
      title={gt`Common instructions`}
      headerAction={
        <div className="flex items-center gap-2">
          {effectiveSnippets.length > 0 ? (
            <Button size="sm" variant="ghost" onClick={() => setShowPreview((current) => !current)}>
              <EyeIcon aria-hidden />
              {showPreview ? gt`Hide preview` : gt`Preview`}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            disabled={!canEdit}
            onClick={() => openDialog({ kind: "add" })}
          >
            <PlusIcon aria-hidden />
            <T>Add instruction</T>
          </Button>
        </div>
      }
    >
      {isMultiProjectScope ? (
        <SettingsRow
          title={gt`Select a single project or All projects`}
          description={gt`Common instructions can be edited globally under All projects, or overridden on a single project.`}
        />
      ) : null}

      {activeProjectId !== null ? (
        <SettingsRow
          title={gt`Project merge mode`}
          description={gt`Choose whether project snippets append to global instructions or replace them.`}
          control={
            <Select
              disabled={!canEdit}
              value={projectOverride?.mode ?? "append"}
              onValueChange={(value) => {
                if (value === "append" || value === "replace") {
                  void handleMergeModeChange(value);
                }
              }}
            >
              <SelectTrigger className="w-44" size="sm">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="append">
                  <T>Append to global</T>
                </SelectItem>
                <SelectItem value="replace">
                  <T>Replace global</T>
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      ) : null}

      {effectiveSnippets.length === 0 ? (
        <SettingsRow
          title={gt`No common instructions yet`}
          description={gt`Add named instruction snippets to inject automatically into Antigravity, Claude, Hermes, and every other provider.`}
        />
      ) : (
        effectiveSnippets.map((snippet) => {
          const isInheritedGlobal = activeProjectId !== null && !projectOwnedIds.has(snippet.id);
          const editableList =
            activeProjectId === null ? globalSnippets : (projectOverride?.snippets ?? []);
          const editableIndex = editableList.findIndex((item) => item.id === snippet.id);
          const snippetPreview = snippet.content.trim().split(/\r?\n/)[0] ?? "";
          return (
            <SettingsRow
              key={snippet.id}
              title={
                <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="min-w-0 break-words font-medium">{snippet.name}</span>
                  {activeProjectId !== null ? (
                    <Badge size="sm" variant={isInheritedGlobal ? "secondary" : "info"}>
                      {isInheritedGlobal ? gt`Global` : gt`Project`}
                    </Badge>
                  ) : null}
                  {snippet.targets.length === 0 ? (
                    <Badge size="sm" variant="outline">
                      <T>All providers</T>
                    </Badge>
                  ) : (
                    snippet.targets.map((target) => (
                      <Badge key={targetKey(target)} size="sm" variant="outline">
                        {targetLabel(target, providers)}
                      </Badge>
                    ))
                  )}
                  <Badge size="sm" variant="secondary">
                    {snippet.inheritInSubagents ? gt`Subagents` : gt`Root only`}
                  </Badge>
                </span>
              }
              description={
                <span className="flex flex-col gap-0.5">
                  {snippetPreview.length > 0 ? (
                    <span className="line-clamp-1">{snippetPreview}</span>
                  ) : null}
                  {snippet.filePath ? (
                    <span className="inline-flex items-center gap-1 font-mono text-2xs text-muted-foreground">
                      <FileTextIcon aria-hidden className="size-3 shrink-0" />
                      {snippet.filePath}
                    </span>
                  ) : null}
                </span>
              }
              control={
                <div className="flex items-center gap-1.5">
                  <Switch
                    aria-label={gt`Toggle ${{ name: snippet.name }}`}
                    checked={snippet.enabled}
                    disabled={!canEdit}
                    onCheckedChange={(checked) => void handleToggleEnabled(snippet, checked)}
                    size="sm"
                  />
                  {!isInheritedGlobal ? (
                    <>
                      <Button
                        aria-label={gt`Move ${{ name: snippet.name }} up`}
                        disabled={!canEdit || editableIndex <= 0}
                        onClick={() => void handleMoveSnippet(snippet.id, -1)}
                        size="icon-xs"
                        variant="ghost"
                      >
                        <ArrowUpIcon aria-hidden className="size-3.5" />
                      </Button>
                      <Button
                        aria-label={gt`Move ${{ name: snippet.name }} down`}
                        disabled={
                          !canEdit ||
                          editableIndex === -1 ||
                          editableIndex >= editableList.length - 1
                        }
                        onClick={() => void handleMoveSnippet(snippet.id, 1)}
                        size="icon-xs"
                        variant="ghost"
                      >
                        <ArrowDownIcon aria-hidden className="size-3.5" />
                      </Button>
                      <Button
                        aria-label={gt`Edit ${{ name: snippet.name }}`}
                        disabled={!canEdit}
                        onClick={() => openDialog({ kind: "edit", snippet })}
                        size="icon-xs"
                        variant="ghost"
                      >
                        <PencilIcon aria-hidden className="size-3.5" />
                      </Button>
                      <Button
                        aria-label={gt`Delete ${{ name: snippet.name }}`}
                        disabled={!canEdit}
                        onClick={() => void handleDeleteSnippet(snippet.id)}
                        size="icon-xs"
                        variant="ghost"
                      >
                        <Trash2Icon aria-hidden className="size-3.5" />
                      </Button>
                    </>
                  ) : null}
                </div>
              }
            />
          );
        })
      )}

      {showPreview ? (
        <div className="border-t border-border/60 px-4 py-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              {gt`Effective prompt preview (${{ bytes: previewBytes.toLocaleString() }} bytes)`}
            </span>
            <Select
              value={previewInstanceId}
              onValueChange={(value) => {
                if (typeof value === "string") setPreviewInstanceId(value);
              }}
            >
              <SelectTrigger className="w-48" size="sm">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="all">
                  <T>All providers</T>
                </SelectItem>
                {providers.map((provider) => (
                  <SelectItem key={provider.instanceId} value={provider.instanceId}>
                    {providerLabel(provider)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <pre className="max-h-64 overflow-auto rounded-md border border-border/70 bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap text-foreground">
            {previewText || gt`(No enabled instructions match this provider.)`}
          </pre>
        </div>
      ) : null}

      <Dialog
        open={dialogSession !== null}
        onOpenChange={(open) => {
          if (!open) setDialogSession(null);
        }}
      >
        <DialogPopup className="max-w-xl">
          {dialogSession === null ? null : (
            <CommonInstructionForm
              key={dialogSession.id}
              mode={dialogSession.mode}
              existingIds={existingIds}
              providers={providers}
              onSave={async (draft) => {
                await handleSaveSnippet(draft);
                setDialogSession((current) => (current?.id === dialogSession.id ? null : current));
              }}
              onClose={() =>
                setDialogSession((current) => (current?.id === dialogSession.id ? null : current))
              }
            />
          )}
        </DialogPopup>
      </Dialog>
    </SettingsSection>
  );
}

function CommonInstructionForm({
  mode,
  existingIds,
  providers,
  onSave,
  onClose,
}: {
  readonly mode: DialogMode;
  readonly existingIds: ReadonlySet<string>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly onSave: (draft: SnippetDraft) => Promise<void>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const nameId = useId();
  const contentId = useId();
  const filePathId = useId();
  const subagentsId = useId();

  const initial = mode.kind === "edit" ? mode.snippet : undefined;
  const [name, setName] = useState(initial?.name ?? "");
  const [content, setContent] = useState(initial?.content ?? "");
  const [filePath, setFilePath] = useState(initial?.filePath ?? "");
  const [targets, setTargets] = useState<ReadonlyArray<CommonInstructionTarget>>(
    initial?.targets ?? [],
  );
  const [inheritInSubagents, setInheritInSubagents] = useState(initial?.inheritInSubagents ?? true);
  const [saving, setSaving] = useState(false);

  const selectedKeys = new Set(targets.map(targetKey));

  const toggleProviderTarget = (provider: ServerProvider) => {
    const nextTarget: CommonInstructionTarget = {
      type: "instance",
      instanceId: provider.instanceId,
    };
    const key = targetKey(nextTarget);
    if (selectedKeys.has(key)) {
      setTargets(targets.filter((target) => targetKey(target) !== key));
    } else {
      setTargets([...targets, nextTarget]);
    }
  };

  const canSubmit =
    name.trim().length > 0 && (content.trim().length > 0 || filePath.trim().length > 0);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit || saving) return;
    setSaving(true);
    try {
      const id = mode.kind === "edit" ? mode.snippet.id : makeSnippetId(name.trim(), existingIds);
      await onSave({
        id,
        name: name.trim(),
        enabled: initial?.enabled ?? true,
        content,
        filePath: filePath.trim(),
        targets,
        inheritInSubagents,
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={(event) => void handleSubmit(event)}>
      <DialogHeader>
        <DialogTitle>
          {mode.kind === "edit" ? gt`Edit instruction snippet` : gt`Add instruction snippet`}
        </DialogTitle>
        <DialogDescription>
          <T>Injected automatically into every matching provider session on this environment.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={nameId}>
              <T>Name</T>
            </Label>
            <Input
              id={nameId}
              placeholder={gt`e.g. Docker-only workflow`}
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
              required
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={contentId}>
              <T>Instructions</T>
            </Label>
            <Textarea
              id={contentId}
              rows={6}
              placeholder={gt`Enter instructions to inject into all matching providers...`}
              value={content}
              onChange={(event) => setContent(event.currentTarget.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={filePathId}>
              <T>Optional file path</T>
            </Label>
            <Input
              id={filePathId}
              placeholder={gt`~/.t3/instructions.md or AGENTS.md`}
              value={filePath}
              onChange={(event) => setFilePath(event.currentTarget.value)}
            />
            <p className="text-xs text-muted-foreground">
              <T>
                Read dynamically on each turn (max 64 KiB). Supports ~/ paths, absolute paths, or
                project-relative paths.
              </T>
            </p>
          </div>

          <div className="space-y-1.5">
            <Label>
              <T>Target providers</T>
            </Label>
            <div className="flex flex-wrap gap-1.5">
              <Button
                type="button"
                size="xs"
                variant={targets.length === 0 ? "default" : "outline"}
                onClick={() => setTargets([])}
              >
                <T>All providers</T>
              </Button>
              {providers.map((provider) => {
                const active = selectedKeys.has(`instance:${provider.instanceId}`);
                return (
                  <Button
                    key={provider.instanceId}
                    type="button"
                    size="xs"
                    variant={active ? "default" : "outline"}
                    onClick={() => toggleProviderTarget(provider)}
                  >
                    {providerLabel(provider)}
                  </Button>
                );
              })}
            </div>
            <p className="text-xs text-muted-foreground">
              <T>
                Leave on All providers to inject everywhere, or pick specific instances (e.g.
                Antigravity, Claude, Hermes).
              </T>
            </p>
          </div>

          <label className="flex items-center gap-2 text-sm" htmlFor={subagentsId}>
            <Checkbox
              id={subagentsId}
              checked={inheritInSubagents}
              onCheckedChange={(checked) => setInheritInSubagents(checked === true)}
            />
            <span>
              <T>Inherit in delegated subagents and Claude native subagents</T>
            </span>
          </label>
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button type="button" size="sm" variant="ghost" onClick={onClose} disabled={saving}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" size="sm" disabled={!canSubmit || saving}>
          {saving ? gt`Saving...` : mode.kind === "edit" ? gt`Save changes` : gt`Add instruction`}
        </Button>
      </DialogFooter>
    </form>
  );
}
