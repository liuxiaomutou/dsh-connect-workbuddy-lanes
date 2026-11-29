import { test } from "node:test";
import assert from "node:assert/strict";
import {
  findUpstreamSettingsRow,
  regionEnabledOf,
  setUpstreamRegionEnabled,
  manualDisableSnippet,
} from "../lib/upstream-provider.mjs";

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

test("withdrawing writes exactly one path and reports the previous value", async () => {
  const settings = fakeSettings({ rows: [upstreamRow({ cn: { enabled: true, other: "kept" } })] });
  const result = await setUpstreamRegionEnabled({ settings, region: "cn", enabled: false });
  assert.deepEqual(result, { ok: true, changed: true, previous: true });
  assert.equal(settings.writes.length, 1);
  assert.deepEqual(settings.writes[0].ops, [{ op: "set", path: ["regions", "cn", "enabled"], value: false }]);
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
  assert.deepEqual(settings.writes[0].ops, [{ op: "set", path: ["regions", "cn", "enabled"], value: true }]);
});

test("each region is an independent path", async () => {
  const settings = fakeSettings({ rows: [upstreamRow({ cn: { enabled: true }, global: { enabled: true } })] });
  await setUpstreamRegionEnabled({ settings, region: "global", enabled: false });
  assert.deepEqual(settings.writes[0].ops, [{ op: "set", path: ["regions", "global", "enabled"], value: false }]);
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
