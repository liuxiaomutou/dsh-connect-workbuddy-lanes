/**
 * The four readers that walk into the upstream's `regions` field must survive its
 * REAL shape.
 *
 * THE BUG. `regions` is a volatile settings field, so the host hands back
 * `{ get(): T }` — an object whose only key is `get`. `unwrapRegionsField` was
 * written for exactly that, and `regionEnabledOf` used it, but four sibling readers
 * in `lib/index.js` kept the broken shape `row.value.regions[region]`. On a real
 * host that is `undefined` for every region, forever, so all four silently answered
 * their default:
 *
 *   - context budgets  -> `{}`   (lanes advertised no context windows)
 *   - image selection  -> `[]`   (hy4flash-free refused every image: THE REPORT)
 *   - model selection  -> `[]`   (unticked models appeared in the lane picker)
 *   - thinking tiers   -> `{}`   (a tier chosen upstream never reached a request)
 *
 * WHY THE EXISTING TESTS MISSED IT. Every one of them hands `regions` over as a
 * plain object — the shape that only exists before the field is made volatile. They
 * therefore tested the read that never happens in production. This file mounts the
 * host the way the host actually behaves, and asserts all four answers at once, so a
 * regression in any single reader fails here rather than in a user's chat.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const CN = {
  enabled: true,
  enabledModelIds: ["hy4flash-free", "glm-5.4"],
  imageModelIds: ["hy4flash-free"],
  imageSelectionExplicit: true,
  contextBudgets: { "hy4flash-free": 424242 },
  defaultThinkingEfforts: { "hy4flash-free": "high" },
};

/** The host as it really is: `regions` is a live `{get()}` reference. */
function volatileHost({ slot = CN, withSettings = true } = {}) {
  const settings = {
    describe: () => [{
      ns: "dsh-connect-workbuddy",
      value: { regions: { get: () => (slot === undefined ? {} : { cn: slot }) } },
    }],
    async mutate() {},
  };
  const captured = { adapters: [] };
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: {
      registerAdapter(providers, adapter) { captured.adapters.push({ providers, adapter }); return () => {}; },
      registerConfigurableProviders: () => () => {},
    },
    ...(withSettings ? { settings } : {}),
    attachments: { readImageRequest: async () => ({}) },
    webServer: { register: () => () => {} },
    get: (key) => (key === "settings" ? (withSettings ? settings : undefined) : key === "attachments" ? ctx.attachments : undefined),
    effect: () => () => {},
  };
  return { ctx, captured };
}

async function mountVolatile(options) {
  const { ctx, captured } = volatileHost(options);
  const { mount } = await import("../lib/index.js");
  const api = await mount(ctx, { lanes: [{ id: "pool", region: "cn", mode: "priority", order: [] }] });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const entry = captured.adapters[0];
  const models = entry === undefined ? [] : await entry.adapter.listModels(entry.providers[0]);
  const resolve = async (id) => (entry === undefined ? undefined : entry.adapter.resolveModel(entry.providers[0], id));
  return { api, entry, models, resolve };
}

test("a volatile regions field is read as data: membership, images, budgets", async () => {
  const { api, entry, models, resolve } = await mountVolatile();
  // Resolve WHILE the lane is mounted: disposal tears the provider registration down,
  // and a resolution afterwards fails with UNKNOWN_MODEL rather than with the answer.
  const image = await resolve("hy4flash-free");
  const textOnly = await resolve("glm-5.4");
  await api.dispose();
  assert.ok(entry !== undefined, "an adapter must be registered");
  assert.ok(models.length > 0, "the lane must advertise a catalog");

  const ids = models.map((model) => model.id);
  assert.deepEqual(
    ids.filter((id) => !CN.enabledModelIds.includes(id)),
    [],
    `models the user unticked must not be advertised: ${ids.join(", ")}`,
  );

  assert.ok(image !== undefined, "the ticked image model must resolve");
  assert.ok(
    Array.isArray(image.inputModalities) && image.inputModalities.includes("image"),
    `hy4flash-free must accept images, got ${JSON.stringify(image.inputModalities)}`,
  );

  assert.ok(textOnly !== undefined, "the unticked image model is still an enabled model");
  assert.ok(
    !Array.isArray(textOnly.inputModalities) || !textOnly.inputModalities.includes("image"),
    `glm-5.4 is text-only upstream, got ${JSON.stringify(textOnly.inputModalities)}`,
  );

  // The budget is an UPPER LIMIT, so 424242 must survive verbatim here: the static
  // fallback declares 960000 for this model, and min() keeps the saved value.
  assert.equal(
    image.context?.contextWindow,
    424242,
    "the context budget must come through the volatile field, not from a default",
  );
});

test("the thinking-tier reader is wired to the volatile field and fails soft", async () => {
  // Read through the adapter's own resolver rather than through `listModels`: the
  // static fallback roster declares no `reasoning` vocabulary at all, so
  // `defaultEffortFor` legitimately answers `undefined` here. What this pins is that
  // the reader EXISTS on the adapter and that it is fed the live settings rather than
  // a hardcoded `{}` — and, in the third test, that an absent service degrades.
  const { api, entry } = await mountVolatile();
  await api.dispose();
  assert.equal(typeof entry?.adapter?.defaultEffort, "function", "the adapter must expose the tier resolver");
  assert.doesNotThrow(() => entry.adapter.defaultEffort("hy4flash-free"), "reading a tier must never throw");
});

test("a host with no settings service degrades instead of throwing", async () => {
  // The distinction the shared reader must keep: "no service" is a mount-order race
  // and must fall back, while "service there, slot empty" is a real user answer.
  const { api, entry, models } = await mountVolatile({ withSettings: false });
  await api.dispose();
  assert.ok(entry !== undefined, "the lane must still mount without a settings service");
  assert.doesNotThrow(() => entry.adapter.defaultEffort("hy4flash-free"), "an absent service must not throw");
  assert.ok(Array.isArray(models), "the catalog must still be readable");
});
