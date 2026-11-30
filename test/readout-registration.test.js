/**
 * The composer chip: WHEN it draws, HOW MANY, and WHAT it says.
 *
 * THE BUGS THIS PINS, all reported from one screenshot:
 *
 *  1. NO CLICK STYLING. The chip was a bare `span` with `onClick` — no hover, no
 *     focus ring, no pressed state — so nothing on screen said it was a control.
 *     It is a `<button>` with a class now, and the CSS defines the three states.
 *
 *  2. THE PAGE LAYOUT BROKE. Every lane drew its own chip into a
 *     `flex-wrap: wrap` container: five lanes meant five pills over the composer
 *     row. One chip, gated on the session's selected provider, is the fix.
 *
 *  3. THE PANEL WAS CLIPPED. It was `position: absolute` inside an inline span in
 *     a scrolling composer, so the expanded list painted over the lane names. It
 *     is portaled to document.body and positioned with `fixed` now.
 *
 * Plus the older regressions this file already carried: registration must be
 * SYNCHRONOUS (a `fetch().then()` registration is never seen by the host), and the
 * balance must survive `wouldServe` being null while the ranking is still running.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const STATUS = {
  lanes: [
    {
      id: "lane-1", provider: "workbuddy-lane-1", label: "WorkBuddy · 刘剑晓", region: "cn",
      wouldServe: "aaa",
      ranked: [
        { accountId: "aaa", accountName: "刘剑晓", credits: 5194.4 },
        { accountId: "bbb", accountName: "刘小木", credits: { total: 1855.9 }, excludedBy: "rate-limited", probe: { outcome: "rate-limited", atMs: 1, retryAtMs: Date.now() + 3600000 } },
      ],
    },
    {
      id: "lane-2", provider: "workbuddy-lane-2", label: "WorkBuddy · 刘小木", region: "cn",
      wouldServe: null, ranked: [],
    },
  ],
};

/**
 * Load the client module against a fake host that records registrations.
 *
 * `requested` records every `require` specifier so a test can assert the module
 * does not depend on a package the host might not carry.
 */
