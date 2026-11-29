/**
 * Loopback routes the settings card uses.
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

/**
 * Whether a request came from this machine.
 *
 * Same policy as the upstream card: a route that can enumerate account names must
 * not be readable from another origin. The check is on Host AND Origin because
 * neither alone is sufficient — Origin is absent on some same-origin GETs, and
 * Host is attacker-controlled in a DNS-rebinding attempt.
 */
export function isLoopbackRequest(req) {
  const host = req.headers.host ?? "";
  const origin = req.headers.origin;
  const loopbackHost = isLoopbackHostname(hostNameOf(host));
  if (!loopbackHost) return false;
  if (origin === undefined) return true;
  try {
    const parsed = new URL(origin);
    const originHost = parsed.hostname.toLowerCase();
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

/** A JSON response with the security headers a loopback read should carry. */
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
export function createRoutes({ describe, accounts }) {
  return async function handle(req, res) {
    const url = req.url ?? "/";
    const path = url.split("?")[0];
    if (path !== STATUS_PATH && path !== ACCOUNTS_PATH) return false;
    if (!isLoopbackRequest(req)) {
      json(res, 403, { error: "loopback-only" });
      return true;
    }
    if (req.method !== "GET") {
      json(res, 405, { error: "method not allowed" });
      return true;
    }
    try {
      if (path === STATUS_PATH) {
        json(res, 200, await describe());
        return true;
      }
      const region = new URL(url, "http://localhost").searchParams.get("region") ?? "cn";
      json(res, 200, { region, accounts: await accounts(region) });
    } catch (error) {
      json(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
    return true;
  };
}

/**
 * The hostname part of an authority, without the port.
 *
 * `Host` is an authority (`name:port`), and an IPv6 authority keeps its
 * brackets (`[::1]:3080`). Splitting on the FIRST colon would cut an IPv6
 * literal in half, so that form is handled before the generic split.
 */
export function hostNameOf(authority) {
  const value = String(authority ?? "").trim().toLowerCase();
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return end === -1 ? value : value.slice(1, end);
  }
  const colon = value.indexOf(":");
  return colon === -1 ? value : value.slice(0, colon);
}

/**
 * Whether a hostname names this machine.
 *
 * Both `::1` and `[::1]` are accepted because URL parsing and header values
 * disagree on the brackets across Node versions, and a loopback check that
 * flips with the runtime is worse than one that is slightly permissive about a
 * spelling only this machine can produce.
 */
export function isLoopbackHostname(hostname) {
  const value = String(hostname ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  return value === "127.0.0.1" || value === "localhost" || value === "::1" || value === "0:0:0:0:0:0:0:1";
}
