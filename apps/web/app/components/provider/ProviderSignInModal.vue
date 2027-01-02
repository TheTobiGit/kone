<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import { HugeiconsIcon } from "@hugeicons/vue";
import {
  AlertCircleIcon,
  CheckmarkCircle02Icon,
  Loading03Icon,
} from "@hugeicons/core-free-icons";
import ProviderLogo from "~/components/provider/ProviderLogo.vue";
import TerminalPane from "~/components/terminal/TerminalPane.vue";
import { useModalExit } from "~/composables/useModalExit";
import { useProviderSignIn } from "~/composables/useProviderSignIn";
import { useSignInRun } from "~/composables/useSignInRun";
import { useCanonicalSignInRun } from "~/composables/useCanonicalSignInRun";
import { useSound } from "~/composables/useSound";
import { PROVIDER_BRAND } from "~/utils/modelPicker";
import type { ProviderKind } from "~/types/desktop";
import { PROVIDER_LABEL } from "~/utils/usageProviders";
import { signInFooter, type SignInActionId } from "~/utils/signInFooter";

// In-app provider sign-in: run the provider CLI's own login command in a kone
// PTY, right here, and re-read its health when the user says they're done.
// kone never stores a credential — the CLI writes it where it always does —
// and the transcript stays in memory, dropped when the card closes.
//
// Variant A: the house header band, then the LIVE terminal edge to edge, then
// one footer band with a short status and the actions. There is no lede and no
// note — the transcript is the explanation. The run lives in useSignInRun, the
// terminal in TerminalPane, and closing goes through useProviderSignIn().closed()
// so focus returns to whatever opened it.
//
// The same card is mounted twice, and `contained` is the one difference: the
// page shell mounts it over the window (the composer's tray, which is not inside
// settings), and the providers pane mounts it inside its own frame, so a card
// opened from a pane stays in that pane.
//
// The scrim is inert on purpose: a stray click must never kill a login that is
// mid-flight. Escape only closes while focus is outside the terminal — inside
// it, every key belongs to the CLI (opencode's provider menu uses arrows and
// Escape), with Shift+Tab the one way back out for a keyboard user.

const props = defineProps<{
  provider: ProviderKind;
  /** Cover the settings pane that hosts this copy instead of the window. */
  contained?: boolean;
}>();

const brand = PROVIDER_BRAND[props.provider];
const label = PROVIDER_LABEL[props.provider];
const titleId = useId();
const hintId = useId();

const signIn = useSignInRun({ provider: props.provider, label });
const canonicalSignIn = useCanonicalSignInRun({ provider: props.provider, label });
/** Canonical mode: the server owns the auth flow and this card renders its
 *  interactions (browser consent, callback paste, terminal relay, credential
 *  forms). Available only in T3-direct mode; the desktop shell keeps the PTY
 *  path because it actually works there. */
const useCanonical = computed(
  () => import.meta.client && window.koneDesktop?.canonicalSignIn?.available === true,
);
// The card reads the state and the resolved command; everything else it does
// goes back through the run (`signIn.stop()`, `signIn.check()`).
const { state, command, copied, display, finish, live, session, settled } = signIn;

const { shown, closing, dismiss } = useModalExit();
const { closed, ticket } = useProviderSignIn();
const myTicket = ticket();
const { cue } = useSound();

const cardEl = ref<HTMLElement | null>(null);
const wellEl = ref<HTMLElement | null>(null);
const paneEl = ref<{ focus: () => void } | null>(null);
const primaryEl = ref<HTMLButtonElement | null>(null);
const headerButtonEl = ref<HTMLButtonElement | null>(null);

// ── the footer, derived once ────────────────────────────────────────────────
// One status line and one action set, both mapped from the same union in
// ~/utils/signInFooter and tested there. The card only turns an action id into
// a handler, so adding a phase adds a case to the pure mapping, not markup.

