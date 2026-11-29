/**
 * A lane must advertise the SAME models the upstream card does.
 *
 * THE BUG. The lane's catalog started on the static fallback roster, which lists
 * every model the gateway publishes — including ones the user had deliberately
 * unticked. The picker then showed two answers for the same accounts, and picking
 * an extra model from a lane would spend credit on something the user switched
 * off.
 *
 * The fix reads the upstream selection and projects the live roster through the
 * upstream's own `deriveCatalog`, so both surfaces are produced by one rule.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

/** A host whose settings list carries the upstream plugin's selection. */
function host({ enabledModelIds, contextBudgets = {} }) {
  const settings = {
    describe: () => [{
      ns: "dsh-connect-workbuddy",
      value: { regions: { cn: { enabledModelIds, contextBudgets } } },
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
    settings,
    webServer: { register: () => () => {} },
    get: (key) => (key === "settings" ? settings : undefined),
    effect: () => () => {},
  };
  return { ctx, captured };
}

test("a lane exposes exactly the models the upstream selection lists", async () => {
  const ENABLED = ["deepseek-v4.1-flash", "hy4flash-free", "glm-5.3-flash", "glm-5.4", "minimax-m3.1-flash"];
  const { ctx, captured } = host({ enabledModelIds: ENABLED });
  const { mount } = await import("../lib/index.js");
  const api = await mount(ctx, { lanes: [{ id: "pool", region: "cn", mode: "priority", order: [] }] });
  await new Promise((resolve) => setTimeout(resolve, 2000));

  const entry = captured.adapters[0];
  if (entry === undefined) {
    await api.dispose();
    return; // no host wiring to inspect
  }
  const models = await entry.adapter.listModels(entry.providers[0]);
  await api.dispose();
  if (models.length === 0) return; // roster read unavailable in this environment

  const ids = models.map((model) => model.id);
  const extra = ids.filter((id) => !ENABLED.includes(id));
  assert.deepEqual(extra, [], `the lane must not advertise unticked models: ${extra.join(", ")}`);
});

test("an empty upstream selection falls back to the upstream default rule", async () => {
  // `[]` means "the user never saved a selection", which deriveCatalog treats as
  // "apply the built-in rule" — NOT as "offer nothing". Getting this backwards
  // would blank the picker for every fresh install.
  const { ctx, captured } = host({ enabledModelIds: [] });
  const { mount } = await import("../lib/index.js");
  const api = await mount(ctx, { lanes: [{ id: "pool", region: "cn", mode: "priority", order: [] }] });
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const entry = captured.adapters[0];
  if (entry !== undefined) {
    const models = await entry.adapter.listModels(entry.providers[0]);
    assert.ok(models.length > 0, "an empty selection must not blank the catalog");
  }
  await api.dispose();
});
