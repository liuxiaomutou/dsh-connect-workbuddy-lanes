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
