import { test } from "node:test";
import assert from "node:assert/strict";
import {
  findUpstreamSettingsRow,
  regionEnabledOf,
  setUpstreamRegionEnabled,
  manualDisableSnippet,
} from "../lib/upstream-provider.js";

/** A settings service stand-in that records every mutate call. */
function fakeSettings({ rows, fail } = {}) {
  const writes = [];
  return {
    writes,
    describe: () => rows ?? [],
    async mutate(ns, ops) {
      if (fail !== undefined) throw new Error(fail);
      writes.push({ ns, ops });
    },
  };
}

const upstreamRow = (regions) => ({
  ns: "dsh-connect-workbuddy",
  value: { regions },
});

test("the upstream row is found by namespace substring", () => {
  const settings = fakeSettings({ rows: [upstreamRow({ cn: { enabled: true } }), { ns: "other" }] });
  assert.equal(findUpstreamSettingsRow(settings)?.ns, "dsh-connect-workbuddy");
});

test("our own namespace is never mistaken for the upstream one", () => {
  // `workbuddy-lanes` contains "workbuddy"; matching it here would make every
  // write land on the wrong plugin.
  const settings = fakeSettings({ rows: [{ ns: "workbuddy-lanes", value: {} }] });
  assert.equal(findUpstreamSettingsRow(settings), undefined);
});

test("a missing settings service is not an error", () => {
  assert.equal(findUpstreamSettingsRow(undefined), undefined);
  assert.equal(findUpstreamSettingsRow(null), undefined);
  assert.equal(findUpstreamSettingsRow({ describe: () => { throw new Error("nope"); } }), undefined);
  assert.equal(findUpstreamSettingsRow({ describe: () => "not-an-array" }), undefined);
});

test("regionEnabledOf reads the region flag, and undefined when absent", () => {
  assert.equal(regionEnabledOf(upstreamRow({ cn: { enabled: false } }), "cn"), false);
  assert.equal(regionEnabledOf(upstreamRow({ cn: { enabled: true } }), "cn"), true);
  assert.equal(regionEnabledOf(upstreamRow({ cn: {} }), "cn"), undefined);
  assert.equal(regionEnabledOf(upstreamRow({}), "cn"), undefined);
  assert.equal(regionEnabledOf({ value: null }, "cn"), undefined);
});

test("withdrawing writes the WHOLE regions field, merged, and reports the previous value", async () => {
  /**
   * WHY THE WHOLE FIELD AND NOT A SUB-PATH. `regions` is volatile upstream, so
   * `describe()` hands it back as a live `{get(): T}` reference. `mutate` stores
   * whatever it is given AT the path, so a sub-path write descends into something
   * that is not the document — the write reports success and the picker does not
   * change. The upstream learned this the hard way (see its catalog-write module)
   * and always writes the merged FIELD at `["regions"]`; this pins that we do too.
   */
  const settings = fakeSettings({ rows: [upstreamRow({ cn: { enabled: true, other: "kept" }, global: { enabled: true } })] });
  const result = await setUpstreamRegionEnabled({ settings, region: "cn", enabled: false });
  assert.deepEqual(result, { ok: true, changed: true, previous: true });
  assert.equal(settings.writes.length, 1);
  const ops = settings.writes[0].ops;
  assert.equal(ops.length, 1);
  assert.deepEqual(ops[0].path, ["regions"], "the field, never a sub-path");
  assert.equal(ops[0].value.cn.enabled, false, "the target region is switched off");
  assert.equal(ops[0].value.cn.other, "kept", "and its other keys survive the merge");
  assert.equal(ops[0].value.global.enabled, true, "the sibling region is untouched");
});

test("a value that already matches is not rewritten", async () => {
  const settings = fakeSettings({ rows: [upstreamRow({ cn: { enabled: false } })] });
  const result = await setUpstreamRegionEnabled({ settings, region: "cn", enabled: false });
  assert.equal(result.ok, true);
  assert.equal(result.changed, false);
  assert.equal(settings.writes.length, 0);
});

