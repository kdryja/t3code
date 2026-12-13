import {
  AuthSettingsWriteScope,
  matchesCommonInstructionTarget,
  mergeProjectCentralSkills,
  type CentralSkillConfig,
  type CentralSkillProjectOverride,
  type CentralSkillProjectOverrides,
  type CommonInstructionTarget,
  type EnvironmentId,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { FileTextIcon, FolderIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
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

type SkillSourceMode = "inline" | "directory";

interface SkillDraft {
  readonly name: string;
  readonly enabled: boolean;
  readonly description: string;
  readonly sourceMode: SkillSourceMode;
  readonly content: string;
  readonly directoryPath: string;
  readonly targets: ReadonlyArray<CommonInstructionTarget>;
}

type DialogMode =
  | { readonly kind: "add" }
  | { readonly kind: "edit"; readonly name: string; readonly config: CentralSkillConfig };

const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

function providerLabel(provider: ServerProvider): string {
  return provider.displayName ?? provider.instanceId;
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

function slugifySkillName(raw: string): string {
  return raw
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/g, "-")
    .replaceAll(/^[-_]+/g, "")
    .slice(0, 64);
}

export function CentralSkillsSection({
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

  const projectMembers =
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members.filter((member) => member.environmentId === environmentId)
      : [];
  const activeProjectId: ProjectId | null =
    projectMembers.length === 1 ? projectMembers[0]!.id : null;
  const isMultiProjectScope =
    (scope.kind === "project" || scope.kind === "checkout") && activeProjectId === null;

  const globalSkills = settings?.centralSkills ?? {};
  const projectOverrides: CentralSkillProjectOverrides | undefined =
    activeProjectId === null
      ? undefined
      : settings?.projectSettingsOverrides[activeProjectId]?.centralSkills;

  const effectiveSkills =
    activeProjectId === null
      ? globalSkills
      : mergeProjectCentralSkills(globalSkills, projectOverrides);

  const skillEntries = Object.entries(effectiveSkills).toSorted(([a], [b]) => a.localeCompare(b));
  const canEdit = canWriteSettings && settings !== null && !isMultiProjectScope;

  const persistGlobalEntry = async (name: string, config: CentralSkillConfig | null) => {
    const result = await updateSettings({
      environmentId,
      input: { patch: { centralSkills: { [name]: config } } },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't save central skill`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };

  const persistProjectOverrides = async (
    projectId: ProjectId,
    nextOverrides: CentralSkillProjectOverrides | undefined,
  ) => {
    if (settings === null) return;
    const existing = settings.projectSettingsOverrides[projectId] ?? {};
    const { centralSkills: _previous, ...rest } = existing;
    const nextEntry =
      nextOverrides === undefined || Object.keys(nextOverrides).length === 0
        ? rest
        : { ...rest, centralSkills: nextOverrides };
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
        title: gt`Couldn't save project skills`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };

  const handleSaveSkill = async (draft: SkillDraft) => {
    const name = draft.name.trim().toLowerCase();
    const config: CentralSkillConfig = {
      enabled: draft.enabled,
      description: draft.description.trim(),
      content: draft.sourceMode === "inline" ? draft.content : "",
      ...(draft.sourceMode === "directory" && draft.directoryPath.trim().length > 0
        ? { directoryPath: draft.directoryPath.trim() }
        : {}),
      targets: [...draft.targets],
    };

    if (activeProjectId === null) {
      await persistGlobalEntry(name, config);
      return;
    }

    const nextOverride: CentralSkillProjectOverride = {
      enabled: config.enabled,
      description: config.description,
      ...(draft.sourceMode === "inline"
        ? { content: config.content }
        : config.directoryPath !== undefined
          ? { directoryPath: config.directoryPath }
          : {}),
      targets: [...config.targets],
    };
    const nextOverrides: Record<string, CentralSkillProjectOverride> = {
      ...projectOverrides,
      [name]: nextOverride,
    };
    await persistProjectOverrides(activeProjectId, nextOverrides as CentralSkillProjectOverrides);
  };

  const handleToggleEnabled = async (
    name: string,
    config: CentralSkillConfig,
    nextEnabled: boolean,
  ) => {
    if (activeProjectId === null) {
      await persistGlobalEntry(name, { ...config, enabled: nextEnabled });
      return;
    }
    const existingProjectEntry = projectOverrides?.[name];
    const inherited = Object.hasOwn(globalSkills, name) ? globalSkills[name] : undefined;
    if (
      existingProjectEntry === undefined &&
      inherited !== undefined &&
      inherited.enabled === nextEnabled
    ) {
      return;
    }
    const nextOverrides: Record<string, CentralSkillProjectOverride> = {
      ...projectOverrides,
    };
    if (
      existingProjectEntry !== undefined &&
      existingProjectEntry.content === undefined &&
      existingProjectEntry.directoryPath === undefined &&
      inherited?.enabled === nextEnabled
    ) {
      delete nextOverrides[name];
    } else {
      nextOverrides[name] = {
        ...existingProjectEntry,
        enabled: nextEnabled,
      };
    }
    await persistProjectOverrides(activeProjectId, nextOverrides as CentralSkillProjectOverrides);
  };

  const handleDeleteSkill = async (name: string) => {
    if (activeProjectId === null) {
      await persistGlobalEntry(name, null);
      return;
    }
    const nextOverrides: Record<string, CentralSkillProjectOverride> = {
      ...projectOverrides,
    };
    delete nextOverrides[name];
    await persistProjectOverrides(activeProjectId, nextOverrides as CentralSkillProjectOverrides);
  };

  const openDialog = (mode: DialogMode) => setDialogSession({ mode, id: ++dialogCounter.current });
  const existingNames = new Set(Object.keys(effectiveSkills));

  return (
    <SettingsSection
      id="central-skills"
      title={gt`Central skills`}
      headerAction={
        <Button
          size="sm"
          variant="outline"
          disabled={!canEdit}
          onClick={() => openDialog({ kind: "add" })}
        >
          <PlusIcon aria-hidden />
          <T>Add skill</T>
        </Button>
      }
    >
      {isMultiProjectScope ? (
        <SettingsRow
          title={gt`Select a single project or All projects`}
          description={gt`Central skills can be managed globally under All projects, or overridden on a single project.`}
        />
      ) : null}

      {skillEntries.length === 0 ? (
        <SettingsRow
          title={gt`No central skills yet`}
          description={gt`Manage SKILL.md skills once and inherit them automatically across Antigravity, Claude, Hermes, and every other provider via $ autocomplete.`}
        />
      ) : (
        skillEntries.map(([name, config]) => {
          const isProjectOwned =
            activeProjectId !== null &&
            projectOverrides !== undefined &&
            Object.hasOwn(projectOverrides, name) &&
            (projectOverrides[name]?.content !== undefined ||
              projectOverrides[name]?.directoryPath !== undefined);
          const canDelete = activeProjectId === null || isProjectOwned;
          const isDirectory =
            config.directoryPath !== undefined && config.directoryPath.trim().length > 0;
          const summary =
            config.description.trim() ||
            (isDirectory ? config.directoryPath! : config.content.trim().split("\n")[0] || "");
          const matchedProviderCount = providers.filter((provider) =>
            matchesCommonInstructionTarget(config, {
              driver: provider.driver,
              instanceId: provider.instanceId,
            }),
          ).length;

          return (
            <SettingsRow
              key={name}
              title={
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-xs">${name}</span>
                  {isDirectory ? (
                    <Badge variant="outline">
                      <FolderIcon className="size-3" aria-hidden />
                      <T>Folder</T>
                    </Badge>
                  ) : (
                    <Badge variant="outline">
                      <FileTextIcon className="size-3" aria-hidden />
                      <T>Managed</T>
                    </Badge>
                  )}
                  {isProjectOwned ? (
                    <Badge variant="secondary">
                      <T>Project</T>
                    </Badge>
                  ) : null}
                  {config.targets.length === 0 ? (
                    <Badge variant="outline">
                      <T>All providers</T>
                    </Badge>
                  ) : (
                    config.targets.map((target) => (
                      <Badge key={targetKey(target)} variant="outline">
                        {targetLabel(target, providers)}
                      </Badge>
                    ))
                  )}
                </span>
              }
              description={
                summary.length > 0
                  ? summary
                  : matchedProviderCount > 0
                    ? gt`Active on ${{ count: matchedProviderCount }} configured provider(s)`
                    : undefined
              }
              control={
                <div className="flex items-center gap-1.5">
                  <Switch
                    checked={config.enabled}
                    disabled={!canEdit}
                    aria-label={gt`Enable central skill ${{ name }}`}
                    onCheckedChange={(checked) => void handleToggleEnabled(name, config, checked)}
                  />
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    disabled={!canEdit}
                    aria-label={gt`Edit central skill ${{ name }}`}
                    onClick={() => openDialog({ kind: "edit", name, config })}
                  >
                    <PencilIcon aria-hidden />
                  </Button>
                  {canDelete ? (
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      disabled={!canEdit}
                      aria-label={gt`Delete central skill ${{ name }}`}
                      onClick={() => void handleDeleteSkill(name)}
                    >
                      <Trash2Icon aria-hidden />
                    </Button>
                  ) : null}
                </div>
              }
            />
          );
        })
      )}

      {dialogSession !== null ? (
        <CentralSkillDialog
          key={dialogSession.id}
          mode={dialogSession.mode}
          providers={providers}
          existingNames={existingNames}
          onClose={() => setDialogSession(null)}
          onSave={async (draft) => {
            await handleSaveSkill(draft);
            setDialogSession(null);
          }}
        />
      ) : null}
    </SettingsSection>
  );
}

function CentralSkillDialog({
  mode,
  providers,
  existingNames,
  onClose,
  onSave,
}: {
  readonly mode: DialogMode;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly existingNames: ReadonlySet<string>;
  readonly onClose: () => void;
  readonly onSave: (draft: SkillDraft) => Promise<void>;
}) {
  const gt = useGT();
  const nameId = useId();
  const descId = useId();
  const contentId = useId();
  const dirId = useId();

  const initial = mode.kind === "edit" ? mode.config : undefined;
  const [name, setName] = useState(mode.kind === "edit" ? mode.name : "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [sourceMode, setSourceMode] = useState<SkillSourceMode>(
    initial?.directoryPath ? "directory" : "inline",
  );
  const [content, setContent] = useState(initial?.content ?? "");
  const [directoryPath, setDirectoryPath] = useState(initial?.directoryPath ?? "");
  const [targets, setTargets] = useState<ReadonlyArray<CommonInstructionTarget>>(
    initial?.targets ?? [],
  );
  const [saving, setSaving] = useState(false);

  const normalizedName = name.trim().toLowerCase();
  const isEditing = mode.kind === "edit";
  const nameValid = SKILL_NAME_PATTERN.test(normalizedName);
  const nameConflict = !isEditing && existingNames.has(normalizedName);
  const hasPayload =
    sourceMode === "inline" ? content.trim().length > 0 : directoryPath.trim().length > 0;
  const canSubmit = nameValid && !nameConflict && hasPayload && !saving;

  const isTargetSelected = (target: CommonInstructionTarget) =>
    targets.some((entry) => targetKey(entry) === targetKey(target));

  const toggleTarget = (target: CommonInstructionTarget) => {
    const key = targetKey(target);
    setTargets((current) =>
      current.some((entry) => targetKey(entry) === key)
        ? current.filter((entry) => targetKey(entry) !== key)
        : [...current, target],
    );
  };

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setSaving(true);
    try {
      await onSave({
        name: normalizedName,
        enabled: initial?.enabled ?? true,
        description,
        sourceMode,
        content,
        directoryPath,
        targets,
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{isEditing ? gt`Edit central skill` : gt`Add central skill`}</DialogTitle>
          <DialogDescription>
            <T>
              Central skills are inherited automatically by Antigravity, Claude, Hermes, and all
              other providers without editing each tool&apos;s own config files.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor={nameId}>
                <T>Skill name (slug)</T>
              </Label>
              <Input
                id={nameId}
                value={name}
                disabled={isEditing}
                onChange={(event) => setName(slugifySkillName(event.target.value))}
                placeholder={gt`e.g. deploy-homelab`}
              />
              {!isEditing && name.length > 0 && !nameValid ? (
                <p className="text-destructive text-xs">
                  <T>Use lowercase letters, numbers, hyphens, or underscores.</T>
                </p>
              ) : null}
              {nameConflict ? (
                <p className="text-destructive text-xs">
                  <T>A central skill with this name already exists.</T>
                </p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={descId}>
                <T>Description</T>
              </Label>
              <Input
                id={descId}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder={gt`When should agents use this skill?`}
              />
            </div>

            <div className="space-y-1.5">
              <Label>
                <T>Skill source</T>
              </Label>
              <Select
                value={sourceMode}
                onValueChange={(value) => {
                  if (value === "inline" || value === "directory") {
                    setSourceMode(value);
                  }
                }}
              >
                <SelectTrigger className="w-full" size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="inline">
                    <T>Managed markdown (stored in T3 Code)</T>
                  </SelectItem>
                  <SelectItem value="directory">
                    <T>Link local skill folder (containing SKILL.md)</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            </div>

            {sourceMode === "inline" ? (
              <div className="space-y-1.5">
                <Label htmlFor={contentId}>
                  <T>SKILL.md content</T>
                </Label>
                <Textarea
                  id={contentId}
                  value={content}
                  onChange={(event) => setContent(event.target.value)}
                  rows={8}
                  placeholder={gt`Write the step-by-step skill instructions in Markdown (YAML frontmatter is added automatically if omitted).`}
                />
              </div>
            ) : (
              <div className="space-y-1.5">
                <Label htmlFor={dirId}>
                  <T>Skill folder path</T>
                </Label>
                <Input
                  id={dirId}
                  value={directoryPath}
                  onChange={(event) => setDirectoryPath(event.target.value)}
                  placeholder={gt`e.g. ~/.agents/skills/my-skill`}
                />
                <p className="text-muted-foreground text-xs">
                  <T>
                    Folder containing SKILL.md (and any optional scripts or references). Relative
                    paths resolve against the thread working directory.
                  </T>
                </p>
              </div>
            )}

            <div className="space-y-2">
              <Label>
                <T>Target providers</T>
              </Label>
              <p className="text-muted-foreground text-xs">
                <T>Leave all unchecked to inherit on every provider, or pick specific providers.</T>
              </p>
              {providers.length > 0 ? (
                <div className="flex flex-wrap gap-3 pt-1">
                  {providers.map((provider) => {
                    const target: CommonInstructionTarget = {
                      type: "instance",
                      instanceId: provider.instanceId,
                    };
                    const checked = isTargetSelected(target);
                    return (
                      <label
                        key={provider.instanceId}
                        className="inline-flex cursor-pointer items-center gap-2 text-sm"
                      >
                        <Checkbox checked={checked} onCheckedChange={() => toggleTarget(target)} />
                        <span>{providerLabel(provider)}</span>
                      </label>
                    );
                  })}
                </div>
              ) : null}
            </div>
          </div>
        </DialogPanel>

        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            <T>Cancel</T>
          </Button>
          <Button onClick={() => void handleSubmit()} disabled={!canSubmit}>
            {isEditing ? gt`Save changes` : gt`Add skill`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
