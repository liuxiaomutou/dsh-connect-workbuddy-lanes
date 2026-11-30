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
      /**
       * THE HOST'S OWN SNAPSHOT TIME. /status carries it (lane.js `diagnostics`), and
       * the panel's footer prints it instead of the browser clock. A fixture without
       * it describes "never measured", which is a different screen — pinned by its own
       * test below.
       */
      diagnostics: { measured: 2, ready: true, accounts: 2, withCredits: 2, measuredAtMs: Date.now() },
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

test("a never-measured region says so instead of printing a fake refresh time", async () => {
  /**
   * THE LIVE REPORT THIS PINS. "有时候账号状态和积分都没有": a region with no balance
   * snapshot renders every credit as a dash and every account without a state line.
   * The old footer printed the BROWSER's clock, so that screen also claimed
   * "最近刷新 14:24" — the one sentence that made an empty snapshot look like a
   * rendering bug rather than "nothing has been read yet".
   */
  const source = readFileSync(new URL("../lib/client/index.js", import.meta.url), "utf8");
  const bare = {
    lanes: [{
      id: "lane-1", provider: "workbuddy-lane-1", label: "WorkBuddy · 刘剑晓", region: "cn",
      wouldServe: "aaa",
      ranked: [{ accountId: "aaa", accountName: "刘剑晓" }],
    }],
  };
  const sandbox = {
    window: { __ModuleLoader__: { load({ factory }) { sandbox.factory = factory; } } },
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, Object, Array, Error, String, JSON, Number, Date, Math, Set, Map, Intl,
    fetch: async () => ({ ok: true, json: async () => bare }),
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);

  const state = {};
  let cursor = 0;
  let effectCursor = 0;
  const components = {};
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = typeof initial === "function" ? initial() : initial;
      return [state[i], (next) => { state[i] = typeof next === "function" ? next(state[i]) : next; }];
    },
    useEffect(fn) {
      const key = "effect-" + effectCursor++;
      if (!(key in state)) { state[key] = 1; setTimeout(() => { try { fn(); } catch {} }, 0); }
    },
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
  };
  sandbox.factory(() => React).apply({
    get: () => undefined,
    slots: {
      inject(_name, fn) { return fn(); },
      register(spec, component) { components[spec.name] = component; return () => {}; },
    },
  });

  components["conversation.input.right"]({ position: "composer" });
  await new Promise((resolve) => setTimeout(resolve, 120));
  cursor = 0;
  const inner = components["conversation.input.right"]({ position: "composer" }).type;
  cursor = 0;
  inner({ position: "composer" });
  await new Promise((resolve) => setTimeout(resolve, 60));
  cursor = 0;
  const tree = inner({ position: "composer" });
  const chip = nodesOf(tree).find((node) => node.props && node.props.className === "wbl-trigger");
  chip.props.onClick();
  cursor = 0;
  const opened = textOf(inner({ position: "composer" }));
  assert.equal(opened.includes("最近刷新"), false, "a browser clock is not a refresh: " + opened);
  assert.match(opened, /尚未读取/, "it must say nothing has been read yet: " + opened);
  assert.match(opened, /还没有余额快照/, "and explain why every cell is a dash: " + opened);
});

test("the 刷新 button actually asks the host to re-read the balances", async () => {
  /**
   * THE BUG THIS PINS. /status answers from the host's last snapshot — it does not
   * measure on an ordinary call. The panel's 刷新 button called the very same
   * reader with no flag, so pressing it re-read the snapshot it was meant to
   * replace. On a region that had never measured, that made the button do nothing
   * at all: the screen stayed empty through every press.
   *
   * The assertion is on the URL, because the flag is the entire difference between
   * "refresh" and "re-render".
   */
  const urls = [];
  const source = readFileSync(new URL("../lib/client/index.js", import.meta.url), "utf8");
  const sandbox = {
    window: { __ModuleLoader__: { load({ factory }) { sandbox.factory = factory; } } },
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, Object, Array, Error, String, JSON, Number, Date, Math, Set, Map, Intl,
    fetch: async (url) => { urls.push(String(url)); return { ok: true, json: async () => STATUS }; },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);

  const state = {};
  let cursor = 0;
  let effectCursor = 0;
  const components = {};
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = typeof initial === "function" ? initial() : initial;
      return [state[i], (next) => { state[i] = typeof next === "function" ? next(state[i]) : next; }];
    },
    useEffect(fn) {
      const key = "effect-" + effectCursor++;
      if (!(key in state)) { state[key] = 1; setTimeout(() => { try { fn(); } catch {} }, 0); }
    },
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
  };
  sandbox.factory(() => React).apply({
    get: () => undefined,
    slots: {
      inject(_name, fn) { return fn(); },
      register(spec, component) { components[spec.name] = component; return () => {}; },
    },
  });

  const props = { position: "composer", useProjection: () => ({ next: { provider: "workbuddy-lane-1" } }) };
  components["conversation.input.right"](props);
  await new Promise((resolve) => setTimeout(resolve, 120));
  cursor = 0;
  const inner = components["conversation.input.right"](props).type;
  cursor = 0;
  inner(props);
  await new Promise((resolve) => setTimeout(resolve, 60));
  cursor = 0;
  let tree = inner(props);
  const chip = nodesOf(tree).find((node) => node.props && node.props.className === "wbl-trigger");
  chip.props.onClick();
  cursor = 0;
  tree = inner(props);

  urls.length = 0;
  const refreshBtn = nodesOf(tree).find((node) => node.props && node.props.className === "wbl-head-btn");
  assert.ok(refreshBtn !== undefined, "the panel carries a 刷新 control");
  refreshBtn.props.onClick();
  assert.equal(urls.length, 1, "one re-read per press");
  assert.match(urls[0], /\?refresh=1$/, "the press must ask for a NEW round, got: " + urls[0]);
});