// ── canonical derivation ────────────────────────────────────────────────────
// The server-driven flow speaks the same phase vocabulary by design, but its
// settled states carry different payloads (a server message, not an exit code
// or a probed ProviderStatus), so the footer derives here instead of through
// signInFooter — same line tones, same button ids, honest copy.
const canon = canonicalSignIn;

const canonicalFooter = computed(() => {
  const phase = canon.phase.value;
  const secondary: Array<{ id: SignInActionId; label: string; variant: "quiet"; disabled?: boolean }> = [];
  const stopBtn = (disabled = false) => ({ id: "stop" as const, label: "Stop", variant: "quiet" as const, disabled });
  let status: { text: string; tone: "idle" | "waiting" | "busy" | "ok" | "danger" | "muted" };
  let primary: { id: SignInActionId; label: string; variant: "primary" | "outline"; disabled?: boolean };
  switch (phase) {
    case "idle":
      status = { text: "Ready", tone: "idle" };
      primary = { id: "run", label: "Sign in", variant: "primary" };
      break;
    case "starting":
      status = { text: "Starting…", tone: "busy" };
      secondary.push(stopBtn(true));
      primary = { id: "run", label: "Sign in", variant: "primary", disabled: true };
      break;
    case "running":
      status = { text: canon.interaction.value?.type === "terminal" ? "Answer in terminal" : "Waiting for browser", tone: "waiting" };
      secondary.push(stopBtn());
      primary = { id: "run", label: "Sign in", variant: "primary", disabled: true };
      break;
    case "checking":
      status = { text: "Verifying…", tone: "busy" };
      secondary.push(stopBtn());
      primary = { id: "run", label: "Sign in", variant: "primary", disabled: true };
      break;
    case "verified":
      status = { text: "Signed in", tone: "ok" };
      primary = { id: "close", label: "Done", variant: "outline" };
      break;
    case "failed":
      status = { text: canon.message.value ?? "Sign-in failed", tone: "danger" };
      primary = { id: "run", label: "Try again", variant: "primary" };
      break;
    case "cancelled":
      status = { text: "Sign-in stopped", tone: "muted" };
      primary = { id: "run", label: "Try again", variant: "primary" };
      break;
  }
  return { status, secondary, primary };
});

const footer = computed(() =>
  useCanonical.value
    ? canonicalFooter.value
    : signInFooter({
        state: state.value,
        finish: finish.value,
        live: live.value,
        copied: copied.value,
      }),
);

/** The dot stands in for an icon in idle, waiting and cancelled. */
const TONE_ICON = {
  busy: { icon: Loading03Icon, class: "signin-spin" },
  ok: { icon: CheckmarkCircle02Icon, class: "signin-ok" },
  danger: { icon: AlertCircleIcon, class: "signin-danger" },
} as const;

const lineIcon = computed(() => {
  const tone = footer.value.status.tone;
  return tone === "busy" || tone === "ok" || tone === "danger" ? TONE_ICON[tone] : null;
});

// ── focus ───────────────────────────────────────────────────────────────────
// Idle opens on the primary action. Once the login starts, the keyboard moves
// into the PTY, because the CLI's own prompts are what needs answering next.
function focusTerminal(): void {
  void nextTick(() => paneEl.value?.focus());
}

watch(session, (next) => {
  if (next) focusTerminal();
});

/** Shift+Tab, handed over by TerminalPane while the keyboard is in the PTY.
 *  xterm keeps every other key for the CLI; this is the one chord that gets a
 *  keyboard user back out of the terminal, onto the card's first control (the
 *  header's Cancel/Close). */
function leaveTerminal(event: KeyboardEvent): boolean {
  if (event.key !== "Tab" || !event.shiftKey) return false;
  event.preventDefault();
  headerButtonEl.value?.focus();
  return true;
}

function focusableEls(): HTMLElement[] {
  const root = cardEl.value;
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>('button:not(:disabled), [href], input, textarea, [tabindex]:not([tabindex="-1"])'));
}

/** True while the keyboard is inside the terminal — the CLI owns every key
 *  there, Escape and Tab included. */
