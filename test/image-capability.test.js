/**
 * Models the user marked as image models must reach the host AS image models.
 *
 * THE BUG. Every model came out text-only, so every image request was refused with
 * "this model does not support images" — even for models the user had ticked. Three
 * layers had to line up, and two were wrong:
 *
 *   1. The catalog pipeline only ran `deriveCatalog`, never marking capabilities at
 *      all. The upstream's own pipeline is
 *      `withImageSelection(deriveCatalog(...), effectiveImageIds(...))`.
 *   2. `upstreamImageModelIds(ctx, …)` was called from a module-level function whose
 *      signature did not include `ctx`, so it threw "ctx is not defined" on every
 *      call and the catch swallowed it.
 *
 * The field that decides this is `multimodal` (read by the upstream's
 * `workBuddyModelInput`), and the host-facing projection is `inputModalities`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mount } from "../lib/index.js";

/** Mount one lane with a host whose settings mark `imageModelIds`. */
async function mountWithImages(imageModelIds, { explicit = true } = {}) {
  const settings = {
    describe: () => [{
      ns: "dsh-connect-workbuddy",
      value: { regions: { cn: { imageModelIds, imageSelectionExplicit: explicit } } },
    }],
    async mutate() {},
  };
  const captured = { adapter: undefined, providers: undefined };
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: {
      registerAdapter(providers, adapter) { captured.providers = providers; captured.adapter = adapter; return () => {}; },
      registerConfigurableProviders: () => () => {},
    },
    settings,
    // The host must expose a usable reader; without it the catalog honestly reports
    // text-only, which is what the last test in this file asserts.
    attachments: { readImageRequest: async () => ({}) },
    webServer: { register: () => () => {} },
    get: (key) => (key === "settings" ? settings : key === "attachments" ? ctx.attachments : undefined),
    effect: () => () => {},
  };
  const api = await mount(ctx, { lanes: [{ id: "pool", region: "cn", mode: "priority", order: [] }] });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  return { api, captured };
}

test("a model listed in imageModelIds is advertised with the image modality", async () => {
  const { api, captured } = await mountWithImages(["glm-5.3"]);
  const models = await captured.adapter.listModels(captured.providers[0]);
  await api.dispose();
  assert.ok(models.length > 0, "the lane must advertise a catalog");
  const target = models.filter((model) => model.id === "glm-5.3")[0];
  assert.ok(target !== undefined, "the ticked model must be in the catalog");
  assert.ok(
    Array.isArray(target.inputModalities) && target.inputModalities.includes("image"),
    `glm-5.3 must accept images, got ${JSON.stringify(target.inputModalities)}`,
  );
});

test("models that were not ticked stay text-only", async () => {
  const { api, captured } = await mountWithImages(["glm-5.3"]);
  const models = await captured.adapter.listModels(captured.providers[0]);
  await api.dispose();
  const other = models.filter((model) => model.id !== "glm-5.3" && model.id !== "glm-5v-turbo")[0];
  assert.ok(other !== undefined, "there must be an unticked model to check");
  assert.equal(
    (other.inputModalities ?? []).includes("image"),
    false,
    `${other.id} was not ticked and must not claim image support`,
  );
});

test("an explicit empty selection means NO image models, not 'the default'", async () => {
  // `imageSelectionExplicit: true` with an empty list is a real answer: the user
  // unticked everything. Collapsing it into "fall back to the default rule" would
  // silently re-enable images the user had turned off.
  const { api, captured } = await mountWithImages([], { explicit: true });
  const models = await captured.adapter.listModels(captured.providers[0]);
  await api.dispose();
  const withImages = models.filter((model) => (model.inputModalities ?? []).includes("image"));
  assert.deepEqual(withImages, [], "no model may claim image support");
});

test("with no saved selection, the upstream's default rule supplies the image models", async () => {
  // THE REPORTED STATE. The upstream card shows most models with 「图片」 ticked, but
  // those ticks are the upstream's DEFAULT RULE — nothing is saved in
  // `imageModelIds`. A lane that only reads the saved list therefore shows ZERO image
  // models and contradicts the card right next to it.
  //
  // `imageDefaultFor` was missing from the upstream loader's optional exports, so the
  // rule could never be applied. This pins that it is wired.
  const settings = {
    // No imageModelIds, no imageSelectionExplicit — a fresh, never-edited profile.
    describe: () => [{ ns: "dsh-connect-workbuddy", value: { regions: { cn: {} } } }],
    async mutate() {},
  };
  const captured = {};
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: {
      registerAdapter(providers, adapter) { captured.providers = providers; captured.adapter = adapter; return () => {}; },
      registerConfigurableProviders: () => () => {},
    },
    settings,
    attachments: { readImageRequest: async () => ({}) },
    webServer: { register: () => () => {} },
    get: (key) => (key === "settings" ? settings : key === "attachments" ? ctx.attachments : undefined),
    effect: () => () => {},
  };
  const api = await mount(ctx, { lanes: [{ id: "pool", region: "cn", mode: "priority", order: [] }] });
  await new Promise((resolve) => setTimeout(resolve, 1800));
  const models = await captured.adapter.listModels(captured.providers[0]);
  await api.dispose();

  const withImages = models.filter((model) => (model.inputModalities ?? []).includes("image"));
  assert.ok(
    withImages.length > 0,
    "the default rule must supply image models when nothing is saved, got none of " + models.length,
  );
});

test("a saved explicit selection still wins over the default rule", async () => {
  const settings = {
    describe: () => [{
      ns: "dsh-connect-workbuddy",
      value: { regions: { cn: { imageModelIds: ["glm-5.3"], imageSelectionExplicit: true } } },
    }],
    async mutate() {},
  };
  const captured = {};
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: {
      registerAdapter(providers, adapter) { captured.providers = providers; captured.adapter = adapter; return () => {}; },
      registerConfigurableProviders: () => () => {},
    },
    settings,
    attachments: { readImageRequest: async () => ({}) },
    webServer: { register: () => () => {} },
    get: (key) => (key === "settings" ? settings : key === "attachments" ? ctx.attachments : undefined),
    effect: () => () => {},
  };
  const api = await mount(ctx, { lanes: [{ id: "pool", region: "cn", mode: "priority", order: [] }] });
  await new Promise((resolve) => setTimeout(resolve, 1800));
  const models = await captured.adapter.listModels(captured.providers[0]);
  await api.dispose();

  const ids = models.filter((model) => (model.inputModalities ?? []).includes("image")).map((model) => model.id);
  assert.deepEqual(ids, ["glm-5.3"], "only the saved selection may claim image support");
});
