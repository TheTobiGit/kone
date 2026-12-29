import { ref } from "vue";

// Canonical T3 attachments live behind short-lived asset URLs rather than
// kone's attachment:// local store. Resolution is shared and cached briefly so
// a transcript full of thumbnails mints one URL per attachment, while expired
// render passes mint again before the server-side hour-long token expires.
const REMOTE_SOURCE_REFRESH_MS = 25 * 60 * 1000;
const resolved = ref<Record<string, { url: string; at: number }>>({});
const pending = new Set<string>();

export function attachmentSource(attachmentId: string): string {
  const local = `attachment://${attachmentId}`;
  const cached = resolved.value[attachmentId];
  if (cached && Date.now() - cached.at < REMOTE_SOURCE_REFRESH_MS) return cached.url;
  if (typeof window === "undefined" || pending.has(attachmentId)) return cached?.url ?? local;
  const resolve = window.koneDesktop?.agent?.getAttachmentUrl;
  if (!resolve) return local;
  pending.add(attachmentId);
  void resolve(attachmentId)
    .then((url) => {
      if (!url) return;
      resolved.value = { ...resolved.value, [attachmentId]: { url, at: Date.now() } };
    })
    .catch(() => undefined)
    .finally(() => pending.delete(attachmentId));
  return cached?.url ?? local;
}