test("a balance on screen is never labelled 尚未读取, even with no host clock", async () => {
  /**
   * THE FOOTER MUST NOT CONTRADICT THE TABLE.
   *
   * An older host (or a lane document built before `diagnostics.measuredAtMs`
   * existed) reports numbers but no read time. Printing "尚未读取积分" above four
   * visible balances would be the same class of lie as the browser clock was — so
   * the fallback has to admit the time is unknown instead of claiming nothing was
   * read.
   */
  const source = readFileSync(new URL("../lib/client/index.js", import.meta.url), "utf8");
  const noClock = {
    lanes: [{
      id: "lane-1", provider: "workbuddy-lane-1", label: "WorkBuddy · 刘剑晓", region: "cn",
      wouldServe: "aaa",
      ranked: [{ accountId: "aaa", accountName: "刘剑晓", credits: 5194.4 }],
    }],
  };
  const sandbox = {
    window: { __ModuleLoader__: { load({ factory }) { sandbox.factory = factory; } } },
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, Object, Array, Error, String, JSON, Number, Date, Math, Set, Map, Intl,
    fetch: async () => ({ ok: true, json: async () => noClock }),
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);

  const state = {};
  let cursor = 0;
  let effectCursor = 0;
  const components = {};
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = typeof initial === "function" ? initial() : initial;
      return [state[i], (next) => { state[i] = typeof next === "function" ? next(state[i]) : next; }];
    },
    useEffect(fn) {
      const key = "effect-" + effectCursor++;
      if (!(key in state)) { state[key] = 1; setTimeout(() => { try { fn(); } catch {} }, 0); }
    },
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
  };
  sandbox.factory(() => React).apply({
    get: () => undefined,
    slots: {
      inject(_name, fn) { return fn(); },
      register(spec, component) { components[spec.name] = component; return () => {}; },
    },
  });

  const props = { position: "composer", useProjection: () => ({ next: { provider: "workbuddy-lane-1" } }) };
  components["conversation.input.right"](props);
  await new Promise((resolve) => setTimeout(resolve, 120));
  cursor = 0;
  const inner = components["conversation.input.right"](props).type;
  cursor = 0;
  inner(props);
  await new Promise((resolve) => setTimeout(resolve, 60));
  cursor = 0;
  let tree = inner(props);
  const chip = nodesOf(tree).find((node) => node.props && node.props.className === "wbl-trigger");
  chip.props.onClick();
  cursor = 0;
  const opened = textOf(inner(props));
  assert.match(opened, /5,194/, "the balance is on screen: " + opened);
  assert.equal(opened.includes("尚未读取积分"), false, "so it must not claim nothing was read: " + opened);
  assert.match(opened, /最近刷新 未知/, "the honest answer is that the time is unknown: " + opened);
});

test("a switch that says hidden but is not hidden says so", async () => {
  /**
   * THE REPORTED SYMPTOM. The checkbox was ticked, the card said it saved, and the
   * model picker still listed both groups. The card rendered the SAVED INTENTION and
   * never the upstream provider's actual state, so a failed write looked like a
   * working one.
   *
   * The host now reports `settings.upstreamProvider.regions` (what the upstream
   * really has). This pins that the card surfaces the disagreement instead of
   * quietly agreeing with itself.
   */
  const source = readFileSync(new URL("../lib/client/index.js", import.meta.url), "utf8");
  const src = source;
  assert.match(src, /settings\.upstreamProvider/, "the card must read the host's report");
  assert.match(src, /仍然是开启的/, "and name the regions that are still on");
  assert.match(src, /读不到原插件的设置项/, "and admit when it cannot tell at all");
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