function terminalHasFocus(): boolean {
  const el = document.activeElement;
  return el != null && wellEl.value?.contains(el) === true;
}

function requestClose(): void {
  if (closing.value) return;
  // Kill the CLI now rather than after the exit plays: a login process must
  // not outlive the card that started it.
  void signIn.dispose();
  dismiss(() => closed(myTicket));
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape") {
    if (terminalHasFocus()) return;
    // One Escape, one layer. The settings drawer and the global assistant
    // listen on window too, and this card stands above both; a capture-phase
    // listener that stops the event here closes only the card.
    event.preventDefault();
    event.stopImmediatePropagation();
    requestClose();
    return;
  }
  if (event.key !== "Tab") return;
  // Inside the terminal, Tab is a keystroke for the CLI (completion, forms).
  if (terminalHasFocus()) return;
  const els = focusableEls();
  const first = els[0];
  const last = els[els.length - 1];
  if (!first || !last) return;
  // SAFETY: activeElement is null or the focused element; the trap only
  // compares it against members of `els`, so HTMLElement | null is the domain.
  const active = document.activeElement as HTMLElement | null;
  const inTrap = active != null && els.includes(active);
  const atEdge = event.shiftKey ? active === first : active === last;
  if (atEdge || !inTrap) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

onMounted(async () => {
  // Capture phase: the card is the topmost surface, so its Escape must reach
  // it before the drawer and the assistant below see the same press.
  window.addEventListener("keydown", onKeydown, true);
  void signIn.loadCommand();
  await nextTick();
  // Raise the card a frame after it mounts, so it plays its entrance rather
  // than appearing already in place (the shell holds it invisible until then).
  requestAnimationFrame(() => {
    shown.value = true;
    primaryEl.value?.focus();
  });
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown, true);
  // The page may drop the card without a gesture (project switch, reload):
  // the PTY still has to go with it.
  void signIn.dispose();
});

// ── actions ─────────────────────────────────────────────────────────────────
/** TerminalPane emits bare keystrokes; the registry keys sessions by their
 *  stable strip key, which this card only ever has one of. */
function writeTerminal(data: string): void {
  if (session.value) signIn.write(session.value.key, data);
}

function resizeTerminal(cols: number, rows: number): void {
  if (session.value) signIn.resize(session.value.key, cols, rows);
}

function runLogin(): void {
  cue("toggle");
  void signIn.run();
}

function copyCommand(): void {
  void signIn.copy().then((done) => {
    if (done) cue("copy");
  });
}

/** The mapping names an intent; the card owns the effect. `satisfies` keeps the
 *  literal key set while still proving every action id has a handler. */
const canonicalHandlers = {
  run: () => {
    cue("toggle");
    void canon.start();
  },
  stop: () => void canon.stop(),
  check: () => {},
  copy: () => canon.copyUrl(),
  close: requestClose,
} satisfies Record<SignInActionId, () => void>;

const legacyHandlers = {
  run: runLogin,
  stop: () => void signIn.stop(),
  check: () => void signIn.check(),
  copy: copyCommand,
  close: requestClose,
} satisfies Record<SignInActionId, () => void>;

const handlers = computed(() => (useCanonical.value ? canonicalHandlers : legacyHandlers));

// A verified sign-in is the one outcome worth hearing from across the room;
// the card's own close already has the dismissal cue. A settled state also
// hands the keyboard back to the primary action, since the button the user was
// last on (Stop, Run login) is gone by then.
watch(state, (next, prev) => {
  if (next.phase === "verified" && prev.phase !== "verified") cue("saved");
});
watch(settled, async (done) => {
  if (!done) return;
  await nextTick();
  primaryEl.value?.focus();
});

// ── canonical interaction state ─────────────────────────────────────────────
// Local input boxes for the paste-back callback and terminal relay. Browser
// consent happens inline; the credential form binds one input per field.
const callbackInput = ref("");
const terminalInput = ref("");
const credentialValues = ref<Record<string, string>>({});
const terminalOutputEl = ref<HTMLElement | null>(null);

