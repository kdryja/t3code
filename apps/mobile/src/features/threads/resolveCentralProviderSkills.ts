import {
  centralSkillsAsProviderSkills,
  mergeProjectCentralSkills,
  type ProjectId,
  type ServerProvider,
  type ServerProviderSkill,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveProviderSkillsForCwd } from "@t3tools/client-runtime/providerSkills";

const EMPTY_SKILLS: ReadonlyArray<ServerProviderSkill> = [];

function mergeCentralProviderSkills(
  nativeSkills: ReadonlyArray<ServerProviderSkill>,
  centralSkills: ReadonlyArray<ServerProviderSkill>,
): ReadonlyArray<ServerProviderSkill> {
  if (centralSkills.length === 0) return nativeSkills;
  if (nativeSkills.length === 0) return centralSkills;
  const seen = new Set(nativeSkills.map((skill) => skill.name.toLowerCase()));
  const extra = centralSkills.filter((skill) => !seen.has(skill.name.toLowerCase()));
  return extra.length === 0 ? nativeSkills : [...nativeSkills, ...extra];
}

/**
 * Resolves a provider's workspace skills merged with the server's centrally managed skills
 * (honoring per-project central skill overrides and disabled skill settings).
 */
export function resolveProviderSkillsWithCentral(input: {
  readonly provider: ServerProvider | null | undefined;
  readonly cwd: string | null | undefined;
  readonly serverSettings?: ServerSettings | null | undefined;
  readonly projectId?: ProjectId | null | undefined;
}): ReadonlyArray<ServerProviderSkill> {
  const { provider, cwd, serverSettings, projectId } = input;
  if (!provider) return EMPTY_SKILLS;
  const nativeSkills = resolveProviderSkillsForCwd(provider, cwd ?? null);
  if (!serverSettings) return nativeSkills;

  const effectiveCentralSkills =
    projectId == null
      ? serverSettings.centralSkills
      : mergeProjectCentralSkills(
          serverSettings.centralSkills,
          serverSettings.projectSettingsOverrides[projectId]?.centralSkills,
        );
  const centralSkills = centralSkillsAsProviderSkills({
    centralSkills: effectiveCentralSkills,
    disabledSkills: serverSettings.disabledSkills,
    provider: {
      driver: provider.driver,
      instanceId: provider.instanceId,
    },
  });
  return mergeCentralProviderSkills(nativeSkills, centralSkills);
}
