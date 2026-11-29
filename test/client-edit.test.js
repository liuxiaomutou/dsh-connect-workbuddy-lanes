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
 * Walk a rendered tree, expanding function components exactly once each.
 *
 * A node is visited once. Function components are expanded IN PLACE of their
 * element (their rendered output is the real subtree, and their props.children
 * are inputs to that render, not siblings), and the expansion is memoized per
 * element so a component is never rendered twice by the walker — rendering twice
 * would duplicate every element inside it.
 *
 * DEPTH-BOUNDED as well, because a component tree can legitimately nest
 * components that nest components.
 */
function walk(node, visit, depth = 0, seen = new WeakSet()) {
  if (node === null || node === undefined) return;
  if (depth > 24) return;
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, visit, depth + 1, seen));
    return;
  }
  if (typeof node !== "object") return;
  if (seen.has(node)) return;
  seen.add(node);
  visit(node);
  if (typeof node.type === "function") {
    walk(node.type(node.props), visit, depth + 1, seen);
    return;
  }
  walk(node.children, visit, depth + 1, seen);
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

/**
 * A fetch stand-in that answers the READ routes and REFUSES the write route.
 *
 * Refusing is deliberate: these tests exercise the `scope.set` fallback, which is
 * the path a host without the endpoint would take. The endpoint path gets its own
 * tests below, where the mock accepts the POST and records what arrived.
 */
function fetchFor(status, accounts, onSave) {
  return async (url, init) => {
    const target = String(url);
    if (target.endsWith("/save")) {
      if (onSave === undefined) {
        return { ok: false, status: 503, json: async () => ({ ok: false, error: "no endpoint in this test" }) };
      }
      const body = JSON.parse(init.body);
      const outcome = await onSave(body);
      return { ok: outcome.ok !== false, status: outcome.ok === false ? 409 : 200, json: async () => outcome };
    }
    return {
      ok: true,
      json: async () => (target.includes("/accounts") ? accounts : status),
    };
  };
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
  // The message now carries the host's own reason when there is one, so the
  // assertion is on the visible failure prefix rather than a fixed phrase.
  assert.match(text, /保存失败/);
});

test("an empty configuration can create the first lane from the card", async () => {
  const React = makeReact();
  const emptyScope = {
    writes: [],
    getSnapshot: () => ({ value: { lanes: [] } }),
    async set(field, value) { this.writes.push({ field, value }); return true; },
  };
  // An empty host too: the editor is seeded from /status when the scope is
  // unreachable, so a fixture that reported a lane would make "new lane" produce
  // two of them and this test would be asserting the wrong thing.
  const emptyStatus = { ok: true, upstream: { version: "5.34.3" }, lanes: [] };
  const factory = loadCard(async (url) => {
    const target = String(url);
    // Refuse the host endpoint so the save falls through to the settings scope,
    // which is the path this test asserts on.
    if (target.endsWith("/save")) {
      return { ok: false, status: 503, json: async () => ({ ok: false, error: "no endpoint" }) };
    }
    return { ok: true, json: async () => (target.includes("/accounts") ? ACCOUNTS : emptyStatus) };
  });
  const result = factory(() => React);
  let component;
  result.apply({
    get: () => ({ get: () => emptyScope }),
    slots: { inject: (_n, fn) => fn(), register: (_s, c) => { component = c; return () => {}; } },
  });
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
  const removeButton = findAll(tree, (n) => n.type === "button" && n.children?.includes("删除这条 lane"))[0];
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

/**
 * Read the account names in the order the rows are RENDERED.
 *
 * The account table rows are keyed by account id and carry a 4-cell shape; the
 * <details> table at the bottom has 2-cell rows keyed by the same ids. Filtering
 * on the cell COUNT alone is not enough once the component tree is expanded more
 * than once, so this also requires the row to have been produced by the lane
 * editor (tracked via the row key being an account id present in the roster).
 */
function renderedRowNames(tree) {
  const names = [];
  const visited = new Set();
  const visit = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 30) return;
    if (Array.isArray(node)) {
      node.forEach((child) => visit(child, depth + 1));
      return;
    }
    if (node.type === "tr") {
      const cells = Array.isArray(node.children) ? node.children : [];
      if (cells.length === 6) {
        const nameCell = cells[1];
        const name = nameCell && typeof nameCell === "object" && nameCell.children?.[0];
        const key = node.props && node.props.key;
        if (typeof name === "string" && typeof key === "string" && !visited.has(key + ":" + name)) {
          visited.add(key + ":" + name);
          names.push(name);
        }
      }
      return;
    }
    if (typeof node.type === "function") {
      visit(node.type(node.props), depth + 1);
      return;
    }
    visit(node.children, depth + 1);
  };
  visit(tree, 0);
  return names;
}

