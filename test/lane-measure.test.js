/**
 * The card's credit/status data: where it comes from and what "no verdict" means.
 *
 * Two failures were shipped here and both were invisible without a running host:
 *
 *   1. the probe file name was missing its LEADING DOT
 *      (`.workbuddy-pool.<region>.json`), so the read always hit ENOENT and every
 *      row said 未检测;
 *   2. nothing ever populated the measurement cache, so every credit cell was an
 *      em dash even when the file was found.
 *
 * These tests pin the file shape and the per-account degradation.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { readProbes } = await import("../lib/lane.js");

async function withHome(contents, body) {
  const home = await mkdtemp(join(tmpdir(), "wb-lanes-"));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    if (contents !== undefined) {
      await writeFile(join(home, ".workbuddy-pool.cn.json"), typeof contents === "string" ? contents : JSON.stringify(contents));
    }
    return await body(home);
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
}

test("the probe file is read from the dotted name the upstream writes", async () => {
  await withHome({ version: 1, probes: { aaa: { outcome: "ok", atMs: 1 } } }, async () => {
    const probes = await readProbes("cn");
    assert.equal(probes.size, 1, "a missing leading dot would make this empty");
    assert.equal(probes.get("aaa").outcome, "ok");
  });
});

test("a missing file is 'nothing measured', not an error", async () => {
  await withHome(undefined, async () => {
    assert.equal((await readProbes("cn")).size, 0);
  });
});

test("unparsable JSON is 'nothing measured'", async () => {
  await withHome("{not json", async () => {
    assert.equal((await readProbes("cn")).size, 0);
  });
});

test("an unknown store version is ignored", async () => {
  await withHome({ version: 99, probes: { aaa: { outcome: "ok", atMs: 1 } } }, async () => {
    assert.equal((await readProbes("cn")).size, 0);
  });
});

test("malformed entries are dropped individually", async () => {
  await withHome(
    { version: 1, probes: { good: { outcome: "rate-limited", atMs: 1, retryAtMs: 2, message: "x" }, bad: { outcome: "ok" }, alsoBad: null } },
    async () => {
      const probes = await readProbes("cn");
      assert.equal(probes.size, 1);
      assert.deepEqual(probes.get("good"), { outcome: "rate-limited", atMs: 1, retryAtMs: 2, message: "x" });
    },
  );
});

test("the region is part of the file name", async () => {
  await withHome({ version: 1, probes: { aaa: { outcome: "ok", atMs: 1 } } }, async () => {
    assert.equal((await readProbes("cn")).size, 1);
    // `global` looks for a different file, which this home does not have.
    assert.equal((await readProbes("global")).size, 0);
  });
});

/**
 * ONE MEASUREMENT PER REGION, NOT ONE PER LANE-PER-ROUTE.
 *
 * THE BUG THIS PINS. `/status` measured inside every lane and `/accounts` then
 * measured the same accounts again, so opening the settings panel with five lanes
 * over four accounts cost 28 balance reads for four numbers. On a phone against a
 * remote host that delay is the "保存中…" that never finishes.
 *
 * The measurement is a property of the ACCOUNT, so it is now a property of the
 * region and both routes share one round. These tests count calls, because the
 * failure was purely a call-count failure — every value on screen was correct.
 */
const { createMeasurement } = await import("../lib/lane.js");

function countingStore(ids) {
  return {
    accounts: async () => ids.map((id) => ({ id, accountName: id })),
    credentialFor: async (id) => ({ id }),
  };
}

test("every lane and both routes share ONE balance round per region", async () => {
  const ids = ["a", "b", "c", "d"];
  const reads = [];
  const measure = createMeasurement({
    store: countingStore(ids),
    client: { fetchCredits: async (credential) => { reads.push(credential.id); return { total: 10 }; } },
    region: "cn",
    logger: { warn() {} },
  });
  // /status: one describe() per lane.
  await Promise.all(["l1", "l2", "l3", "l4", "l5"].map(() => measure()));
  // /accounts: the same round, not a second one.
  await measure();
  assert.deepEqual(reads.sort(), ids, "four accounts must cost four reads, not twenty-eight");
});

