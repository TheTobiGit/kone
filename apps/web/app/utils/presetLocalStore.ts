import { useStorage } from "@vueuse/core";
import {
  BUILTIN_SUBAGENT_PRESETS,
  normalizeChain,
} from "@kone/protocol/subagent-presets";
import {
  MODEL_PREFERENCE_LIST_MAX,
  defaultModelPreferences,
  isBuiltInModelPreference,
  modelPreferenceKindKey,
} from "@kone/protocol/model-preferences";
import type {
  KonePresetsApi,
  ModelPreference,
  NativeSubagentConfig,
} from "~/types/desktop";
import {
  insertLocalPreset,
  patchLocalPreset,
  presetRows,
  removeLocalPreset,
} from "~/utils/presetStore";

const nativeRows = useStorage<NativeSubagentConfig[]>(
  "kone.presets.native",
  [],
  undefined,
  { listenToStorageChanges: true },
);
const modelPreferenceRows = useStorage<ModelPreference[]>(
  "kone.presets.model-rules",
  defaultModelPreferences(),
  undefined,
  { listenToStorageChanges: true },
);

function mergedNativeRows(): NativeSubagentConfig[] {
  return BUILTIN_SUBAGENT_PRESETS.map((preset) => {
    const stored = nativeRows.value.find((row) => row.presetId === preset.presetId);
    return stored ?? {
      presetId: preset.presetId,
      enabled: true,
      model: null,
      modelFallbacks: null,
      updatedAt: 0,
    };
  });
}

function normalizedModelPreferences(rows: ModelPreference[]): ModelPreference[] {
  const out: ModelPreference[] = [];
  const seen = new Set<string>();
  let own = 0;
  for (const row of rows) {
    const label = row.label.replace(/\s+/g, " ").trim();
    const kind = modelPreferenceKindKey(row.kind || label);
    if (!kind || !label || seen.has(kind)) continue;
    if (!isBuiltInModelPreference(kind) && own++ >= MODEL_PREFERENCE_LIST_MAX) continue;
    seen.add(kind);
    out.push({
      kind,
      label,
      hint: row.hint.replace(/\s+/g, " ").trim(),
      model: row.model,
      effort: row.model ? row.effort : null,
      enabled: Boolean(row.model) && row.enabled,
    });
  }
  return [...out, ...defaultModelPreferences().filter((row) => !seen.has(row.kind))];
}

// Browser-dev's stock-T3 fallback: durable in browser storage, matching the
// pre-server preset surface. Electron keeps its preload store through the
// override seam instead.
export const browserPresetFallback: KonePresetsApi = {
  list: async () => presetRows.value,
  create: async (input) => insertLocalPreset(input),
  update: async ({ presetId, patch }) => patchLocalPreset(presetId, patch),
  delete: async ({ presetId }) => removeLocalPreset(presetId),
  nativeList: async () => mergedNativeRows(),
  nativeConfig: async ({ presetId, patch }) => {
    if (!BUILTIN_SUBAGENT_PRESETS.some((preset) => preset.presetId === presetId)) return null;
    const current = mergedNativeRows().find((row) => row.presetId === presetId);
    if (!current) return null;
    const chain = normalizeChain(
      patch.model !== undefined ? patch.model : current.model,
      patch.modelFallbacks !== undefined ? patch.modelFallbacks : current.modelFallbacks,
    );
    const next: NativeSubagentConfig = {
      ...current,
      enabled: patch.enabled !== undefined ? patch.enabled : current.enabled,
      model: chain.primary,
      modelFallbacks: chain.fallbacks,
      updatedAt: Date.now(),
    };
    nativeRows.value = [
      ...nativeRows.value.filter((row) => row.presetId !== presetId),
      next,
    ];
    return next;
  },
  modelPreferences: async () => modelPreferenceRows.value,
  saveModelPreferences: async ({ preferences }) => {
    const normalized = normalizedModelPreferences(preferences);
    modelPreferenceRows.value = normalized;
    return normalized;
  },
};
