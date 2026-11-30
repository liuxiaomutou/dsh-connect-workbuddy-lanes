/**
 * The optional "adopt the model picker" switch.
 *
 * WHY THIS IS OPT-IN AND OFF BY DEFAULT.
 *
 * Two bundles advertising the same WorkBuddy accounts means two provider groups
 * in the model picker. The tidy answer is to withdraw the upstream plugin's
 * routes — but that is a change to ANOTHER plugin's saved configuration, and a
 * silent one would be indistinguishable from a bug:
 *
 *   - a user who edits `cordis.patch.yml` by hand would find their own
 *     `enabled: true` overwritten;
 *   - uninstalling this bundle would leave WorkBuddy switched off with nothing
 *     on screen explaining why;
 *   - if a lane is misconfigured (empty order, stale account ids) the user would
 *     have NO WorkBuddy models at all, with both sides off and no way back.
 *
 * So the switch exists, defaults to `false`, and never runs on install. When it
 * IS on, every write is: read the current value, change only one path beneath
 * `regions.<region>.enabled`, and remember the previous value so `off` (and the
 * disposer) can put it back exactly.
 *
 * WHAT IS NEVER TOUCHED: the vault, the probe file, account selection, the pool
 * settings, and every other upstream field. Only `regions.<region>.enabled`,
 * which the upstream documents as "withdraw the region's provider from DSH's
 * model picker" — the settings card keeps working either way, because the card's
 * account scan and the provider route are separate concerns upstream.
 */

/** The upstream settings namespace, when we cannot read it from the host. */
const DEFAULT_UPSTREAM_NS = "workbuddy";

/**
 * Find the upstream plugin's settings entry.
 *
 * The upstream resolves its own namespace as `ctx.fiber.entry?.options.id ??
 * "workbuddy"`, so the id is not a constant we can hard-code. Matching on
 * `ns` containing "workbuddy" is what the upstream itself does when its card
 * writes settings; we use the same rule so the two always agree.
 *
 * @param {object} settings - the host's settings service.
 * @returns {object|undefined} the descriptor row.
 */
export function findUpstreamSettingsRow(settings) {
  if (settings === undefined || settings === null) return undefined;
  let rows;
  try {
    rows = settings.describe();
  } catch {
    return undefined;
  }
  if (!Array.isArray(rows)) return undefined;
  // `workbuddy` matches the upstream itself; `workbuddy-lanes` is OUR namespace
  // and must never be selected here, or a write would land on the wrong plugin.
  return rows.find((row) => {
    const ns = String(row?.ns ?? "");
    return ns.includes("workbuddy") && !ns.includes("workbuddy-lanes");
  });
}

/**
 * The `regions` field of a settings row, as PLAIN DATA.
 *
 * Handles the three shapes `describe()` can hand back: the bare region map, the
 * whole settings section (with the map under `regions`), and either of those
 * wrapped in a live `{get()}` reference because the field is volatile. Getting this
 * wrong is what makes a merged write delete the sibling region, so it is implemented
 * once and used by every reader here.
 */
export function unwrapRegionsField(value) {
  const peel = (input) => {
    if (input === null || typeof input !== "object") return input;
    if (typeof input.get === "function") return peel(input.get());
    return input;
  };
  const plain = peel(value);
  if (plain === null || typeof plain !== "object" || Array.isArray(plain)) return {};
  const nested = peel(plain.regions);
  // A section carries `regions` next to its siblings; the field itself does not.
  const map = nested !== null && typeof nested === "object" && !Array.isArray(nested) ? nested : plain;
  const out = {};
  for (const [key, entry] of Object.entries(map)) out[key] = peel(entry);
  return out;
}

/** The region's current `enabled` flag, or undefined when unreadable. */
export function regionEnabledOf(row, region) {
  /**
   * THROUGH THE SAME UNWRAPPER AS THE WRITE, and that is the fix.
   *
   * `regions` is volatile, so `row.value.regions` is `{get(): T}` — an object whose
   * only key is `get`. Reading `regions[region]` on it therefore answered
   * `undefined` for EVERY account of EVERY region, always. Two consequences, both
   * reported: the card could not say whether the provider was currently hidden, and
   * the "restore the previous value" path recorded `undefined` as the previous value
   * (then defaulted it to `true`), so turning the switch off restored a GUESS rather
   * than what had actually been there.
   */
  const regions = unwrapRegionsField(row?.value);
  const slot = regions[region];
  if (typeof slot !== "object" || slot === null) return undefined;
  return slot.enabled === false ? false : slot.enabled === true ? true : undefined;
}

