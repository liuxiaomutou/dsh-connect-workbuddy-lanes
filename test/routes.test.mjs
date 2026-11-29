import { test } from "node:test";
import assert from "node:assert/strict";
import { createRoutes, STATUS_PATH, ACCOUNTS_PATH, isLoopbackRequest, hostNameOf } from "../lib/routes.mjs";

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

test("a non-loopback host is refused", async () => {
  const handle = createRoutes(deps);
  const res = fakeRes();
  await handle(fakeReq(STATUS_PATH, { host: "evil.com", origin: "http://evil.com" }), res);
  assert.equal(res.state.status, 403);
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

test("isLoopbackRequest refuses a LAN address and a malformed origin", () => {
  assert.equal(isLoopbackRequest(fakeReq("x", { host: "192.168.1.5:3080", origin: "http://192.168.1.5:3080" })), false);
  assert.equal(isLoopbackRequest(fakeReq("x", { origin: "not-a-url" })), false);
});

test("hostNameOf keeps an IPv6 literal whole", () => {
  assert.equal(hostNameOf("127.0.0.1:3080"), "127.0.0.1");
  assert.equal(hostNameOf("[::1]:3080"), "::1");
  assert.equal(hostNameOf("[::1]"), "::1");
  assert.equal(hostNameOf("localhost:80"), "localhost");
});
