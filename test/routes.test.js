import { test } from "node:test";
import assert from "node:assert/strict";
import { createRoutes, STATUS_PATH, ACCOUNTS_PATH, isLoopbackRequest, hostNameOf , DIAGNOSE_PATH } from "../lib/routes.js";

function fakeReq(url, { host = "127.0.0.1:3080", origin = "http://127.0.0.1:3080", method = "GET" } = {}) {
  return { url, method, headers: { host, ...(origin === undefined ? {} : { origin }) } };
}
function fakeRes() {
  const state = { status: undefined, headers: undefined, body: "" };
  return {
    writeHead(status, headers) { state.status = status; state.headers = headers; },
    end(text) { state.body = text; },
    get state() { return state; },
  };
}
const deps = {
  describe: async () => ({ ok: true, lanes: [{ id: "pool" }] }),
  accounts: async (region) => [{ id: "a1", accountName: "alice", region }],
};

test("GET status answers the document", async () => {
  const handle = createRoutes(deps);
  const res = fakeRes();
  assert.equal(await handle(fakeReq(STATUS_PATH), res), true);
  assert.equal(res.state.status, 200);
  assert.deepEqual(JSON.parse(res.state.body), { ok: true, lanes: [{ id: "pool" }] });
});

test("GET accounts answers the region roster", async () => {
  const handle = createRoutes(deps);
  const res = fakeRes();
  await handle(fakeReq(`${ACCOUNTS_PATH}?region=global`), res);
  const body = JSON.parse(res.state.body);
  assert.equal(body.region, "global");
  assert.equal(body.accounts[0].region, "global");
});

test("accounts defaults to the cn region", async () => {
  const handle = createRoutes(deps);
  const res = fakeRes();
  await handle(fakeReq(ACCOUNTS_PATH), res);
  assert.equal(JSON.parse(res.state.body).region, "cn");
});

test("a cross-origin read is refused", async () => {
  // The browser says it is on evil.com while addressing our host: not our page.
  const handle = createRoutes(deps);
  const res = fakeRes();
  await handle(fakeReq(STATUS_PATH, { host: "192.168.1.5:3080", origin: "http://evil.com" }), res);
  assert.equal(res.state.status, 403);
});

test("a LAN deployment is served, not refused", async () => {
  // The host web server may be bound to a LAN address or sit behind a proxy. A
  // strict loopback check would 403 every card fetch there; the upstream plugin
  // documents this failure (issue #261) and it is why the rule is not "loopback".
  const handle = createRoutes(deps);
  const res = fakeRes();
  await handle(fakeReq(STATUS_PATH, { host: "192.168.1.5:3080", origin: "http://192.168.1.5:3080" }), res);
  assert.equal(res.state.status, 200);
});

test("a foreign origin is refused even on a loopback host", async () => {
  const handle = createRoutes(deps);
  const res = fakeRes();
  await handle(fakeReq(STATUS_PATH, { origin: "http://evil.com" }), res);
  assert.equal(res.state.status, 403);
});

test("writes are refused", async () => {
  const handle = createRoutes(deps);
  const res = fakeRes();
  await handle(fakeReq(STATUS_PATH, { method: "POST" }), res);
  assert.equal(res.state.status, 405);
});

test("an unknown path is not handled", async () => {
  const handle = createRoutes(deps);
  assert.equal(await handle(fakeReq("/plugins/dsh-connect-workbuddy-lanes/nope"), fakeRes()), false);
});

test("a failing dependency becomes a 500, not an unhandled rejection", async () => {
  const handle = createRoutes({ describe: async () => { throw new Error("boom"); }, accounts: async () => [] });
  const res = fakeRes();
  assert.equal(await handle(fakeReq(STATUS_PATH), res), true);
  assert.equal(res.state.status, 500);
  assert.match(JSON.parse(res.state.body).error, /boom/);
});

test("responses carry no-store", async () => {
  const handle = createRoutes(deps);
  const res = fakeRes();
  await handle(fakeReq(STATUS_PATH), res);
  assert.equal(res.state.headers["cache-control"], "no-store");
});

test("isLoopbackRequest accepts every loopback spelling", () => {
  assert.equal(isLoopbackRequest(fakeReq("x")), true);
  assert.equal(isLoopbackRequest(fakeReq("x", { host: "localhost:3080", origin: "http://localhost:3080" })), true);
  assert.equal(isLoopbackRequest(fakeReq("x", { host: "[::1]:3080", origin: "http://[::1]:3080" })), true);
  assert.equal(isLoopbackRequest(fakeReq("x", { origin: undefined })), true);
});

