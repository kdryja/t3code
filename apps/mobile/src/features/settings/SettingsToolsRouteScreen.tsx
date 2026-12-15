import {
  AuthSettingsWriteScope,
  mergeProjectCentralSkills,
  mergeProjectCommonInstructions,
  type CentralSkillConfig,
  type CentralSkillProjectOverrides,
  type CommonInstructionSnippet,
  type CommonInstructionTarget,
  type CommonInstructionsProjectOverride,
  type ProjectId,
  type ProviderDriverKind,
  type ServerProvider,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentsWithScope } from "../../state/session";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { resolveMobileSettingsTargets } from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const SKILL_NAME_MAX_CHARS = 64;

interface SnippetDraft {
  readonly id: string | null;
  readonly name: string;
  readonly content: string;
  readonly filePath: string;
  readonly enabled: boolean;
  readonly inheritInSubagents: boolean;
  readonly targets: ReadonlyArray<CommonInstructionTarget>;
}

interface SkillDraft {
  readonly editingName: string | null;
  readonly name: string;
  readonly description: string;
  readonly mode: "inline" | "directory";
  readonly content: string;
  readonly directoryPath: string;
  readonly enabled: boolean;
  readonly targets: ReadonlyArray<CommonInstructionTarget>;
}

function slugifyId(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return base.length > 0 ? base : `snippet-${Date.now().toString(36)}`;
}

