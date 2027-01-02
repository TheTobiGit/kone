import { computed, ref } from "vue";
import type {
  CanonicalAuthInteraction,
  CanonicalAuthState,
  CanonicalSignInApi,
  ProviderKind,
} from "~/types/desktop";
import { PROVIDER_LOGIN } from "~/utils/providerLogin";

// The canonical sign-in driver: the same card-facing shape useSignInRun
// exposes, backed by the server-side auth state machine instead of a local
// PTY. The server runs the flow — browser redirects, terminal-relayed CLI
// logins, credential forms — and streams typed CanonicalAuthState; this
// composable interprets that stream into the phases the modal already knows
// how to render, and translates the card's actions back into auth.respond
// calls. Wire parsing happened at the bridge boundary.
//
// Canonical phases map onto the card's: starting → starting, waiting →
// running (the flow is live and interacting), verifying → checking,
// succeeded → verified once the follow-up probe lands, failed/cancelled as
// themselves. PTY concepts (exit codes, process liveness) have no canonical
// meaning; a live flow is simply the active phase.

export type UseCanonicalSignInRunOptions = {
  provider: ProviderKind;
  label: string;
};

export function useCanonicalSignInRun(options: UseCanonicalSignInRunOptions) {
  const provider = options.provider;
  const instanceId = provider;

  const phase = ref<"idle" | "starting" | "running" | "checking" | "verified" | "failed" | "cancelled">("idle");
  const message = ref<string | null>(null);
  const interaction = ref<CanonicalAuthInteraction | null>(null);
  const methods = ref<Array<{ id: string; name: string; description: string | null; type: string }>>([]);
  const authorizationUrl = ref<string | null>(null);
  const copied = ref(false);

  let flowId: string | null = null;
  let stopStream: (() => void) | null = null;
  let disposed = false;
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  const api = (): CanonicalSignInApi | undefined =>
    import.meta.client ? window.koneDesktop?.canonicalSignIn : undefined;

  const display = computed(() => PROVIDER_LOGIN[provider]?.display ?? "");
  const finish = computed(() => PROVIDER_LOGIN[provider]?.finish ?? "browser");
  /** The card's Stop button has something to kill in these phases. */
  const active = computed(() => phase.value === "starting" || phase.value === "running" || phase.value === "checking");
  const settled = computed(() => phase.value === "verified" || phase.value === "failed" || phase.value === "cancelled");
  const live = computed(() => active.value);

  function applyState(state: CanonicalAuthState): void {
    if (disposed) return;
    if (state.flowId) flowId = state.flowId;
    if (state.methods.length > 0) methods.value = state.methods;
    if (state.authorizationUrl) authorizationUrl.value = state.authorizationUrl;
    interaction.value = state.interaction;
    if (state.message) message.value = state.message;
    switch (state.phase) {
      case "starting":
        phase.value = "starting";
        break;
      case "waiting":
        phase.value = "running";
        break;
      case "verifying":
        phase.value = "checking";
        interaction.value = null;
        break;
      case "succeeded":
        interaction.value = null;
        void finishSuccess();
        break;
      case "failed":
        phase.value = "failed";
        break;
      case "cancelled":
        phase.value = "cancelled";
        interaction.value = null;
        break;
      case "idle":
        break;
    }
  }

  async function finishSuccess(): Promise<void> {
    // The server's own `verifying` phase already is the probe — canonical auth
    // confirms the credential server-side before reporting success, so there is
    // no PTY-era confirmatory re-check to run here.
    if (!disposed) phase.value = "verified";
  }

  /** Open the flow: subscribe first so no early state is missed, then start. */
  async function start(methodId?: string): Promise<void> {
    const signIn = api();
    if (!signIn?.available) {
      phase.value = "failed";
      message.value = "Canonical sign-in is not available in this mode.";
      return;
    }
    if (active.value) return;
    phase.value = "starting";
    message.value = null;
    authorizationUrl.value = null;
    interaction.value = null;
    stopStream?.();
    stopStream = signIn.subscribe(instanceId, applyState);
    try {
      applyState(await signIn.start(instanceId, methodId));
    } catch (error) {
      if (!disposed) {
        phase.value = "failed";
        message.value = error instanceof Error ? error.message : "Sign-in failed to start.";
      }
    }
  }

  async function stop(): Promise<void> {
    const signIn = api();
    if (signIn && flowId) {
      try {
        await signIn.cancel({ instanceId, flowId });
      } catch {
        // The cancel is best-effort; the server cap ends the flow regardless.
      }
    }
    if (!disposed) phase.value = "cancelled";
  }

  /** Browser interaction answers: consent to open the URL, or decline it. */
  async function respondBrowser(action: "accept" | "decline"): Promise<void> {
    const signIn = api();
    const current = interaction.value;
    if (!signIn || !flowId || !current) return;
    applyState(
      await signIn.respond({
        instanceId,
        flowId,
        interactionId: current.id,
        response: { type: "browser", action },
      }),
    );
  }

  /** The pasted callback (final redirect URL or one-time code). */
  async function completeCallback(text: string): Promise<void> {
    const signIn = api();
    const trimmed = text.trim();
    if (!signIn || !flowId || !trimmed) return;
    applyState(await signIn.complete({ instanceId, flowId, callbackUrl: trimmed }));
  }

  /** Terminal interaction input, relayed byte-for-byte to the server's CLI. */
  async function writeTerminal(data: string): Promise<void> {
    const signIn = api();
    const current = interaction.value;
    if (!signIn || !flowId || !current || current.type !== "terminal" || !data) return;
    applyState(
      await signIn.respond({
        instanceId,
        flowId,
        interactionId: current.id,
        response: { type: "terminal", data },
      }),
    );
  }

  async function submitCredentials(values: Record<string, string>): Promise<void> {
    const signIn = api();
    const current = interaction.value;
    if (!signIn || !flowId || !current) return;
    applyState(
      await signIn.respond({
        instanceId,
        flowId,
        interactionId: current.id,
        response: { type: "credentials", values },
      }),
    );
  }

  async function respondPlaintext(allow: boolean): Promise<void> {
    const signIn = api();
    const current = interaction.value;
    if (!signIn || !flowId || !current) return;
    applyState(
      await signIn.respond({
        instanceId,
        flowId,
        interactionId: current.id,
        response: { type: "plaintextStorage", allow },
      }),
    );
  }

  function copyUrl(): void {
    const url = authorizationUrl.value ?? (interaction.value && "url" in interaction.value ? interaction.value.url : null);
    if (!url || typeof navigator === "undefined") return;
    void navigator.clipboard?.writeText(url).then(() => {
      copied.value = true;
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copied.value = false;
      }, 2000);
    });
  }

  function dispose(): void {
    disposed = true;
    stopStream?.();
    stopStream = null;
    if (copyTimer) clearTimeout(copyTimer);
  }

  return {
    phase: computed(() => phase.value),
    message: computed(() => message.value),
    interaction: computed(() => interaction.value),
    methods: computed(() => methods.value),
    authorizationUrl: computed(() => authorizationUrl.value),
    copied,
    display,
    finish,
    active,
    settled,
    live,
    start,
    stop,
    respondBrowser,
    completeCallback,
    writeTerminal,
    submitCredentials,
    respondPlaintext,
    copyUrl,
    dispose,
  };
}
