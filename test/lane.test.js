import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseAccount, orderWithPin } from "../lib/lane.js";

/** A ranked row, best-first. */
const row = (id, excludedBy) => ({ accountId: id, accountName: id, ...(excludedBy ? { excludedBy } : {}) });

test("priority picks the first usable row", () => {
  const ranked = [row("a"), row("b"), row("c")];
  assert.equal(chooseAccount(ranked, "priority", {}), "a");
});

test("priority skips an excluded head", () => {
  const ranked = [row("a", "rate-limited"), row("b"), row("c")];
  assert.equal(chooseAccount(ranked, "priority", {}), "b");
});

test("priority returns undefined when everything is excluded", () => {
  const ranked = [row("a", "rate-limited"), row("b", "account-restricted")];
  assert.equal(chooseAccount(ranked, "priority", {}), undefined);
});

test("manual returns the pin only while it is usable", () => {
  const ranked = [row("a"), row("b")];
  assert.equal(chooseAccount(ranked, "manual", { pinned: "b" }), "b");
});

test("manual refuses an excluded pin rather than spending a doomed request", () => {
  const ranked = [row("a"), row("b", "rate-limited")];
  assert.equal(chooseAccount(ranked, "manual", { pinned: "b" }), undefined);
});

test("manual without a pin falls back to the ranking", () => {
  assert.equal(chooseAccount([row("a"), row("b")], "manual", {}), "a");
});

test("round-robin rotates over usable rows only and wraps", () => {
  const ranked = [row("a"), row("x", "rate-limited"), row("b")];
  const seen = [0, 1, 2, 3].map((cursor) => chooseAccount(ranked, "round-robin", { cursor }));
  assert.deepEqual(seen, ["a", "b", "a", "b"]);
});

test("round-robin returns undefined with no usable row", () => {
  assert.equal(chooseAccount([row("a", "rate-limited")], "round-robin", { cursor: 0 }), undefined);
});

test("chooseAccount is total on an empty ranking", () => {
  for (const mode of ["priority", "round-robin", "manual"]) {
    assert.equal(chooseAccount([], mode, {}), undefined);
  }
});

test("orderWithPin forces the pin to the front", () => {
  const spec = { mode: "manual", pinned: "c", order: ["a", "b", "c"] };
  assert.deepEqual(orderWithPin(spec, ["a", "b", "c"]), ["c", "a", "b"]);
});

test("orderWithPin keeps the saved order for non-manual modes", () => {
  const spec = { mode: "priority", pinned: "c", order: ["b", "a"] };
  const available = ["a", "b"];
  assert.deepEqual(orderWithPin(spec, available), ["b", "a"], "the pin does not join a priority lane");
});

test("orderWithPin treats the order as the MEMBER LIST, not a preference", () => {
  const spec = { mode: "priority", order: ["b"] };
  assert.deepEqual(
    orderWithPin(spec, ["a", "b", "c"]),
    ["b"],
    "an account the user did not tick must not be able to serve",
  );
});

test("orderWithPin reads an empty order as 'not restricted yet', never as 'nobody'", () => {
  for (const mode of ["priority", "round-robin", "manual"]) {
    assert.deepEqual(orderWithPin({ mode, order: [] }, ["a", "b"]), ["a", "b"], `empty order keeps every account (${mode})`);
  }
});

test("orderWithPin drops ids that no longer exist locally", () => {
  const spec = { mode: "priority", order: ["gone", "b"] };
  assert.deepEqual(orderWithPin(spec, ["a", "b"]), ["b"], "a stale id does not resurrect the other accounts");
});

test("orderWithPin does not duplicate a pinned id already in the order", () => {
  const spec = { mode: "manual", pinned: "a", order: ["a", "b"] };
  assert.deepEqual(orderWithPin(spec, ["a", "b"]), ["a", "b"]);
});
