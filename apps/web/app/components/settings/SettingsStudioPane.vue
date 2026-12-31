<script setup lang="ts">
import { onMounted, ref } from "vue";
import { DashboardSquare01Icon } from "@hugeicons/core-free-icons";
import SettingsPageShell from "~/components/settings/SettingsPageShell.vue";
import SettingsInlineChoice from "~/components/settings/SettingsInlineChoice.vue";
import { usePaneWidthPrefs } from "~/composables/usePaneWidthPrefs";
import type { PaneKind } from "~/types/studio";
import { CENTER_MODES, LADDER_PX, type CenterMode } from "~/utils/stripScroll";

// The Studio page — how the board behaves: when the strip recentres on the
// column you focus, how wide each kind of pane opens, and how long an unused
// worktree stays on disk.
//
// All defaults and feel, not live state: a pane already on the board keeps the
// width it was given, and a thread keeps its worktree while it's worked in.

defineProps<{ open: boolean }>();
defineEmits<{ back: [] }>();

// ── thread strip ──────────────────────────────────────────────────────────────
// The same module-scope ref the strip reads, so a pick here steers the board
// live. The labels come from CENTER_MODES, the strip's own names for them.
const { centerMode } = useStripPrefs();
const CENTER_OPTIONS = CENTER_MODES.map((m) => ({ id: m.value, label: m.label }));
function chooseCenter(id: string) {
  const mode = CENTER_MODES.find((m) => m.value === id);
  if (mode) centerMode.value = mode.value satisfies CenterMode;
}

// ── default pane widths ───────────────────────────────────────────────────────
// What width a newly opened pane takes, per kind. A pane already on the board
// keeps the width it was given — these only seed the next one, and they're the
// strip's own rungs, so a choice here is the width the strip will actually use.
const { paneWidths, defaultWidth, setDefaultWidth } = usePaneWidthPrefs();

const WIDTH_OPTIONS = LADDER_PX.map((px, i) => ({ id: String(i), label: `${px}px` }));

/** One row per kind, named for the thing it opens rather than its internal kind.
 *  `paneName` is the same thing in a sentence, for the control's aria label. */
const WIDTH_ROWS: { kind: PaneKind; title: string; paneName: string }[] = [
  { kind: "thread", title: "Chat width", paneName: "chat pane" },
  { kind: "terminal", title: "Terminal width", paneName: "terminal" },
  { kind: "scratchpad", title: "Scratchpad width", paneName: "scratchpad" },
];

/** Read through the stored record so a change re-renders the row. */
function widthValue(kind: PaneKind): string {
  void paneWidths.value;
  return String(defaultWidth(kind));
}

function chooseWidth(kind: PaneKind, id: string) {
  setDefaultWidth(kind, Number(id));
}

</script>

<template>
  <SettingsPageShell
    :open="open"
    breadcrumb="Workspaces / Studio"
    :breadcrumb-icon="DashboardSquare01Icon"
    label="Studio settings"
    @back="$emit('back')"
  >
    <div class="srow__group">
      <h2 class="srow__heading">Thread strip</h2>
      <div class="srow__rows">
        <div class="srow__row">
          <h3 class="srow__title">Center focused column</h3>

          <SettingsInlineChoice
            :options="CENTER_OPTIONS"
            :value="centerMode"
            :tabbable="open"
            setting="when the strip centres the focused column"
            @pick="chooseCenter"
          />
        </div>
      </div>
    </div>

    <!-- Panes — how wide each kind opens. The rungs are the strip's own, so a
         choice here is the width the board will actually use. -->
    <div class="srow__group">
      <h2 class="srow__heading">Panes</h2>
      <div class="srow__rows">
        <div v-for="row in WIDTH_ROWS" :key="row.kind" class="srow__row">
          <h3 class="srow__title">{{ row.title }}</h3>

          <SettingsInlineChoice
            :options="WIDTH_OPTIONS"
            :value="widthValue(row.kind)"
            :tabbable="open"
            :setting="`the width a new ${row.paneName} opens at`"
            @pick="(id) => chooseWidth(row.kind, id)"
          />
        </div>
      </div>
    </div>

    <template #foot>
      Pane widths are defaults — a pane already on the board keeps the width it was given. The
      strip's centring applies as soon as you pick it.
    </template>
  </SettingsPageShell>
</template>

<style scoped src="./settingsRows.css"></style>
