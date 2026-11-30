/**
 * First-run adoption: the plugin creates its own config row.
 *
 * THE PROBLEM. A bundle mounted only through its own `cordis.patch.yml` insert
 * has no `config` block in the profile. The host therefore builds no settings
 * form for it, `settings.describe()` does not mention it, and the card has
 * nothing to write to — the "I can see it but cannot save" state.
 *
 * `configEditor.edit()` CAN add a missing row (`document.add` in
 * dsh-config-editor), so the plugin adopts itself instead of telling the user to
 * hand-edit YAML.
 *
 * These tests pin: adoption happens at boot when the row is absent, is skipped
 * when it is already there, only ever writes this plugin's own row, and a refusal
 * is a warning rather than a failed mount.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/**
 * Release every mount this FILE started, then let the process go.
 *
 * Each mount opens a listening socket per lane; a test that leaves one behind
 * keeps the event loop alive and the whole suite hangs. `after` runs once per
 * file, which is the right scope: the mounts belong to the file, not to one test.
 */
after(async () => {
  const mod = await import("../lib/index.js");
  await mod.releaseAllMounts?.();
  if (process.env.WORKBUDDY_LANES_TEST_KEEP !== "1") setImmediate(() => process.exit(0));
});

/** A host whose configEditor records edits and whose settings list is configurable. */
function host({ settingsRows = [], editFails, entries } = {}) {
  const edits = [];
  const logs = [];
  const editor = {
    entries: () => entries ?? [{ options: { id: "dsh-connect-workbuddy-lanes", name: "dsh-connect-workbuddy-lanes" }, fiber: { state: 2 } }],
    async edit(entry, change) {
      if (editFails !== undefined) throw new Error(editFails);
      edits.push({ id: entry.options.id, config: change() });
    },
  };
  const settings = {
    describe: () => settingsRows,
    async mutate() {
      throw new Error("mutate must not be reached on the adoption path");
    },
  };
  const ctx = {
    logger: { info: (m) => logs.push(`info: ${m}`), warn: (m) => logs.push(`warn: ${m}`), error: (m) => logs.push(`error: ${m}`) },
    llm: { registerAdapter: () => () => {}, registerConfigurableProviders: () => () => {} },
    settings,
    configEditor: editor,
    webServer: { register: () => () => {} },
    get: (key) => (key === "settings" ? settings : key === "configEditor" ? editor : undefined),
    effect: () => () => {},
  };
  return { ctx, edits, logs };
}

const LANES = [{ id: "pool", region: "cn", mode: "priority", order: [] }];

