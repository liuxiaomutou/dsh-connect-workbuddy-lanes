/**
 * The exported `Config` schema is what makes the settings namespace visible.
 *
 * The card writes through the host's `configForms` service, which only serves a
 * namespace whose plugin DECLARED a schema. Without this export the namespace is
 * invisible, `forms.get(ns)` returns undefined, and the card silently falls back
 * to read-only — the exact symptom "看不到操作的入口".
 *
 * Two properties matter and neither is guessable from the type:
 *   1. the schema must be an OBJECT schema with a `lanes` field;
 *   2. `lanes` must be VOLATILE, or the host rejects the write
 *      (`isVolatilePath` in dsh-settings) and the save appears to do nothing.
 *
 * The projection below is the host's own `volatileForm` algorithm, copied from
 * dsh-settings/lib/index.js:122 — that function is what decides whether ANY
 * field of this plugin is editable at all.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

let mod;
let skip;
try {
  mod = await import("../lib/index.js");
} catch (error) {
  skip = `cannot load the host half here: ${error.message}`;
}

/** The host's volatileForm (dsh-settings/lib/index.js:122), reproduced. */
function volatileForm(schema) {
  if (schema.meta?.volatile) return { type: schema.type, plain: true };
  if (schema.type === "object") {
    const dict = Object.fromEntries(
      Object.entries(schema.dict ?? {}).flatMap(([key, child]) => {
        const field = volatileForm(child);
        return field === undefined ? [] : [[key, field]];
      }),
    );
    return Object.keys(dict).length === 0 ? undefined : { type: "object", dict };
  }
  return undefined;
}

test("the plugin exports a Config schema", { skip }, () => {
  assert.equal(typeof mod.Config, "function", "Config must be a schemastery schema");
  assert.equal(mod.Config.type, "object");
});

test("Config declares exactly the fields the card writes", { skip }, () => {
  // Every field here must also be writable through the save route, and every field
  // the card renders a control for must be here — otherwise the control exists but
  // the host has nowhere to put the value.
  assert.deepEqual(Object.keys(mod.Config.dict ?? {}).sort(), ["adoptModelPicker", "lanes"]);
});

test("both writable fields are volatile, so a save needs no restart", { skip }, () => {
  assert.equal(mod.Config.dict.lanes.meta?.volatile, true);
  assert.equal(mod.Config.dict.adoptModelPicker.meta?.volatile, true, "a non-volatile switch makes it unsaveable");
});

test("lanes is volatile so edits apply without a reload", { skip }, () => {
  assert.equal(mod.Config.dict.lanes.meta?.volatile, true, "a non-volatile field makes the save require a restart");
});

test("the host's volatileForm projects lanes as an editable array", { skip }, () => {
  // This is the load-bearing assertion: if volatileForm returns undefined, the
  // host serves no form scope and the card is read-only no matter what the UI does.
  const form = volatileForm(mod.Config);
  assert.notEqual(form, undefined, "the host would serve no editable fields at all");
  assert.equal(form.type, "object");
  assert.equal(form.dict.lanes.type, "array");
});

test("a lane object declares every field the card writes", { skip }, () => {
  const lane = mod.Config.dict.lanes.inner;
  assert.equal(lane.type, "object");
  assert.deepEqual(Object.keys(lane.dict ?? {}).sort(), [
    "enabled", "id", "label", "mode", "order", "pinned", "provider", "region",
  ]);
});

test("no field is volatile INSIDE the volatile lanes array", { skip }, () => {
  // `validateVolatileSchema` throws "volatile fields require a fixed object path
  // without an enclosing volatile field" — a nested volatile node would make the
  // whole schema invalid and the host would refuse to serve the namespace.
  const lane = mod.Config.dict.lanes.inner;
  for (const [name, field] of Object.entries(lane.dict ?? {})) {
    assert.notEqual(field.meta?.volatile, true, `${name} must not be volatile inside lanes`);
  }
});
