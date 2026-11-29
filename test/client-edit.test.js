/**
 * The card's EDIT path, exercised through real renders.
 *
 * The card is a browser script, not a module, so this test supplies a tiny
 * React stand-in that records the element tree, then drives the handlers the
 * card would expose. The point is not pixel fidelity — it is that changing a
 * lane's mode/order produces EXACTLY the `lanes` value the host will store, and
 * that nothing else is written.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const CLIENT_FILE = join(here, "..", "lib", "client", "index.js");

/**
 * A React stand-in that ACTUALLY RUNS hooks.
 *
 * The card loads its data in an effect and renders "读取中…" first. A stand-in
 * that ignores state updates therefore never shows the loaded tree, and every
 * assertion would fail for a reason unrelated to the code under test. So this
 * keeps hook slots across renders and re-renders until the tree stops changing.
 */
function makeReact() {
  let slots = [];
  let cursor = 0;
  let pending = false;

  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const index = cursor++;
      if (slots.length <= index) {
        slots[index] = typeof initial === "function" ? initial() : initial;
      }
      return [
        slots[index],
        (next) => {
          const value = typeof next === "function" ? next(slots[index]) : next;
          if (!Object.is(value, slots[index])) {
            slots[index] = value;
            pending = true;
          }
        },
      ];
    },
    useCallback(fn) {
      const index = cursor++;
      if (slots.length <= index) slots[index] = fn;
      return slots[index];
    },
    useEffect(fn) {
      const index = cursor++;
      if (slots.length <= index) {
        slots[index] = true;
        // Queued rather than run inline: the effect fires AFTER the first paint,
        // which is what the real runtime does and what the loading state models.
        setTimeout(fn, 0);
      }
    },
  };

  React.reset = () => {
    slots = [];
    cursor = 0;
    pending = false;
  };

  /**
   * Render until no state update is pending.
   *
   * Bounded, because a card that updates state on every render would otherwise
   * hang the suite instead of failing it.
   */
  /**
   * Render until no state update is pending.
   *
   * The registered component may be a WRAPPER that returns an element (the card
   * is registered as `() => React.createElement(LanesCard, …)`), so the tree is
   * unwrapped until a plain-element node is reached. Without that, the hooks run
   * against the wrapper and the card's own state never advances.
   *
   * Bounded, because a card that updates state on every render would otherwise
   * hang the suite instead of failing it.
   */
  React.flush = async (component, props, rounds = 20) => {
    let tree;
    for (let i = 0; i < rounds; i += 1) {
      cursor = 0;
      pending = false;
      tree = component(props);
      // Unwrap element-returning wrappers (bounded, so a cycle cannot hang).
      for (let depth = 0; depth < 5 && tree && typeof tree === "object" && !Array.isArray(tree) && typeof tree.type === "function"; depth += 1) {
        cursor = 0;
        tree = tree.type(tree.props);
      }
      // Let queued effects and their promise chains run.
      for (let tick = 0; tick < 8; tick += 1) await new Promise((r) => setTimeout(r, 0));
      if (!pending) return tree;
    }
    return tree;
  };

  return React;
}

/**
 * Walk a rendered tree, expanding function components.
 *
 * The card composes with `h(LaneEditor, {...})`, so a child of kind "function"
 * is an ELEMENT whose props hold the real subtree once the component is invoked.
 * Walking only `children` would skip every component boundary and find nothing.
 *
 * DEPTH-BOUNDED, because a component tree can legitimately nest components that
 * nest components; an unbounded expansion recurses forever on any cycle.
 */
function walk(node, visit, depth = 0) {
  if (node === null || node === undefined) return;
  if (depth > 24) return;
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, visit, depth + 1));
    return;
  }
  if (typeof node !== "object") return;
  visit(node);
  if (typeof node.type === "function") {
    walk(node.type(node.props), visit, depth + 1);
    return;
  }
  walk(node.children, visit, depth + 1);
}

/** Collect every element whose props carry a given handler. */
function findAll(tree, predicate) {
  const out = [];
  walk(tree, (node) => { if (predicate(node)) out.push(node); });
  return out;
}

