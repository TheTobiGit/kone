import type { ScratchpadRecord, ScratchpadSaveInput } from "~/types/desktop";

function storageKey(projectPath: string): string {
  return `kone:scratchpad:${projectPath}`;
}

export function readLocalScratchpads(projectPath: string): ScratchpadRecord[] {
  if (!import.meta.client) return [];
  try {
    const raw = localStorage.getItem(storageKey(projectPath));
    if (!raw) return [];
    const records: ScratchpadRecord[] = JSON.parse(raw);
    return Array.isArray(records) ? records : [];
  } catch {
    return [];
  }
}

export function writeLocalScratchpads(projectPath: string, records: ScratchpadRecord[]): void {
  if (!import.meta.client) return;
  try {
    localStorage.setItem(storageKey(projectPath), JSON.stringify(records));
  } catch {
    // best effort
  }
}

/** Browser-dev's pre-T3 pad semantics: a same-browser local store with no
 * cross-client optimistic locking. Canonical kone-server pads own conflicts;
 * this compatibility path only preserves the browser fallback that existed
 * before scratchpads became server state. */
export function saveLocalScratchpad(input: ScratchpadSaveInput) {
  const list = readLocalScratchpads(input.projectPath);
  const idx = list.findIndex((record) => record.id === input.scratchpadId);
  const now = Date.now();
  const row: ScratchpadRecord = {
    id: input.scratchpadId,
    projectPath: input.projectPath,
    title: input.title,
    body: input.body,
    createdAt: idx >= 0 ? list[idx]!.createdAt : now,
    updatedAt: now,
    sortIndex: idx >= 0 ? list[idx]!.sortIndex : list.length,
    revision: idx >= 0 ? list[idx]!.revision + 1 : 1,
  };
  if (idx >= 0) list[idx] = row;
  else list.push(row);
  writeLocalScratchpads(input.projectPath, list);
  return { savedAt: now, revision: row.revision };
}

export function deleteLocalScratchpad(projectPath: string, scratchpadId: string): void {
  writeLocalScratchpads(
    projectPath,
    readLocalScratchpads(projectPath).filter((record) => record.id !== scratchpadId),
  );
}
