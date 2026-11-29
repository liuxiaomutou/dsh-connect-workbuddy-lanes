/**
 * Slot registration must be SYNCHRONOUS, and one chip must summarise a lane.
 *
 * THE BUG THIS PINS. Registration used to happen inside `fetch().then()` — after
 * `apply` had returned. The host hands out slots while `apply` runs, so that
 * registration could be missed entirely and no chip ever appeared. The upstream
 * documents the same rule for its own chip: "Registration is unconditional; the
 * gate reads the projection and returns null for every other provider."
 *
 * The other half — `wouldServe` being null while the host is still ranking — made
 * the balance undefined even when the chip did render.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const STATUS = {
  lanes: [
    {
      id: "pool", provider: "workbuddy-pool", label: "WB CN", wouldServe: "aaa",
      ranked: [
        { accountId: "aaa", accountName: "刘小木", credits: 1856.02 },
        { accountId: "bbb", accountName: "刘剑晓", credits: { total: 5096.67 }, excludedBy: "rate-limited" },
      ],
    },
    {
      id: "empty", provider: "workbuddy-empty", label: "备用", wouldServe: null, ranked: [],
    },
  ],
};

/** Load the client module against a fake host that records registrations. */
async function loadClient() {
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
  let effectCursor = 0;
  const components = {};
  const registered = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = typeof initial === "function" ? initial() : initial;
      return [state[i], (next) => { state[i] = typeof next === "function" ? next(state[i]) : next; }];
    },
    useEffect(fn) {
      // A SEPARATE counter: sharing one with `useState` made the effect's key collide
      // with a state slot, so an effect could overwrite a value it did not own.
      const key = `effect-${effectCursor++}`;
      if (!(key in state)) { state[key] = 1; setTimeout(() => { try { fn(); } catch {} }, 0); }
    },
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
  };

  const factory = sandbox.factory(() => React);
  factory.apply({
    get: () => undefined,
    slots: {
      inject(_name, fn) { return fn(); },
      register(spec, component) {
        registered.push(spec && spec.name);
        if (spec && spec.name) components[spec.name] = component;
        return () => {};
      },
    },
  });

  return {
    registered,
    components,
    state,
    reset() { cursor = 0; effectCursor = 0; },
    /**
     * Render a registered component.
     *
     * RUNS THE COMPONENT, DRAINS ITS EFFECTS, THEN RENDERS AGAIN. The fake hook
     * runtime has no scheduler, so a `setState` from a resolved fetch only becomes
     * visible on the next call. Rendering twice is what a real React commit does.
     */
    /**
     * Render the component a slot registers.
     *
     * TWO STEPS, AND BOTH MATTER. The registered value is a WRAPPER: it returns
     * `createElement(LaneReadouts, …)` without running any hooks. Hooks only run when
     * the inner function is invoked, so the test has to unwrap `.type` — otherwise no
     * effect ever fires, no fetch is made, and every assertion sees the loading state.
     * (That mistake is what made this file fail while the product worked.)
     *
     * The second render after the await is what a real React commit does once the
     * fetch's `setState` lands; this runtime has no scheduler.
     */
    async render(name, props) {
      this.reset();
      const element = components[name](props ?? {});
      const inner = element && typeof element.type === "function" ? element.type : components[name];
      this.reset();
      inner(props ?? {});
      await new Promise((resolve) => setTimeout(resolve, 250));
      this.reset();
      return inner(props ?? {});
    },
  };
}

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

test("both composer slots are registered synchronously, before apply returns", async () => {
  const { registered } = await loadClient();
  assert.ok(registered.includes("conversation.input.right"), `missing composer chip slot: ${registered.join(", ")}`);
  assert.ok(registered.includes("conversation.composer.dock"), `missing dock slot: ${registered.join(", ")}`);
});

test("one chip per lane, including a lane with no accounts yet", async () => {
  const client = await loadClient();
  await new Promise((resolve) => setTimeout(resolve, 250));
  const text = textOf(await client.render("conversation.input.right", { position: "composer" }));
  assert.match(text, /WB CN/, "the populated lane must appear");
  assert.match(text, /备用/, "an empty lane must still be listed");
});

test("the chip names the provider so two similar lanes are distinguishable", async () => {
  const client = await loadClient();
  await new Promise((resolve) => setTimeout(resolve, 250));
  const text = textOf(await client.render("conversation.input.right", { position: "composer" }));
  assert.match(text, /pool/, "the provider id must be on the chip: " + text);
});

test("the balance is rendered from a NUMBER credits field", async () => {
  const client = await loadClient();
  const text = textOf(await client.render("conversation.input.right", { position: "composer" }));
  assert.match(text, /1,856/, "the serving account's balance must be formatted: " + text);
});

test("the populated lane reports a balance, the empty one reports zero accounts", async () => {
  // Both facts in one assertion, because either alone can be satisfied by the wrong
  // lane: the fixture has one populated lane and one empty one.
  const client = await loadClient();
  const text = textOf(await client.render("conversation.input.right", { position: "composer" }));
  assert.match(text, /1,856/, "the populated lane carries the number: " + text);
  assert.match(text, /0 个账号/, "the empty lane says it has none: " + text);
});
test("an empty lane says so instead of showing a fake zero", async () => {
  const client = await loadClient();
  await new Promise((resolve) => setTimeout(resolve, 250));
  const text = textOf(await client.render("conversation.input.right", { position: "composer" }));
  assert.match(text, /0 个账号/, "the empty lane legitimately has none");
});
