// oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-conditional-empty-object-spread
// T3 provider config is a versioned wire boundary; this module converts the
// fields kone consumes while keeping unknown forward-compatible data structural.

type Wire = any;

export type T3BridgeProviderKind = "codex" | "claudeAgent" | "opencode" | "cursor" | "droid" | "cline" | "antigravity";

export const T3_BRIDGE_PROVIDERS: readonly T3BridgeProviderKind[] = [
  "codex",
  "claudeAgent",
  "opencode",
  "cursor",
  "droid",
  "cline",
  "antigravity",
] as const;

const text = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);
const asArray = (value: unknown): Wire[] => (Array.isArray(value) ? value : []);
const asObject = (value: unknown): Wire => (typeof value === "object" && value !== null ? value : {});

export function canonicalT3Provider(instanceId: unknown, replayAsCodex: boolean): T3BridgeProviderKind | undefined {
  const id = text(instanceId);
  for (const provider of T3_BRIDGE_PROVIDERS) if (provider === id) return provider;
  if (replayAsCodex && id === "devReplay") return "codex";
  return undefined;
}

export function t3InstanceForProvider(provider: T3BridgeProviderKind, replayAsCodex: boolean): string {
  if (replayAsCodex && provider === "codex") return "devReplay";
  return provider;
}

export function t3ReasoningDescriptor(descriptors: Wire[]): Wire | undefined {
  return descriptors.find(
    (descriptor) =>
      text(descriptor.type) === "select" &&
      (text(descriptor.role) === "reasoning" || text(descriptor.id) === "effort" || text(descriptor.id) === "reasoningEffort"),
  );
}

function tokenCount(...values: unknown[]): number | undefined {
  for (const value of values) {
    const match = text(value).match(/(\d+(?:\.\d+)?)\s*([km])\b/i);
    if (!match) continue;
    const amount = Number(match[1]);
    if (!Number.isFinite(amount)) continue;
    return Math.round(amount * (match[2]?.toLowerCase() === "m" ? 1_000_000 : 1_000));
  }
  return undefined;
}

function convertModel(model: Wire): Wire {
  const descriptors = asArray(asObject(model.capabilities).optionDescriptors);
  const effort = t3ReasoningDescriptor(descriptors);
  const effortOptions = asArray(asObject(effort).options).filter((option) => text(option.id) !== "default");
  const efforts = effortOptions.map((option) => text(option.id)).filter(Boolean);
  const defaultEffort =
    text(effortOptions.find((option) => option.isDefault === true)?.id) ||
    (text(asObject(effort).currentValue) !== "default" ? text(asObject(effort).currentValue) : "");
  const serviceTier = descriptors.find(
    (descriptor) => text(descriptor.type) === "select" && text(descriptor.id) === "serviceTier",
  );
  const serviceOptions = asArray(asObject(serviceTier).options).filter((option) => text(option.id) !== "default");
  const serviceTiers = serviceOptions
    .map((option) => ({
      id: text(option.id),
      label: text(option.label, text(option.id)),
      ...(text(option.description) ? { description: text(option.description) } : {}),
    }))
    .filter((option) => option.id.length > 0);
  const defaultServiceTier =
    text(serviceOptions.find((option) => option.isDefault === true)?.id) ||
    (serviceOptions.some((option) => text(option.id) === text(asObject(serviceTier).currentValue))
      ? text(asObject(serviceTier).currentValue)
      : "");
  const contextWindow = descriptors.find(
    (descriptor) => text(descriptor.type) === "select" && text(descriptor.id) === "contextWindow",
  );
  const contextWindows = asArray(asObject(contextWindow).options)
    .map((option) => {
      const tokens = tokenCount(option.id, option.label, option.description);
      if (!tokens || !text(option.id)) return undefined;
      return {
        id: text(option.id),
        label: text(option.label, text(option.id)),
        tokens,
        ...(option.isDefault === true ? { isDefault: true } : {}),
      };
    })
    .filter((option) => option !== undefined);
  return {
    id: text(model.slug),
    label: text(model.name, text(model.slug)),
    ...(model.isCustom === true ? { custom: true } : {}),
    ...(efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
    ...(defaultEffort ? { defaultReasoningEffort: defaultEffort } : {}),
    ...(serviceTiers.length > 0 ? { serviceTiers } : {}),
    ...(defaultServiceTier ? { defaultServiceTier } : {}),
    ...(contextWindows.length > 1 ? { contextWindows } : {}),
  };
}

/** Convert T3's canonical provider config into kone's existing picker surface.
 *  Shared by the temporary bridge daemon and the direct T3-native client so the
 *  migration does not fork provider semantics while transports change. */
export type T3ProviderSurface = {
  statuses: Wire[];
  models: Record<string, Wire[]>;
};

export function t3ProviderSurface(config: Wire, replayAsCodex: boolean): T3ProviderSurface {
  const statuses: Wire[] = [];
  const models: Record<string, Wire[]> = {};
  for (const provider of asArray(config.providers)) {
    if (replayAsCodex && provider.instanceId === "codex") continue;
    const canonical = canonicalT3Provider(provider.instanceId, replayAsCodex);
    let source = provider;
    if (!canonical) continue;
    if (replayAsCodex && canonical === "codex") {
      const replay = asArray(config.providers).find((entry) => entry.instanceId === "devReplay");
      if (replay) source = replay;
    }
    const enabled = source.enabled !== false;
    const installed = source.installed === true;
    const statusName = text(source.status);
    const authName = text(asObject(source.auth).status, "unknown");
    const readiness = !enabled
      ? "disabled"
      : statusName === "ready"
        ? "ready"
        : authName === "unauthenticated"
          ? "needs-login"
          : !installed
            ? "not-installed"
            : "error";
    statuses.push({
      provider: canonical,
      label: canonical === "codex" && replayAsCodex ? "Codex" : text(source.displayName, canonical),
      available: statusName === "ready",
      authStatus: authName === "authenticated" ? "authenticated" : authName === "unauthenticated" ? "unauthenticated" : "unknown",
      readiness,
      enabled,
      ...(text(source.version) ? { version: text(source.version) } : {}),
      ...(text(source.message) ? { message: text(source.message) } : {}),
      supportsThreadCompaction: true,
    });
    models[canonical] = asArray(source.models).map((model) => convertModel(model));
  }
  return { statuses, models };
}