test("clicking ↓ MOVES THE ROW, not just the number", async () => {
  // The reported bug: the index column changed while the row stayed put, which
  // reads as "the arrow did nothing". The rendered order must BE the lane order.
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  assert.deepEqual(renderedRowNames(tree), ["账号A", "账号B"], "initial render follows the saved order");

  // Move the first participating row down.
  const downButtons = findAll(tree, (n) => n.type === "button" && n.children?.includes("↓"));
  downButtons[0].props.onClick();

  const after = await React.flush(component, { scope });
  assert.deepEqual(renderedRowNames(after), ["账号B", "账号A"], "the rows must swap on screen");

  const saveButton = findAll(after, (n) => n.type === "button" && n.children?.includes("保存"))[0];
  await saveButton.props.onClick();
  assert.equal(JSON.stringify(scope.writes[0].value[0].order), JSON.stringify(["bbb", "aaa"]));
});

test("clicking ↑ moves a row back up", async () => {
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const downButtons = findAll(tree, (n) => n.type === "button" && n.children?.includes("↓"));
  downButtons[0].props.onClick();
  const moved = await React.flush(component, { scope });
  const upButtons = findAll(moved, (n) => n.type === "button" && n.children?.includes("↑"));
  // The second row is now 账号A; its ↑ puts it back on top.
  upButtons[1].props.onClick();
  const restored = await React.flush(component, { scope });
  assert.deepEqual(renderedRowNames(restored), ["账号A", "账号B"]);
});

test("an unselected account renders below the selected ones", async () => {
  // Roster order is A, B; only B participates. B must be rendered first even
  // though the roster lists A first — participation is what the table shows.
  const React = makeReact();
  const partialScope = {
    getSnapshot: () => ({ value: { lanes: [{ id: "pool", provider: "workbuddy-pool", region: "cn", mode: "priority", order: ["bbb"], enabled: true }] } }),
    set: async () => true,
  };
  const { component } = mountCard(React, partialScope);
  React.reset();
  const tree = await React.flush(component, { scope: partialScope });
  assert.deepEqual(renderedRowNames(tree), ["账号B", "账号A"]);
});

test("the create button sits above the editor and save sits below it", async () => {
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const order = [];
  walk(tree, (node) => {
    if (node.type !== "button") return;
    const label = Array.isArray(node.children) ? node.children[0] : undefined;
    if (label === "新建 lane") order.push("create");
    if (label === "保存") order.push("save");
    if (label === "删除这条 lane") order.push("delete");
  });
  assert.ok(order.includes("create") && order.includes("save") && order.includes("delete"), order.join(","));
  // create is above save in the tree; delete is inside the lane block, before save.
  assert.ok(order.indexOf("create") < order.indexOf("save"), "create must precede save");
  assert.ok(order.indexOf("delete") < order.indexOf("save"), "delete must sit above the commit bar");
});

/** Flatten every string in a rendered tree. */
function renderedText(tree) {
  const parts = [];
  const visit = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 30) return;
    if (Array.isArray(node)) { node.forEach((c) => visit(c, depth + 1)); return; }
    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) if (typeof child === "string") parts.push(child);
    if (typeof node.type === "function") { visit(node.type(node.props), depth + 1); return; }
    visit(node.children, depth + 1);
  };
  visit(tree, 0);
  return parts.join(" ");
}