test("isLoopbackRequest refuses a foreign origin, a wildcard host and junk", () => {
  assert.equal(isLoopbackRequest(fakeReq("x", { host: "192.168.1.5:3080", origin: "http://evil.com" })), false);
  assert.equal(isLoopbackRequest(fakeReq("x", { origin: "not-a-url" })), false);
  assert.equal(isLoopbackRequest(fakeReq("x", { host: "0.0.0.0:3080", origin: undefined })), false);
  assert.equal(isLoopbackRequest(fakeReq("x", { host: "", origin: undefined })), false);
});

test("isLoopbackRequest accepts a same-origin LAN deployment", () => {
  assert.equal(isLoopbackRequest(fakeReq("x", { host: "192.168.1.5:3080", origin: "http://192.168.1.5:3080" })), true);
  assert.equal(isLoopbackRequest(fakeReq("x", { host: "nas.local:3080", origin: "http://nas.local:3080" })), true);
});

test("isLoopbackRequest tolerates a proxy rewriting localhost to 127.0.0.1", () => {
  assert.equal(isLoopbackRequest(fakeReq("x", { host: "127.0.0.1:3080", origin: "http://localhost:3080" })), true);
});

test("hostNameOf keeps an IPv6 literal whole", () => {
  assert.equal(hostNameOf("127.0.0.1:3080"), "127.0.0.1");
  assert.equal(hostNameOf("[::1]:3080"), "::1");
  assert.equal(hostNameOf("[::1]"), "::1");
  assert.equal(hostNameOf("localhost:80"), "localhost");
});

test("the diagnose route reports what a restore would decide, without writing", async () => {
  /**
   * WHY THIS ROUTE EXISTS. The "hide the upstream provider" switch has exactly one
   * visible symptom — the picker still lists both groups — and several possible
   * causes that need different fixes. This route answers which one it is, from the
   * process that owns the write, instead of leaving it to be guessed at.
   */
  const calls = [];
  const handle = createRoutes({
    describe: async () => ({ ok: true, lanes: [] }),
    accounts: async () => [],
    diagnose: async () => ({ ok: true, upstream: { ns: "dsh-connect-workbuddy", regions: { cn: false } }, restorePlan: [{ region: "cn", to: true }] }),
  });
  const res = { writeHead(status) { calls.push(status); }, end(body) { calls.push(body); } };
  const handled = await handle(
    { url: DIAGNOSE_PATH, method: "GET", headers: { host: "127.0.0.1:3080", accept: "application/json" } },
    res,
  );
  assert.equal(handled, true);
  assert.equal(calls[0], 200);
  const body = JSON.parse(calls[1]);
  assert.deepEqual(body.restorePlan, [{ region: "cn", to: true }], "the decision is reported, not implied");
  assert.equal(body.upstream.regions.cn, false, "and so is the actual upstream state");
});

test("a host without the diagnose handler still answers, with a reason", async () => {
  const handle = createRoutes({ describe: async () => ({ ok: true }), accounts: async () => [] });
  const calls = [];
  const res = { writeHead(status) { calls.push(status); }, end(body) { calls.push(body); } };
  await handle({ url: DIAGNOSE_PATH, method: "GET", headers: { host: "127.0.0.1:3080" } }, res);
  assert.equal(calls[0], 200);
  assert.match(calls[1], /diagnostics unavailable/);
});

test("?refresh=1 reaches the roster as a request for a fresh round", async () => {
  // The card's 刷新 button must be able to say "read the balances again". Without
  // this flag it could only ever show the round /status had just taken, which is
  // indistinguishable from a refresh button that does nothing.
  const { createRoutes, ACCOUNTS_PATH } = await import("../lib/routes.js");
  const calls = [];
  const handle = createRoutes({
    describe: async () => ({ ok: true, lanes: [] }),
    accounts: async (region, options) => { calls.push({ region, refresh: options?.refresh }); return []; },
    save: async () => ({ ok: true }),
    refreshModels: async () => [],
  });
  for (const url of [ACCOUNTS_PATH + "?region=cn", ACCOUNTS_PATH + "?region=cn&refresh=1"]) {
    await handle(fakeReq(url), fakeRes());
  }
  assert.deepEqual(calls, [
    { region: "cn", refresh: false },
    { region: "cn", refresh: true },
  ]);
});
