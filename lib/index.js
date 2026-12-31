/**
 * Host half: one provider route per lane, all sharing the upstream plugin's
 * credential vault, transport and ranking.
 *
 * THE COUPLING BUDGET. This file is the ONLY place that knows both DSH's `ctx.llm`
 * surface and the upstream plugin's runtime objects. Everything below it (lane.js,
 * config.js, upstream.js) is plain data-in/data-out, which is what makes the
 * degraded modes testable and the upstream dependency auditable.
 */

import { loadUpstream, UpstreamUnavailableError } from "./upstream.js";
import { createGatewayFailoverClient, createLaneRuntime, createMeasurement, memoizeReads } from "./lane.js";
import { normalizeSettings, activeLanes, providerIdOf } from "./config.js";
import { createRoutes, STATUS_PATH, ACCOUNTS_PATH, SAVE_PATH, REFRESH_MODELS_PATH, DIAGNOSE_PATH } from "./routes.js";
import { resolveAttachmentService } from "./attachments.js";
import { findUpstreamSettingsRow, unwrapRegionsField, regionEnabledOf, setUpstreamRegionEnabled, manualDisableSnippet, restoreTargetsOf } from "./upstream-provider.js";

import z from "@deepseek-ai/schemastery";

/**
 * The settings schema the HOST reads to build the card's form scope.
 *
 * WHY THIS EXISTS AT ALL. The card does not own its own storage: it writes
 * through the host's `configForms` service, and that service only serves a
 * namespace whose plugin DECLARED a schema. Without an exported `Config` the
 * namespace is invisible, `ctx.get("configForms").get(ns)` returns undefined,
 * and the card silently degrades to read-only — which is exactly what happened
 * before this was added.
 *
 * WHY EVERY FIELD IS `.volatile()`. A volatile path is the only kind the host
 * allows to be edited WITHOUT a reload (`isVolatilePath` in dsh-settings). Lane
 * editing is precisely a "change it and see the next request follow" operation,
 * so all of it must be volatile; a non-volatile field would accept the write and
 * then require a restart, which reads as a broken save.
 */

/** One lane's saved configuration. */
const laneSchema = z.object({
  id: z.string().description("Stable lane id; the provider name defaults to workbuddy-<id>."),
  provider: z.string().description("DSH provider route for this lane. Must match ^[a-z][a-z0-9-]*$."),
  label: z.string().description("Group name shown in the model picker."),
  region: z.string().description("cn or global."),
  mode: z.string().description("priority | round-robin | manual."),
  order: z.array(z.string()).description("The lane's MEMBERS, best first: only the listed accounts may serve. An empty list means \"not restricted yet\" and keeps every account."),
  pinned: z.string().description("Manual mode only: the account that must serve."),
  enabled: z.boolean().description("false hides this lane from the model picker."),
});

export const Config = z.object({
  /**
   * The lane list.
   *
   * Volatile at the ARRAY level rather than per field: `validateVolatileSchema`
   * rejects a volatile field nested inside another volatile field, so the whole
   * `lanes` array is one volatile node and nothing inside it may be marked again.
   */
  lanes: z
    .array(laneSchema)
    .default([])
    .description("Lane definitions. Each lane becomes its own provider route with its own account ordering.")
    .volatile(),

  /**
   * Whether the upstream plugin's own provider stays selectable.
   *
   * WHY THIS IS A SETTING AND NOT A FIXED CHOICE. The two plugins share a vault,
   * a probe store and a catalog, so the user ends up with both providers in the
   * model picker saying almost the same thing. Some people want only the lanes;
   * others keep the upstream provider deliberately (it is the one whose settings
   * card they still use).
   *
   * Scope of what it does: it withdraws the upstream REGION from the model picker
   * by flipping `regions.<region>.enabled` in the upstream's settings. It does NOT
   * uninstall anything, does not touch credentials, and leaves the upstream
   * settings card fully functional — so the switch is reversible and the vault
   * keeps exactly one writer.
   */
  adoptModelPicker: z
    .object({
      enabled: z
        .boolean()
        .default(false)
        .description("开启后从模型选择器里隐藏原插件自己的 provider；原插件的设置页仍然可用。"),
    })
    .default({ enabled: false })
    .description("隐藏原插件的 provider（只影响模型选择器，不影响账号与设置页）")
    .volatile(),
});

export const name = "dsh-connect-workbuddy-lanes";
/**
 * The services this plugin cannot work without.
 *
 * WHY `settings` AND `webServer` ARE LISTED. Cordis gates a service on the
 * plugin's declared injects: reading `ctx.webServer` without declaring it is
 * `undefined`, not an error, so the route registration silently does nothing and
 * every card fetch answers 404 — which is indistinguishable from "the plugin
 * never loaded".
 *
 * `settings` is what the write route mutates through (`settings.mutate`), and
 * `webServer` is what serves the card's read/write routes. Both are host
 * services the profile always provides; the upstream plugin declares the same
 * two (its `inject = ["llm", "settings"]`), which is how this omission was found.
 *
 * A host without them leaves the plugin unactivated rather than half-alive —
 * that is the honest outcome, because a lane provider with no settings service
 * cannot be edited and a card with no route cannot be read.
 */
export const inject = ["llm", "settings", "webServer"];

/**
 * How long one lane's shim may take to bind a port.
 *
 * The upstream shim re-rolls its port while the DSH client refuses one, so a
 * bind can legitimately take a few attempts. Without a ceiling a lane that can
 * never bind would keep the whole plugin's mount pending, and the profile would
 * boot with no providers and no explanation.
 */
const LANE_READY_TIMEOUT_MS = 15000;

/** Await `promise`, or reject after `ms` so one stuck lane cannot hang the boot. */
function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

/** The regions the upstream plugin supports, in tab order. */
const REGION_KEYS = ["cn", "global"];

/** Settings field names this plugin owns. */
const SETTINGS_NS = "workbuddy-lanes";

/**
 * One region's slot in the upstream plugin's settings, as PLAIN DATA.
 *
 * WHY THIS EXISTS. `regions` is a volatile field, so `row.value.regions` is a live
 * `{get(): T}` reference — an object whose only key is `get`. Reading
 * `row.value.regions[region]` on it answers `undefined` for every region, always.
 * `regionEnabledOf` was fixed for exactly this (see lib/upstream-provider.js), but
 * four sibling readers kept the broken shape: the context budgets, the image
 * selection, the model selection and the thinking tiers. All four therefore read
 * nothing on a real host and silently fell back to a default — which is how a lane
 * ended up advertising models the user had unticked and refusing images the
 * upstream card had ticked.
 *
 * Reading through `unwrapRegionsField` is what makes those four answers real; it
 * lives here, once, so a fifth reader cannot reintroduce the same mistake.
 *
 * RETURNS `undefined` — NOT `{}` — WHEN THE SERVICE ITSELF IS UNAVAILABLE.
 * "This host has no settings service" and "the service is there and this region's
 * slot is empty" are different answers: the first is a mount-order race that must
 * fall back, the second is a real (possibly empty) user selection that must be
 * honoured. Collapsing them to `{}` is what let an empty-looking selection be
 * mistaken for "the user picked nothing, apply our defaults".
 */
function upstreamRegionSlot(ctx, region) {
  try {
    const settings = ctx.get?.("settings");
    if (settings === undefined || typeof settings.describe !== "function") return undefined;
    const row = findUpstreamSettingsRow(settings);
    const regions = unwrapRegionsField(row?.value);
    const slot = regions[region];
    return slot !== null && typeof slot === "object" ? slot : {};
  } catch {
    return undefined;
  }
}

/**
 * Per-region shared services.
 *
 * ONE store, ONE upstream client, ONE catalog per region, shared by every lane:
 *   - the store must be shared because the vault is the single source of truth
 *     and token refresh must not race itself across lanes;
 *   - the catalog must be shared because the model roster is a property of the
 *     REGION, not of an account, and N lanes must not mean N upstream reads;
 *   - the client is stateless per request, so sharing costs nothing.
 *
 * What each lane owns instead: its runtime override (`setRotatedAccount`) and
 * its ordering. Those are exactly the two things a lane exists to separate.
 */
/** The upstream plugin's per-model context budgets, so a lane advertises the same windows. */
function upstreamContextBudgets(ctx, region) {
  const slot = upstreamRegionSlot(ctx, region);
  if (slot === undefined) return {};
  const budgets = typeof slot.contextBudgets === "object" && slot.contextBudgets !== null ? slot.contextBudgets : {};
  return Object.fromEntries(Object.entries(budgets).filter(([, value]) => typeof value === "number"));
}

/**
 * Which models the upstream treats as image-capable, for one region.
 *
 * Mirrors the upstream's `effectiveImageIds`:
 *
 *   - `imageSelectionExplicit === true` means the user curated the list, so use it
 *     verbatim (an empty list is a real answer: "no image models").
 *   - otherwise start from the saved `imageModelIds` and add every model the
 *     upstream's own `imageDefaultFor` classifies as an image model — that is what
 *     makes a fresh install support images without the user ticking anything.
 *
 * `imageDefaultFor` IS exported, so the classification rule is the upstream's, not a
 * guess about model-id prefixes.
 */