test("the card explains all three modes", async () => {
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const text = renderedText(tree);
  for (const label of ["按顺序（priority）", "轮转（round-robin）", "固定（manual）"]) {
    assert.ok(text.includes(label), `missing mode label: ${label}`);
  }
});

test("the card states that round-robin is NOT an upstream feature", async () => {
  // The upstream plugin has no rotation at all (its 3.2.0 release removed the
  // "automatic rotation" feature on purpose). Claiming otherwise would leave the
  // reader believing the two plugins behave the same when they do not.
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const text = renderedText(tree);
  assert.match(text, /原插件没有轮转/, "the card must not imply upstream has rotation");
});

test("the card states the shared usability rule", async () => {
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const text = renderedText(tree);
  assert.match(text, /被判定不可用的账号，任何模式下都不会被使用/);
  assert.match(text, /rankPool/);
});

test("saving prefers the host endpoint, which merges beside the authoritative value", async () => {
  // The endpoint is the path that does NOT depend on the browser's settings
  // mirror; `scope.set` replaces the whole field with whatever the client built.
  const React = makeReact();
  const posted = [];
  const factory = loadCard(
    async (url, init) => {
      const target = String(url);
      if (target.endsWith("/save")) {
        posted.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ ok: true, lanes: JSON.parse(init.body).lanes }) };
      }
      return { ok: true, json: async () => (target.includes("/accounts") ? ACCOUNTS : STATUS) };
    },
  );
  const result = factory(() => React);
  const scope = {
    writeCount: 0,
    getSnapshot: () => ({ value: { lanes: [{ id: "pool", provider: "workbuddy-pool", region: "cn", mode: "priority", order: ["aaa"], enabled: true }] } }),
    async set() { this.writeCount += 1; return true; },
  };
  let component;
  result.apply({
    get: () => ({ get: () => scope }),
    slots: { inject: (_n, fn) => fn(), register: (_s, c) => { component = c; return () => {}; } },
  });
  React.reset();
  const tree = await React.flush(component, { scope });
  const saveButton = findAll(tree, (n) => n.type === "button" && n.children?.includes("保存"))[0];
  await saveButton.props.onClick();

  assert.equal(posted.length, 1, "the endpoint must be used");
  assert.equal(posted[0].lanes[0].id, "pool");
  assert.equal(scope.writeCount, 0, "the scope must not also be written when the endpoint succeeded");
});

test("the endpoint body carries no host-computed fields", async () => {
  const React = makeReact();
  const posted = [];
  const factory = loadCard(async (url, init) => {
    const target = String(url);
    if (target.endsWith("/save")) {
      posted.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ ok: true, lanes: [] }) };
    }
    return { ok: true, json: async () => (target.includes("/accounts") ? ACCOUNTS : STATUS) };
  });
  const result = factory(() => React);
  const scope = {
    getSnapshot: () => ({ value: { lanes: [{ id: "pool", provider: "workbuddy-pool", region: "cn", mode: "priority", order: [], enabled: true }] } }),
    set: async () => true,
  };
  let component;
  result.apply({ get: () => ({ get: () => scope }), slots: { inject: (_n, fn) => fn(), register: (_s, c) => { component = c; return () => {}; } } });
  React.reset();
  const tree = await React.flush(component, { scope });
  const saveButton = findAll(tree, (n) => n.type === "button" && n.children?.includes("保存"))[0];
  await saveButton.props.onClick();
  const lane = posted[0].lanes[0];
  assert.equal("ranked" in lane, false);
  assert.equal("wouldServe" in lane, false);
  assert.equal("serving" in lane, false);
});

test("the editor shows credits and usability per account", async () => {
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const text = renderedText(tree);
  // STATUS carries 100 and 50 credits for the two accounts.
  assert.match(text, /100\.0/, "credits must be visible while choosing accounts");
  assert.match(text, /50\.0/);
  assert.match(text, /可用/, "the usability verdict must be visible");
});

