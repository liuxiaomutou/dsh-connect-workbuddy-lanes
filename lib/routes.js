/**
 * Loopback-adjacent routes the settings card uses.
 *
 * WHY THESE ARE SEPARATE FROM THE PROVIDER PLUGIN'S ROUTES. The upstream plugin
 * already owns `/plugins/dsh-connect-workbuddy/*`. Sharing that prefix would mean
 * two fibers answering one path space, and a 404 from the wrong one would look
 * like a bug in this plugin. Everything here lives under
 * `/plugins/dsh-connect-workbuddy-lanes/*`.
 *
 * THE READ-ONLY RULE. Every route here only reads. Reordering lives in this
 * plugin's own settings, which the host's settings service writes; no route
 * below may touch the upstream vault, the upstream settings, or the upstream
 * probe file. That separation is what lets the upstream plugin be upgraded (or
 * replaced) without this bundle's write surface changing.
 */

export const ROUTE_PREFIX = "/plugins/dsh-connect-workbuddy-lanes";
export const STATUS_PATH = `${ROUTE_PREFIX}/status`;
export const ACCOUNTS_PATH = `${ROUTE_PREFIX}/accounts`;
export const SAVE_PATH = `${ROUTE_PREFIX}/save`;
export const REFRESH_MODELS_PATH = `${ROUTE_PREFIX}/models/refresh`;
/**
 * Read-only diagnostics for the "hide the upstream provider" switch.
 *
 * WHY THIS EXISTS. That switch writes ANOTHER plugin's settings document, and the
 * only symptom of a failed write is "the model picker still lists both groups" —
 * which cannot be told apart from "the switch was never reached", "the host refused
 * the op", or "the op was accepted and dropped". Each needs a different fix, and
 * guessing between them has already cost two releases.
 *
 * So this reports what the SERVER sees: whether a settings service exists, which
 * row the upstream lives in, the region flags as read back, the saved switch, and
 * what a restore would decide. It never writes.
 */
export const DIAGNOSE_PATH = `${ROUTE_PREFIX}/diagnose`;

/**
 * Whether a request is safe to answer for the settings card.
 *
 * WHAT THIS IS AND IS NOT. These routes expose account NAMES and credit totals
 * and nothing that spends credit, and they are registered on the HOST's web
 * server — which the deployer may bind to a LAN address or front with a reverse
 * proxy. So "loopback only" cannot be the rule: behind a proxy the socket always
 * lands on 127.0.0.1 while the browser addresses the public authority, and a
 * strict check makes every card fetch answer 403. The upstream plugin documents
 * exactly this failure and solves it with a deployer-declared trusted-host list.
 *
 * So the rule here is narrower and honest: refuse a Host that no real deployment
 * can use, and refuse an Origin that addresses something else. A browser on
 * attack.example.com cannot forge Host for a same-origin GET, and a cross-origin
 * fetch carries its own Origin — those are the two cases that matter for a
 * read-only surface.
 *
 * This is NOT authentication and does not pretend to be: any local process can
 * forge both headers. It is the minimum for a surface that only reads.
 */
export function isLoopbackRequest(req) {
  const host = req.headers.host ?? "";
  const origin = req.headers.origin;

  // HTTP/1.1 requires Host. A missing value is a malformed call, not a page.
  if (host === "") return false;

  // A cross-origin read carries its Origin; if it names a different authority
  // than the one being addressed, it is not our page.
  if (origin !== undefined && origin !== "") {
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    if (!sameAuthority(parsed, host)) return false;
  }

  // Reject the spellings that can never be a real deployment: an empty name, and
  // a wildcard bind echoed back by a client.
  const name = hostNameOf(host);
  if (name === "" || name === "0.0.0.0" || name === "::") return false;
  return true;
}

/**
 * Whether an Origin URL addresses the same host as the Host header.
 *
 * `localhost` and `127.0.0.1` count as the same machine: a proxy may rewrite one
 * to the other, and refusing that would break the card for no security gain.
 */
function sameAuthority(parsedOrigin, hostHeader) {
  const originName = hostNameOf(parsedOrigin.host);
  const headerName = hostNameOf(hostHeader);
  if (originName === "" || headerName === "") return false;
  if (originName === headerName) return true;
  return isLoopbackHostname(originName) && isLoopbackHostname(headerName);
}

