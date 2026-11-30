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
import { mkdtemp, writeFile, rm } from "node:fs/promises";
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