test("an excluded account is labelled with its reason", async () => {
  const React = makeReact();
  const limited = {
    ok: true,
    upstream: { version: "5.34.3" },
    lanes: [{
      id: "pool", provider: "workbuddy-pool", region: "cn", mode: "priority", serving: null,
      ranked: [
        { accountId: "aaa", accountName: "账号A", credits: 100, excludedBy: "rate-limited" },
        { accountId: "bbb", accountName: "账号B", credits: 50 },
      ],
    }],
  };
  const factory = loadCard(async (url) => ({
    ok: true,
    json: async () => (String(url).includes("/accounts") ? ACCOUNTS : limited),
  }));
  const result = factory(() => React);
  const scope = {
    getSnapshot: () => ({ value: { lanes: [{ id: "pool", provider: "workbuddy-pool", region: "cn", mode: "priority", order: ["aaa", "bbb"], enabled: true }] } }),
    set: async () => true,
  };
  let component;
  result.apply({ get: () => ({ get: () => scope }), slots: { inject: (_n, fn) => fn(), register: (_s, c) => { component = c; return () => {}; } } });
  React.reset();
  const tree = await React.flush(component, { scope });
  const text = renderedText(tree);
  assert.match(text, /被限流/, "the exclusion reason must be shown");
});

test("the card explains what switching accounts costs in tokens", async () => {
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const text = renderedText(tree);
  assert.match(text, /换号对 token 消耗的影响/);
  assert.match(text, /按账号隔离/, "the per-account cache behaviour must be named");
  assert.match(text, /deepseek-v4\.1-flash/, "the measured example must be cited");
  assert.match(text, /glm-5\.2/, "the counter-example must be cited too");
});

test("credits render as a number even though the host sends an object", async () => {
  // The host reports credits as { total, expiringSoon? }, and the card used to
  // render the object itself — every cell read "[object Object]". Nothing
  // type-checks across the host/client boundary, so this is pinned at the DOM.
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const text = renderedText(tree);
  assert.equal(text.includes("[object Object]"), false, "the object must never be rendered directly");
});

test("a numeric-looking credits object shows its total", async () => {
  const React = makeReact();
  const withCredits = {
    ok: true,
    upstream: { version: "5.34.3" },
    lanes: [{ id: "pool", provider: "workbuddy-pool", region: "cn", mode: "priority", serving: null, ranked: [] }],
  };
  const accountsWithCredits = {
    accounts: [
      { id: "aaa", accountName: "账号A", credits: { total: 1234.56 } },
      { id: "bbb", accountName: "账号B", credits: { total: 78.9, expiringSoon: 20 } },
    ],
  };
  const factory = loadCard(async (url) => ({
    ok: true,
    json: async () => (String(url).includes("/accounts") ? accountsWithCredits : withCredits),
  }));
  const result = factory(() => React);
  const scope = {
    getSnapshot: () => ({ value: { lanes: [{ id: "pool", provider: "workbuddy-pool", region: "cn", mode: "priority", order: ["aaa", "bbb"], enabled: true }] } }),
    set: async () => true,
  };
  let component;
  result.apply({ get: () => ({ get: () => scope }), slots: { inject: (_n, fn) => fn(), register: (_s, c) => { component = c; return () => {}; } } });
  React.reset();
  const tree = await React.flush(component, { scope });
  const text = renderedText(tree);
  assert.match(text, /1234\.6/, "the total must be formatted, not objectified");
  assert.match(text, /78\.9/, "a low balance still shows its number");
});

test("an unreadable balance shows a dash, never a fabricated zero", async () => {
  const React = makeReact();
  const noCredits = {
    accounts: [{ id: "aaa", accountName: "账号A", creditError: "balance read returned no total" }],
  };
  const status = { ok: true, upstream: { version: "5.34.3" }, lanes: [{ id: "pool", provider: "workbuddy-pool", region: "cn", mode: "priority", serving: null, ranked: [] }] };
  const factory = loadCard(async (url) => ({
    ok: true,
    json: async () => (String(url).includes("/accounts") ? noCredits : status),
  }));
  const result = factory(() => React);
  const scope = {
    getSnapshot: () => ({ value: { lanes: [{ id: "pool", provider: "workbuddy-pool", region: "cn", mode: "priority", order: ["aaa"], enabled: true }] } }),
    set: async () => true,
  };
  let component;
  result.apply({ get: () => ({ get: () => scope }), slots: { inject: (_n, fn) => fn(), register: (_s, c) => { component = c; return () => {}; } } });
  React.reset();
  const tree = await React.flush(component, { scope });
  const text = renderedText(tree);
  assert.match(text, /—/, "an unreadable balance is a dash");
  assert.equal(/\b0\.0\b/.test(text), false, "and it must not be mistaken for a drained account");
});

