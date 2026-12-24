/**
 * Integration test against the REAL upstream plugin and the REAL vault.
 *
 * SKIPPED when dsh-connect-workbuddy is not resolvable, so the suite stays green
 * on a machine that never installed it. When it IS present, this is the test that
 * proves the central claim: the ranking comes from the upstream rankPool, and a
 * lane's own ordering is what steers it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadUpstream, resetUpstreamCache, rankLane, firstUsable } from "../lib/upstream.js";
import { chooseAccount } from "../lib/lane.js";

let api;
let skip = false;
try {
  resetUpstreamCache();
  api = await loadUpstream();
} catch (error) {
  skip = `dsh-connect-workbuddy unavailable: ${error.message}`;
}

test("upstream loads with a version", { skip }, () => {
  assert.equal(typeof api.version, "string");
  assert.notEqual(api.version, "unknown");
});

test("rankLane obeys the supplied order", { skip }, async () => {
  const { WorkBuddyCredentialStore, workbuddyAccountId } = api;
  const store = new WorkBuddyCredentialStore({ region: "cn" });
  const rows = await store.readAll();
  if (rows.length < 2) return; // nothing to order
  const members = rows.map((credential, index) => ({
    accountId: workbuddyAccountId(credential),
    accountName: `acc${index}`,
    credits: { total: 100 + index },
  }));
  const ids = members.map((member) => member.accountId);

  const forward = await rankLane(api, { store, region: "cn", order: ids, members, currentAccountId: undefined });
  const reversed = await rankLane(api, { store, region: "cn", order: [...ids].reverse(), members, currentAccountId: undefined });

  // Both orderings contain the same usability verdicts; only the sequence moves.
  const usableOf = (ranked) => ranked.filter((row) => row.excludedBy === undefined).map((row) => row.accountId);
  assert.deepEqual(usableOf(reversed), [...usableOf(forward)].reverse());
});

test("an excluded account sorts after every usable one, whatever the order says", { skip }, async () => {
  const { WorkBuddyCredentialStore, workbuddyAccountId } = api;
  const store = new WorkBuddyCredentialStore({ region: "cn" });
  const rows = await store.readAll();
  if (rows.length < 2) return;
  const ids = rows.map((credential) => workbuddyAccountId(credential));
  const now = Date.now();
  const members = [
    { accountId: ids[0], accountName: "limited", probe: { outcome: "rate-limited", atMs: now - 1_000, retryAtMs: now + 3_600_000 } },
    ...ids.slice(1).map((id, index) => ({ accountId: id, accountName: `ok${index}`, credits: { total: 10 } })),
  ];
  const ranked = await rankLane(api, { store, region: "cn", order: ids, members, currentAccountId: undefined });
  // The limited account was FIRST in the order and must still be last.
  assert.equal(ranked[ranked.length - 1].accountId, ids[0]);
  assert.equal(ranked[ranked.length - 1].excludedBy, "rate-limited");
  assert.notEqual(firstUsable(ranked)?.accountId, ids[0]);
  assert.notEqual(chooseAccount(ranked, "manual", { pinned: ids[0] }), ids[0]);
});

test("round-robin stays inside the usable set", { skip }, async () => {
  const ranked = [
    { accountId: "a", accountName: "a" },
    { accountId: "b", accountName: "b", excludedBy: "rate-limited" },
    { accountId: "c", accountName: "c" },
  ];
  const picks = [0, 1, 2, 3].map((cursor) => chooseAccount(ranked, "round-robin", { cursor }));
  assert.deepEqual(picks, ["a", "c", "a", "c"]);
});

test("an expired read-only credential is excluded by the upstream ranking", { skip }, async () => {
  // Regression: the lane projection used to drop `credentialOwner`, so the
  // upstream's `credential-expired` rule could never fire inside a lane even
  // though the upstream card showed the same account as unusable.
  const { WorkBuddyCredentialStore, workbuddyAccountId } = api;
  const store = new WorkBuddyCredentialStore({ region: "cn" });
  const rows = await store.readAll();
  if (rows.length < 1) return;
  const id = workbuddyAccountId(rows[0]);
  const ranked = await rankLane(api, {
    store,
    region: "cn",
    order: [id],
    members: [{
      accountId: id,
      accountName: "expired-readonly",
      credentialOwner: "desktop",
      tokenExpiresAtMs: Date.now() - 1_000,
    }],
    currentAccountId: undefined,
  });
  const row = ranked.find((entry) => entry.accountId === id);
  assert.ok(row !== undefined, "the account must appear in the ranking");
  assert.equal(row.excludedBy, "credential-expired", "an expired read-only login must not serve: " + JSON.stringify(row));
});
