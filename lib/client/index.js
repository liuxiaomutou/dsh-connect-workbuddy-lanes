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
    // Read-only card for the lane settings.
    //
    // WHAT THIS CARD IS FOR. The host half owns the ordering; this card makes it
    // reachable and explains it. It reads the roster and the live ranking from the
    // loopback routes (`/status` and `/accounts`), and it writes NOTHING.
    //
    // WHY IT IS A THIN CLIENT. The ranking is computed on the host by the upstream
    // `rankPool`; a browser copy of that logic would drift from what actually
    // bills. So every row on screen is the host's answer.
    // ───────────────────────────────────────────────────────────────────────

    const ROUTE_PREFIX = "/plugins/dsh-connect-workbuddy-lanes";

    /** Same-origin fetch; the routes reject cross-origin reads. */
    async function getJson(path) {
      const response = await fetch("" + ROUTE_PREFIX + path, {
        headers: { accept: "application/json" },
        credentials: "same-origin",
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.json();
    }

    const MODE_LABELS = {
      priority: "按顺序（priority）",
      "round-robin": "轮转（round-robin）",
      manual: "固定（manual）",
    };

    const MODE_HINTS = {
      priority: "排序第一个可用的账号；它不可用时自动用下一个。",
      "round-robin": "按请求在可用账号之间轮转，用于分摊积分。",
      manual: "固定使用 pinned 账号；该账号不可用时直接报错，不换号。",
    };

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
      warn: {
        padding: "8px 10px",
        borderRadius: "6px",
        background: "rgba(214,158,46,.12)",
        border: "1px solid rgba(214,158,46,.4)",
      },
      err: { color: "#d33", whiteSpace: "pre-wrap" },
      lane: {
        border: "1px solid rgba(128,128,128,.28)",
        borderRadius: "8px",
        padding: "10px 12px",
        display: "grid",
        gap: "8px",
      },
      row: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
      badge: {
        fontSize: "11px",
        padding: "1px 6px",
        borderRadius: "999px",
        border: "1px solid rgba(128,128,128,.35)",
        color: "var(--dsw-alias-label-secondary, #888)",
      },
      table: { width: "100%", borderCollapse: "collapse", fontSize: "12px" },
      th: {
        textAlign: "left",
        fontWeight: 600,
        padding: "4px 6px",
        borderBottom: "1px solid rgba(128,128,128,.28)",
        color: "var(--dsw-alias-label-secondary, #888)",
      },
      td: { padding: "4px 6px", borderBottom: "1px solid rgba(128,128,128,.14)" },
      mono: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: "11px" },
    };

    function formatCredits(value) {
      return typeof value === "number" ? value.toFixed(1) : String(value);
    }

    function nameOf(lane, accountId) {
      const row = lane.ranked.find(function (entry) {
        return entry.accountId === accountId;
      });
      return row && row.accountName ? row.accountName : String(accountId).slice(0, 8);
    }

    /**
     * One lane: mode, the host's live ranking, and what it would bill now.
     *
     * The table renders the host's `ranked` array verbatim. It is NOT re-sorted
     * here: the whole point of showing it is that it matches what will bill, and
     * the host already applied rankPool.
     */
    function LaneBlock(props) {
      const lane = props.lane;
      const h = React.createElement;
      const serves = lane.ranked.filter(function (row) {
        return row.accountId === lane.wouldServe;
      })[0];
      const headerCells = ["#", "账号", "积分", "可用性"].map(function (text) {
        return h("th", { key: text, style: S.th }, text);
      });
      const rows = lane.ranked.map(function (row, index) {
        const usable = row.excludedBy === undefined;
        const availability = usable ? "可用" : EXCLUSION_TEXT[row.excludedBy] || row.excludedBy;
        return h(
          "tr",
          { key: row.accountId },
          h("td", { style: S.td }, String(index + 1)),
          h("td", { style: S.td }, row.accountName || String(row.accountId).slice(0, 8)),
          h("td", { style: S.td }, row.credits === undefined ? "—" : formatCredits(row.credits)),
          h("td", { style: usable ? S.td : Object.assign({}, S.td, { color: "#c77" }) }, availability),
        );
      });
      const badges = [];
      badges.push(h("span", { key: "mode", style: S.badge }, MODE_LABELS[lane.mode] || lane.mode));
      if (lane.serving !== null && lane.serving !== undefined) {
        badges.push(h("span", { key: "serving", style: S.badge }, "当前计费：" + nameOf(lane, lane.serving)));
      }
      const children = [
        h("div", { key: "head", style: S.row }, [h("strong", { key: "id" }, lane.id)].concat(badges)),
        h("div", { key: "hint", style: S.hint }, MODE_HINTS[lane.mode] || ""),
      ];
      if (lane.mode === "manual" && lane.pinned) {
        children.push(h("div", { key: "pin", style: S.hint }, "pinned：" + nameOf(lane, lane.pinned)));
      }
      children.push(
        h(
          "div",
          { key: "serves", style: S.row },
          h("span", { style: S.hint }, "这条 lane 现在会用："),
          h("strong", null, serves === undefined ? "（没有可用账号）" : serves.accountName),
        ),
      );
      children.push(
        h(
          "table",
          { key: "table", style: S.table },
          h("thead", null, h("tr", null, headerCells)),
          h("tbody", null, rows),
        ),
      );
      return h("div", { style: S.lane }, children);
    }

    /** The card body. Every fetch is best-effort; a failure is explained, not blank. */
    function LanesCard() {
      const h = React.createElement;
      const state = React.useState({ kind: "loading" });
      const view = state[0];
      const setView = state[1];

      React.useEffect(function () {
        let cancelled = false;
        Promise.all([
          getJson("/status"),
          getJson("/accounts?region=cn").catch(function () {
            return { accounts: [] };
          }),
        ])
          .then(function (results) {
            if (!cancelled) setView({ kind: "ready", status: results[0], accounts: results[1].accounts || [] });
          })
          .catch(function (error) {
            if (!cancelled) setView({ kind: "error", message: error && error.message ? error.message : String(error) });
          });
        return function () {
          cancelled = true;
        };
      }, []);

      if (view.kind === "loading") return h("div", { style: S.hint }, "读取中…");

      if (view.kind === "error") {
        return h(
          "div",
          { style: S.root },
          h("div", { style: S.err }, "读不到插件状态：" + view.message),
          h(
            "div",
            { style: S.hint },
            "常见原因：插件没有启用，或宿主还没重启。检查 设置 → 插件 里 dsh-connect-workbuddy-lanes 是否已启用。",
          ),
        );
      }

      const status = view.status;
      const accounts = view.accounts;

      if (status.ok !== true) {
        return h(
          "div",
          { style: S.root },
          h(
            "div",
            { style: S.warn },
            h("div", null, "这一半已经加载，但上游插件不可用："),
            h("div", { style: S.mono }, status.message || status.reason || "unknown"),
          ),
          h(
            "div",
            { style: S.hint },
            "本插件不自带凭据与传输，它复用 dsh-connect-workbuddy。装好并启用那个插件后，这里会列出账号与排序。",
          ),
        );
      }

      const summaries = status.lanes.map(function (lane) {
        return h(LaneBlock, { key: lane.id, lane: lane });
      });

      const emptyNotice =
        status.lanes.length === 0
          ? h(
              "div",
              { style: S.warn },
              h("div", null, "还没有配置任何 lane。"),
              h(
                "div",
                { style: S.hint },
                "在 profile 的 cordis.patch.yml 里加一个 lanes 条目，然后重载插件。docs/CONFIG-EXAMPLE.yml 有可直接粘贴的模板。",
              ),
            )
          : null;

      const accountRows = accounts.map(function (row) {
        return h(
          "tr",
          { key: row.id },
          h("td", { style: S.td }, row.accountName || "—"),
          h("td", { style: Object.assign({}, S.td, S.mono) }, row.id),
        );
      });

      const accountDetails =
        accounts.length === 0
          ? null
          : h(
              "details",
              null,
              h("summary", { style: S.hint }, "本机账号（" + accounts.length + "）"),
              h("table", { style: S.table }, h("tbody", null, accountRows)),
            );

      return h(
        "div",
        { style: S.root },
        h(
          "div",
          { style: S.hint },
          "上游 dsh-connect-workbuddy " +
            ((status.upstream && status.upstream.version) || "?") +
            " ｜ 已注册 " +
            status.lanes.length +
            " 条 lane ｜ 本机 " +
            accounts.length +
            " 个账号",
        ),
        emptyNotice,
        summaries,
        accountDetails,
      );
    }

    const name = "dsh-connect-workbuddy-lanes";
    const inject = ["slots"];

    /** Section id in the settings panel; also the card's DOM id. */
    const SETTINGS_SECTION_ID = "dsh-connect-workbuddy-lanes";

    /**
     * Mount the settings section.
     *
     * The section goes through `settings.section` — the same slot the upstream
     * card uses — so it appears under 设置 → 插件 alongside the others.
     * Registration failure is logged and swallowed: the provider half keeps
     * working without a card, and a card is not worth failing a page over.
     */
    function apply(ctx) {
      try {
        return ctx.slots.inject("settings.section", function () {
          return ctx.slots.register(
            {
              name: "settings.section",
              id: SETTINGS_SECTION_ID,
              order: 36,
              label: function () {
                return "WorkBuddy Lanes";
              },
              locale: name,
              inject: function () {
                return { surface: "settings" };
              },
            },
            function () {
              return React.createElement(LanesCard, null);
            },
          );
        });
      } catch (error) {
        console.error("[workbuddy-lanes] settings card failed to register:", error);
        return function () {};
      }
    }
    module.exports.name = name;
    module.exports.inject = inject;
    module.exports.apply = apply;
    module.exports.default = { name, inject, apply };
    return module.exports;
  },
});