test("a deliberate refresh still reads the balances again", async () => {
  let reads = 0;
  const measure = createMeasurement({
    store: countingStore(["a"]),
    client: { fetchCredits: async () => { reads += 1; return { total: 1 }; } },
    region: "cn",
    logger: { warn() {} },
  });
  await measure();
  await measure();
  assert.equal(reads, 1, "a second open inside the window reuses the round");
  await measure({ refresh: true });
  assert.equal(reads, 2, "刷新 must never be answered from the cache");
});

test("one dead balance read blanks one row, and says why", async () => {
  const measure = createMeasurement({
    store: countingStore(["good", "bad"]),
    client: {
      fetchCredits: async (credential) => {
        if (credential.id === "bad") throw new Error("upstream refused");
        return { total: 7 };
      },
    },
    region: "cn",
    logger: { warn() {} },
  });
  const measured = await measure();
  assert.equal(measured.get("good").credits.total, 7);
  assert.equal(measured.get("bad").credits, undefined, "a failed read is not a zero balance");
  assert.match(measured.get("bad").creditError, /upstream refused/, "the reason must survive for the tooltip");
});

test("a COLD /status fills the snapshot, and once filled it stays free", async () => {
  /**
   * THE LIVE REPORT THIS PINS: "有时候账号状态和积分都没有".
   *
   * `/status` is what the composer panel and the 60s chip poll call. It used to
   * PEEK unconditionally, and only the settings card's `/accounts` measured — so
   * on a profile where that card was never opened, the panel rendered every credit
   * as a dash and no account state, forever. The cold allowance is what turns the
   * first poll into one measurement and every later poll into a free read.
   */
  const measure = createMeasurement({
    store: countingStore(["a", "b"]),
    client: { fetchCredits: async (credential) => ({ total: credential.id === "a" ? 12 : 34 }) },
    region: "cn",
    logger: { warn() {} },
  });
  assert.equal(measure.status().ready, false, "nothing measured yet");
  assert.equal(measure.status().measuredAtMs, undefined);

  const cold = await measure({ peek: true, cold: true });
  assert.equal(cold.size, 2, "the cold peek must actually read the roster");
  assert.equal(cold.get("a").credits.total, 12);

  const status = measure.status();
  assert.equal(status.ready, true, "the snapshot exists after one cold round");
  assert.equal(typeof status.measuredAtMs, "number", "and it carries the real read time");
  assert.equal(status.withCredits, 2);

  // A plain peek is still free: this is what the 60s poll relies on.
  let reads = 0;
  const spy = createMeasurement({
    store: countingStore(["a"]),
    client: { fetchCredits: async () => { reads += 1; return { total: 1 }; } },
    region: "cn",
    logger: { warn() {} },
  });
  await spy({ peek: true, cold: true });
  await spy({ peek: true, cold: true });
  await spy({ peek: true });
  assert.equal(reads, 1, "only the first cold peek may read; the rest are free");
});

test("a failed cold attempt is not retried on every poll", async () => {
  /**
   * An unreachable vault must not turn the 60s chip timer into a request loop.
   * The cold allowance is bounded by COLD_RETRY_MS: after one failed attempt the
   * next peek answers from nothing until that window elapses.
   */
  let attempts = 0;
  const measure = createMeasurement({
    store: { accounts: async () => { attempts += 1; throw new Error("vault unreadable"); }, credentialFor: async () => undefined },
    client: { fetchCredits: async () => ({ total: 1 }) },
    region: "cn",
    logger: { warn() {} },
  });
  await measure({ peek: true, cold: true });
  const afterFirst = attempts;
  await measure({ peek: true, cold: true });
  await measure({ peek: true, cold: true });
  assert.equal(attempts, afterFirst, "a failed round is not retried inside the window");
  assert.equal(measure.status().ready, false, "and an empty round is never cached as an answer");
});

