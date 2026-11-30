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

test("the region services expose ONE shared measure to every lane and route", async () => {
  // The unit above proves the measurement deduplicates. This pins the WIRING: a
  // lane runtime handed a region's services must use that region's round rather
  // than falling back to measuring for itself. The fallback exists for test hosts
  // that build a runtime directly, which is exactly why it can silently regress
  // the real path if the services stop offering `measure`.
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
  await Promise.all(lanes.map((lane) => lane.describe()));
  assert.equal(reads, 2, "three lanes over two accounts must cost two reads, not six");
});
