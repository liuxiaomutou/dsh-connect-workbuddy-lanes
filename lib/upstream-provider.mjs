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

/** The region's current `enabled` flag, or undefined when unreadable. */
export function regionEnabledOf(row, region) {
  const value = row?.value;
  if (typeof value !== "object" || value === null) return undefined;
  const regions = value.regions;
  if (typeof regions !== "object" || regions === null) return undefined;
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
  try {
    await settings.mutate(row.ns, [{ op: "set", path: ["regions", region, "enabled"], value: enabled }]);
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
