<script setup lang="ts">
import { onMounted, ref } from "vue";
import { Link01Icon } from "@hugeicons/core-free-icons";
import SettingsPageShell from "~/components/settings/SettingsPageShell.vue";

// Pairing settings for the canonical T3 control-plane server. The one-time
// link/code is consumed into a key-bound DPoP session; it is never stored as a
// reusable bearer token.

const props = defineProps<{ open: boolean }>();
defineEmits<{ back: [] }>();

const connection = useT3Connection();
const pairingInput = ref("");
const notice = ref("");

onMounted(() => void connection.refresh());

async function submitPairing() {
  notice.value = "";
  if (!(await connection.pair(pairingInput.value))) return;
  pairingInput.value = "";
  notice.value = "Paired. Reloading so the direct T3 transport uses this device session…";
  window.setTimeout(() => window.location.reload(), 450);
}

async function forgetPairing() {
  notice.value = "";
  if (!(await connection.forget())) return;
  notice.value = "This device pairing was forgotten. Reloading…";
  window.setTimeout(() => window.location.reload(), 450);
}
</script>

<template>
  <SettingsPageShell
    :open="props.open"
    breadcrumb="Ecosystem / T3 server"
    :breadcrumb-icon="Link01Icon"
    label="T3 server settings"
    @back="$emit('back')"
  >
    <div class="t3c">
      <section class="t3c__card" aria-labelledby="t3-connection-status">
        <div class="t3c__row">
          <span class="t3c__label">Server</span>
          <span class="t3c__value">{{ connection.serverUrl.value || "Not configured" }}</span>
        </div>
        <div class="t3c__row" id="t3-connection-status">
          <span class="t3c__label">This device</span>
          <span class="t3c__status" :class="{ 't3c__status--paired': connection.paired.value }">
            {{ connection.paired.value ? "Paired" : "Not paired" }}
          </span>
        </div>
      </section>

      <section v-if="!connection.paired.value" class="t3c__card" aria-labelledby="t3-pair-title">
        <h3 id="t3-pair-title">Pair this device</h3>
        <p>
          Paste the pairing link or one-time code shown by the T3 server. Kone exchanges it once for a
          renewable key-bound session on this device.
        </p>
        <label class="t3c__field">
          <span>Pairing link or code</span>
          <textarea
            v-model="pairingInput"
            rows="4"
            autocomplete="off"
            spellcheck="false"
            placeholder="https://server/pair#token=…"
            :disabled="connection.busy.value"
          />
        </label>
        <button
          type="button"
          class="t3c__action"
          :disabled="connection.busy.value || !pairingInput.trim()"
          @click="submitPairing"
        >
          {{ connection.busy.value ? "Pairing…" : "Pair device" }}
        </button>
      </section>

      <section v-else class="t3c__card" aria-labelledby="t3-forget-title">
        <h3 id="t3-forget-title">Forget this device</h3>
        <p>
          Removes the local key-bound session from kone. The server may still list the device session
          until it expires or is revoked there.
        </p>
        <button
          type="button"
          class="t3c__action t3c__action--danger"
          :disabled="connection.busy.value"
          @click="forgetPairing"
        >
          {{ connection.busy.value ? "Forgetting…" : "Forget pairing" }}
        </button>
      </section>

      <p v-if="connection.error.value" class="t3c__error" role="alert">{{ connection.error.value }}</p>
      <p v-if="notice" class="t3c__notice" role="status">{{ notice }}</p>
    </div>

    <template #foot>
      Pairing links are one-time bootstrap credentials. Kone keeps only a renewable DPoP session whose
      private key cannot be exported from this browser.
    </template>
  </SettingsPageShell>
</template>

<style scoped>
.t3c {
  display: flex;
  flex-direction: column;
  gap: 18px;
  max-width: 560px;
  padding-block: 8px 24px;
}

.t3c__card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border-radius: 16px;
  background: color-mix(in srgb, var(--ink) 5%, transparent);
}

.t3c__card h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--ink);
}

.t3c__card p {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.55;
  color: var(--muted);
}

.t3c__row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  min-width: 0;
}

.t3c__label {
  flex-shrink: 0;
  font-size: 13px;
  color: var(--muted);
}

.t3c__value {
  min-width: 0;
  overflow: hidden;
  font-size: 13px;
  color: var(--ink);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.t3c__status {
  font-size: 13px;
  color: var(--muted);
}

.t3c__status--paired {
  color: var(--accent);
}

.t3c__field {
  display: flex;
  flex-direction: column;
  gap: 7px;
  font-size: 13px;
  color: var(--muted);
}

.t3c__field textarea {
  width: 100%;
  resize: vertical;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--ink) 12%, transparent);
  border-radius: 12px;
  outline: none;
  background: var(--surface);
  color: var(--ink);
  font: inherit;
  line-height: 1.45;
}

.t3c__field textarea:focus {
  border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 18%, transparent);
}

.t3c__action {
  align-self: flex-start;
  padding: 8px 13px;
  border-radius: 999px;
  background: var(--ink);
  color: var(--surface);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}

.t3c__action:disabled {
  cursor: default;
  opacity: 0.45;
}

.t3c__action--danger {
  background: color-mix(in srgb, var(--ink) 10%, transparent);
  color: var(--ink);
}

.t3c__error,
.t3c__notice {
  margin: 0;
  font-size: 13px;
  line-height: 1.45;
}

.t3c__error {
  color: var(--danger, #b42318);
}

.t3c__notice {
  color: var(--accent);
}
</style>
