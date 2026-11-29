/**
 * Manual model refresh: the escape hatch for "I changed the upstream selection".
 *
 * The default is "restart to apply" on purpose — the list only changes when the
 * user edits it upstream, which is rare, and polling for it would cost one
 * `/v3/config` read per region forever to detect a change they already know about.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { REFRESH_MODELS_PATH, createRoutes } from "../lib/routes.js";

function req({ url = REFRESH_MODELS_PATH, method = "POST", host = "127.0.0.1:3080", origin = "http://127.0.0.1:3080" } = {}) {
  return { url, method, headers: { host, origin }, on() {}, destroy() {} };
}
function res() {
  const state = { status: undefined, body: "" };
  return {
    writeHead(status) { state.status = status; },
    end(text) { state.body = text; },
    get state() { return state; },
  };
}

test("POST refreshes every lane and reports per lane", async () => {
  const seen = [];
  const handle = createRoutes({
    describe: async () => ({ ok: true, lanes: [] }),
    accounts: async () => [],
    save: async () => ({ ok: true }),
    refreshModels: async (region) => {
      seen.push(region);
      return [{ lane: "pool", ok: true, models: [{ id: "a" }, { id: "b" }] }];
    },
  });
  const out = res();
  await handle(req(), out);
  assert.equal(out.state.status, 200);
  const body = JSON.parse(out.state.body);
  assert.equal(body.ok, true);
  assert.equal(body.lanes[0].models.length, 2);
  assert.equal(seen.length, 1);
});

test("a region parameter is forwarded", async () => {
  const seen = [];
  const handle = createRoutes({
    describe: async () => ({ ok: true, lanes: [] }),
    accounts: async () => [],
    save: async () => ({ ok: true }),
    refreshModels: async (region) => { seen.push(region); return []; },
  });
  await handle(req({ url: REFRESH_MODELS_PATH + "?region=global" }), res());
  assert.deepEqual(seen, ["global"]);
});

test("one lane failing does not hide the others", async () => {
  const handle = createRoutes({
    describe: async () => ({ ok: true, lanes: [] }),
    accounts: async () => [],
    save: async () => ({ ok: true }),
    refreshModels: async () => [
      { lane: "a", ok: true, models: [{ id: "x" }] },
      { lane: "b", ok: false, error: "upstream refused" },
    ],
  });
  const out = res();
  await handle(req(), out);
  const body = JSON.parse(out.state.body);
  assert.equal(body.lanes.length, 2);
  assert.equal(body.lanes[1].ok, false);
  assert.match(body.lanes[1].error, /refused/);
});

test("GET is refused — a refresh costs an upstream read", async () => {
  const handle = createRoutes({
    describe: async () => ({ ok: true, lanes: [] }),
    accounts: async () => [],
    save: async () => ({ ok: true }),
    refreshModels: async () => [],
  });
  const out = res();
  await handle(req({ method: "GET" }), out);
  assert.equal(out.state.status, 405);
});

test("a cross-origin refresh is refused", async () => {
  const handle = createRoutes({
    describe: async () => ({ ok: true, lanes: [] }),
    accounts: async () => [],
    save: async () => ({ ok: true }),
    refreshModels: async () => [],
  });
  const out = res();
  await handle(req({ host: "192.168.1.5:3080", origin: "http://evil.com" }), out);
  assert.equal(out.state.status, 403);
});
