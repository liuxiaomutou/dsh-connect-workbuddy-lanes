/**
 * The write route: what it accepts, what it refuses, and what it touches.
 *
 * WHY THE ROUTE EXISTS AT ALL. `scope.set(field, value)` sends the WHOLE field
 * built from the browser's settings mirror, and the host stores it verbatim — so
 * a stale mirror REPLACES the field instead of merging into it. This route makes
 * the merge happen next to the authoritative value inside the host, which is the
 * same reason the upstream plugin ships its own `/__save`.
 *
 * These tests drive the handler directly, so they pin the contract without a
 * browser: the body shape, the JSON content-type requirement, the namespace
 * match, and the fact that ONLY `lanes` is written.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { SAVE_PATH, STATUS_PATH, isLoopbackRequest } from "../lib/routes.js";

/**
 * A request stand-in that behaves like an ALREADY-BUFFERED node:http request.
 *
 * WHY BUFFERED RATHER THAN EVENT-ORDERED. The route handler attaches `data` /
 * `end` listeners when it starts reading, which is AFTER the test produced the
 * body. A fake that only fires on registration would either lose the events or
 * need a real stream; replaying the buffered chunks on `on()` is both simpler and
 * exactly what a small buffered body looks like to the handler.
 */
function req({ url = SAVE_PATH, method = "POST", contentType = "application/json", host = "127.0.0.1:3080", origin = "http://127.0.0.1:3080", body } = {}) {
  const payload = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  const chunks = [Buffer.from(payload)];
  return {
    url,
    method,
    headers: { host, "content-type": contentType, ...(origin === undefined ? {} : { origin }) },
    on(event, fn) {
      if (event === "data") chunks.forEach((chunk) => fn(chunk));
      else if (event === "end") fn();
      return this;
    },
    destroy() {},
    /** Kept for symmetry; the replay happens on registration. */
    emit() {},
  };
}

function res() {
  const state = { status: undefined, headers: undefined, body: "" };
  return {
    writeHead(status, headers) { state.status = status; state.headers = headers; },
    end(text) { state.body = text; },
    get state() { return state; },
  };
}

/** A settings service that records every mutate call. */
function settingsService({ ns = "dsh-connect-workbuddy-lanes", fail } = {}) {
  const writes = [];
  return {
    writes,
    describe: () => [{ ns, value: { lanes: [] } }],
    async mutate(target, ops) {
      if (fail !== undefined) throw new Error(fail);
      writes.push({ ns: target, ops });
    },
  };
}

/** Build a routes handler with a fixed save implementation for these tests. */
async function makeHandler(service) {
  const { createRoutes } = await import("../lib/routes.js");
  return createRoutes({
    describe: async () => ({ ok: true, lanes: [] }),
    accounts: async () => [],
    save: async (payload) => {
      if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return { ok: false, error: "body must be an object" };
      if (!Array.isArray(payload.lanes)) return { ok: false, error: "body.lanes must be an array" };
      try {
        await service.mutate("dsh-connect-workbuddy-lanes", [{ op: "set", path: ["lanes"], value: payload.lanes }]);
      } catch (error) {
        return { ok: false, error: error.message };
      }
      return { ok: true, lanes: payload.lanes, value: { lanes: payload.lanes } };
    },
  });
}

test("a well-formed POST writes exactly the lanes field", async () => {
  const service = settingsService();
  const handle = await makeHandler(service);
  const payload = req({ body: { lanes: [{ id: "pool", region: "cn", mode: "priority", order: ["aaa"] }] } });
  const out = res();
  payload.emit();
  await handle(payload, out);
  assert.equal(out.state.status, 200);
  assert.equal(service.writes.length, 1);
  assert.deepEqual(service.writes[0].ops, [{ op: "set", path: ["lanes"], value: [{ id: "pool", region: "cn", mode: "priority", order: ["aaa"] }] }]);
});

test("a non-JSON content type is refused before any write", async () => {
  // A cross-site HTML form can send a body but cannot declare JSON without a
  // preflight, so this is the write-side boundary.
  const service = settingsService();
  const handle = await makeHandler(service);
  const payload = req({ contentType: "application/x-www-form-urlencoded", body: "lanes=[]" });
  const out = res();
  payload.emit();
  await handle(payload, out);
  assert.equal(out.state.status, 415);
  assert.equal(service.writes.length, 0);
});

test("a cross-origin POST is refused", async () => {
  const service = settingsService();
  const handle = await makeHandler(service);
  const payload = req({ host: "192.168.1.5:3080", origin: "http://evil.com", body: { lanes: [] } });
  const out = res();
  payload.emit();
  await handle(payload, out);
  assert.equal(out.state.status, 403);
  assert.equal(service.writes.length, 0);
});

test("GET on the write route is refused", async () => {
  const service = settingsService();
  const handle = await makeHandler(service);
  const payload = req({ method: "GET" });
  const out = res();
  payload.emit();
  await handle(payload, out);
  assert.equal(out.state.status, 405);
});

test("a malformed body is refused without throwing", async () => {
  const service = settingsService();
  const handle = await makeHandler(service);
  const payload = req({ body: "{not json" });
  const out = res();
  payload.emit();
  await handle(payload, out);
  assert.equal(out.state.status, 400);
  assert.equal(service.writes.length, 0);
});

test("a body whose lanes is not an array is refused", async () => {
  const service = settingsService();
  const handle = await makeHandler(service);
  const payload = req({ body: { lanes: "nope" } });
  const out = res();
  payload.emit();
  await handle(payload, out);
  assert.equal(out.state.status, 409);
  assert.equal(service.writes.length, 0);
});

test("a refused settings write surfaces the reason", async () => {
  const service = settingsService({ fail: "Config field \"lanes\" is not volatile" });
  const handle = await makeHandler(service);
  const payload = req({ body: { lanes: [] } });
  const out = res();
  payload.emit();
  await handle(payload, out);
  assert.equal(out.state.status, 409);
  assert.match(JSON.parse(out.state.body).error, /not volatile/);
});

test("the read routes still work and are unaffected by the write route", async () => {
  const service = settingsService();
  const handle = await makeHandler(service);
  const payload = req({ url: STATUS_PATH, method: "GET", headers: { host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080" } });
  const out = res();
  payload.emit();
  await handle(payload, out);
  assert.equal(out.state.status, 200);
  assert.equal(service.writes.length, 0);
});

test("the write route is origin-checked like the reads", () => {
  // A same-origin local deployment IS allowed — the host web server may be bound
  // to a LAN address or sit behind a proxy, and a strict loopback rule would 403
  // every card write there (the upstream plugin documents this, issue #261).
  assert.equal(isLoopbackRequest(req({ body: { lanes: [] } })), true);
  assert.equal(isLoopbackRequest(req({ host: "192.168.1.5:3080", origin: "http://192.168.1.5:3080" })), true);

  // The attack this guards against is a CROSS-ORIGIN page addressing our host.
  assert.equal(isLoopbackRequest(req({ host: "192.168.1.5:3080", origin: "http://evil.com" })), false);
  // And a wildcard/placeholder host, which no real deployment uses.
  assert.equal(isLoopbackRequest(req({ host: "0.0.0.0:3080", origin: undefined })), false);
});
