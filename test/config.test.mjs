import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeSettings, normalizeLane, activeLanes, laneOfProvider, providerIdOf, LANE_MODES } from "../lib/config.mjs";

test("an empty document is a valid empty lane set", () => {
  assert.deepEqual(normalizeSettings(undefined), { lanes: [] });
  assert.deepEqual(normalizeSettings({}), { lanes: [] });
  assert.deepEqual(normalizeSettings({ lanes: "nope" }), { lanes: [] });
});

test("a lane without an id gets a stable positional one", () => {
  const settings = normalizeSettings({ lanes: [{ region: "cn" }] });
  assert.equal(settings.lanes[0].id, "lane-1");
  assert.equal(settings.lanes[0].provider, "workbuddy-lane-1");
});

test("provider ids are derived from the lane id by default", () => {
  assert.equal(providerIdOf("pool"), "workbuddy-pool");
  assert.equal(providerIdOf("My Lane"), "workbuddy-my-lane");
});

test("an invalid provider name falls back to the derived id", () => {
  // A leading digit and a space are both refused by DSH's route grammar; keeping
  // the bad value would fail at registration with no mention of the lane.
  const lane = normalizeLane({ id: "x", provider: "9 bad name" }, 0);
  assert.equal(lane.provider, "workbuddy-x");
});

test("an explicit valid provider is preserved", () => {
  assert.equal(normalizeLane({ id: "x", provider: "workbuddy-custom" }, 0).provider, "workbuddy-custom");
});

test("unknown modes degrade to priority", () => {
  assert.equal(normalizeLane({ id: "x", mode: "roundrobin" }, 0).mode, "priority");
  for (const mode of LANE_MODES) assert.equal(normalizeLane({ id: "x", mode }, 0).mode, mode);
});

test("unknown regions degrade to cn", () => {
  assert.equal(normalizeLane({ id: "x", region: "mars" }, 0).region, "cn");
  assert.equal(normalizeLane({ id: "x", region: "global" }, 0).region, "global");
});

test("the order is deduped and stripped of non-strings", () => {
  const lane = normalizeLane({ id: "x", order: ["a", "b", "a", 7, null, ""] }, 0);
  assert.deepEqual(lane.order, ["a", "b"]);
});

test("a pin is kept only in manual mode", () => {
  assert.equal(normalizeLane({ id: "x", mode: "manual", pinned: "a" }, 0).pinned, "a");
  assert.equal(normalizeLane({ id: "x", mode: "priority", pinned: "a" }, 0).pinned, undefined);
});

test("duplicate providers are dropped, first wins", () => {
  const settings = normalizeSettings({ lanes: [
    { id: "a", provider: "workbuddy-same", label: "first" },
    { id: "b", provider: "workbuddy-same", label: "second" },
  ]});
  assert.equal(settings.lanes.length, 1);
  assert.equal(settings.lanes[0].label, "first");
});

test("enabled defaults true and false is honoured", () => {
  const settings = normalizeSettings({ lanes: [{ id: "a" }, { id: "b", enabled: false }] });
  assert.equal(settings.lanes[0].enabled, true);
  assert.equal(settings.lanes[1].enabled, false);
});

test("activeLanes withholds disabled lanes", () => {
  const settings = normalizeSettings({ lanes: [{ id: "a" }, { id: "b", enabled: false }] });
  assert.deepEqual(activeLanes(settings).map((lane) => lane.id), ["a"]);
});

test("laneOfProvider resolves the owning lane", () => {
  const settings = normalizeSettings({ lanes: [{ id: "pool" }] });
  assert.equal(laneOfProvider(settings, "workbuddy-pool")?.id, "pool");
  assert.equal(laneOfProvider(settings, "workbuddy-nope"), undefined);
});

test("a non-object entry is skipped rather than crashing", () => {
  const settings = normalizeSettings({ lanes: [null, "x", { id: "ok" }] });
  assert.deepEqual(settings.lanes.map((lane) => lane.id), ["ok"]);
});

test("refreshSeconds below the floor is dropped", () => {
  assert.equal(normalizeSettings({ lanes: [], refreshSeconds: 5 }).refreshSeconds, undefined);
  assert.equal(normalizeSettings({ lanes: [], refreshSeconds: 60 }).refreshSeconds, 60);
});

test("adoptModelPicker defaults to absent (never touch the upstream plugin)", () => {
  assert.equal(normalizeSettings({ lanes: [] }).adoptModelPicker, undefined);
});

test("adoptModelPicker is off unless explicitly true", () => {
  // Two shapes both mean "do not touch the upstream plugin": the field is absent
  // (undefined) and the field says anything other than enabled === true (false).
  // What matters is that NEITHER can result in \`enabled: true\`.
  for (const raw of [false, "true", 1, {}, { enabled: "yes" }, { enabled: 1 }, null]) {
    const settings = normalizeSettings({ lanes: [], adoptModelPicker: raw });
    assert.notEqual(settings.adoptModelPicker?.enabled, true, `raw=${JSON.stringify(raw)}`);
  }
});

test("adoptModelPicker keeps only boolean remembered regions", () => {
  const settings = normalizeSettings({
    lanes: [],
    adoptModelPicker: { enabled: true, remember: { cn: true, global: "x", mars: true } },
  });
  assert.deepEqual(settings.adoptModelPicker, { enabled: true, remember: { cn: true } });
});

test("a null adoptModelPicker is indistinguishable from absent", () => {
  assert.equal(normalizeSettings({ lanes: [], adoptModelPicker: null }).adoptModelPicker, undefined);
});