watch(
  () => canon.interaction.value?.type === "terminal" ? canon.interaction.value.output : null,
  async () => {
    await nextTick();
    terminalOutputEl.value?.scrollTo({ top: terminalOutputEl.value.scrollHeight });
  },
);

function openAuthorizationUrl(): void {
  const url = canon.authorizationUrl.value ?? (canon.interaction.value && "url" in canon.interaction.value ? canon.interaction.value.url : null);
  if (!url) return;
  cue("toggle");
  void canon.respondBrowser("accept");
  window.open(url, "_blank", "noopener,noreferrer");
}

function submitCallback(): void {
  void canon.completeCallback(callbackInput.value);
  callbackInput.value = "";
}

function submitTerminalInput(): void {
  const data = terminalInput.value;
  if (!data) return;
  void canon.writeTerminal(data + "\n");
  terminalInput.value = "";
}

function submitCredentials(): void {
  void canon.submitCredentials({ ...credentialValues.value });
}

function answerPlaintext(allow: boolean): void {
  void canon.respondPlaintext(allow);
}

/** Terminal keys need to reach the relay as typed; Enter submits the line. */
function onTerminalKeydown(event: KeyboardEvent): void {
  if (event.key === "Enter") {
    event.preventDefault();
    submitTerminalInput();
  }
}
</script>