test("a failed request is REMEMBERED, so the next one bills another account", async () => {
  /**
   * THE LIVE REPORT THIS PINS: 「理论上账号切换了，为什么每次提醒都是同一个账号被切换」.
   *
   * The shim calls `onAccountFailure` after a failed attempt. This bundle passed no
   * such option, so nothing ever wrote "this account is rate-limited" — the ranking
   * had no reason to demote it, picked it first again, failed again, and printed the
   * same name again. The answer really did come from a second account; the NOTICE
   * named the same victim because the verdict was never persisted.
   */
  const { createLaneRuntime, createMeasurement, probeOfFailure, recordProbe } = await import("../lib/lane.js");
  const home = await mkdtemp(join(tmpdir(), "wb-lane-record-"));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const accounts = [{ id: "aaa", accountName: "刘小木头" }, { id: "bbb", accountName: "刘剑晓" }];
    const runtime = {
      store: { accounts: async () => accounts, credentialFor: async (id) => ({ id }) },
      client: { fetchCredits: async () => ({ total: 1 }) },
      catalog: { current: () => [] },
    };
    const measure = createMeasurement({ ...runtime, region: "cn", logger: { warn() {} } });
    const api = {
      /**
       * THE UPSTREAM'S CLASSIFIER, STOOD IN FOR. The lane no longer owns a
       * failure→outcome table (that was the point of the refactor), so the test has
       * to supply the same two functions a real host exports. They are kept honest by
       * the separate "delegates to the upstream" test below, which checks the real
       * exported symbols rather than this stub.
       */
      outcomeOfFailure: (status) => status === 429 ? "rate-limited" : status === 0 ? "unavailable" : "failed",
      cooldownOf: ({ nowMs }) => ({ retryAtMs: nowMs + 60000 }),
      workBuddyWebStatus: async () => ({
        pool: {
          accounts: [
            { accountId: "aaa", accountName: "刘小木头" },
            { accountId: "bbb", accountName: "刘剑晓" },
          ],
        },
      }),
    };
    const lane = createLaneRuntime({
      api,
      spec: { id: "x", provider: "workbuddy-x", label: "x", region: "cn", mode: "priority", order: ["aaa", "bbb"] },
      runtime: { ...runtime, measure },
    });

    await lane.recordFailure("aaa", { status: 429, kind: "soft_rate", message: "rate limited" });

    // The file now carries the verdict…
    const stored = JSON.parse(await readFile(join(home, ".workbuddy-pool.cn.json"), "utf8"));
    assert.equal(stored.version, 1);
    assert.equal(stored.probes.aaa.outcome, "rate-limited", "the failure must reach the shared store");
    assert.equal(typeof stored.probes.aaa.retryAtMs, "number", "and carry its cooldown");
    assert.equal(stored.probes.aaa.accountName, "刘小木头", "with the name, so the store stays readable");

    // …and the in-memory snapshot agrees, so /status cannot un-learn it on the next poll.
    // The snapshot exists because a verdict is knowledge, but it has NOT measured
    // any balance — the panel must still say so rather than claim fresh numbers.
    const status = measure.status();
    assert.equal(status.ready, true, "the verdict is knowledge, so the snapshot exists");
    assert.equal(status.measuredAtMs, undefined, "but no balance round was ever taken");
    assert.equal(status.withCredits, 0);
    const doc = await lane.describe();
    const rankedAaa = doc.ranked.find((row) => row.accountId === "aaa");
    assert.equal(rankedAaa.probe.outcome, "rate-limited", "the next /status must show the verdict");
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("the probe written for a failure survives a concurrent write from the upstream", async () => {
  /**
   * Both writers share one file. A write that REPLACED the document would erase
   * every other account the upstream had just measured — so the contract is MERGE,
   * and this pins it by writing two different accounts in sequence.
   */
  const { recordProbe } = await import("../lib/lane.js");
  const home = await mkdtemp(join(tmpdir(), "wb-lane-merge-"));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    await recordProbe("cn", "aaa", { outcome: "rate-limited", atMs: 1, retryAtMs: 2 });
    await recordProbe("cn", "bbb", { outcome: "ok", atMs: 3 });
    const stored = JSON.parse(await readFile(join(home, ".workbuddy-pool.cn.json"), "utf8"));
    assert.equal(stored.probes.aaa.outcome, "rate-limited", "the first verdict must survive");
    assert.equal(stored.probes.bbb.outcome, "ok", "and the second must be added");
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("a failure kind that is not about the account is not recorded", async () => {
  /**
   * A malformed REQUEST (client 4xx) or a gateway content scan (channel_reject)
   * says nothing about the account. Recording it would sideline a healthy account.
   */
  const { probeOfFailure } = await import("../lib/lane.js");
  const api = {
    outcomeOfFailure: (status) => (status === 429 ? "rate-limited" : "failed"),
    cooldownOf: ({ nowMs }) => ({ retryAtMs: nowMs + 60000 }),
  };
  assert.equal(probeOfFailure({ status: 400, kind: "client", message: "bad body" }, 1, api), undefined);
  assert.equal(probeOfFailure({ status: 400, kind: "channel_reject", message: "scan" }, 1, api), undefined);
  assert.equal(probeOfFailure({ status: 429, kind: "soft_rate", message: "slow down" }, 1, api).outcome, "rate-limited");
});

test("the failure verdict is the UPSTREAM's classification, not a local copy", async () => {
  /**
   * THE REFACTOR THIS PINS. This file used to carry its own failure→outcome table
   * and its own ISO-instant regex, written on the assumption that the upstream kept
   * those private. It does not: `outcomeOfFailure` and `cooldownOf` are both
   * exported (asserted below against the real package). A second copy of a rule the
   * upstream owns drifts silently, so the lane now delegates.
   *
   * The test drives the delegation through a sentinel: if the lane ever stops
   * calling the upstream's function, the sentinel outcome disappears.
   */
  const { probeOfFailure } = await import("../lib/lane.js");
  const sentinel = {
    outcomeOfFailure: () => "SENTINEL-OUTCOME",
    cooldownOf: ({ nowMs }) => ({ retryAtMs: nowMs + 1234 }),
  };
  const probe = probeOfFailure({ status: 429, kind: "soft_rate", message: "x" }, 1000, sentinel);
  assert.equal(probe.outcome, "SENTINEL-OUTCOME", "the upstream classifier decides the outcome");
  assert.equal(probe.retryAtMs, 2234, "and the upstream clock decides the cooldown");

  // No upstream loaded: no verdict is invented.
  assert.equal(probeOfFailure({ status: 429, kind: "soft_rate", message: "x" }, 1000, undefined), undefined);
});

test("the two upstream helpers this lane depends on are actually exported", async () => {
  /**
   * A SOURCE-LEVEL CHECK, because the package cannot be imported here without its
   * peer dependencies. If a future upstream release makes these private, the lane's
   * failure recording would go quiet — this test fails first.
   */
  const { readFileSync, existsSync } = await import("node:fs");
  const candidates = [
    "/data/dsh/profiles/web/node_modules/dsh-connect-workbuddy/lib/index.js",
    new URL("../../../node_modules/dsh-connect-workbuddy/lib/index.js", import.meta.url).pathname,
  ];
  const path = candidates.find((candidate) => existsSync(candidate));
  if (path === undefined) {
    // A machine without the upstream installed cannot answer this; the pure tests
    // above still cover the delegation contract.
    return;
  }
  const source = readFileSync(path, "utf8");
  const exportLine = source.split("\n").filter((line) => line.startsWith("export {")).pop() ?? "";
  for (const name of ["outcomeOfFailure", "cooldownOf"]) {
    assert.ok(exportLine.includes(name), name + " must stay exported by dsh-connect-workbuddy");
  }
});

test("the REQUEST path honours a verdict the upstream plugin wrote", async () => {
  /**
   * THE OTHER HALF OF THE REPORT. Even after a lane learned to record its own
   * failures, it only ever READ verdicts through `memberCache` — which is filled by
   * `describe()` (the settings card and the chip poll), never by the request path.
   * On a session where no panel was opened, `prepareAccount()` therefore ranked with
   * no verdicts at all and billed the rate-limited account again.
   *
   * And the upstream is a SECOND WRITER of the same file: its own requests record
   * failures there. A lane that only trusted memory would not hear those, so "原插件
   * 已经知道这个号被限流" would not stop the lane from charging it.
   *
   * This test writes the file the way the upstream does, never touches the cache,
   * and asserts that the ranking handed to `rankPool` carries the verdict.
   */
  const { createLaneRuntime } = await import("../lib/lane.js");
  const home = await mkdtemp(join(tmpdir(), "wb-lane-read-"));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    // What the UPSTREAM wrote after its own request failed on aaa.
    await writeFile(join(home, ".workbuddy-pool.cn.json"), JSON.stringify({
      version: 1,
      probes: { aaa: { outcome: "rate-limited", atMs: Date.now(), retryAtMs: Date.now() + 3600000 } },
    }));

    let seen = [];
    const api = {
      workBuddyWebStatus: async (deps) => {
        // Capture the members the lane actually ranked with.
        seen = await deps.pool.localMembers();
        return { pool: { accounts: [] } };
      },
    };
    const runtime = {
      store: {
        accounts: async () => [{ id: "aaa", accountName: "刘小木头" }, { id: "bbb", accountName: "刘剑晓" }],
        credentialFor: async (id) => ({ id }),
      },
      client: { fetchCredits: async () => ({ total: 1 }) },
      catalog: { current: () => [] },
    };
    const lane = createLaneRuntime({
      api,
      spec: { id: "x", provider: "workbuddy-x", label: "x", region: "cn", mode: "priority", order: ["aaa", "bbb"] },
      runtime,
    });

    await lane.prepareAccount();
    // `localMembers` answers in the UPSTREAM's shape: { account: { id }, probe }.
    const aaa = seen.find((row) => row.account?.id === "aaa");
    assert.ok(aaa !== undefined, "the ranking must include the account: " + JSON.stringify(seen));
    assert.equal(aaa.probe?.outcome, "rate-limited", "the request path must rank with the upstream verdict: " + JSON.stringify(seen));
    assert.equal(aaa.probe.retryAtMs > Date.now(), true, "including its cooldown");
    const bbb = seen.find((row) => row.account?.id === "bbb");
    assert.equal(bbb.probe, undefined, "an account with no verdict stays clean");
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("the region services expose ONE shared measure to every lane and route", async () => {
  // The unit above proves the measurement deduplicates. This pins the WIRING: a
  // lane runtime handed a region's services must use that region's round rather
  // than falling back to measuring for itself.
  //
  // IT ALSO PINS WHAT A LANE DOES *NOT* DO. `describe()` PEEKS: opening /status
  // must never start a balance round, because the card calls it on every panel open
  // and every 60s. The round is started by /accounts (or an explicit refresh), and
  // the lanes then render from it.
  const { createLaneRuntime } = await import("../lib/lane.js");
  const accounts = [{ id: "a", accountName: "a" }, { id: "b", accountName: "b" }];
  let reads = 0;
  const runtime = {
    store: { accounts: async () => accounts, credentialFor: async (id) => ({ id }) },
    client: { fetchCredits: async () => { reads += 1; return { total: 5 }; } },
    catalog: { current: () => [] },
  };
  const measure = createMeasurement({ ...runtime, region: "cn", logger: { warn() {} } });
  const api = { workBuddyWebStatus: async () => ({ pool: { accounts: [] } }) };
  const lanes = ["x", "y", "z"].map((id) => createLaneRuntime({
    api,
    spec: { id, provider: "workbuddy-" + id, label: id, region: "cn", mode: "priority", order: ["a", "b"] },
    runtime: { ...runtime, measure },
  }));

  /**
   * A COLD /status MEASURES ONCE, NOT ONCE PER LANE.
   *
   * This used to assert `reads === 0` — that opening /status never starts a round.
   * That invariant is what produced the live report "有时候账号状态和积分都没有":
   * nothing but the settings card ever measured, so the composer panel (which only
   * ever calls /status) rendered every credit as "—" and every account without a
   * state line until the user happened to open that card.
   *
   * The contract that replaces it is narrower and still cheap: the FIRST /status
   * on a region with no snapshot takes one round, and every lane shares it.
   */
  await Promise.all(lanes.map((lane) => lane.describe()));
  assert.equal(reads, 2, "a cold /status measures ONE round for two accounts, however many lanes exist");

  // Once a snapshot exists, a poll is free — that is what the 60s chip timer relies on.
  await Promise.all(lanes.map((lane) => lane.describe()));
  assert.equal(reads, 2, "a peeked round is reused, not re-read");

  // The card's roster read (or an explicit refresh) still owns a fresh round.
  await measure({ refresh: true });
  assert.equal(reads, 4, "刷新 must never be answered from the cache");
});

test("describe() asks for a peek WITH the cold allowance, not a blind round", async () => {
  // THE BUG THIS PINS. The lane runtime wraps the region measurement in a private
  // `measure()` — and that wrapper used to call `runtime.measure()` with NO
  // arguments. `createMeasurement` therefore never saw `peek`, answered with a
  // full round, and /status kept paying one balance read per account on every panel
  // open and every 60s poll. The flag was implemented, documented, and dead.
  //
  // A forwarding wrapper that forgets its arguments is invisible in review and
  // costs exactly the latency it was built to save, so it is pinned at the seam:
  // the wrapper must pass its options through, and a peek must reach the counter.
  const { createLaneRuntime } = await import("../lib/lane.js");
  const seen = [];
  const measure = async (options) => { seen.push(options); return undefined; };
  const runtime = {
    store: { accounts: async () => [], credentialFor: async () => undefined },
    client: { fetchCredits: async () => ({ total: 1 }) },
    catalog: { current: () => [] },
    measure,
  };
  const api = { workBuddyWebStatus: async () => ({ pool: { accounts: [] } }) };
  const lane = createLaneRuntime({
    api,
    spec: { id: "x", provider: "workbuddy-x", label: "x", region: "cn", mode: "priority", order: [] },
    runtime,
  });

  await lane.describe();
  assert.equal(seen.length, 1, "describe must consult the measurement exactly once");
  assert.equal(seen[0].peek, true, "an ordinary /status must PEEK, never re-measure an existing snapshot");
  assert.equal(seen[0].cold, true, "…but a region with NO snapshot must be allowed to take the first round");

  await lane.describe({ refresh: true });
  assert.equal(seen[1].peek, false, "an explicit refresh must be allowed to re-measure");
});

test("the newer verdict wins between the in-memory snapshot and the shared probe file", async () => {
  // The snapshot is filled by a card poll and peeked indefinitely, while the
  // upstream plugin keeps writing the same file on every request. Letting the
  // snapshot win unconditionally meant a lane kept billing an account that the
  // upstream had already recorded as failed after the poll.
  const { createLaneRuntime } = await import("../lib/lane.js");
  await withHome(undefined, async (home) => {
    const now = Date.now();
    await writeFile(join(home, ".workbuddy-pool.cn.json"), JSON.stringify({
      version: 1,
      probes: {
        aaa: { outcome: "failed", atMs: now, message: "401 after the poll" },
        bbb: { outcome: "failed", atMs: now - 60_000, message: "old failure" },
      },
    }));
    let seen = [];
    const api = {
      workBuddyWebStatus: async (deps) => {
        seen = await deps.pool.localMembers();
        return { pool: { accounts: [] } };
      },
    };
    const runtime = {
      store: {
        accounts: async () => [
          { id: "aaa", accountName: "A" },
          { id: "bbb", accountName: "B" },
        ],
        credentialFor: async (id) => ({ id }),
      },
      client: { fetchCredits: async () => ({ total: 1 }) },
      catalog: { current: () => [] },
    };
    const lane = createLaneRuntime({
      api,
      spec: { id: "x", provider: "workbuddy-x", label: "x", region: "cn", mode: "priority", order: ["aaa", "bbb"] },
      runtime,
    });
    lane.seed(new Map([
      ["aaa", { probe: { outcome: "ok", atMs: now - 60_000 } }],
      ["bbb", { probe: { outcome: "ok", atMs: now } }],
    ]));

    await lane.prepareAccount();
    const aaa = seen.find((row) => row.account?.id === "aaa");
    const bbb = seen.find((row) => row.account?.id === "bbb");
    assert.equal(aaa?.probe?.outcome, "failed", "the newer file verdict must beat the older snapshot");
    assert.equal(bbb?.probe?.outcome, "ok", "…and the newer snapshot must beat an older file verdict");
  });
});

test("credentialOwner and enterprise travel into the upstream member", async () => {
  // poolExclusionOf can only apply the expired read-only credential rule when
  // the owner reaches it. Dropping the field in the lane projection made every
  // expired desktop/import login look usable to a lane.
  const { createLaneRuntime } = await import("../lib/lane.js");
  await withHome(undefined, async () => {
    let seen = [];
    const api = {
      workBuddyWebStatus: async (deps) => {
        seen = await deps.pool.localMembers();
        return { pool: { accounts: [] } };
      },
    };
    const runtime = {
      store: {
        accounts: async () => [{
          id: "aaa",
          accountName: "A",
          credentialOwner: "desktop",
          tokenExpiresAtMs: 1,
          enterprise: true,
        }],
        credentialFor: async (id) => ({ id }),
      },
      client: { fetchCredits: async () => ({ total: 1 }) },
      catalog: { current: () => [] },
    };
    const lane = createLaneRuntime({
      api,
      spec: { id: "x", provider: "workbuddy-x", label: "x", region: "cn", mode: "priority", order: ["aaa"] },
      runtime,
    });

    await lane.prepareAccount();
    const aaa = seen.find((row) => row.account?.id === "aaa");
    assert.equal(aaa?.account?.credentialOwner, "desktop", "the upstream needs the owner to apply validity rules");
    assert.equal(aaa?.account?.enterprise, true, "enterprise travels alongside it");
    assert.equal(aaa?.tokenExpiresAtMs, 1, "and the expiry the validity rule compares");
  });
});

test("gateway_auth 401 failures use escalating quarantine windows and end in 待复测", async () => {
  const {
    readGatewayQuarantine,
    recordGatewayAuthFailure,
  } = await import("../lib/lane.js");
  await withHome(undefined, async () => {
    const hour = 60 * 60 * 1000;
    const t0 = 1_700_000_000_000;
    const first = await recordGatewayAuthFailure("cn", "aaa", "401 Authorization Required", t0);
    assert.equal(first.count, 1);
    assert.equal(first.retryAtMs, t0 + 6 * hour);
    assert.equal(first.pendingRetest, false);

    const second = await recordGatewayAuthFailure("cn", "aaa", "401 Authorization Required", first.retryAtMs + 1);
    assert.equal(second.count, 2);
    assert.equal(second.retryAtMs, first.retryAtMs + 1 + 24 * hour);
    assert.equal(second.pendingRetest, false);

    const third = await recordGatewayAuthFailure("cn", "aaa", "401 Authorization Required", second.retryAtMs + 1);
    assert.equal(third.count, 3);
    assert.equal(third.pendingRetest, true);
    assert.equal(third.retryAtMs, undefined, "待复测 has no automatic expiry");

    const ledger = await readGatewayQuarantine("cn");
    assert.equal(ledger.aaa.pendingRetest, true);
    assert.equal(ledger.aaa.count, 3);
  });
});

test("gateway quarantine excludes the account and clears after a successful probe", async () => {
  const {
    applyGatewayQuarantine,
    isGatewayAuthFailure,
  } = await import("../lib/lane.js");
  const now = 1_700_000_000_000;
  assert.equal(isGatewayAuthFailure({ status: 401, kind: "gateway_auth", message: "<html>APISIX</html>" }), true);
  assert.equal(isGatewayAuthFailure({ status: 401, message: "401 Authorization Required" }), true);
  assert.equal(isGatewayAuthFailure({ status: 401, message: "unknown 401" }), false);

  const ranked = [{ accountId: "aaa", probe: { outcome: "failed", atMs: now - 1 } }];
  const pendingEntry = { aaa: { count: 3, lastAtMs: now, pendingRetest: true, message: "401" } };
  const pending = applyGatewayQuarantine(ranked, pendingEntry, now);
  assert.equal(pending[0].excludedBy, "failed");
  assert.equal(pending[0].gatewayAuth.pendingRetest, true);

  const cleared = applyGatewayQuarantine(
    [{ accountId: "aaa", probe: { outcome: "ok", atMs: now + 1 } }],
    pendingEntry,
    now + 2,
  );
  assert.equal(cleared[0].excludedBy, undefined, "a newer successful probe overrides the stale strike");

  const activeEntry = { aaa: { count: 1, lastAtMs: now, retryAtMs: now + 1000 } };
  const active = applyGatewayQuarantine(ranked, activeEntry, now);
  assert.equal(active[0].excludedBy, "failed");
  assert.equal(active[0].probe.retryAtMs, now + 1000);
  const expired = applyGatewayQuarantine(ranked, activeEntry, now + 1001);
  assert.equal(expired[0].excludedBy, undefined, "a non-pending quarantine ends after its window");
});

test("a successful probe resets the gateway strike count", async () => {
  const {
    recordGatewayAuthFailure,
  } = await import("../lib/lane.js");
  await withHome(undefined, async (home) => {
    const first = await recordGatewayAuthFailure("cn", "aaa", "401", 1000);
    const second = await recordGatewayAuthFailure("cn", "aaa", "401", 2000);
    assert.equal(second.count, first.count + 1);
    await writeFile(join(home, ".workbuddy-pool.cn.json"), JSON.stringify({
      version: 1,
      probes: { aaa: { outcome: "ok", atMs: 3000 } },
    }));
    const reset = await recordGatewayAuthFailure("cn", "aaa", "401", 4000);
    assert.equal(reset.count, 1, "the successful probe came before this new failure");
  });
});

test("gateway 401 becomes failover-worthy while another usable account exists", async () => {
  const { createGatewayFailoverClient } = await import("../lib/lane.js");
  const calls = [];
  const client = {
    marker: 42,
    async chatStream(credential) {
      calls.push(credential.id);
      return {
        ok: false,
        status: 401,
        kind: "gateway_auth",
        message: "<html><title>401 Authorization Required</title><center>openresty</center><em>APISIX</em></html>",
      };
    },
    label() {
      return this.marker;
    },
  };
  const wrapped = createGatewayFailoverClient(client, {
    accountIdOf: (credential) => credential.id,
    hasAlternative: async (tried) => !tried.includes("bbb"),
  });
  const controller = new AbortController();

  const first = await wrapped.chatStream({ id: "aaa" }, "{}", controller.signal);
  assert.equal(calls[0], "aaa");
  assert.equal(first.kind, "server", "the upstream shim must see a failover-worthy kind");
  assert.equal(first.originalKind, "gateway_auth");
  assert.equal(first.gatewayAuth, true);

  const last = await wrapped.chatStream({ id: "bbb" }, "{}", controller.signal);
  assert.equal(last.kind, "gateway_auth", "the final account keeps the real error");
  assert.equal(wrapped.label(), 42, "unrelated client methods stay bound to the real client");
});

test("gateway 401 is not remapped when no other account can serve", async () => {
  const { createGatewayFailoverClient } = await import("../lib/lane.js");
  const wrapped = createGatewayFailoverClient(
    {
      async chatStream() {
        return { ok: false, status: 401, kind: "gateway_auth", message: "<html>APISIX</html>" };
      },
    },
    {
      accountIdOf: (credential) => credential.id,
      hasAlternative: async () => false,
    },
  );
  const reply = await wrapped.chatStream({ id: "aaa" }, "{}", new AbortController().signal);
  assert.equal(reply.kind, "gateway_auth");
  assert.equal(reply.originalKind, undefined);
});
