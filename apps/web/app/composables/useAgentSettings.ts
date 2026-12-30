import { computed, ref, shallowReactive } from "vue";
import type {
  AgentInventory,
  AgentUsageReport,
  ProviderKind,
  QuotaProviderReport,
  UsageRange,
} from "~/types/desktop";
import { OFFERED_PROVIDERS } from "~/utils/providerOffer";
import { isConsentFreeQuotaProvider, isQuotaCapable } from "~/utils/providerCapability";
import { USAGE_RANGE_IDS } from "~/utils/usageRanges";

// The Agents space reads three independent sources, each behind its own bridge
// call and its own loading flag, so a slow inventory scan never holds up the
// usage report the page opens on. Nothing here is mocked: in `nuxt dev` (no
// desktop bridge) each read simply resolves to null and the sections render
// their own empty states — the same honesty rule the profile board follows.

/** Providers whose own usage kone knows how to read. Everything else in the
 *  picker is a CLI with nothing to ask, and the Limits section says so rather
 *  than inventing a meter. The type is the quota bridge's own accepted set, and
 *  the value is derived from the offered list (see providerOffer.ts) filtered
 *  by capability (providerCapability.ts) — so a provider kone stops offering is
 *  never probed or metered without this file being touched, and the two facts
 *  cannot drift apart. */
export type QuotaProvider = QuotaProviderReport["provider"];
const QUOTA_CAPABLE: QuotaProvider[] = OFFERED_PROVIDERS.filter(isQuotaCapable);

/** How tight a quota window is running — the one place the thresholds live, so
 *  every surface that colours a window agrees on where "tight" starts. Past
 *  three-quarters is tight; past nine-tenths the window is nearly exhausted. A
 *  window with no measured fraction is never tight. */
export type QuotaTone = "ok" | "tight" | "low";
export function quotaTone(percent: number | null): QuotaTone {
  if (percent === null) return "ok";
  if (percent > 0.9) return "low";
  if (percent > 0.75) return "tight";
  return "ok";
}

/** Offered providers the Limits section still shows a card for, even though
 *  kone cannot read a single number from them. A card with the honest "nothing
 *  to read" note beats no card at all — the absence of a meter should be
 *  explained, not silent. Derived as the offered providers with no quota read
 *  path, so it cannot list a provider kone doesn't offer or omit one it does.
 *  Never added to QUOTA_CAPABLE: the quota bridge accepts exactly that list,
 *  and these must not reach it. Currently empty — every provider kone offers
 *  has a quota path — but the state below stays wired for a future one. */
const UNREADABLE: ProviderKind[] = OFFERED_PROVIDERS.filter((p) => !isQuotaCapable(p));
const READABLE: ReadonlySet<string> = new Set(QUOTA_CAPABLE);

/** Every provider the Limits section can render a card for. */
const LIMITS_PROVIDERS: ProviderKind[] = [...QUOTA_CAPABLE, ...UNREADABLE];

/** The offered providers that need no opt-in — the capability filtered to what
 *  kone actually offers. OpenCode (and, when offered, Antigravity) touch no
 *  stored credential, so a consent gate would be ceremony without a decision. */
const NO_CONSENT_NEEDED: QuotaProvider[] = QUOTA_CAPABLE.filter(isConsentFreeQuotaProvider);

/** The per-provider opt-in for everyone else. Reading a provider's local CLI
 *  token and calling its usage API on the user's behalf is a thing they turn on
 *  deliberately, once, per provider — never a side effect of opening the page.
 *  Kept client-side because it is a UI consent, not a capability the main
 *  process should assume. */
const CONNECTED_KEY = "kone:quota:connected";