<template>
  <UiModalShell
    v-slot="{ card }"
    :shown="shown"
    scrim="inert"
    :contained="contained"
    class="z-[60] items-end justify-end p-6 max-sm:p-3"
  >
    <div
      ref="cardEl"
      v-bind="card"
      class="modal-card signin-card relative z-20 w-full overflow-hidden"
      :class="{ 'signin-card--contained': contained }"
      role="dialog"
      aria-modal="true"
      :aria-labelledby="titleId"
    >
      <div class="signin-body">
        <!-- Recessed header band with the arc scoops that flow into the walls —
             the picker/approval family signature. -->
        <div class="picker-header">
          <span class="signin-heading">
            <ProviderLogo :brand="brand" :size="16" />
            <span :id="titleId" class="signin-eyebrow">Sign in to {{ label }}</span>
          </span>
          <button ref="headerButtonEl" type="button" class="picker-action text-muted" @click="requestClose">
            {{ live ? "Cancel" : "Close" }}
          </button>
        </div>

        <!-- The body IS the terminal: no lede, no inset well, edge to edge
             between the two bands, whose scoops round its corners. Its height
             is fixed, so the card never moves between states. -->
        <div ref="wellEl" class="signin-term" role="group" aria-label="Login terminal" :aria-describedby="hintId">
          <!-- Canonical mode: the server runs the flow and streams structured
               interactions; the card renders whichever one is live. -->
          <div v-if="useCanonical" class="signin-canonical">
            <!-- idle: the invitation, mirroring the PTY preview's role. -->
            <div v-if="canon.phase.value === 'idle'" class="signin-preview" aria-hidden="true">
              <div class="signin-preview__cwd">canonical auth</div>
              <div class="signin-preview__cmd">
                <span class="signin-prompt">❯</span> sign in on the server<span class="signin-preview__cursor" />
              </div>
            </div>

            <!-- browser: consent, the link, and the paste-back when the flow
                 expects the final redirect or one-time code. -->
            <div v-else-if="canon.interaction.value?.type === 'browser'" class="signin-flow">
              <p class="signin-flow__lede">Finish sign-in in your browser.</p>
              <div class="signin-flow__row">
                <button type="button" class="signin-primary" @click="openAuthorizationUrl">Open browser</button>
                <button type="button" class="picker-action text-muted" @click="canon.copyUrl()">
                  {{ canon.copied.value ? "Copied" : "Copy link" }}
                </button>
              </div>
              <div v-if="canon.interaction.value.acceptsCallback" class="signin-flow__paste">
                <label class="signin-flow__label" for="signin-callback">
                  Paste the {{ canon.interaction.value.callbackKind === "code" ? "code" : "redirect URL" }} here
                </label>
                <div class="signin-flow__row">
                  <input
                    id="signin-callback"
                    v-model="callbackInput"
                    type="text"
                    class="signin-flow__input"
                    autocomplete="off"
                    spellcheck="false"
                    @keydown.enter.prevent="submitCallback"
                  />
                  <button type="button" class="picker-action text-muted" :disabled="!callbackInput.trim()" @click="submitCallback">
                    Submit
                  </button>
                </div>
              </div>
            </div>

            <!-- deviceCode: the code is the artifact; the URL is where it goes. -->
            <div v-else-if="canon.interaction.value?.type === 'deviceCode'" class="signin-flow">
              <p class="signin-flow__lede">Enter this code at the verification page.</p>
              <p class="signin-flow__code">{{ canon.interaction.value.userCode }}</p>
              <div class="signin-flow__row">
                <button type="button" class="signin-primary" @click="openAuthorizationUrl">Open verification page</button>
                <button type="button" class="picker-action text-muted" @click="canon.copyUrl()">
                  {{ canon.copied.value ? "Copied" : "Copy link" }}
                </button>
              </div>
            </div>

            <!-- terminal: read-only relay output plus a line input whose
                 contents go to the server's CLI byte-for-byte. -->
            <div v-else-if="canon.interaction.value?.type === 'terminal'" class="signin-flow signin-flow--terminal">
              <pre ref="terminalOutputEl" class="signin-flow__output">{{ canon.interaction.value.output }}</pre>
              <div class="signin-flow__row">
                <input
                  v-model="terminalInput"
                  type="text"
                  class="signin-flow__input"
                  autocomplete="off"
                  spellcheck="false"
                  aria-label="Terminal input"
                  @keydown="onTerminalKeydown"
                />
                <button type="button" class="picker-action text-muted" :disabled="!terminalInput" @click="submitTerminalInput">
                  Send
                </button>
              </div>
            </div>

            <!-- credentials: one input per field, secret fields masked. -->
            <div v-else-if="canon.interaction.value?.type === 'credentials'" class="signin-flow">
              <p class="signin-flow__lede">Enter your credentials.</p>
              <div v-for="field in canon.interaction.value.fields" :key="field.name" class="signin-flow__field">
                <label class="signin-flow__label" :for="`signin-cred-${field.name}`">{{ field.label }}</label>
                <input
                  :id="`signin-cred-${field.name}`"
                  v-model="credentialValues[field.name]"
                  :type="field.secret ? 'password' : 'text'"
                  class="signin-flow__input"
                  autocomplete="off"
                  spellcheck="false"
                />
              </div>
              <div class="signin-flow__row">
                <button type="button" class="signin-primary" @click="submitCredentials">Submit</button>
              </div>
            </div>

            <!-- plaintextStorage: consent to store the credential unencrypted. -->
            <div v-else-if="canon.interaction.value?.type === 'plaintextStorage'" class="signin-flow">
              <p class="signin-flow__lede">
                This server cannot store credentials securely. Continue and store the credential unencrypted?
              </p>
              <div class="signin-flow__row">
                <button type="button" class="signin-primary" @click="answerPlaintext(true)">Allow</button>
                <button type="button" class="picker-action text-muted" @click="answerPlaintext(false)">Refuse</button>
              </div>
            </div>

            <!-- in flight but between interactions: starting or verifying. -->
            <div v-else-if="canon.active.value" class="signin-flow">
              <p class="signin-flow__lede">{{ canon.phase.value === "checking" ? "Verifying…" : "Starting…" }}</p>
            </div>

            <!-- settled states: the footer line carries the verdict; the body
                 just rests. -->
            <div v-else class="signin-preview" aria-hidden="true">
              <div class="signin-preview__cwd">{{ canon.phase.value === "verified" ? "signed in" : canon.phase.value }}</div>
              <div class="signin-preview__cmd">
                <span class="signin-prompt">❯</span> {{ canon.message.value ?? "" }}
              </div>
            </div>
          </div>

          <!-- Legacy PTY mode, unchanged. -->
          <template v-else>
            <TerminalPane
              v-if="session"
              ref="paneEl"
              :session="session"
              :escape-key="leaveTerminal"
              screen-reader-mode
              aria-label="Sign-in terminal input"
              :aria-described-by="hintId"
              @write="writeTerminal"
              @resize="resizeTerminal"
            />
            <!-- Nothing started: the terminal shows the command at its prompt, as
                 if it had been typed and was waiting for Enter. Not once the card
                 is exiting — the PTY is already gone, and the prompt popping back
                 in would flash under the fade. -->
            <div v-else-if="!closing" class="signin-preview" aria-hidden="true">
              <div class="signin-preview__cwd">{{ command?.cwd ?? "~" }}</div>
              <div class="signin-preview__cmd">
                <span class="signin-prompt">❯</span> {{ display }}<span class="signin-preview__cursor" />
              </div>
            </div>
          </template>
          <p :id="hintId" class="signin-hint">{{ useCanonical ? "" : "Shift+Tab leaves the terminal." }}</p>
        </div>

        <!-- Footer band, welded to the card's lower edge with the scoops
             flowing up into the walls (the picker footer family). -->
        <div class="picker-footer">
          <span class="signin-stateline" aria-live="polite">
            <HugeiconsIcon
              v-if="lineIcon"
              :class="lineIcon.class"
              :icon="lineIcon.icon"
              :size="13"
              :stroke-width="2"
              aria-hidden="true"
            />
            <span v-else class="signin-dot" :class="{ 'signin-dot--waiting': footer.status.tone === 'waiting' }" aria-hidden="true" />
            <span class="signin-stateline__text">{{ footer.status.text }}</span>
          </span>

          <div class="signin-actions">
            <button
              v-for="action in footer.secondary"
              :key="action.id"
              type="button"
              class="picker-action text-muted"
              :disabled="action.disabled"
              @click="handlers[action.id]"
            >{{ action.label }}</button>
            <button
              ref="primaryEl"
              type="button"
              :class="footer.primary.variant === 'outline' ? 'signin-done' : 'signin-primary'"
              :disabled="footer.primary.disabled"
              @click="handlers[footer.primary.id]"
            >{{ footer.primary.label }}</button>
          </div>
        </div>
      </div>
    </div>
  </UiModalShell>
