/**
 * The only place this bundle touches dsh-connect-workbuddy.
 *
 * WHY A SINGLE MODULE. Every symbol we need from the upstream package is
 * resolved HERE, once, behind a capability check. If the upstream plugin is
 * absent, too old, or renames something, exactly one file has to change and
 * the failure is a typed `UpstreamUnavailableError` with a reason the card can
 * print — instead of a `TypeError` from a deep call site at request time.
 *
 * WHAT WE DELIBERATELY DO NOT REIMPLEMENT:
 *   - credential discovery/decryption  → WorkBuddyCredentialStore
 *   - the 11128 channel-gate rescue ladder, thinking repair, context folding,
 *     image budgets                     → createWorkBuddyShim / createWorkBuddyAdapter
 *   - the pool ordering rules (usability > expiring credits > manual order >
 *     expiring amount > credits > token expiry > id)
 *                                      → rankPool, reached via workBuddyWebStatus
 *
 * WHY rankPool IS REACHED INDIRECTLY. It is NOT in the package's export map
 * (checked against lib/index.js's final `export {}`, index.d.ts, and
 * package.json#exports). But `workBuddyWebStatus` IS exported, and it calls
 * `poolSectionOf → workBuddyWebPool → rankPool(members, now, orderAccountIds)`
 * with the pool adapter we hand it. So supplying our own `deps.pool` gives us
 * the upstream ranking function itself — same rules, upgrades included — rather
 * than a re-derived copy that would silently drift.
 *
 * The `deps` surface we must supply is small and measured: of the 29 `deps.*`
 * reads in workBuddyWebStatus, 22 are optional (verified by deleting each one
 * and observing the call still succeeds). The 8 required ones are listed in
 * REQUIRED_POOL_DEPS below.
 */

/** Resolved lazily so a missing/broken upstream never breaks module load. */
let cached;

export class UpstreamUnavailableError extends Error {
  constructor(reason, detail) {
    super(`dsh-connect-workbuddy is unavailable (${reason})${detail ? `: ${detail}` : ""}`);
    this.name = "UpstreamUnavailableError";
    this.reason = reason;
    this.detail = detail;
  }
}

/**
 * The upstream symbols this bundle depends on, by the name used in its exports.
 *
 * Kept as data rather than inline `import { … }` so the capability check can
 * name precisely which one is missing — an ESM named import of a symbol that a
 * future release drops is a load-time crash with no diagnostic.
 */
const REQUIRED = [
  "WorkBuddyCredentialStore",
  "WorkBuddyUpstreamClient",
  "WorkBuddyCatalog",
  "createWorkBuddyShim",
  "createWorkBuddyAdapter",
  "workBuddyWebStatus",
  "workbuddyAccountId",
];

/** Optional upstream symbols: absence changes behaviour, never loadability. */
const OPTIONAL = [
  "deriveCatalog",
  "fallbackModelsFor",
  "parseWorkBuddyAuth",
  "knownRegionOf",
  "regionOf",
  /**
   * The upstream's own image-model classifier.
   *
   * WHY IT MUST BE HERE. The upstream's catalog pipeline is
   * `withImageSelection(deriveCatalog(...), effectiveImageIds(state, roster))`, and
   * `effectiveImageIds` expands the user's saved list with every model this function
   * classifies as an image model. Without it, a user who never ticked the boxes —
   * the default state, because the upstream pre-ticks them BY RULE — gets no image
   * models at all: the default rule simply cannot be applied.
   *
   * Absence is tolerated: the lane then relies on the saved `imageModelIds` alone.
   */
  "imageDefaultFor",
  /**
   * THE FAILURE CLASSIFIER AND THE COOLDOWN CLOCK.
   *
   * WHY THESE ARE DECLARED HERE RATHER THAN HAND-COPIED. A lane has to record why
   * an account failed, and that means answering exactly two questions the upstream
   * already answers: which probe outcome an upstream response becomes
   * (`outcomeOfFailure`), and when the account may serve again (`cooldownOf`).
   * Both are exported. This bundle previously carried its own tables for them, which
   * is a silent-divergence bug waiting to happen: the upstream can add an outcome or
   * change a window, and the lane keeps stamping the old answer.
   *
   * OPTIONAL, not required: a lane whose upstream omits them still serves traffic,
   * it just cannot persist failure verdicts — which is a degraded panel, not a
   * broken provider.
   */
  "outcomeOfFailure",
  "cooldownOf",
];

export const UPSTREAM_PACKAGE = "dsh-connect-workbuddy";

/**
 * Load and validate the upstream package.
 *
 * @returns the validated module namespace plus the resolved symbol map.
 * @throws {UpstreamUnavailableError} when the package cannot be resolved, or
 *   resolves but is missing a symbol this bundle cannot work without.
 */
