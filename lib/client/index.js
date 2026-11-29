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
     * The last outcome is still surfaced, but only as the tooltip: it is history,
     * not the current verdict.
     */
    function statusCell(entry) {
      const h = React.createElement;
      if (entry === undefined) {
        return h("span", { style: { color: "var(--dsw-alias-label-secondary, #999)" } }, "未检测");
      }
      const lastOutcome = entry.probe && entry.probe.outcome;
      const title = entry.probe && entry.probe.message
        ? "上次结果：" + (EXCLUSION_TEXT[entry.excludedBy] || entry.excludedBy || lastOutcome) + " — " + entry.probe.message
        : lastOutcome === undefined ? undefined : "上次结果：" + lastOutcome;
      if (entry.excludedBy === undefined) {
        return h("span", { title: title }, lastOutcome === undefined ? "未检测" : "可用");
      }
      return h(
        "span",
        { style: { color: "#c77" }, title: title },
        EXCLUSION_TEXT[entry.excludedBy] || entry.excludedBy,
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
            ? h("div", { style: S.hint }, "还没有账号——点「编辑」勾选要参与的账号。")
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
        h("div", { style: S.hint }, "勾选要参与这条 lane 的账号，用 ↑↓ 调顺序。没勾的账号不参与。"),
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
      const adoptState = React.useState(false);
      const adoptPicker = adoptState[0];
      const setAdoptPicker = adoptState[1];

      const editingState = React.useState(null);
      const editingIndex = editingState[0];
      const setEditingIndex = editingState[1];

      const statusState = React.useState({ kind: "idle" });
      const writeStatus = statusState[0];
      const setWriteStatus = statusState[1];

      const reload = React.useCallback(function () {
        Promise.all([
          // After a save the host is reloading this plugin, so the first few reads
          // can legitimately 404. ~6s of retries covers a reload without making a
          // genuinely broken install feel like a hang.
          getJson("/status", { retries: 20, delayMs: 300 }),
          getJson("/accounts?region=cn", { retries: 20, delayMs: 300 }).catch(function () { return { accounts: [] }; }),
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
          })
          .catch(function (error) {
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
        setWriteStatus({ kind: "saving" });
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
              // The profile write makes the host tear down and re-mount this plugin,
              // so its routes disappear for a moment. \`reload()\` retries through
              // that window; nothing here needs to guess a delay.
              reload();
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
                reload();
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
        setWriteStatus({ kind: "saving" });
        try {
          const lanes = (draft === null ? [] : draft).map(toWireLane);
          const written = await saveLanesToHost(lanes, { enabled: next });
          if (written.ok === true) {
            setWriteStatus({ kind: "saved", message: next ? "已隐藏原插件的 provider" : "已恢复原插件的 provider" });
            return;
          }
          // Put the checkbox back: leaving it showing the new value while the write
          // failed is the one outcome this must never produce.
          setAdoptPicker(!next);
          setWriteStatus({ kind: "error", message: written.error || "开关保存失败" });
        } catch (error) {
          setAdoptPicker(!next);
          const message = error && error.message ? error.message : String(error);
          setWriteStatus({ kind: "error", message: message });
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
          reload();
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
        setWriteStatus({ kind: "saving" });
        try {
          const lanes = nextDraft.map(toWireLane);
          let hostError;
          try {
            const written = await saveLanesToHost(lanes);
            if (written.ok === true) {
              setWriteStatus({ kind: "saved", message: "已删除并保存" });
              reload();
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
                reload();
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
            h("button", { style: S.button, disabled: writeStatus.kind === "saving", onClick: reload }, "重新读取"),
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
            writeStatus.kind === "saving" ? h("span", { style: S.hint }, "保存中…") : null,
            writeStatus.kind === "refreshing" ? h("span", { style: S.hint }, "刷新模型中…") : null,
            writeStatus.kind === "saved" ? h("span", { style: S.hint }, "✓ " + (writeStatus.message || "已保存")) : null,
            writeStatus.kind === "error" ? h("span", { style: S.err }, "保存失败：" + writeStatus.message) : null,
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
            ...(prior.probe === undefined && row.probe !== undefined ? { probe: row.probe } : {}),
            ...(row.excludedBy === undefined ? {} : { excludedBy: row.excludedBy }),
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
     * The per-account credit readout for ONE lane, shown in the composer.
     *
     * WHY EACH LANE NEEDS ITS OWN. A lane is a separate provider, so the composer's
     * account indicator belongs to whichever provider the current model uses. The
     * upstream card shows this for its own provider; a lane that omits it looks
     * like a provider with no accounts at all — the balances exist, but nothing on
     * screen says so.
     *
     * Reads `/status` rather than duplicating the measurement: the host already
     * knows each lane's ranking and balances, and a second reading path would be a
     * second answer.
     */
    /**
     * The per-account credit readout for ONE lane, in the composer.
     *
     * DATA COMES FROM THE UPSTREAM'S OWN ROUTE. `GET
     * /plugins/dsh-connect-workbuddy/account-credits?region=cn` is the endpoint the
     * upstream's own chip uses; it reads one balance per account on demand. Reusing
     * it means a lane shows the same numbers the upstream card would, from the same
     * vault, with no second reader and no second cache that could drift.
     *
     * THE COMPONENT CANNOT BE REUSED. The upstream's client module registers itself
     * through `__ModuleLoader__` and exports nothing, and `ComposerCreditsGate` is an
     * internal closure over its own store and translator. So the panel is drawn here
     * — but the numbers are the upstream's, which is the part that matters.
     */
    /**
     * The per-lane account and balance readout, in the composer.
     *
     * ONE SOURCE: `/status`. It already carries everything this needs —
     * `ranked[]` has `accountId`, `accountName`, `credits` (a NUMBER), `probe` and
     * `excludedBy`, and `wouldServe` names the account that will be billed.
     *
     * WHY NOT THE UPSTREAM'S `account-credits` ROUTE. It returns a different shape
     * (`{ id, accountName, selected, credits: <number> }`) and costs one upstream
     * read per account. Reading both meant reconciling two shapes for the same
     * numbers, and the reconciliation is exactly where the balance silently became
     * `undefined` — the field was `credits`, and the code looked for
     * `credits.total`. One source, one shape.
     *
     * THE UPSTREAM'S COMPONENT CANNOT BE REUSED. Its client module registers through
     * `__ModuleLoader__` and exports only `apply`; `ComposerCreditsGate` is a closure
     * over its own store, translator and `WORKBUDDY_COMPOSER_PROVIDERS` — a map that
     * contains only `workbuddy` and `workbuddy-global`, so it draws nothing for a lane
     * provider by construction.
     */
    function CreditReadout(props) {
      const h = React.createElement;
      const laneId = props.laneId;

      const state = React.useState({ kind: "loading" });
      const view = state[0];
      const setView = state[1];
      const expandedState = React.useState(false);
      const expanded = expandedState[0];
      const setExpanded = expandedState[1];

      React.useEffect(function () {
        let cancelled = false;
        fetch(ROUTE_PREFIX + "/status", { headers: { accept: "application/json" }, credentials: "same-origin" })
          .then(function (response) {
            if (!response.ok) throw new Error("HTTP " + response.status);
            return response.json();
          })
          .then(function (body) {
            if (cancelled) return;
            const lane = (body.lanes || []).filter(function (item) { return item.id === laneId; })[0];
            setView({ kind: "ready", lane: lane });
          })
          .catch(function (error) {
            if (!cancelled) setView({ kind: "error", message: error && error.message ? error.message : String(error) });
          });
        return function () { cancelled = true; };
      }, [laneId]);

      /** A balance from whichever shape a row carries: a bare number or `.total`. */
      const creditOf = function (row) {
        if (row === undefined || row.credits === undefined || row.credits === null) return undefined;
        if (typeof row.credits === "number") return row.credits;
        if (typeof row.credits.total === "number") return row.credits.total;
        return undefined;
      };

      const lane = view.kind === "ready" ? view.lane : undefined;
      const ranked = (lane && lane.ranked) || [];
      /**
       * The account that will be billed.
       *
       * FALLBACK TO THE FIRST USABLE ROW. `wouldServe` is null when the host could not
       * rank anything yet (an empty lane, a measurement still in flight). Filtering
       * strictly on it made the balance `undefined` in exactly that window, so the
       * chip read "0 个账号" while the ranking below it listed four accounts — the
       * contradiction that made this look broken.
       */
      const serving = ranked.filter(function (row) {
        return lane !== undefined && row.accountId === lane.wouldServe;
      })[0] || ranked.filter(function (row) { return row.excludedBy === undefined; })[0] || ranked[0];
      const total = creditOf(serving);
      /**
       * What the chip says.
       *
       * Includes the PROVIDER id because the model picker shows the provider name
       * separately from the lane's display name — when two lanes have similar labels,
       * the provider is the only way to tell which one this chip belongs to.
       */
      const provider = props.provider || (lane && lane.provider);
      const displayName = props.label || laneId;
      const label = provider === undefined ? displayName : displayName + " · " + provider;

      // ALWAYS VISIBLE. A chip that draws nothing while loading is indistinguishable
      // from one that was never registered — which is how this looked for releases.
      const dot = h("span", {
        style: {
          width: "6px", height: "6px", borderRadius: "999px", flex: "0 0 auto",
          background: ranked.length === 0 ? "#999" : serving === undefined ? "#c77" : "#3ba55d",
        },
      });

      const summary = total === undefined
        ? ranked.length + " 个账号"
        : Math.round(total).toLocaleString();

      const chip = h(
        "span",
        {
          style: { position: "relative", display: "inline-flex", alignItems: "center", gap: "4px", cursor: "pointer" },
          title: "点击查看每个账号的余额与状态",
          onClick: function () { setExpanded(!expanded); },
        },
        dot,
        h("span", null, label),
        h("span", { style: { opacity: 0.7 } }, " · " + summary),
      );

      if (!expanded) return chip;

      return h(
        "span",
        { style: { position: "relative", display: "inline-flex" } },
        chip,
        h(
          "div",
          {
            style: {
              position: "absolute",
              bottom: "calc(100% + 6px)",
              right: 0,
              zIndex: 20,
              minWidth: "260px",
              padding: "8px 10px",
              borderRadius: "8px",
              border: "1px solid rgba(128,128,128,.3)",
              background: "var(--dsw-alias-bg-elevated, #fff)",
              boxShadow: "0 6px 20px rgba(0,0,0,.14)",
              display: "grid",
              gap: "5px",
              fontSize: "12px",
            },
          },
          h("div", { style: { ...S.hint, display: "flex", justifyContent: "space-between" } },
            h("span", null, label),
            h("span", null, ranked.length + " 个账号"),
          ),
          view.kind === "error"
            ? h("div", { style: S.err }, "读取失败：" + view.message)
            : ranked.length === 0
              ? h("div", { style: S.hint }, view.kind === "loading" ? "读取中…" : "这条 lane 还没有账号")
              : ranked.map(function (row) {
                  const value = creditOf(row);
                  const usable = row.excludedBy === undefined;
                  const isServing = lane !== undefined && row.accountId === lane.wouldServe;
                  return h(
                    "div",
                    { key: row.accountId, style: { display: "flex", alignItems: "center", gap: "6px" } },
                    h("span", {
                      style: {
                        width: "6px", height: "6px", borderRadius: "999px", flex: "0 0 auto",
                        background: usable ? "#3ba55d" : "#c77",
                      },
                    }),
                    h("span", { style: { flex: 1 } },
                      (row.accountName || String(row.accountId).slice(0, 8)) + (isServing ? "（当前）" : "")),
                    h("span", { style: { opacity: 0.75 } },
                      value === undefined ? "—" : Math.round(value).toLocaleString()),
                  );
                }),
        ),
      );
    }

    /**
     * Every lane's readout, in one slot registration.
     *
     * WHY ONE COMPONENT FOR ALL LANES. Slot registration must happen while `apply`
     * runs, but the lane list only arrives from the host afterwards. Registering one
     * readout per slot and letting it fetch the list solves both: the slot exists
     * immediately, and lanes added later appear without re-registration.
     *
     * A lane with no accounts yet is still shown — "this lane exists and has nobody
     * in it" is information, and hiding it is how a lane looks like it vanished.
     */
    function LaneReadouts() {
      const h = React.createElement;
      const state = React.useState({ kind: "loading", lanes: [] });
      const view = state[0];
      const setView = state[1];

      React.useEffect(function () {
        let cancelled = false;
        const load = function () {
          fetch(ROUTE_PREFIX + "/status", { headers: { accept: "application/json" }, credentials: "same-origin" })
            .then(function (response) {
              if (!response.ok) throw new Error("HTTP " + response.status);
              return response.json();
            })
            .then(function (body) {
              if (!cancelled) setView({ kind: "ready", lanes: body.lanes || [] });
            })
            .catch(function (error) {
              if (!cancelled) setView({ kind: "error", message: error && error.message ? error.message : String(error), lanes: [] });
            });
        };
        load();
        // A slow poll keeps the balances from going stale during a long session. It is
        // cheap: /status is answered from the host's own snapshot, no upstream read.
        const timer = setInterval(load, 60000);
        return function () { cancelled = true; clearInterval(timer); };
      }, []);

      if (view.kind === "loading") {
        return h("span", { style: S.hint }, "WorkBuddy…");
      }
      if (view.kind === "error") {
        return h("span", { style: { ...S.hint, color: "#c77" }, title: view.message }, "WorkBuddy 读数失败");
      }
      if (view.lanes.length === 0) return null;

      return h(
        "span",
        { style: { display: "inline-flex", alignItems: "center", gap: "10px", flexWrap: "wrap" } },
        view.lanes.map(function (lane) {
          return h(LaneChip, { key: lane.id, lane: lane });
        }),
      );
    }

    /** One lane: a dot, its name + provider, and the balance that will be billed. */
    function LaneChip(props) {
      const h = React.createElement;
      const lane = props.lane;
      const expandedState = React.useState(false);
      const expanded = expandedState[0];
      const setExpanded = expandedState[1];

      const ranked = lane.ranked || [];

      /**
       * Which account will be billed.
       *
       * FALLS BACK to the first usable row. `wouldServe` is null while the host has
       * not ranked yet, and filtering strictly on it made the balance undefined in
       * exactly that window — the chip then contradicted the list right below it.
       */
      const serving = ranked.filter(function (row) { return row.accountId === lane.wouldServe; })[0]
        || ranked.filter(function (row) { return row.excludedBy === undefined; })[0]
        || ranked[0];

      /** A balance from either shape: a bare number, or `{ total }`. */
      const creditOf = function (row) {
        if (row === undefined || row.credits === undefined || row.credits === null) return undefined;
        if (typeof row.credits === "number") return row.credits;
        if (typeof row.credits.total === "number") return row.credits.total;
        return undefined;
      };

      const total = creditOf(serving);
      const name = (lane.label || lane.id) + (lane.provider ? " · " + String(lane.provider).replace(/^workbuddy-/, "") : "");

      const chip = h(
        "span",
        {
          style: { position: "relative", display: "inline-flex", alignItems: "center", gap: "4px", cursor: "pointer" },
          title: "点击查看每个账号的余额与状态",
          onClick: function () { setExpanded(!expanded); },
        },
        h("span", {
          style: {
            width: "6px", height: "6px", borderRadius: "999px", flex: "0 0 auto",
            background: ranked.length === 0 ? "#999" : serving === undefined ? "#c77" : "#3ba55d",
          },
        }),
        h("span", null, name),
        h("span", { style: { opacity: 0.7 } },
          " · " + (total === undefined ? ranked.length + " 个账号" : Math.round(total).toLocaleString())),
      );

      if (!expanded) return chip;

      return h(
        "span",
        { style: { position: "relative", display: "inline-flex" } },
        chip,
        h(
          "div",
          {
            style: {
              position: "absolute",
              bottom: "calc(100% + 6px)",
              right: 0,
              zIndex: 20,
              minWidth: "260px",
              padding: "8px 10px",
              borderRadius: "8px",
              border: "1px solid rgba(128,128,128,.3)",
              background: "var(--dsw-alias-bg-elevated, #fff)",
              boxShadow: "0 6px 20px rgba(0,0,0,.14)",
              display: "grid",
              gap: "5px",
              fontSize: "12px",
            },
          },
          h("div", { style: { ...S.hint, display: "flex", justifyContent: "space-between" } },
            h("span", null, name),
            h("span", null, ranked.length + " 个账号"),
          ),
          ranked.length === 0
            ? h("div", { style: S.hint }, "这条 lane 还没有账号")
            : ranked.map(function (row) {
                const value = creditOf(row);
                const usable = row.excludedBy === undefined;
                const isServing = row === serving;
                return h(
                  "div",
                  { key: row.accountId, style: { display: "flex", alignItems: "center", gap: "6px" } },
                  h("span", {
                    style: {
                      width: "6px", height: "6px", borderRadius: "999px", flex: "0 0 auto",
                      background: usable ? "#3ba55d" : "#c77",
                    },
                  }),
                  h("span", { style: { flex: 1 } },
                    (row.accountName || String(row.accountId).slice(0, 8)) + (isServing ? "（当前）" : "")),
                  h("span", { style: { opacity: 0.75 } },
                    value === undefined ? "—" : Math.round(value).toLocaleString()),
                );
              }),
        ),
      );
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
       * One composer readout per lane.
       *
       * WHY THIS MATTERS. A lane is a distinct provider, so the composer's credit
       * indicator is per provider — the upstream shows its own there. Without these,
       * a lane looks like a provider with no accounts and no balances, and the user
       * has to open the settings panel to learn who is going to be billed.
       *
       * Registration is per MISSION and independently guarded: one lane's slot
       * failing must not cost the settings card or the other lanes' readouts.
       */
      /**
       * REGISTER UNCONDITIONALLY, SYNCHRONOUSLY.
       *
       * WHY THIS IS NOT INSIDE A `fetch().then()`. The host hands out slots while
       * `apply` runs; a registration that lands after that promise resolves may never
       * be seen. The upstream documents the same rule for its own chip ("Registration
       * is unconditional; the gate reads the Host's modelSelection projection and
       * returns null for every other provider").
       *
       * So one readout is registered per SLOT, not per lane, and it looks up its lanes
       * itself. That also means adding a lane needs no re-registration — the slot is
       * already there and the next render picks up the new lane.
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
                    return { position: slotName === "conversation.input.right" ? "composer" : "stats" };
                  },
                },
                function (slotProps) {
                  return React.createElement(LaneReadouts, {
                    positions: slotProps && slotProps.position ? [slotProps.position] : undefined,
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
