export const EXISTING_WORKSPACE_SELECTION = '__agent_compose_existing_workspace__';

export type AssignableWorkspacePreset = {
  id: string;
  name: string;
  type: string;
  configJson: string;
};

function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function parseJsonObject(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isNonEmptyWorkspaceValue(key: string, value: unknown): boolean {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return false;
    if (key === 'mode' && trimmed === 'WORKSPACE_MODE_UNSPECIFIED') return false;
    return true;
  }
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) && value !== 0;
  if (Array.isArray(value)) return value.some((item) => isNonEmptyWorkspaceValue(key, item));
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).some(([childKey, childValue]) =>
      isNonEmptyWorkspaceValue(childKey, childValue),
    );
  }
  return false;
}

export function hasAgentWorkspace(workspace: Record<string, unknown> | undefined | null): boolean {
  if (!workspace || typeof workspace !== 'object') return false;
  return Object.entries(workspace).some(([key, value]) => isNonEmptyWorkspaceValue(key, value));
}

export function matchesAssignableWorkspace(
  workspace: Record<string, unknown> | undefined | null,
  assignableWorkspaces: readonly Pick<AssignableWorkspacePreset, 'id'>[],
): boolean {
  if (!workspace) return false;
  const name = trimmedString(workspace.name);
  if (!name) return false;
  const provider = trimmedString(workspace.provider).toLowerCase();
  if (provider && provider !== 'git') return false;
  return assignableWorkspaces.some((item) => item.id === name);
}

export function agentWorkspaceSelection(
  workspace: Record<string, unknown> | undefined | null,
  assignableWorkspaces: readonly Pick<AssignableWorkspacePreset, 'id'>[],
): string {
  if (!hasAgentWorkspace(workspace)) return '';
  if (matchesAssignableWorkspace(workspace, assignableWorkspaces)) {
    return trimmedString(workspace?.name);
  }
  return EXISTING_WORKSPACE_SELECTION;
}

export function agentWorkspaceLabel(
  workspace: Record<string, unknown> | undefined | null,
  presets: readonly Pick<AssignableWorkspacePreset, 'id' | 'name' | 'type'>[] = [],
  fallbackLabel = '',
): string {
  if (!hasAgentWorkspace(workspace)) return '';
  const name = trimmedString(workspace?.name);
  const provider = trimmedString(workspace?.provider);
  const providerLower = provider.toLowerCase();
  const path = trimmedString(workspace?.path);
  const url = trimmedString(workspace?.url);
  const ref = trimmedString(workspace?.ref);
  const target = trimmedString(workspace?.target);

  if (name) {
    const presetName = presets.find(
      (item) => item.id === name && (!providerLower || item.type.toLowerCase() === providerLower),
    )?.name;
    const displayName = presetName || name;
    if (path && (!providerLower || providerLower !== 'git')) {
      return `${displayName} · ${path}`;
    }
    return displayName;
  }

  if (path) return provider ? `${provider} · ${path}` : path;
  if (url) {
    const location = ref ? `${url}@${ref}` : url;
    return provider ? `${provider} · ${location}` : location;
  }
  if (target) return provider ? `${provider} · ${target}` : target;
  if (provider) return provider;
  return fallbackLabel;
}

export function resolveAgentWorkspaceSpec(
  selection: string,
  originalWorkspace: Record<string, unknown>,
  presets: readonly AssignableWorkspacePreset[],
): Record<string, unknown> | undefined {
  if (!selection) return undefined;
  if (selection === EXISTING_WORKSPACE_SELECTION) {
    return hasAgentWorkspace(originalWorkspace) ? { ...originalWorkspace } : undefined;
  }
  const originalName = trimmedString(originalWorkspace.name);
  const originalProvider = trimmedString(originalWorkspace.provider).toLowerCase();
  if (originalName && originalName === selection && (!originalProvider || originalProvider === 'git')) {
    return { ...originalWorkspace };
  }
  const preset = presets.find((item) => item.id === selection);
  if (!preset || preset.type !== 'git') return undefined;
  const config = parseJsonObject(preset.configJson);
  return {
    name: preset.id,
    provider: 'git',
    url: trimmedString(config.url) || trimmedString(config.repo_url) || trimmedString(config.repoUrl),
    ref: trimmedString(config.commit) || trimmedString(config.branch),
  };
}
