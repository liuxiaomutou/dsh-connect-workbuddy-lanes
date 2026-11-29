/**
 * One lane = one provider route with its own account ordering.
 *
 * WHY A LANE IS NOT A POOL. The upstream plugin has exactly one pool per region,
 * so every request in that region competes for one ordering and one "current
 * account". A lane adds the missing axis: several independent orderings over the
 * SAME accounts, each reachable from the model picker and from an automation.
 * Two lanes may order the same four accounts differently and bill different
 * accounts at the same moment — the upstream store's runtime override
 * (`setRotatedAccount`) is per store, and each lane owns its own store.
 *
 * WHAT A LANE DELEGATES. Everything that is not account selection:
 *   - transport, the 11128 rescue ladder, streaming  → the upstream shim
 *   - thinking repair, context folding, image budgets → the upstream adapter
 *   - the ranking rules themselves                    → upstream rankPool
 * so an upstream upgrade improves lanes without a change here.
 */

import { rankLane, firstUsable, nextUsable } from "./upstream.mjs";

/** Failure classes where trying another account can help (upstream shim contract). */
const FAILOVER_WORTHY = new Set([
  "rate-limited", "out-of-credit", "credential-rejected", "account-restricted",
  "unavailable", "failed", "unknown",
]);

/**
 * Pick the account this request should bill, honouring the lane's mode.
 *
 * All three modes answer the SAME question ("which usable account first?") and
 * differ only in what they put at the front of the ordering, so none of them can
 * bypass the upstream usability rules — an account the ranking excluded stays
 * excluded whatever the mode says.
 *
 * @param {object} ranked - upstream ranking, best-first.
 * @param {"priority"|"round-robin"|"manual"} mode
 * @param {object} state - { pinned, cursor }
 * @returns {string|undefined} the account id to bill, or undefined when none can.
 */
export function chooseAccount(ranked, mode, state = {}) {
  if (ranked.length === 0) return undefined;
  if (mode === "manual") {
    const pinned = state.pinned;
    if (pinned === undefined) return firstUsable(ranked)?.accountId;
    const row = ranked.find((entry) => entry.accountId === pinned);
    // A pinned account that the ranking excluded is still excluded: manual mode
    // chooses WHICH account, never whether an unusable one may serve.
    return row !== undefined && row.excludedBy === undefined ? row.accountId : undefined;
  }
  if (mode === "round-robin") {
    const usable = ranked.filter((row) => row.excludedBy === undefined);
    if (usable.length === 0) return undefined;
    const cursor = Number.isInteger(state.cursor) ? state.cursor : 0;
    return usable[cursor % usable.length].accountId;
  }
  return firstUsable(ranked)?.accountId;
}

/**
 * Build the runtime for one lane.
 *
 * The returned object is deliberately small and free of DSH types: it is what
 * the host half wires into `ctx.llm`, and what the card half can be handed in a
 * test without a running host.
 *
 * @param {object} options
 * @param {object} options.api - validated upstream namespace (see upstream.mjs).
 * @param {object} options.spec - the lane's saved configuration.
 * @param {object} options.runtime - shared per-region services: { store, client, catalog, logger }.
 */