function upstreamImageModelIds(ctx, region, roster, classifier) {
  const slot = upstreamRegionSlot(ctx, region);
  if (slot === undefined) return [];
  const saved = Array.isArray(slot.imageModelIds) ? slot.imageModelIds.filter((id) => typeof id === "string") : [];

  // An explicit selection is the user's answer, including an empty one.
  if (slot.imageSelectionExplicit === true) return saved;

  /**
   * Otherwise start from the saved list and add every model the UPSTREAM classifies
   * as an image model.
   *
   * WHY THE CLASSIFIER MATTERS. The upstream's own card pre-ticks 「图片」 by rule, so
   * a user who never touched those boxes has NO saved `imageModelIds` at all. Without
   * the rule, such a user gets zero image models — the lane would contradict the
   * upstream card, which shows most models with 图片 ticked.
   *
   * The classifier is passed in rather than read from a module global: a global was
   * assigned during mount and stayed `undefined` whenever this ran before it.
   */
  const chosen = new Set(saved);
  if (typeof classifier === "function" && Array.isArray(roster)) {
    for (const model of roster) {
      if (chosen.has(model.id)) continue;
      try {
        if (classifier(model)) chosen.add(model.id);
      } catch {
        // A classifier that throws on one model must not cost the others.
      }
    }
  }
  return [...chosen];
}

/**
 * Read the upstream plugin's own model selection for one region.
 *
 * WHY THE LANE MUST SHARE THIS. The user curates the model list in the upstream
 * card; a lane that advertised the raw roster would list models the user had
 * deliberately unticked, so the picker would show two different answers for the
 * same account set — and picking one of the extra models from a lane would spend
 * credit on something the user had switched off.
 *
 * Returns an empty array when the upstream selection cannot be read, which
 * `deriveCatalog` treats as "no explicit selection" and falls back to its own
 * default rule. That is the least surprising degradation: the lane still works,
 * it just stops second-guessing a list it cannot see.
 */
function upstreamEnabledModelIds(ctx, region) {
  const slot = upstreamRegionSlot(ctx, region);
  if (slot === undefined) return [];
  const ids = Array.isArray(slot.enabledModelIds) ? slot.enabledModelIds : [];
  return ids.filter((id) => typeof id === "string" && id !== "");
}

/**
 * Mark each model's input modalities, so the host knows which accept images.
 *
 * WHAT THE HOST ACTUALLY READS. Not a `multimodal` boolean — the adapter publishes
 * `inputModalities`. A model with `["text"]` is refused for every image request with
 * "this model does not support images", which is exactly what happened: the lane's
 * catalog came out of `deriveCatalog` with every model marked text-only, and nothing
 * ever widened it.
 *
 * The upstream's own pipeline sets a `multimodal` flag through a helper it does not
 * export; the flag name differs from the field the host consumes, so copying it
 * verbatim would have changed nothing. This sets the field that is actually read.
 */
function withImageSelection(models, imageIds) {
  const chosen = imageIds instanceof Set ? imageIds : new Set(Array.isArray(imageIds) ? imageIds : []);
  /**
   * THE CAPABILITY IS MARKED FROM THE SELECTION, NOT FROM SERVICE PROBING.
   *
   * 0.18.0 tried to withdraw every model's image support when the attachments
   * service looked absent; it was reverted in 0.18.1 because the service DOES exist
   * (it ships in the host install, not the profile's node_modules) and the guard
   * turned a working feature off for everyone. Marking modalities per model from
   * `imageModelIds` / `imageDefaultFor` is the upstream's own rule, and the service
   * is resolved per request where its actual state is known
   * (`resolveAttachmentService`), so a startup race can no longer be mistaken for a
   * missing capability.
   */
  return models.map((model) => {
    const supportsImages = chosen.has(model.id);
    const existing = Array.isArray(model.inputModalities) ? model.inputModalities : ["text"];
    const modalities = supportsImages
      ? [...new Set([...existing.filter((m) => m !== "image"), "image"])]
      : existing.filter((m) => m !== "image");
    return {
      ...model,
      inputModalities: modalities.length > 0 ? modalities : ["text"],
      // Kept alongside: some host versions consult the boolean, and a model that is
      // wrong in one field and right in the other is worse than either.
      ...(supportsImages ? { multimodal: true } : {}),
    };
  });
}

/**
 * Build one region's shared services.
 *
 * @param classifier the upstream's `imageDefaultFor`, threaded through rather than
 *   read from a module global — a global assigned during mount stayed `undefined`
 *   whenever this ran before the assignment, silently disabling the default rule.
 */