test("restoring writes the remembered value back", async () => {
  const settings = fakeSettings({ rows: [upstreamRow({ cn: { enabled: false } })] });
  await setUpstreamRegionEnabled({ settings, region: "cn", enabled: true });
  assert.deepEqual(settings.writes[0].ops[0].path, ["regions"]);
  assert.equal(settings.writes[0].ops[0].value.cn.enabled, true);
});

test("writing one region leaves the other alone", async () => {
  const settings = fakeSettings({ rows: [upstreamRow({ cn: { enabled: true, keep: 1 }, global: { enabled: true, keep: 2 } })] });
  await setUpstreamRegionEnabled({ settings, region: "global", enabled: false });
  const value = settings.writes[0].ops[0].value;
  assert.equal(value.global.enabled, false);
  assert.equal(value.global.keep, 2, "the target region keeps its other keys");
  assert.deepEqual(value.cn, { enabled: true, keep: 1 }, "the sibling region is byte-identical");
});

test("a VOLATILE live reference is read, not mistaken for an empty slot", async () => {
  /**
   * THE BUG THIS PINS, and it is why the switch looked broken.
   *
   * `regions` is declared `asVolatile(...)` upstream, so `describe()` hands back
   * `{ get(): T }` in its place. The old reader did `value.regions[region]` — on a
   * reference the only key is `get`, so it answered `undefined` for EVERY region,
   * ALWAYS. Two consequences: the card could not report the current state, and the
   * "remember the previous value" step recorded `undefined` then defaulted it to
   * `true`, so turning the switch off restored a guess instead of what was there.
   */
  const document = { regions: { cn: { enabled: false, keep: 1 }, global: { enabled: true } } };
  const row = {
    ns: "dsh-connect-workbuddy",
    value: { ...document, regions: { get: () => document.regions } },
  };
  assert.equal(regionEnabledOf(row, "cn"), false, "a live reference must be peeled, not indexed");
  assert.equal(regionEnabledOf(row, "global"), true);
  assert.equal(regionEnabledOf(row, "nope"), undefined, "an absent region is still undefined");
});

test("the three shapes describe() can return all unwrap to the same region map", async () => {
  const { unwrapRegionsField } = await import("../lib/upstream-provider.js");
  const expected = { cn: { enabled: true } };
  assert.deepEqual(unwrapRegionsField({ cn: { enabled: true } }), expected, "the bare field");
  assert.deepEqual(unwrapRegionsField({ authFile: "x", regions: { cn: { enabled: true } } }), expected, "the whole section");
  assert.deepEqual(unwrapRegionsField({ get: () => ({ cn: { enabled: true } }) }), expected, "a live reference");
  assert.deepEqual(unwrapRegionsField(undefined), {}, "and nothing at all");
});

test("writing through a live reference reaches the document and keeps its siblings", async () => {
  /**
   * The end-to-end shape of the fix: a real volatile section in, one merged field
   * out, every sibling preserved, and the value readable again afterwards.
   */
  const document = { regions: { cn: { enabled: true, enabledModelIds: ["m1"] }, global: { enabled: true } } };
  const writes = [];
  const settings = {
    describe: () => [{ ns: "dsh-connect-workbuddy", value: { ...document, regions: { get: () => document.regions } } }],
    async mutate(ns, ops) {
      writes.push(...ops);
      document.regions = ops[0].value;
    },
  };
  const result = await setUpstreamRegionEnabled({ settings, region: "cn", enabled: false });
  assert.deepEqual(result, { ok: true, changed: true, previous: true });
  assert.equal(document.regions.cn.enabled, false);
  assert.deepEqual(document.regions.cn.enabledModelIds, ["m1"], "the region keeps its model selection");
  assert.equal(document.regions.global.enabled, true, "and the other region is still there");
  assert.equal(regionEnabledOf(settings.describe()[0], "cn"), false, "the write is readable back");
});

