// Client entry for dsh-connect-workbuddy-lanes.
//
// WHY THIS IS WRAPPED IN __ModuleLoader__.load. The host does not evaluate this
// file as a plain ES module. It fetches it as a browser script and expects the
// script to CALL `window.__ModuleLoader__.load({ id, factory })` synchronously;
// a module that merely `export`s things loads "without registering" and the host
// reports exactly:
//
//   client-modules: could not load "dsh-connect-workbuddy-lanes": ...
//   loaded without registering "dsh-connect-workbuddy-lanes" via _ModuleLoader_.load
//
// So the file is CommonJS-shaped inside the factory: React (and anything else the
// host provides) arrives through the `require` argument, and the plugin table is
// what `module.exports` ends up holding.
window.__ModuleLoader__.load({
  id: "dsh-connect-workbuddy-lanes",
  factory(require) {
    var module = { exports: {} };
    var exports = module.exports;
    var React = require("react");
    /**
     * react-dom is OPTIONAL, and must not be a hard require.
     *
     * The panel is portaled to document.body when createPortal is available, and
     * rendered in place otherwise — a readout that is slightly clipped still beats
     * a plugin that fails to load because one specifier was missing. A hard
     * `require("react-dom")` at factory time would take the whole card down with
     * it on any host that does not expose it.
     */
    var ReactDOM;
    try {
      ReactDOM = require("react-dom");
    } catch {
      ReactDOM = undefined;
    }
    // ───────────────────────────────────────────────────────────────────────
    // Read/write card for the lane settings.
    //
    // THE ONE WRITE THIS CARD PERFORMS is this plugin's own `lanes` field. It
    // never touches the upstream vault, the upstream settings or the probe file —
    // that separation is what lets the upstream plugin be upgraded freely.
    //
    // WHY THE RANKING IS STILL READ-ONLY. The order on screen comes from the host,
    // where the upstream `rankPool` computed it. The card only edits the ORDER
    // INPUT (a lane's `order` / `mode` / `pinned`) and shows the resulting ranking,
    // so what you see is always what will bill.
    // ───────────────────────────────────────────────────────────────────────

    const ROUTE_PREFIX = "/plugins/dsh-connect-workbuddy-lanes";
    const SETTINGS_FIELD = "lanes";

    /**
     * GET a route, retrying while the plugin is being RELOADED.
     *
     * WHY RETRY IS REQUIRED, NOT DEFENSIVE. Saving lanes writes the profile, which
     * makes the host reconcile the patch file — that tears down this plugin's fiber
     * and mounts a new one. Its routes are owned by the fiber, so for the length of
     * that reload the paths genuinely do not exist and answer 404.
     *
     * The card calls `reload()` the instant the save reports success, which lands
     * squarely in that window. Reporting "HTTP 404 / the plugin is not enabled" at
     * that moment is wrong twice over: the save DID succeed, and the plugin IS
     * installed. So a 404 or 503 here means "reloading, try again" — a bounded
     * number of times, after which the honest error is surfaced.
     *
     * A 500 or a 403 is NOT retried: those mean something real is wrong and waiting
     * will not change it.
     */
    async function getJson(path, options) {
      const attempts = (options && options.retries !== undefined) ? options.retries + 1 : 1;
      const delayMs = (options && options.delayMs) || 250;
      let lastError;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (attempt > 0) await new Promise(function (resolve) { setTimeout(resolve, delayMs); });
        const response = await fetch("" + ROUTE_PREFIX + path, {
          headers: { accept: "application/json" },
          credentials: "same-origin",
        });
        if (response.ok) return response.json();
        lastError = new Error("HTTP " + response.status);
        // 404 = the fiber is gone (reloading); 503 = it is back but still starting.
        // Anything else is a real answer and must not be hidden behind retries.
        if (response.status !== 404 && response.status !== 503) throw lastError;
      }
      throw lastError;
    }

    /**
     * Write the lane list through the HOST endpoint.
     *
     * WHY NOT JUST `scope.set`. `scope.set(field, value)` sends the WHOLE field
     * built from the browser's mirror, and the host stores it verbatim — a stale
     * mirror therefore REPLACES the field instead of merging into it. The host
     * endpoint merges next to the authoritative value, which is the same reason
     * the upstream plugin ships its own `/__save` route.
     *
     * @returns {Promise<{ok: boolean, lanes?: object[], error?: string}>}
     */
    async function saveLanesToHost(lanes, adoptModelPicker) {
      const response = await fetch(ROUTE_PREFIX + "/save", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(adoptModelPicker === undefined ? { lanes: lanes } : { lanes: lanes, adoptModelPicker: adoptModelPicker }),
      });
      const body = await response.json().catch(function () { return {}; });
      if (!response.ok || body.ok !== true) {
        return { ok: false, error: body.error || "HTTP " + response.status };
      }
      return { ok: true, lanes: body.lanes };
    }

    /** Ask the host to re-read every lane's model roster. */
    async function refreshModelsOnHost(region) {
      const response = await fetch(ROUTE_PREFIX + "/models/refresh" + (region ? "?region=" + encodeURIComponent(region) : ""), {
        method: "POST",
        credentials: "same-origin",
      });
      const body = await response.json().catch(function () { return {}; });
      if (!response.ok || body.ok !== true) {
        return { ok: false, error: body.error || "HTTP " + response.status };
      }
      return { ok: true, lanes: body.lanes || [] };
    }

    /**
     * The config-forms service, or undefined.
     *
     * `inject` deliberately does NOT list it: a host without that service must
     * still run this module, otherwise the card never appears at all. `ctx.get()`
     * returns undefined for a service that is not there, so probing is safe and
     * the card degrades to read-only instead of vanishing.
     */
    function configFormsOf(ctx) {
      try {
        return ctx.get("configForms");
      } catch {
        return undefined;
      }
    }

    /** This plugin's settings namespace. */
    /**
     * Resolve this plugin's settings scope.
     *
     * WHY NOT A FIXED LIST OF NAMESPACE NAMES. The namespace is the plugin's
     * LOADER ENTRY ID, which the host derives from how the bundle was mounted — a
     * bundled insert, a profile entry, and a renamed entry each produce a different
     * value. A hardcoded candidate list therefore misses the scope on any host
     * whose id differs, and the card then renders "no lane configured" while the
     * ranker happily reports the lane it is serving: two sources disagreeing about
     * the same plugin.
     *
     * So: enumerate every namespace the forms service actually serves, and take the
     * one that names this plugin. `workbuddy-lanes` (ours) must win over any
     * namespace that merely contains "workbuddy" (the upstream plugin's), because
     * writing there would corrupt the other plugin's settings.
     */
    function scopeOf(forms) {
      if (forms === undefined || forms === null || typeof forms.get !== "function") return undefined;

      /** Every namespace the service knows about, as strings. */
      const knownNamespaces = () => {
        const names = new Set();
        // The service exposes its entries in at least one of these shapes across
        // host versions; probe all of them rather than betting on one.
        for (const probe of ["entries", "namespaces", "keys", "list"]) {
          try {
            const value = forms[probe];
            if (typeof value !== "function") continue;
            const rows = value.call(forms);
            if (Array.isArray(rows)) {
              for (const row of rows) {
                if (typeof row === "string") names.add(row);
                else if (row && typeof row === "object") {
                  if (typeof row.ns === "string") names.add(row.ns);
                  if (typeof row.id === "string") names.add(row.id);
                }
              }
            } else if (rows && typeof rows === "object" && typeof rows[Symbol.iterator] === "function") {
              for (const row of rows) if (typeof row === "string") names.add(row);
            }
          } catch {
            // A probe that throws simply contributes nothing.
          }
        }
        for (const name of SETTINGS_NS_FALLBACKS) names.add(name);
        return [...names];
      };

      const isOurs = (ns) => {
        const value = String(ns).toLowerCase();
        // Ours is the one that mentions "workbuddy-lanes"; the upstream's namespace
        // is "workbuddy" and must never be selected here.
        return value.includes("workbuddy-lanes") || (value.includes("workbuddy") && value.includes("lane"));
      };

      const names = knownNamespaces();
      const own = names.filter(isOurs);
      // Prefer an exact "…lanes" name over anything looser.
      own.sort((left, right) => {
        const score = (ns) => (String(ns).toLowerCase().includes("workbuddy-lanes") ? 0 : 1);
        return score(left) - score(right);
      });
      for (const ns of own) {
        try {
          const scope = forms.get(ns);
          if (scope !== undefined && scope !== null) return scope;
        } catch {
          // Keep trying: one unusable name must not hide a working one.
        }
      }
      return undefined;
    }

    /** Names to try even when the service cannot enumerate its own. */
    const SETTINGS_NS_FALLBACKS = ["dsh-connect-workbuddy-lanes", "workbuddy-lanes"];

    /** The saved lane list from a settings snapshot, or []. */
    function lanesOf(scope) {
      if (scope === undefined) return [];
      try {
        const value = scope.getSnapshot().value;
        return Array.isArray(value && value.lanes) ? value.lanes : [];
      } catch {
        return [];
      }
    }

    const MODE_LABELS = {
      priority: "按顺序（priority）",
      "round-robin": "轮转（round-robin）",
      manual: "固定（manual）",
    };

    /**
     * What each mode actually does, in the user's terms.
     *
     * THREE THINGS EVERY MODE SHARES, stated once so the per-mode text can stay
     * short: the account list is ranked by the upstream `rankPool` (usability
     * first, then expiring credits, then your order, then balance); an account
     * the ranking excluded is NEVER billed, whatever the mode says; and the
     * ordering only decides WHO GOES FIRST.
     */
    const MODE_HINTS = {
      priority: "每次都用排在最前的可用账号。它失败时换下一个；全部失败才报错。",
      "round-robin": "每个请求换下一个可用账号，轮流分担积分消耗。这条是本插件加的，原插件没有轮转。",
      manual: "只用你指定的账号，不轮转也不换号。它不可用时直接报错——适合要求预算可控的定时任务。",
    };

    /** The shared rules, rendered once above the mode selector. */
    const SHARED_RULES = [
      "三种模式共用同一套账号排序：原插件的 rankPool 先看可用性（限流/停权/登录失效的排最后且不会被选中），再看临期积分，再看你排的顺序，最后看余额。",
      "模式只决定「谁先上」。被判定不可用的账号，任何模式下都不会被使用。",
    ];

    /**
     * What switching accounts costs, in the only currency the user cares about.
     *
     * MEASURED, not assumed. Upstream testing (issue #276 in
     * dsh-connect-workbuddy) found the prompt cache is keyed per ACCOUNT for some
     * models and shared across accounts for others:
     *
     *   deepseek-v4.1-flash   account A warm 97.4% → account B 0.0% → back to A 97.3%
     *   glm-5.2               account B's first call hit 5/5, same 4096 as A
     *
     * So "switch accounts freely" is only free on the shared-cache models. On the
     * isolated ones each move pays one full-price cold prefix, which on a long
     * conversation is the single largest avoidable cost.
     */
    const TOKEN_NOTES = [
      "换号的代价取决于模型。部分模型的前缀缓存按账号隔离（实测 deepseek-v4.1-flash：A 号命中 97.4%，换到 B 号首次请求命中 0%，换回 A 又回到 97.3%），这类模型上每次换号都要按原价重读整段历史。也有模型跨号共享缓存（实测 glm-5.2：换号后首次请求照样命中 4096）。",
      "所以：priority 只会在「当前号不可用」时才换，代价最低；round-robin 每个请求都可能换号，在按账号隔离的模型上会让缓存反复失效——适合短对话或对分摊积分有明确需求时；manual 完全不换，长对话与定时任务用它最省。",
      "被限流或停权导致的换号是不得不付的代价；为了分摊而主动换号是选择付的代价。两者在账单上一样，区别只在有没有必要。",
    ];

    const EXCLUSION_TEXT = {
      "rate-limited": "被限流（冷却中）",
      "out-of-credit": "积分耗尽",
      "credential-rejected": "登录已失效",
      "credential-expired": "登录已过期（只读凭据）",
      "account-restricted": "被上游限制",
      "model-busy": "模型繁忙",
      "not-found": "账号不存在",
      unavailable: "连不上上游",
      failed: "请求失败",
    };

    const S = {
      root: { display: "grid", gap: "14px", fontSize: "13px", lineHeight: 1.6 },
      hint: { color: "var(--dsw-alias-label-secondary, #888)", fontSize: "12px" },
      warn: { padding: "8px 10px", borderRadius: "6px", background: "rgba(214,158,46,.12)", border: "1px solid rgba(214,158,46,.4)" },
      err: { color: "#d33", whiteSpace: "pre-wrap" },
      lane: { border: "1px solid rgba(128,128,128,.28)", borderRadius: "8px", padding: "10px 12px", display: "grid", gap: "8px" },
      row: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
      badge: { fontSize: "11px", padding: "1px 6px", borderRadius: "999px", border: "1px solid rgba(128,128,128,.35)", color: "var(--dsw-alias-label-secondary, #888)" },
      table: { width: "100%", borderCollapse: "collapse", fontSize: "12px" },
      th: { textAlign: "left", fontWeight: 600, padding: "4px 6px", borderBottom: "1px solid rgba(128,128,128,.28)", color: "var(--dsw-alias-label-secondary, #888)" },
      td: { padding: "4px 6px", borderBottom: "1px solid rgba(128,128,128,.14)" },
      mono: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: "11px" },
      button: { font: "inherit", fontSize: "12px", padding: "3px 10px", borderRadius: "6px", border: "1px solid rgba(128,128,128,.4)", background: "transparent", color: "inherit", cursor: "pointer" },
      buttonPrimary: { font: "inherit", fontSize: "12px", padding: "3px 12px", borderRadius: "6px", border: "1px solid transparent", background: "#3b6fe0", color: "#fff", cursor: "pointer" },
      input: { font: "inherit", fontSize: "12px", padding: "3px 8px", borderRadius: "6px", border: "1px solid rgba(128,128,128,.4)", background: "transparent", color: "inherit" },
    };

    function formatCredits(value) {
      return typeof value === "number" ? value.toFixed(1) : String(value);
    }

    /**
     * Credits for one account.
     *
     * `credits` is an OBJECT ({ total, expiringSoon?, nearestExpiryMs? }) as the
     * host reports it, not a bare number. Rendering the object directly is how a
     * whole column ended up reading "[object Object]" — worth stating because the
     * host half and the card half disagree on the shape and nothing type-checks
     * across that boundary.
     *
     * A non-numeric total (an upstream that answered without one) is treated as
     * "unknown", never as zero: zero means the account cannot pay, which is a much
     * stronger claim than "we could not read it".
     */
    function creditCell(entry) {
      const h = React.createElement;
      const unknown = function (title) {
        return h("span", { style: { color: "var(--dsw-alias-label-secondary, #999)" }, title: title }, "—");
      };
      if (entry === undefined || entry.credits === undefined) {
        // `creditError` is the difference between "not measured yet" and "the
        // upstream refused the balance read" — the two need different fixes, so the
        // reason travels in the tooltip rather than being flattened into "—".
        return unknown(entry && entry.creditError ? entry.creditError : "尚未读取积分");
      }
      const total = typeof entry.credits === "number" ? entry.credits : entry.credits.total;
      if (typeof total !== "number" || !Number.isFinite(total)) return unknown("余额响应里没有总额");

      // A drained account cannot pay for a paid model, and it is excluded from
      // rotation upstream for that reason — worth showing before it is selected.
      const tone = total <= 0 ? "#c77" : total < 100 ? "#b8860b" : undefined;
      const expiring = typeof entry.credits === "object" && entry.credits !== null && entry.credits.expiringSoon > 0
        ? "（其中 " + formatCredits(entry.credits.expiringSoon) + " 即将到期）"
        : "";
      return h(
        "span",
        {
          style: tone === undefined ? undefined : { color: tone },
          title: tone === undefined ? undefined : (total <= 0 ? "余额为 0，付费模型将不可用" : "余额偏低" + expiring),
        },
        formatCredits(total),
      );
    }

    /**
     * The host's usability verdict for one account, in one phrase.
     *
     * `excludedBy` is the authoritative answer: it is what rankPool actually used,
     * so an account whose cooldown has already elapsed is reported as usable even
     * though its last probe outcome was a failure. Showing the raw last outcome
     * would contradict the ranking right next to it, which is worse than showing
     * nothing — the user would see 「连不上上游」 beside an account the pool is
     * happily billing.
     *
     * The last outcome is also surfaced as 「待复测」 when it was not a success:
     * after a cooldown elapses the account is selectable again, but no successful
     * request or test has confirmed it since the failure. Calling that plain
     * 「可用」 (green) reads as "verified working" and hides exactly the stale
     * failures the upstream card still prints as 「✗ 测试失败」. The wording stays
     * 「待复测」 rather than a failure label so it does not contradict the ranking
     * beside it: the account CAN be picked, it just has not been re-verified.
     */
    function statusCell(entry) {
      const h = React.createElement;
      if (entry === undefined) {
        return h("span", { style: { color: "var(--dsw-alias-label-secondary, #999)" } }, "未检测");
      }
      if (entry.gatewayAuth && entry.gatewayAuth.pendingRetest === true) {
        return h(
          "span",
          {
            style: { color: "#c77" },
            title: "网关 401 已连续 " + entry.gatewayAuth.count + " 次；已停止自动入池，需要重新测试确认",
          },
          "待复测",
        );
      }
      const lastOutcome = entry.probe && entry.probe.outcome;
      const outcomeLabel = function (outcome) {
        return OUTCOME_MARK[outcome] || EXCLUSION_TEXT[outcome] || outcome;
      };
      const lastResult = lastOutcome === undefined
        ? undefined
        : "上次结果：" + outcomeLabel(lastOutcome) + (entry.probe && entry.probe.message ? " — " + entry.probe.message : "");
      const title = entry.excludedBy === undefined
        ? (lastResult === undefined ? undefined : lastResult + "（冷却已过，可再次使用；成功请求或重新测试后才算已验证）")
        : (entry.probe && entry.probe.message
          ? "上次结果：" + outcomeLabel(entry.excludedBy) + " — " + entry.probe.message
          : (lastResult === undefined ? undefined : lastResult));
      if (entry.excludedBy === undefined) {
        if (lastOutcome === undefined) return h("span", { title: title }, "未检测");
        if (lastOutcome !== "ok") {
          const label = lastOutcome === "failed" || lastOutcome === "unavailable" ||
              lastOutcome === "rate-limited" || lastOutcome === "model-busy"
            ? "冷却已过"
            : outcomeLabel(lastOutcome);
          return h("span", { style: { color: "#b8860b" }, title: title }, label);
        }
        return h("span", { title: title }, "可用");
      }
      return h(
        "span",
        { style: { color: "#c77" }, title: title },
        EXCLUSION_TEXT[entry.excludedBy] || outcomeLabel(entry.excludedBy),
      );
    }

    function nameOf(lane, accountId) {
      const row = lane.ranked.find(function (entry) {
        return entry.accountId === accountId;
      });
      return row && row.accountName ? row.accountName : String(accountId).slice(0, 8);
    }

    /** A <select> over the modes. */
    function ModeSelect(props) {
      const h = React.createElement;
      const options = Object.keys(MODE_LABELS).map(function (mode) {
        return h("option", { key: mode, value: mode }, MODE_LABELS[mode]);
      });
      return h(
        "select",
        {
          style: S.input,
          value: props.value,
          disabled: props.disabled,
          onChange: function (event) {
            props.onChange(event.target.value);
          },
        },
        options,
      );
    }

    /**
     * One lane: a SUMMARY card that opens into an editor.
     *
     * WHY NOT ALWAYS-OPEN EDITORS. With the controls always rendered, a screen with
     * three lanes becomes hundreds of checkboxes and arrows, and there is no way to
     * tell what a lane currently IS without reading its whole form. The summary
     * states the three facts a user needs — its name, its strategy, who serves
     * first — and "编辑" opens the controls for the one lane being changed.
     *
     * Only one lane is edited at a time: the draft is shared, so opening a second
     * would silently discard the first one's unsaved changes.
     */
    function LaneEditor(props) {
      const h = React.createElement;
      const draft = props.draft;
      const onPatch = props.onPatch;
      const measured = props.measured || {};

      // ── summary ────────────────────────────────────────────────────────────
      if (props.editing !== true) {
        /**
         * A collapsed lane IS its account list.
         *
         * WHY NOT A ONE-LINE SUMMARY. "Which accounts, in what order, and are they
         * usable right now" is the question this page exists to answer, and a line of
         * text ("4 个账号参与；现在会用：X") answers only a third of it. The rows are
         * the same ones the editor shows, minus the controls — so the collapsed view
         * is informative rather than a placeholder, and opening the editor adds
         * reordering to a list you have already read.
         *
         * MODELS ARE NOT HERE. Every lane in a region advertises the SAME list (they
         * all project the upstream selection), so repeating it under each lane would
         * imply a per-lane difference that does not exist. It lives once, at the
         * bottom of the page, next to the refresh button.
         */
        const rows = (draft.order || []).map(function (id, index) {
          const entry = measured[id] || {};
          return { id: id, index: index, name: entry.accountName, entry: entry };
        });
        return h(
          "div",
          { style: S.lane },
          h(
            "div",
            { style: S.row },
            h("strong", { style: { fontSize: "14px" } }, draft.label || draft.id),
            h("span", { style: S.badge }, MODE_LABELS[draft.mode] || draft.mode),
            h("span", { style: { ...S.hint, ...S.mono } }, draft.id),
            h("div", { style: { marginLeft: "auto", display: "flex", gap: "6px" } },
              h("button", { style: S.button, disabled: props.disabled, onClick: props.onEdit }, "编辑"),
              h("button", { style: S.button, disabled: props.disabled, onClick: props.onRemove, title: "从配置中移除这条 lane（不影响账号与凭据）" }, "删除"),
            ),
          ),
          rows.length === 0
            ? h("div", { style: S.hint }, "还没有账号被勾选——当前等同于全部账号参与（宿主对空 order 的约定）；点「编辑」可以限制。")
            : h(
                "table",
                { style: S.table },
                h("thead", null, h("tr", null, ["顺序", "账号", "积分", "状态"].map(function (text, k) {
                  return h("th", { key: k, style: S.th }, text);
                }))),
                h("tbody", null, rows.map(function (row) {
                  return h(
                    "tr",
                    { key: row.id },
                    h("td", { style: S.td }, String(row.index + 1)),
                    h("td", { style: S.td }, row.name || row.id.slice(0, 8)),
                    h("td", { style: S.td }, creditCell(row.entry)),
                    h("td", { style: S.td }, statusCell(row.entry)),
                  );
                })),
              ),
        );
      }

      // ── editor ─────────────────────────────────────────────────────────────
      const move = function (accountId, delta) {
        const next = draft.order.slice();
        const index = next.indexOf(accountId);
        if (index < 0) return;
        const to = index + delta;
        if (to < 0 || to >= next.length) return;
        next.splice(index, 1);
        next.splice(to, 0, accountId);
        onPatch({ order: next });
      };

      const toggle = function (accountId) {
        const has = draft.order.indexOf(accountId) >= 0;
        onPatch({ order: has ? draft.order.filter(function (id) { return id !== accountId; }) : draft.order.concat([accountId]) });
      };

      /**
       * Rows are rendered in the LANE's order, not the roster's order.
       *
       * Rendering the roster and merely printing the lane index in a column makes
       * ↑/↓ look broken: the number changes while the row stays put. The visual
       * position must BE the ordering.
       */
      const byId = {};
      props.accounts.forEach(function (account) { byId[account.id] = account; });

      const selectedRows = draft.order
        .map(function (id, index) {
          const account = byId[id];
          return account === undefined ? null : { account: account, index: index };
        })
        .filter(function (entry) { return entry !== null; });

      const unselectedRows = props.accounts
        .filter(function (account) { return draft.order.indexOf(account.id) < 0; })
        .map(function (account) { return { account: account, index: -1 }; });

      const accountRows = selectedRows.concat(unselectedRows).map(function (entry) {
        const account = entry.account;
        const at = entry.index;
        const included = at >= 0;
        const lastIndex = draft.order.length - 1;
        return h(
          "tr",
          { key: account.id, style: included ? undefined : { opacity: 0.55 } },
          h("td", { style: S.td },
            h("input", {
              type: "checkbox",
              checked: included,
              disabled: props.disabled,
              onChange: function () { toggle(account.id); },
            }),
          ),
          h("td", { style: S.td }, account.accountName || "—"),
          h("td", { style: S.td }, creditCell(measured[account.id])),
          h("td", { style: S.td }, statusCell(measured[account.id])),
          h("td", { style: S.td }, included ? String(at + 1) : "—"),
          h("td", { style: S.td },
            included
              ? [
                  h("button", { key: "up", style: S.button, disabled: props.disabled || at === 0, onClick: function () { move(account.id, -1); } }, "↑"),
                  h("button", { key: "down", style: { ...S.button, marginLeft: "4px" }, disabled: props.disabled || at === lastIndex, onClick: function () { move(account.id, 1); } }, "↓"),
                ]
              : null,
          ),
        );
      });

      const pinOptions = [h("option", { key: "", value: "" }, "（未选择）")].concat(
        draft.order.map(function (id) {
          const account = byId[id];
          return h("option", { key: id, value: id }, account ? account.accountName : id.slice(0, 8));
        }),
      );

      return h(
        "div",
        { style: S.lane },
        h(
          "div",
          { style: S.row },
          // The DISPLAY NAME is editable; the id is not.
          //
          // WHY THE ID IS READ-ONLY. It is the lane's stable identifier and the
          // provider route is derived from it (\`workbuddy-<id>\`). Renaming it would
          // silently orphan every reference to that provider — a model selection in
          // a session, a scheduled task's provider field — with no way to tell that
          // a rename was why. A cosmetic change belongs in the name; an identity
          // change is a delete-and-recreate.
          h("input", {
            style: { ...S.input, width: "180px" },
            value: draft.label === undefined ? "" : draft.label,
            disabled: props.disabled,
            placeholder: "显示名称",
            title: "模型选择器里这一组叫什么。可随时修改，不影响已有引用。",
            onChange: function (event) { onPatch({ label: event.target.value }); },
          }),
          h("span", { style: { ...S.hint, ...S.mono } }, "id " + draft.id + " · " + draft.provider),
          h("div", { style: { marginLeft: "auto", display: "flex", gap: "6px" } },
            // Delete lives here as well as on the summary card: a user who opens a
            // lane to inspect it is often about to remove it, and making them close
            // the editor first is a step with no purpose.
            h("button", {
              style: S.button,
              disabled: props.disabled,
              onClick: props.onRemove,
              title: "从配置中移除这条 lane（不影响账号与凭据）",
            }, "删除"),
            h("button", { style: S.buttonPrimary, disabled: props.disabled, onClick: props.onDone }, "完成"),
          ),
        ),
        h(
          "div",
          { style: S.row },
          h(ModeSelect, {
            value: draft.mode,
            disabled: props.disabled,
            onChange: function (mode) { onPatch({ mode: mode }); },
          }),
          draft.mode === "manual"
            ? h(
                "label",
                { style: { ...S.row, gap: "4px" } },
                h("span", { style: S.hint }, "固定用："),
                h("select", {
                  style: S.input,
                  value: draft.pinned || "",
                  disabled: props.disabled,
                  onChange: function (event) { onPatch({ pinned: event.target.value || undefined }); },
                }, pinOptions),
              )
            : null,
        ),
        h("div", { style: { ...S.hint, color: "var(--dsw-alias-label-primary, inherit)" } }, MODE_HINTS[draft.mode] || ""),
        /**
         * THE HINT HAS TO STATE THE EMPTY CASE, because it is the one place the
         * rule is not what the sentence says. A lane with nothing ticked is not
         * "nobody may serve" (that would be a dead provider) — it is "not
         * restricted yet", so every account remains a member. Leaving that implicit
         * is how unticking everything would look like a no-op when it is in fact a
         * reset.
         */
        h("div", { style: S.hint }, (draft.order || []).length === 0
          ? "还没有勾选任何账号 = 不限制，全部账号都参与；勾选之后就只保留勾上的账号，用 ↑↓ 调顺序。"
          : "勾选要参与这条 lane 的账号，用 ↑↓ 调顺序。没勾的账号不参与。"),
        h(
          "table",
          { style: S.table },
          h("thead", null, h("tr", null, ["参与", "账号", "积分", "状态", "顺序", "调整"].map(function (text, i) {
            return h("th", { key: i, style: S.th }, text);
          }))),
          h("tbody", null, accountRows),
        ),
      );
    }

    /** The card body. */
    function LanesCard(props) {
      const h = React.createElement;
      const scope = props.scope;
      /**
       * Whether the editor offers its controls.
       *
       * WHY THIS IS NOT `scope !== undefined`. The primary write path is the HOST
       * ENDPOINT (`/save`), which works whether or not the browser can resolve a
       * settings scope. Gating the UI on the scope hid the editing controls on
       * every host where the namespace is a loader id the forms service does not
       * expose to the client — the "no way to edit" state, even though saving was
       * perfectly possible.
       *
       * The scope is now only a fallback for hosts without the endpoint, so the
       * controls are shown whenever the card has data to edit. A save that fails
       * reports its reason; guessing at capability in advance is what produced the
       * wrong screen.
       */
      // The editor is available whenever the card rendered a data view at all;
      // the save attempt itself reports any write refusal.
      const editable = true;

      const viewState = React.useState({ kind: "loading" });
      const view = viewState[0];
      const setView = viewState[1];

      const draftState = React.useState(null);
      const draft = draftState[0];
      const setDraft = draftState[1];

      /**
       * Which lane is open for editing, by position. `null` = all closed.
       *
       * ONE AT A TIME on purpose: the draft is shared, so opening a second lane
       * would discard the first one's unsaved changes without asking.
       */
      /**
       * Whether the upstream provider should be hidden from the model picker.
       *
       * Seeded from the saved settings and committed with 保存 alongside the lanes,
       * because the two are one decision: "I use lanes" and "then the upstream
       * provider should not also be listed".
       */
      /**
       * The upstream provider's actual state, as reported by the host.
       * `undefined` = unknown (no upstream settings row), never "hidden".
       */
      const adoptReportPair = React.useState(undefined);
      const adoptReport = adoptReportPair[0];
      const setAdoptReport = adoptReportPair[1];
      const upstreamStatePair = React.useState(undefined);
      const upstreamState = upstreamStatePair[0];
      const setUpstreamState = upstreamStatePair[1];
      const adoptState = React.useState(false);
      const adoptPicker = adoptState[0];
      const setAdoptPicker = adoptState[1];

      const editingState = React.useState(null);
      const editingIndex = editingState[0];
      const setEditingIndex = editingState[1];

      const statusState = React.useState({ kind: "idle" });
      const writeStatus = statusState[0];
      const setWriteStatus = statusState[1];

      /**
       * Re-read the host's view.
       *
       * `quiet` is for the CALL AFTER A WRITE. That write has already succeeded, so
       * a partial failure here must not overwrite the confirmation with an error the
       * user did not cause; the next open or 重新读取 will report the truth. Without
       * it, one 404 during the host's re-mount turned a saved edit into "读不到插件
       * 状态", which is both false and impossible to act on.
       *
       * `refresh` asks the host for NEW balances instead of the round it already
       * took — the difference between opening the panel and pressing 刷新.
       */
      const reload = React.useCallback(function (options) {
        const quiet = options !== undefined && options.quiet === true;
        const refresh = options !== undefined && options.refresh === true;
        /**
         * BOTH ROUTES ARE TOLD. `/status` peeks by default and `/accounts` reuses the
         * last round, so a deliberate 刷新 has to say so on both — otherwise the
         * button would refresh the roster numbers while the ranking above them kept
         * the old snapshot, and the two would disagree on screen.
         */
        const statusPath = "/status" + (refresh ? "?refresh=1" : "");
        const accountsPath = "/accounts?region=cn" + (refresh ? "&refresh=1" : "");
        Promise.all([
          // After a save the host is reloading this plugin, so the first few reads
          // can legitimately 404. ~6s of retries covers a reload without making a
          // genuinely broken install feel like a hang.
          getJson(statusPath, { retries: 20, delayMs: 300 }),
          getJson(accountsPath, { retries: 20, delayMs: 300 }).catch(function () { return { accounts: [] }; }),
        ])
          .then(function (results) {
            setView({ kind: "ready", status: results[0], accounts: results[1].accounts || [] });
            // Seed the editor from the settings scope when it is reachable, and
            // from the HOST's own lane list when it is not.
            //
            // WHY A FALLBACK IS NEEDED. The scope is the write path, but it is not
            // always resolvable in the browser (the namespace is a loader id the host
            // derives, and the forms service may not expose every namespace to the
            // client). When it was the ONLY source, the editor said "no lane
            // configured" while the very same document listed the lane it was
            // serving — the two halves of one screen disagreeing.
            //
            // The host's /status answer is authoritative for "which lanes exist";
            // the scope only adds "and here is how to write them". Reading the list
            // from the host makes the editor correct even when saving is not yet
            // possible, and the save attempt reports that separately.
            const fromScope = lanesOf(scope);
            const fromHost = (results[0] && Array.isArray(results[0].lanes) ? results[0].lanes : []).map(function (lane) {
              return {
                id: lane.id,
                provider: lane.provider,
                label: lane.label,
                region: lane.region,
                mode: lane.mode,
                order: Array.isArray(lane.order) ? lane.order : (Array.isArray(lane.ranked) ? lane.ranked.map(function (row) { return row.accountId; }) : []),
                ...(lane.pinned === undefined || lane.pinned === null ? {} : { pinned: lane.pinned }),
                enabled: lane.enabled !== false,
              };
            });
            const seeded = fromScope.length > 0 ? fromScope : fromHost;
            setDraft(seeded.map(function (lane) { return Object.assign({}, lane); }));
            const configured = results[0] && results[0].settings && results[0].settings.adoptModelPicker;
            setAdoptPicker(configured !== undefined && configured.enabled === true);
            /**
             * THE UPSTREAM'S REAL STATE, kept separately from the intention.
             *
             * The checkbox shows what the USER asked for; this shows what the host
             * says is actually true upstream. Rendering only the intention is how a
             * failed write left a ticked box beside a model picker that still listed
             * both groups — the exact "button does not work" report.
             */
            const upstream = results[0] && results[0].settings && results[0].settings.upstreamProvider;
            setUpstreamState(upstream === undefined ? undefined : upstream);
            const report = results[0] && results[0].settings && results[0].settings.adoptReport;
            setAdoptReport(report === undefined ? undefined : report);
          })
          .catch(function (error) {
            if (quiet === true) return; // a saved write stays reported as saved
            setView({ kind: "error", message: error && error.message ? error.message : String(error) });
          });
      }, [scope]);

      React.useEffect(function () { reload(); }, [reload]);

      const patchLane = function (index, patch) {
        setDraft(function (current) {
          if (current === null) return current;
          const next = current.slice();
          next[index] = Object.assign({}, next[index], patch);
          return next;
        });
      };

      /**
       * Persist the draft.
       *
       * WHY `scope` IS NOT A PRECONDITION. The primary write path is the host
       * endpoint; the settings scope is only a fallback for hosts without it (see
       * the two routes below). Guarding on `scope` meant a host whose namespace the
       * browser cannot resolve silently did nothing — the button looked pressed and
       * the edit vanished.
       */
      /** One lane projected onto the fields this card owns (never host-computed ones). */
      const toWireLane = function (lane) {
        return {
          id: lane.id,
          provider: lane.provider,
          label: lane.label,
          region: lane.region,
          mode: lane.mode,
          order: lane.order || [],
          ...(lane.mode === "manual" && lane.pinned ? { pinned: lane.pinned } : {}),
          enabled: lane.enabled !== false,
        };
      };

      const save = async function () {
        if (draft === null) return { ok: false, error: "nothing to save" };
        // `fromSwitch: false` — this is a LANE write, so the lane-level status line
        // owns the "保存中…" message and the switch must stay quiet. Untagged, both
        // surfaces printed it at once, one several screens below the other.
        setWriteStatus({ kind: "saving", fromSwitch: false });
        try {
          // Only the fields this card owns are sent; the host normalizes the rest.
          const lanes = draft.map(toWireLane);

          // Route 1: the host endpoint, which merges beside the authoritative
          // value. A write here does not depend on the browser mirror at all.
          let hostError;
          try {
            const written = await saveLanesToHost(lanes, { enabled: adoptPicker });
            if (written.ok === true) {
              setWriteStatus({ kind: "saved" });
              /**
               * ADOPT WHAT THE HOST NORMALIZED, THEN RE-READ IN THE BACKGROUND.
               *
               * The save has already landed at this point, so the screen must stop
               * saying "保存中…" NOW — the host's tear-down/re-mount afterwards is a
               * refresh, not part of the write. `reload()` is therefore not awaited:
               * it can spend seconds retrying through that window, and blocking the
               * confirmation on it is what left "保存中…" on screen long after the
               * value was on disk.
               */
              if (Array.isArray(written.lanes)) {
                setDraft(written.lanes.map(function (lane) { return Object.assign({}, lane); }));
              }
              reload({ quiet: true });
              return { ok: true };
            }
            hostError = written.error;
          } catch (error) {
            hostError = error && error.message ? error.message : String(error);
          }

          // Route 2: the settings scope, for hosts without the endpoint. Its
          // return value is the only evidence the write landed, so a falsy result
          // must be reported rather than shown as success.
          if (scope !== undefined) {
            try {
              const result = await scope.set(SETTINGS_FIELD, lanes);
              if (result !== false) {
                setWriteStatus({ kind: "saved" });
                reload({ quiet: true });
                return { ok: true };
              }
            } catch (error) {
              hostError = hostError || (error && error.message ? error.message : String(error));
            }
          }

          // A 404 here is almost always the reload itself: the profile write landed,
          // the fiber went away before the response was written. Saying "写不进去"
          // would be a false negative that invites the user to retry a save that
          // already succeeded.
          const looksLikeReload = typeof hostError === "string" && /HTTP 40[34]/.test(hostError);
          setWriteStatus({
            kind: "error",
            message: looksLikeReload
              ? "插件正在重载，配置可能已经保存。稍等几秒后点「重新读取」确认。"
              : (hostError || "宿主拒绝写入（值未落盘）"),
          });
          return { ok: false, error: hostError };
        } catch (error) {
          const message = error && error.message ? error.message : String(error);
          setWriteStatus({ kind: "error", message: message });
          return { ok: false, error: message };
        }
      };

      /**
       * Commit ONLY the upstream-provider switch.
       *
       * WHY IT DOES NOT WAIT FOR A COMMIT BUTTON. A checkbox is a two-state control
       * whose state is visible: if the user ticks it and the value does not persist,
       * the next render shows it unticked and they learn the truth. Making them find
       * a separate "save" step for a single boolean added a failure mode (tick,
       * forget to save, wonder why the model picker still lists two entries) without
       * protecting anything.
       *
       * The lanes are sent unchanged, so this is a narrow write: it cannot reorder or
       * edit any lane as a side effect of flipping a switch.
       */
      const commitAdoptSwitch = async function (next) {
        setAdoptPicker(next);
        // Only the switch's own line reports this write (see `save`).
        setWriteStatus({ kind: "saving", fromSwitch: true });
        try {
          const lanes = (draft === null ? [] : draft).map(toWireLane);
          const written = await saveLanesToHost(lanes, { enabled: next });
          if (written.ok === true) {
            setWriteStatus({ kind: "saved", message: next ? "已隐藏原插件的 provider" : "已恢复原插件的 provider", fromSwitch: true });
            return;
          }
          // Put the checkbox back: leaving it showing the new value while the write
          // failed is the one outcome this must never produce.
          setAdoptPicker(!next);
          setWriteStatus({ kind: "error", message: written.error || "开关保存失败", fromSwitch: true });
        } catch (error) {
          setAdoptPicker(!next);
          const message = error && error.message ? error.message : String(error);
          setWriteStatus({ kind: "error", message: message, fromSwitch: true });
        }
      };

      /**
       * Finish editing: save, then close the editor only if the save landed.
       *
       * WHY CLOSING IS CONDITIONAL. Closing on failure would hide the error message
       * behind the summary card — the user would see their edit apparently accepted
       * and silently reverted on the next read. A failed save keeps the editor open
       * with the reason visible.
       */
      const doneEditing = async function () {
        const outcome = await save();
        if (outcome.ok === true) setEditingIndex(null);
      };

      /**
       * Re-read the rosters, then reload the card so the new list is visible.
       *
       * The result is reported per lane: refreshing three lanes can succeed for two
       * and fail for one, and a single "刷新失败" would hide which.
       */
      const refreshModels = async function () {
        setWriteStatus({ kind: "refreshing" });
        try {
          const result = await refreshModelsOnHost("");
          if (result.ok !== true) {
            setWriteStatus({ kind: "error", message: result.error });
            return;
          }
          const failed = result.lanes.filter(function (lane) { return lane.ok !== true; });
          const total = result.lanes.reduce(function (sum, lane) {
            return sum + (lane.ok === true && Array.isArray(lane.models) ? lane.models.length : 0);
          }, 0);
          setWriteStatus(
            failed.length === 0
              ? { kind: "saved", message: "已刷新 " + total + " 个模型" }
              : { kind: "error", message: "部分 lane 刷新失败：" + failed.map(function (lane) { return lane.lane + "（" + lane.error + "）"; }).join("；") },
          );
          // 刷新 is a deliberate re-read: banners and balances both come back fresh.
          reload({ refresh: true, quiet: true });
        } catch (error) {
          setWriteStatus({ kind: "error", message: error && error.message ? error.message : String(error) });
        }
      };

      if (view.kind === "loading") return h("div", { style: S.hint }, "读取中…");
      if (view.kind === "error") {
        return h(
          "div",
          { style: S.root },
          h("div", { style: S.err }, "读不到插件状态：" + view.message),
          h("div", { style: S.hint }, "常见原因：插件没有启用，或宿主还没重启。"),
        );
      }

      const status = view.status;
      const accounts = view.accounts;

      /**
       * The card's heading.
       *
       * A settings section is one of several tabs in the same panel, so a page
       * that opens with a status line and no title reads as a fragment — the user
       * cannot tell what they are configuring or whether the page finished loading.
       * Title + one-line purpose, then the facts.
       */
      const heading = h(
        "div",
        { style: { display: "grid", gap: "2px" } },
        h("h3", { style: { margin: 0, fontSize: "15px", fontWeight: 600 } }, "WorkBuddy 账号通道"),
        h("div", { style: S.hint }, "每条通道是一个独立的模型分组，有自己的账号顺序；同一批账号可以出现在多条通道里。"),
      );

      const top = h(
        "div",
        { style: S.hint },
        "上游 dsh-connect-workbuddy " + ((status.upstream && status.upstream.version) || "?") +
          " ｜ 已注册 " + status.lanes.length + " 条 lane ｜ 本机 " + accounts.length + " 个账号" +
          (editable ? "" : " ｜ 当前宿主未提供配置服务，卡片为只读"),
      );

      /**
       * Create a lane without leaving the page.
       *
       * WHY THIS BUTTON HAS TO EXIST. Without it the empty state told the user to
       * edit cordis.patch.yml by hand — which is a dead end for someone who just
       * installed a plugin expecting a settings page. The first lane is data, not
       * a configuration file edit.
       */
      const addLane = function () {
        // The index of the lane being created has to be computed from the NEXT
        // list, not from the current draft: `setDraft` is asynchronous, so reading
        // `draft.length` right after calling it still sees the old array and the
        // editor would open on the wrong lane.
        let createdIndex = -1;
        setDraft(function (current) {
          const list = current === null ? [] : current.slice();
          let index = list.length + 1;
          let id = "lane-" + index;
          while (list.some(function (lane) { return lane.id === id; })) {
            index += 1;
            id = "lane-" + index;
          }
          createdIndex = list.length;
          list.push({
            id: id,
            provider: "workbuddy-" + id,
            label: "WorkBuddy · " + id,
            region: "cn",
            mode: "priority",
            order: [],
            enabled: true,
          });
          return list;
        });
        // Open it immediately: a brand-new lane has no accounts yet, and leaving it
        // as a collapsed summary would show "还没有选择账号" with nothing to act on.
        setEditingIndex(createdIndex);
        setWriteStatus({ kind: "idle" });
      };

      /**
       * Remove a lane and persist immediately.
       *
       * WHY DELETE COMMITS BY ITSELF. Every other edit is bounded by 编辑/完成, but
       * removal closes that editor — so a delete that only changed the draft would
       * leave the user with no visible way to save it, and the row would reappear on
       * the next read. Removal is also destructive enough that "it looks gone but is
       * not" is the worst possible outcome, so it writes before reporting success.
       */
      const removeLane = function (index) {
        const nextDraft = (draft === null ? [] : draft).filter(function (_lane, at) { return at !== index; });
        setDraft(nextDraft);
        setEditingIndex(null);
        return nextDraft;
      };

      /** The delete handler: remove, then save the resulting list. */
      const removeLaneAndSave = async function (index) {
        const nextDraft = removeLane(index);
        setWriteStatus({ kind: "saving", fromSwitch: false });
        try {
          const lanes = nextDraft.map(toWireLane);
          let hostError;
          try {
            const written = await saveLanesToHost(lanes);
            if (written.ok === true) {
              setWriteStatus({ kind: "saved", message: "已删除并保存" });
              reload({ quiet: true });
              return;
            }
            hostError = written.error;
          } catch (error) {
            hostError = error && error.message ? error.message : String(error);
          }
          if (scope !== undefined) {
            try {
              const result = await scope.set(SETTINGS_FIELD, lanes);
              if (result !== false) {
                setWriteStatus({ kind: "saved", message: "已删除并保存" });
                reload({ quiet: true });
                return;
              }
            } catch (error) {
              hostError = hostError || (error && error.message ? error.message : String(error));
            }
          }
          setWriteStatus({ kind: "error", message: hostError || "删除后保存失败" });
        } catch (error) {
          setWriteStatus({ kind: "error", message: error && error.message ? error.message : String(error) });
        }
      };

      /**
       * The toolbar ABOVE the editor holds only the actions that add or refresh,
       * because that is the order the user reads in: create, then edit, then
       * commit. Save sits under the editor it commits — a primary action placed
       * above the form it acts on is easy to press before making any change, and
       * on a narrow screen it scrolls out of view exactly when the form grows.
       */
      const toolbar = editable
        ? h(
            "div",
            { style: S.row },
            h("button", { style: S.button, disabled: writeStatus.kind === "saving", onClick: addLane }, "新建 lane"),
            h("button", { style: S.button, disabled: writeStatus.kind === "saving", onClick: function () { reload({ refresh: true }); } }, "重新读取"),
          )
        : null;

      /**
       * Status line only — the commit action lives on each lane's 完成 button.
       *
       * WHY NO SEPARATE 保存 BUTTON. Editing is per-lane and bounded by 编辑/完成, so a
       * second global commit control was a second answer to the same question: it
       * could be pressed while no editor was open (saving nothing), and its presence
       * implied unsaved changes could linger across lanes, which the single-editor
       * rule already prevents.
       *
       * The line still reports outcomes, because 完成 also closes the editor and the
       * result would otherwise disappear with it.
       */
      const commitBar = editable
        ? h(
            "div",
            { style: S.row },
            // A switch write reports beside the switch, never here as well: two
            // "保存中…" lines for one click read as two operations in flight.
            writeStatus.kind === "saving" && writeStatus.fromSwitch !== true ? h("span", { style: S.hint }, "保存中…") : null,
            writeStatus.kind === "refreshing" ? h("span", { style: S.hint }, "刷新模型中…") : null,
            // The switch reports its own outcome beside itself; the shared line only
            // carries the lane-level result.
            writeStatus.kind === "saved" && writeStatus.message === undefined
              ? h("span", { style: S.hint }, "✓ 已保存")
              : null,
            writeStatus.kind === "error" && !writeStatus.fromSwitch
              ? h("span", { style: S.err }, "保存失败：" + writeStatus.message)
              : null,
          )
        : null;

      // One id→measurement map for the editor's table.
      //
      // PRECEDENCE: the ROSTER wins. `/accounts` reads the balance for every local
      // account directly, so it is the source that still answers when a lane's
      // ranking could not be measured. The ranking supplies `excludedBy` — the
      // authoritative usability verdict — and never overwrites a credit figure
      // with `undefined`.
      //
      // Credits and probes are per ACCOUNT, so any lane's row for that id carries
      // the same fact.
      const measured = {};
      accounts.forEach(function (account) {
        measured[account.id] = {
          accountId: account.id,
          // THE NAME MUST BE HERE. Every surface resolves an account id to something
          // a human can read through this map — the collapsed lane table printed the
          // raw id for a whole release because only the numeric measurements were
          // copied in, and the editor looked right only because it reads
          // `props.accounts` directly.
          ...(account.accountName === undefined ? {} : { accountName: account.accountName }),
          ...(account.credits === undefined ? {} : { credits: account.credits }),
          ...(account.probe === undefined ? {} : { probe: account.probe }),
          ...(account.creditError === undefined ? {} : { creditError: account.creditError }),
        };
      });
      status.lanes.forEach(function (lane) {
        (lane.ranked || []).forEach(function (row) {
          const prior = measured[row.accountId] || { accountId: row.accountId };
          measured[row.accountId] = {
            ...prior,
            // The ranking also carries the display name; use it when the roster did
            // not (a lane can reference an account the roster call failed to list).
            ...(prior.accountName === undefined && row.accountName !== undefined ? { accountName: row.accountName } : {}),
            ...(prior.credits === undefined && row.credits !== undefined ? { credits: row.credits } : {}),
            ...(row.gatewayAuth !== undefined && row.probe !== undefined
              ? { probe: row.probe }
              : prior.probe === undefined && row.probe !== undefined ? { probe: row.probe } : {}),
            ...(row.excludedBy === undefined ? {} : { excludedBy: row.excludedBy }),
            ...(row.gatewayAuth === undefined ? {} : { gatewayAuth: row.gatewayAuth }),
          };
        });
      });

      /**
       * The editor's React key is the POSITION, not the lane id.
       *
       * WHY. The id is editable inside this very component. Keying by id means the
       * key changes on the first keystroke, so React unmounts the old editor and
       * mounts a new one — the <input> the user is typing into is destroyed and
       * focus falls back to the body. That reads as "the field refuses input after
       * one character".
       *
       * Position is stable for the lifetime of an edit session (rows only move when
       * the user adds or removes one), which is exactly the stability React needs
       * to preserve DOM nodes and their focus.
       */
      const editors = (draft || []).map(function (lane, index) {
        return h(LaneEditor, {
          key: "lane-at-" + index,
          draft: lane,
          accounts: accounts,
          measured: measured,
          disabled: writeStatus.kind === "saving",
          models: (status.lanes.find(function (item) { return item.id === lane.id; }) || {}).models || [],
          editing: editingIndex === index,
          onEdit: function () { setEditingIndex(index); },
          onDone: doneEditing,
          onPatch: function (patch) { patchLane(index, patch); },
          onRemove: function () { removeLaneAndSave(index); },
        });
      });


      const emptyNotice = (draft || []).length === 0
        ? h(
            "div",
            { style: S.warn },
            h("div", null, "还没有配置任何 lane。"),
            h("div", { style: S.hint },
              "点下面的「新建 lane」创建第一条：取一个名字、选区域和策略，勾上要参与的账号，保存即可。"),
          )
        : null;


      /**
       * The models every lane in the region advertises.
       *
       * ONE block, not one per lane: all lanes project the same upstream selection,
       * so a per-lane copy would imply a difference that does not exist — and on a
       * page with several lanes it was pure repetition. Kept next to the refresh
       * button, which is the only action that changes it.
       */
      const modelList = (status.lanes[0] && Array.isArray(status.lanes[0].models)) ? status.lanes[0].models : [];
      const modelsSection = h(
        "div",
        { style: { ...S.lane, marginTop: "6px" } },
        h(
          "div",
          { style: S.row },
          h("strong", null, "生效的模型"),
          h("span", { style: S.badge }, modelList.length + " 个"),
          h("div", { style: { marginLeft: "auto" } },
            h("button", {
              style: S.button,
              disabled: writeStatus.kind === "saving" || writeStatus.kind === "refreshing",
              onClick: refreshModels,
              title: "重新读取上游模型列表（改了原插件的模型勾选后用它，不必重启）",
            }, writeStatus.kind === "refreshing" ? "刷新中…" : "刷新模型"),
          ),
        ),
        h("div", { style: S.hint }, "所有 lane 共用这一份——它来自原插件的模型勾选。"),
        modelList.length === 0
          ? h("div", { style: S.hint }, "读取中，或上游没有启用任何模型。")
          : h(
              "div",
              { style: { ...S.mono, marginTop: "4px", lineHeight: 1.8 } },
              modelList.map(function (model) {
                const multiplier = model.creditMultiplier === undefined
                  ? ""
                  : " · x" + (model.creditMultiplier === 0 ? "0（免费）" : model.creditMultiplier);
                return h("div", { key: model.id }, model.name + multiplier);
              }),
            ),
      );

      /**
       * The upstream-provider switch.
       *
       * Worded as an outcome, not a mechanism: the user is choosing whether the
       * upstream provider still appears in the model picker. What the switch
       * literally does (flipping `regions.<region>.enabled` upstream) is in the
       * hint below it, because "we wrote a field in another plugin's config" is not
       * a thing anyone should have to reason about to answer "do I want two
       * WorkBuddy entries in my model list?".
       */
      const upstreamSwitch = h(
        "div",
        { style: { ...S.lane, marginTop: "6px" } },
        h(
          "label",
          { style: { ...S.row, gap: "8px", cursor: "pointer" } },
          h("input", {
            type: "checkbox",
            checked: adoptPicker,
            disabled: writeStatus.kind === "saving",
            onChange: function (event) { commitAdoptSwitch(event.target.checked); },
          }),
          h("strong", null, "隐藏原插件的 provider"),
        ),
        h("div", { style: S.hint },
          adoptPicker
            ? "模型选择器里只会出现各条 lane。原插件的设置页仍然可用——账号、模型勾选、积分都在那里改。"
            : "模型选择器里会同时出现「WorkBuddy」和每条 lane，两组指向同一批账号。",
        ),
        h("div", { style: { ...S.hint, marginTop: "4px" } },
          "它只改原插件设置里的「启用该区域」这一项，不动凭据、不动账号、不卸载任何东西；关掉开关会恢复原状。勾选后立即生效。",
        ),
        /**
         * The result of THIS switch, rendered next to it.
         *
         * WHY NOT THE SHARED STATUS LINE. That line lives above the model list and
         * the lane editors, so a tick here produced a message several screens away —
         * the user sees the checkbox flip and no acknowledgement, and reasonably
         * concludes nothing happened. A confirmation belongs beside the control that
         * caused it.
         */
        writeStatus.kind === "saving" && writeStatus.fromSwitch === true ? h("div", { style: S.hint }, "保存中…") : null,
        /**
         * WHAT THE UPSTREAM ACTUALLY HAS, independent of what was asked for.
         *
         * Shown only when it DISAGREES with the checkbox, or when it cannot be read:
         * a line that always restates the tick would be noise, while a silent
         * disagreement is precisely the state the user reported as "the button does
         * not work".
         */
        adoptPicker && upstreamState !== undefined && upstreamState.regions !== undefined
          ? (() => {
              const stillOn = Object.keys(upstreamState.regions).filter(function (region) {
                return upstreamState.regions[region] === true;
              });
              return stillOn.length === 0
                ? null
                : h("div", { style: S.warn },
                    "原插件在这些区域仍然是开启的：" + stillOn.join("、") +
                    "。开关只改原插件的「启用该区域」，这次没有写进去——请重载插件后再试，或按下面的 YAML 手工关闭。");
            })()
          : null,
        adoptPicker && upstreamState === undefined
          ? h("div", { style: S.hint }, "读不到原插件的设置项，无法确认 provider 是否真的隐藏了。")
          : null,
        /**
         * THE RESTORE AUDIT, shown when it did not work.
         *
         * Without this the only symptom is "the picker still lists both groups", which
         * cannot distinguish "never reached", "host refused", and "accepted but
         * dropped". Those three need different fixes, and this is the smallest thing
         * that tells them apart on screen instead of in a log nobody can reach.
         */
        !adoptPicker && adoptReport !== undefined && adoptReport.at !== undefined
          ? (() => {
              const attempts = Array.isArray(adoptReport.attempts) ? adoptReport.attempts : [];
              const stillOff = attempts.filter(function (a) { return a.after === false; });
              const failed = attempts.filter(function (a) { return a.ok === false; });
              if (attempts.length === 0) {
                return h("div", { style: S.hint },
                  "恢复没有执行：没有找到需要恢复的区域（计划为空）。可配置区域：" +
                  JSON.stringify(adoptReport.configured || []) + "，settings 服务：" +
                  (adoptReport.hasSettingsService ? "在" : "缺失") + "。");
              }
              if (failed.length > 0) {
                return h("div", { style: S.warn },
                  "恢复写入被拒绝：" + failed.map(function (a) { return a.region + " " + (a.reason || "") + (a.detail ? "（" + a.detail + "）" : ""); }).join("；"));
              }
              if (stillOff.length > 0) {
                return h("div", { style: S.warn },
                  "写入报告成功，但读回仍是关闭：" + stillOff.map(function (a) { return a.region; }).join("、") +
                  "。宿主接受了这次修改却没有改变文档——请按下方 YAML 手工打开。");
              }
              return null;
            })()
          : null,
        writeStatus.kind === "saved" && writeStatus.message !== undefined
          ? h("div", { style: S.hint }, "✓ " + writeStatus.message)
          : null,
        writeStatus.kind === "error" ? h("div", { style: S.err }, "保存失败：" + writeStatus.message) : null,
      );

      const accountDetails = accounts.length === 0
        ? null
        : h(
            "details",
            null,
            h("summary", { style: S.hint }, "本机账号 id（" + accounts.length + "）"),
            h("table", { style: S.table }, h("tbody", null, accounts.map(function (row) {
              return h("tr", { key: row.id }, h("td", { style: S.td }, row.accountName || "—"), h("td", { style: Object.assign({}, S.td, S.mono) }, row.id));
            }))),
          );

      return h(
        "div",
        { style: S.root },
        heading,
        top,
        h("details", { style: S.hint },
          h("summary", null, "三种模式的区别（点击展开）"),
          h("ul", { style: { margin: "6px 0 0", paddingLeft: "18px" } },
            SHARED_RULES.map(function (rule, index) { return h("li", { key: index }, rule); }),
          ),
          h("ul", { style: { margin: "6px 0 0", paddingLeft: "18px" } },
            Object.keys(MODE_LABELS).map(function (mode) {
              return h("li", { key: mode }, h("strong", null, MODE_LABELS[mode] + "："), MODE_HINTS[mode]);
            }),
          ),
          h("div", { style: { ...S.hint, marginTop: "8px", fontWeight: 600 } }, "换号对 token 消耗的影响"),
          h("ul", { style: { margin: "4px 0 0", paddingLeft: "18px" } },
            TOKEN_NOTES.map(function (note, index) { return h("li", { key: index }, note); }),
          ),
        ),
        toolbar,
        emptyNotice,
        accounts.length > 0 && accounts.every(function (account) { return account.credits === undefined; })
          ? h("div", { style: S.warn },
              h("div", null, "积分读不到。原因如下（鼠标悬停「—」也能看到）："),
              h("div", { style: { ...S.hint, ...S.mono, whiteSpace: "pre-wrap" } },
                accounts.map(function (account) {
                  return (account.accountName || account.id.slice(0, 8)) +
                    "：" + (account.creditError || "返回了没有总额的响应");
                }).join("\n"),
              ),
            )
          : null,
        editors.length > 0 ? h("div", { style: { ...S.hint, marginTop: "4px" } }, "编辑 lane（点「完成」保存）") : null,
        editors,
        commitBar,
        modelsSection,
        upstreamSwitch,
        accountDetails,
      );
    }

    const name = "dsh-connect-workbuddy-lanes";
    /**
     * The composer credit readout for a LANE provider.
     *
     * SHAPE COPIED FROM THE UPSTREAM CHIP, because that is the shape the user
     * already reads: one pill (`WB CN · 1,949`), and a panel that opens above it
     * with the two header controls (刷新 / 设置), a two-column table (账号 / 积分),
     * one row per account carrying its own state line ("当前选用 · 连不上上游"), and
     * a footer with the last refresh clock.
     *
     * FOUR THINGS THE PREVIOUS VERSION GOT WRONG, all of them visible at once:
     *
     *  1. IT DREW EVERY LANE'S CHIP, ALWAYS. Five lanes meant five pills wrapped
     *     over the composer row — `flexWrap` turned a one-line control strip into a
     *     block, and the composer grew taller than the message box.
     *  2. ITS PANEL WAS NOT PORTALED. An `position: absolute` div inside an inline
     *     `span` in a scrolling, `overflow: hidden` composer row is clipped and
     *     overlapped: the expanded list painted on top of the lane names and read
     *     as "the page is broken".
     *  3. IT HAD NO PROVIDER GATE. The upstream chip only draws while the session's
     *     selected provider is its own, which is what keeps two connector plugins
     *     from both drawing into one row. This plugin is N providers, so the gate
     *     must match the ACTIVE lane, not "any lane exists".
     *  4. IT HAD NO INTERACTION STYLING. A bare `onClick` on a `span` has no
     *     hover, no focus ring and no pressed state, so nothing said it was a
     *     control — hence "没有点击样式".
     *
     * WHY THE PANEL IS BUILT HERE INSTEAD OF REUSING THE UPSTREAM'S. Its client
     * module registers through `__ModuleLoader__` and exports only `apply`;
     * `ComposerCredits` is a closure over its own store, translator and a provider
     * map that contains only `workbuddy` / `workbuddy-global`. A lane provider is
     * not in that map, so the component draws nothing for us by construction. The
     * NUMBERS are still the upstream's: they come from this plugin's own `/status`,
     * which reads the same credential store and the same upstream ranking.
     */

    const READOUT_CSS_ID = "dsh-connect-workbuddy-lanes-readout-css";

    /**
     * Styles, injected once.
     *
     * A STYLE TAG RATHER THAN INLINE STYLES, because the things that make this
     * feel like a control — `:hover`, `:active`, `:focus-visible` — cannot be
     * expressed inline at all. That is exactly the gap behind "没有点击样式".
     * Colours come from the shell's own tokens with literal fallbacks so the panel
     * still reads on a host that does not define them.
     */
    const READOUT_CSS = [
      ".wbl-root{display:inline-flex;align-items:center;min-width:0}",
      ".wbl-trigger{appearance:none;display:inline-flex;align-items:center;gap:4px;align-self:stretch;",
      "padding:2px 6px;border:0;border-radius:6px;background:transparent;font:inherit;font-size:12px;",
      "line-height:18px;color:var(--dsw-alias-label-tertiary,#999);white-space:nowrap;cursor:pointer;",
      "font-variant-numeric:tabular-nums;transition:background-color .12s ease,color .12s ease}",
      ".wbl-trigger:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));",
      "color:var(--dsw-alias-label-secondary,#666)}",
      ".wbl-trigger:active{background:rgba(127,127,127,.24)}",
      ".wbl-trigger:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}",
      ".wbl-trigger[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}",
      ".wbl-dot{width:6px;height:6px;border-radius:999px;flex:0 0 auto;display:inline-block}",
      /**
       * The popover surface must be OPAQUE.
       *
       * WHY NOT `var(--dsw-specific-menu, Canvas)`. On the host this shipped against,
       * that variable resolved to a translucent value, so the panel sat over chat text
       * and both were unreadable. `Canvas` is a SYSTEM COLOR keyword and is not a
       * reliable paint either — in some themes it is literally transparent.
       *
       * A settings popover has no business being see-through; an explicit opaque
       * surface plus a solid text colour is the only version that reads correctly
       * everywhere. The theme variables are kept for borders and shadow, where a
       * miss simply means "no decoration".
       */
      ".wbl-panel{position:fixed;z-index:1100;box-sizing:border-box;width:min(272px,calc(100vw - 24px));",
      "padding:12px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.18));",
      "border-radius:14px;background:#ffffff !important;",
      "box-shadow:0 8px 32px rgba(0,0,0,.28);font-size:12px;line-height:18px;",
      "color:#3a3a3a}",
      ".wbl-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}",
      ".wbl-title{flex:none;white-space:nowrap;font-size:13px;font-weight:600;",
      "color:var(--dsw-alias-label-primary,CanvasText)}",
      ".wbl-head>span{min-width:0;display:flex;align-items:baseline;gap:0;overflow:hidden}",
      ".wbl-subtitle{font-size:11px;font-weight:400;color:#6b6b6b;",
      "overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".wbl-actions{flex:none;margin-left:auto;display:flex;align-items:center;gap:2px}",
      ".wbl-head-btn{appearance:none;flex:none;display:inline-flex;align-items:center;gap:4px;",
      "padding:3px 8px;border:1px solid transparent;border-radius:999px;background:transparent;font:inherit;",
      "font-size:11px;line-height:16px;font-weight:500;color:var(--dsw-alias-label-secondary,#444);",
      "cursor:pointer;transition:background-color .12s ease,border-color .12s ease,color .12s ease}",
      ".wbl-head-btn:hover:not(:disabled){background:rgba(127,127,127,.10);",
      "border-color:var(--dsw-alias-border-l2,rgba(127,127,127,.34));",
      "color:var(--dsw-alias-label-primary,CanvasText)}",
      ".wbl-head-btn:active:not(:disabled){background:rgba(127,127,127,.16)}",
      ".wbl-head-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}",
      ".wbl-head-btn:disabled{cursor:default;opacity:.6}",
      ".wbl-head-btn-primary{background:rgba(86,134,254,.10);color:var(--dsw-alias-brand-primary,#5686fe)}",
      ".wbl-head-btn-primary:hover:not(:disabled){background:rgba(86,134,254,.18);",
      "border-color:rgba(86,134,254,.34);color:var(--dsw-alias-brand-primary,#5686fe)}",
      ".wbl-spin{animation:wbl-spin .9s linear infinite}",
      "@keyframes wbl-spin{to{transform:rotate(360deg)}}",
      "@media (prefers-reduced-motion:reduce){.wbl-spin{animation:none;opacity:.55}",
      ".wbl-trigger,.wbl-head-btn{transition:none}}",
      ".wbl-table{width:100%;border-collapse:collapse}",
      ".wbl-table thead th{text-align:left;font-weight:500;font-size:11px;padding:0 0 2px;",
      "border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));",
      "color:var(--dsw-alias-label-secondary,#888)}",
      ".wbl-table tbody th,.wbl-table tbody td{padding:7px 0 6px;text-align:left;font-weight:400;",
      "border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.14));vertical-align:top}",
      ".wbl-table tbody tr:last-child th,.wbl-table tbody tr:last-child td{border-bottom:0}",
      ".wbl-num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;padding-left:8px}",
      ".wbl-row-current th,.wbl-row-current td{font-weight:600}",
      ".wbl-switch{appearance:none;display:flex;align-items:flex-start;gap:6px;width:100%;padding:0;border:0;",
      "background:transparent;font:inherit;color:inherit;text-align:left;cursor:pointer;min-width:0}",
      ".wbl-switch:disabled{cursor:default}",
      /* The row is read-only: account switching is the upstream write path, and
         this panel must not imply otherwise. */
      ".wbl-table tbody tr{cursor:default}",
      ".wbl-switch:not(:disabled):hover .wbl-name{color:var(--dsw-alias-label-primary,CanvasText)}",
      ".wbl-switch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px;",
      "border-radius:4px}",
      ".wbl-who{display:flex;flex-direction:column;min-width:0;gap:1px}",
      ".wbl-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".wbl-mark{display:flex;flex-wrap:wrap;gap:6px;font-size:11px;line-height:15px;font-weight:400}",
      ".wbl-mark-current{color:var(--dsw-alias-state-success-primary,#22a06b);white-space:nowrap}",
      ".wbl-mark-reason{color:var(--dsw-alias-state-warn-primary,#f59e0b);min-width:0}",
      ".wbl-foot{padding-top:8px;font-size:11px;line-height:16px;",
      "color:var(--dsw-alias-label-tertiary,#999)}",
      ".wbl-empty{padding:8px 0;color:var(--dsw-alias-label-secondary,#888)}",
      ".wbl-lane-row th{padding-top:10px;font-size:11px;font-weight:600;",
      "color:var(--dsw-alias-label-secondary,#888);border-bottom:1px solid transparent}",
    ].join("");

    function ensureReadoutCss() {
      try {
        if (typeof document === "undefined") return;
        if (document.getElementById(READOUT_CSS_ID) !== null) return;
        const tag = document.createElement("style");
        tag.id = READOUT_CSS_ID;
        tag.textContent = READOUT_CSS;
        (document.head || document.documentElement).appendChild(tag);
      } catch {
        // No styling is better than no readout: the component still works unstyled.
      }
    }

    /**
     * A balance as the upstream prints it: whole credits, grouped, FLOORED.
     *
     * Flooring rather than rounding is the upstream's own rule and it matters: a
     * rounded 2,196.61 would print 2,197, i.e. claim a credit the account does not
     * have.
     */
    function formatBalance(value) {
      if (typeof value !== "number" || !Number.isFinite(value)) return "—";
      return Math.floor(value).toLocaleString("en-US");
    }

    /**
     * The balance of one ranked row.
     *
     * TWO SHAPES EXIST and both are real: `/status` sends a bare NUMBER
     * (`credits: 1856.02`), `/accounts` sends an OBJECT (`credits: { total }`).
     * Reading only `.total` is what once made every real response render `—`.
     */
    function balanceOf(row) {
      if (row === undefined || row.credits === undefined || row.credits === null) return undefined;
      if (typeof row.credits === "number") return row.credits;
      if (typeof row.credits === "object" && typeof row.credits.total === "number") return row.credits.total;
      return undefined;
    }

    /** Short labels for a probe outcome, in the panel's own words. */
    const OUTCOME_MARK = {
      ok: "可用",
      "rate-limited": "被限流",
      "model-busy": "模型繁忙",
      "out-of-credit": "积分耗尽",
      "credential-rejected": "登录已失效",
      "credential-expired": "登录已过期",
      "account-restricted": "被上游限制",
      "channel-rejected": "渠道拒绝",
      "not-found": "账号不存在",
      unavailable: "连不上上游——上游没有给出可用答复",
      failed: "请求失败",
    };

    /**
     * Why this account cannot serve, and how long until it can — or undefined.
     *
     * THE SECOND LINE IS THE POINT. The screenshot the user compared against says
     * `✗ 连不上上游——上游没有给出可用答复` under the selected account's name; a table
     * of names and numbers alone cannot answer "why is this one marked red".
     *
     * `excludedBy` is the authoritative verdict (it is what the ranking actually
     * used), so it wins over the raw last probe outcome. When the two disagree —
     * a cooldown that has elapsed — the panel must not print a failure beside an
     * account the pool is happily billing.
     */
    function reasonOf(row, nowMs) {
      if (row === undefined) return undefined;
      if (row.gatewayAuth && row.gatewayAuth.pendingRetest === true) {
        return "✗ 待复测 · 网关 401 已连续 " + row.gatewayAuth.count + " 次，需要重新测试";
      }
      const probe = row.probe;
      if (row.excludedBy !== undefined) {
        const label = OUTCOME_MARK[row.excludedBy] || EXCLUSION_TEXT[row.excludedBy] || "不可用";
        const until = probe !== undefined && typeof probe.retryAtMs === "number"
          ? recoversInText(probe.retryAtMs, nowMs)
          : "";
        return "✗ " + label + (until === "" ? "" : " · " + until);
      }
      // No exclusion, but a probe that did not succeed: the account is usable now,
      // and saying so would be a second, contradicting claim. Silence is correct.
      return undefined;
    }

    /** "约 N 小时后" / "约 N 分钟后" / "" when the instant has passed. */
    function recoversInText(untilMs, nowMs) {
      const left = untilMs - (nowMs === undefined ? Date.now() : nowMs);
      if (left <= 0) return "";
      const minute = 60 * 1000;
      const hour = 60 * minute;
      const day = 24 * hour;
      if (left < minute) return "即将恢复";
      if (left < hour) return "约 " + Math.round(left / minute) + " 分钟后";
      if (left < day) return "约 " + Math.round(left / hour) + " 小时后";
      return "约 " + Math.round(left / day) + " 天后";
    }

    /**
     * Whether a row can serve right now.
     *
     * Three states, because "not measured" is neither healthy nor broken: green
     * would assert a health nobody checked, red a failure nobody saw.
     */
    /**
     * The dot's state for one account.
     *
     * `excludedBy` IS THE ONLY USABILITY VERDICT. It is what `rankPool` actually used,
     * so an account whose cooldown has elapsed is usable even though its last probe
     * failed — that probe is HISTORY, not the current verdict.
     *
     * Reading `probe.outcome` here made a usable account show a red dot while the
     * settings card listed it as 可用: the same fact, two answers, on two screens. The
     * panel is read-only, so a red dot there is a claim the user cannot act on — it has
     * to agree with the ranking beside it.
     */
    function rowTone(row) {
      if (row === undefined) return "unknown";
      if (row.excludedBy !== undefined) return "error";
      // Usable, but never measured: grey rather than green, because "no evidence" is
      // not the same claim as "verified working".
      if (row.probe === undefined) return "unknown";
      return "ok";
    }

    const TONE_COLOR = {
      ok: "var(--dsw-alias-state-success-primary,#22a06b)",
      error: "var(--dsw-alias-state-error-primary,#ef4444)",
      unknown: "var(--dsw-alias-label-dimmed,#9aa0a6)",
    };

    /** The provider the session's model picker is pointed at, or undefined. */
    function selectedProviderOf(useProjection) {
      if (typeof useProjection !== "function") return undefined;
      let projection;
      try {
        projection = useProjection("modelSelection");
      } catch {
        return undefined;
      }
      const selection = projection === undefined || projection === null
        ? undefined
        : (projection.next ?? projection.lastUsed);
      const provider = selection === undefined || selection === null ? undefined : selection.provider;
      return typeof provider === "string" && provider !== "" ? provider : undefined;
    }

    /** "WB CN 积分" / "WB AI 积分", the upstream's own titles. */
    function panelTitleOf(region) {
      return (region === "global" ? "WB AI" : "WB CN") + " 积分";
    }

    /**
     * The chip's label: the region plus the lane's own name.
     *
     * THE REGION ALONE IS NOT ENOUGH HERE. The upstream chip can say "WB CN" and
     * be unambiguous because it owns that one provider; this plugin serves N lane
     * providers, all in the same region. Without the lane name, five lanes would
     * show five identical chips — and, worse, the reader could not tell which lane
     * the balance belongs to. The "WorkBuddy · " prefix is dropped so the pill
     * stays the height of one line.
     */
    function chipLabelOf(lane) {
      const region = lane !== undefined && lane.region === "global" ? "WB AI" : "WB CN";
      const raw = lane === undefined ? "" : String(lane.label || lane.id || "");
      const short = raw.replace(/^WorkBuddy\s*·\s*/i, "").trim();
      return short === "" ? region : region + " · " + short;
    }

    /** `HH:mm` — the footer's "最近刷新". */
    function clockOf(value) {
      if (typeof value !== "number") return "—";
      try {
        return new Date(value).toLocaleTimeString(void 0, { hour: "2-digit", minute: "2-digit" });
      } catch {
        return "—";
      }
    }

    /** Which account the lane says it will bill, with a usable fallback. */
    function servingRowOf(lane) {
      const ranked = (lane && lane.ranked) || [];
      if (lane !== undefined && lane.wouldServe !== null && lane.wouldServe !== undefined) {
        const matched = ranked.filter(function (row) { return row.accountId === lane.wouldServe; })[0];
        if (matched !== undefined) return matched;
      }
      // `wouldServe` is null while the host has not ranked yet. Falling back to the
      // first usable row keeps the balance honest in that window instead of
      // printing "0 个账号" above a list of four.
      return ranked.filter(function (row) { return row.excludedBy === undefined; })[0] || ranked[0];
    }

    /**
     * One paged panel per lane, opened from the composer chip.
     *
     * `lanes` is what to draw: the ACTIVE lane normally, or every lane when the
     * host gave us no modelSelection projection to gate on (see `LaneReadouts`).
     */
    function CreditsPanel(props) {
      const h = React.createElement;
      const lanes = props.lanes || [];
      const [refreshing, setRefreshing] = [props.refreshing === true, props.onRefresh];
      const now = Date.now();
      const rows = [];
      /**
       * Whether ANY row carries a balance. The footer needs it as a second signal:
       * a host that does not report `measuredAtMs` can still plainly have numbers
       * on screen, and printing "尚未读取" above them would be a worse lie than
       * admitting the time is unknown.
       */
      let anyBalance = false;

      lanes.forEach(function (lane) {
        const ranked = lane.ranked || [];
        const serving = servingRowOf(lane);
        if (props.showLaneHeaders === true) {
          rows.push(h("tr", { key: "lane-" + lane.id, className: "wbl-lane-row" },
            h("th", { colSpan: 2, scope: "colgroup" },
              (lane.label || lane.id) + " · " + ranked.length + " 个账号")));
        }
        if (ranked.length === 0) {
          rows.push(h("tr", { key: "empty-" + lane.id },
            h("td", { className: "wbl-empty", colSpan: 2 }, "这条 lane 还没有账号")));
          return;
        }
        ranked.forEach(function (row) {
          const value = balanceOf(row);
          if (value !== undefined) anyBalance = true;
          /**
           * A DASH MUST SAY WHY IT IS A DASH.
           *
           * "—" is the same pixel for three different states: nothing measured yet,
           * the upstream refused the read, and a response without a total. The
           * first is fixed by pressing 刷新, the others are not — so the reason
           * travels as the cell's title instead of being flattened into the dash.
           */
          const missingReason = value !== undefined
            ? undefined
            : (row.creditError !== undefined
              ? row.creditError
              : (props.measuredAtMs === undefined ? "尚未读取积分" : "这一行没有余额"));
          const tone = rowTone(row);
          const isServing = row === serving;
          const reason = reasonOf(row, now);
          const spoken = [isServing ? "当前选用" : undefined, reason].filter(Boolean).join(" · ");
          rows.push(h("tr", {
            key: lane.id + "-" + row.accountId,
            className: isServing ? "wbl-row-current" : undefined,
            title: spoken === "" ? undefined : spoken,
          },
            h("th", { scope: "row" },
              h("button", {
                type: "button",
                className: "wbl-switch",
                // Switching accounts is the UPSTREAM plugin's write path (and its
                // own settings card is where that belongs). A read-only surface
                // must not pretend: the button is present for the state dot and the
                // name, and it is disabled because this panel cannot bill another
                // account on the upstream's behalf.
                disabled: true,
                "aria-label": (row.accountName || row.accountId) + (spoken === "" ? "" : " —— " + spoken),
              },
                h("span", { className: "wbl-dot", style: { background: TONE_COLOR[tone], marginTop: "7px" } }),
                h("span", { className: "wbl-who" },
                  h("span", { className: "wbl-name" }, row.accountName || String(row.accountId).slice(0, 8)),
                  spoken === "" ? null : h("span", { className: "wbl-mark" },
                    isServing ? h("span", { className: "wbl-mark-current" }, "当前选用") : null,
                    reason === undefined ? null : h("span", { className: "wbl-mark-reason" }, reason)),
                ),
              ),
            ),
            h("td", { className: "wbl-num", title: missingReason }, formatBalance(value)),
          ));
        });
      });

      return h("div", {
        className: "wbl-panel",
        role: "dialog",
        "aria-label": props.title,
        ref: props.panelRef,
        /**
         * The surface colour is INLINE, not only in the class.
         *
         * WHY. The stylesheet is injected once into the host document; an earlier
         * build's stylesheet (or a host rule with higher specificity) can still be in
         * place, and a translucent panel over chat text is unreadable. An inline
         * background cannot be overridden by a class and does not depend on the tag
         * having been injected at all.
         *
         * `color` travels with it: an opaque white box with inherited light text would
         * be worse than the translucent one.
         */
        style: {
          ...props.style,
          background: "#ffffff",
          color: "#1f1f1f",
          border: "1px solid rgba(0,0,0,.22)",
          boxShadow: "0 8px 32px rgba(0,0,0,.28)",
        },
      },
        h("div", { className: "wbl-head" },
          h("span", null,
            h("span", { className: "wbl-title" }, props.title),
            props.subtitle === undefined
              ? null
              : h("span", { className: "wbl-subtitle" }, " · " + props.subtitle),
          ),
          h("span", { className: "wbl-actions" },
            h("button", {
              type: "button",
              className: "wbl-head-btn",
              disabled: refreshing,
              title: "重新读取每个账号的余额与状态",
              onClick: props.onRefresh,
            },
              h("svg", {
                className: refreshing ? "wbl-spin" : undefined,
                viewBox: "0 0 16 16", width: 12, height: 12, fill: "none", "aria-hidden": "true",
              },
                h("path", { d: "M13.3 8a5.3 5.3 0 1 1-1.55-3.75", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round" }),
                h("path", { d: "M13.4 2.2v2.9h-2.9", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" }),
              ),
              h("span", null, refreshing ? "刷新中" : "刷新"),
            ),
            props.onOpenSettings === undefined ? null : h("button", {
              type: "button",
              className: "wbl-head-btn wbl-head-btn-primary",
              title: "打开 WorkBuddy Lanes 设置（账号排序、模式、模型）",
              /**
               * CLOSE THE PANEL FIRST, THEN OPEN SETTINGS.
               *
               * WHY THE ORDER MATTERS. The settings surface is a modal that covers the
               * composer — but this popover is positioned `fixed` at z-index 1100, so it
               * painted ON TOP of the settings page: a floating credit panel over a
               * form you can no longer read. Nothing closed it, because opening
               * settings is a host action this component knows nothing about.
               *
               * The close has to happen here rather than in a click-outside handler: the
               * click lands INSIDE the panel, which is exactly what the outside handler
               * ignores.
               */
              onClick: function (event) {
                if (typeof props.onClose === "function") props.onClose();
                props.onOpenSettings(event);
              },
            },
              h("svg", { viewBox: "0 0 16 16", width: 12, height: 12, fill: "none", "aria-hidden": "true" },
                h("circle", { cx: 8, cy: 8, r: 2.2, stroke: "currentColor", strokeWidth: 1.5 }),
                h("path", { d: "M8 1.6v1.5M8 12.9v1.5M1.6 8h1.5M12.9 8h1.5M3.5 3.5l1.06 1.06M11.44 11.44l1.06 1.06M12.5 3.5l-1.06 1.06M4.56 11.44L3.5 12.5", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round" }),
              ),
              h("span", null, "设置"),
            ),
          ),
        ),
        props.failure === undefined ? null : h("p", { className: "wbl-empty" }, "读取失败：" + props.failure),
        props.loading === true && rows.length === 0
          ? h("p", { className: "wbl-empty" }, "读取中…")
          : h("table", { className: "wbl-table" },
              h("thead", null, h("tr", null,
                h("th", { scope: "col" }, "账号"),
                h("th", { scope: "col", className: "wbl-num" }, "积分"),
              )),
              h("tbody", null, rows),
            ),
        /*
         * THE FOOTER SAYS WHEN THE BALANCES WERE READ, NOT WHEN THE PAGE FETCHED.
         *
         * WHY. It used to print the browser clock at fetch time. A panel whose region
         * had never measured anything — every credit a dash, every account without a
         * verdict — still printed a fresh "最近刷新 14:24", which reads as "the numbers
         * are current and they are empty". The honest sentence is "尚未读取", and it is
         * what tells the user to press 刷新.
         */
        h("div", { className: "wbl-foot" },
          refreshing
            ? "正在读取……"
            : props.measuredAtMs !== undefined
              ? "最近刷新 " + clockOf(props.measuredAtMs)
              : anyBalance
                ? "最近刷新 未知（宿主未报告读取时间）"
                : "尚未读取积分，点「刷新」读一次"),
        /*
         * WHY EVERY CELL IS EMPTY, when it is.
         *
         * An account with no credits field and no creditError was never measured; one
         * WITH a creditError was measured and refused. Both render a dash in the table,
         * so without this line the two are indistinguishable — and only one of them is
         * worth pressing 刷新 for.
         */
        props.measuredAtMs === undefined && !anyBalance && rows.length > 0
          ? h("p", { className: "wbl-empty" }, "还没有余额快照。第一轮读取会在打开面板时自动发生；若一直为空，点「刷新」。")
          : null,
      );
    }

    /**
     * The composer chip: one pill for the lane the session is currently using.
     *
     * GATING. The upstream draws its chip only while the selected provider is its
     * own, and that rule is not cosmetic: `conversation.input.right` is a shared
     * LIST seat, so a plugin that draws unconditionally crowds out every other
     * occupant. Here the test is `selectedProvider === lane.provider` for one of
     * OUR lane providers.
     *
     * NO PROJECTION, NO GATE, ONE CHIP. A host too old to project `modelSelection`
     * cannot say which lane is active. Drawing all of them is what made the row
     * wrap; drawing none would hide the balances entirely. So the fallback is ONE
     * chip for all lanes, and the panel lists them with a header per lane.
     */
    function LaneReadouts(props) {
      const h = React.createElement;
      /**
       * ONE SEAT DRAWS, TWO SEATS REGISTER.
       *
       * Both slots are registered so a host that crowds one out still shows the
       * readout, but the component itself must pick exactly one — otherwise the
       * same chip appears twice in the composer. The upstream plugin solves this
       * with its own `creditPosition` setting and defaults to the composer row;
       * that default is right here too, because the dock is the ambient strip
       * that already carries the shell's token pills.
       */
      if (props.position === "stats") return null;
      const state = React.useState({ kind: "loading", lanes: [] });
      const view = state[0];
      const setView = state[1];
      const openState = React.useState(false);
      const open = openState[0];
      const setOpen = openState[1];
      const refreshState = React.useState(false);
      const refreshing = refreshState[0];
      const setRefreshing = refreshState[1];
      /**
       * NO BROWSER-CLOCK STAMP HERE ANY MORE. It used to be set on every fetch and
       * printed as "最近刷新", which measured the fetch rather than the balances — see
       * the footer. The panel now reads `diagnostics.measuredAtMs` off the host.
       */
      const anchorRef = React.useRef(null);
      const panelRef = React.useRef(null);
      const placeState = React.useState(undefined);
      const place = placeState[0];
      const setPlace = placeState[1];

      ensureReadoutCss();

      /**
       * Read /status.
       *
       * `refresh` IS NOT COSMETIC. /status answers from the host's last snapshot and
       * does NOT measure on an ordinary call — that is what keeps the 60s poll free.
       * The panel's 刷新 button therefore has to say `?refresh=1`, or pressing it
       * re-reads the very snapshot it was meant to replace: the numbers stay put and
       * the click reads as broken.
       *
       * The clock now comes from the HOST (`diagnostics.measuredAtMs`), because the
       * browser's `Date.now()` at fetch time measures the fetch, not the balances.
       * That difference is why an empty panel could honestly print "最近刷新 14:24".
       */
      const load = React.useCallback(function (options) {
        const refresh = options !== undefined && options.refresh === true;
        return fetch(ROUTE_PREFIX + "/status" + (refresh ? "?refresh=1" : ""), { headers: { accept: "application/json" }, credentials: "same-origin" })
          .then(function (response) {
            if (!response.ok) throw new Error("HTTP " + response.status);
            return response.json();
          })
          .then(function (body) {
            setView({ kind: "ready", lanes: body.lanes || [] });
          })
          .catch(function (error) {
            setView({ kind: "error", lanes: [], message: error && error.message ? error.message : String(error) });
          });
      }, []);

      React.useEffect(function () {
        let cancelled = false;
        const tick = function () { if (!cancelled) load(); };
        tick();
        // Cheap: /status answers from the host's own snapshot, no upstream read.
        const timer = setInterval(tick, 60000);
        return function () { cancelled = true; clearInterval(timer); };
      }, [load]);

      // Place the panel above the chip, measured from the trigger. `position:
      // fixed` + a real measurement is what keeps a ~270px popover out of the
      // composer's clipping box — the reason the old absolute div overlapped.
      React.useEffect(function () {
        if (!open) return undefined;
        const measure = function () {
          const anchor = anchorRef.current;
          if (anchor === null || anchor === undefined || typeof anchor.getBoundingClientRect !== "function") return;
          const rect = anchor.getBoundingClientRect();
          const width = 272;
          const margin = 12;
          const left = Math.min(Math.max(margin, rect.right - width), Math.max(margin, (window.innerWidth || 1024) - width - margin));
          setPlace({ position: "fixed", left: left, bottom: Math.max(margin, (window.innerHeight || 768) - rect.top + 8), zIndex: 1100 });
        };
        measure();
        const onDown = function (event) {
          const target = event.target;
          const anchor = anchorRef.current;
          const panel = panelRef.current;
          if (anchor !== null && anchor !== undefined && anchor.contains(target)) return;
          if (panel !== null && panel !== undefined && panel.contains(target)) return;
          setOpen(false);
        };
        const onKey = function (event) { if (event.key === "Escape") setOpen(false); };
        document.addEventListener("mousedown", onDown);
        document.addEventListener("keydown", onKey);
        window.addEventListener("resize", measure);
        return function () {
          document.removeEventListener("mousedown", onDown);
          document.removeEventListener("keydown", onKey);
          window.removeEventListener("resize", measure);
        };
      }, [open]);

      const lanes = view.lanes || [];
      const selectedProvider = selectedProviderOf(props.useProjection);
      const gated = typeof props.useProjection === "function";

      /**
       * Which lane this chip speaks for.
       *
       * THREE CASES, in order of certainty:
       *
       *  1. A projection names one of our lane providers → that lane, and only
       *     that lane. This is the normal path, and it is what stops another
       *     provider's turn from showing a lane's balance.
       *  2. No projection to read (a host that predates it, or a test harness) but
       *     exactly ONE lane exists → that lane. With one lane there is nothing to
       *     disambiguate, and drawing one chip is strictly more useful than drawing
       *     a summary of one.
       *  3. Several lanes and nothing saying which is in use → one AGGREGATE chip
       *     ("N 条 lane"), whose panel lists every lane with its own header. Drawing
       *     one chip per lane is the thing that wrapped the composer row and made
       *     the layout look broken.
       */
      const matched = selectedProvider === undefined
        ? undefined
        : lanes.filter(function (lane) { return lane.provider === selectedProvider; })[0];

      /**
       * THE GATE, WITH ONE DELIBERATE EXCEPTION WHILE LOADING.
       *
       * Once `/status` has answered, the gate is exact: a provider that is not one
       * of our lanes draws nothing. That is what keeps a DeepSeek turn from
       * displaying a lane's balance.
       *
       * Before the answer lands there is no lane list, so "no match" cannot be
       * told apart from "not loaded yet" — and returning null in that window is
       * precisely how a working readout once looked like a plugin that registered
       * nothing. So during loading the chip IS drawn, but only when the selection
       * plausibly could be ours: no provider at all, or a provider in this plugin's
       * own family. A DeepSeek or Qwen turn therefore still draws nothing, while a
       * lane session gets a "读取中…" pill for the few hundred milliseconds the
       * host's own snapshot takes.
       */
      /**
       * The gate itself.
       *
       * `isOurProvider` comes from this plugin's SAVED lane list (the host passes
       * it in at registration), not from a prefix guess on the provider id: a lane
       * may be given any provider name, and "the id starts with workbuddy" is a
       * convention, not a contract. With the saved list in hand the question "is
       * this session using one of my lanes?" is answered exactly, at first paint,
       * before `/status` has said anything.
       *
       * WHILE LOADING, THE CHIP STILL DRAWS. If the session is on one of our lanes,
       * the lane's row is not in hand yet, so there is nothing to summarise — but
       * an empty composer row is indistinguishable from a plugin that failed to
       * load, which is exactly the misreading this whole component exists to fix.
       * The pill says "读取中…" for the few hundred milliseconds it takes.
       */
      const mine = typeof props.isOurProvider === "function"
        ? props.isOurProvider(selectedProvider)
        : selectedProvider !== undefined && String(selectedProvider).startsWith("workbuddy");
      const pending = view.kind === "loading";
      const active = matched !== undefined
        ? matched
        : gated
          ? undefined
          : lanes.length === 1 ? lanes[0] : undefined;

      if (gated && active === undefined && !(pending && mine)) return null;

      const shown = active === undefined ? lanes : [active];

      const serving = servingRowOf(active);
      const total = active === undefined ? undefined : balanceOf(serving);
      const label = active === undefined ? "WorkBuddy" : chipLabelOf(active);
      const provider = active === undefined ? undefined : active.provider;
      /**
       * The panel's subtitle: the LANE's short name, not its provider id.
       *
       * The header is one line in a 272px popover next to two buttons. A provider
       * id is long enough to be ellipsised mid-word there, which reads as a
       * rendering fault; the lane name is what a reader actually uses to tell one
       * panel from another. The id stays in the chip tooltip and its aria label,
       * where length costs nothing.
       */
      const subtitle = active === undefined
        ? undefined
        : chipLabelOf(active).replace(/^WB (CN|AI) · /, "");
      /**
       * THE CHIP IS ALWAYS DRAWN, INCLUDING BEFORE THE FIRST ANSWER.
       *
       * Returning null while loading is indistinguishable from "this plugin
       * registered nothing" — the exact reading that made the missing readout look
       * like a dead plugin. So the loading and failed states draw the same pill with
       * a status word where the balance would be, and the panel explains.
       */
      const summary = view.kind === "loading"
        ? "读取中…"
        : view.kind === "error"
          ? "读数失败"
          : active === undefined
            ? lanes.length === 0 ? "没有 lane" : lanes.length + " 条 lane"
            : (total === undefined ? (shown[0].ranked || []).length + " 个账号" : formatBalance(total));
      const tone = view.kind === "error" ? "error" : active === undefined ? "unknown" : rowTone(serving);
      const title = active === undefined ? "WorkBuddy 积分" : panelTitleOf(active.region);

      const chip = h("button", {
        type: "button",
        ref: anchorRef,
        className: "wbl-trigger",
        "aria-haspopup": "dialog",
        "aria-expanded": open,
        // The provider belongs in the tooltip, not the pill: lane labels are
        // already distinct to a reader ("刘剑晓" vs "刘小木"), while five
        // "workbuddy-lane-N" suffixes would break one line into five. The aria
        // label carries the same fact for a screen reader.
        title: provider === undefined
          ? "查看每个账号的余额与状态"
          : "查看每个账号的余额与状态（provider: " + provider + "）",
        "aria-label": label + " 积分 " + summary + (provider === undefined ? "" : "，provider " + provider),
        onClick: function () { setOpen(!open); },
      },
        h("span", { className: "wbl-dot", style: { background: TONE_COLOR[tone] } }),
        h("span", null, label),
        h("span", { style: { opacity: 0.75 } }, " · " + summary),
      );

      if (!open) return h("span", { className: "wbl-root" }, chip);

      const panel = h(CreditsPanel, {
        title: title,
        subtitle: subtitle,
        lanes: shown,
        /**
         * The HOST snapshot time for the lane being shown, or undefined when the
         * region has never measured. Never the browser clock — see the footer.
         */
        measuredAtMs: active === undefined
          ? undefined
          : (active.diagnostics === undefined ? undefined : active.diagnostics.measuredAtMs),
        loading: view.kind === "loading",
        failure: view.kind === "error" ? (view.message || "未知错误") : undefined,
        showLaneHeaders: active === undefined,
        refreshing: refreshing,
        onRefresh: function () {
          if (refreshing) return;
          setRefreshing(true);
          // `refresh: true` is the whole point of the button; without it this is a
          // re-render, not a re-read.
          load({ refresh: true }).then(function () { setRefreshing(false); }, function () { setRefreshing(false); });
        },
        onOpenSettings: props.onOpenSettings,
        /**
         * Lets the panel dismiss itself for actions that navigate away.
         *
         * The panel is `position: fixed` at z-index 1100, so anything it opens behind
         * itself is unreadable until it is closed. A click inside the panel does not
         * reach the click-outside handler, so the panel has to close itself.
         */
        onClose: function () { setOpen(false); },
        panelRef: panelRef,
        style: place,
      });

      const portal = typeof ReactDOM !== "undefined" && ReactDOM !== null && typeof ReactDOM.createPortal === "function"
        && typeof document !== "undefined" && document.body;
      return h("span", { className: "wbl-root" }, chip,
        portal ? ReactDOM.createPortal(panel, document.body) : panel);
    }

    const inject = ["slots"];

    const SETTINGS_SECTION_ID = "dsh-connect-workbuddy-lanes";

    /**
     * Mount the settings section with a live settings scope.
     *
     * `configForms` is probed rather than injected: a host that does not provide
     * it must still load this module, or the card disappears entirely instead of
     * degrading to read-only.
     */
    function apply(ctx) {
      let scope;
      try {
        scope = scopeOf(configFormsOf(ctx));
      } catch {
        scope = undefined;
      }
      const disposers = [];

      try {
        disposers.push(
          ctx.slots.inject("settings.section", function () {
            return ctx.slots.register(
              {
                name: "settings.section",
                id: SETTINGS_SECTION_ID,
                order: 36,
                label: function () { return "WorkBuddy Lanes"; },
                locale: name,
                inject: function () { return { surface: "settings" }; },
              },
              function () {
                // The scope is re-resolved per render: it may appear after `apply`.
                const live = scope ?? scopeOf(configFormsOf(ctx));
                return React.createElement(LanesCard, { scope: live });
              },
            );
          }),
        );
      } catch (error) {
        console.error("[workbuddy-lanes] settings card failed to register:", error);
      }

      /**
       * Where the chip is allowed to draw.
       *
       * TWO SEATS, ONE VISIBLE. `conversation.input.right` is the row beside the
       * send button (the upstream's own seat, and where a credit readout belongs);
       * `conversation.composer.dock` is the strip underneath. Both are registered
       * because the same list seat can be crowded out by another plugin, but only
       * the chosen one draws — otherwise the readout appears twice.
       */
      const POSITION = "composer";

      /** Open this plugin's own settings section, best route first. */
      const openSettings = function () {
        try {
          const slots = ctx.get("slots");
          const seat = slots && typeof slots.entries === "function"
            ? slots.entries("sidebar.settings")[0]
            : undefined;
          const instance = seat && seat.store && typeof seat.store.create === "function" ? seat.store.create() : undefined;
          const openSection = instance && instance.actions && instance.actions.openSection;
          if (typeof openSection === "function") {
            openSection(SETTINGS_SECTION_ID);
            return;
          }
        } catch {
          // Fall through to the chrome route below.
        }
        try {
          const panel = document.querySelector('[data-shortcut-modal="settings"]');
          if (panel === null) {
            const trigger = Array.from(document.querySelectorAll('button[aria-haspopup="dialog"][aria-expanded]'))
              .find(function (button) { return button.getAttribute("aria-expanded") !== "true"; });
            if (trigger === undefined) return;
            trigger.click();
          }
          const tryClick = function (attempt) {
            const scope = document.querySelector('[data-shortcut-modal="settings"]');
            if (scope === null) return;
            const row = Array.from(scope.querySelectorAll("button"))
              .find(function (button) { return (button.textContent || "").trim() === "WorkBuddy Lanes"; });
            if (row !== undefined) {
              row.click();
              return;
            }
            if (attempt > 0) setTimeout(function () { tryClick(attempt - 1); }, 70);
          };
          tryClick(4);
        } catch {
          // A host with no reachable settings shell simply does nothing here.
        }
      };

      /**
       * REGISTER UNCONDITIONALLY, SYNCHRONOUSLY.
       *
       * WHY THIS IS NOT INSIDE A `fetch().then()`. The host hands out slots while
       * `apply` runs; a registration that lands after that promise resolves may never
       * be seen. The upstream documents the same rule for its own chip ("Registration
       * is unconditional; the gate reads the Host's modelSelection projection and
       * returns null for every other provider").
       *
       * So one readout is registered per SLOT, not per lane: the slot exists
       * immediately, and lanes added later appear without re-registration.
       */
      for (const slotName of ["conversation.input.right", "conversation.composer.dock"]) {
        try {
          disposers.push(
            ctx.slots.inject(slotName, function () {
              return ctx.slots.register(
                {
                  name: slotName,
                  id: "dsh-connect-workbuddy-lanes-credits-" + slotName.replace(/\./g, "-"),
                  order: 12,
                  locale: name,
                  inject: function () {
                    // The SEAT each registration occupies, so the host can place it.
                    // The COMPONENT draws only in `composer`: registering both seats
                    // is how the chip survives a host where the other seat is
                    // crowded out, but drawing in both would show it twice.
                    return {
                      position: slotName === "conversation.input.right" ? "composer" : "stats",
                      onOpenSettings: openSettings,
                    };
                  },
                },
                function (slotProps) {
                  const props = slotProps || {};
                  return React.createElement(LaneReadouts, {
                    // The seat this registration is drawing in. The component
                    // draws only in `composer`; see the note there.
                    position: props.position,
                    onOpenSettings: openSettings,
                    // THE GATE. The host hands every session-scoped slot this
                    // hook, and it is the only way to learn which provider the
                    // session is pointed at. Without it the readout cannot tell
                    // "my lane is in use" from "another provider is", and would
                    // draw for every model in the picker.
                    useProjection: props.useProjection,
                    // Which provider ids are OURS, answered before the first
                    // /status read. Re-read per render because lanes can be added
                    // or renamed while the session stays open.
                    isOurProvider: function (provider) {
                      if (provider === undefined) return false;
                      const live = lanesOf(scope ?? scopeOf(configFormsOf(ctx)));
                      return live.some(function (lane) { return lane.provider === provider; });
                    },
                  });
                },
              );
            }),
          );
        } catch (error) {
          console.error("[workbuddy-lanes] credit readout failed to register on " + slotName + ":", error);
        }
      }

      return function () {
        for (const dispose of disposers.splice(0)) {
          try {
            dispose?.();
          } catch {
            // best effort
          }
        }
      };
    }
    module.exports.name = name;
    module.exports.inject = inject;
    module.exports.apply = apply;
    module.exports.default = { name, inject, apply };
    return module.exports;
  },
});