</template>

<style scoped>
.modal-card {
  background: var(--panel);
  border-radius: 18px;
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--ink) 8%, transparent);
  display: flex;
  flex-direction: column;
}
/* Anchored bottom-right like mockup 01a; a full-width card on a phone. The
   height is a ceiling, not a size: on a short viewport (or at zoom) the card
   shrinks with the terminal instead of pushing the header/Close or footer off
   the edge. The overlay's own padding is the 3rem / 1.5rem removed here. */
.signin-card {
  width: 100%;
  max-width: 560px;
  max-height: calc(100dvh - 3rem);
}
@media (max-width: 639px) {
  .signin-card { max-height: calc(100dvh - 1.5rem); }
}
/* A pane-hosted card is ceilinged by the pane, not the viewport: the overlay is
   `absolute inset-0`, so a percentage is the pane. Its padding is already
   outside the box a percentage resolves against, and this comes after the phone
   rule so a narrow viewport never reaches a pane. */
.signin-card--contained {
  max-height: 100%;
}

.signin-body {
  --band-bg: var(--band);
  --band-arc: 14px;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
}

/* ── header band ──────────────────────────────────────────────────────────── */
.picker-header {
  position: relative;
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.625rem 1rem;
  background-color: var(--band-bg);
  /* The scoops sit over the terminal below; the band owns its own corners. */
  z-index: 1;
}
.picker-header::before, .picker-header::after {
  content: "";
  position: absolute;
  width: var(--band-arc);
  height: var(--band-arc);
  top: 100%;
  pointer-events: none;
}
.picker-header::before {
  left: 0;
  background: radial-gradient(circle at bottom right, transparent var(--band-arc), var(--band-bg) 0);
}
.picker-header::after {
  right: 0;
  background: radial-gradient(circle at bottom left, transparent var(--band-arc), var(--band-bg) 0);
}