// ── stale-while-revalidate caches ────────────────────────────────────────────
// Every pane that shows agent data (usage settings, the providers page, the agents
// space) makes its own useAgentSettings, and Vue tears that state down the moment
// the pane closes — so without this, every reopen is a cold scan and the
// skeleton reflashes while the disk is walked again. These module-level maps
// outlive any single instance: a reopen (or a range/scope flip we've seen
// before) paints the last-good report immediately and revalidates in the
// background, so the skeleton is only ever paid once, on the very first cold
// read. Keyed finely enough that project vs. global and 7d vs. 30d never bleed
// into each other. Cleared implicitly by a forceRefresh, which always refetches.
// The usage map is reactive so a view that shows several ranges at once (the
// project's Space) redraws as the warmer fills them in.
const usageReportCache = shallowReactive(new Map<string, AgentUsageReport>());
const inventoryCache = new Map<string, AgentInventory>();
/** Scopes whose ranges have already been filled in behind the selected one, so
 *  the background pull fires once per scope rather than on every load.
 *  Module-level to survive a pane reopen; a forced refresh clears the relevant
 *  tag to re-arm it. */
const warmedScopes = new Set<string>();
const credentialProbeCache: Partial<Record<QuotaProvider, boolean>> = {};
const quotaReportCache: Partial<Record<QuotaProvider, QuotaProviderReport>> = {};

function readConnected(): Set<QuotaProvider> {
  if (!import.meta.client) return new Set();
  try {
    const raw = localStorage.getItem(CONNECTED_KEY);
    const list: string[] = raw ? JSON.parse(raw) : [];
    return new Set(list.filter((p): p is QuotaProvider => READABLE.has(p)));
  } catch {
    return new Set();
  }
}

function writeConnected(set: ReadonlySet<QuotaProvider>): void {
  if (!import.meta.client) return;
  try {
    localStorage.setItem(CONNECTED_KEY, JSON.stringify([...set]));
  } catch {
    // A full or blocked localStorage costs the user the remembered opt-in, not
    // the session — the toggle still works for as long as the page is open.
  }
}

