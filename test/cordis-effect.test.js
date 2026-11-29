/**
 * Cordis's `effect` contract, enforced the way the real runtime enforces it.
 *
 * A callback whose result is not a function / iterable / thenable / null makes
 * the runtime throw `TypeError: Invalid effect` — and because that throw happens
 * inside the plugin's fiber, the whole bundle fails to activate. The subtle part
 * is that an `async` cleanup function passes `typeof === "function"` and only
 * explodes later, when the runtime CALLS it and tries to collect the Promise.
 *
 * So this stand-in mirrors `cordis/lib/index.js:_execute` closely enough to
 * reproduce both failure modes:
 *   - `effect(cb)` where `cb()` is not a function/iterable/thenable/null → throw
 *   - where `cb()` IS an async function → throw at release time
 */
import { test } from "node:test";
import assert from "node:assert/strict";

function cordisEffect() {
  const collected = [];
  return {
    collected,
    effect(execute, label = "anonymous") {
      void label;
      const result = execute();
      if (typeof result === "function") {
        // Cordis collects the function it was GIVEN and calls it at release
        // time to obtain the disposable — it does not call it here.

        collected.push(result);
        return () => {};
      }
      if (result === null || result === undefined) return () => {};
      if (typeof result === "object" && "then" in result) return () => {};
      if (typeof result === "object" && (Symbol.iterator in result || Symbol.asyncIterator in result)) return () => {};
      throw new TypeError("Invalid effect");
    },
    /** Release the way the runtime does, which is where a bad shape surfaces. */
    async release() {
      for (const fn of collected.splice(0).reverse()) {
        const disposable = fn();
        if (typeof disposable !== "function" && !(disposable === null || disposable === undefined)) {
          // Reproduces `safeCollect`: a Promise is not callable.
          throw new TypeError("Invalid effect");
        }
      }
    },
  };
}

/** A host whose `effect` obeys the real contract, plus a capture of the cfg. */
function strictHost() {
  const effect = cordisEffect();
  const calls = [];
  const logs = [];
  return {
    effect,
    calls,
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
          calls.push({ kind: "adapter", providers });
          return () => {};
        },
        registerConfigurableProviders(entries) {
          if (entries.length === 0) throw new Error("a configurable-provider registration must declare at least one provider");
          calls.push({ kind: "directory", providers: entries.map((e) => e.provider) });
          return () => {};
        },
      },
      get: () => undefined,
      effect: effect.effect,
    },
  };
}

test("mounting registers an effect whose result is releasable", async () => {
  const { apply } = await import("../lib/index.js");
  const host = strictHost();
  const api = await apply(host.ctx, { lanes: [{ id: "pool", region: "cn" }] });
  assert.equal(host.effect.collected.length, 1, "exactly one cleanup must be registered");
  // The real runtime call path happens at RELEASE time: Cordis calls the
  // collected function and expects a callable back. A Promise here is the
  // "Invalid effect" failure, so release() is the assertion.

  await host.effect.release();
  await api.dispose();
});

test("an empty config still registers a releasable effect", async () => {
  const { apply } = await import("../lib/index.js");
  const host = strictHost();
  const api = await apply(host.ctx, {});
  assert.equal(host.effect.collected.length, 1);
  await host.effect.release();
  await api.dispose();
});

test("the returned dispose is awaited by the caller, not by the effect", async () => {
  const { apply } = await import("../lib/index.js");
  const host = strictHost();
  const api = await apply(host.ctx, { lanes: [{ id: "pool", region: "cn" }] });
  // `dispose` is async and safe to await directly…
  await api.dispose();
  // …while the effect's cleanup is sync and fire-and-forget. Both must be safe.
  await host.effect.release();
});
