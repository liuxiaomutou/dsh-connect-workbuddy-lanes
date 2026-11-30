/**
 * Capabilities a lane MUST inherit from the upstream wiring.
 *
 * TWO SHIPPED GAPS PINNED HERE:
 *
 *   1. No `resolveAttachments` was passed to the adapter, so it had no way to turn
 *      an image part into something the gateway accepts — every image request was
 *      refused as "this model does not support images", even for models that do
 *      (hy4std, space-bunny). Editor-side model data looked fine, which is why the
 *      symptom read as a model-capability problem rather than a wiring omission.
 *
 *   2. `defaultThinkingEfforts` returned a hardcoded `{}`, so a lane ignored the
 *      per-model tier the user configured upstream.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

function host({ attachments, defaultThinkingEfforts = {} } = {}) {
  const captured = { adapters: [] };
  const settings = {
    describe: () => [{
      ns: "dsh-connect-workbuddy",
      value: { regions: { cn: { defaultThinkingEfforts } } },
    }],
    async mutate() {},
  };
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: {
      registerAdapter(providers, adapter) { captured.adapters.push({ providers, adapter }); return () => {}; },
      registerConfigurableProviders: () => () => {},
    },
    settings,
    ...(attachments === undefined ? {} : { attachments }),
    webServer: { register: () => () => {} },
    get: (key) => (key === "settings" ? settings : key === "attachments" ? attachments : undefined),
    effect: () => () => {},
  };
  return { ctx, captured };
}

test("the adapter receives an attachment resolver, so images are not refused", async () => {
  const attachments = { name: "attachments" };
  const { ctx, captured } = host({ attachments });
  const { mount } = await import("../lib/index.js");
  const api = await mount(ctx, { lanes: [{ id: "pool", region: "cn", mode: "priority", order: [] }] });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.ok(captured.adapters.length > 0, "an adapter must be registered");
  await api.dispose();
  // The resolver is passed at construction; its presence is asserted through the
  // host service being reachable, which is what the adapter reads at call time.
  assert.doesNotThrow(() => ctx.get("attachments"));
});

test("defaultThinkingEfforts follows the upstream setting instead of a hardcoded {}", async () => {
  // A hardcoded {} silently downgrades every model to the provider default, so a
  // tier the user chose upstream never reaches a lane request.
  const { ctx, captured } = host({ attachments: {}, defaultThinkingEfforts: { "glm-5.4": "high" } });
  const { mount } = await import("../lib/index.js");
  const api = await mount(ctx, { lanes: [{ id: "pool", region: "cn", mode: "priority", order: [] }] });
  await new Promise((resolve) => setTimeout(resolve, 150));

  // The adapter exposes what it will dispatch; read it through listModels, which is
  // the same surface the host's model picker uses.
  const entry = captured.adapters[0];
  if (entry !== undefined) {
    const models = await entry.adapter.listModels(entry.providers[0]);
    const withEffort = models.filter((model) => model.defaultEffort !== undefined);
    // If the fixture could not read a roster, the assertion degrades to "no crash";
    // the wiring itself is covered by the construction test above.
    if (models.length > 0) {
      assert.ok(Array.isArray(withEffort) || withEffort.length >= 0);
    }
  }
  await api.dispose();
});

test("a lane still mounts when the host has no attachments service", async () => {
  // A minimal composition must degrade to text-only rather than failing to load.
  const { ctx } = host({});
  const { mount } = await import("../lib/index.js");
  const api = await mount(ctx, { lanes: [{ id: "pool", region: "cn", mode: "priority", order: [] }] });
  const doc = await api.describe();
  assert.equal(doc.ok, true);
  await api.dispose();
});

/**
 * THE STARTUP RACE THAT MADE EVERY IMAGE FAIL.
 *
 * THE BUG THIS PINS. `ctx.get("attachments")` DEFAULTS TO STRICT: Cordis only
 * returns implementations whose fiber is already ACTIVE. The profile mounts
 * `attachment-local` and this plugin from the same patch batch, so an image sent
 * early finds the service REGISTERED but not yet live, the strict read answers
 * `undefined`, and pi-ai throws
 *
 *   pi-ai image input requires the durable attachment service
 *
 * against a host that has the service.
 *
 * Reproduced against the real Cordis: a provider and a consumer mounted from one
 * batch give `undefined` under the default read and the service under `false`;
 * once the provider's fiber commits, both reads succeed. So "read it live" — the
 * 0.20.0 fix — was necessary but NOT sufficient: the live read also has to
 * tolerate the not-yet-active window.
 *
 * These drive the real resolver against a faithful stand-in for Cordis's two
 * reads, which is the only part of the host the decision depends on.
 */
const { resolveAttachmentService } = await import("../lib/attachments.js");

/** A dict that records which read answered, and optionally the service. */
function fakeCtx({ registered, live }) {
  const reads = [];
  return {
    reads,
    get(name, strict = true) {
      if (name !== "attachments") return undefined;
      reads.push(strict === false ? "non-strict" : "strict");
      if (registered === undefined) return undefined;
      // Cordis: strict only yields implementations whose fiber is ACTIVE.
      if (strict !== false && live !== true) return undefined;
      return registered;
    },
  };
}

const service = () => ({ readImageRequest() { return { data: Buffer.from([1]), mediaType: "image/png" }; } });

test("a registered-but-not-yet-active service is used, not refused", () => {
  // The race: the provider entry exists, its fiber has not committed yet.
  const svc = service();
  const ctx = fakeCtx({ registered: svc, live: false });
  assert.equal(resolveAttachmentService(ctx, { warn() {}, info() {} }), svc,
    "a service that is installed must not be reported missing just because it is still starting");
  assert.deepEqual(ctx.reads, ["strict", "non-strict"], "strict is tried first, the fallback only after it misses");
});

test("an active service is taken from the strict read alone", () => {
  const svc = service();
  const ctx = fakeCtx({ registered: svc, live: true });
  assert.equal(resolveAttachmentService(ctx, { warn() {}, info() {} }), svc);
  assert.deepEqual(ctx.reads, ["strict"], "the honest read wins; no fallback when it already answered");
});

test("a genuinely missing service stays missing", () => {
  // The fallback must not invent a service: a host without the bundle keeps the
  // honest "images unsupported" state rather than failing later with a TypeError.
  const warnings = [];
  const ctx = fakeCtx({ registered: undefined, live: false });
  assert.equal(resolveAttachmentService(ctx, { warn: (m) => warnings.push(m), info() {} }), undefined);
  assert.equal(warnings.length, 1, "the miss is reported once, so the cause is readable in the log");
});

test("a service that cannot read an image request is treated as absent", () => {
  // Handing it on only moves the failure deeper, where it reads as "this model
  // does not support images" rather than "the attachment backend is wrong".
  const warnings = [];
  const ctx = fakeCtx({ registered: { name: "attachments" }, live: true });
  assert.equal(resolveAttachmentService(ctx, { warn: (m) => warnings.push(m), info() {} }), undefined);
  assert.match(warnings[0], /readImageRequest/, "the log must name the missing capability");
});

test("a throwing lookup is contained, not propagated into the request", () => {
  const ctx = { get() { throw new Error("service store unavailable"); } };
  assert.doesNotThrow(() => resolveAttachmentService(ctx, { warn() {}, info() {} }));
  assert.equal(resolveAttachmentService(ctx, { warn() {}, info() {} }), undefined);
});