/**
 * Withdraw (or restore) the upstream provider routes for one region.
 *
 * WHAT "WITHDRAW" MEANS UPSTREAM. `enabled: false` makes the upstream call
 * `adapter.replace([])`, which keeps the registration but holds zero routes —
 * the model picker stops listing that region's models and nothing else changes.
 * It is reversible without a restart, which is why this switch can be a plain
 * boolean rather than an install-time decision.
 *
 * @param {object} options
 * @param {object} options.settings - host settings service.
 * @param {string} options.region - "cn" | "global".
 * @param {boolean} options.enabled - the value to write.
 * @returns {Promise<{ok: boolean, changed?: boolean, previous?: boolean, reason?: string}>}
 *   `ok: false` is a normal outcome (no host settings service, upstream not
 *   installed, field not volatile); the caller logs it and carries on.
 */
export async function setUpstreamRegionEnabled({ settings, region, enabled }) {
  const row = findUpstreamSettingsRow(settings);
  if (row === undefined) return { ok: false, reason: "upstream-settings-not-found" };
  if (typeof settings.mutate !== "function") return { ok: false, reason: "settings-service-read-only" };
  const previous = regionEnabledOf(row, region);
  if (previous === enabled) return { ok: true, changed: false, previous };
  /**
   * WRITE THE WHOLE `regions` FIELD, MERGED — NOT A SUB-PATH.
   *
   * WHY THIS IS NOT A STYLE CHOICE. `regions` is declared `asVolatile(...)` in the
   * upstream schema, and schemastery resolves a volatile field to a LIVE REFERENCE
   * (`{get(): T}`). `describe()` hands that reference back, and `mutate` stores
   * whatever it is given AT the path. Descending into the reference to set one
   * nested key therefore does not reach the document the next read looks at.
   *
   * The upstream hit this same family of bug and wrote it down ("THE VALUE THIS
   * MODULE WRITES IS THE `regions` FIELD, NOT THE SETTINGS SECTION"): a write built
   * from a misread shape silently restructures the field, and every read one level
   * down then answers "no slot". Its own writers consequently always send the merged
   * FIELD at path ["regions"] — never a sub-path.
   *
   * The observable symptom of getting it wrong is the one reported: the switch flips,
   * reports success, and the model picker still lists both groups.
   *
   * So: unwrap the live reference to plain data first, then set ONE merged field.
   * Every sibling region and every other key of this region slot survives because
   * they are part of the value being written.
   */
  const current = unwrapRegionsField(row.value);
  const slot = typeof current[region] === "object" && current[region] !== null && !Array.isArray(current[region])
    ? current[region]
    : {};
  try {
    await settings.mutate(row.ns, [{
      op: "set",
      path: ["regions"],
      value: { ...current, [region]: { ...slot, enabled } },
    }]);
  } catch (error) {
    // A refusal here is expected on a host that does not mark `regions` volatile,
    // or when another writer bumped the revision first. Neither is worth failing
    // the mount over: the lane providers still work, the picker is just busier.
    return { ok: false, reason: "write-refused", detail: error instanceof Error ? error.message : String(error) };
  }
  return { ok: true, changed: true, previous };
}

/**
 * The exact YAML a user can paste to make the same change by hand.
 *
 * Printed both when the switch is off (so the choice is discoverable without
 * hunting through docs) and when an automatic write failed (so the fallback is
 * not "read the source").
 *
 * @param {string} upstreamNs - the namespace actually in use, for the log line.
 * @param {string[]} regions - regions this bundle currently serves.
 */
export function manualDisableSnippet(upstreamNs, regions) {
  const body = regions.map((region) => `      ${region}:\n        enabled: false`).join("\n");
  return [
    `- id: ${upstreamNs}`,
    "  config:",
    "    regions:",
    body,
  ].join("\n");
}

export { DEFAULT_UPSTREAM_NS };