async function loadClient() {
  const source = readFileSync(new URL("../lib/client/index.js", import.meta.url), "utf8");
  const requested = [];
  const sandbox = {
    window: { __ModuleLoader__: { load({ factory }) { sandbox.factory = factory; } } },
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, Object, Array, Error, String, JSON, Number, Date, Math, Set, Map, Intl,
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
  const ReactDOM = { createPortal: (node) => node };

  const factory = sandbox.factory((specifier) => {
    requested.push(specifier);
    if (specifier === "react") return React;
    if (specifier === "react-dom") return ReactDOM;
    throw new Error("unexpected require: " + specifier);
  });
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
    requested,
    state,
    reset() { cursor = 0; effectCursor = 0; },
    /**
     * Render the component a slot registers.
     *
     * TWO STEPS, AND BOTH MATTER. The registered value is a WRAPPER: it returns
     * `createElement(LaneReadouts, …)` without running any hooks. Hooks only run
     * when the inner function is invoked, so the test has to unwrap `.type` —
     * otherwise no effect ever fires, no fetch is made, and every assertion sees
     * the loading state.
     */
    async render(name, props) {
      this.reset();
      const element = components[name](props ?? {});
      const inner = element && typeof element.type === "function" ? element.type : components[name];
      this.reset();
      inner(props ?? {});
      await new Promise((resolve) => setTimeout(resolve, 120));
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
    if (typeof node.type === "function") { visit(node.type(node.props)); return; }
    const kids = Array.isArray(node.children) ? node.children : node.children === undefined ? [] : [node.children];
    for (const kid of kids) {
      if (typeof kid === "string") parts.push(kid);
      else visit(kid);
    }
  };
  visit(tree);
  return parts.join(" | ");
}

/** Every element in a tree, depth-first. */
function nodesOf(tree, out = []) {
  if (!tree || typeof tree !== "object") return out;
  if (Array.isArray(tree)) { tree.forEach((node) => nodesOf(node, out)); return out; }
  if (typeof tree.type === "function") { nodesOf(tree.type(tree.props), out); return out; }
  out.push(tree);
  const kids = Array.isArray(tree.children) ? tree.children : tree.children === undefined ? [] : [tree.children];
  kids.forEach((kid) => nodesOf(kid, out));
  return out;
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
test("both composer slots are registered synchronously, before apply returns", async () => {
  const { registered } = await loadClient();
  assert.ok(registered.includes("conversation.input.right"), `missing composer chip slot: ${registered.join(", ")}`);
  assert.ok(registered.includes("conversation.composer.dock"), `missing dock slot: ${registered.join(", ")}`);
});

test("the module requires react plus the optional react-dom, nothing else", async () => {
  const { requested } = await loadClient();
  // react-dom is guarded in the factory, so a host without it still loads the
  // card; it is only requested so the panel can portal out of the composer.
  assert.deepEqual([...new Set(requested)].sort(), ["react", "react-dom"]);
});

test("exactly ONE chip is drawn, even with several lanes configured", async () => {
  const client = await loadClient();
  const tree = await client.render("conversation.input.right", {
    position: "composer",
    useProjection: () => ({ next: { provider: "workbuddy-lane-1" } }),
  });
  const chips = nodesOf(tree).filter((node) => node.props && node.props.className === "wbl-trigger");
  assert.equal(chips.length, 1, `one chip, not one per lane: ${textOf(tree)}`);
});

test("the chip is a real button with a class, so it has hover/press/focus styling", async () => {
  const client = await loadClient();
  const tree = await client.render("conversation.input.right", {
    position: "composer",
    useProjection: () => ({ next: { provider: "workbuddy-lane-1" } }),
  });
  const chips = nodesOf(tree).filter((node) => node.props && node.props.className === "wbl-trigger");
  assert.equal(chips.length, 1);
  assert.equal(chips[0].type, "button", "a clickable span has no :hover, :focus-visible or :active");
  assert.equal(chips[0].props.type, "button");
  assert.equal(typeof chips[0].props.onClick, "function");
});

test("the chip names the lane, and the provider travels in the tooltip", async () => {
  const client = await loadClient();
  const tree = await client.render("conversation.input.right", {
    position: "composer",
    useProjection: () => ({ next: { provider: "workbuddy-lane-1" } }),
  });
  const text = textOf(tree);
  assert.match(text, /刘剑晓/, "the lane's own name must be on the chip: " + text);
  const chip = nodesOf(tree).find((node) => node.props && node.props.className === "wbl-trigger");
  assert.match(String(chip.props.title), /workbuddy-lane-1/, "the provider id must still be reachable: " + chip.props.title);
});

test("the balance comes from a NUMBER credits field, floored like the upstream", async () => {
  const client = await loadClient();
  const text = textOf(await client.render("conversation.input.right", {
    position: "composer",
    useProjection: () => ({ next: { provider: "workbuddy-lane-1" } }),
  }));
  assert.match(text, /5,194/, "5194.4 must render as 5,194 (floored), not 5,194.4: " + text);
});

test("nothing is drawn while the session uses a provider that is not ours", async () => {
  const client = await loadClient();
  const tree = await client.render("conversation.input.right", {
    position: "composer",
    useProjection: () => ({ next: { provider: "deepseek-account" } }),
  });
  assert.equal(tree, null, "another provider's turn must not show a lane's balance");
  assert.equal(textOf(tree), "");
});

test("with no projection to gate on, one aggregate chip stands in for all lanes", async () => {
  const client = await loadClient();
  const tree = await client.render("conversation.input.right", { position: "composer" });
  const chips = nodesOf(tree).filter((node) => node.props && node.props.className === "wbl-trigger");
  assert.equal(chips.length, 1, "still one chip — never one per lane: " + textOf(tree));
  assert.match(textOf(tree), /2 条 lane/, "the aggregate says how many lanes it covers: " + textOf(tree));
});

test("a chip is drawn while loading, instead of nothing at all", async () => {
  const client = await loadClient();
  client.reset();
  const element = client.components["conversation.input.right"]({ position: "composer" });
  const inner = element.type;
  client.reset();
  const tree = inner({ position: "composer" });
  const text = textOf(tree);
  assert.ok(text.length > 0, "a loading chip must render something, got: " + text);
  assert.match(text, /读取中/, "and it must say it is reading: " + text);
});

test("the opening panel lists every account with its state", async () => {
  const client = await loadClient();
  // Open the panel: render once to settle, then render with `open` toggled by
  // clicking the chip — the hook runtime keeps state across calls.
  client.reset();
  const element = client.components["conversation.input.right"]({
    position: "composer",
    useProjection: () => ({ next: { provider: "workbuddy-lane-1" } }),
  });
  const inner = element.type;
  client.reset();
  const props = { position: "composer", useProjection: () => ({ next: { provider: "workbuddy-lane-1" } }) };
  inner(props);
  await new Promise((resolve) => setTimeout(resolve, 120));
  client.reset();
  let tree = inner(props);
  const chip = nodesOf(tree).find((node) => node.props && node.props.className === "wbl-trigger");
  chip.props.onClick();
  client.reset();
  tree = inner(props);
  const text = textOf(tree);
  assert.match(text, /账号/, "the table header: " + text);
  assert.match(text, /积分/, "the table header: " + text);
  assert.match(text, /刘剑晓/, "the account roster: " + text);
  assert.match(text, /当前选用/, "the serving account is marked: " + text);
  assert.match(text, /被限流/, "an excluded account says why: " + text);
  assert.match(text, /最近刷新/, "the footer carries the refresh clock: " + text);
});

test("the dock seat stays empty: one seat draws, two seats register", async () => {
  const client = await loadClient();
  const tree = await client.render("conversation.composer.dock", {
    position: "stats",
    useProjection: () => ({ next: { provider: "workbuddy-lane-1" } }),
  });
  assert.equal(tree, null, "otherwise the same chip would appear twice in one composer");
});

test("the chip's stylesheet defines hover, active and focus-visible", async () => {
  // The reported defect was "没有点击样式": a bare span with no visual state. The
  // fix is a class plus real CSS, so the CSS itself is the contract worth pinning —
  // an inline style object cannot express :hover at all.
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../lib/client/index.js", import.meta.url), "utf8");
  for (const selector of [".wbl-trigger:hover", ".wbl-trigger:active", ".wbl-trigger:focus-visible"]) {
    assert.ok(source.includes(selector), `missing interaction state: ${selector}`);
  }
  // And the panel must be portaled out of the composer's clipping box.
  assert.ok(source.includes("createPortal"), "the panel must portal to document.body");
  assert.ok(source.includes("position:fixed") || source.includes('"fixed"'), "the portaled panel must be fixed");
});

test("the panel lists one row per account, in the ranking's order", async () => {
  const client = await loadClient();
  client.reset();
  const props = { position: "composer", useProjection: () => ({ next: { provider: "workbuddy-lane-1" } }) };
  const element = client.components["conversation.input.right"](props);
  const inner = element.type;
  client.reset();
  inner(props);
  await new Promise((resolve) => setTimeout(resolve, 120));
  client.reset();
  let tree = inner(props);
  const chip = nodesOf(tree).find((node) => node.props && node.props.className === "wbl-trigger");
  chip.props.onClick();
  client.reset();
  tree = inner(props);
  const names = nodesOf(tree)
    .filter((node) => node.props && node.props.className === "wbl-name")
    .map((node) => (Array.isArray(node.children) ? node.children.join("") : String(node.children)));
  assert.deepEqual(names, ["刘剑晓", "刘小木"], "the panel must not re-sort the host's ranking");
});

test("an empty lane says it has no accounts instead of showing a blank table", async () => {
  const client = await loadClient();
  client.reset();
  const props = { position: "composer", useProjection: () => ({ next: { provider: "workbuddy-lane-2" } }) };
  const element = client.components["conversation.input.right"](props);
  const inner = element.type;
  client.reset();
  inner(props);
  await new Promise((resolve) => setTimeout(resolve, 120));
  client.reset();
  let tree = inner(props);
  const chip = nodesOf(tree).find((node) => node.props && node.props.className === "wbl-trigger");
  assert.ok(chip !== undefined, "an empty lane still gets a chip");
  chip.props.onClick();
  client.reset();
  tree = inner(props);
  assert.match(textOf(tree), /还没有账号/, "the empty lane must say so: " + textOf(tree));
});