.signin-heading { display: inline-flex; align-items: center; gap: 0.5rem; min-width: 0; }
.signin-eyebrow {
  font-family: var(--font-mono, ui-monospace, "SF Mono", Menlo, monospace);
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.02em;
  text-transform: uppercase;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* ── body: the terminal, edge to edge ────────────────────────────────────── */
/* A preferred 19rem (17rem on a phone), not a fixed height: the terminal is
   the flex item that gives way when the card hits its viewport ceiling, so the
   header and footer always stay on screen. */
.signin-term {
  box-sizing: border-box;
  flex: 1 1 19rem;
  min-height: 0;
  padding: 18px 18px 14px;
  background: var(--term-bg);
  overflow: hidden;
  min-width: 0;
}
@media (max-width: 519px) {
  .signin-term { flex-basis: 17rem; padding: 16px 14px 12px; }
}

/* The idle preview speaks the terminal's face, so the body reads as a terminal
   that simply hasn't run anything yet. */
.signin-preview {
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-family: var(--font-mono, ui-monospace, "SF Mono", Menlo, monospace);
  font-size: 12.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow: hidden;
}
.signin-preview__cwd { color: var(--faint); }
.signin-preview__cmd { color: var(--term-ink, var(--ink)); overflow-wrap: anywhere; }
.signin-prompt { color: var(--ok); }
.signin-preview__cursor {
  display: inline-block;
  width: 0.62em;
  height: 1.05em;
  margin-inline-start: 2px;
  vertical-align: text-bottom;
  background: var(--term-cursor, var(--accent));
  opacity: 0.85;
}

/* Screen-reader-only: the terminal's way out, spoken with the region. */
.signin-hint {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

/* ── footer band ─────────────────────────────────────────────────────────── */
.picker-footer {
  position: relative;
  display: flex;
  flex: none;
  align-items: center;
  /* A row when the card has room, two when it doesn't: the status line wraps
     and the actions drop to their own row, never off the edge. */
  flex-wrap: wrap;
  gap: 1rem;
  row-gap: 8px;
  padding: 0.625rem 1rem;
  background-color: var(--band-bg);
  z-index: 1;
}
.picker-footer::before, .picker-footer::after {
  content: "";
  position: absolute;
  width: var(--band-arc);
  height: var(--band-arc);
  bottom: 100%;
  pointer-events: none;
}
.picker-footer::before {
  left: 0;
  background: radial-gradient(circle at top right, transparent var(--band-arc), var(--band-bg) 0);
}
.picker-footer::after {
  right: 0;
  background: radial-gradient(circle at top left, transparent var(--band-arc), var(--band-bg) 0);
}

.signin-stateline {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  /* 8rem: at a phone width the status drops onto its own row above the
     actions, as in A-10; on a wide card it grows into the spare room. */
  flex: 1 1 8rem;
  min-width: 0;
  font-size: 12.5px;
  line-height: 1.35;
  color: var(--ink-soft);
}
.signin-stateline__text { min-width: 0; overflow-wrap: anywhere; }

.signin-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--faint);
  flex: none;
}
/* The waiting beat: amber, with the 3px halo from 01a. */
.signin-dot--waiting {
  background: var(--warn);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--warn) 22%, transparent);
  animation: signin-pulse 1.8s ease-in-out infinite;
}

.signin-ok,
.signin-danger,
.signin-spin {
  flex: none;
}
.signin-ok { color: var(--ok); }
.signin-danger { color: var(--danger); }
.signin-spin { color: var(--muted); animation: signin-spin 1s linear infinite; }

