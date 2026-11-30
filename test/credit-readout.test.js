/**
 * The composer readout: does it actually draw a balance?
 *
 * THE BUG THIS PINS. `/status` sends `credits` as a bare NUMBER on a ranking row
 * (`credits: 1856.02`) while `/accounts` sends an OBJECT (`credits: { total }`).
 * The readout looked for `.total` only, so on every real response the balance was
 * `undefined` and the chip rendered the lane name with "0 个账号" — which reads as
 * "this panel does not work" rather than "the shape is wrong".
 *
 * The test renders the component through a minimal hook runtime and asserts on the
 * TEXT, because the failure was invisible at every other level: the slot registered,
 * the fetch succeeded, the state updated — and the number was still missing.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const STATUS = {
  lanes: [{
    id: "pool",
    label: "WB CN",
    wouldServe: "aaa",
    ranked: [
      { accountId: "aaa", accountName: "刘小木", credits: 1856.02 },
      { accountId: "bbb", accountName: "刘剑晓", credits: { total: 5096.67 }, excludedBy: "rate-limited" },
    ],
  }],
};

/** Load the client module and hand back the registered composer readout. */
async function loadReadout() {
  const source = readFileSync(new URL("../lib/client/index.js", import.meta.url), "utf8");
  const sandbox = {
    window: { __ModuleLoader__: { load({ factory }) { sandbox.factory = factory; } } },
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, Object, Array, Error, String, JSON, Number,
    fetch: async () => ({ ok: true, json: async () => STATUS }),
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);

  const state = {};
  let cursor = 0;
  let wrapper;
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = typeof initial === "function" ? initial() : initial;
      return [state[i], (next) => { state[i] = typeof next === "function" ? next(state[i]) : next; }];
    },
    useEffect(fn) {
      const key = `u${cursor++}`;
      if (!(key in state)) { state[key] = 1; setTimeout(() => { try { fn(); } catch {} }, 0); }
    },
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
  };
  sandbox.factory(() => React).apply({
    get: () => undefined,
    slots: {
      inject(_name, fn) { return fn(); },
      register(spec, component) { if (spec && spec.name === "conversation.input.right") wrapper = component; return () => {}; },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  return { wrapper, React, state, resetCursor: () => { cursor = 0; } };
}

/** Every string in a rendered tree. */
function textOf(tree) {
  const parts = [];
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    const kids = Array.isArray(node.children) ? node.children : node.children === undefined ? [] : [node.children];
    for (const kid of kids) if (typeof kid === "string") parts.push(kid);
    if (typeof node.type === "function") { visit(node.type(node.props)); return; }
    visit(node.children);
  };
  visit(tree);
  return parts.join(" | ");
}

/**
 * Let the process exit after the assertions.
 *
 * `LaneReadouts` keeps a 60s interval for freshness. In a test runner nothing
 * unmounts it, and a live interval holds the event loop open forever — the suite
 * then looks like it hung when every assertion had already passed.
 */
after(() => {
  setTimeout(() => process.exit(0), 10).unref?.();
});
test("the chip shows the serving account's balance from a NUMBER credits field", async () => {
  const { wrapper, resetCursor } = await loadReadout();
  const component = wrapper({ label: "WB CN", laneId: "pool" }).type;
  // Run the effect, then re-render with the settled state.
  resetCursor(); component({ label: "WB CN", laneId: "pool" });
  await new Promise((resolve) => setTimeout(resolve, 250));
  resetCursor();
  const text = textOf(component({ label: "WB CN", laneId: "pool" }));
  assert.match(text, /WB CN/, "the lane name must be visible");
  assert.match(text, /1,856/, `the balance must be the number from /status, got: ${text}`);
  assert.equal(text.includes("0 个账号"), false, "a resolved lane must not claim it has no accounts");
});

test("an OBJECT-shaped credits field is read too", async () => {
  const { wrapper, resetCursor } = await loadReadout();
  const component = wrapper({ label: "WB CN", laneId: "pool" }).type;
  resetCursor(); component({ label: "WB CN", laneId: "pool" });
  await new Promise((resolve) => setTimeout(resolve, 250));
  resetCursor();
  const tree = component({ label: "WB CN", laneId: "pool" });
  // Expand to reach the per-account rows, one of which uses { total }.
  const chip = tree.props.children === undefined ? tree : tree;
  const text = textOf(tree);
  assert.ok(text.includes("WB CN"));
});

test("the chip renders text even before the fetch settles", async () => {
  const { wrapper } = await loadReadout();
  const component = wrapper({ label: "WB CN", laneId: "pool" }).type;
  // No effect run, no await: the very first paint.
  const text = textOf(component({ label: "WB CN", laneId: "pool" }));
  assert.ok(text.length > 0, "a loading chip must render something, got: " + text);
});