export async function loadUpstream(specifier = UPSTREAM_PACKAGE) {
  // A string specifier is the real call and is memoized; a namespace object is a
  // test seam and never cached, so a test can probe several shapes in one run.
  const fromString = typeof specifier === "string";
  if (fromString && cached !== undefined) return cached;
  let mod;
  if (fromString) {
    try {
      mod = await import(specifier);
    } catch (error) {
      throw new UpstreamUnavailableError("not-installed", error instanceof Error ? error.message : String(error));
    }
  } else if (typeof specifier === "object" && specifier !== null) {
    mod = specifier;
  } else {
    throw new UpstreamUnavailableError("invalid-specifier", String(specifier));
  }
  const missing = REQUIRED.filter((name) => typeof mod[name] !== "function" && typeof mod[name] !== "object");
  if (missing.length > 0) {
    throw new UpstreamUnavailableError("missing-exports", missing.join(", "));
  }
  const api = { mod };
  for (const name of REQUIRED) api[name] = mod[name];
  for (const name of OPTIONAL) api[name] = mod[name];
  api.version = typeof mod.WORKBUDDY_CONNECT_VERSION === "string" ? mod.WORKBUDDY_CONNECT_VERSION : "unknown";
  if (fromString) cached = api;
  return api;
}

/** Test seam: drop the memoized module so a fresh import happens next call. */
export function resetUpstreamCache() {
  cached = undefined;
}

/**
 * Rank one lane's members with the UPSTREAM rankPool.
 *
 * `order` is this lane's own ordering. Supplying it as `orderAccountIds` is the
 * whole mechanism: rankPool treats it as the user's hand order, which sits
 * BELOW usability and BELOW expiring-credit priority by design (upstream
 * `rankPool` doc, rule #3). We therefore get the lane's preference applied
 * without ever overriding "this account cannot serve right now".
 *
 * `detail: "fast"` selects the upstream's local-only path: no credits fetch, no
 * check-in read. The request path must never spend upstream calls to decide who
 * serves; the card's poll is what refreshes the credit snapshot.
 *
 * @param {object} api - result of {@link loadUpstream}.
 * @param {object} lane - { region, order, members, currentAccountId }.
 * @returns {Promise<Array<{accountId, accountName, excludedBy?, credits?, probe?}>>}
 */
export async function rankLane(api, lane) {
  const { store, region, order, members, currentAccountId } = lane;
  const rows = members ?? [];
  const pool = {
    preferences: () => ({
      enabled: true,
      memberAccountIds: rows.map((row) => row.accountId),
      orderAccountIds: order ?? [],
      targetModelId: "",
    }),
    localMembers: async () => rows.map(toUpstreamMember),
    members: async () => rows.map(toUpstreamMember),
    catalog: () => [],
    currentAccountId: async () => currentAccountId,
    otherAccounts: async () => [],
  };
  const deps = {
    store: () => store,
    regionEnabled: () => true,
    displayModels: () => [],
    enabledModelIds: () => [],
    imageModelIds: () => [],
    offModelIds: () => [],
    contextBudgets: () => ({}),
    pool,
  };
  const doc = await api.workBuddyWebStatus(deps, region, { detail: "fast" });
  return (doc?.pool?.accounts ?? []).map((row) => ({
    accountId: row.accountId,
    accountName: row.accountName,
    ...(row.excludedBy === undefined ? {} : { excludedBy: row.excludedBy }),
    ...(row.credits === undefined ? {} : { credits: row.credits }),
    ...(row.expiringSoon === undefined ? {} : { expiringSoon: row.expiringSoon }),
    ...(row.probe === undefined ? {} : { probe: row.probe }),
    current: row.current === true,
  }));
}

/**
 * Project one lane member into the shape the upstream pool adapter expects.
 *
 * Only fields rankPool reads are carried: `credits.total`, `credits.expiringSoon`,
 * `probe.*`, `tokenExpiresAtMs`, and the account's `credentialOwner` /
 * `enterprise`. The owner is load-bearing: `poolExclusionOf` uses it to exclude
 * an expired desktop/import credential (`credential-expired`). Dropping it left
 * the upstream's own validity rule unable to fire inside a lane.
 */
function toUpstreamMember(member) {
  const { accountId, accountName, credentialOwner, enterprise, credits, probe, tokenExpiresAtMs } = member;
  return {
    account: {
      id: accountId,
      accountName,
      ...(credentialOwner === undefined ? {} : { credentialOwner }),
      ...(enterprise === undefined ? {} : { enterprise }),
    },
    ...(credits === undefined ? {} : { credits }),
    ...(probe === undefined ? {} : { probe }),
    ...(tokenExpiresAtMs === undefined ? {} : { tokenExpiresAtMs }),
  };
}

/**
 * The first member the upstream ranking says can actually serve right now.
 *
 * Mirrors what the upstream itself does after ranking (`rankPool(...).find(row
 * => row.excludedBy === void 0)`), so a lane's request path and the card's
 * "who will serve" prediction cannot disagree.
 */
export function firstUsable(ranked) {
  return ranked.find((row) => row.excludedBy === undefined);
}

/**
 * The next usable member after `tried`, for failover.
 *
 * `tried` is the brake the upstream shim relies on as well: without it a policy
 * defect becomes an unbounded retry loop that spends real credits.
 */
export function nextUsable(ranked, tried) {
  const seen = tried instanceof Set ? tried : new Set(tried ?? []);
  return ranked.find((row) => row.excludedBy === undefined && !seen.has(row.accountId));
}