function createRegionServices(api, region, logger, initialImageIds, ctx, classifier) {
  let imageIds = initialImageIds ?? [];
  /**
   * The UNPROJECTED roster last read from upstream (or the static fallback).
   *
   * WHY THE RAW LIST IS KEPT. Re-projecting `catalog.current()` is lossy: it has
   * already been filtered by the previous selection, so a model the user ticks
   * again can never come back. Keeping the raw list lets a settings change be
   * applied locally without another upstream read.
   */
  let rawRoster = null;
  let catalogSource = "fallback";
  let catalogDegraded;
  /** The selection the catalog was last projected with. */
  let appliedSelectionKey;
  const store = new api.WorkBuddyCredentialStore({ region });
  const client = new api.WorkBuddyUpstreamClient((message) => logger?.warn?.(`workbuddy-lanes: ${message}`), {
    stableConversationId: true,
    /**
     * Keep THIS region's store in step with gateway auth verdicts.
     *
     * The upstream client reports a credential the edge refused through
     * `onGatewayAuth`; the upstream plugin wires that to its own store. Without
     * it here the lane's store never learned which file was rejected and kept
     * treating it as fresh, while the upstream card showed it as unusable.
     */
    onGatewayAuth: (provenance, credential) => {
      if (typeof store.demoteEdgeRejectedFile !== "function") return;
      const filePath = provenance?.filePath;
      if (typeof filePath !== "string" || filePath === "") return;
      store.demoteEdgeRejectedFile(filePath, credential?.accessToken);
    },
  });
  const catalog = new api.WorkBuddyCatalog(region);

  /**
   * The upstream selection and context budgets, read LIVE on every projection.
   *
   * WHY NOT SNAPSHOTTED AT MOUNT. The user edits the model checkboxes in the
   * upstream card while this plugin stays mounted. A snapshot taken at mount
   * kept the old list forever — even the 刷新 button re-read the roster but
   * projected it through the captured selection, so the lane card disagreed
   * with the upstream card until a restart.
   */
  const currentEnabledModelIds = () => upstreamEnabledModelIds(ctx, region);
  const currentContextBudgets = () => upstreamContextBudgets(ctx, region);
  const selectionKeyOf = (enabled, budgets, images) => JSON.stringify([enabled, budgets, images]);

  /**
   * Project the STATIC FALLBACK roster through the same two rules as a live one.
   *
   * WHY THIS IS NOT LEFT TO THE LIVE READ. The catalog constructor seeds the fallback
   * list, which is what serves traffic when /v3/config is unreachable (offline, a
   * cold start, an expired gateway). Two separate failures came from treating it as
   * a special case:
   *
   *   - capability: without the image marking, every fallback model stayed text-only
   *     and images were refused — a failure that looks like a model-capability bug
   *     rather than a wiring gap;
   *   - membership: the fallback list is the gateway's FULL roster, so a lane
   *     advertised models the user had unticked in the upstream card. The picker then
   *     showed two answers for the same account, and picking an extra model there
   *     spent credit on something the user had switched off.
   *
   * So the fallback goes through `applySelection` — the upstream's own
   * `deriveCatalog` plus the image marking — exactly like a fetched roster. There is
   * one rule for "which models does this account offer", and it does not depend on
   * whether the network answered.
   */
  const seedFallback = () => {
    try {
      const fallback = rawRoster ?? catalog.current();
      if (!Array.isArray(fallback) || fallback.length === 0) return;
      installRoster(fallback, "fallback");
    } catch (error) {
      // Seeding is an optimisation: a catalog that cannot be marked still serves
      // text-only, which is the same degradation as an unreachable roster.
      logger?.warn?.(`workbuddy-lanes: could not mark the fallback roster's image models: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /**
   * Apply the upstream selection to a freshly fetched roster.
   *
   * `deriveCatalog` is the upstream's own projection — the same function its own
   * card calls — so the lane's list is produced by the same rule, including the
   * "empty selection means the default rule" behaviour and the context-budget
   * overrides. Re-implementing that would be a second source of truth for "which
   * models does this account have".
   */
  const applySelection = (roster) => {
    if (typeof api.deriveCatalog !== "function") return roster;
    try {
      const models = api.deriveCatalog(roster, new Set(currentEnabledModelIds()), currentContextBudgets());
      return withImageSelection(models, imageIds);
    } catch {
      return roster;
    }
  };

  /**
   * Install a raw roster as the catalog, remembering it for later re-projections.
   *
   * Resolve the image set against THIS list: `imageDefaultFor` classifies by
   * model, and an id that is not in the list cannot be marked.
   */
  const installRoster = (roster, source, degraded) => {
    rawRoster = roster;
    catalogSource = source;
    catalogDegraded = degraded;
    imageIds = upstreamImageModelIds(ctx, region, roster, classifier);
    appliedSelectionKey = selectionKeyOf(currentEnabledModelIds(), currentContextBudgets(), imageIds);
    const applied = applySelection(roster);
    catalog.set(applied, source, degraded);
    return applied;
  };

  /**
   * Re-project the last raw roster when the upstream selection changed.
   *
   * The card calls /status on open; the user ticks a model in the upstream
   * card and opens the lane card again. This costs no upstream request — it
   * only re-runs `deriveCatalog` locally, and only when something differs.
   */
  const syncSelection = () => {
    if (!Array.isArray(rawRoster) || rawRoster.length === 0) return false;
    try {
      const images = upstreamImageModelIds(ctx, region, rawRoster, classifier);
      const key = selectionKeyOf(currentEnabledModelIds(), currentContextBudgets(), images);
      if (key === appliedSelectionKey) return false;
      imageIds = images;
      const applied = applySelection(rawRoster);
      appliedSelectionKey = key;
      catalog.set(applied, catalogSource, catalogDegraded);
      return true;
    } catch (error) {
      logger?.warn?.(`workbuddy-lanes: could not apply the upstream model selection: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };

  // Seed NOW, synchronously, with the fallback the constructor just installed.
  // Nothing downstream is guaranteed to run (the live roster may never arrive), so a
  // catalog left unmarked here stays text-only for the life of the mount.
  seedFallback();

  /**
   * ONE balance/probe round per region, shared by every lane and both card routes.
   *
   * WHY IT LIVES HERE. Credits belong to the ACCOUNT, and the upstream charges one
   * call per account to read them. When each lane measured for itself, `/status`
   * cost lanes x accounts reads and `/accounts` then repeated the loop — 28 calls
   * for four accounts on this profile, which is what made opening the panel sit on
   * "保存中…" for seconds. The measurement is a region fact, so the region owns it.
   */
  const measure = createMeasurement({ store, client, region, logger });

  /**
   * The vault reads a ranking needs, shared by every lane for a short window.
   *
   * `rankLane` reaches the upstream's local-only status path, which still reads the
   * credential vault three to four times per call — and `/status` ranks every lane
   * on every panel open and every 60s chip poll. Sharing one memo across the region
   * turns "5 lanes x 4 reads" into "4 reads", without letting a stale vault reach a
   * later request: the TTL is short and each entry expires on its own.
   */
  const cachedStore = memoizeReads(store, 2000);

  return {
    store,
    client,
    catalog,
    logger,
    applySelection,
    /** Live views: the upstream card can change these while the lane is mounted. */
    get enabledModelIds() {
      return currentEnabledModelIds();
    },
    get contextBudgets() {
      return currentContextBudgets();
    },
    get imageIds() {
      return imageIds;
    },
    installRoster,
    syncSelection,
    measure,
    cachedStore,
    /** Recompute the image-capable set from a live roster. */
    resolveImageIds(roster) {
      imageIds = upstreamImageModelIds(ctx, region, roster, classifier);
      return imageIds;
    },
    seedFallback,
  };
}

/**
 * Build one lane's shim + adapter pair.
 *
 * The shim is the upstream's own, so the 11128 rescue ladder, streaming, markup
 * recovery and failover loop are all the upstream implementations. We supply
 * exactly two callbacks: who serves, and who is next.
 */
/**
 * Build one lane's shim + adapter pair.
 *
 * @param ctx the plugin's Cordis context. It is passed in rather than read from a
 *   module global: `resolveAttachments` needs it on EVERY request, and a global
 *   captured at mount time is exactly the ordering bug that silently disabled image
 *   support for several releases ("ctx is not defined" was swallowed by a catch).
 */
async function buildLane(api, lane, services, logger, ctx) {
  const runtime = createLaneRuntime({ api, spec: lane, runtime: services });
  /**
   * The upstream shim treats `gateway_auth` as not worth another account. The
   * operator chose the opposite tradeoff for lanes, so remap a gateway 401 to a
   * failover-worthy failure only while an alternative account exists. The real
   * client is shared by the region (it also serves measurement); this wrapper is
   * per lane and only changes `chatStream`.
   */
  const laneClient = createGatewayFailoverClient(services.client, {
    accountIdOf: (credential) => api.workbuddyAccountId(credential),
    hasAlternative: (tried) => runtime.hasAlternative(tried),
  });
  const shim = api.createWorkBuddyShim({
    store: services.store,
    client: laneClient,
    catalog: services.catalog,
    logger,
    prepareAccount: () => runtime.prepareAccount(),
    failoverAccount: (tried) => runtime.failoverAccount(tried),
    /**
     * PERSIST THE FAILURE, or the lane cannot learn from it.
     *
     * WHY THIS OPTION WAS MISSING AND WHAT IT COST. The upstream shim calls
     * `onAccountFailure(accountId, {status, kind, message, modelId})` after every
     * failed attempt, and the upstream plugin wires that straight into its pool
     * store. This bundle passed no such field at all — so the option was undefined in
     * the shim, the callback never fired, and NOTHING ever remembered that an
     * account had just been rate-limited.
     *
     * The visible symptom is not "no failover" (the answer really did come from
     * another account); it is that the in-reply notice named the SAME account every
     * time: the ranking had no reason to demote it, so it was picked first again,
     * failed again, and reported again. That is precisely the report
     * 「理论上账号切换了，为什么每次提醒都是同一个账号被切换」.
     *
     * The lane turns the failure into a probe entry and writes it to the region's
     * shared store, so the NEXT request — in this lane or any other — sees the
     * account as cooling down and bills someone else.
     */
    onAccountFailure: (accountId, failure) => runtime.recordFailure(accountId, failure),
    // The lane's own account, not the header-derived digest: an identity switch
    // between lanes would change the upstream conversation key and pay a cold
    // prefix on every lane change.
    stableConversationId: true,
    /**
     * Route B switch — MUST BE A FUNCTION, not a boolean.
     *
     * The shim reads it as `sessionConversationIdEnabled?.()`. Optional call syntax
     * only guards `null`/`undefined`, so passing `false` made it a TypeError —
     * `false is not a function` — on EVERY request, surfacing as
     * "500 internal: TypeError: sessionConversationIdEnabled is not a function"
     * with five retries and an 8-second backoff.
     *
     * It is a function on purpose: the upstream reads it live so the switch applies
     * without a reload. A lane keeps it off; the per-lane account id already gives
     * each lane a stable conversation key.
     */
    sessionConversationId: () => false,
  });
  /**
   * Give the lane the SAME model list the upstream card shows.
   *
   * The catalog starts on the static fallback roster, which contains every model
   * the gateway publishes — including ones the user unticked upstream. This is
   * how the upstream itself fills its catalog (fetch the roster with the saved
   * selection, then project it through `deriveCatalog`), so using the same two
   * calls makes the two pickers agree by construction rather than by copying the
   * rule.
   *
   * Best-effort: a failed read leaves the fallback in place, which is the same
   * degradation the upstream ships. It runs once per lane build, not per request.
   */
  /**
   * Populate the catalog from upstream — WITHOUT letting a failure here kill the lane.
   *
   * `store.resolve()` throws when no account is usable (an empty lane, a vault with
   * no credential for this region). That is a NORMAL state for a lane the user has
   * just created, and it must not prevent the lane from being mounted: the catalog
   * simply keeps the static fallback roster until an account is picked, at which
   * point a refresh fills it in.
   */
  try {
    const credential = await services.store.resolve().catch(() => undefined);
    if (credential === undefined) {
      logger?.info?.(`workbuddy-lanes: no usable account for lane "${lane.id}" yet; keeping the fallback model roster`);
    } else {
      const read = await services.client.fetchModels(
        credential,
        undefined,
        Array.isArray(services.enabledModelIds) ? services.enabledModelIds : [],
      );
      const roster = read?.models ?? read;
      if (Array.isArray(roster) && roster.length > 0) {
        // Resolve the image set against THIS roster, then re-apply: whether a model
        // counts as an image model can depend on the model itself (`imageDefaultFor`),
        // so the answer is only knowable once the list exists.
        services.installRoster(roster, "upstream", read?.degraded);
      }
    }
  } catch (error) {
    logger?.warn?.(`workbuddy-lanes: could not load the model roster for ${lane.region}; using the static fallback`, error);
  }

  await withTimeout(shim.ready, LANE_READY_TIMEOUT_MS, `lane ${lane.provider} shim did not start listening`);
  const adapter = api.createWorkBuddyAdapter({
    shim,
    store: services.store,
    catalog: services.catalog,
    provider: lane.provider,
    // Self-consistent identity: the route id doubles as the model identity, so a
    // transcript produced by one lane is not mistaken for another lane's when
    // pi-ai decides whether to keep historical thinking blocks.
    modelIdentity: lane.provider,
    displayName: lane.label,

    /**
     * Attachment support — the one place a lane gets image input at all.
     *
     * The resolution rules (live read, non-strict fallback for the startup race,
     * capability validation) live in `resolveAttachmentService` so they can be
     * tested against a faithful Cordis stand-in. This closure only supplies the
     * context and the logger, which is all the adapter needs to re-resolve on every
     * request.
     */
    resolveAttachments: () => resolveAttachmentService(ctx, logger),

    /**
     * The per-model default thinking tier, read LIVE.
     *
     * Read through a getter rather than captured, so a settings change applies to
     * the next request instead of the next restart — matching the upstream, which
     * resolves this from the live settings snapshot for the same reason.
     */
    defaultThinkingEfforts: () => {
      const slot = upstreamRegionSlot(ctx, lane.region);
      if (slot === undefined) return {};
      const efforts = slot.defaultThinkingEfforts;
      return efforts !== null && typeof efforts === "object" ? efforts : {};
    },
    dropForeignThinking: () => false,
    dropAllThinking: () => false,
    sessionConversationId: () => false,
  });
  return { runtime, shim, adapter, lane };
}

/**
 * Mount the plugin.
 *
 * Failure policy: a missing/incompatible upstream is reported ONCE as a warning
 * and the bundle stays loaded with no providers. That keeps the settings card
 * reachable — the card is where the user learns what to install — instead of
 * failing the whole profile boot over a dependency it can describe.
 */
export async function mount(ctx, rawConfig) {
  let settings = normalizeSettings(rawConfig);
  let services = {};
  let mounted = [];
  /** Lanes that failed to build, kept so the card can report them by name. */
  const laneErrors = [];
  let registration;
  let upstreamError;

  const logger = ctx.logger;

  /**
   * Register the card's routes BEFORE anything slow happens.
   *
   * WHY THE ORDER MATTERS. `mount` builds every lane (resolving credentials, opening
   * shims), which takes real time; the settings panel can be opened while that is
   * still running. When registration came last, a card opened during startup got
   * "HTTP 404" — indistinguishable from "the plugin is not installed" — and the
   * user had no way to tell that it would have worked a second later.
   *
   * The handler is therefore installed as a LATE-BOUND delegate: the paths exist
   * immediately, they answer 503 "still starting" until `routes` is ready, and then
   * they serve normally. A 503 with an explanation is a truthful answer; a 404 is
   * a lie that sends the user looking for an installation problem.
   */
  const routeRegistrar = (() => {
    try {
      if (ctx.webServer?.register !== undefined) return (entry) => ctx.webServer.register(entry);
    } catch {
      // A service that is not injected yet throws on access; fall through.
    }
    try {
      const fallback = ctx.get?.("webServer") ?? ctx.get?.("webserver");
      if (fallback?.register !== undefined) return (entry) => fallback.register(entry);
    } catch {
      // ignored — reported by the caller
    }
    return undefined;
  })();

  /** Bound once `createRoutes` runs; until then every path answers 503. */
  let routeHandler;
  let disposeRoutes;
  /** Paths this mount actually registered — reported for diagnosis, not assumed. */
  const routePaths = [];

  if (routeRegistrar === undefined) {
    logger?.warn?.("workbuddy-lanes: no web server service available; the settings card will show a connection error. The lane providers are unaffected.");
  } else {
    const disposers = [];
    for (const path of [STATUS_PATH, ACCOUNTS_PATH, SAVE_PATH, REFRESH_MODELS_PATH, DIAGNOSE_PATH]) {
      try {
        disposers.push(
          routeRegistrar({
            kind: "exact",
            path,
            handler: (req, res) => {
              if (routeHandler === undefined) {
                res.writeHead?.(503, { "content-type": "application/json; charset=utf-8" });
                res.end?.(JSON.stringify({ ok: false, reason: "starting", message: "插件正在启动，请稍后刷新。" }));
                return true;
              }
              return routeHandler(req, res);
            },
          }),
        );
        routePaths.push(path);
      } catch (error) {
        logger?.warn?.(`workbuddy-lanes: route ${path} unavailable`, error);
      }
    }
    disposeRoutes = () => {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose?.();
        } catch {
          // best effort: the fiber is going away either way
        }
      }
    };
  }
  const lives_laneFailed = (id, message) => `workbuddy-lanes: lane "${id}" could not be built and will not serve: ${message}`;

  try {
    const api = await loadUpstream();
    /**
     * Build the per-region services for EVERY region, not just the ones a lane
     * already uses.
     *
     * WHY: these services are also what answers the card's account roster. With
     * the old "only for regions a lane mentions" rule, a fresh install had no
     * lane, therefore no service, therefore "本机 0 个账号" — and the card could
     * not offer the very accounts the user needs to create the first lane with.
     * Creating a store/catalog/client is cheap and does not open sockets; only
     * building a lane does.
     */
    for (const region of REGION_KEYS) {
      services[region] = createRegionServices(
        api,
        region,
        logger,
        // Resolved per roster below: the default rule needs the live model list.
        [],
        ctx,
        api.imageDefaultFor,
      );
    }
    /**
     * Build lanes INDIVIDUALLY.
     *
     * WHY ONE BAD LANE MUST NOT TAKE THE CARD DOWN. Building a lane opens its shim
     * and resolves a credential; either can fail for reasons specific to that lane
     * (an empty `order`, a revoked account, a transient transport error). Letting
     * that escape to the outer catch set `upstreamError`, which aborted `mount`
     * before the card routes were registered — so a single broken lane turned the
     * whole settings page into "HTTP 404", which reads as "the plugin is not
     * installed" and gives the user nothing to act on.
     *
     * A failed lane is now recorded and skipped: the surviving lanes serve traffic,
     * the card still loads, and the failure is visible where it can be fixed.
     */
    for (const lane of activeLanes(settings)) {
      try {
        mounted.push(await buildLane(api, lane, services[lane.region], logger, ctx));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        laneErrors.push({ id: lane.id, provider: lane.provider, region: lane.region, message });
        logger?.warn?.(lives_laneFailed(lane.id, message));
      }
    }
  } catch (error) {
    upstreamError = error;
    if (error instanceof UpstreamUnavailableError) {
      logger?.warn?.(`workbuddy-lanes: ${error.message}. The lane providers will not be registered until dsh-connect-workbuddy is installed and loadable.`);
    } else {
      logger?.error?.("workbuddy-lanes: failed to mount lanes", error);
    }
  }

  /** Register (or re-register) the adapters for the currently mounted lanes. */
  const publish = () => {
    registration?.dispose?.();
    registration = undefined;
    /**
     * ZERO LANES IS A NORMAL STATE, NOT AN ERROR.
     *
     * The host refuses an empty directory registration outright
     * (`dsh-llm/lib/index.js:1984`: "a configurable-provider registration must
     * declare at least one provider"), so calling it with `[]` throws inside the
     * fiber and the whole bundle fails to activate — which is exactly what a
     * first install looks like, because the config starts with no lanes.
     *
     * So nothing is registered when there is nothing to register. The host's
     * "no configurable providers" state already means "no provider", and an
     * earlier registration is withdrawn by the disposer above.
     */
    if (mounted.length === 0) {
      logger?.info?.("workbuddy-lanes: no lane is configured; nothing registered. Add a `lanes` entry to enable this bundle.");
      return;
    }
    const providers = mounted.map((entry) => entry.lane.provider);
    const adapters = new Map(mounted.map((entry) => [entry.lane.provider, entry.adapter.adapter]));
    // One adapter per provider: DSH's registry keys adapters by route, and a
    // lane is a route. The `handle.replace` path is not usable across providers
    // here because each lane owns a different set of models.
    for (const entry of mounted) {
      const handle = ctx.llm.registerAdapter([entry.lane.provider], entry.adapter.adapter);
      (registration ??= { handles: [], dispose() { for (const h of this.handles) h?.(); } }).handles.push(handle);
    }
    const directory = ctx.llm.registerConfigurableProviders?.(mounted.map((entry) => ({
      provider: entry.lane.provider,
      displayName: entry.lane.label,
      settingsNs: SETTINGS_NS,
      settingsPath: [],
      declared: false,
    })));
    if (directory !== undefined) registration.handles.push(directory);
    logger?.info?.(`workbuddy-lanes: registered ${providers.length} lane provider(s): ${providers.join(", ")}`);
  };

  if (upstreamError === undefined) publish();



  /**
   * The optional "adopt the model picker" step.
   *
   * Runs ONLY when the user turned it on. Its job is to withdraw the upstream
   * plugin's provider routes for the regions this bundle serves, so the model
   * picker shows one group per lane instead of lanes plus a duplicate pool.
   *
   * THE PREVIOUS VALUE IS REMEMBERED so the switch (and the disposer below) can
   * restore it. Without that, turning the option off would leave WorkBuddy
   * switched off with nothing on screen explaining why.
   *
   * A failure here never fails the mount: the lanes work either way, and the
   * fallback is a paste-ready YAML snippet in the log rather than a dead boot.
   */
  let adopted = [];
  /**
   * WHAT THE SWITCH ACTUALLY DID THIS MOUNT.
   *
   * WHY THIS EXISTS. Every failure mode of this feature is silent: `mutate` can
   * throw (caught as a warning), it can resolve without changing the document, or
   * the whole restore can be skipped. From the outside all three look identical —
   * "the picker still lists both groups" — and diagnosing it has meant reading
   * source and guessing. So each attempt is recorded here and reported through
   * /status and /diagnose, where the card and the user can actually see it.
   */
  let adoptReport = { at: undefined, wanted: undefined, attempts: [], error: undefined };

  const applyAdopt = async () => {
    const adopt = settings.adoptModelPicker;
    const settingsService = ctx.get?.("settings");
    /**
     * EVERY REGION THIS BUNDLE SERVES, not just the ones with a mounted lane.
     *
     * `mounted` only holds lanes that were BUILT, so a region whose lane failed to
     * build — or every region on a profile with no lanes yet — was skipped entirely:
     * the upstream provider stayed visible there and the switch looked half-applied.
     * The honest set is "regions a lane is CONFIGURED for", plus whatever `adopted`
     * already holds so a restore can always reach back.
     */
    const configured = activeLanes(settings).map((lane) => lane.region);
    const regions = [...new Set([...configured, ...adopted.map((entry) => entry.region)])];
    if (adopt?.enabled !== true) {
      /**
       * TURNING THE SWITCH OFF PUTS THE UPSTREAM PROVIDER BACK.
       *
       * TWO SOURCES, because one of them is empty on exactly the profiles that need
       * this most:
       *
       *   1. `remember` — the value observed before this plugin hid anything. Exact:
       *      a region the user had already switched off stays off.
       *   2. FALLBACK — every configured region whose provider is CURRENTLY hidden is
       *      turned back on. Needed because `remember` did not always exist: an older
       *      build wrote `enabled: false` without recording what it replaced, so on
       *      this profile `remember` is empty while the provider IS hidden. Treating
       *      an empty `remember` as "I never touched anything" left the provider off
       *      forever — the reported「取消了隐藏，但原先的 provider 依然没有出现」.
       *
       * WHY THE FALLBACK IS SAFE. It only ever runs when this plugin is being told to
       * STOP hiding, and it only ever turns a region ON. A user who genuinely wants a
       * region off can switch it off upstream afterwards — and once `remember` exists
       * (written by the enable branch below), that choice is honoured exactly.
       */
      /**
       * The decision is a PURE FUNCTION in upstream-provider.js, so the exact rules
       * (remembered value wins, including `false`; otherwise a currently-hidden
       * configured region goes back on) are testable without mounting a plugin.
       */
      const targets = restoreTargetsOf({
        remember: adopt?.remember,
        adopted,
        configured: activeLanes(settings).map((lane) => lane.region),
        row: findUpstreamSettingsRow(settingsService),
      });
      /**
       * THE OUTCOME IS VERIFIED, not assumed.
       *
       * A write can report success and still not land: `mutate` resolves once the
       * host accepted the op, and a settings document that is rebuilt from a patch
       * file can end up unchanged. So the value is READ BACK, and a mismatch is
       * logged with everything needed to diagnose it offline — because "the button
       * does nothing" is otherwise indistinguishable from "the button was never
       * reached".
       */
      logger?.info?.(`workbuddy-lanes: restore plan = ${JSON.stringify(targets)} (configured=${JSON.stringify(activeLanes(settings).map((lane) => lane.region))}, remembered=${JSON.stringify(adopt?.remember ?? null)})`);
      adoptReport = {
        at: Date.now(),
        wanted: false,
        attempts: [],
        error: undefined,
        hasSettingsService: settingsService !== undefined,
        plan: targets,
        configured: activeLanes(settings).map((lane) => lane.region),
      };
      for (const { region, to } of targets) {
        let result;
        try {
          result = await setUpstreamRegionEnabled({ settings: settingsService, region, enabled: to });
        } catch (error) {
          logger?.warn?.(`workbuddy-lanes: restoring the upstream provider for ${region} threw: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        if (result.ok === false) {
          adoptReport.attempts.push({ region, to, ok: false, reason: result.reason, detail: result.detail });
          logger?.warn?.(`workbuddy-lanes: could not restore the upstream provider for ${region} (${result.reason}${result.detail === undefined ? "" : `: ${result.detail}`}); set it back by hand if needed`);
          continue;
        }
        // Read it back: "ok" from mutate is not the same claim as "the value is now X".
        const after = regionEnabledOf(findUpstreamSettingsRow(settingsService), region);
        adoptReport.attempts.push({ region, to, ok: true, changed: result.changed === true, after });
        if (after !== to) {
          logger?.warn?.(
            `workbuddy-lanes: the restore write for ${region} reported ok but the settings still read ${String(after)} (wanted ${String(to)}). ` +
              `The host accepted the op without changing its document. Paste this into cordis.patch.yml's dsh-connect-workbuddy entry instead:\n\n${manualDisableSnippet(row?.ns ?? "dsh-connect-workbuddy", [region]).replace("enabled: false", "enabled: true")}\n`,
          );
        } else {
          logger?.info?.(`workbuddy-lanes: restored the upstream WorkBuddy provider for ${region}=${to} (verified)`);
        }
      }
      adopted = [];
      return;
    }
    const row = findUpstreamSettingsRow(settingsService);
    if (row === undefined) {
      logger?.warn?.("workbuddy-lanes: adoptModelPicker is on but the upstream package's settings entry was not found. The lane providers still work; the model picker will list both groups.");
      return;
    }
    /**
     * THE FIRST OBSERVED VALUE WINS, and it is persisted.
     *
     * On a reload the provider is ALREADY hidden by us, so reading "the current
     * value" now answers `false` — and remembering THAT would make "restore" a
     * no-op forever. An already-remembered region therefore keeps its original value,
     * which is the only reading that can put the user back where they started.
     */
    const remember = { ...(adopt?.remember ?? {}) };
    let rememberedChanged = false;
    for (const region of regions) {
      const current = regionEnabledOf(row, region);
      const result = await setUpstreamRegionEnabled({ settings: settingsService, region, enabled: false });
      if (result.ok === false) {
        logger?.warn?.(
          `workbuddy-lanes: adoptModelPicker could not withdraw the upstream provider for ${region} (${result.reason}${result.detail === undefined ? "" : `: ${result.detail}`}). ` +
            `Add this to cordis.patch.yml and reload instead:\n\n${manualDisableSnippet(row.ns, [region])}\n`,
        );
        continue;
      }
      if (current !== undefined && remember[region] === undefined) {
        remember[region] = current;
        rememberedChanged = true;
      }
      adopted.push({ region, previous: remember[region] ?? current ?? true });
      if (result.changed === true) {
        logger?.info?.(`workbuddy-lanes: withdrew the upstream WorkBuddy provider for ${region} (adoptModelPicker)`);
      }
    }
    /**
     * PERSIST WHAT WAS FOUND, so a later restart can put it back. A failure here is
     * logged and ignored: the provider is already hidden, which is what the user
     * asked for, and the only cost is that a future "off" may have to guess.
     */
    if (rememberedChanged && typeof settingsService?.mutate === "function") {
      const own = settingsService.describe?.().find((entry) => String(entry?.ns ?? "").includes("workbuddy-lanes"));
      if (own !== undefined) {
        try {
          await settingsService.mutate(own.ns, [{
            op: "set",
            path: ["adoptModelPicker"],
            value: { enabled: true, remember },
          }]);
          settings = { ...settings, adoptModelPicker: { enabled: true, remember } };
        } catch (error) {
          logger?.warn?.("workbuddy-lanes: could not persist the previous provider state; turning the switch off may not restore it", error);
        }
      }
    }
  };
  /**
   * WHEN THE SWITCH MAY RUN, and why the old guard was wrong twice over.
   *
   * IT USED TO REQUIRE `mounted.length > 0`, i.e. at least one lane BUILT. Two
   * problems with that:
   *
   *   1. TURNING IT OFF WAS GATED TOO. Restoring the upstream provider is a
   *      REPAIR — it must work even when nothing else does. Gating it on a healthy
   *      lane meant a user whose lane broke could not get their upstream provider
   *      back through the UI at all, while the switch showed "off".
   *   2. "NO LANE BUILT" IS NOT "NO LANE CONFIGURED". A lane can fail to build for a
   *      reason that has nothing to do with this switch (a transport the upstream
   *      could not open), and the user still wants the picker tidied.
   *
   * The genuine risk the original guard protected against is real and is kept:
   * hiding the upstream provider while the lanes cannot serve would leave the user
   * with NO WorkBuddy models at all. So the hazard is checked directly — on the
   * ENABLE path, and only there — instead of being inferred from a lane count.
   *
   * Additionally, an upstream that failed to LOAD is not a reason to refuse a
   * restore: the write lands in the settings document, which is exactly what the
   * next boot reads.
   */
  /**
   * DEFERRED OUT OF THE MOUNT TRANSACTION — this is the whole fix.
   *
   * `mutate` ends up in `configEditor.edit`, and that method wraps its own work in
   * `hmr.runExclusive(...)`. `runExclusive` rejects a call made from inside another
   * one — `AsyncLocalStorage` remembers that this async context is already a HMR
   * transaction — with exactly:
   *
   *     HMR transactions cannot be nested
   *
   * `mount()` runs INSIDE such a transaction: the host calls it while reconciling
   * this very profile patch. So every settings write from here failed, was caught by
   * the `.catch()` below, and surfaced only as「恢复写入被拒绝」— while the payload,
   * the volatile-path check and the readback were all correct. The bug was never the
   * content of the write; it was the MOMENT.
   *
   * `setTimeout(..., 0)` hands the work to a fresh macrotask, which starts a new
   * async context: the store is empty again, so the write runs as its own
   * transaction. Nothing else has to change — `applyAdopt` already handles its own
   * failures and records them for the card.
   *
   * WHY NOT `queueMicrotask`. A microtask inherits the current AsyncLocalStorage
   * context, so it would be refused for the same reason. Only a macrotask (or an
   * explicit `AsyncResource`) escapes.
   */
  /**
   * WHETHER THIS ASYNC CONTEXT IS INSIDE A HMR TRANSACTION.
   *
   * MEASURED, NOT ASSUMED. `setTimeout` does NOT escape `AsyncLocalStorage` — the
   * callback inherits the store of whoever scheduled it, so a deferred `mutate` from
   * inside `mount` is refused for exactly the same reason an immediate one is.
   * `AsyncResource.runInAsyncScope` does not escape it either (both measured against
   * the host's own `runExclusive`). What DOES work:
   *
   *   - `hmrService.executing.exit(fn)` — the HMR package's own escape hatch, and the
   *     one it uses itself in `watchConfig`;
   *   - an inbound HTTP request, whose handler runs in a fresh context.
   *
   * `executing` is a private field, so this reads it defensively and falls back to
   * RETRYING: the transaction is short (it is one reconcile pass), so a retry a
   * moment later usually lands outside it. Retrying is the honest fallback — it does
   * not pretend to know the internals, and it converges because transactions end.
   */
  const hmrService = (() => {
    try {
      return ctx.get?.("hmr");
    } catch {
      return undefined;
    }
  })();

  /** Run `task` outside any HMR transaction, if the service lets us. */
  const outsideTransaction = (task) => {
    const executing = hmrService?.executing;
    if (executing !== undefined && typeof executing.exit === "function") {
      try {
        return executing.exit(task);
      } catch {
        // Fall through to the plain call; the retry below still applies.
      }
    }
    return task();
  };

  /**
   * Apply the switch, retrying past the mount transaction.
   *
   * WHY RETRY RATHER THAN A SINGLE DEFERRED CALL. The failure is a NESTING check, and
   * nesting is transient: it is true only while the host is reconciling this profile
   * patch. A handful of attempts a few hundred milliseconds apart covers that window
   * without holding anything open.
   */
  const scheduleAdopt = (attempt = 0) => {
    const delays = [0, 250, 750, 2000];
    const delayMs = delays[Math.min(attempt, delays.length - 1)];
    const timer = setTimeout(() => {
      outsideTransaction(() => applyAdopt()).catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        const nested = /HMR transactions cannot be nested/u.test(message);
        if (nested && attempt + 1 < delays.length) {
          scheduleAdopt(attempt + 1);
          return;
        }
        adoptReport = { ...adoptReport, error: message };
        logger?.warn?.("workbuddy-lanes: adoptModelPicker failed", error);
      });
    }, delayMs);
    // A pending one-shot timer must not keep the process alive on its own.
    timer?.unref?.();
    return timer;
  };

  const wantsAdopt = settings.adoptModelPicker?.enabled === true;
  if (!wantsAdopt) {
    // OFF is always allowed: this can only ever put the upstream provider BACK.
    scheduleAdopt();
  } else if (mounted.length === 0) {
    logger?.warn?.(
      "workbuddy-lanes: adoptModelPicker is on but no lane could be built; leaving the upstream providers untouched " +
        "so the user still has WorkBuddy models. Fix the lane, then the switch will apply on the next reload.",
    );
  } else {
    scheduleAdopt();
  }


  /** Tear down every shim on dispose so a reload does not leak listening ports. */
  const dispose = async () => {
    disposeRoutes?.();
    // Give the upstream routes back. A bundle that vanished while holding
    // another plugin's provider off would be indistinguishable from a broken
    // install, so the disposer restores what it changed.
    for (const entry of adopted) {
      setUpstreamRegionEnabled({ settings: ctx.get?.("settings"), region: entry.region, enabled: entry.previous }).catch(() => {});
    }
    adopted = [];
    for (const entry of mounted) entry.shim.close?.().catch?.(() => {});
    mounted = [];
    registration?.dispose?.();
    registration = undefined;
  };
  /**
   * Register the disposer with the fiber.
   *
   * WHY THE EXTRA WRAPPER. Cordis's contract is that the callback returns the
   * CLEANUP function itself (`cordis/lib/index.js`: `if (typeof effect ===
   * "function") runner.collect(effect)`). Returning an async function looks
   * identical to `typeof`, but Cordis then CALLS it and collects the resulting
   * Promise as the disposable — and a Promise is not callable, so the release
   * throws `TypeError: Invalid effect`.
   *
   * So the outer arrow returns a SYNC cleanup that starts the async teardown and
   * cannot itself reject. The socket close is fire-and-forget at that point,
   * which is correct: the fiber is going away either way.
   */
  ctx.effect?.(() => () => {
    dispose().catch(() => {});
  }, "dsh-connect-workbuddy-lanes: listeners");

  /**
   * The card's read-only surface.
   *
   * Registered through the host webserver when one is present; absent in a
   * minimal composition, which is why everything below degrades instead of
   * throwing. The account roster is answered from the UPSTREAM store, so the
   * card never keeps a second list that could disagree with what will bill.
   */
  /**
   * This plugin's loader entry and its settings namespace.
   *
   * WHY NOT `settings.describe()`. That call only lists entries the HOST has
   * already built a form for, which requires the entry to carry a config block in
   * the profile patch file. An entry mounted only through the bundle's own
   * `cordis.patch.yml` insert has none — so `describe()` does not mention it, and
   * looking for it there is circular: we would need a config entry in order to
   * create the config entry.
   *
   * `configEditor.entries()` answers a different question — "which loader entries
   * exist" — and the entry IS there. Its `edit()` can add a missing config row
   * (`document.add` in dsh-config-editor), which is exactly the adoption step.
   *
   * @returns {{editor: object, entry: object}|undefined}
   */
  const locateOwnEntry = () => {
    let editor;
    try {
      editor = ctx.get?.("configEditor");
    } catch {
      return undefined;
    }
    if (editor === undefined || typeof editor.edit !== "function") return undefined;
    let rows;
    try {
      rows = editor.entries?.() ?? [];
    } catch {
      return undefined;
    }
    // The loader id is what the host uses as the settings namespace; match on it
    // first, then fall back to the package name, since a bundle may be mounted
    // under an id that differs from its package name.
    const entry = rows.find((row) => {
      const id = String(row?.options?.id ?? "");
      const name = String(row?.options?.name ?? "");
      return id === SETTINGS_NS || id.includes("workbuddy-lanes") || name === "dsh-connect-workbuddy-lanes";
    });
    if (entry === undefined) return undefined;
    return { editor, entry };
  };

  /**
   * Give this plugin a config block in the profile, once.
   *
   * WHY THIS EXISTS. A bundle mounted purely through its own patch insert has no
   * config row, so the host builds no settings form, so the card cannot save —
   * and the only way out was a manual YAML edit the user had to be told about.
   * The config editor can add the row itself, so the first save does it.
   *
   * It writes ONLY this plugin's own row, with ONLY the lanes the caller supplied;
   * every other row in the file is untouched by the editor's own additive path.
   *
   * @returns {Promise<{ok: boolean, reason?: string, detail?: string}>}
   */
  const adoptConfigEntry = async (lanes, adoptModelPicker) => {
    const located = locateOwnEntry();
    if (located === undefined) return { ok: false, reason: "own-entry-not-found" };
    try {
      await located.editor.edit(located.entry, () => ({
        lanes,
        ...(adoptModelPicker === undefined ? {} : { adoptModelPicker }),
      }));
    } catch (error) {
      return { ok: false, reason: "adopt-failed", detail: error instanceof Error ? error.message : String(error) };
    }
    return { ok: true };
  };

  /**
   * Adopt a config entry at BOOT, not only on the first save.
   *
   * WHY AT BOOT. The card's write route can create the row on demand, but until it
   * exists the host builds no settings form — so the panel renders with no way to
   * persist anything, which is precisely the "I can see it but cannot use it"
   * state. Creating the row here means the very first visit already has a place to
   * write.
   *
   * WHY IT IS SAFE TO DO UNATTENDED. It adds ONE row for this plugin, with the
   * lanes the plugin was just mounted with. It does not touch any other row, any
   * upstream setting, or any credential. If the editor refuses (an overridden
   * profile, a read-only install), the failure is logged and the card still offers
   * the paste-ready YAML — the user is never worse off than before.
   *
   * Runs after `publish()` so a plugin that failed to register never rewrites the
   * user's profile.
   */
  const adoptOnBoot = async () => {
    try {
      const settingsService = ctx.get?.("settings");
      if (settingsService !== undefined && typeof settingsService.mutate === "function") {
        let described;
        try {
          described = settingsService.describe();
        } catch {
          described = undefined;
        }
        const present = Array.isArray(described) && described.some((entry) => String(entry?.ns ?? "").includes("workbuddy-lanes"));
        if (present) return;
      }
      const result = await adoptConfigEntry(settings.lanes ?? []);
      if (result.ok === true) {
        logger?.info?.("workbuddy-lanes: created this plugin's config entry in the profile (first run)");
        return;
      }
      // Not an error the user must fix: the card still works read-only and shows
      // the manual snippet when a save is attempted.
      logger?.warn?.(
        "workbuddy-lanes: could not create a config entry (" + String(result.reason) +
          (result.detail === undefined ? "" : ": " + String(result.detail)) +
          "). Edits will not persist until the profile gains a lanes block.",
      );
    } catch (error) {
      logger?.warn?.("workbuddy-lanes: config-entry adoption failed", error);
    }
  };

  await adoptOnBoot();

  /**
   * The write path.
   *
   * Takes the lane list the card built and writes ONLY the `lanes` field, after
   * normalizing it exactly like a startup read would. Every other field of this
   * plugin's namespace is left untouched, and nothing belonging to the upstream
   * plugin is reachable from here.
   *
   * The settings service performs the merge inside the host, so a stale browser
   * mirror cannot replace the field — which is the failure `scope.set` alone is
   * prone to.
   *
   * @returns {{ok: boolean, lanes?: object[], value?: object, error?: string}}
   */
  const saveLanes = async (body) => {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return { ok: false, error: "body must be an object" };
    }
    if (!Array.isArray(body.lanes)) {
      return { ok: false, error: "body.lanes must be an array" };
    }
    // Normalize ONCE, at the top, before either write path can use it.
    //
    // WHY BEFORE THE ADOPTION BRANCH AND NOT NEXT TO THE MUTATE. The adoption path
    // (creating this plugin's own config row on first save) needs the normalized
    // list too, and a `const` declared below its first use is a temporal-dead-zone
    // ReferenceError — which surfaced as "Cannot access 'normalized' before
    // initialization" on the very first save.
    //
    // Normalizing here also means what lands on disk is what a restart would read:
    // an invalid provider name or a duplicate id is corrected now rather than
    // rejected later by the host's own validation with a worse message.
    const normalized = normalizeSettings({
      lanes: body.lanes,
      ...(body.adoptModelPicker === undefined ? {} : { adoptModelPicker: body.adoptModelPicker }),
    });
    const settingsService = ctx.get?.("settings");
    if (settingsService === undefined || typeof settingsService.mutate !== "function") {
      return { ok: false, error: "settings service unavailable" };
    }
    // The namespace is the plugin's loader entry id. The host derives it from how
    // the bundle was mounted, so it is NOT necessarily the constant above — and a
    // bundle mounted only through its own cordis.patch.yml insert has no CONFIG
    // entry in the profile at all, in which case this list does not contain us.
    //
    // That distinction matters for the error message: the fix is a one-line edit
    // in the user's profile, not "is the bundle enabled?".
    let described;
    try {
      described = settingsService.describe();
    } catch (error) {
      return { ok: false, error: "settings service unavailable: " + (error instanceof Error ? error.message : String(error)) };
    }
    const candidates = Array.isArray(described) ? described : [];
    const row = candidates.find((entry) => String(entry?.ns ?? "").includes("workbuddy-lanes"));
    if (row === undefined) {
      // Probe the config EDITOR directly: it knows every loader entry, including
      // ones the settings service does not expose a form for. If our entry is
      // there, the fix is a write through edit() rather than a manual YAML edit.
      let editorInfo;
      try {
        const editor = ctx.get?.("configEditor");
        const rows = editor?.entries?.() ?? [];
        editorInfo = rows.map((entry) => ({
          id: entry?.options?.id ?? null,
          name: entry?.options?.name ?? null,
          hasFiber: entry?.fiber !== undefined,
          state: entry?.fiber?.state ?? null,
          configKeys: entry?.options?.config === undefined ? null : Object.keys(entry.options.config),
        }));
      } catch (error) {
        editorInfo = { error: error instanceof Error ? error.message : String(error) };
      }
      // No settings row yet. Create one instead of telling the user to edit YAML:
      // the config editor can add the row, and this is the first save.
      /**
       * First-run adoption: create this plugin's config row.
       *
       * THE SWITCH MUST TRAVEL WITH THE LANES. This branch used to return
       * `{ lanes }` only — it dropped `adoptModelPicker` and still answered `ok: true`,
       * so the card showed the checkbox ticked while the profile gained no such field
       * and the upstream provider was never hidden. A success that silently discards
       * half the payload is worse than a failure: there is nothing to retry and
       * nothing to read.
       */
      const adopted = await adoptConfigEntry(normalized.lanes, normalized.adoptModelPicker);
      if (adopted.ok === true) {
        return {
          ok: true,
          adopted: true,
          lanes: normalized.lanes,
          ...(body.adoptModelPicker === undefined ? {} : { adoptModelPicker: normalized.adoptModelPicker }),
          value: {
            lanes: normalized.lanes,
            ...(body.adoptModelPicker === undefined ? {} : { adoptModelPicker: normalized.adoptModelPicker }),
          },
        };
      }
      return {
        ok: false,
        reason: "namespace-not-declared",
        adoptReason: adopted.reason,
        ...(adopted.detail === undefined ? {} : { adoptDetail: adopted.detail }),
        configEditorEntries: editorInfo,
        error:
          "this plugin has no settings entry in the host and could not create one (" +
          String(adopted.reason) + (adopted.detail === undefined ? "" : ": " + String(adopted.detail)) + "). " +
          "Add this block to your profile's cordis.patch.yml and restart: " +
          "- id: dsh-connect-workbuddy-lanes / name: dsh-connect-workbuddy-lanes / config: { lanes: [] }",
        knownNamespaces: candidates.map((entry) => String(entry?.ns ?? "")).filter((ns) => ns !== ""),
      };
    }
    try {
      // Two ops in ONE mutate: the write is atomic from the settings service's
      // point of view, so a lane list can never land without the switch it was
      // saved with.
      const ops = [{ op: "set", path: ["lanes"], value: normalized.lanes }];
      if (body.adoptModelPicker !== undefined) {
        ops.push({ op: "set", path: ["adoptModelPicker"], value: normalized.adoptModelPicker ?? { enabled: false } });
      }
      await settingsService.mutate(row.ns, ops);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }

    /**
     * APPLY the switch, not just store it.
     *
     * WHY THIS IS HERE. Storing `adoptModelPicker.enabled` only records an intention.
     * The thing that actually hides the upstream provider is `applyAdopt()`, which
     * flips `regions.<region>.enabled` in the UPSTREAM plugin's settings — and it used
     * to run only during mount. So the switch appeared to do nothing until the next
     * restart, which is indistinguishable from "the checkbox is broken".
     *
     * It runs after the write so the persisted state and the applied state agree; a
     * failure here is reported but does not roll back the preference, because the
     * next mount will retry it.
     */
    if (body.adoptModelPicker !== undefined) {
      settings = normalizeSettings({
        lanes: normalized.lanes,
        adoptModelPicker: normalized.adoptModelPicker,
      });
      /**
       * APPLIED LATER, NOT HERE — for the same reason as at mount.
       *
       * Saving this preference rewrites the profile patch, and the host reconciles
       * that by reloading THIS plugin. The reload is a HMR transaction, so a
       * `mutate` issued from inside this handler raced it and was refused with
       * "HMR transactions cannot be nested". Deferring means the write happens after
       * the reload settles, in a context that is not already inside one.
       *
       * The response therefore reports the preference as SAVED and the application
       * as PENDING. Claiming it was applied would be the same lie this switch has
       * told three times.
       */
      scheduleAdopt(0);
    }
    return {
      ok: true,
      lanes: normalized.lanes,
      ...(body.adoptModelPicker === undefined ? {} : { adoptModelPicker: normalized.adoptModelPicker }),
      value: {
        lanes: normalized.lanes,
        ...(body.adoptModelPicker === undefined ? {} : { adoptModelPicker: normalized.adoptModelPicker }),
      },
    };
  };

  /**
   * Re-read every lane's roster, optionally limited to one region.
   *
   * Each mounted lane owns its own runtime, so this refreshes the runtimes that
   * are actually serving traffic — no restart, and no second copy of the model
   * list to keep in sync.
   */
  const refreshLaneModels = async (region) => {
    const out = [];
    for (const entry of mounted) {
      if (region !== undefined && entry.lane.region !== region) continue;
      try {
        const models = await entry.runtime.refreshModels();
        out.push({ lane: entry.lane.id, ok: true, models });
      } catch (error) {
        out.push({ lane: entry.lane.id, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return out;
  };

  routeHandler = createRoutes({
    save: saveLanes,
    /**
     * WHAT THE SERVER SEES for the "hide the upstream provider" switch.
     *
     * WHY THIS IS A ROUTE AND NOT A LOG LINE. The failure has exactly one visible
     * symptom — the picker still lists both groups — and at least four causes: no
     * settings service in this fiber, no upstream row, a host that accepts the op
     * and drops it, or a restore that was never reached. They need different fixes,
     * and each release so far guessed at a different one. This answers the question
     * directly, from the process that owns the write.
     */
    diagnose: async () => {
      const settingsService = ctx.get?.("settings");
      const row = findUpstreamSettingsRow(settingsService);
      const configured = activeLanes(settings).map((lane) => lane.region);
      const regions = {};
      if (row !== undefined) {
        for (const region of REGION_KEYS) {
          const enabled = regionEnabledOf(row, region);
          if (enabled !== undefined) regions[region] = enabled;
        }
      }
      return {
        ok: true,
        settingsService: settingsService === undefined
          ? "missing"
          : { hasDescribe: typeof settingsService.describe === "function", hasMutate: typeof settingsService.mutate === "function" },
        upstream: row === undefined ? null : { ns: row.ns, regions },
        switch: settings.adoptModelPicker ?? { enabled: false },
        configuredRegions: configured,
        mountedLanes: mounted.map((entry) => ({ id: entry.lane.id, region: entry.lane.region })),
        /**
         * What turning the switch OFF would do right now. This is the decision the
         * card cannot compute (it cannot see the upstream row) and the one that has
         * been wrong twice.
         */
        restorePlan: restoreTargetsOf({
          remember: settings.adoptModelPicker?.remember,
          adopted: [],
          configured,
          row,
        }),
        /**
         * What turning it ON would do — i.e. the regions currently listed by the
         * picker that this plugin would withdraw.
         */
        withdrawPlan: configured.filter((region) => regions[region] !== false),
        /** What the LAST mount actually attempted — the answer to "was it even reached". */
        lastAdopt: adoptReport,
      };
    },
    refreshModels: refreshLaneModels,
    describe: (options) => describeInternal(options),
    /**
     * The account roster WITH credits and the last probe verdict.
     *
     * WHY THE CREDITS LIVE HERE AND NOT ONLY IN `/status`. The editor's table is
     * built from this roster, while the ranking comes from `/status`. When the two
     * were fetched independently, a failure in `/status`'s measurement left every
     * credit cell blank even though the roster was fine — and the blank was
     * indistinguishable from "these accounts have no balance".
     *
     * Reading once, here, gives the editor one source for "who exists, what are
     * they worth, can they serve".
     *
     * IT REUSES THE REGION'S MEASUREMENT, it does not start its own. `/status` has
     * just read the same balances for the same accounts (see `service.measure`);
     * calling the billing endpoint a second time per account bought nothing and
     * doubled the panel's load. With the shared round the two routes differ only in
     * how they PRESENT the facts, which is the only thing that was ever different.
     *
     * `?refresh=1` (the card's explicit 刷新) still forces a new round, so a real
     * re-read is always available.
     */
    accounts: async (region, options = {}) => {
      const service = services[region];
      if (service === undefined) return [];
      const rows = await service.store.accounts().catch(() => []);
      const measured = await service.measure({ refresh: options.refresh === true });
      return rows.map((row) => {
        const entry = measured.get(row.id) || {};
        return {
          id: row.id,
          accountName: row.accountName,
          domain: row.domain,
          ...(row.tokenExpiresAtMs === undefined ? {} : { tokenExpiresAtMs: row.tokenExpiresAtMs }),
          ...(entry.credits === undefined ? {} : { credits: entry.credits }),
          ...(entry.probe === undefined ? {} : { probe: entry.probe }),
          ...(entry.creditError === undefined ? {} : { creditError: entry.creditError }),
        };
      });
    },
  });
  /**
   * Register the card's read-only routes.
   *
   * THE SERVICE IS `ctx.webServer` AND THE METHOD IS `register` — not
   * `ctx.get("webserver").route()`. The upstream plugin registers its sixteen
   * card routes the same way (`ctx.webServer.register(entry)` inside an effect),
   * which is how this was identified after the first attempt silently registered
   * nothing and every card fetch answered 404.
   *
   * Both spellings are attempted so a host that exposes only one of them still
   * serves the card; the failure is logged rather than thrown, because a missing
   * card is not worth failing the provider half over.
   */
  /**
   * What the UPSTREAM plugin currently has, per region, or undefined when the row
   * cannot be read. Used only for reporting — never for a write decision.
   */
  function describeUpstreamProvider() {
    try {
      const row = findUpstreamSettingsRow(ctx.get?.("settings"));
      if (row === undefined) return undefined;
      const regions = {};
      for (const region of REGION_KEYS) {
        const enabled = regionEnabledOf(row, region);
        if (enabled !== undefined) regions[region] = enabled;
      }
      return { ns: row.ns, regions };
    } catch {
      return undefined;
    }
  }
  async function describeInternal(options = {}) {
    if (upstreamError !== undefined) {
      return {
        ok: false,
        reason: upstreamError.reason ?? "mount-failed",
        message: upstreamError.message,
        upstream: null,
        lanes: [],
      };
    }
    // Pick up a selection changed in the upstream card while we were mounted.
    for (const service of Object.values(services)) {
      service.syncSelection?.();
    }
    return {
      ok: true,
      upstream: { version: (await loadUpstream()).version },
      /**
       * `refresh` is the only thing that may start a balance round here; every other
       * call peeks at the last one so the panel paints immediately.
       */
      lanes: await Promise.all(mounted.map((entry) => entry.runtime.describe({ refresh: options.refresh === true }))),
      /** The saved switches, so the card can render their current state. */
      settings: {
        adoptModelPicker: settings.adoptModelPicker ?? { enabled: false },
        /**
         * THE UPSTREAM PROVIDER'S ACTUAL STATE, per region — not this plugin's
         * intention.
         *
         * WHY THE DISTINCTION MATTERS. The card used to render the checkbox purely
         * from the SAVED INTENTION. When the write to the upstream settings failed —
         * which it did, for the two reasons fixed alongside this — the box stayed
         * ticked and the model picker still listed both groups. The user had no way to
         * tell "hidden" from "we tried and failed", which is the report this answers.
         *
         * `undefined` means "could not read it", never "off": a host without the
         * upstream settings entry must not be reported as having the provider hidden.
         */
        upstreamProvider: describeUpstreamProvider(),
        /** What the "hide the upstream provider" switch actually did this mount. */
        adoptReport,
      },
      /**
       * Lanes that exist in the config but could not be built.
       *
       * Reported HERE rather than only in the log, because a silently missing lane
       * looks identical to a lane the user never created — and a card that renders
       * two lanes while the config holds three invites exactly the wrong conclusion
       * ("my edit was lost").
       */
      laneErrors: laneErrors.slice(),
    };
  }

  return {
    /**
     * Release every listening socket and provider route.
     *
     * The host calls this through the fiber effect on unload; it is also exposed
     * here because a caller that mounted the plugin directly (a test, or a
     * one-shot script) otherwise has no way to stop the shims, and the process
     * never exits. Idempotent.
     */
    dispose,
    /** The card routes this mount registered, in registration order. */
    routePaths,
    /** Read-only status for the card and for tests. */
    describe: describeInternal,
    /** Re-normalize a settings write and report what would change. */
    preview(next) {
      const normalized = normalizeSettings(next);
      return {
        settings: normalized,
        willRegister: activeLanes(normalized).map((lane) => lane.provider),
        dropped: normalized.lanes.length !== (Array.isArray(next?.lanes) ? next.lanes.length : 0),
      };
    },
    get settings() {
      return settings;
    },
    get mountedLanes() {
      return mounted.map((entry) => entry.lane);
    },
    get upstreamError() {
      return upstreamError;
    },
  };
}

/**
 * The host entry point.
 *
 * WHY THIS WRAPPER EXISTS — and why it returns NOTHING.
 *
 * Cordis treats a plugin's `apply` return value as an EFFECT and validates it
 * (cordis/lib/index.js:455-462):
 *
 *     const effect = runner.execute.call(this);
 *     if (typeof effect === "function") return runner.collect(effect);
 *     else if (isNullable(effect)) {}
 *     else if (isObject(effect) && "then" in effect) return effect.then(safeCollect);
 *
 * where `isNullable` is `value === null || value === undefined`
 * (@deepseek-ai/cosmokit). `apply` is async, so its result is a Promise: the
 * runtime takes the "then" branch and hands the RESOLVED VALUE to `safeCollect`,
 * which accepts only a function or null/undefined. Returning our API object
 * therefore threw `TypeError: Invalid effect` — after mounting had already
 * succeeded, which is why the message looked unrelated to anything we wrote.
 *
 * So `apply` returns nothing, and callers that need the API (tests, the card)
 * use `mount`. Cleanup is still registered through `ctx.effect` inside `mount`,
 * which is the documented way to own it.
 */
export function apply(ctx, rawConfig) {
  // Two layers of containment, on purpose:
  //   - `mount` already turns expected failures (upstream missing, a bad batch of
  //     lanes) into a reported state rather than a throw;
  //   - this wrapper catches whatever is left, because a throw out of `apply`
  //     fails the whole fiber and the user loses the settings card — the one
  //     screen that could tell them what went wrong.
  // The promise is never handed back to Cordis: it is OUR async work, not an
  // effect (see above).
  mount(ctx, rawConfig).then(
    (api) => {
      lastMount = api;
      liveMounts.push(api);
      lastMountOutcome = { ok: true, at: Date.now(), routes: api.routePaths ?? [] };
      ctx.logger?.info?.("workbuddy-lanes: mounted; routes: " + JSON.stringify(api.routePaths ?? []));
    },
    (error) => {
      ctx.logger?.error?.("workbuddy-lanes: mount failed", error);
    },
  ).catch((error) => {
    try {
      ctx.logger?.error?.("workbuddy-lanes: mount failure reporting failed", error);
    } catch {}
  });
}

/** The most recent successful mount, for diagnostics. */
export let lastMount;

/**
 * The outcome of the most recent `apply` call, and the routes it registered.
 *
 * WHY THIS IS EXPORTED. When the card answers 404, the only question worth asking is
 * "did mount finish, and did it register routes?" — and without a record the answer
 * is a guess. A test or a one-shot script can read this instead of inferring it.
 */
export let lastMountOutcome;

/**
 * Every mount this process has produced and not yet released.
 *
 * WHY THIS EXISTS. `apply` returns nothing and swallows its own promise, so a
 * caller (a test, a one-shot script, a host that reloads the plugin without
 * disposing the old fiber) has no handle on the listening sockets it opened.
 * Without this list those sockets outlive the caller and the process never
 * exits. `releaseAllMounts` is the escape hatch; the host's own fiber effect
 * still disposes normally and is unaffected.
 */
const liveMounts = [];

/** Dispose every mount that `apply` started and that nobody has released yet. */
export async function releaseAllMounts() {
  const pending = liveMounts.splice(0);
  for (const api of pending) {
    try {
      await api.dispose?.();
    } catch {
      // A failing teardown must not stop the rest from being released.
    }
  }
  lastMount = undefined;
}

export { normalizeSettings, activeLanes, providerIdOf };

export default { name, inject, apply };