export function createLaneRuntime({ api, spec, runtime }) {
  const { store, client, catalog, logger } = runtime;
  const region = spec.region;
  const state = {
    /** Manual-mode pin, mirrored from the saved spec on every settings write. */
    pinned: spec.mode === "manual" ? spec.pinned : undefined,
    /** Round-robin cursor, process-local: a restart resets the rotation. */
    cursor: 0,
    /** Last account this lane billed, for the card's "is serving" line. */
    serving: undefined,
  };
  /** Reused across every request of this lane; the ranking is pure over it. */
  let memberCache;

  const log = (message, error) => logger?.warn?.(`workbuddy-lanes[${spec.id}]: ${message}`, error);

  /**
   * The lane's members, as the upstream ranking wants them.
   *
   * Reads the SHARED credential store (never writes it) and this lane's own
   * ordering. `mode: manual` is expressed by putting `pinned` first, so the
   * upstream ranking still decides whether it may serve.
   */
  async function laneMembers() {
    const rows = await store.accounts().catch((error) => {
      log("account list failed", error);
      return [];
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const ordered = orderWithPin(spec, rows.map((row) => row.id));
    return ordered
      .map((id) => byId.get(id))
      .filter((row) => row !== undefined)
      .map((row) => ({
        accountId: row.id,
        accountName: row.accountName,
        ...(row.tokenExpiresAtMs === undefined ? {} : { tokenExpiresAtMs: row.tokenExpiresAtMs }),
        ...creditOf(memberCache, row.id),
        ...probeOf(memberCache, row.id),
      }));
  }

  /** Rank the lane once, using the upstream rankPool. */
  async function rank() {
    const members = await laneMembers();
    return rankLane(api, {
      store,
      region,
      order: orderWithPin(spec, members.map((member) => member.accountId)),
      members,
      currentAccountId: state.serving,
    });
  }

  /** Seed credits/probes from a card poll so the request path never fetches. */
  function seed(measurements) {
    memberCache = measurements;
  }

  /**
   * Point this lane's store at the account that should bill the next request.
   *
   * Called by the upstream shim before every request. It never throws: a failed
   * ranking leaves the previous override in place and the request still goes
   * out, matching the upstream's own best-effort contract.
   */
  async function prepareAccount() {
    try {
      const ranked = await rank();
      const accountId = chooseAccount(ranked, spec.mode, state);
      if (accountId === undefined) return;
      if (spec.mode === "round-robin") state.cursor = (state.cursor + 1) >>> 0;
      store.setRotatedAccount(accountId);
      if (state.serving !== accountId) {
        log(`now serving ${accountId}`);
        state.serving = accountId;
      }
    } catch (error) {
      log("account selection failed; keeping the previous selection", error);
    }
  }

  /**
   * The next account to try after a failure.
   *
   * `tried` is the upstream shim's brake; we honour it rather than counting
   * attempts ourselves, so a policy defect cannot become an unbounded loop.
   */
  async function failoverAccount(triedAccountIds) {
    if (spec.mode === "manual") return undefined;
    try {
      const ranked = await rank();
      const next = nextUsable(ranked, triedAccountIds);
      if (next === undefined) return undefined;
      return await store.credentialFor(next.accountId);
    } catch (error) {
      log("failover lookup failed", error);
      return undefined;
    }
  }

  /** Report to the card: the ranked table plus what this lane would bill now. */
  async function describe() {
    const ranked = await rank();
    return {
      id: spec.id,
      provider: spec.provider,
      region,
      mode: spec.mode,
      pinned: state.pinned,
      serving: state.serving,
      ranked: ranked.map((row) => ({
        accountId: row.accountId,
        accountName: row.accountName,
        current: row.current === true,
        ...(row.excludedBy === undefined ? {} : { excludedBy: row.excludedBy }),
        ...(row.credits === undefined ? {} : { credits: row.credits }),
        ...(row.probe === undefined ? {} : { probe: row.probe }),
      })),
      wouldServe: chooseAccount(ranked, spec.mode, state) ?? null,
    };
  }

  return {
    spec,
    store,
    catalog,
    client,
    state,
    prepareAccount,
    failoverAccount,
    describe,
    seed,
    /** Apply a saved spec change without rebuilding the lane. */
    update(next) {
      spec = { ...spec, ...next };
      state.pinned = spec.mode === "manual" ? spec.pinned : undefined;
      if (spec.mode !== "round-robin") state.cursor = 0;
    },
    get spec() {
      return spec;
    },
  };
}

/** The lane's ordering, with a manual pin forced to the front. */
export function orderWithPin(spec, available) {
  const present = new Set(available);
  const base = (spec.order ?? []).filter((id) => present.has(id));
  const rest = available.filter((id) => !base.includes(id));
  const ordered = spec.mode === "manual" && spec.pinned !== undefined
    ? [spec.pinned, ...base.filter((id) => id !== spec.pinned), ...rest.filter((id) => id !== spec.pinned)]
    : [...base, ...rest];
  return ordered.filter((id) => present.has(id));
}

function creditOf(cache, accountId) {
  const entry = cache?.get?.(accountId) ?? cache?.[accountId];
  return entry?.credits === undefined ? {} : { credits: entry.credits };
}

function probeOf(cache, accountId) {
  const entry = cache?.get?.(accountId) ?? cache?.[accountId];
  return entry?.probe === undefined ? {} : { probe: entry.probe };
}

export { FAILOVER_WORTHY };
