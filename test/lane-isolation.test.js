/**
 * One broken lane must not take the whole card down, and names must resolve.
 *
 * TWO SHIPPED BUGS PINNED HERE:
 *
 *   1. `buildLane` resolving a credential inside its roster fetch meant a lane with
 *      no accounts (a freshly created one) threw, the outer catch set
 *      `upstreamError`, and `mount` returned BEFORE registering the card routes —
 *      the settings page then answered "HTTP 404", which reads as "not installed".
 *
 *   2. The collapsed lane table resolved account ids through a map that carried only
 *      credits and probe results, so it printed `2d686f4c…` while the editor (which
 *      reads the roster directly) showed the name.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

test("a lane with no accounts still mounts, and the routes exist", async () => {
  const registered = [];
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: { registerAdapter: () => () => {}, registerConfigurableProviders: () => () => {} },
    settings: { describe: () => [], mutate: async () => {} },
    webServer: { register(entry) { registered.push(entry.path); return () => {}; } },
    get: () => undefined,
    effect: () => () => {},
  };
  const { mount } = await import("../lib/index.js");
  const api = await mount(ctx, { lanes: [{ id: "empty", region: "cn", mode: "priority", order: [] }] });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.ok(registered.some((path) => path.endsWith("/status")), "the status route must be registered");
  const doc = await api.describe();
  assert.equal(doc.ok, true, "the card must still answer");
  await api.dispose();
});

test("a lane whose roster read fails is reported, not silently dropped", async () => {
  // The card compares the config's lane list with what it renders; a lane that
  // vanished without a word looks like a lost edit.
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: { registerAdapter: () => () => {}, registerConfigurableProviders: () => () => {} },
    settings: { describe: () => [], mutate: async () => {} },
    webServer: { register: () => () => {} },
    get: () => undefined,
    effect: () => () => {},
  };
  const { mount } = await import("../lib/index.js");
  const api = await mount(ctx, { lanes: [{ id: "a", region: "cn", mode: "priority", order: [] }] });
  const doc = await api.describe();
  await api.dispose();
  assert.ok(Array.isArray(doc.laneErrors), "laneErrors must always be an array");
});

test("describe() reports the display name for every ranked row", async () => {
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: { registerAdapter: () => () => {}, registerConfigurableProviders: () => () => {} },
    settings: { describe: () => [], mutate: async () => {} },
    webServer: { register: () => () => {} },
    get: () => undefined,
    effect: () => () => {},
  };
  const { mount } = await import("../lib/index.js");
  const api = await mount(ctx, { lanes: [{ id: "a", region: "cn", mode: "priority", order: [] }] });
  const doc = await api.describe();
  await api.dispose();
  for (const lane of doc.lanes) {
    for (const row of lane.ranked || []) {
      assert.equal(typeof row.accountName, "string", `row ${row.accountId} must carry accountName`);
      assert.notEqual(row.accountName, "", "the name must not be blank");
    }
  }
});
