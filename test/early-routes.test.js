/**
 * The card's routes must exist before the slow part of mount runs.
 *
 * THE BUG. Route registration was the LAST thing `mount` did, after building every
 * lane (resolving credentials, opening shims). Opening the settings panel during
 * that window answered "HTTP 404" — which reads as "the plugin is not installed",
 * so the user goes looking for an installation problem that does not exist.
 *
 * Now the paths are registered first and delegate to a handler that is bound later;
 * until then they answer 503 "starting", which is truthful and self-explanatory.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

function host() {
  const registered = [];
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: { registerAdapter: () => () => {}, registerConfigurableProviders: () => () => {} },
    settings: { describe: () => [], mutate: async () => {} },
    webServer: {
      register(entry) {
        registered.push({ path: entry.path, handler: entry.handler });
        return () => {};
      },
    },
    get: () => undefined,
    effect: () => () => {},
  };
  return { ctx, registered };
}

function req(url) {
  return { url, method: "GET", headers: { host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080" }, on() {}, destroy() {} };
}
function res() {
  const state = { status: undefined, body: "" };
  return {
    writeHead(status) { state.status = status; },
    end(text) { state.body = text; },
    get state() { return state; },
  };
}

test("all four routes are registered before any lane is built", async () => {
  const { ctx, registered } = host();
  const { mount } = await import("../lib/index.js");
  // Deliberately not awaited: this is the window a user can open the panel in.
  const pending = mount(ctx, { lanes: [{ id: "a", region: "cn", mode: "priority", order: [] }] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(registered.length, 5, `expected 5 routes immediately, got ${registered.length}`);
  const api = await pending;
  await api.dispose();
});

test("a request during startup answers 503 'starting', never 404", async () => {
  const { ctx, registered } = host();
  const { mount } = await import("../lib/index.js");
  const pending = mount(ctx, { lanes: [{ id: "a", region: "cn", mode: "priority", order: [] }] });
  await new Promise((resolve) => setTimeout(resolve, 10));

  const status = registered.find((entry) => entry.path.endsWith("/status"));
  assert.ok(status !== undefined);
  const out = res();
  await status.handler(req("/plugins/dsh-connect-workbuddy-lanes/status"), out);

  // Either the handler is already bound (200) or the mount is still starting (503).
  // What must never happen is a missing route, which the caller would see as 404.
  assert.ok(out.state.status === 200 || out.state.status === 503, `unexpected status ${out.state.status}`);
  if (out.state.status === 503) {
    assert.match(out.state.body, /starting|启动/);
  }
  const api = await pending;
  await api.dispose();
});

test("after the mount settles the routes serve real data", async () => {
  const { ctx, registered } = host();
  const { mount } = await import("../lib/index.js");
  const api = await mount(ctx, { lanes: [{ id: "a", region: "cn", mode: "priority", order: [] }] });

  const status = registered.find((entry) => entry.path.endsWith("/status"));
  const out = res();
  await status.handler(req("/plugins/dsh-connect-workbuddy-lanes/status"), out);
  assert.equal(out.state.status, 200);
  const body = JSON.parse(out.state.body);
  assert.equal(body.ok, true);
  await api.dispose();
});

test("routePaths reports what was actually registered", async () => {
  const { ctx } = host();
  const { mount } = await import("../lib/index.js");
  const api = await mount(ctx, { lanes: [] });
  assert.deepEqual(api.routePaths.map((p) => p.split("/").pop()).sort(), ["accounts", "diagnose", "refresh", "save", "status"]);
  await api.dispose();
});
