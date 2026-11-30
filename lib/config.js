/**
 * Settings shape for lanes.
 *
 * WHY ZOD-LIKE MANUAL VALIDATION INSTEAD OF schemastery. The host's settings
 * service validates whatever schema the plugin exports, but this bundle's whole
 * job is to stay decoupled from the upstream plugin's version. A plain
 * normalizer does the same work with no peer dependency to keep compatible, and
 * it can be exercised from a test without booting a host.
 *
 * THE ONE RULE EVERY FIELD FOLLOWS: an unreadable value degrades to its default
 * rather than throwing. A hand-edited profile, a value written by a future
 * version, and a value written by a version that never shipped all look the
 * same to us, and none of them may stop DSH from starting.
 */

/** Modes a lane may run in; anything else falls back to `priority`. */
export const LANE_MODES = Object.freeze(["priority", "round-robin", "manual"]);

/** Regions the upstream plugin supports. */
export const REGIONS = Object.freeze(["cn", "global"]);

/** Default provider id for a lane id, when the user has not overridden it. */
export function providerIdOf(laneId) {
  return `workbuddy-${String(laneId).replace(/[^a-z0-9-]/gi, "-").toLowerCase()}`;
}

/** DSH provider route names must match this, or credential storage refuses them. */
const PROVIDER_PATTERN = /^[a-z][a-z0-9-]*$/;

/**
 * Normalize one lane.
 *
 * @param {unknown} raw
 * @param {number} index - position, used to derive a stable fallback id.
 * @returns {object|null} the lane, or null when it cannot be made usable.
 */
export function normalizeLane(raw, index) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const id = typeof raw.id === "string" && /^[a-z0-9][a-z0-9-]*$/.test(raw.id) ? raw.id : `lane-${index + 1}`;
  const region = REGIONS.includes(raw.region) ? raw.region : "cn";
  const providerCandidate = typeof raw.provider === "string" && raw.provider !== "" ? raw.provider : providerIdOf(id);
  // An invalid provider name would be rejected by the host at registration time,
  // where the error names the route and not the lane. Refuse it here instead, and
  // fall back to the derived id so the lane still loads.
  const provider = PROVIDER_PATTERN.test(providerCandidate) ? providerCandidate : providerIdOf(id);
  const mode = LANE_MODES.includes(raw.mode) ? raw.mode : "priority";
  const order = Array.isArray(raw.order) ? dedupe(raw.order.filter((value) => typeof value === "string" && value !== "")) : [];
  const pinned = typeof raw.pinned === "string" && raw.pinned !== "" ? raw.pinned : undefined;
  return {
    id,
    provider,
    label: typeof raw.label === "string" && raw.label !== "" ? raw.label : `WorkBuddy · ${id}`,
    region,
    mode,
    order,
    ...(mode === "manual" && pinned !== undefined ? { pinned } : {}),
    enabled: raw.enabled !== false,
  };
}

/**
 * Normalize the whole settings document.
 *
 * Duplicate provider ids are dropped (the host refuses duplicates with an error
 * that does not say which lane caused it), keeping the FIRST occurrence so the
 * user's earlier lane wins.
 */
export function normalizeSettings(raw) {
  const lanes = Array.isArray(raw?.lanes) ? raw.lanes : [];
  const seen = new Set();
  const normalized = [];
  for (const [index, entry] of lanes.entries()) {
    const lane = normalizeLane(entry, index);
    if (lane === null) continue;
    if (seen.has(lane.provider)) continue;
    seen.add(lane.provider);
    normalized.push(lane);
  }
  return {
    lanes: normalized,
    ...(typeof raw?.refreshSeconds === "number" && raw.refreshSeconds >= 30 ? { refreshSeconds: raw.refreshSeconds } : {}),
    ...(normalizeAdopt(raw?.adoptModelPicker) === undefined ? {} : { adoptModelPicker: normalizeAdopt(raw.adoptModelPicker) }),
  };
}

/**
 * The lane set as it should be REGISTERED, i.e. enabled lanes only.
 *
 * A disabled lane keeps its saved configuration and disappears from the model
 * picker; that is what `enabled: false` means everywhere in this bundle.
 */
export function activeLanes(settings) {
  return settings.lanes.filter((lane) => lane.enabled);
}

/**
 * The lane a provider route belongs to, or undefined.
 *
 * Used by the shim wiring, which is handed a provider id and must answer "whose
 * ordering applies to this request?" without a second registry to keep in sync.
 */
export function laneOfProvider(settings, provider) {
  return settings.lanes.find((lane) => lane.provider === provider);
}

/**
 * Normalize the "adopt the model picker" switch.
 *
 * THREE STATES, not a boolean. "off" is the default and means "never touch the
 * upstream plugin"; "on" withdraws the upstream provider routes for the regions
 * this bundle serves; "on-restore" is what the plugin itself writes on shutdown
 * so that turning the switch off later knows the previous value to put back.
 * Anything unreadable degrades to "off" — the direction that cannot break a
 * working WorkBuddy install.
 *
 * @param {unknown} raw
 * @returns {{enabled: boolean, remember?: Record<string, boolean>}|undefined}
 */
export function normalizeAdopt(raw) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  if (raw.enabled !== true) return { enabled: false };
  const remember = {};
  if (typeof raw.remember === "object" && raw.remember !== null && !Array.isArray(raw.remember)) {
    for (const region of REGIONS) {
      if (typeof raw.remember[region] === "boolean") remember[region] = raw.remember[region];
    }
  }
  /**
   * `remember` PERSISTS ACROSS RELOADS, and that is its whole purpose.
   *
   * The switch hides the upstream provider by writing ANOTHER plugin's config. To
   * undo that later it has to know what the value was BEFORE — and this bundle is
   * reloaded by its own save, so an in-memory record is gone by the time the user
   * turns the switch off. Without a persisted answer, "off" either did nothing or
   * guessed `true`, and a user who had deliberately disabled a region got it
   * switched back on by turning a different plugin's switch off.
   */
  return { enabled: true, ...(Object.keys(remember).length === 0 ? {} : { remember }) };
}

function dedupe(values) {
  const seen = new Set();
  return values.filter((value) => (seen.has(value) ? false : (seen.add(value), true)));
}