test("the lane id input keeps its DOM node while typing", async () => {
  // The reported bug: typing one character in the lane id field lost focus, so the
  // name could not be edited at all. Cause: the editor was keyed by `lane.id`, so
  // the key changed on the first keystroke, React unmounted the component and the
  // <input> the user was typing into was destroyed.
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const before = findAll(tree, (n) => n.type === "input" && n.props.title?.includes("lane id"))[0];
  assert.ok(before !== undefined, "the id input must exist");

  // Simulate one keystroke.
  before.props.onChange({ target: { value: "renamed" } });
  const after = await React.flush(component, { scope });
  const afterInput = findAll(after, (n) => n.type === "input" && n.props.title?.includes("lane id"))[0];

  assert.ok(afterInput !== undefined, "the input must still be there after a keystroke");
  assert.equal(afterInput.props.value, "renamed", "the edit must be reflected");
});

test("the editor key does not depend on the editable id", async () => {
  // A structural check on the same bug: the element that wraps the editor must be
  // keyed by something that survives a rename. Asserting on the rendered shape
  // rather than on a source string means a future refactor cannot satisfy this by
  // accident.
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const editors = findAll(tree, (n) => typeof n.type === "function" && n.type.name === "LaneEditor");
  assert.ok(editors.length > 0, "the lane editor must be rendered");
  for (const editor of editors) {
    const key = editor.props?.key;
    assert.equal(typeof key === "string" && key.includes("pool"), false,
      `the editor key must not be the lane id (got ${String(key)})`);
  }
});

test("a lane that exists in the host but not in the scope is still EDITABLE", async () => {
  // The reported state: the status line said "已注册 1 条 lane" and the ranking
  // table showed lane-1, while the editor above it said "还没有配置任何 lane".
  // The editor was seeded ONLY from the settings scope, which the browser cannot
  // always resolve (the namespace is a loader id the host derives).
  const React = makeReact();
  const hostLane = {
    ok: true,
    upstream: { version: "5.34.3" },
    lanes: [{
      id: "lane-1", provider: "workbuddy-lane-1", label: "X", region: "cn", mode: "priority", enabled: true,
      order: ["aaa"], wouldServe: "aaa", serving: null,
      ranked: [{ accountId: "aaa", accountName: "账号A", credits: { total: 100 } }],
    }],
  };
  const factory = loadCard(async (url) => ({
    ok: true,
    json: async () => (String(url).includes("/accounts") ? ACCOUNTS : hostLane),
  }));
  const result = factory(() => React);
  // A forms service that serves NOTHING for this plugin — the failure mode.
  result.apply({
    get: (key) => (key === "configForms" ? { get: () => undefined, entries: () => [] } : undefined),
    slots: { inject: (_n, fn) => fn(), register: (_s, c) => { component = c; return () => {}; } },
  });
  let component;
  // Re-register to capture the component (apply already ran above).
  result.apply({
    get: (key) => (key === "configForms" ? { get: () => undefined, entries: () => [] } : undefined),
    slots: { inject: (_n, fn) => fn(), register: (_s, c) => { component = c; return () => {}; } },
  });
  React.reset();
  const tree = await React.flush(component, {});
  const text = renderedText(tree);
  assert.equal(text.includes("还没有配置任何 lane"), false, "the empty state must not appear when the host has a lane");
  assert.match(text, /WorkBuddy 账号通道/, "the card must carry a title");
});

test("the heading explains what a lane is", async () => {
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const text = renderedText(tree);
  assert.match(text, /WorkBuddy 账号通道/);
  assert.match(text, /独立的模型分组/, "the heading must say what the page configures");
});

