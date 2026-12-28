/**
 * A model selection changed in the upstream card must reach a mounted lane
 * WITHOUT a restart — and even a model previously unticked must come back.
 *
 * THE BUG. `createRegionServices` captured `enabledModelIds` and
 * `contextBudgets` at mount. Ticking or unticking a model upstream then left
 * the lane card on the old list forever: `/status` read the stale snapshot and
 * even 刷新 re-fetched the roster but projected it through that same snapshot.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

/** A host whose upstream slot is volatile AND mutable, like the real profile. */
function mutableHost() {
  const state = { enabled: true, enabledModelIds: [], contextBudgets: {} };
  const settings = {
    describe: () => [{
      ns: "dsh-connect-workbuddy",
      value: { regions: { get: () => ({ cn: state }) } },
    }],
    async mutate() {},
  };
  const captured = { adapters: [] };
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: {
      registerAdapter(providers, adapter) { captured.adapters.push({ providers, adapter }); return () => {}; },
      registerConfigurableProviders: () => () => {},
    },
    settings,
    webServer: { register: () => () => {} },
    get: (key) => (key === "settings" ? settings : undefined),
    effect: () => () => {},
  };
  return { ctx, state, captured };
}

test("a selection changed after mount is applied on the next describe", async () => {
  const { ctx, state, captured } = mutableHost();
  const { mount } = await import("../lib/index.js");
  const api = await mount(ctx, { lanes: [{ id: "pool", region: "cn", mode: "priority", order: [] }] });
  try {
    if (api.mountedLanes.length === 0) return; // upstream unavailable in this environment
    const before = await api.describe();
    const lane = before.lanes.find((row) => row.id === "pool");
    const available = (lane?.models ?? []).map((model) => model.id);
    assert.ok(available.length >= 3, `need a few models to test a selection, got ${available.join(", ")}`);

    // Narrow to one model...
    state.enabledModelIds = [available[0]];
    let after = await api.describe();
    assert.deepEqual(
      after.lanes.find((row) => row.id === "pool").models.map((model) => model.id).sort(),
      [available[0]],
      "unticked models must disappear without a restart",
    );

    // ...then untick that one and tick two others, one of which was hidden before.
    state.enabledModelIds = [available[1], available[2]];
    after = await api.describe();
    assert.deepEqual(
      after.lanes.find((row) => row.id === "pool").models.map((model) => model.id).sort(),
      [available[1], available[2]].sort(),
      "the raw roster must be kept so previously unticked models can return",
    );

    // Context budgets are read live for the same reason.
    state.contextBudgets = { [available[1]]: 123456 };
    after = await api.describe();
    const entry = captured.adapters[0];
    if (entry !== undefined) {
      const resolved = await entry.adapter.resolveModel(entry.providers[0], available[1]);
      assert.equal(resolved?.context?.contextWindow, 123456, "a context budget changed upstream must reach the lane");
    }
  } finally {
    await api.dispose();
  }
});
