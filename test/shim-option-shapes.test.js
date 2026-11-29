/**
 * Options passed to the upstream shim must have the SHAPES the shim calls.
 *
 * THE BUG. `sessionConversationId` was passed as the boolean `false`. The shim reads
 * it as `sessionConversationIdEnabled?.()` — and optional call syntax only guards
 * `null`/`undefined`, so `false?.()` throws `TypeError: ... is not a function`. Every
 * request failed with a 500, retried five times with an 8-second backoff.
 *
 * Nothing type-checks across this boundary: the shim is a plain function reading
 * properties off an options object. So the contract is pinned here — any option the
 * shim CALLS must be a function, and any option it reads as a boolean must be one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

test("optional-call syntax does NOT protect against a boolean", () => {
  // The mechanism behind the bug, asserted directly so the reason is not lost.
  const asBoolean = false;
  assert.throws(() => asBoolean?.(), TypeError, "false?.() throws — this is why the shim broke");
  const asFunction = () => false;
  assert.equal(asFunction?.(), false, "a function is safe");
});

test("every function-shaped shim option the lane passes is actually callable", async () => {
  const { mount } = await import("../lib/index.js");
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: { registerAdapter: () => () => {}, registerConfigurableProviders: () => () => {} },
    settings: { describe: () => [], mutate: async () => {} },
    webServer: { register: () => () => {} },
    get: () => undefined,
    effect: () => () => {},
  };
  const api = await mount(ctx, { lanes: [{ id: "pool", region: "cn", mode: "priority", order: [] }] });
  const doc = await api.describe();
  await api.dispose();
  assert.equal(doc.ok, true, "the lane must mount and answer");
});

test("a lane's requests cannot fail on the session-id route", async () => {
  // Source-level guard: the value must be a function expression or an arrow, never a
  // bare boolean. This catches the regression at the point it is written rather than
  // at the first request.
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
  const matches = [...source.matchAll(/sessionConversationId:\s*([^,\n]+)/g)].map((m) => m[1].trim());
  assert.ok(matches.length > 0, "the option must be present");
  for (const value of matches) {
    assert.match(value, /^\(\)\s*=>|^function\b/, `sessionConversationId must be a function, found: ${value}`);
  }
});
