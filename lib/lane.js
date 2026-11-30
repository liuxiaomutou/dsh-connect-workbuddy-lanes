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

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { rankLane, firstUsable, nextUsable } from "./upstream.js";

/**
 * Where the upstream plugin records its probe verdicts.
 *
 * READ ONLY. The upstream owns this file; writing it from here would race its
 * own "read → merge → write" cycle and could erase a measurement it just made.
 * The file name and version come from the upstream source
 * (`.workbuddy-pool.<region>.json`, `version: 1`).
 */
function poolProbePath(region, resolveHome) {
  // The upstream resolves its own home the same way (an explicit config path,
  // then $DSH_HOME, then ~/.dsh) and EXPORTS that resolver. Borrowing it means
  // this file cannot disagree with where the upstream actually wrote — which is
  // exactly how the probe lookup went to the wrong directory before.
  const home = resolveHome === undefined
    ? (process.env.DSH_HOME && process.env.DSH_HOME.trim() !== "" ? process.env.DSH_HOME : join(homedir(), ".dsh"))
    : resolveHome();
  // NOTE THE LEADING DOT: the upstream really writes `.workbuddy-pool.<region>.json`
  // (POOL_STORE_PREFIX = ".workbuddy-pool"). A name without it resolves to a
  // nonexistent file, which reads as "nothing measured" — the exact symptom of a
  // table full of 未检测.
  return join(home, `.workbuddy-pool.${region}.json`);
}

/**
 * Read one region's probe verdicts, keyed by account id.
 *
 * Every failure mode (missing file, bad JSON, unknown version, malformed entry)
 * returns an empty map: all of them mean "nothing measured yet", which the card
 * renders as 未检测 rather than inventing a verdict.
 */
export async function readProbes(region, resolveHome) {
  let raw;
  try {
    raw = await readFile(poolProbePath(region, resolveHome), "utf8");
  } catch {
    return new Map();
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new Map();
  }
  if (typeof parsed !== "object" || parsed === null) return new Map();
  if (parsed.version !== 1) return new Map();
  if (typeof parsed.probes !== "object" || parsed.probes === null) return new Map();
  const out = new Map();
  for (const [accountId, value] of Object.entries(parsed.probes)) {
    if (typeof value !== "object" || value === null) continue;
    if (typeof value.outcome !== "string" || typeof value.atMs !== "number") continue;
    out.set(accountId, {
      outcome: value.outcome,
      atMs: value.atMs,
      ...(typeof value.retryAtMs === "number" ? { retryAtMs: value.retryAtMs } : {}),
      ...(typeof value.message === "string" ? { message: value.message } : {}),
      ...(typeof value.source === "string" ? { source: value.source } : {}),
      ...(typeof value.modelId === "string" ? { modelId: value.modelId } : {}),
    });
  }
  return out;
}

/**
 * Read credits and the last probe verdict for every local account ONCE per region.
 *
 * WHY ONE READER FOR THE WHOLE REGION. Credits cost one upstream call per account,
 * and there are two card routes that need them: `/status` (which builds the ranked
 * tables) and `/accounts` (which builds the editor's roster). Each used to run its
 * own loop over every account, and `/status` ran it once per LANE — so a panel open
 * with five lanes over four accounts spent 28 balance reads producing four facts.
 * That is the latency the settings page showed as a several-second "保存中…".
 *
 * THE CONTRACT:
 *   - one round per `ttlMs` for the whole region, shared by every lane and route;
 *   - concurrent callers JOIN the in-flight round instead of starting their own;
 *   - `refresh: true` always starts a new round (the card's explicit 刷新), so the
 *     cache can never make a deliberate refresh stale;
 *   - every failure is per account: one dead credential blanks one row, not the
 *     table, and a missing probe reads as "未检测" rather than as "可用".
 *
 * @param {object} options
 * @param {object} options.store - the region's credential store.
 * @param {object} options.client - the upstream client (balance reads).
 * @param {string} options.region - "cn" | "global", for the probe file.
 * @param {object} [options.logger] - host logger.
 * @param {(message:string, error?:unknown)=>void} [options.log] - per-lane log sink.
 * @param {boolean} [options.refresh] - bypass the cache and start a new round.
 * @param {number} [options.ttlMs] - how long one round stays good (default 5s).
 * @returns {Promise<Map<string, {credits?: object, probe?: object}>>}
 */
