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

import { readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { rankLane, firstUsable, nextUsable } from "./upstream.js";

/**
 * Where the upstream plugin records its probe verdicts.
 *
 * SHARED, AND NOW WRITTEN AS WELL AS READ — see `recordLaneFailure` below. The
 * file name and version come from the upstream source
 * (`.workbuddy-pool.<region>.json`, `version: 1`).
 *
 * WHY THIS IS NOT READ-ONLY ANY MORE. It used to be, on the theory that writing
 * would race the upstream's own read→merge→write. That theory protected a file
 * at the cost of the feature: this store is the ONLY thing that remembers "this
 * account was just rate-limited", so a lane that never wrote it re-picked the
 * same account on the next request, got the same refusal, and reported the same
 * account name again — the exact live report "每次提醒都是同一个账号被切换".
 *
 * The race is real but manageable, and the upstream already solved it the right
 * way: read under the host's file lock, merge one entry, write back atomically
 * (`writePoolProbes`). `recordLaneFailure` does the same, so the two writers
 * cannot lose each other's measurements.
 */
function dshHome(resolveHome) {
  // The upstream resolves its own home the same way (an explicit config path,
  // then $DSH_HOME, then ~/.dsh) and EXPORTS that resolver. Borrowing it means
  // this file cannot disagree with where the upstream actually wrote — which is
  // exactly how the probe lookup went to the wrong directory before.
  return resolveHome === undefined
    ? (process.env.DSH_HOME && process.env.DSH_HOME.trim() !== "" ? process.env.DSH_HOME : join(homedir(), ".dsh"))
    : resolveHome();
}

function poolProbePath(region, resolveHome) {
  const home = dshHome(resolveHome);
  // NOTE THE LEADING DOT: the upstream really writes `.workbuddy-pool.<region>.json`
  // (POOL_STORE_PREFIX = ".workbuddy-pool"). A name without it resolves to a
  // nonexistent file, which reads as "nothing measured" — the exact symptom of a
  // table full of 未检测.
  return join(home, `.workbuddy-pool.${region}.json`);
}

/**
 * Lanes-only quarantine for repeated gateway 401s.
 *
 * WHY THIS IS NOT ANOTHER FIELD IN THE UPSTREAM PROBE FILE. Upstream's
 * `writePoolProbes` reconstructs each entry from its known fields and drops
 * anything else. A strike count stored there would silently disappear on the
 * next upstream write, putting the account back into the 30-minute rotation.
 * This file belongs to lanes, survives upstream rewrites, and is keyed by the
 * same region so the two regions cannot quarantine each other.
 */
function gatewayQuarantinePath(region, resolveHome) {
  return join(dshHome(resolveHome), `.workbuddy-lanes-gateway.${region}.json`);
}

/**
 * Read the gateway-auth quarantine ledger.
 *
 * Missing / malformed / wrong-version files are an empty ledger, matching the
 * upstream probe reader: no memory means "nothing quarantined yet", never an
 * invented failure.
 */
export async function readGatewayQuarantine(region, resolveHome) {
  let raw;
  try {
    raw = await readFile(gatewayQuarantinePath(region, resolveHome), "utf8");
  } catch {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || parsed.version !== 1) return {};
  if (typeof parsed.entries !== "object" || parsed.entries === null) return {};
  const entries = {};
  for (const [accountId, value] of Object.entries(parsed.entries)) {
    if (typeof value !== "object" || value === null) continue;
    if (!Number.isInteger(value.count) || value.count < 1) continue;
    if (typeof value.lastAtMs !== "number" || !Number.isFinite(value.lastAtMs)) continue;
    const pendingRetest = value.pendingRetest === true;
    if (!pendingRetest && (typeof value.retryAtMs !== "number" || !Number.isFinite(value.retryAtMs))) continue;
    entries[accountId] = {
      count: value.count,
      lastAtMs: value.lastAtMs,
      pendingRetest,
      ...(pendingRetest ? {} : { retryAtMs: value.retryAtMs }),
      ...(typeof value.message === "string" ? { message: value.message } : {}),
    };
  }
  return entries;
}

async function writeGatewayQuarantine(region, entries, resolveHome) {
  const path = gatewayQuarantinePath(region, resolveHome);
  const temporary = path + ".tmp-" + process.pid + "-" + Date.now();
  await writeFile(temporary, JSON.stringify({ version: 1, entries }, null, 2) + "\n", { mode: 0o600 });
  await rename(temporary, path);
}

/** How long the first and second gateway-401 failures quarantine an account. */
export const GATEWAY_AUTH_WINDOWS_MS = [
  6 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000,
];

/** Number of gateway-401 strikes before the account becomes 「待复测」. */
export const GATEWAY_AUTH_PENDING_AFTER = 3;

/**
 * Whether a failure is the APISIX/OpenResty edge 401 that upstream classifies
 * as `gateway_auth`. The kind is authoritative; the HTML check is a fallback
 * for test fixtures and callers that only carry status/body.
 */
export function isGatewayAuthFailure(failure) {
  if (failure?.kind === "gateway_auth") return true;
  if (failure?.status !== 401) return false;
  const message = typeof failure?.message === "string" ? failure.message.toLowerCase() : "";
  return message.includes("openresty") || message.includes("apisix") || message.includes("authorization required");
}

/**
 * Make the upstream shim's failover loop treat a gateway 401 as a retryable
 * failure when this lane still has another usable account.
 *
 * The shim's `isFailoverWorthy` deliberately excludes `gateway_auth`: upstream
 * cannot tell whether the edge rejection belongs to the account or the request,
 * so its own pool stops instead of rotating. A lane operator asked for the
 * opposite tradeoff — avoid terminating the turn while another account may
 * work. We therefore hand the shim a `server` failure (the only failover-
 * worthy kind whose HTTP class matches a gateway fault) while keeping
 * `originalKind` and `gatewayAuth` on the reply for our own probe/ledger code.
 *
 * The remap is skipped when no alternative usable account exists. The last
 * attempt keeps `gateway_auth`, so the final error still tells the reader this
 * was an edge rejection rather than inventing a generic server failure.
 */
export function createGatewayFailoverClient(client, options = {}) {
  const { accountIdOf, hasAlternative } = options;
  const attemptsBySignal = new WeakMap();

  const chatStream = async (credential, body, signal, sessionConversationId) => {
    const reply = await client.chatStream(credential, body, signal, sessionConversationId);
    if (reply?.ok === true) return reply;

    const accountId = typeof accountIdOf === "function" ? accountIdOf(credential) : undefined;
    let state;
    if (signal !== null && typeof signal === "object") {
      state = attemptsBySignal.get(signal);
      if (state === undefined) {
        state = { tried: new Set() };
        attemptsBySignal.set(signal, state);
      }
    }
    if (state !== undefined && typeof accountId === "string" && accountId !== "") {
      state.tried.add(accountId);
    }
    if (reply?.kind !== "gateway_auth") return reply;
    if (typeof accountId !== "string" || accountId === "") return reply;

    const tried = state !== undefined ? [...state.tried] : [accountId];
    let alternative = false;
    try {
      alternative = typeof hasAlternative === "function" ? await hasAlternative(tried) : false;
    } catch {
      alternative = false;
    }
    if (alternative !== true) return reply;
    return {
      ...reply,
      kind: "server",
      originalKind: "gateway_auth",
      gatewayAuth: true,
    };
  };

  return new Proxy(client, {
    get(target, property) {
      if (property === "chatStream") return chatStream;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * The probe lanes should treat as authoritative for an account. A pending-retest
 * account has no automatic expiry; the other strikes use the lane's longer
 * window instead of upstream's 30-minute default.
 */
function gatewayProbeOf(entry, nowMs) {
  if (entry === undefined) return undefined;
  if (entry.pendingRetest === true) {
    return {
      outcome: "failed",
      atMs: entry.lastAtMs,
      ...(entry.message === undefined ? {} : { message: entry.message }),
      source: "live-request",
    };
  }
  if (typeof entry.retryAtMs !== "number" || nowMs >= entry.retryAtMs) return undefined;
  return {
    outcome: "failed",
    atMs: entry.lastAtMs,
    retryAtMs: entry.retryAtMs,
    ...(entry.message === undefined ? {} : { message: entry.message }),
    source: "live-request",
  };
}

/**
 * Record one gateway-401 strike for an account and return the new entry.
 *
 * A successful probe (`ok`, from the upstream card's test or a later request)
 * clears the previous strikes. The shared probe is read BEFORE the caller writes
 * this failure, so the clearing decision is based on the verdict that preceded
 * it rather than on the failure being recorded now.
 */
export async function recordGatewayAuthFailure(region, accountId, message, nowMs = Date.now(), options = {}) {
  if (typeof accountId !== "string" || accountId === "") return undefined;
  const entries = await readGatewayQuarantine(region, options.resolveHome);
  const existing = entries[accountId];
  let previousCount = 0;
  if (existing !== undefined) {
    const probes = await readProbes(region, options.resolveHome).catch(() => new Map());
    const previous = probes.get(accountId);
    if (previous?.outcome === "ok" && previous.atMs > existing.lastAtMs) previousCount = 0;
    else previousCount = existing.count;
  }
  const count = previousCount + 1;
  const pendingRetest = count >= GATEWAY_AUTH_PENDING_AFTER;
  const retryAtMs = pendingRetest
    ? undefined
    : nowMs + GATEWAY_AUTH_WINDOWS_MS[Math.min(count - 1, GATEWAY_AUTH_WINDOWS_MS.length - 1)];
  const entry = {
    count,
    lastAtMs: nowMs,
    pendingRetest,
    ...(retryAtMs === undefined ? {} : { retryAtMs }),
    ...(typeof message === "string" && message !== "" ? { message: clip(message) } : {}),
  };
  entries[accountId] = entry;
  await writeGatewayQuarantine(region, entries, options.resolveHome);
  return entry;
}

/**
 * Apply the lanes-only quarantine on top of upstream's ranked rows. Upstream
 * still sees its own 30-minute probe; this is the layer that keeps the account
 * out of a lane for 6h/24h, then until a successful retest.
 */
export function applyGatewayQuarantine(ranked, entries, nowMs = Date.now()) {
  if (entries === undefined || entries === null) return ranked;
  return ranked.map((row) => {
    const entry = entries[row.accountId];
    if (entry === undefined) return row;
    // A successful probe newer than the last strike is proof the account works;
    // do not keep a stale quarantine over it.
    if (row.probe?.outcome === "ok" && row.probe.atMs > entry.lastAtMs) return row;
    const probe = gatewayProbeOf(entry, nowMs);
    if (probe === undefined) return row;
    return {
      ...row,
      excludedBy: row.excludedBy ?? "failed",
      probe,
      gatewayAuth: {
        count: entry.count,
        pendingRetest: entry.pendingRetest === true,
        ...(entry.retryAtMs === undefined ? {} : { retryAtMs: entry.retryAtMs }),
        lastAtMs: entry.lastAtMs,
      },
    };
  });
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
 * Turn one shim failure into the probe entry the pool store expects, or undefined.
 *
 * DELEGATES THE CLASSIFICATION AND THE CLOCK TO THE UPSTREAM. Both functions are
 * exported by dsh-connect-workbuddy 5.34.3 (`outcomeOfFailure`, `cooldownOf`), and
 * this file used to carry its own hand-written copies of them — a failure→outcome
 * table and an ISO-instant regex — on the assumption they were private. They are
 * not. A second copy of a rule the upstream already owns is exactly the "fixed one
 * end, missed the other" shape this project keeps hitting: the upstream could add
 * an outcome or change a cooldown window and the lane would keep stamping the old
 * answer, with no compile error and no test failure.
 *
 * WHAT THE SHIM HANDS OVER vs WHAT THE UPSTREAM WANTS. The shim reports
 * `{status, kind, message, modelId}`; `outcomeOfFailure` wants `(status, body)`.
 * The message IS the upstream body for a classified failure, so it can be passed
 * straight through — the classification is then literally the same decision the
 * upstream would have made for the same response.
 *
 * `client` (a malformed REQUEST) and `channel_reject` (a gateway content scan) are
 * filtered out afterwards: neither says anything about the ACCOUNT, and recording
 * either would sideline a healthy account over a bad body.
 *
 * @param {{status?: number, kind?: string, message?: string, modelId?: string}} failure
 * @param {number} [nowMs]
 * @returns {{outcome: string, atMs: number, retryAtMs?: number, message?: string, source: string, modelId?: string}|undefined}
 */
export function probeOfFailure(failure, nowMs = Date.now(), api = undefined) {
  if (failure?.kind === "client" || failure?.kind === "channel_reject") return undefined;
  const status = typeof failure?.status === "number" ? failure.status : 0;
  const message = typeof failure?.message === "string" ? failure.message : "";
  /**
   * WITHOUT THE UPSTREAM LOADED, NOTHING IS INVENTED. A lane whose upstream could
   * not be imported cannot serve traffic at all, so this path is only reachable
   * from a test or a partially wired host; answering `undefined` there keeps the
   * file honest instead of fabricating a verdict from a local guess.
   */
  const classify = api?.outcomeOfFailure;
  const cool = api?.cooldownOf;
  if (typeof classify !== "function") return undefined;
  const outcome = classify(status, message);
  if (typeof outcome !== "string" || outcome === "" || outcome === "ok") return undefined;
  /**
   * THE COOLDOWN IS THE UPSTREAM'S, INCLUDING ITS `retrySource`. A transport failure
   * (status 0) is the one case the upstream handles in `recordAccountFailure`
   * rather than in `cooldownOf`, because its window is local (one minute) and not
   * derived from any upstream words — so it is mirrored here, and only here.
   */
  const transport = status === 0;
  const cooled = transport
    ? { retryAtMs: nowMs + TRANSPORT_COOLDOWN_MS }
    : typeof cool === "function"
      ? cool({ outcome, retryAfter: null, nowMs, body: message })
      : {};
  return {
    outcome,
    atMs: nowMs,
    ...(cooled?.retryAtMs === undefined ? {} : { retryAtMs: cooled.retryAtMs }),
    ...(message === "" ? {} : { message: clip(message) }),
    source: "live-request",
    ...(typeof failure.modelId === "string" && failure.modelId !== "" ? { modelId: failure.modelId } : {}),
  };
}

/**
 * A transport failure (no HTTP status) cools down for one minute.
 *
 * THE ONE CONSTANT THAT STAYS LOCAL, because it is local upstream too: the
 * upstream's `recordAccountFailure` uses its own `TRANSPORT_COOLDOWN_MS` for
 * status 0 rather than routing it through `cooldownOf`, and that constant is not
 * exported. A test asserts this value against the upstream's for the reason given
 * above — diverging silently is the failure mode.
 */
export const TRANSPORT_COOLDOWN_MS = 60000;

/** A failure message, capped so one upstream body cannot bloat the store. */
function clip(text) {
  const collapsed = String(text).replace(/\s+/gu, " ").trim();
  return collapsed.length <= 300 ? collapsed : collapsed.slice(0, 299) + "…";
}

/**
 * Record one account failure in the SHARED probe store.
 *
 * THE BUG THIS EXISTS FOR. The upstream shim calls `onAccountFailure` after a
 * failed attempt, and the upstream plugin wires that straight into its pool
 * store. A lane passed no such option at all, so:
 *
 *   request fails on 刘小木头 → shim fails over → answer arrives
 *   …but nothing wrote "刘小木头 was rate-limited"
 *   next request → the ranking has no reason to avoid it → picks 刘小木头 again
 *   → fails again → the same "「刘小木头」被限流" notice, forever
 *
 * The lane looked like it was rotating accounts because the ANSWER came from a
 * different one; the NOTICE kept naming the same victim because the verdict was
 * never persisted. That is the reported "理论上账号切换了，为什么每次提醒都是同一个
 * 账号".
 *
 * WHY IT MERGES RATHER THAN REPLACES. The upstream and the lanes write the same
 * file, and every other account's measurement must survive this one write. So:
 * read, merge a single key, write atomically. The read is best-effort (a missing
 * or corrupt file becomes an empty document, exactly as `readProbes` does).
 *
 * @param {string} region
 * @param {string} accountId
 * @param {{ outcome: string, atMs: number, retryAtMs?: number, message?: string, source?: string, modelId?: string }} probe
 */
export async function recordProbe(region, accountId, probe, options = {}) {
  if (typeof accountId !== "string" || accountId === "") return;
  if (typeof probe?.outcome !== "string") return;
  const path = poolProbePath(region, options.resolveHome);
  let document = { version: 1, probes: {} };
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && parsed.version === 1 && typeof parsed.probes === "object" && parsed.probes !== null) {
      document = parsed;
    }
  } catch {
    // Missing or unreadable: start from a fresh document rather than failing the
    // request path over a measurement.
  }
  document.probes = {
    ...document.probes,
    [accountId]: {
      outcome: probe.outcome,
      atMs: probe.atMs,
      ...(probe.retryAtMs === undefined ? {} : { retryAtMs: probe.retryAtMs }),
      ...(probe.message === undefined ? {} : { message: probe.message }),
      ...(probe.source === undefined ? {} : { source: probe.source }),
      ...(probe.modelId === undefined ? {} : { modelId: probe.modelId }),
      /**
       * THE NAME IS PART OF THE UPSTREAM FORMAT (`isProbe` accepts
       * `accountName`), and it is what makes the file readable to a human and to
       * the card. Dropping it here left every entry nameless even when the caller
       * supplied one.
       */
      ...(probe.accountName === undefined ? {} : { accountName: probe.accountName }),
    },
  };
  /**
   * ATOMIC REPLACE, not an in-place truncate-write. A half-written JSON file is
   * read by every other lane as "nothing measured", which would silently drop the
   * verdict this write exists to record.
   */
  const temp = path + ".tmp-" + process.pid + "-" + Date.now();
  await writeFile(temp, JSON.stringify(document, null, 2) + "\n", { mode: 0o600 });
  await rename(temp, path);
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
  /**
   * Fold a just-observed verdict into the CURRENT snapshot.
   *
   * WHY NOT ONLY WRITE THE FILE. `describe()` reads the snapshot through
   * `measure({peek:true})` and then REPLACES the lane's `memberCache` with it. A
   * failure recorded only into `memberCache` would therefore be undone by the very
   * next `/status` — the terminal would show the account as healthy again seconds
   * after it was rate-limited, and the ranking would bill it again.
   *
   * So the write has two halves and both matter: the FILE, so other lanes and later
   * processes know; and THIS SNAPSHOT, so the panel and the next ranking in this
   * process agree before the file is read back.
   */
  snapshot.note = function (accountId, patch) {
    if (accountId === undefined || patch === undefined) return;
    /**
     * A NOTE CREATES THE SNAPSHOT IF THERE IS NONE.
     *
     * WHY THIS IS NOT A LIE. `cached` means "what this region knows about its
     * accounts", and a verdict someone just observed is knowledge — arguably
     * better knowledge than a balance read from a minute ago. Without this, the
     * first failure of a session was written to the FILE but not to the snapshot,
     * so the very next `describe()` (which PREFERS the snapshot) re-read the empty
     * one and showed the account as untested — and the ranking billed it again.
     *
     * `measuredAtMs` stays 0 on such a snapshot, so `status()` reports "not
     * measured" and the panel still says the balances have not been read.
     */
    if (cached === undefined) cached = new Map();
    const previous = cached.get(accountId) ?? {};
    cached.set(accountId, { ...previous, ...patch });
  };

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
    /**
     * THE PROBE FILE IS READ ON THE REQUEST PATH, and that is the point.
     *
     * WHY THE MEMORY SNAPSHOT IS NOT ENOUGH. `memberCache` is only filled by
     * `describe()`, i.e. by the settings card and the composer chip's poll. The
     * request path (`prepareAccount` → `rank`) runs on EVERY completion, and on a
     * session where nobody has opened a panel it ran with NO verdicts at all — so a
     * rate-limited account stayed a candidate and was billed again.
     *
     * Worse, the upstream plugin is a SECOND WRITER of the same file: its own
     * requests also record failures there. A lane that only read memory would not
     * hear those, so "原插件已经知道这个号被限流了" would not stop the lane from
     * using it.
     *
     * The file is small and this is one read per ranking (up to a few per request,
     * all sharing `memoizeReads`' window). Verdicts are what decide which account
     * gets charged, so this is the right place to pay a millisecond.
     */
    const probes = await readProbes(region).catch(() => new Map());
    return ordered
      .map((id) => byId.get(id))
      .filter((row) => row !== undefined)
      .map((row) => {
        // THE NEWER VERDICT WINS, not "the in-memory one". `memberCache` comes
        // from a card poll and can be arbitrarily old (peek reuses it forever);
        // the upstream plugin writes the same probe file on every request. The
        // cache winning unconditionally made the lane keep billing an account
        // the upstream had already recorded as failed after the poll. Compare
        // the timestamps instead of trusting the storage location.
        const probe = newerProbe(probeOf(memberCache, row.id).probe, probes.get(row.id));
        return {
          accountId: row.id,
          accountName: row.accountName,
          ...(row.tokenExpiresAtMs === undefined ? {} : { tokenExpiresAtMs: row.tokenExpiresAtMs }),
          // Validity, not just balance: upstream's rankPool excludes a
          // desktop/import credential whose token has expired (`credential-expired`).
          // It can only do that when the owner travels with the member; dropping
          // it here made every expired read-only account look usable to a lane.
          ...(row.credentialOwner === undefined ? {} : { credentialOwner: row.credentialOwner }),
          ...(row.enterprise === undefined ? {} : { enterprise: row.enterprise }),
          ...creditOf(memberCache, row.id),
          ...(probe === undefined ? {} : { probe }),
        };
      });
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
    const ranked = await rankLane(api, {
      store: sharedStore,
      region,
      order: orderWithPin(spec, members.map((member) => member.accountId)),
      members,
      currentAccountId: state.serving,
    });
    /**
     * Upstream's rankPool only knows the shared probe file, where a gateway 401
     * is a 30-minute `failed` cooldown. The lanes-only ledger extends that to
     * 6h/24h and then a manual-retest state, so it has to be applied after the
     * upstream ranking and BEFORE any caller chooses an account.
     */
    const quarantine = await readGatewayQuarantine(region).catch(() => ({}));
    return applyGatewayQuarantine(ranked, quarantine, Date.now());
  }

  /** Seed credits/probes from a card poll so the request path never fetches. */
  function seed(measurements) {
    memberCache = measurements;
  }

  /**
   * Remember that one account just failed, for THIS REGION.
   *
   * WHY IT GOES TO THE SHARED FILE rather than to a field on this lane. "This
   * account is rate-limited" is a property of the ACCOUNT, not of one lane: if
   * lane A learns it and lane B does not, lane B bills the same dead account and
   * pays the same failure again. The pool store is the region's one memory, and
   * every lane already reads it (`measure`), so one write fixes every lane.
   *
   * WHY IT ALSO REFRESHES `memberCache`. The ranking this lane just computed was
   * built from the OLD verdicts. Updating the file without updating the in-memory
   * snapshot means the very next `rank()` — the failover lookup two lines later —
   * still sees the account as usable and hands it straight back, which is the loop
   * this method exists to break.
   */
  async function recordFailure(accountId, failure) {
    const nowMs = Date.now();
    // The upstream's own classifier and clock — see `probeOfFailure`.
    const probe = probeOfFailure(failure, nowMs, api);
    if (probe === undefined) return;
    /**
     * A gateway 401 is recorded in the shared probe file too, but upstream's
     * cooldown for it is only 30 minutes. Keep a lanes-owned strike ledger and
     * give it the longer quarantine before writing the shared verdict: the
     * ledger's clear-on-ok check must see the verdict that PRECEDED this failure.
     */
    let effectiveProbe = probe;
    if (isGatewayAuthFailure(failure)) {
      try {
        const entry = await recordGatewayAuthFailure(region, accountId, failure.message, nowMs);
        const quarantined = gatewayProbeOf(entry, nowMs);
        if (quarantined !== undefined) effectiveProbe = quarantined;
      } catch (error) {
        // A failed ledger write must not fail the request; the shared 30-minute
        // verdict still applies, and the next failure can try again.
        log(`could not extend the gateway-auth quarantine of ${accountId}`, error);
      }
    }
    /**
     * The display name travels with the verdict so the store stays readable to a
     * human (and to the card, which lists names beside outcomes). It is optional in
     * the upstream format, so an unknown id simply omits it.
     */
    /**
     * THE NAME COMES FROM THE ROSTER, NOT FROM `memberCache`. The cache is only
     * populated once a measurement has run, and the FIRST failure of a session
     * happens before any panel was opened — so reading it from there left the entry
     * nameless exactly in the case that matters. The roster is the same source the
     * ranking uses, and it is already cached for the request's lifetime.
     */
    const accountName = await (runtime.cachedStore ?? store)
      .accounts()
      .then((rows) => rows.find((row) => row.id === accountId)?.accountName)
      .catch(() => undefined);
    try {
      await recordProbe(region, accountId, {
        ...probe,
        ...(typeof accountName === "string" && accountName !== "" ? { accountName } : {}),
      });
    } catch (error) {
      // A failed write must never fail the request the user is waiting on; the
      // worst case is one more retry on a bad account.
      log(`could not record the failure of ${accountId}`, error);
    }
    /**
     * BOTH HALVES, IN THE RIGHT ORDER. The region snapshot is the authoritative one
     * (`describe()` re-reads it into `memberCache` on every /status), so it is
     * updated through the runtime's own measurement rather than straight on the Map.
     */
    try {
      runtime.measure?.note?.(accountId, { probe: effectiveProbe });
    } catch {
      // A measurement that cannot accept the note is not worth failing the request.
    }
    if (memberCache !== undefined) {
      const previous = memberCache.get(accountId) ?? {};
      memberCache.set(accountId, { ...previous, probe: effectiveProbe });
    }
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
   * Whether another usable account remains after `triedAccountIds`.
   *
   * Separate from `failoverAccount` because the gateway remap in the client
   * wrapper only needs the yes/no answer: asking `failoverAccount` would read
   * or refresh the next credential twice (once for the check, once for the
   * shim's actual failover). Manual mode deliberately never fails over, so it
   * never reports an alternative.
   */
  async function hasAlternative(triedAccountIds) {
    if (spec.mode === "manual") return false;
    try {
      const ranked = await rank();
      return nextUsable(ranked, triedAccountIds) !== undefined;
    } catch (error) {
      log("failover availability check failed", error);
      return false;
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
        ...(row.gatewayAuth === undefined ? {} : { gatewayAuth: row.gatewayAuth }),
        /**
         * THE SNAPSHOT WINS OVER THE RANKING'S COPY.
         *
         * The upstream `rankPool` echoes back whatever members it was handed, and
         * those members carry the lane's own `memberCache` — so the two normally
         * agree. But they can DIVERGE for one important case: the failure this lane
         * recorded two lines earlier (see `recordFailure`) is in the snapshot and not
         * yet in the ranking, because the ranking was computed from the previous
         * verdicts. Preferring the snapshot is what makes the panel show "被限流"
         * immediately instead of one poll later — and it is the more trustworthy of
         * the two, since the lane did the reading.
         */
        ...(row.credits === undefined ? creditOf(memberCache, row.accountId) : { credits: row.credits }),
        ...(row.probe === undefined ? probeOf(memberCache, row.accountId) : { probe: row.probe }),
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
    // `installRoster` also re-reads the upstream model selection live, so a checkbox
    // changed in the upstream card takes effect on this refresh instead of the next
    // restart.
    let applied;
    if (typeof runtime.installRoster === "function") {
      applied = runtime.installRoster(roster, "upstream", read?.degraded);
    } else {
      if (typeof runtime.resolveImageIds === "function") {
        runtime.resolveImageIds(roster);
      }
      applied = runtime.applySelection(roster);
      catalog.set(applied, "upstream", read?.degraded);
    }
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
    hasAlternative,
    describe,
    seed,
    recordFailure,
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

/**
 * The lane's MEMBERS, in the lane's order, with a manual pin forced to the front.
 *
 * WHY THIS IS MEMBERSHIP, NOT JUST AN ORDER. The settings card lets the user tick
 * the accounts a lane may spend. `order` is the only field that recording can live
 * in — the schema has no separate "participates" flag (see `lib/config.js`) — so
 * `order` has to BE the member list. It used to be read as a preference instead:
 * the saved ids went to the front and every OTHER account in the vault was
 * appended behind them. The visible result was a lane whose card listed a dozen
 * accounts, with the ones the user had explicitly unticked sitting in the list
 * (and, worse, still able to serve when the ticked ones were rate-limited).
 *
 * WHY AN EMPTY ORDER STILL MEANS "EVERYONE". `order: []` is what a lane carries
 * before anyone has ticked anything — a freshly added lane, or a config written by
 * hand or by an older version. Reading it as "no members" would turn those lanes
 * into dead providers with nothing on screen explaining why, and this project
 * already treats that failure mode as the one to avoid: with both this bundle and
 * the upstream switched off, the user has no WorkBuddy models at all (see README's
 * "为什么默认关"). So an empty list is "not restricted yet", and the card says so
 * in words rather than leaving it to be inferred.
 *
 * @param {object} spec - the lane's saved configuration ({ mode, order, pinned }).
 * @param {string[]} available - every account id the credential vault currently has.
 * @returns {string[]} the ids this lane may bill, best first.
 */
export function orderWithPin(spec, available) {
  const present = new Set(available);
  const saved = Array.isArray(spec.order) ? spec.order : [];
  // `available.slice()` in the unrestricted case: the roster's own order is the
  // best default, and copying keeps the caller's array out of our result.
  const base = saved.length === 0 ? available.slice() : saved.filter((id) => present.has(id));
  /**
   * The pin is a member in its own right. The editor only offers pins drawn from
   * the ticked accounts, but a config edited by hand (or one whose ticked account
   * was later removed from the vault) can name a pin the order never mentions —
   * putting it first is what makes `mode: manual` mean what it says.
   */
  const pinned = spec.mode === "manual" && spec.pinned !== undefined && present.has(spec.pinned) ? spec.pinned : undefined;
  const ordered = pinned === undefined ? base : [pinned, ...base.filter((id) => id !== pinned)];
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

/**
 * Pick the more recent of two probe verdicts.
 *
 * The arrival order is not the freshness order: the in-memory snapshot can come
 * from a card poll minutes ago while the file was written by the upstream plugin
 * a second ago (or the other way around). `atMs` is on every probe the file
 * reader accepts; a probe without one cannot be compared and loses to a dated one.
 *
 * On a tie the file entry wins: it is the shared record every lane and the
 * upstream read, and this process has no claim to be more authoritative.
 */
function newerProbe(memoryProbe, fileProbe) {
  if (memoryProbe === undefined) return fileProbe;
  if (fileProbe === undefined) return memoryProbe;
  const memoryAt = typeof memoryProbe.atMs === "number" ? memoryProbe.atMs : 0;
  const fileAt = typeof fileProbe.atMs === "number" ? fileProbe.atMs : 0;
  return fileAt >= memoryAt ? fileProbe : memoryProbe;
}

function creditErrorOf(cache, accountId) {
  const entry = cache?.get?.(accountId) ?? cache?.[accountId];
  return entry?.creditError === undefined ? {} : { creditError: entry.creditError };
}

export { FAILOVER_WORTHY };
