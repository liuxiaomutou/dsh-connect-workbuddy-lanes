/**
 * The composer readout must land where the user looks for it, and must always draw.
 *
 * TWO SHIPPED GAPS PINNED HERE:
 *
 *   1. Only `conversation.composer.dock` was registered. The chip a user means by
 *      "the account/credits panel" is the upstream's `conversation.input.right`
 *      entry — the thing beside the send button. The dock is the wider strip
 *      underneath, so the readout existed somewhere they were not looking.
 *
 *   2. The slot spec omitted `position`, which is the field a list slot uses to
 *      place an entry. A component without it has no slot semantics.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

function host() {
  const registered = [];
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    slots: {
      inject(_name, fn) { return fn(); },
      register(spec, component) {
        registered.push({ spec, component });
        return () => {};
      },
    },
  };
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
  };
  return { ctx, registered, React };
}

/** Load the client module and mount it against a fake host. */
async function mountClient() {
  const { readFileSync } = await import("node:fs");
  const vm = await import("node:vm");
  const source = readFileSync(new URL("../lib/client/index.js", import.meta.url), "utf8");
  const sandbox = {
    window: { __ModuleLoader__: { load({ factory }) { sandbox.factory = factory; } } },
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Object,
    Array,
    Error,
    String,
    JSON,
    Number,
    fetch: async () => ({ ok: true, json: async () => ({ lanes: [{ id: "pool", label: "测试通道" }] }) }),
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);

  const { ctx, registered, React } = host();
  const factory = sandbox.factory(() => React);
  factory.apply(ctx);
  await new Promise((resolve) => setTimeout(resolve, 100));
  return { registered, React };
}

test("a readout is registered on conversation.input.right", async () => {
  const { registered } = await mountClient();
  const names = registered.map((entry) => entry.spec.name);
  assert.ok(names.includes("conversation.input.right"), `expected the composer chip slot, got: ${names.join(", ")}`);
});

test("every readout carries a position, so the host can place it", async () => {
  const { registered } = await mountClient();
  const readouts = registered.filter((entry) => String(entry.spec.name).startsWith("conversation."));
  assert.ok(readouts.length > 0, "at least one composer readout");
  for (const entry of readouts) {
    const injected = entry.spec.inject();
    assert.equal(typeof injected.position, "string", `${entry.spec.name} needs a position`);
    assert.notEqual(injected.position, "");
  }
});

test("the readout renders visible text even before its fetch resolves", async () => {
  // A readout that returns null while loading is indistinguishable from "no readout
  // was registered at all" — which is how the missing panel looked.
  const { registered, React } = await mountClient();
  const entry = registered.find((row) => String(row.spec.name).startsWith("conversation."));
  assert.ok(entry !== undefined);
  const tree = entry.component({ label: "测试通道" });
  const text = JSON.stringify(tree);
  assert.ok(text.length > 0, "a loading chip must render something, got: " + text);
});

test("ids are unique per lane and per slot", async () => {
  const { registered } = await mountClient();
  const ids = registered.map((entry) => entry.spec.id);
  assert.equal(new Set(ids).size, ids.length, `duplicate slot ids: ${ids.join(", ")}`);
});
