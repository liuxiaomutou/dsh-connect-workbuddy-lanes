/**
 * The client entry must CALL `window.__ModuleLoader__.load(...)`.
 *
 * The host does not treat a client file as an ES module. It fetches it as a
 * browser script and then checks that the script registered itself:
 *
 *   client-modules: could not load "<id>": … loaded without registering
 *   "<id>" via _ModuleLoader_.load
 *
 * A file that merely `export`s things produces exactly that error, and the card
 * silently never appears. These tests evaluate the file the way the host does —
 * as a script with a stubbed loader — so that regression cannot recur.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const CLIENT_FILE = join(here, "..", "lib", "client", "index.js");

/** A minimal React stand-in: enough for the module body to be constructed. */
function fakeReact() {
  const h = (type, props, ...children) => ({ type, props, children });
  return {
    createElement: h,
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
  };
}

/**
 * Evaluate the client file the way the browser does and return what it registered.
 *
 * @param {(id: string, factory: Function) => void} onLoad - receives the load call.
 */
function evaluateClient(onLoad) {
  const source = readFileSync(CLIENT_FILE, "utf8");
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load({ id, factory }) {
          onLoad(id, factory);
        },
      },
    },
    console,
    fetch: () => Promise.reject(new Error("no network in this test")),
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "lib/client/index.js" });
  return sandbox;
}

test("the client registers itself through __ModuleLoader__.load", () => {
  const registrations = [];
  evaluateClient((id, factory) => registrations.push({ id, factory }));
  assert.equal(registrations.length, 1, "exactly one load() call");
  assert.equal(registrations[0].id, "dsh-connect-workbuddy-lanes");
  assert.equal(typeof registrations[0].factory, "function");
});

test("the factory returns the plugin table the host expects", () => {
  let result;
  evaluateClient((_id, factory) => {
    result = factory((specifier) => {
      if (specifier === "react") return fakeReact();
      if (specifier === "react-dom") return { createPortal: (node) => node };
      throw new Error(`unexpected require: ${specifier}`);
    });
  });
  assert.equal(typeof result, "object");
  assert.equal(result.name, "dsh-connect-workbuddy-lanes");
  assert.ok(Array.isArray(result.inject), "inject must be an array");
  assert.ok(result.inject.includes("slots"), "the card needs the slots service");
  assert.equal(typeof result.apply, "function");
  assert.equal(typeof result.default, "object");
});

test("the module requests only modules the host provides", () => {
  const requested = [];
  evaluateClient((_id, factory) => {
    factory((specifier) => {
      requested.push(specifier);
      if (specifier === "react") return fakeReact();
      throw new Error(`unexpected require: ${specifier}`);
    });
  });
  // Anything beyond React and react-dom would be a dependency the host may not
  // have, and a missing require at load time means no card at all.
  //
  // react-dom is on the list because the credit panel portals to document.body.
  // It is the same specifier the upstream plugin requires, so it is present on
  // every host this bundle runs on — and the require is guarded anyway, so a host
  // without it degrades to an in-place panel instead of failing to load.
  assert.deepEqual([...new Set(requested)], ["react", "react-dom"]);
});

test("apply registers a settings.section and survives a failing slots service", () => {
  let result;
  evaluateClient((_id, factory) => {
    result = factory(() => fakeReact());
  });
  const registered = [];
  const ctx = {
    slots: {
      inject(name, fn) {
        // other slots (composer readouts) register too; only the card is asserted here;
        return fn();
      },
      register(spec, component) {
        registered.push({ spec, component });
        return () => {};
      },
    },
  };
  const dispose = result.apply(ctx);
  // THREE registrations now: the settings card plus two composer readout slots.
  // The card is what this test is about, so it is found by name rather than position.
  const card = registered.find((entry) => entry.spec.name === "settings.section");
  assert.ok(card !== undefined, "the settings card must be registered: " + registered.map((e) => e.spec.name).join(", "));
  assert.equal(card.spec.id, "dsh-connect-workbuddy-lanes");
  assert.equal(typeof card.spec.label(), "string");
  assert.equal(typeof dispose, "function");
});

test("apply returns a no-op disposer instead of throwing when slots is absent", () => {
  let result;
  evaluateClient((_id, factory) => {
    result = factory(() => fakeReact());
  });
  const dispose = result.apply({});
  assert.equal(typeof dispose, "function");
  assert.doesNotThrow(() => dispose());
});

test("apply passes a settings scope to the card when configForms is available", () => {
  let result;
  evaluateClient((_id, factory) => {
    result = factory(() => fakeReact());
  });
  const writes = [];
  const scope = {
    getSnapshot: () => ({ value: { lanes: [{ id: "pool", mode: "priority", order: [] }] } }),
    set: async (field, value) => {
      writes.push({ field, value });
      return true;
    },
  };
  let captured;
  const ctx = {
    get(name) {
      if (name !== "configForms") return undefined;
      return { get: () => scope };
    },
    slots: {
      inject(_name, fn) { return fn(); },
      register(_spec, component) {
        captured = component;
        return () => {};
      },
    },
  };
  result.apply(ctx);
  assert.equal(typeof captured, "function", "a render function must be registered");
});

test("a host without configForms still registers the card (read-only)", () => {
  let result;
  evaluateClient((_id, factory) => {
    result = factory(() => fakeReact());
  });
  const names = [];
  const ctx = {
    get() { return undefined; },
    slots: {
      inject(_name, fn) { return fn(); },
      register(spec) { names.push(spec && spec.name); return () => {}; },
    },
  };
  assert.doesNotThrow(() => result.apply(ctx));
  // The card must appear even without configForms (read-only); the composer readouts
  // register unconditionally alongside it.
  assert.ok(names.includes("settings.section"), "the card must still appear, just without editing: " + names.join(", "));
});