function uniqueDrivers(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<{ readonly driver: ProviderDriverKind; readonly label: string }> {
  const seen = new Map<ProviderDriverKind, string>();
  for (const provider of providers) {
    if (!seen.has(provider.driver)) {
      seen.set(provider.driver, provider.displayName || provider.driver);
    }
  }
  return [...seen.entries()].map(([driver, label]) => ({ driver, label }));
}

function toggleDriverTarget(
  targets: ReadonlyArray<CommonInstructionTarget>,
  driver: ProviderDriverKind,
): ReadonlyArray<CommonInstructionTarget> {
  const exists = targets.some((target) => target.type === "driver" && target.driver === driver);
  if (exists) {
    return targets.filter((target) => !(target.type === "driver" && target.driver === driver));
  }
  return [...targets, { type: "driver", driver }];
}

function formatTargetsSummary(
  targets: ReadonlyArray<CommonInstructionTarget>,
  allLabel: string,
): string {
  if (targets.length === 0) return allLabel;
  return targets
    .map((target) => (target.type === "driver" ? target.driver : target.instanceId))
    .join(", ");
}

function TargetPickerChips(props: {
  readonly providers: ReadonlyArray<{
    readonly driver: ProviderDriverKind;
    readonly label: string;
  }>;
  readonly targets: ReadonlyArray<CommonInstructionTarget>;
  readonly disabled: boolean;
  readonly onChange: (next: ReadonlyArray<CommonInstructionTarget>) => void;
}) {
  const gt = useGT();
  const isAll = props.targets.length === 0;
  return (
    <View className="flex-row flex-wrap gap-2">
      <Chip
        label={gt`All providers`}
        size="small"
        selected={isAll}
        disabled={props.disabled}
        onPress={() => props.onChange([])}
      />
      {props.providers.map(({ driver, label }) => {
        const selected = props.targets.some(
          (target) => target.type === "driver" && target.driver === driver,
        );
        return (
          <Chip
            key={driver}
            label={label}
            size="small"
            selected={selected}
            disabled={props.disabled}
            onPress={() => props.onChange(toggleDriverTarget(props.targets, driver))}
          />
        );
      })}
    </View>
  );
}

export function SettingsToolsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const projectSelected = selectedProjectKey !== null;
  const scopedTargets = resolveMobileSettingsTargets(
    selectedTargets,
    projectSelected ? (selectedProject?.members.map((member) => member.project) ?? []) : null,
  );
  const activeEnvironment = selectedTargets[0] ?? null;
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const multiEnvironment = selectedTargets.length > 1;
  const activeProjectId: ProjectId | null = (() => {
    if (!projectSelected || !activeEnvironment || !selectedProject) return null;
    const matches = selectedProject.members.filter(
      (member) => member.project.environmentId === activeEnvironment.environmentId,
    );
    return matches.length === 1 ? matches[0]!.project.id : null;
  })();

  const writableEnvironments = useEnvironmentsWithScope(
    activeEnvironment ? [activeEnvironment] : [],
    AuthSettingsWriteScope,
  );
  const canWrite =
    activeEnvironment !== null &&
    !multiEnvironment &&
    writableEnvironments.has(activeEnvironment.environmentId);

  const writeSettings = useSettingsWriter();
  const [pending, setPending] = useState(false);
  const [snippetDraft, setSnippetDraft] = useState<SnippetDraft | null>(null);
  const [skillDraft, setSkillDraft] = useState<SkillDraft | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const commitPatch = async (patch: ServerSettingsPatch) => {
    if (!activeEnvironment || !canWrite || pending) return false;
    setPending(true);
    let succeeded = false;
    await writeSettings(scopedTargets, [{ environmentId: activeEnvironment.environmentId, patch }])
      .then(() => {
        succeeded = true;
      })
      .finally(() => {
        setPending(false);
      });
    return succeeded;
  };

  if (activeEnvironment === null) {
    return (
      <SettingsScreen title={gt`Tools & instructions`} menus={[environmentMenu]}>
        <View className="flex-1 justify-center px-5">
          <EmptyState
            title={gt`No environment connected`}
            detail={gt`Connect to an environment to manage common instructions and central skills.`}
          />
        </View>
      </SettingsScreen>
    );
  }

  const settings = activeEnvironment.serverConfig.settings;
  const providers = uniqueDrivers(
    providersByEnvironment.get(activeEnvironment.environmentId) ?? [],
  );
  const globalSnippets = settings.commonInstructions ?? [];
  const projectInstructionOverride: CommonInstructionsProjectOverride | undefined =
    activeProjectId === null
      ? undefined
      : settings.projectSettingsOverrides[activeProjectId]?.commonInstructions;
  const effectiveSnippets =
    activeProjectId === null
      ? globalSnippets
      : mergeProjectCommonInstructions(globalSnippets, projectInstructionOverride);

  const globalSkills = settings.centralSkills ?? {};
  const projectSkillOverrides: CentralSkillProjectOverrides | undefined =
    activeProjectId === null
      ? undefined
      : settings.projectSettingsOverrides[activeProjectId]?.centralSkills;
  const effectiveSkills =
    activeProjectId === null
      ? globalSkills
      : mergeProjectCentralSkills(globalSkills, projectSkillOverrides);
  const skillEntries = Object.entries(effectiveSkills).sort(([a], [b]) => a.localeCompare(b));

  const persistProjectOverrideEntry = async (
    projectId: ProjectId,
    mutate: (
      current: NonNullable<(typeof settings.projectSettingsOverrides)[ProjectId]>,
    ) => NonNullable<(typeof settings.projectSettingsOverrides)[ProjectId]>,
  ) => {
    const existing = settings.projectSettingsOverrides[projectId] ?? {};
    const nextEntry = mutate({ ...existing });
    const hasRemaining = Object.values(nextEntry).some((value) => value !== undefined);
    await commitPatch({
      projectSettingsOverrides: {
        [projectId]: hasRemaining ? nextEntry : null,
      },
    } as ServerSettingsPatch);
  };

  const handleToggleSnippet = async (snippet: CommonInstructionSnippet, nextEnabled: boolean) => {
    if (!canWrite) return;
    if (activeProjectId !== null) {
      await persistProjectOverrideEntry(activeProjectId, (current) => {
        const override = current.commonInstructions ?? {
          mode: "append" as const,
          disabledSnippetIds: [],
          snippets: [],
        };
        const disabled = new Set(override.disabledSnippetIds);
        if (nextEnabled) disabled.delete(snippet.id);
        else disabled.add(snippet.id);
        const nextDisabled = [...disabled];
        const nextOverride: CommonInstructionsProjectOverride | undefined =
          override.mode === "append" && nextDisabled.length === 0 && override.snippets.length === 0
            ? undefined
            : { ...override, disabledSnippetIds: nextDisabled };
        const { commonInstructions: _prev, ...rest } = current;
        return nextOverride === undefined ? rest : { ...rest, commonInstructions: nextOverride };
      });
      return;
    }
    const next = globalSnippets.map((item) =>
      item.id === snippet.id ? { ...item, enabled: nextEnabled } : item,
    );
    await commitPatch({ commonInstructions: next });
  };

  const handleSaveSnippet = async () => {
    if (!snippetDraft || !canWrite) return;
    const name = snippetDraft.name.trim();
    const content = snippetDraft.content;
    const filePath = snippetDraft.filePath.trim();
    if (!name) {
      setFormError(gt`Enter a snippet name.`);
      return;
    }
    if (!content.trim() && !filePath) {
      setFormError(gt`Enter instruction content or a file path.`);
      return;
    }
    setFormError(null);
    let id = snippetDraft.id;
    if (id === null) {
      const base = slugifyId(name);
      const existingIds = new Set(globalSnippets.map((item) => item.id));
      id = existingIds.has(base) ? `${base}-${Date.now().toString(36)}` : base;
    }
    const built: CommonInstructionSnippet = {
      id,
      name,
      enabled: snippetDraft.enabled,
      content,
      ...(filePath ? { filePath } : {}),
      targets: [...snippetDraft.targets],
      inheritInSubagents: snippetDraft.inheritInSubagents,
    };
    const next =
      snippetDraft.id === null
        ? [...globalSnippets, built]
        : globalSnippets.map((item) => (item.id === snippetDraft.id ? built : item));
    const ok = await commitPatch({ commonInstructions: next });
    if (ok) setSnippetDraft(null);
  };

  const handleDeleteSnippet = (snippet: CommonInstructionSnippet) => {
    if (!canWrite) return;
    Dialog.alert(
      gt`Delete instruction snippet?`,
      gt`Remove “${{ name: snippet.name }}” from this environment?`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Delete`,
          style: "destructive",
          onPress: () => {
            const next = globalSnippets.filter((item) => item.id !== snippet.id);
            void commitPatch({ commonInstructions: next }).then((ok) => {
              if (ok && snippetDraft?.id === snippet.id) setSnippetDraft(null);
            });
          },
        },
      ],
    );
  };

  const handleToggleSkill = async (
    name: string,
    config: CentralSkillConfig,
    nextEnabled: boolean,
  ) => {
    if (!canWrite) return;
    if (activeProjectId !== null) {
      await persistProjectOverrideEntry(activeProjectId, (current) => {
        const existingOverrides: Record<
          string,
          NonNullable<CentralSkillProjectOverrides[string]>
        > = { ...current.centralSkills };
        const globalEntry = globalSkills[name];
        const currentEntry = existingOverrides[name];
        if (
          globalEntry !== undefined &&
          currentEntry?.content === undefined &&
          currentEntry?.directoryPath === undefined &&
          globalEntry.enabled === nextEnabled
        ) {
          delete existingOverrides[name];
        } else {
          existingOverrides[name] = {
            ...currentEntry,
            enabled: nextEnabled,
          };
        }
        const { centralSkills: _prev, ...rest } = current;
        return Object.keys(existingOverrides).length === 0
          ? rest
          : { ...rest, centralSkills: existingOverrides };
      });
      return;
    }
    await commitPatch({
      centralSkills: {
        [name]: {
          ...config,
          enabled: nextEnabled,
        },
      },
    } as ServerSettingsPatch);
  };

  const handleSaveSkill = async () => {
    if (!skillDraft || !canWrite) return;
    const normalizedName = (skillDraft.editingName ?? skillDraft.name).trim().toLowerCase();
    if (
      !normalizedName ||
      normalizedName.length > SKILL_NAME_MAX_CHARS ||
      !SKILL_NAME_PATTERN.test(normalizedName)
    ) {
      setFormError(gt`Skill name must start with a letter or digit and use only a-z, 0-9, _ or -.`);
      return;
    }
    const content = skillDraft.mode === "inline" ? skillDraft.content : "";
    const directoryPath = skillDraft.mode === "directory" ? skillDraft.directoryPath.trim() : "";
    if (skillDraft.mode === "inline" && !content.trim()) {
      setFormError(gt`Enter SKILL.md markdown content.`);
      return;
    }
    if (skillDraft.mode === "directory" && !directoryPath) {
      setFormError(gt`Enter the folder path containing SKILL.md on the server.`);
      return;
    }
    setFormError(null);
    const built: CentralSkillConfig = {
      enabled: skillDraft.enabled,
      description: skillDraft.description.trim(),
      content,
      ...(directoryPath ? { directoryPath } : {}),
      targets: [...skillDraft.targets],
    };
    const ok = await commitPatch({
      centralSkills: {
        [normalizedName]: built,
      },
    } as ServerSettingsPatch);
    if (ok) setSkillDraft(null);
  };

  const handleDeleteSkill = (name: string) => {
    if (!canWrite) return;
    Dialog.alert(gt`Delete central skill?`, gt`Remove “$${{ name }}” from this environment?`, [
      { text: gt`Cancel`, style: "cancel" },
      {
        text: gt`Delete`,
        style: "destructive",
        onPress: () => {
          void commitPatch({
            centralSkills: {
              [name]: null,
            },
          } as ServerSettingsPatch).then((ok) => {
            if (ok && skillDraft?.editingName === name) setSkillDraft(null);
          });
        },
      },
    ]);
  };

  return (
    <SettingsScreen title={gt`Tools & instructions`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1 bg-screen"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{
          paddingBottom: Math.max(insets.bottom, 18) + 24,
        }}
      >
        {multiEnvironment ? (
          <Notice
            icon="info.circle"
            message={gt`Pick one environment in the header filter to edit its instruction snippets and central skills.`}
          />
        ) : !canWrite ? (
          <Notice
            icon="info.circle"
            message={gt`This session does not have permission to edit settings on ${{ environment: activeEnvironment.label }}.`}
          />
        ) : activeProjectId !== null ? (
          <Notice
            icon="info.circle"
            message={gt`Toggles apply to this project. Switch the header filter to All projects to add, edit, or delete environment snippets and skills.`}
          />
        ) : null}

        {formError ? (
          <Notice tone="danger" message={formError} onDismiss={() => setFormError(null)} />
        ) : null}

        <SettingsSection
          title={gt`Common instructions`}
          footer={gt`Injected across matching providers on every turn.`}
        >
          {effectiveSnippets.length === 0 ? (
            <View className="px-4 py-3.5">
              <Text className="text-sm text-foreground-muted">
                {gt`No instruction snippets yet.`}
              </Text>
            </View>
          ) : (
            effectiveSnippets.map((snippet, index) => {
              const isEditing = snippetDraft?.id === snippet.id;
              const targetSummary = formatTargetsSummary(snippet.targets, gt`All providers`);
              const sourceNote = snippet.filePath
                ? gt`File · ${{ path: snippet.filePath }}`
                : gt`Inline`;
              return (
                <View key={snippet.id}>
                  {index > 0 ? <View className="ml-4 border-t border-border-subtle" /> : null}
                  <View className="flex-row items-center gap-3 px-4 py-3">
                    <Pressable
                      accessibilityRole="button"
                      disabled={!canWrite || activeProjectId !== null}
                      onPress={() => {
                        setFormError(null);
                        setSkillDraft(null);
                        setSnippetDraft(
                          isEditing
                            ? null
                            : {
                                id: snippet.id,
                                name: snippet.name,
                                content: snippet.content,
                                filePath: snippet.filePath ?? "",
                                enabled: snippet.enabled,
                                inheritInSubagents: snippet.inheritInSubagents,
                                targets: snippet.targets,
                              },
                        );
                      }}
                      className="min-w-0 flex-1 gap-0.5 active:opacity-70"
                    >
                      <Text className="text-base font-t3-medium text-foreground">
                        {snippet.name}
                      </Text>
                      <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
                        {`${sourceNote} · ${targetSummary}`}
                      </Text>
                    </Pressable>
                    <ThemedSwitch
                      accessibilityLabel={snippet.name}
                      disabled={!canWrite || pending}
                      value={snippet.enabled}
                      onValueChange={(next) => void handleToggleSnippet(snippet, next)}
                    />
                  </View>
                </View>
              );
            })
          )}
          {canWrite && activeProjectId === null ? (
            <>
              <View className="ml-4 border-t border-border-subtle" />
              <ListActionRow
                icon="plus"
                label={gt`Add instruction snippet`}
                disabled={pending}
                onPress={() => {
                  setFormError(null);
                  setSkillDraft(null);
                  setSnippetDraft({
                    id: null,
                    name: "",
                    content: "",
                    filePath: "",
                    enabled: true,
                    inheritInSubagents: true,
                    targets: [],
                  });
                }}
              />
            </>
          ) : null}
        </SettingsSection>

        {snippetDraft !== null && canWrite && activeProjectId === null ? (
          <SettingsSection
            title={
              snippetDraft.id === null ? gt`New instruction snippet` : gt`Edit instruction snippet`
            }
          >
            <View className="gap-3 px-4 py-3.5">
              <View className="gap-1.5">
                <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                  {gt`Name`}
                </Text>
                <AppTextInput
                  accessibilityLabel={gt`Snippet name`}
                  placeholder={gt`e.g. Homelab Rules`}
                  value={snippetDraft.name}
                  onChangeText={(name) => setSnippetDraft({ ...snippetDraft, name })}
                  editable={!pending}
                  className="min-h-10 rounded-xl bg-subtle px-3 py-2 text-base text-foreground"
                />
              </View>

              <View className="gap-1.5">
                <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                  {gt`File path (optional)`}
                </Text>
                <AppTextInput
                  accessibilityLabel={gt`Snippet file path`}
                  placeholder="~/instructions.md"
                  autoCapitalize="none"
                  autoCorrect={false}
                  value={snippetDraft.filePath}
                  onChangeText={(filePath) => setSnippetDraft({ ...snippetDraft, filePath })}
                  editable={!pending}
                  className="min-h-10 rounded-xl bg-subtle px-3 py-2 text-base text-foreground"
                />
              </View>

              <View className="gap-1.5">
                <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                  {gt`Markdown instructions`}
                </Text>
                <AppTextInput
                  accessibilityLabel={gt`Snippet instructions`}
                  placeholder={gt`Instructions injected into every matching turn…`}
                  multiline
                  textAlignVertical="top"
                  value={snippetDraft.content}
                  onChangeText={(content) => setSnippetDraft({ ...snippetDraft, content })}
                  editable={!pending}
                  className="min-h-28 rounded-xl bg-subtle px-3 py-2 text-base text-foreground"
                />
              </View>

              <View className="gap-1.5">
                <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                  {gt`Providers`}
                </Text>
                <TargetPickerChips
                  providers={providers}
                  targets={snippetDraft.targets}
                  disabled={pending}
                  onChange={(targets) => setSnippetDraft({ ...snippetDraft, targets })}
                />
              </View>

              <View className="flex-row items-center justify-between gap-3 py-1">
                <Text className="flex-1 text-sm text-foreground">{gt`Inherit in subagents`}</Text>
                <ThemedSwitch
                  accessibilityLabel={gt`Inherit in subagents`}
                  disabled={pending}
                  value={snippetDraft.inheritInSubagents}
                  onValueChange={(inheritInSubagents) =>
                    setSnippetDraft({ ...snippetDraft, inheritInSubagents })
                  }
                />
              </View>

              <View className="flex-row flex-wrap gap-2 pt-1">
                <Button
                  tone="primary"
                  size="compact"
                  label={gt`Save`}
                  loading={pending}
                  onPress={() => void handleSaveSnippet()}
                />
                <Button
                  tone="secondary"
                  size="compact"
                  label={gt`Cancel`}
                  disabled={pending}
                  onPress={() => {
                    setFormError(null);
                    setSnippetDraft(null);
                  }}
                />
                {snippetDraft.id !== null ? (
                  <Button
                    tone="danger"
                    size="compact"
                    label={gt`Delete`}
                    disabled={pending}
                    onPress={() => {
                      const target = globalSnippets.find((item) => item.id === snippetDraft.id);
                      if (target) handleDeleteSnippet(target);
                    }}
                  />
                ) : null}
              </View>
            </View>
          </SettingsSection>
        ) : null}

        <SettingsSection
          title={gt`Central skills`}
          footer={gt`Available via $skill-name autocomplete and injected across all matching providers.`}
        >
          {skillEntries.length === 0 ? (
            <View className="px-4 py-3.5">
              <Text className="text-sm text-foreground-muted">{gt`No central skills yet.`}</Text>
            </View>
          ) : (
            skillEntries.map(([name, config], index) => {
              const isEditing = skillDraft?.editingName === name;
              const targetSummary = formatTargetsSummary(config.targets, gt`All providers`);
              const sourceLabel = config.directoryPath ? gt`Folder` : gt`Inline`;
              const subtitle = config.description.trim()
                ? `${config.description.trim()} · ${sourceLabel} · ${targetSummary}`
                : `${sourceLabel} · ${targetSummary}`;
              return (
                <View key={name}>
                  {index > 0 ? <View className="ml-4 border-t border-border-subtle" /> : null}
                  <View className="flex-row items-center gap-3 px-4 py-3">
                    <Pressable
                      accessibilityRole="button"
                      disabled={!canWrite || activeProjectId !== null}
                      onPress={() => {
                        setFormError(null);
                        setSnippetDraft(null);
                        setSkillDraft(
                          isEditing
                            ? null
                            : {
                                editingName: name,
                                name,
                                description: config.description,
                                mode: config.directoryPath ? "directory" : "inline",
                                content: config.content,
                                directoryPath: config.directoryPath ?? "",
                                enabled: config.enabled,
                                targets: config.targets,
                              },
                        );
                      }}
                      className="min-w-0 flex-1 gap-0.5 active:opacity-70"
                    >
                      <Text className="text-base font-t3-medium text-foreground">{`$${name}`}</Text>
                      <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
                        {subtitle}
                      </Text>
                    </Pressable>
                    <ThemedSwitch
                      accessibilityLabel={name}
                      disabled={!canWrite || pending}
                      value={config.enabled}
                      onValueChange={(next) => void handleToggleSkill(name, config, next)}
                    />
                  </View>
                </View>
              );
            })
          )}
          {canWrite && activeProjectId === null ? (
            <>
              <View className="ml-4 border-t border-border-subtle" />
              <ListActionRow
                icon="plus"
                label={gt`Add central skill`}
                disabled={pending}
                onPress={() => {
                  setFormError(null);
                  setSnippetDraft(null);
                  setSkillDraft({
                    editingName: null,
                    name: "",
                    description: "",
                    mode: "inline",
                    content: "",
                    directoryPath: "",
                    enabled: true,
                    targets: [],
                  });
                }}
              />
            </>
          ) : null}
        </SettingsSection>

        {skillDraft !== null && canWrite && activeProjectId === null ? (
          <SettingsSection
            title={
              skillDraft.editingName === null
                ? gt`New central skill`
                : gt`Edit $${{ name: skillDraft.editingName }}`
            }
          >
            <View className="gap-3 px-4 py-3.5">
              {skillDraft.editingName === null ? (
                <View className="gap-1.5">
                  <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                    {gt`Skill name`}
                  </Text>
                  <AppTextInput
                    accessibilityLabel={gt`Skill name`}
                    placeholder="consolidate-memory"
                    autoCapitalize="none"
                    autoCorrect={false}
                    value={skillDraft.name}
                    onChangeText={(name) =>
                      setSkillDraft({ ...skillDraft, name: name.toLowerCase() })
                    }
                    editable={!pending}
                    className="min-h-10 rounded-xl bg-subtle px-3 py-2 text-base text-foreground"
                  />
                </View>
              ) : null}

              <View className="gap-1.5">
                <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                  {gt`Description`}
                </Text>
                <AppTextInput
                  accessibilityLabel={gt`Skill description`}
                  placeholder={gt`Short summary shown in $ autocomplete and catalog`}
                  value={skillDraft.description}
                  onChangeText={(description) => setSkillDraft({ ...skillDraft, description })}
                  editable={!pending}
                  className="min-h-10 rounded-xl bg-subtle px-3 py-2 text-base text-foreground"
                />
              </View>

              <View className="gap-1.5">
                <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                  {gt`Source`}
                </Text>
                <View className="flex-row gap-2">
                  <Chip
                    label={gt`Inline SKILL.md`}
                    size="small"
                    selected={skillDraft.mode === "inline"}
                    disabled={pending}
                    onPress={() => setSkillDraft({ ...skillDraft, mode: "inline" })}
                  />
                  <Chip
                    label={gt`Server folder path`}
                    size="small"
                    selected={skillDraft.mode === "directory"}
                    disabled={pending}
                    onPress={() => setSkillDraft({ ...skillDraft, mode: "directory" })}
                  />
                </View>
              </View>

              {skillDraft.mode === "inline" ? (
                <View className="gap-1.5">
                  <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                    {gt`SKILL.md content`}
                  </Text>
                  <AppTextInput
                    accessibilityLabel={gt`Skill content`}
                    placeholder={gt`Step-by-step skill instructions…`}
                    multiline
                    textAlignVertical="top"
                    value={skillDraft.content}
                    onChangeText={(content) => setSkillDraft({ ...skillDraft, content })}
                    editable={!pending}
                    className="min-h-28 rounded-xl bg-subtle px-3 py-2 text-base text-foreground"
                  />
                </View>
              ) : (
                <View className="gap-1.5">
                  <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                    {gt`Folder path on server`}
                  </Text>
                  <AppTextInput
                    accessibilityLabel={gt`Skill folder path`}
                    placeholder="/home/t3/.t3/userdata/central-skills/my-skill"
                    autoCapitalize="none"
                    autoCorrect={false}
                    value={skillDraft.directoryPath}
                    onChangeText={(directoryPath) =>
                      setSkillDraft({ ...skillDraft, directoryPath })
                    }
                    editable={!pending}
                    className="min-h-10 rounded-xl bg-subtle px-3 py-2 text-base text-foreground"
                  />
                </View>
              )}

              <View className="gap-1.5">
                <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                  {gt`Providers`}
                </Text>
                <TargetPickerChips
                  providers={providers}
                  targets={skillDraft.targets}
                  disabled={pending}
                  onChange={(targets) => setSkillDraft({ ...skillDraft, targets })}
                />
              </View>

              <View className="flex-row flex-wrap gap-2 pt-1">
                <Button
                  tone="primary"
                  size="compact"
                  label={gt`Save`}
                  loading={pending}
                  onPress={() => void handleSaveSkill()}
                />
                <Button
                  tone="secondary"
                  size="compact"
                  label={gt`Cancel`}
                  disabled={pending}
                  onPress={() => {
                    setFormError(null);
                    setSkillDraft(null);
                  }}
                />
                {skillDraft.editingName !== null ? (
                  <Button
                    tone="danger"
                    size="compact"
                    label={gt`Delete`}
                    disabled={pending}
                    onPress={() => handleDeleteSkill(skillDraft.editingName!)}
                  />
                ) : null}
              </View>
            </View>
          </SettingsSection>
        ) : null}

        {Platform.OS === "android" ? <View className="h-2" /> : null}
      </ScrollView>
    </SettingsScreen>
  );
}