export function createMeasurement({ store, client, region, logger, log, ttlMs = 5000 }) {
  let cached;
  let cachedAtMs = 0;
  let inflight;
  /** When the CURRENT snapshot finished. 0 means "never measured". */
  let measuredAtMs = 0;
  /** Last time a COLD attempt was made, so an unreachable upstream is not retried per poll. */
  let coldAttemptAtMs = 0;

  const warn = (message, error) => {
    if (typeof log === "function") log(message, error);
    else logger?.warn?.(`workbuddy-lanes[${region}]: ${message}`, error);
  };

  async function round() {
    // THE MEMO IS THE POINT. Two routes, N lanes, one balance read per account.
    const pending = new Map();
    const rows = await store.accounts().catch((error) => {
      warn("account list failed", error);
      return [];
    });
    const probes = await readProbes(region).catch(() => new Map());

    await Promise.all(rows.map(async (row) => {
      const probe = probes.get(row.id);
      let credits;
      /**
       * WHY THE REASON TRAVELS. The card prints "—" with a tooltip that must say
       * WHY, because "not measured yet" and "the upstream refused the balance read"
       * need different fixes. Collapsing both into a bare dash is the thing the
       * old per-route loops each kept a string for; the shared round keeps it too
       * rather than trading an honest message for a cheaper call.
       */
      let creditError;
      try {
        const credential = await store.credentialFor(row.id);
        if (credential === undefined) {
          creditError = "no stored credential";
          warn(`no stored credential for ${row.id}; credits unknown`);
        } else {
          const reading = await client.fetchCredits(credential);
          if (reading !== undefined && typeof reading.total === "number") {
            credits = {
              total: reading.total,
              ...(reading.expiringSoon === undefined ? {} : { expiringSoon: reading.expiringSoon }),
              ...(reading.nearestExpiryMs === undefined ? {} : { nearestExpiryMs: reading.nearestExpiryMs }),
            };
          } else {
            creditError = "balance read returned no total";
            // Worth a warn: an account that signs in but never answers a balance
            // read is a real condition (enterprise gateways, an expired scope),
            // and silently showing "—" hides it.
            warn(`credit read returned no total for ${row.id}: ${JSON.stringify(reading)}`);
          }
        }
      } catch (error) {
        creditError = error instanceof Error ? error.message : String(error);
        warn(`credit read failed for ${row.id}`, error);
      }
      pending.set(row.id, {
        ...(credits === undefined ? {} : { credits }),
        ...(creditError === undefined ? {} : { creditError }),
        ...(probe === undefined ? {} : { probe }),
      });
    }));

    return pending;
  }

  const snapshot = async function (options = {}) {
    if (options.refresh === true) {
      cached = undefined;
      cachedAtMs = 0;
      inflight = undefined;
    }
    /**
     * PEEK — answer from what is already known, never start a round.
     *
     * WHY THIS EXISTS. `/status` builds the RANKING, and the ranking needs credits,
     * but it does not need FRESH ones: the card's editor already pays for one round
     * through `/accounts`, and the composer chip re-reads `/status` every 60s. When
     * every one of those calls started a full round, opening the settings page and
     * every subsequent poll each cost one balance read per account — the several
     * seconds of "读取中…" that survived the first optimisation.
     *
     * A peek returns the last round (however old) and otherwise `undefined`, which
     * the caller renders as "未读取" rather than pretending. Nothing is fabricated:
     * a lane with no measurement shows dashes exactly as it did before anyone
     * measured, and the first `/accounts` call still fills it in.
     */
    if (options.peek === true) {
      /**
       * A COLD PEEK MAY MEASURE — ONCE.
       *
       * WHY THIS IS NOT A CONTRADICTION. "Peek" exists so a 60s poll never pays a
       * balance round. But it answered `undefined` FOREVER when nothing had ever
       * measured, and the only thing that measured was the settings card's
       * /accounts. So a user who never opened that card saw a panel with every
       * credit as "—", no account state, and a footer clock claiming it had just
       * refreshed — the exact report "有时候账号状态和积分都没有".
       *
       * The poll may therefore start ONE round when there is no snapshot at all
       * (`cold`). It is bounded: the round fills the cache, every later peek is
       * free, and a failed cold attempt is not retried more often than
       * COLD_RETRY_MS, so an unreachable upstream cannot turn the chip into a
       * request loop.
       */
      if (options.cold !== true || cached !== undefined) return cached;
      if (Date.now() - coldAttemptAtMs < COLD_RETRY_MS) return undefined;
      coldAttemptAtMs = Date.now();
    }
    if (cached !== undefined && Date.now() - cachedAtMs < ttlMs) return cached;
    if (inflight === undefined) {
      // A failed round must not be cached as an empty answer: the next open would
      // then render a table of dashes with no attempt to read anything.
      inflight = round()
        .then((result) => {
          /**
           * A ROUND THAT READ NO ACCOUNT IS NOT AN ANSWER, so it is not cached.
           *
           * WHY. The failure this closes: the credential store or the vault read
           * throws, `round()` degrades to an empty map, and caching that empty map
           * made "could not read anything" indistinguishable from "this vault has no
           * accounts" — permanently, because every later peek was answered from it.
           * The next cold attempt is still gated by COLD_RETRY_MS, so an unreachable
           * upstream cannot become a request loop.
           *
           * A vault that genuinely holds no accounts therefore retries on that same
           * bounded cadence instead of freezing a false "0 个账号" on screen.
           */
          if (result.size > 0) {
            cached = result;
            cachedAtMs = Date.now();
            measuredAtMs = cachedAtMs;
          }
          return result;
        })
        .finally(() => { inflight = undefined; });
    }
    return inflight;
  };

  /**
   * What this region knows WITHOUT measuring.
   *
   * WHY THE CARD NEEDS IT. The footer used to print the BROWSER's clock at fetch
   * time as "最近刷新", so a panel that had never measured anything still claimed a
   * refresh a second ago — which made an empty snapshot read as a rendering bug.
   * This answers "is there a snapshot, and when was it taken" from the only place
   * that knows: the measurement itself.
   */
  snapshot.status = function () {
    if (cached === undefined) return { ready: false, measuredAtMs: undefined, accounts: 0, withCredits: 0 };
    const entries = [...cached.values()];
    return {
      ready: true,
      measuredAtMs: measuredAtMs === 0 ? undefined : measuredAtMs,
      accounts: entries.length,
      withCredits: entries.filter((entry) => entry !== undefined && entry.credits !== undefined).length,
    };
  };
  return snapshot;
}

