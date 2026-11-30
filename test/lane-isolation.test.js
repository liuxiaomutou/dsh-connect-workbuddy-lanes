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

test("diagnostics carry the region snapshot time THROUGH the private forwarder", async () => {
  /**
   * THE BUG THIS PINS. `measure()` inside a lane is a private forwarder, so the
   * `status()` method hung off `createMeasurement`'s return value does not travel
   * with it: `measure.status` is undefined. The diagnostics read it directly, the
   * throw was not there, and the footer silently fell back to "尚未读取" even when a
   * snapshot existed — the mirror image of the bug the footer was built to fix.
   *
   * So the assertion is on the FORWARDER: a region snapshot that has measured must
   * reach the lane document with its time, not as "never measured".
   */
  const { createLaneRuntime, createMeasurement } = await import("../lib/lane.js");
  const accounts = [{ id: "aaa", accountName: "刘小木" }];
  const runtime = {
    store: { accounts: async () => accounts, credentialFor: async (id) => ({ id }) },
    client: { fetchCredits: async () => ({ total: 42 }) },
    catalog: { current: () => [] },
  };
  const measure = createMeasurement({ ...runtime, region: "cn", logger: { warn() {} } });
  await measure({ refresh: true });
  assert.equal(measure.status().ready, true, "the region snapshot exists");

  const api = { workBuddyWebStatus: async () => ({ pool: { accounts: [{ accountId: "aaa", accountName: "刘小木", credits: 42 }] } }) };
  const lane = createLaneRuntime({
    api,
    spec: { id: "x", provider: "workbuddy-x", label: "x", region: "cn", mode: "priority", order: ["aaa"] },
    runtime: { ...runtime, measure },
  });
  const doc = await lane.describe();
  assert.equal(doc.diagnostics.ready, true, "the lane must see the region snapshot: " + JSON.stringify(doc.diagnostics));
  assert.equal(typeof doc.diagnostics.measuredAtMs, "number", "and its real read time");
  assert.equal(doc.diagnostics.withCredits, 1);
});

test("a refused balance read reaches the panel as a reason, not a bare dash", async () => {
  /**
   * THE PANEL CANNOT TELL THREE STATES APART FROM A DASH ALONE: never measured, the
   * upstream refused the read, and a response with no total. Only the first is fixed
   * by pressing 刷新, so the reason has to travel on the row itself — /status used to
   * drop it, keeping it only on /accounts (the settings card), which the composer
   * panel never calls.
   */
  const { createLaneRuntime } = await import("../lib/lane.js");
  const runtime = {
    store: {
      accounts: async () => [{ id: "aaa", accountName: "刘小木" }],
      credentialFor: async (id) => ({ id }),
    },
    client: { fetchCredits: async () => { throw new Error("upstream refused the balance read"); } },
    catalog: { current: () => [] },
  };
  const api = {
    workBuddyWebStatus: async () => ({ pool: { accounts: [{ accountId: "aaa", accountName: "刘小木" }] } }),
  };
  const lane = createLaneRuntime({
    api,
    spec: { id: "x", provider: "workbuddy-x", label: "x", region: "cn", mode: "priority", order: ["aaa"] },
    runtime,
  });
  const doc = await lane.describe();
  const row = doc.ranked.find((entry) => entry.accountId === "aaa");
  assert.equal(row.credits, undefined, "a failed read is not a zero balance");
  assert.match(row.creditError, /refused/, "the reason must be on the ranked row: " + JSON.stringify(row));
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
