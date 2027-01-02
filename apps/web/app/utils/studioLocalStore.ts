import type { StudioLayout } from "~/types/studio";

const STORAGE_KEY = "kone:studio";
const CLIENT_ID_KEY = "kone:studio-client-id";
const LOCAL_STATE_KEY = "kone:studio-local-state";

type StudioLocalState = {
  focusedRow: string | null;
  rowFocus: Record<string, string>;
  zenPanes: Record<string, string[]>;
  blankThreads: Record<string, Array<{ id: string; width: number; index: number }>>;
};

const emptyLocalState = (): StudioLocalState => ({
  focusedRow: null,
  rowFocus: {},
  zenPanes: {},
  blankThreads: {},
});

export function readLocalStudioPlane(): StudioLayout | null {
  if (!import.meta.client) return null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed: StudioLayout | null = JSON.parse(raw);
    if (!parsed || parsed.version !== 2 || !Array.isArray(parsed.rows)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeLocalStudioPlane(layout: StudioLayout): void {
  if (!import.meta.client) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(layout));
  } catch {
    // best effort — a full/blocked store just loses the layout, never throws.
  }
}

/** Stable per-install writer id. Server studio events echo it so this client
 * can ignore its own save while still applying another client's arrangement. */
export function studioClientId(): string {
  if (!import.meta.client) return "server";
  try {
    const existing = localStorage.getItem(CLIENT_ID_KEY);
    if (existing) return existing;
    const minted = crypto.randomUUID();
    localStorage.setItem(CLIENT_ID_KEY, minted);
    return minted;
  } catch {
    return "unavailable";
  }
}

function readStudioLocalState(): StudioLocalState {
  if (!import.meta.client) return emptyLocalState();
  try {
    const raw = localStorage.getItem(LOCAL_STATE_KEY);
    if (!raw) return emptyLocalState();
    const parsed: Partial<StudioLocalState> | null = JSON.parse(raw);
    return {
      focusedRow: parsed?.focusedRow?.constructor === String ? parsed.focusedRow : null,
      rowFocus:
        parsed?.rowFocus && Object.getPrototypeOf(parsed.rowFocus) === Object.prototype
          ? parsed.rowFocus
          : {},
      zenPanes:
        parsed?.zenPanes && Object.getPrototypeOf(parsed.zenPanes) === Object.prototype
          ? parsed.zenPanes
          : {},
      blankThreads:
        parsed?.blankThreads && Object.getPrototypeOf(parsed.blankThreads) === Object.prototype
          ? parsed.blankThreads
          : {},
    };
  } catch {
    return emptyLocalState();
  }
}

/** Remember the parts of the plane the server deliberately does not roam:
 * row/pane focus and per-pane zen. They are per-install feel state, not the
 * shared arrangement. */
export function writeStudioLocalState(layout: StudioLayout): void {
  if (!import.meta.client) return;
  const state = emptyLocalState();
  state.focusedRow = layout.focusedRow;
  for (const row of layout.rows) {
    if (row.focusedId) state.rowFocus[row.projectPath] = row.focusedId;
    const zen = row.panes.filter((pane) => pane.zen === true).map((pane) => pane.id);
    if (zen.length > 0) state.zenPanes[row.projectPath] = zen;
    const blanks = row.panes
      .map((pane, index) => ({ pane, index }))
      .filter(({ pane }) =>
        pane.kind === "thread" && pane.anchor.kind === "thread" && pane.anchor.threadId === null
      )
      .map(({ pane, index }) => ({ id: pane.id, width: pane.width, index }));
    if (blanks.length > 0) state.blankThreads[row.projectPath] = blanks;
  }
  try {
    localStorage.setItem(LOCAL_STATE_KEY, JSON.stringify(state));
  } catch {
    // best effort, exactly like the compatibility plane itself.
  }
}

/** Reapply this install's focus/zen choices to a server-owned arrangement.
 * Server rows arrive with no focus; a stale local id is ignored when its pane
 * or row no longer exists. */
export function mergeStudioLocalState(layout: StudioLayout): StudioLayout {
  const state = readStudioLocalState();
  const rows = layout.rows.map((row) => {
    const zen = new Set(state.zenPanes[row.projectPath] ?? []);
    const panes = row.panes.map((pane) =>
      zen.has(pane.id) ? { ...pane, zen: true } : pane,
    );
    for (const blank of state.blankThreads[row.projectPath] ?? []) {
      if (panes.some((pane) => pane.id === blank.id)) continue;
      const pane = {
        id: blank.id,
        kind: "thread" as const,
        anchor: { kind: "thread" as const, threadId: null },
        width: blank.width,
      };
      panes.splice(Math.min(blank.index, panes.length), 0, pane);
    }
    const rememberedFocus = state.rowFocus[row.projectPath] ?? null;
    const focusedId = panes.some((pane) => pane.id === rememberedFocus) ? rememberedFocus : null;
    return { ...row, panes, focusedId };
  });
  const focusedRow = rows.some((row) => row.projectPath === state.focusedRow)
    ? state.focusedRow
    : null;
  return { ...layout, rows, focusedRow };
}