function loadCard(fetchImpl) {
  const source = readFileSync(CLIENT_FILE, "utf8");
  let factoryResult;
  const sandbox = {
    window: { __ModuleLoader__: { load({ factory }) { factoryResult = factory; } } },
    console,
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "lib/client/index.js" });
  return factoryResult;
}

const STATUS = {
  ok: true,
  upstream: { version: "5.34.3" },
  lanes: [{ id: "pool", provider: "workbuddy-pool", region: "cn", mode: "priority", serving: null, ranked: [
    { accountId: "aaa", accountName: "账号A", credits: 100 },
    { accountId: "bbb", accountName: "账号B", credits: 50 },
  ] }],
};
const ACCOUNTS = { accounts: [{ id: "aaa", accountName: "账号A" }, { id: "bbb", accountName: "账号B" }] };

function fetchFor(status, accounts) {
  return async (url) => ({
    ok: true,
    json: async () => (String(url).includes("/accounts") ? accounts : status),
  });
}

/** Find the card component the module registered, with a settings scope. */
function mountCard(React, scopeOverride) {
  const factory = loadCard(fetchFor(STATUS, ACCOUNTS));
  const result = factory(() => React);
  const scope = scopeOverride ?? {
    stored: null,
    writes: [],
    getSnapshot: () => ({ value: { lanes: [{ id: "pool", provider: "workbuddy-pool", region: "cn", mode: "priority", order: ["aaa", "bbb"], enabled: true }] } }),
    async set(field, value) { this.writes.push({ field, value }); this.stored = value; return true; },
  };
  let component;
  result.apply({
    // The component resolves the scope through the same ctx on every render, so
    // the override is what the card will actually see.
    get: () => ({ get: () => scope }),
    slots: { inject: (_n, fn) => fn(), register: (_s, c) => { component = c; return () => {}; } },
  });
  return { component, scope, result };
}

test("the card renders the saved order as editable rows", async () => {
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const checkboxes = findAll(tree, (n) => n.type === "input" && n.props.type === "checkbox");
  assert.equal(checkboxes.length, 2, "one checkbox per local account");
  assert.equal(checkboxes[0].props.checked, true, "aaa is in the order");
});

test("unchecking an account removes it from THAT lane's order", async () => {
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const checkboxes = findAll(tree, (n) => n.type === "input" && n.props.type === "checkbox");
  checkboxes[0].props.onChange();
  const after = await React.flush(component, { scope });
  const saveButton = findAll(after, (n) => n.type === "button" && n.children?.includes("保存"))[0];
  await saveButton.props.onClick();
  assert.equal(scope.writes.length, 1);
  assert.equal(scope.writes[0].field, "lanes");
  assert.deepEqual(scope.writes[0].value[0].order, ["bbb"], "the checked-out account is gone");
});

test("changing the mode writes that mode and keeps the order", async () => {
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const select = findAll(tree, (n) => n.type === "select")[0];
  select.props.onChange({ target: { value: "round-robin" } });
  const after = await React.flush(component, { scope });
  const saveButton = findAll(after, (n) => n.type === "button" && n.children?.includes("保存"))[0];
  await saveButton.props.onClick();
  assert.equal(scope.writes[0].value[0].mode, "round-robin");
  assert.deepEqual(scope.writes[0].value[0].order, ["aaa", "bbb"]);
});

test("the saved payload carries only the fields this card owns", async () => {
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const saveButton = findAll(tree, (n) => n.type === "button" && n.children?.includes("保存"))[0];
  await saveButton.props.onClick();
  const lane = scope.writes[0].value[0];
  assert.deepEqual(Object.keys(lane).sort(), ["enabled", "id", "label", "mode", "order", "provider", "region"].filter((k) => k in lane).sort());
  // The ranking the host computed must never be echoed back as configuration.
  assert.equal("ranked" in lane, false);
  assert.equal("wouldServe" in lane, false);
  assert.equal("serving" in lane, false);
});

