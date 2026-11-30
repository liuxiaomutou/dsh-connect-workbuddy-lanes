/**
 * Resolving the host's durable attachment service for one lane adapter.
 *
 * WHY THIS IS ITS OWN MODULE. It is the single point where a lane either supports
 * images or silently does not, and the failure it prevents surfaces far away:
 * pi-ai throws
 *
 *   pi-ai image input requires the durable attachment service
 *
 * from deep inside its stream loop, naming a service that — in the failing case —
 * was installed and working the whole time. Keeping the resolution here makes it
 * testable against a faithful stand-in for Cordis's two reads, without mounting a
 * host or loading the upstream plugin.
 */

/**
 * The attachment service an adapter should use, or undefined when there is none.
 *
 * TWO PROPERTIES, EACH LOAD-BEARING:
 *
 *   1. IT MUST BE READ LIVE. The host registers the service during boot, which can
 *      finish after this plugin mounts. A value captured at construction time stays
 *      `undefined` for the life of the process on a slow start — the original bug.
 *
 *   2. IT MUST TOLERATE A NOT-YET-ACTIVE PROVIDER. `ctx.get(name)` DEFAULTS TO
 *      STRICT (`get(name, strict = true)`) and only returns implementations whose
 *      fiber is already ACTIVE. The profile mounts `attachment-local` and this
 *      plugin from the same patch batch, so an image sent early finds the service
 *      REGISTERED but its fiber not yet committed; the strict read answers
 *      `undefined` and pi-ai refuses the request. `ctx.get(name, false)` returns
 *      the registered implementation — the "known but not live" case the flag
 *      exists for.
 *
 * MEASURED, not assumed: with the real Cordis, a provider and a consumer mounted
 * from one batch give `undefined` under the default read and the service under
 * `false`; once the provider's fiber commits, both reads succeed. A live read alone
 * therefore does not fix this — the fallback is required.
 *
 * STRICT WINS WHEN IT CAN. The strict read is the honest one, so it is tried first
 * and the fallback only runs when it failed. A host that genuinely lacks the
 * service still gets `undefined` from both, which the caller reports as "images
 * unsupported" instead of pretending.
 *
 * A service object that exists but cannot read an image request is treated as
 * absent: handing it on only moves the failure deeper, where it reads as "this
 * model does not support images".
 *
 * @param {object} ctx - the plugin's Cordis context.
 * @param {object} [logger] - host logger (warn/info are used; both optional).
 * @returns {object|undefined} the attachment service, ready to pass to pi-ai.
 */
export function resolveAttachmentService(ctx, logger) {
  try {
    let service = ctx.get?.("attachments");
    if (service === undefined) {
      /**
       * The fallback is announced, not silent. "Registered but not active yet" is a
       * real startup state worth one line in the log: if image requests ever DO fail
       * afterwards, the reader needs to know the service was found in this state.
       */
      const registered = ctx.get?.("attachments", false);
      if (registered !== undefined) {
        logger?.info?.(
          "workbuddy-lanes: attachments service is registered but its fiber is not active yet; using the registered implementation so image input is not refused",
        );
        service = registered;
      }
    }
    if (service === undefined) {
      logger?.warn?.("workbuddy-lanes: attachments service is not visible from this plugin's context (image input will be refused)");
      return undefined;
    }
    if (typeof service.readImageRequest !== "function") {
      logger?.warn?.(
        "workbuddy-lanes: attachments service is present but has no readImageRequest (" +
          Object.keys(service).slice(0, 8).join(",") + "); image input will be refused",
      );
      return undefined;
    }
    return service;
  } catch (error) {
    logger?.warn?.("workbuddy-lanes: attachments lookup threw: " + (error instanceof Error ? error.message : String(error)));
    return undefined;
  }
}