.signin-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 1.1rem;
  row-gap: 8px;
  margin-inline-start: auto;
  flex: none;
  /* On a phone the actions are wider than the band; let them wrap inside
     themselves rather than push the card's scroll width past its edge. */
  max-width: 100%;
}

/* Text actions — no fill, quiet hover fade, the pickers' treatment. */
.picker-action {
  display: inline-flex;
  align-items: center;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: -0.01em;
  white-space: nowrap;
  cursor: pointer;
  transition: opacity 0.18s ease;
}
.picker-action:hover:not(:disabled) {
  opacity: 0.7;
}
.picker-action:disabled {
  cursor: default;
  opacity: 0.4;
}
.text-muted { color: var(--muted); }

/* Pills: the primary is the one filled one in the card — mockup 01a's Run
   login; Done, in the verified state, is 01b's outlined twin. */
.signin-primary,
.signin-done {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 999px;
  padding: 6px 14px;
  font-size: 12.5px;
  font-weight: 600;
  letter-spacing: -0.01em;
  white-space: nowrap;
  cursor: pointer;
  transition: opacity 0.18s ease;
}
.signin-primary { border: 0; background: var(--ink); color: var(--ground); }
.signin-primary:hover:not(:disabled) { opacity: 0.85; }
.signin-primary:disabled { cursor: default; opacity: 0.4; }
.signin-done { border: 1px solid var(--line); background: transparent; color: var(--ink); }
.signin-done:hover { opacity: 0.7; }

@keyframes signin-spin {
  to {
    transform: rotate(360deg);
  }
}
@keyframes signin-pulse {
  50% {
    box-shadow: 0 0 0 5px color-mix(in srgb, var(--warn) 8%, transparent);
  }
}
/* The shell shortens its own motion; the card's pulse and spinner hold still. */
@media (prefers-reduced-motion: reduce) {
  .signin-spin,
  .signin-dot--waiting {
    animation: none;
  }
}

/* ── canonical flow body ──────────────────────────────────────────────────── */
.signin-canonical {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
}
.signin-flow {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  padding: 1rem;
  flex: 1 1 auto;
  min-height: 0;
}
.signin-flow--terminal { min-height: 12rem; }
.signin-flow__lede {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--ink);
}
.signin-flow__row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
.signin-flow__paste {
  display: flex;
  flex-direction: column;
  gap: 0.375rem;
}
.signin-flow__label {
  font-size: 0.75rem;
  color: var(--muted);
}
.signin-flow__input {
  flex: 1 1 auto;
  min-width: 0;
  padding: 0.375rem 0.5rem;
  font-family: var(--font-mono, ui-monospace, "SF Mono", Menlo, monospace);
  font-size: 0.8125rem;
  color: var(--ink);
  background: color-mix(in srgb, var(--ink) 4%, transparent);
  border: 1px solid color-mix(in srgb, var(--ink) 12%, transparent);
  border-radius: 8px;
  outline: none;
}
.signin-flow__input:focus {
  border-color: color-mix(in srgb, var(--ink) 28%, transparent);
}
.signin-flow__code {
  margin: 0;
  font-family: var(--font-mono, ui-monospace, "SF Mono", Menlo, monospace);
  font-size: 1.5rem;
  letter-spacing: 0.15em;
  color: var(--ink);
  text-align: center;
  padding: 0.5rem;
  background: color-mix(in srgb, var(--ink) 4%, transparent);
  border-radius: 8px;
}
.signin-flow__output {
  flex: 1 1 auto;
  min-height: 6rem;
  max-height: 16rem;
  overflow-y: auto;
  margin: 0;
  padding: 0.625rem 0.75rem;
  font-family: var(--font-mono, ui-monospace, "SF Mono", Menlo, monospace);
  font-size: 0.75rem;
  line-height: 1.5;
  color: var(--ink);
  white-space: pre-wrap;
  word-break: break-all;
  background: color-mix(in srgb, var(--ink) 4%, transparent);
  border-radius: 8px;
}
.signin-flow__field {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}

</style>
