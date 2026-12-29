import { computed, ref } from "vue";
import { createT3DpopSession, type T3DpopSession } from "~/utils/t3DpopSession";

// Shared pairing state for the canonical T3 server. The credential itself stays
// inside t3DpopSession's IndexedDB store; this composable only exposes whether
// this browser/device is paired and the actions that change that.

const paired = ref(false);
const checked = ref(false);
const busy = ref(false);
const error = ref<string | null>(null);
let session: T3DpopSession | undefined;
let sessionUrl = "";

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : "T3 pairing failed";
}

export function useT3Connection() {
  const config = useRuntimeConfig();
  const enabled = computed(() => config.public.koneBackend === "t3");
  const serverUrl = computed(() => config.public.t3ServerUrl?.trim() ?? "");

  function currentSession(): T3DpopSession | undefined {
    if (!import.meta.client || !serverUrl.value) return undefined;
    if (!session || sessionUrl !== serverUrl.value) {
      session = createT3DpopSession({ httpBaseUrl: serverUrl.value });
      sessionUrl = serverUrl.value;
    }
    return session;
  }

  async function refresh(): Promise<void> {
    const active = currentSession();
    if (!active) {
      paired.value = false;
      checked.value = true;
      return;
    }
    paired.value = await active.hasSession().catch(() => false);
    checked.value = true;
  }

  async function pair(input: string): Promise<boolean> {
    const active = currentSession();
    if (!active) {
      error.value = "Set a T3 server URL before pairing.";
      return false;
    }
    busy.value = true;
    error.value = null;
    try {
      await active.pair(input);
      paired.value = true;
      window.dispatchEvent(new Event("kone:t3-pairing-changed"));
      return true;
    } catch (cause) {
      error.value = errorMessage(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function forget(): Promise<boolean> {
    busy.value = true;
    error.value = null;
    try {
      await currentSession()?.clear();
      paired.value = false;
      window.dispatchEvent(new Event("kone:t3-pairing-changed"));
      return true;
    } catch (cause) {
      error.value = errorMessage(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  return {
    enabled,
    serverUrl,
    paired,
    checked,
    busy,
    error,
    refresh,
    pair,
    forget,
  };
}
