/**
 * The declared services, and why each one is required.
 *
 * Cordis gates a service on the plugin's injects: reading `ctx.webServer` without
 * declaring it yields `undefined` rather than an error, so route registration
 * silently does nothing and every card fetch answers 404 — a failure that looks
 * exactly like "the plugin never loaded".
 *
 * This was shipped broken once: the plugin declared only `llm`, registered no
 * routes, and the settings page could not load its own status document.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const mod = await import("../lib/index.js");

test("the plugin declares every service it touches", () => {
  const declared = new Set(mod.inject);
  // \`llm\` registers the lane providers.
  assert.ok(declared.has("llm"), "llm registers the lane providers");
  // \`settings\` is what the write route mutates through.
  assert.ok(declared.has("settings"), "settings serves the write route");
  // \`webServer\` serves the card's read and write routes.
  assert.ok(declared.has("webServer"), "webServer serves the card routes");
});

test("inject is an array of service names, not a config object", () => {
  assert.ok(Array.isArray(mod.inject));
  for (const entry of mod.inject) {
    assert.equal(typeof entry, "string");
    assert.notEqual(entry, "");
  }
});

test("the route registrar is reached through a declared service", async () => {
  // The host half reads `ctx.webServer`; if it were undeclared this object would
  // be undefined and the registration would be skipped without an error.
  const registered = [];
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: { registerAdapter: () => () => {}, registerConfigurableProviders: () => () => {} },
    settings: { describe: () => [], mutate: async () => {} },
    webServer: { register(entry) { registered.push(entry.path); return () => {}; } },
    get: () => undefined,
    effect: () => () => {},
  };
  const mod2 = await import("../lib/index.js");
  const api = await mod2.mount(ctx, { lanes: [] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(registered.length >= 3, `expected status/accounts/save routes, got ${registered.join(",")}`);
  assert.ok(registered.some((path) => path.endsWith("/status")));
  assert.ok(registered.some((path) => path.endsWith("/accounts")));
  assert.ok(registered.some((path) => path.endsWith("/save")));
  await api.dispose();
});