/** Read a request body as UTF-8 with a hard size ceiling. */
function readBody(req, limitBytes = 262144) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** A JSON response with the headers a read-only surface should carry. */
export function json(res, status, body) {
  const text = `${JSON.stringify(body)}\n`;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

/**
 * Build the handler pair.
 *
 * @param {object} deps
 * @param {() => Promise<object>} deps.describe - the plugin's own status.
 * @param {(region:string) => Promise<Array<object>>} deps.accounts - the account
 *   roster, read straight from the upstream credential store.
 * @returns {(req, res) => Promise<boolean>} resolves true when it handled the request.
 */
export function createRoutes({ describe, accounts, save, refreshModels, diagnose }) {
  return async function handle(req, res) {
    const url = req.url ?? "/";
    const path = url.split("?")[0];
    if (path !== STATUS_PATH && path !== ACCOUNTS_PATH && path !== SAVE_PATH && path !== REFRESH_MODELS_PATH && path !== DIAGNOSE_PATH) return false;
    if (!isLoopbackRequest(req)) {
      json(res, 403, { error: "origin-not-allowed" });
      return true;
    }

    /**
     * The write route.
     *
     * WHY A HOST ENDPOINT RATHER THAN ONLY `scope.set`. The browser's settings
     * mirror can be stale, and `scope.set(field, value)` sends the WHOLE field
     * built on the client, which the host stores verbatim — a stale mirror
     * therefore replaces the field instead of merging into it. Writing through
     * the host lets the merge happen next to the authoritative value, which is
     * exactly what the upstream plugin does with its own `/__save` route.
     *
     * POST only, and the body must be JSON: a cross-site HTML form cannot send
     * that content type without a preflight, so this is the write-side boundary.
     */
    if (path === SAVE_PATH) {
      if (req.method !== "POST") {
        json(res, 405, { error: "method not allowed" });
        return true;
      }
      const contentType = String(req.headers["content-type"] ?? "");
      if (!contentType.toLowerCase().includes("application/json")) {
        json(res, 415, { error: "Content-Type must be application/json" });
        return true;
      }
      let raw = "";
      try {
        raw = await readBody(req);
      } catch (error) {
        json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        return true;
      }
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        json(res, 400, { error: "body must be JSON" });
        return true;
      }
      try {
        const outcome = await save(body);
        json(res, outcome.ok === true ? 200 : 409, outcome);
      } catch (error) {
        json(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
      return true;
    }

    /**
     * Ask every mounted lane to re-read its model roster.
     *
     * POST rather than GET because it causes an upstream read — the same reason
     * the save route is POST. Optional `?region=` limits it to one region.
     */
    if (path === REFRESH_MODELS_PATH) {
      if (req.method !== "POST") {
        json(res, 405, { error: "method not allowed" });
        return true;
      }
      if (typeof refreshModels !== "function") {
        json(res, 503, { ok: false, error: "model refresh unavailable" });
        return true;
      }
      const region = new URL(url, "http://localhost").searchParams.get("region") ?? undefined;
      try {
        json(res, 200, { ok: true, lanes: await refreshModels(region) });
      } catch (error) {
        json(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
      return true;
    }

    if (req.method !== "GET") {
      json(res, 405, { error: "method not allowed" });
      return true;
    }
    try {
      if (path === DIAGNOSE_PATH) {
        json(res, 200, typeof diagnose === "function" ? await diagnose() : { error: "diagnostics unavailable" });
        return true;
      }
      if (path === STATUS_PATH) {
        /**
         * `?refresh=1` re-measures; without it the document is built from whatever
         * the region last read. That is the difference between "open the panel /
         * poll the chip" (must be instant) and "press 刷新" (may cost upstream
         * calls).
         */
        const params = new URL(url, "http://localhost").searchParams;
        json(res, 200, await describe({ refresh: params.get("refresh") === "1" }));
        return true;
      }
      const params = new URL(url, "http://localhost").searchParams;
      const region = params.get("region") ?? "cn";
      /**
       * `?refresh=1` asks for a NEW balance round instead of the cached one.
       *
       * The card's own 刷新 button used to be unable to say that: both routes read
       * whatever the region had measured, so pressing 刷新 could show a five-second
       * old number and look broken. The flag is the difference between "open the
       * panel" (cheap, shared) and "read the balances again" (deliberate).
       */
      const refresh = params.get("refresh") === "1";
      json(res, 200, { region, accounts: await accounts(region, { refresh }) });
    } catch (error) {
      json(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
    return true;
  };
}

/**
 * The hostname part of an authority, without the port.
 *
 * `Host` is an authority (`name:port`), and an IPv6 authority keeps its brackets
 * (`[::1]:3080`). Splitting on the FIRST colon would cut an IPv6 literal in half,
 * so that form is handled before the generic split.
 */
export function hostNameOf(authority) {
  const value = String(authority ?? "").trim().toLowerCase();
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return end === -1 ? value.slice(1) : value.slice(1, end);
  }
  const colon = value.indexOf(":");
  return colon === -1 ? value : value.slice(0, colon);
}

/**
 * Whether a hostname names this machine.
 *
 * Both `::1` and `[::1]` are accepted because URL parsing and header values
 * disagree on the brackets across Node versions, and a loopback check that flips
 * with the runtime is worse than one that is slightly permissive about a
 * spelling only this machine can produce.
 */
export function isLoopbackHostname(hostname) {
  const value = String(hostname ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  return value === "127.0.0.1" || value === "localhost" || value === "::1" || value === "0:0:0:0:0:0:0:1";
}