export function useAgentSettings(projectPath: () => string | string[] | null) {
  const bridge = () => (import.meta.client ? window.koneDesktop?.agent : undefined);

  // ── usage ──────────────────────────────────────────────────────────────────
  const range = ref<UsageRange>("1d");
  const usage = ref<AgentUsageReport | null>(null);
  const usageLoading = ref(false);
  const usageLoaded = ref(false);
  /** Project-scoped by default — this page lives inside a project, so "what have
   *  the agents spent" means *here* until the user widens it. */
  const usageScope = ref<"project" | "global">("project");

  function firstPath(): string | null {
    const p = projectPath();
    if (!p) return null;
    if (Array.isArray(p)) return p[0] ?? null;
    return p;
  }

  /** The cache key for a given range under the current scope — the exact triplet
   *  that changes the numbers, so 7d-project and 30d-global keep their own
   *  last-good copy. */
  function keyFor(forRange: UsageRange): string {
    const scoped = usageScope.value === "project" ? firstPath() ?? "" : "";
    return `${usageScope.value}:${forRange}:${scoped}`;
  }
  function usageKey(): string {
    return keyFor(range.value);
  }

  async function loadUsage(options?: { forceRefresh?: boolean }): Promise<void> {
    const api = bridge()?.usage;
    if (!api?.report) {
      usageLoaded.value = true;
      return;
    }
    // Stale-while-revalidate: if we've drawn this exact view before, paint it at
    // once and skip the skeleton — the refetch below quietly reconciles. Only a
    // genuinely cold key (or a forced refresh) still shows the loading state.
    const key = usageKey();
    const cached = usageReportCache.get(key);
    if (cached && !options?.forceRefresh) {
      usage.value = cached;
      usageLoaded.value = true;
    }
    usageLoading.value = true;
    try {
      const fresh = await api.report({
        range: range.value,
        projectPath: usageScope.value === "project" ? firstPath() : null,
        forceRefresh: options?.forceRefresh,
        // The report is built over the offered population, so totals, days,
        // provider and model rows all describe the same providers (see
        // OFFERED_PROVIDERS). Every usage surface reads this one report.
        providers: OFFERED_PROVIDERS,
      });
      // Guard against a slow response for a key the user has since navigated
      // away from — only commit if this read is still the one on screen.
      if (usageKey() === key) usage.value = fresh;
      usageReportCache.set(key, fresh);
    } catch (err) {
      console.error("[useAgentSettings] usage report failed:", err);
    } finally {
      usageLoading.value = false;
      usageLoaded.value = true;
    }
    // With the visible range settled, quietly pull the others so their first
    // click paints from cache instead of paying a cold scan. Kept off the
    // critical path and to one pass per scope, so flipping ranges feels instant
    // without turning every open into four disk walks.
    const scopeTag = scopeTagFor(range.value);
    if (!warmedScopes.has(scopeTag)) {
      warmedScopes.add(scopeTag);
      void ensureRanges(USAGE_RANGE_IDS);
    }
  }

  /** The cache key with the range left out — what one scope's ranges share. */
  function scopeTagFor(forRange: UsageRange): string {
    return keyFor(forRange).replace(`:${forRange}:`, "::");
  }

  /** Read `ranges` into the cache, one after another in the order given, so a
   *  view can show them without having selected them. By default a range that is
   *  already cached is left alone; `revalidate` reads it again, for a view that
   *  shows several side by side — there a stale one would put last hour's 7-day
   *  total next to this minute's today.
   *
   *  Serial on purpose: the backend caches per transcript file, and a file is
   *  cached only once its parse has finished. Ranges asked for together each
   *  parse the files they share, where one after another (shortest window first,
   *  as USAGE_RANGE_IDS is ordered) each reuses the last one's. Best-effort: a
   *  range that fails keeps its last-good copy, or none. */
  async function ensureRanges(
    ranges: readonly UsageRange[],
    options?: { revalidate?: boolean },
  ): Promise<void> {
    const api = bridge()?.usage;
    if (!api?.report) return;
    for (const next of ranges) {
      const key = keyFor(next);
      if (!options?.revalidate && usageReportCache.has(key)) continue;
      try {
        const report = await api.report({
          range: next,
          projectPath: usageScope.value === "project" ? firstPath() : null,
          providers: OFFERED_PROVIDERS,
        });
        usageReportCache.set(key, report);
      } catch {
        // The last-good copy stays; the next pass tries again.
      }
    }
  }

  /** Re-scan transcripts / Cursor CSV and bypass usage memoization. */
  async function refreshUsage(): Promise<void> {
    // A manual refresh nukes the backend scan caches, so every range's last-good
    // copy is now stale — drop the sibling entries and re-arm warming so they
    // reprime from fresh data rather than serving the pre-refresh numbers.
    warmedScopes.delete(scopeTagFor(range.value));
    for (const sibling of USAGE_RANGE_IDS) {
      if (sibling !== range.value) usageReportCache.delete(keyFor(sibling));
    }
    await loadUsage({ forceRefresh: true });
  }

  /** The last-good report for any range under the current scope, whether or not
   *  it is the one selected — null until it has been read at least once. */
  function usageFor(forRange: UsageRange): AgentUsageReport | null {
    return usageReportCache.get(keyFor(forRange)) ?? null;
  }

  function setRange(next: UsageRange): void {
    if (next === range.value) return;
    range.value = next;
    void loadUsage();
  }
  function setUsageScope(next: "project" | "global"): void {
    if (next === usageScope.value) return;
    usageScope.value = next;
    void loadUsage();
  }

  // ── limits ─────────────────────────────────────────────────────────────────
  // Two separate facts per provider: whether a credential is sitting on disk at
  // all (a local check, no network), and the live quota report (network, and
  // only for a provider the user has connected).
  const connected = ref<Set<QuotaProvider>>(readConnected());
  // Seed from the cross-instance cache so a reopened Limits pane shows its last
  // known credential presence and meters at once, then revalidates underneath.
  const credentialPresent = ref<Partial<Record<QuotaProvider, boolean>>>({ ...credentialProbeCache });
  const quotas = ref<Partial<Record<QuotaProvider, QuotaProviderReport>>>({ ...quotaReportCache });
  const quotaLoading = ref<Partial<Record<QuotaProvider, boolean>>>({});
  /** The card list: offered, quota-capable providers plus any offered provider
   *  with no read path that the Limits section still explains. */
  const limitsProviders = computed(() => LIMITS_PROVIDERS);
  /** True when the quota bridge actually answers for this provider — gates
   *  every quota call and the card states that depend on them. */
  const isReadable = (p: ProviderKind): p is QuotaProvider => READABLE.has(p);
  /** Consent-free providers read as connected the moment their local data is
   *  there — there is nothing for the user to agree to. */
  const isConnected = (p: QuotaProvider) =>
    NO_CONSENT_NEEDED.includes(p) ? credentialPresent.value[p] === true : connected.value.has(p);
  /** Whether this provider has an opt-in to offer at all — drives whether the
   *  card shows a Connect/Disconnect pair. Disconnecting OpenCode would be a
   *  control with nothing behind it. */
  const needsConsent = (p: QuotaProvider) => !NO_CONSENT_NEEDED.includes(p);

  /** Cheap, offline: does this provider's CLI have a credential we could read?
   *  Drives whether the row offers "Connect" or explains there's nothing to
   *  connect to. Never touches the network. */
  async function detectCredentials(): Promise<void> {
    const api = bridge()?.quota;
    if (!api?.detect) return;
    const found: Partial<Record<QuotaProvider, boolean>> = {};
    await Promise.all(
      QUOTA_CAPABLE.map(async (p) => {
        try {
          found[p] = await api.detect(p);
        } catch {
          found[p] = false;
        }
      }),
    );
    credentialPresent.value = found;
    Object.assign(credentialProbeCache, found);
  }

  /** `userInitiated` gates `allowKeychain`: only a click may risk a surprise
   *  macOS Keychain prompt. The page's own opening read must never trigger one,
   *  so it asks without it and accepts a `accessDenied` report if that's the
   *  answer — *unless* the offline probe already found this provider's
   *  credential (a probe that succeeded inside its short timeout has already
   *  read the item without prompting, so re-reading it on load cannot prompt
   *  either — and without this, a keychain-only login like Claude Code 2.x or
   *  the Cursor CLI reports "run claude login" on every page load). */
  async function loadQuota(provider: QuotaProvider, userInitiated = false): Promise<void> {
    const api = bridge()?.quota;
    if (!api?.fetch || !isConnected(provider)) return;
    // Assign the property rather than replacing the whole object. These run
    // concurrently, one per provider, and a read-spread-write would have each
    // call snapshot the map *before* its siblings wrote to it — so the last one
    // to finish silently reverts the others, leaving cards stuck at `true`
    // forever and dropping reports on the floor. `ref({})` is deep-reactive, so
    // a plain property write is seen just the same.
    quotaLoading.value[provider] = true;
    try {
      const allowKeychain = userInitiated || credentialPresent.value[provider] === true;
      const report = await api.fetch(provider, { allowKeychain });
      quotas.value[provider] = report;
      quotaReportCache[provider] = report;
    } catch (err) {
      console.error(`[useAgentSettings] quota fetch failed for ${provider}:`, err);
    } finally {
      quotaLoading.value[provider] = false;
    }
  }

  /** Turning a provider on fetches it immediately (the user just asked for it);
   *  turning it off drops the report so no stale meter lingers on screen. */
  async function connect(provider: QuotaProvider): Promise<void> {
    const next = new Set(connected.value);
    next.add(provider);
    connected.value = next;
    writeConnected(next);
    await loadQuota(provider, true);
  }
  function disconnect(provider: QuotaProvider): void {
    const next = new Set(connected.value);
    next.delete(provider);
    connected.value = next;
    writeConnected(next);
    delete quotas.value[provider];
    delete quotaReportCache[provider];
  }

  /** Everything currently readable: the providers the user opted in, plus the
   *  consent-free ones whose local data was just detected. */
  async function loadConnectedQuotas(): Promise<void> {
    await Promise.all(QUOTA_CAPABLE.filter(isConnected).map((p) => loadQuota(p)));
  }

  async function loadLimits(): Promise<void> {
    await detectCredentials().then(loadConnectedQuotas);
  }

  // ── inventory ──────────────────────────────────────────────────────────────
  const inventory = ref<AgentInventory | null>(null);
  const inventoryLoading = ref(false);
  const inventoryLoaded = ref(false);

  function inventoryKey(): string {
    const p = projectPath();
    if (!p) return "";
    if (Array.isArray(p)) return [...p].sort().join("|");
    return p;
  }

  /** The scan annotates internalEnabled from whatever internal-settings source the
   *  scanning backend read. In canonical mode the server owns those lists while the
   *  scan still reads the local file, so rows would render stale until first toggle.
   *  Re-derive the badge from the bridge's own read — which is server-backed when the
   *  server offers the settings RPCs and the same local file otherwise, making this a
   *  no-op in legacy mode. Null means the bridge cannot say: keep the scan's annotation. */
  async function reannotateInternalGates(scan: AgentInventory): Promise<void> {
    let settings;
    try {
      settings = await bridge()?.skills?.readInternalSettings?.();
    } catch {
      settings = null;
    }
    if (!settings) return;
    const disabled = new Set(settings.disabled.map((entry) => entry.toLowerCase()));
    const disabledPlugins = new Set(settings.disabledPlugins.map((entry) => entry.toLowerCase()));
    const annotateSkill = (skill: { path?: string; name: string; internalEnabled?: boolean }) => {
      const pathKey = skill.path?.trim().toLowerCase();
      const nameKey = skill.name.trim().toLowerCase();
      skill.internalEnabled = !(
        (pathKey !== undefined && pathKey !== "" && disabled.has(pathKey)) ||
        (nameKey !== "" && disabled.has(nameKey))
      );
    };
    for (const skill of scan.skills ?? []) {
      annotateSkill(skill);
    }
    for (const plugin of scan.plugins ?? []) {
      const key = plugin.name?.trim().toLowerCase() ?? "";
      plugin.internalEnabled = !(key !== "" && disabledPlugins.has(key));
      for (const nested of plugin.skills ?? []) {
        annotateSkill(nested);
      }
    }
  }

  async function loadInventory(): Promise<void> {
    const api = bridge()?.inventory;
    if (!api?.scan) {
      inventoryLoaded.value = true;
      return;
    }
    const key = inventoryKey();
    const cached = inventoryCache.get(key);
    if (cached) {
      inventory.value = cached;
      inventoryLoaded.value = true;
    }
    inventoryLoading.value = true;
    try {
      const fresh = await api.scan(projectPath());
      if (fresh) await reannotateInternalGates(fresh);
      if (inventoryKey() === key) inventory.value = fresh;
      if (fresh) inventoryCache.set(key, fresh);
    } catch (err) {
      console.error("[useAgentSettings] inventory scan failed:", err);
    } finally {
      inventoryLoading.value = false;
      inventoryLoaded.value = true;
    }
  }

  // ── entry ──────────────────────────────────────────────────────────────────
  // First reveal fans out: usage (what the page opens on), the offline
  // credential probe, any already-connected quotas, and the inventory scan. They
  // are independent, so none of them waits on another.
  let entered = false;
  async function load(): Promise<void> {
    if (entered) return;
    entered = true;
    await Promise.all([loadUsage(), loadLimits(), loadInventory()]);
  }

  /** The masthead's refresh — re-reads everything currently on screen. */
  async function refresh(): Promise<void> {
    await Promise.all([loadUsage(), loadLimits(), loadInventory()]);
  }

  const busy = computed(() => usageLoading.value || inventoryLoading.value);

  return {
    usage: usage,
    usageLoading: usageLoading,
    usageLoaded: usageLoaded,
    range: range,
    usageScope: usageScope,
    setRange,
    setUsageScope,
    loadUsage,
    refreshUsage,
    usageFor,
    ensureRanges,
    // limits
    limitsProviders,
    isReadable,
    quotas: quotas,
    quotaLoading: quotaLoading,
    credentialPresent: credentialPresent,
    isConnected,
    needsConsent,
    connect,
    disconnect,
    loadQuota,
    /** The credential probe and every connected quota, and nothing else — for a
     *  page that shows limits without the usage scan or inventory walk. */
    loadLimits,
    // inventory
    inventory: inventory,
    inventoryLoading: inventoryLoading,
    inventoryLoaded: inventoryLoaded,
    /** Re-walk the skills/MCP/instruction roots and nothing else. A pane that
     *  only shows inventory (settings' Skills page) must not drag a usage scan
     *  and a round of quota reads along with its own refresh button. */
    refreshInventory: loadInventory,
    // shell
    busy,
    load,
    refresh,
  };
}