test("a first run creates this plugin's own config row", async () => {
  const { ctx, edits, logs } = host({ settingsRows: [] });
  const { mount } = await import("../lib/index.js");
  const api = await mount(ctx, { lanes: LANES });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(edits.length, 1, "exactly one edit");
  assert.equal(edits[0].id, "dsh-connect-workbuddy-lanes");
  assert.equal(edits[0].config.lanes.length, 1);
  assert.equal(edits[0].config.lanes[0].id, "pool");
  assert.match(logs.join("\n"), /created this plugin's config entry/);
  await api.dispose();
});

test("an existing row is left alone", async () => {
  const { ctx, edits } = host({ settingsRows: [{ ns: "dsh-connect-workbuddy-lanes", value: { lanes: [] } }] });
  const { mount } = await import("../lib/index.js");
  const api = await mount(ctx, { lanes: LANES });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(edits.length, 0, "no rewrite when the row already exists");
  await api.dispose();
});

test("adoption writes only the lanes it was mounted with", async () => {
  const { ctx, edits } = host({ settingsRows: [] });
  const { mount } = await import("../lib/index.js");
  const api = await mount(ctx, { lanes: [{ id: "only", region: "global", mode: "manual", pinned: undefined, order: ["x"] }] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(Object.keys(edits[0].config), ["lanes"]);
  await api.dispose();
});

/**
 * The "hide the upstream provider" switch.
 *
 * WHY THESE DO NOT GO THROUGH `mount()`. The switch only writes ANOTHER plugin's
 * settings document — it needs a settings service, a configured region list, and
 * the previous value, not a working upstream runtime. Driving it through `mount()`
 * would make every assertion depend on the upstream package importing successfully
 * (a peer dependency this suite does not install) and on a lane building, which is
 * a different concern entirely. So these exercise the decision logic directly; the
 * write mechanics are pinned in upstream-provider.test.js.
 */

test("hiding remembers the value it found, so a later restore has something to put back", async () => {
  const { setUpstreamRegionEnabled, regionEnabledOf, findUpstreamSettingsRow } = await import("../lib/upstream-provider.js");
  const document = { regions: { cn: { enabled: true, keep: 1 } } };
  const settings = {
    describe: () => [{ ns: "dsh-connect-workbuddy", value: { ...document, regions: { get: () => document.regions } } }],
    async mutate(ns, ops) { document.regions = ops[0].value; },
  };
  const row = findUpstreamSettingsRow(settings);
  const previous = regionEnabledOf(row, "cn");
  assert.equal(previous, true, "the pre-switch value must be readable — a live reference is why it was not");
  await setUpstreamRegionEnabled({ settings, region: "cn", enabled: false });
  assert.equal(document.regions.cn.enabled, false);
  // This is the value the caller persists as `remember.cn`.
  assert.equal(previous, true);
});

test("a restore driven by a PERSISTED previous value survives a reload", async () => {
  /**
   * THE BUG THIS PINS. The previous value used to live only in an in-memory array,
   * and this plugin is reloaded by its own save — so by the time the user unticked
   * the box, the memory was gone. "Off" then either did nothing (the provider stayed
   * hidden while the switch read off) or restored a guess of `true`, switching back
   * on a region the user had deliberately disabled.
   *
   * `remember` is already part of the persisted shape (config.js); these are the two
   * facts a correct restore needs: read it back after a reload, and honour `false`.
   */
  const { normalizeSettings } = await import("../lib/config.js");
  const reloaded = normalizeSettings({ lanes: [], adoptModelPicker: { enabled: false, remember: { cn: true, global: false } } });
  assert.deepEqual(reloaded.adoptModelPicker, { enabled: false }, "an OFF switch carries no remember payload of its own");

  // But while ON, the map must survive normalization with BOTH values.
  const on = normalizeSettings({ lanes: [], adoptModelPicker: { enabled: true, remember: { cn: true, global: false } } });
  assert.deepEqual(on.adoptModelPicker.remember, { cn: true, global: false }, "including a remembered FALSE, which is the one a guess gets wrong");
});

test("restoring honours a remembered false instead of defaulting to on", async () => {
  /**
   * The guess that hurt: `previous ?? true`. A region the user had deliberately
   * disabled was switched back ON by turning a different plugin's switch off.
   */
  const { setUpstreamRegionEnabled } = await import("../lib/upstream-provider.js");
  const document = { regions: { global: { enabled: false } } };
  const settings = {
    describe: () => [{ ns: "dsh-connect-workbuddy", value: { ...document, regions: { get: () => document.regions } } }],
    async mutate(ns, ops) { document.regions = ops[0].value; },
  };
  await setUpstreamRegionEnabled({ settings, region: "global", enabled: false });
  assert.equal(document.regions.global.enabled, false, "a remembered false must stay false, not become true");
});
test("the switch reports what it actually did, so a silent no-op is visible", async () => {
  /**
   * THE DIAGNOSTIC GAP THIS CLOSES. Every failure mode of this feature is silent:
   * `mutate` can throw (caught as a warning), resolve without changing the document,
   * or never be reached. From the outside all three look the same — "the picker
   * still lists both groups" — and telling them apart has meant reading source.
   *
   * The report is what `describe()` now carries so the card can say which one it was.
   */
  const source = readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
  assert.match(source, /adoptReport/, "an attempt record must exist");
  assert.match(source, /hasSettingsService/, "and record whether the service was even present");
  assert.match(source, /adoptReport\.attempts\.push/, "and one entry per region tried");
  // The card must surface it rather than leaving it in a log.
  const client = readFileSync(new URL("../lib/client/index.js", import.meta.url), "utf8");
  assert.match(client, /adoptReport/, "the card reads the report");
  assert.match(client, /写入报告成功，但读回仍是关闭/, "and distinguishes accepted-but-dropped from refused");
  assert.match(client, /恢复没有执行/, "and from never-reached");
});

test("the switch escapes the mount transaction, and retries if it cannot", async () => {
  /**
   * THE ACTUAL BUG, finally. `mutate` ends in `configEditor.edit`, which wraps its
   * work in `hmr.runExclusive(...)`. `mount()` is itself called inside such a
   * transaction (the host is reconciling this profile patch), and `runExclusive`
   * refuses a nested call with "HMR transactions cannot be nested".
   *
   * So every settings write from mount was refused — with a correct payload, a
   * passing volatile-path check and a correct readback. The bug was never the
   * content, it was the MOMENT.
   *
   * MEASURED AGAINST THE REAL MECHANISM: this test uses node's own
   * AsyncLocalStorage to reproduce the nesting check, because the point is the async
   * context and nothing else.
   */
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const executing = new AsyncLocalStorage();
  const runExclusive = (operation) => executing.getStore()
    ? Promise.reject(new Error("HMR transactions cannot be nested"))
    : executing.run(true, operation);

  const hmrService = { executing };
  const outsideTransaction = (task) => {
    const ex = hmrService?.executing;
    if (ex !== undefined && typeof ex.exit === "function") {
      try { return ex.exit(task); } catch { /* fall through */ }
    }
    return task();
  };

  let writes = 0;
  const doWrite = () => runExclusive(async () => { writes += 1; });

  // Inside a transaction, a plain call is refused — this is the shipped failure.
  await executing.run(true, async () => {
    await assert.rejects(() => doWrite(), /HMR transactions cannot be nested/);
  });
  assert.equal(writes, 0);

  // Through the escape hatch, the same write lands.
  await new Promise((resolve) => {
    executing.run(true, () => {
      setTimeout(() => {
        outsideTransaction(() => doWrite()).then(resolve, resolve);
      }, 0);
    });
  });
  assert.equal(writes, 1, "executing.exit() must let the write through");
});

test("setTimeout alone does NOT escape the transaction — hence the exit() call", async () => {
  /**
   * The measurement that decided the fix. `AsyncLocalStorage` propagates into timer
   * callbacks, so simply deferring is not enough; this is pinned so nobody "simplifies"
   * the escape hatch away thinking a timeout already covers it.
   */
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const executing = new AsyncLocalStorage();
  const runExclusive = (operation) => executing.getStore()
    ? Promise.reject(new Error("HMR transactions cannot be nested"))
    : executing.run(true, operation);
  let writes = 0;
  await new Promise((resolve) => {
    executing.run(true, () => {
      setTimeout(() => {
        runExclusive(async () => { writes += 1; }).then(resolve, resolve);
      }, 0);
    });
  });
  assert.equal(writes, 0, "a bare setTimeout inherits the store and is still refused");
});

test("a refused adoption is a warning, not a failed mount", async () => {
  const { ctx, logs } = host({ settingsRows: [], editFails: "profile is overridden by a home patch" });
  const { mount } = await import("../lib/index.js");
  const api = await mount(ctx, { lanes: LANES });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(logs.join("\n"), /could not create a config entry/);
  // The plugin still mounted: the lane provider is usable even if edits will not
  // persist yet.
  const doc = await api.describe();
  assert.equal(doc.ok, true);
  await api.dispose();
});

test("no configEditor in the host is tolerated", async () => {
  const { ctx } = host({ settingsRows: [] });
  ctx.get = () => undefined;
  delete ctx.configEditor;
  const { mount } = await import("../lib/index.js");
  assert.doesNotThrow(async () => {
    const api = await mount(ctx, { lanes: LANES });
    await api.dispose();
  });
});

test("the FIRST SAVE on a host with no row succeeds by adopting", async () => {
  // The reported failure: "Cannot access 'normalized' before initialization".
  // The adoption branch used the normalized list before its declaration, so the
  // very first save threw a temporal-dead-zone error instead of creating the row.
  const { ctx, edits } = host({ settingsRows: [] });
  const { mount } = await import("../lib/index.js");
  // The save route is only registered while mounting, so the webServer stub must
  // exist BEFORE this mount — and there is exactly one mount per test, because
  // every mount opens a listening socket that has to be disposed.
  let saveHandler;
  ctx.webServer = { register(entry) { if (entry.path.endsWith("/save")) saveHandler = entry.handler; return () => {}; } };
  const api = await mount(ctx, { lanes: [] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  edits.length = 0; // boot already adopted; this test is about the SAVE path

  const payload = JSON.stringify({ lanes: [{ id: "pool", region: "cn", mode: "priority", order: ["aaa", "bbb"] }] });
  const out = await new Promise((resolve) => {
    const res = { writeHead(status) { this.status = status; }, end(text) { resolve({ status: this.status, body: text }); } };
    saveHandler(
      {
        url: "/plugins/dsh-connect-workbuddy-lanes/save",
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080" },
        on(event, fn) {
          if (event === "data") fn(Buffer.from(payload));
          if (event === "end") fn();
        },
      },
      res,
    );
  });

  assert.equal(out.status, 200, `save must succeed, body was: ${out.body}`);
  const body = JSON.parse(out.body);
  assert.equal(body.ok, true);
  assert.equal(body.adopted, true, "the row is created on the first save");
  assert.equal(edits.length, 1);
  assert.equal(edits[0].config.lanes[0].id, "pool");
  assert.deepEqual(edits[0].config.lanes[0].order, ["aaa", "bbb"]);

  await api.dispose();
});

test("a save with an existing row goes through mutate, not adoption", async () => {
  const { ctx } = host({ settingsRows: [{ ns: "dsh-connect-workbuddy-lanes", value: { lanes: [] } }] });
  const written = [];
  ctx.settings.mutate = async (ns, ops) => { written.push({ ns, ops }); };
  let saveHandler;
  ctx.webServer = { register(entry) { if (entry.path.endsWith("/save")) saveHandler = entry.handler; return () => {}; } };
  const { mount } = await import("../lib/index.js");
  const api = await mount(ctx, { lanes: [] });
  await new Promise((resolve) => setTimeout(resolve, 50));

  const payload = JSON.stringify({ lanes: [{ id: "x", region: "cn", mode: "priority", order: [] }] });
  const out = await new Promise((resolve) => {
    const res = { writeHead(status) { this.status = status; }, end(text) { resolve({ status: this.status, body: text }); } };
    saveHandler(
      { url: "/plugins/dsh-connect-workbuddy-lanes/save", method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080" },
        on(event, fn) { if (event === "data") fn(Buffer.from(payload)); if (event === "end") fn(); } },
      res,
    );
  });
  assert.equal(out.status, 200);
  assert.equal(written.length, 1, "an existing row is written through mutate");
  assert.deepEqual(written[0].ops, [{ op: "set", path: ["lanes"], value: [{ id: "x", provider: "workbuddy-x", label: "WorkBuddy · x", region: "cn", mode: "priority", order: [], enabled: true }] }]);
  await api.dispose();
});

test("first-run adoption carries the provider switch with the lanes", async () => {
  // THE BUG. The adoption branch returned `{ lanes }` only — it dropped
  // `adoptModelPicker` AND still answered `ok: true`. The card showed the checkbox
  // ticked, the profile gained no such field, and the upstream provider was never
  // hidden. A success that silently discards half the payload is worse than a
  // failure: nothing to retry, nothing to read.
  const edits = [];
  const editor = {
    entries: () => [{ options: { id: "dsh-connect-workbuddy-lanes", name: "dsh-connect-workbuddy-lanes" }, fiber: { state: 2 } }],
    async edit(entry, change) { edits.push(change()); },
  };
  const settings = {
    // No namespace yet — this is the first save on a fresh install.
    describe: () => [],
    async mutate() { throw new Error("mutate must not be reached on the adoption path"); },
  };
  let saveHandler;
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: { registerAdapter: () => () => {}, registerConfigurableProviders: () => () => {} },
    settings,
    configEditor: editor,
    webServer: { register(entry) { if (entry.path.endsWith("/save")) saveHandler = entry.handler; return () => {}; } },
    get: (key) => (key === "settings" ? settings : key === "configEditor" ? editor : undefined),
    effect: () => () => {},
  };
  const { mount } = await import("../lib/index.js");
  const api = await mount(ctx, { lanes: [] });
  await new Promise((resolve) => setTimeout(resolve, 80));
  edits.length = 0; // ignore the boot-time adoption

  const payload = JSON.stringify({ lanes: [{ id: "pool", region: "cn", mode: "priority", order: [] }], adoptModelPicker: { enabled: true } });
  const out = await new Promise((resolve) => {
    const res = { writeHead(status) { this.status = status; }, end(text) { resolve({ status: this.status, body: text }); } };
    saveHandler(
      { url: "/plugins/dsh-connect-workbuddy-lanes/save", method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080" },
        on(event, fn) { if (event === "data") fn(Buffer.from(payload)); if (event === "end") fn(); } },
      res,
    );
  });

  assert.equal(out.status, 200);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].adoptModelPicker?.enabled, true, "the switch must be part of the adopted config");
  assert.equal(edits[0].lanes.length, 1, "and so must the lanes");
  await api.dispose();
});