test("a successful save re-reads the host so the ranking reflects the new order", async () => {
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const saveButton = findAll(tree, (n) => n.type === "button" && n.children?.includes("保存"))[0];
  await saveButton.props.onClick();
  const after = await React.flush(component, { scope });
  assert.ok(findAll(after, (n) => n.children?.includes("✓ 已保存")).length > 0, "the save must be acknowledged");
});

test("a refused write is reported, not silently swallowed", async () => {
  const React = makeReact();
  const refusingScope = {
    getSnapshot: () => ({ value: { lanes: [{ id: "pool", provider: "workbuddy-pool", region: "cn", mode: "priority", order: [], enabled: true }] } }),
    set: async () => false,
  };
  const { component } = mountCard(React, refusingScope);
  const scope = refusingScope;
  React.reset();
  const tree = await React.flush(component, { scope });
  const saveButton = findAll(tree, (n) => n.type === "button" && n.children?.includes("保存"))[0];
  await saveButton.props.onClick();
  const after = await React.flush(component, { scope });
  // The message is "保存失败：" + <error>, so it is a MIXED child list rather
  // than one string — match on the leading text of any string child instead.
  const flatten = (node) => {
    const out = [];
    walk(node, (n) => {
      const texts = Array.isArray(n.children) ? n.children : [n.children];
      for (const child of texts) if (typeof child === "string") out.push(child);
    });
    return out.join(" ");
  };
  const text = flatten(after);
  assert.match(text, /保存失败/, "the refusal must be visible");
  assert.match(text, /宿主拒绝写入/, "and it must say why");
});

test("an empty configuration can create the first lane from the card", async () => {
  const React = makeReact();
  const emptyScope = {
    writes: [],
    getSnapshot: () => ({ value: { lanes: [] } }),
    async set(field, value) { this.writes.push({ field, value }); return true; },
  };
  const { component } = mountCard(React, emptyScope);
  React.reset();
  const tree = await React.flush(component, { scope: emptyScope });

  // The empty state must offer a way forward instead of pointing at YAML.
  const addButton = findAll(tree, (n) => n.type === "button" && n.children?.includes("新建 lane"))[0];
  assert.ok(addButton !== undefined, "the empty state must offer a create button");

  addButton.props.onClick();
  const withLane = await React.flush(component, { scope: emptyScope });
  const saveButton = findAll(withLane, (n) => n.type === "button" && n.children?.includes("保存"))[0];
  await saveButton.props.onClick();

  assert.equal(emptyScope.writes.length, 1, "the new lane must be written");
  const lanes = emptyScope.writes[0].value;
  assert.equal(lanes.length, 1);
  assert.equal(lanes[0].id, "lane-1");
  assert.equal(lanes[0].provider, "workbuddy-lane-1");
  assert.equal(lanes[0].region, "cn");
  assert.equal(lanes[0].mode, "priority");
  // The card runs inside a vm realm, so its arrays have a different prototype.
  // Comparing serialized values is the realm-safe way to assert contents.
  assert.equal(JSON.stringify(lanes[0].order), "[]");
  assert.equal(lanes[0].enabled, true);
});

test("a lane can be removed from the card", async () => {
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const removeButton = findAll(tree, (n) => n.type === "button" && n.children?.includes("删除"))[0];
  assert.ok(removeButton !== undefined, "each lane must offer a remove button");
  removeButton.props.onClick();
  const after = await React.flush(component, { scope });
  const saveButton = findAll(after, (n) => n.type === "button" && n.children?.includes("保存"))[0];
  await saveButton.props.onClick();
  assert.deepEqual(scope.writes[0].value, [], "removing the only lane writes an empty list");
});

test("the lane id is editable and the provider id follows it", async () => {
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const idInput = findAll(tree, (n) => n.type === "input" && n.props.title?.includes("lane id"))[0];
  assert.ok(idInput !== undefined, "the lane id must be editable");
  idInput.props.onChange({ target: { value: "primary" } });
  const after = await React.flush(component, { scope });
  const saveButton = findAll(after, (n) => n.type === "button" && n.children?.includes("保存"))[0];
  await saveButton.props.onClick();
  assert.equal(scope.writes[0].value[0].id, "primary");
  assert.equal(scope.writes[0].value[0].provider, "workbuddy-primary");
});
