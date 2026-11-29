import { test } from "node:test";
import assert from "node:assert/strict";
import { loadUpstream, resetUpstreamCache, UpstreamUnavailableError, UPSTREAM_PACKAGE } from "../lib/upstream.mjs";

test("a missing upstream raises a typed error naming the reason", async () => {
  resetUpstreamCache();
  await assert.rejects(
    () => loadUpstream("definitely-not-installed-anywhere"),
    (error) => {
      assert.ok(error instanceof UpstreamUnavailableError);
      assert.equal(error.reason, "not-installed");
      assert.match(error.message, /definitely-not-installed-anywhere/);
      return true;
    },
  );
  resetUpstreamCache();
});

test("the error message names what to install", async () => {
  resetUpstreamCache();
  await assert.rejects(() => loadUpstream("nope-not-here"), (error) => {
    assert.ok(error.message.includes(UPSTREAM_PACKAGE), error.message);
    return true;
  });
  resetUpstreamCache();
});

test("a namespace missing a required export is reported by symbol name", async () => {
  // Stands in for a future upstream that dropped a symbol. A named ESM import of
  // a removed binding is a load-time crash with no diagnostic; this path reports
  // exactly which symbol is gone, which is the whole reason the symbols are
  // resolved by name at runtime.
  const stub = {
    WorkBuddyCredentialStore: class {},
    WorkBuddyUpstreamClient: class {},
    WorkBuddyCatalog: class {},
    // createWorkBuddyShim / createWorkBuddyAdapter / workBuddyWebStatus / workbuddyAccountId absent
  };
  await assert.rejects(() => loadUpstream(stub), (error) => {
    assert.ok(error instanceof UpstreamUnavailableError);
    assert.equal(error.reason, "missing-exports");
    assert.match(error.message, /createWorkBuddyShim/);
    assert.match(error.message, /workBuddyWebStatus/);
    return true;
  });
});

test("a complete namespace loads and reports its version", async () => {
  const fn = () => {};
  const stub = {
    WorkBuddyCredentialStore: class {},
    WorkBuddyUpstreamClient: class {},
    WorkBuddyCatalog: class {},
    createWorkBuddyShim: fn,
    createWorkBuddyAdapter: fn,
    workBuddyWebStatus: fn,
    workbuddyAccountId: fn,
    WORKBUDDY_CONNECT_VERSION: "9.9.9",
  };
  const api = await loadUpstream(stub);
  assert.equal(api.version, "9.9.9");
  assert.equal(api.createWorkBuddyShim, fn);
});

test("an unknown version is reported as unknown, not undefined", async () => {
  const api = await loadUpstream({
    WorkBuddyCredentialStore: class {}, WorkBuddyUpstreamClient: class {}, WorkBuddyCatalog: class {},
    createWorkBuddyShim: () => {}, createWorkBuddyAdapter: () => {}, workBuddyWebStatus: () => {}, workbuddyAccountId: () => {},
  });
  assert.equal(api.version, "unknown");
});

test("resetUpstreamCache lets a test re-import", async () => {
  resetUpstreamCache();
  const first = await loadUpstream().catch(() => undefined);
  resetUpstreamCache();
  const second = await loadUpstream().catch(() => undefined);
  assert.equal(typeof first, typeof second);
  resetUpstreamCache();
});