test("a profile hidden by an OLDER build is restored even with no remembered value", async () => {
  /**
   * THE UPGRADE CASE, reported as「取消了隐藏，但是原先的 provider 依然没有出现」.
   *
   * 0.22.0 hid the provider without recording what it replaced. 0.22.1 then trusted
   * `remember` alone, so on that profile the record was empty, the plugin concluded
   * it had never touched anything, and the provider stayed hidden forever.
   */
  const { restoreTargetsOf } = await import("../lib/upstream-provider.js");
  const row = upstreamRow({ cn: { enabled: false, keep: 1 } });
  const targets = restoreTargetsOf({ remember: undefined, adopted: [], configured: ["cn"], row });
  assert.deepEqual(targets, [{ region: "cn", to: true }], "the hidden, configured region must go back on");
});

test("a REMEMBERED false wins over the restore fallback", async () => {
  // The user had this region off before the lane switch existed; "restore" means
  // putting it back to OFF, which only the remembered value can tell us.
  const { restoreTargetsOf } = await import("../lib/upstream-provider.js");
  const row = upstreamRow({ cn: { enabled: false }, global: { enabled: false } });
  const targets = restoreTargetsOf({
    remember: { global: false },
    adopted: [],
    configured: ["cn", "global"],
    row,
  });
  const byRegion = Object.fromEntries(targets.map((entry) => [entry.region, entry.to]));
  assert.equal(byRegion.global, false, "a remembered false must stay off, not be bulldozed back on");
  assert.equal(byRegion.cn, true, "an unrecorded, hidden region falls back to on");
});

test("a region that is neither configured nor remembered is left alone", async () => {
  // The switch must never reach out and enable something the user was not using.
  const { restoreTargetsOf } = await import("../lib/upstream-provider.js");
  const row = upstreamRow({ cn: { enabled: false }, global: { enabled: false } });
  const targets = restoreTargetsOf({ remember: undefined, adopted: [], configured: ["cn"], row });
  assert.deepEqual(targets.map((entry) => entry.region), ["cn"], "global is untouched");
});

test("a region already switched on is not rewritten", async () => {
  const { restoreTargetsOf } = await import("../lib/upstream-provider.js");
  const targets = restoreTargetsOf({ remember: undefined, adopted: [], configured: ["cn"], row: upstreamRow({ cn: { enabled: true } }) });
  assert.deepEqual(targets, [], "nothing to repair");
});

test("no upstream row means a named refusal, not a throw", async () => {
  const result = await setUpstreamRegionEnabled({ settings: fakeSettings({ rows: [] }), region: "cn", enabled: false });
  assert.deepEqual(result, { ok: false, reason: "upstream-settings-not-found" });
});

test("a read-only settings service is refused by name", async () => {
  const result = await setUpstreamRegionEnabled({ settings: { describe: () => [upstreamRow({})] }, region: "cn", enabled: false });
  assert.deepEqual(result, { ok: false, reason: "settings-service-read-only" });
});

test("a refused write surfaces the reason without throwing", async () => {
  // Happens when the host does not mark `regions` volatile, or another writer
  // bumped the revision. The mount must survive it.
  const settings = fakeSettings({ rows: [upstreamRow({ cn: { enabled: true } })], fail: "Config field is not volatile" });
  const result = await setUpstreamRegionEnabled({ settings, region: "cn", enabled: false });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "write-refused");
  assert.match(result.detail, /not volatile/);
});

test("the manual snippet is paste-ready YAML for the given regions", () => {
  const snippet = manualDisableSnippet("dsh-connect-workbuddy", ["cn", "global"]);
  assert.match(snippet, /^- id: dsh-connect-workbuddy$/m);
  assert.match(snippet, /^ {6}cn:$/m);
  assert.match(snippet, /^ {8}enabled: false$/m);
  assert.match(snippet, /^ {6}global:$/m);
});

test("the snippet uses the namespace actually in use, not a constant", () => {
  assert.match(manualDisableSnippet("custom-workbuddy-id", ["cn"]), /^- id: custom-workbuddy-id$/m);
});