/** How long a failed cold attempt suppresses the next one. */
const COLD_RETRY_MS = 15000;

/** The old per-runtime loop, kept for callers that build a runtime without services. */
async function measureAccounts({ store, client, region, logger, log }, options = {}) {
  return createMeasurement({ store, client, region, logger, log, ttlMs: 0 })(options);
}

/**
 * Wrap a credential store so its READ methods answer once per wrapper.
 *
 * WHY A WRAPPER AND NOT A TTL CACHE. The upstream ranking reads the vault several
 * times per call, but those reads are answering the same question inside one
 * request. Caching them for a wall-clock window would risk serving a stale account
 * list to a LATER request; caching them for the lifetime of one wrapper object
 * cannot, because the wrapper is created per `rank()`.
 *
 * Only read methods are wrapped. Writes and the runtime rotation override
 * (`setRotatedAccount`) pass straight through, so a ranking can never be affected
 * by, or interfere with, account selection.
 */
export function memoizeReads(store, ttlMs = Infinity) {
  const memo = new Map();
  const wrap = (result) => ({ at: Date.now(), result });
  const wrapper = Object.create(store);
  for (const name of ["accounts", "status", "current", "resolve", "selectionLost", "hasExplicitSelection"]) {
    const original = store[name];
    if (typeof original !== "function") continue;
    wrapper[name] = function (...args) {
      const key = name + ":" + JSON.stringify(args);
      const hit = memo.get(key);
      if (hit !== undefined && (ttlMs === Infinity || Date.now() - hit.at < ttlMs)) return hit.result;
      const result = original.apply(store, args);
      memo.set(key, wrap(result));
      return result;
    };
  }
  return wrapper;
}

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
 * @param {object} options.api - validated upstream namespace (see upstream.js).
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
    /**
     * THROUGH THE SHARED CACHE, like `rank()` below. This read is the FIRST thing
     * every lane does, so leaving it on the raw store made the five lanes queue up
     * five separate vault reads before any of them could reach the ranking — and the
     * ranking calls were already parallel, which is why adding a cache downstream
     * moved the vault count but not the clock.
     */
    const rows = await (runtime.cachedStore ?? store).accounts().catch((error) => {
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

  /**
   * This lane's view of the shared per-region measurement.
   *
   * WHY IT DELEGATES. Credits are a property of the ACCOUNT, not of a lane, and
   * the balance read costs one upstream call each. Measuring inside every lane made
   * one settings-panel open cost lanes x accounts reads (28 with five lanes over
   * four accounts, once `/accounts` ran the same loop again) for the four numbers
   * the screen actually shows. `services.measure` answers once per region and both
   * routes consume the same answer.
   *
   * The request path still never pays for this: only the card routes call it.
   */
  async function measure(options = {}) {
    /**
     * THE OPTIONS MUST TRAVEL. This wrapper used to drop them, so every caller —
     * including `describe()` asking for a PEEK — silently got a full round. That is
     * why `/status` kept paying one balance read per account after the peek was
     * introduced: the flag was honoured by `createMeasurement` and never delivered
     * to it. A forwarding wrapper that forgets its arguments is invisible in review
     * and costs the exact latency it was meant to save.
     */
    if (typeof runtime.measure === "function") return runtime.measure(options);
    // A caller that built the runtime directly (a test, a one-off script) keeps the
    // old local behaviour rather than silently measuring nothing.
    return measureAccounts({ store, client, region, logger, log }, options);
  }

  /**
   * The region's snapshot status, reached THROUGH the wrapper.
   *
   * WHY THIS EXISTS AT ALL. `measure` above is a private forwarder, so the
   * `status()` method that `createMeasurement` hangs off its return value does not
   * come with it — `measure.status` is undefined on this object. Reading the
   * diagnostics straight off `measure` therefore produced `undefined.ready` and a
   * footer that silently fell back to "尚未读取" even when a snapshot existed. The
   * forwarder has to forward the metadata too, not just the call.
   */
  function measurementStatus() {
    const source = typeof runtime.measure === "function" ? runtime.measure : undefined;
    if (source !== undefined && typeof source.status === "function") {
      try {
        return source.status();
      } catch {
        // A runtime that cannot answer is not worth failing the whole document over.
      }
    }
    if (memberCache === undefined) return { ready: false, measuredAtMs: undefined, accounts: 0, withCredits: 0 };
    const entries = [...memberCache.values()];
    return {
      ready: true,
      measuredAtMs: undefined,
      accounts: entries.length,
      withCredits: entries.filter((entry) => entry !== undefined && entry.credits !== undefined).length,
    };
  }

  /**
   * Rank the lane once, using the upstream rankPool.
   *
   * WHY THE STORE IS WRAPPED IN A SHORT-LIVED CACHE. `rankLane` reaches the
   * upstream's `workBuddyWebStatus` with `detail: "fast"`, which is already the
   * local-only path — but "local only" still means reading the credential vault off
   * disk three to four times per call (`accounts`, `status`, `current`,
   * `selectionLost`). `/status` ranks EVERY lane, and the card opens it on every
   * panel open and every 60s poll, so five lanes meant ~20 vault reads for a
   * ranking whose inputs cannot have changed within one request.
   *
   * The cache lives for exactly ONE `rank()` call. It is not a TTL and it is not
   * shared between requests, so a credential change is always visible to the next
   * request — the only thing it removes is the repetition INSIDE one ranking.
   */
  async function rank() {
    const members = await laneMembers();
    /**
     * THE SHARED STORE, NOT A PRIVATE ONE. Every lane in a region asks the SAME
     * questions of the SAME vault (`accounts`, `status`, `current`,
     * `selectionLost`), once per lane per `/status`. Wrapping per lane removed the
     * repetition inside one ranking but left five separate rounds of it; the cache
     * therefore belongs to the REGION and is handed down through `runtime`.
     *
     * The fallback keeps a runtime that was built without services (a test, a
     * one-off script) working, just without the cross-lane sharing.
     */
    const sharedStore = runtime.cachedStore ?? memoizeReads(store);
    return rankLane(api, {
      store: sharedStore,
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

  /**
   * Report to the card: the ranked table plus what this lane would bill now.
   *
   * WHY IT PEEKS RATHER THAN MEASURES. `/status` is called on every settings-panel
   * open AND every 60s by the composer chip. Making each of those start a balance
   * round meant the panel waited one upstream call per account before it could
   * paint, and the chip repeated that forever. The ranking needs credit NUMBERS,
   * not fresh ones — the explicit 刷新 / 重新读取 (`refresh: true`) and the first
   * `/accounts` read are what actually re-measure.
   *
   * `options.refresh` is threaded through for those deliberate paths, so a user
   * who asks for a re-read still gets one.
   */
  async function describe(options = {}) {
    let measureError;
    try {
      /**
       * `cold: true` is what keeps a never-measured region from staying empty
       * forever. A peek still never re-measures an existing snapshot, so the 60s
       * chip poll remains free; it only allows the FIRST read to happen here when
       * nothing else has taken one (no settings card open, fresh profile).
       */
      const snapshot = await measure({ peek: options.refresh !== true, cold: true });
      if (snapshot !== undefined) memberCache = snapshot;
    } catch (error) {
      measureError = error instanceof Error ? error.message : String(error);
      log("measurement failed; showing the previous snapshot", error);
    }
    const ranked = await rank();
    const measuredCount = memberCache === undefined ? 0 : [...memberCache.values()].filter((entry) => entry && entry.credits !== undefined).length;
    return {
      // The SAVED configuration, not just the runtime view. The card seeds its
      // editor from this document when the settings scope is not reachable in the
      // browser, so every editable field has to be present — `order` especially,
      // since it is what ↑/↓ rewrites. Omitting them left the editor with no rows
      // to edit even though a lane existed.
      id: spec.id,
      provider: spec.provider,
      label: spec.label,
      region,
      mode: spec.mode,
      enabled: spec.enabled !== false,
      order: Array.isArray(spec.order) ? spec.order.slice() : [],
      pinned: state.pinned ?? spec.pinned,
      serving: state.serving,
      ranked: ranked.map((row) => ({
        accountId: row.accountId,
        accountName: row.accountName,
        current: row.current === true,
        ...(row.excludedBy === undefined ? {} : { excludedBy: row.excludedBy }),
        ...(row.credits === undefined ? {} : { credits: row.credits }),
        ...(row.probe === undefined ? {} : { probe: row.probe }),
        /**
         * WHY THE BALANCE IS MISSING, when it is.
         *
         * The panel renders a dash for "no credits" — and a dash with no reason is
         * the same pixel whether nothing has been measured yet or the upstream
         * refused the balance read. Only one of those is worth a 刷新, so the reason
         * has to travel with the row. It is read from the measurement cache rather
         * than from the ranked row because the upstream ranking never carries it.
         */
        ...creditErrorOf(memberCache, row.accountId),
      })),
      wouldServe: chooseAccount(ranked, spec.mode, state) ?? null,
      /**
       * The models this lane currently advertises, as the adapter sees them.
       *
       * Rendered by the card so the user can confirm the lane really offers the
       * same list as the upstream plugin — the two used to disagree, and there was
       * no way to tell from the UI which one was wrong.
       */
      models: (() => {
        try {
          return catalog.current().map((model) => ({
            id: model.id,
            name: model.name,
            ...(model.creditMultiplier === undefined ? {} : { creditMultiplier: model.creditMultiplier }),
          }));
        } catch {
          return [];
        }
      })(),
      /**
       * Why the credit column may be empty.
       *
       * Rendered by the card when every row lacks credits: a measurement that
       * silently fails is indistinguishable from "this account has no balance",
       * and the two need different fixes.
       */
      diagnostics: {
        measured: measuredCount,
        probeFile: poolProbePath(region),
        probeCount: (await readProbes(region).catch(() => new Map())).size,
        /**
         * WHEN the snapshot behind these numbers was taken, and whether there is
         * one at all. The card prints this as "最近刷新"; without it the footer had
         * to print the BROWSER's clock, which claimed a refresh that never happened.
         */
        ...measurementStatus(),
        ...(measureError === undefined ? {} : { measureError }),
      },
    };
  }

  /**
   * Re-read the roster from upstream and re-apply the saved model selection.
   *
   * WHY MANUAL AND NOT A TIMER. The model list only changes when the user edits it
   * in the upstream card, which is a rare, deliberate act. Polling for it would
   * cost one `/v3/config` read per region on a timer, forever, to detect a change
   * the user already knows they made — so the default stays "restart to apply" and
   * this is the escape hatch for when that is inconvenient.
   */
  async function refreshModels() {
    const credential = await store.resolve();
    const read = await client.fetchModels(
      credential,
      undefined,
      Array.isArray(runtime.enabledModelIds) ? runtime.enabledModelIds : [],
    );
    const roster = read?.models ?? read;
    if (!Array.isArray(roster) || roster.length === 0) {
      throw new Error("upstream returned an empty roster");
    }
    // The image-capable set depends on the roster itself (the upstream's default rule
    // classifies each model), so it is resolved here, not captured at mount time.
    if (typeof runtime.resolveImageIds === "function") {
      runtime.resolveImageIds(roster);
    }
    const applied = runtime.applySelection(roster);
    catalog.set(applied, "upstream", read?.degraded);
    return applied.map((model) => ({ id: model.id, name: model.name }));
  }

  return {
    spec,
    store,
    catalog,
    client,
    state,
    refreshModels,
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

function creditErrorOf(cache, accountId) {
  const entry = cache?.get?.(accountId) ?? cache?.[accountId];
  return entry?.creditError === undefined ? {} : { creditError: entry.creditError };
}

export { FAILOVER_WORTHY };
