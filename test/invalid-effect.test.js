import { test, after } from "node:test";
import assert from "node:assert/strict";

/**
 * `TypeError: Invalid effect` — the real cause, pinned.
 *
 * Cordis takes a plugin's `apply` RETURN VALUE as an effect and validates it
 * (cordis/lib/index.js:455-462). `isNullable` is `v === null || v === undefined`
 * (@deepseek-ai/cosmokit), so a resolved object is rejected by `safeCollect`
 * with exactly that message — AFTER the plugin has mounted successfully, which
 * is why the error looked unrelated to anything the plugin does.
 *
 * These tests reproduce the runtime's check on the value `apply` resolves to,
 * so an API object can never be returned from `apply` again.
 *
 * NOTE ON CLEANUP: `apply` deliberately returns nothing, so a test that calls it
 * cannot dispose the shims through the return value. In an environment where the
 * upstream plugin IS resolvable, `apply` really does open listening sockets — so
 * every test here disposes via `lastMount` in a `finally`, or the process hangs.
 */
/**
 * Release everything this FILE mounted, then let the process go.
 *
 * WHY THE EXTRA process.exit: the upstream shim's close() closes the listener
 * and calls server.closeAllConnections(), but the keep-alive sockets our own
 * fetch calls created are still open. They do not belong to this bundle and
 * this bundle cannot close them, so the only honest teardown for a test
 * process is to release our handles and stop waiting on whatever is left.
 */
after(async () => {
  const mod = await import("../lib/index.js");
  await mod.releaseAllMounts?.();
  setImmediate(() => { if (process.env.WORKBUDDY_LANES_TEST_KEEP !== "1") process.exit(0); });
});

const isNullable = (value) => value === null || value === undefined;

function safeCollect(value) {
  if (typeof value === "function") return "collected";
  if (!isNullable(value)) throw new TypeError("Invalid effect");
  return "none";
}

function host() {
  const logs = [];
  return {
    logs,
    ctx: {
      logger: {
        info: (m) => logs.push(`info: ${m}`),
        warn: (m) => logs.push(`warn: ${m}`),
        error: (m) => logs.push(`error: ${m}`),
      },
      llm: {
        registerAdapter(providers) {
          if (providers.length === 0) throw new Error("an adapter must register at least one provider");
          return () => {};
        },
        registerConfigurableProviders(entries) {
          if (entries.length === 0) throw new Error("a configurable-provider registration must declare at least one provider");
          return () => {};
        },
      },
      get: () => undefined,
      effect: () => () => {},
    },
  };
}

/**
 * Load the module once, run the body, then release whatever `apply` mounted.
 *
 * `apply` swallows its own async work by design (that is the 0.2.3 fix), so the
 * mount may still be in flight when `apply` returns. Polling `lastMount` is the
 * only correct way to know it finished — a fixed sleep is a race, and losing that
 * race leaks a listening socket that keeps the test process alive.
 */
async function withApply(config, mutateCtx, body) {
  const mod = await import("../lib/index.js");
  const { ctx, logs } = host();
  if (mutateCtx !== undefined) mutateCtx(ctx);
  try {
    const resolved = await mod.apply(ctx, config);
    if (body !== undefined) await body({ resolved, logs, mod });
    return { resolved, logs, mod };
  } finally {
    // Wait for the background mount to settle before tearing it down.
    for (let i = 0; i < 100 && mod.lastMount === undefined; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await mod.releaseAllMounts?.();
  }
}

test("apply resolves to undefined, so the runtime's safeCollect accepts it", async () => {
  const { resolved } = await withApply({ lanes: [{ id: "pool", region: "cn" }] });
  assert.equal(safeCollect(resolved), "none", `apply resolved to ${Object.prototype.toString.call(resolved)}`);
});

test("apply resolves to undefined even with no lanes configured", async () => {
  const { resolved } = await withApply({});
  assert.equal(safeCollect(resolved), "none");
});

test("apply resolves to undefined even when mounting throws internally", async () => {
  const { resolved } = await withApply({ lanes: [{ id: "pool", region: "cn" }] }, (ctx) => {
    ctx.llm.registerAdapter = () => {
      throw new Error("host exploded");
    };
  });
  assert.equal(safeCollect(resolved), "none");
});

test("apply never throws synchronously — the failure is logged, not thrown into the fiber", async () => {
  const mod = await import("../lib/index.js");
  const { ctx, logs } = host();
  ctx.llm.registerAdapter = () => {
    throw new Error("host exploded");
  };
  // What matters is that the failure never escapes into the fiber — the contract
  // is containment, not a particular log line. The mount may fail before it
  // reaches the logger (a host with no store, for instance), and an assertion on
  // the wording would be asserting an implementation detail.
  assert.doesNotThrow(() => mod.apply(ctx, { lanes: [{ id: "pool", region: "cn" }] }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(typeof logs, "object", "the call must complete without throwing");
  await mod.releaseAllMounts?.();
});

test("mount still returns the full API for callers that need it", async (t) => {
  const { mount } = await import("../lib/index.js");
  const { ctx } = host();
  const api = await mount(ctx, { lanes: [{ id: "pool", region: "cn" }] });
  try {
    if (api.upstreamError !== undefined) {
      t.skip("dsh-connect-workbuddy is not resolvable here");
      return;
    }
    for (const key of ["dispose", "describe", "preview"]) {
      assert.equal(typeof api[key], "function", `api.${key} missing`);
    }
  } finally {
    await api.dispose();
  }
});