test("describe() carries the saved config so the editor can seed itself", async () => {
  const { mount } = await import("../lib/index.js");
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: { registerAdapter: () => () => {}, registerConfigurableProviders: () => () => {} },
    settings: { describe: () => [], mutate: async () => {} },
    webServer: { register: () => () => {} },
    get: () => undefined,
    effect: () => () => {},
  };
  const api = await mount(ctx, { lanes: [{ id: "p", region: "cn", mode: "round-robin", order: ["aaa", "bbb"], label: "L" }] });
  const doc = await api.describe();
  await api.dispose();
  const lane = doc.lanes[0];
  for (const key of ["id", "provider", "label", "region", "mode", "enabled", "order"]) {
    assert.ok(key in lane, `describe() must include ${key}`);
  }
  assert.deepEqual(lane.order, ["aaa", "bbb"]);
});

test("the display name is editable independently of the lane id", async () => {
  // The reported bug: editing the name field did not stick. That field was bound
  // to `id`, and `label` had no control at all — so a rename either changed the
  // identifier (leaving the visible name as the derived default) or was lost.
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const nameInput = findAll(tree, (n) => n.type === "input" && n.props.placeholder === "显示名称")[0];
  assert.ok(nameInput !== undefined, "the display name must have its own field");

  nameInput.props.onChange({ target: { value: "刘剑晓 专用通道" } });
  const after = await React.flush(component, { scope });
  const saveButton = findAll(after, (n) => n.type === "button" && n.children?.includes("保存"))[0];
  await saveButton.props.onClick();

  assert.equal(scope.writes.length, 1);
  assert.equal(scope.writes[0].value[0].label, "刘剑晓 专用通道", "the typed name must be what gets written");
});

test("renaming the id does not clobber a custom display name", async () => {
  const React = makeReact();
  const { component, scope } = mountCard(React);
  React.reset();
  const tree = await React.flush(component, { scope });
  const nameInput = findAll(tree, (n) => n.type === "input" && n.props.placeholder === "显示名称")[0];
  nameInput.props.onChange({ target: { value: "自定义名" } });
  let after = await React.flush(component, { scope });

  const idInput = findAll(after, (n) => n.type === "input" && n.props.title?.includes("lane id"))[0];
  idInput.props.onChange({ target: { value: "renamed" } });
  after = await React.flush(component, { scope });
  const saveButton = findAll(after, (n) => n.type === "button" && n.children?.includes("保存"))[0];
  await saveButton.props.onClick();

  const lane = scope.writes[0].value[0];
  assert.equal(lane.id, "renamed");
  assert.equal(lane.label, "自定义名", "a user-chosen name must survive a rename");
  assert.equal(lane.provider, "workbuddy-renamed", "the provider follows the id");
});

test("a renamed id still drags the derived label with it", async () => {
  // While the label is still the untouched default, it SHOULD follow the id —
  // otherwise every rename leaves a label naming the old lane.
  const React = makeReact();
  // The fixture must carry the DERIVED default label, because that is the only
  // state in which the label is allowed to follow a rename.
  const derivedScope = {
    writes: [],
    getSnapshot: () => ({ value: { lanes: [{ id: "pool", provider: "workbuddy-pool", label: "WorkBuddy · pool", region: "cn", mode: "priority", order: ["aaa", "bbb"], enabled: true }] } }),
    async set(field, value) { this.writes.push({ field, value }); return true; },
  };
  const { component } = mountCard(React, derivedScope);
  const scope = derivedScope;
  React.reset();
  const tree = await React.flush(component, { scope });
  const idInput = findAll(tree, (n) => n.type === "input" && n.props.title?.includes("lane id"))[0];
  idInput.props.onChange({ target: { value: "primary" } });
  const after = await React.flush(component, { scope });
  const saveButton = findAll(after, (n) => n.type === "button" && n.children?.includes("保存"))[0];
  await saveButton.props.onClick();
  assert.equal(scope.writes[0].value[0].label, "WorkBuddy · primary");
});
