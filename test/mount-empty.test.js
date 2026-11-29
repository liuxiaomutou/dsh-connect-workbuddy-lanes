/**
 * A bundle that fails to activate because its config is empty is a first-run
 * bug: the user has just installed it and has not written any lanes yet.
 *
 * These tests pin the empty/partial states to "mount successfully, register
 * nothing" rather than to a thrown LlmError.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

/**
 * A host stand-in that ENFORCES the same two rules dsh-llm enforces.
 *
 * Both are real: `registerAdapter([])` throws INVALID_ADAPTER
 * (dsh-llm/lib/index.js:1886) and `registerConfigurableProviders([])` throws
 * INVALID_DIRECTORY (:1984). A stand-in that tolerated empty arrays would hide
 * exactly the failure this suite exists to catch.
 */
function strictHost() {
  const calls = [];
  const logs = [];
  return {
    calls,
    logs,
    ctx: {
      logger: {
        info: (m) => logs.push(`info: ${m}`),
        warn: (m) => logs.push(`warn: ${m}`),
        error: (m) => logs.push(`error: ${m}`),
      },
      llm: {
        registerAdapter(providers) {
          if (providers.length === 0) throw new Error("an adapter must register at least one provider");
          calls.push({ kind: "adapter", providers });
          return () => {};
        },
        registerConfigurableProviders(entries) {
          if (entries.length === 0) throw new Error("a configurable-provider registration must declare at least one provider");
          calls.push({ kind: "directory", providers: entries.map((e) => e.provider) });
          return () => {};
        },
      },
      get: () => undefined,
      effect: () => () => {},
    },
  };
}

/**
 * Mount, assert, and ALWAYS release.
 *
 * The plugin opens a listening socket per lane. A test that forgets to dispose
 * leaves the process alive and the whole suite hangs — which is itself the bug
 * this helper prevents from recurring.
 */
async function withMount(ctx, config, body) {
  const { apply } = await import("../lib/index.js");
  const api = await apply(ctx, config);
  try {
    return await body(api);
  } finally {
    await api.dispose();
  }
}

test("an empty lane list mounts without registering anything", async () => {
  const host = strictHost();
  await withMount(host.ctx, {}, (api) => {
    assert.deepEqual(host.calls, [], "nothing may be registered when there are no lanes");
    assert.equal(api.mountedLanes.length, 0);
    // The log wording differs by situation (upstream missing vs. simply no
    // lanes), so the assertion is on the OUTCOME: nothing registered, no throw.
    assert.ok(host.logs.length > 0, "the user must be told why nothing appeared");
  });
});

test("an omitted config object is the same as an empty one", async () => {
  const host = strictHost();
  await withMount(host.ctx, undefined, () => {
    assert.deepEqual(host.calls, []);
  });
});

test("all lanes disabled registers nothing and does not throw", async () => {
  const host = strictHost();
  await withMount(host.ctx, { lanes: [{ id: "a", enabled: false }, { id: "b", enabled: false }] }, () => {
    assert.deepEqual(host.calls, []);
  });
});

test("a malformed lane list is skipped, not fatal", async () => {
  const host = strictHost();
  await withMount(host.ctx, { lanes: [null, "x", 42, {}] }, (api) => {
    assert.equal(typeof api.describe, "function");
    assert.ok(host.calls.every((c) => c.providers.length > 0), "no empty registration may be attempted");
  });
});

test("a registered lane produces exactly one adapter and one directory entry", async (t) => {
  const host = strictHost();
  await withMount(host.ctx, { lanes: [{ id: "pool", region: "cn" }] }, (api) => {
    if (api.upstreamError !== undefined) {
      t.skip("dsh-connect-workbuddy is not resolvable here");
      return;
    }
    const adapters = host.calls.filter((c) => c.kind === "adapter");
    const dirs = host.calls.filter((c) => c.kind === "directory");
    assert.equal(adapters.length, 1);
    assert.equal(dirs.length, 1);
    assert.deepEqual(adapters[0].providers, ["workbuddy-pool"]);
    assert.deepEqual(dirs[0].providers, ["workbuddy-pool"]);
  });
});

test("the mount never throws even when the upstream is missing", async () => {
  const host = strictHost();
  await withMount(host.ctx, { lanes: [{ id: "pool", region: "cn" }] }, async (api) => {
    const doc = await api.describe();
    assert.equal(typeof doc.ok, "boolean");
  });
});

test("dispose is idempotent", async () => {
  const host = strictHost();
  const { apply } = await import("../lib/index.js");
  const api = await apply(host.ctx, { lanes: [{ id: "pool", region: "cn" }] });
  await api.dispose();
  await api.dispose();
  await api.dispose();
});
