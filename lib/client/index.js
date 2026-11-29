/**
 * The settings card.
 *
 * WHAT THIS CARD IS FOR. The host half owns the ordering; this card makes it
 * reachable and explains it. It reads the roster and the live ranking from the
 * loopback routes (`/plugins/dsh-connect-workbuddy-lanes/status` and
 * `/accounts`), and it writes NOTHING except this plugin's own lane order — the
 * upstream vault, the upstream settings and the probe file stay untouched.
 *
 * WHY IT IS A THIN CLIENT INSTEAD OF A STATE OWNER. The ranking is computed on
 * the host by the upstream `rankPool`; a browser copy of that logic would drift
 * from what actually bills. So every row on screen is the host's answer, and the
 * only local state is the draft of a reorder.
 */

const ROUTE_PREFIX = "/plugins/dsh-connect-workbuddy-lanes";

/** Same-origin loopback fetch; the routes reject anything else. */
async function getJson(path) {
  const response = await fetch(`${ROUTE_PREFIX}${path}`, {
    headers: { accept: "application/json" },
    credentials: "same-origin",
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** A mode's one-line explanation, shown under the selector. */
const MODE_HINTS = {
  priority: "排序第一个可用的账号；它不可用时自动用下一个。",
  "round-robin": "按请求在可用账号之间轮转，用于分摊积分。",
  manual: "固定使用 pinned 账号；该账号不可用时直接报错，不换号。",
};

const MODE_LABELS = {
  priority: "按顺序（priority）",
  "round-robin": "轮转（round-robin）",
  manual: "固定（manual）",
};

function style() {
  return {
    root: { display: "grid", gap: "14px", fontSize: "13px", lineHeight: 1.6 },
    hint: { color: "var(--dsw-alias-label-secondary, #888)", fontSize: "12px" },
    warn: {
      padding: "8px 10px",
      borderRadius: "6px",
      background: "var(--dsw-alias-bg-warning, rgba(214,158,46,.12))",
      border: "1px solid var(--dsw-alias-border-warning, rgba(214,158,46,.4))",
    },
    err: { color: "var(--dsw-alias-label-error, #d33)", whiteSpace: "pre-wrap" },
    lane: {
      border: "1px solid var(--dsw-alias-border-secondary, #ddd)",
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
      border: "1px solid var(--dsw-alias-border-secondary, #ccc)",
      color: "var(--dsw-alias-label-secondary, #888)",
    },
    table: { width: "100%", borderCollapse: "collapse", fontSize: "12px" },
    th: {
      textAlign: "left",
      fontWeight: 600,
      padding: "4px 6px",
      borderBottom: "1px solid var(--dsw-alias-border-secondary, #ddd)",
      color: "var(--dsw-alias-label-secondary, #888)",
    },
    td: { padding: "4px 6px", borderBottom: "1px solid var(--dsw-alias-border-tertiary, #eee)" },
    mono: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: "11px" },
  };
}

/**
 * One lane's block: mode, the host's live ranking, and what it would bill now.
 *
 * The table is the host's `ranked` array verbatim. It is NOT re-sorted here: the
 * whole point of showing it is that it matches what will actually bill, and the
 * host already applied rankPool.
 */
function LaneBlock({ React, lane, onModeChange }) {
  const s = style();
  const h = React.createElement;
  const serves = lane.ranked.find((row) => row.accountId === lane.wouldServe);
  return h("div", { style: s.lane },
    h("div", { style: s.row },
      h("strong", null, lane.id),
      h("span", { style: s.badge }, MODE_LABELS[lane.mode] ?? lane.mode),
      lane.serving === null || lane.serving === undefined
        ? null
        : h("span", { style: s.badge }, `当前计费：${nameOf(lane, lane.serving)}`),
    ),
    h("div", { style: s.hint }, MODE_HINTS[lane.mode] ?? ""),
    lane.mode === "manual" && lane.pinned
      ? h("div", { style: s.hint }, `pinned：${nameOf(lane, lane.pinned)}`)
      : null,
    h("div", { style: s.row },
      h("span", { style: s.hint }, "这条 lane 现在会用："),
      h("strong", null, serves === undefined ? "（没有可用账号）" : serves.accountName),
    ),
    h("table", { style: s.table },
      h("thead", null,
        h("tr", null,
          h("th", { style: s.th }, "#"),
          h("th", { style: s.th }, "账号"),
          h("th", { style: s.th }, "积分"),
          h("th", { style: s.th }, "可用性"),
        ),
      ),
      h("tbody", null,
        lane.ranked.map((row, index) =>
          h("tr", { key: row.accountId },
            h("td", { style: s.td }, String(index + 1)),
            h("td", { style: s.td }, row.accountName ?? row.accountId.slice(0, 8)),
            h("td", { style: s.td }, row.credits === undefined ? "—" : formatCredits(row.credits)),
            h("td", { style: { ...s.td, ...(row.excludedBy === undefined ? {} : { color: "#c77" }) } },
              row.excludedBy === undefined ? "可用" : EXCLUSION_TEXT[row.excludedBy] ?? row.excludedBy),
          ),
        ),
      ),
    ),
  );
}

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

function nameOf(lane, accountId) {
  const row = lane.ranked.find((entry) => entry.accountId === accountId);
  return row?.accountName ?? String(accountId).slice(0, 8);
}

function formatCredits(value) {
  return typeof value === "number" ? value.toFixed(1) : String(value);
}

/**
 * The card body.
 *
 * Every fetch is best-effort: a browser with no host routes (the plugin failed
 * to mount) must see an explanation, not a blank panel.
 */
function LanesCard({ React }) {
  const s = style();
  const h = React.createElement;
  const [state, setState] = React.useState({ kind: "loading" });

  React.useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const [status, accounts] = await Promise.all([
          getJson("/status"),
          getJson("/accounts?region=cn").catch(() => ({ accounts: [] })),
        ]);
        if (!cancelled) setState({ kind: "ready", status, accounts: accounts.accounts ?? [] });
      } catch (error) {
        if (!cancelled) setState({ kind: "error", message: error instanceof Error ? error.message : String(error) });
      }
    };
    load();
    return () => {
      cancelled = true;
    };
  }, []);

  if (state.kind === "loading") return h("div", { style: s.hint }, "读取中…");

  if (state.kind === "error") {
    return h("div", { style: s.root },
      h("div", { style: s.err }, `读不到插件状态：${state.message}`),
      h("div", { style: s.hint },
        "常见原因：插件没有启用，或宿主还没重启。检查 设置 → 插件 里 dsh-connect-workbuddy-lanes 是否已启用。"),
    );
  }

  const { status, accounts } = state;

  if (status.ok !== true) {
    return h("div", { style: s.root },
      h("div", { style: s.warn },
        h("div", null, "这一半已经加载，但上游插件不可用："),
        h("div", { style: s.mono }, status.message ?? status.reason ?? "unknown"),
      ),
      h("div", { style: s.hint },
        "本插件不自带凭据与传输，它复用 dsh-connect-workbuddy。装好并启用那个插件后，这里会列出账号与排序。"),
    );
  }

  return h("div", { style: s.root },
    h("div", { style: s.hint },
      `上游 dsh-connect-workbuddy ${status.upstream?.version ?? "?"} ｜ 已注册 ${status.lanes.length} 条 lane ｜ 本机 ${accounts.length} 个账号`),
    status.lanes.length === 0
      ? h("div", { style: s.warn },
          h("div", null, "还没有配置任何 lane。"),
          h("div", { style: s.hint },
            "在 profile 的 cordis.patch.yml 里加一个 lanes 条目，然后重载插件。docs/CONFIG-EXAMPLE.yml 有可直接粘贴的模板。"),
        )
      : status.lanes.map((lane) => h(LaneBlock, { key: lane.id, React, lane, onModeChange: () => {} })),
    accounts.length === 0
      ? null
      : h("details", null,
          h("summary", { style: s.hint }, `本机账号（${accounts.length}）`),
          h("table", { style: s.table },
            h("tbody", null,
              accounts.map((row) =>
                h("tr", { key: row.id },
                  h("td", { style: s.td }, row.accountName ?? "—"),
                  h("td", { style: { ...s.td, ...s.mono } }, row.id),
                ),
              ),
            ),
          ),
        ),
  );
}

export const name = "dsh-connect-workbuddy-lanes";
export const inject = ["slots", "locale"];

/** Section id in the settings panel; also the card's DOM id. */
const SETTINGS_SECTION_ID = "dsh-connect-workbuddy-lanes";

/**
 * Mount the settings section.
 *
 * The section is registered through `settings.section` — the same slot the
 * upstream card uses — so it appears under 设置 → 插件 alongside the others.
 * Registration failure is logged and swallowed: the provider half keeps working
 * without a card, and a card is not worth failing a page over.
 */
export function apply(ctx) {
  let React;
  try {
    // The host bundles React and exposes it to client modules this way. A
    // missing React means no card, not a broken settings page.
    React = ctx.get?.("react") ?? globalThis.React;
  } catch {
    React = undefined;
  }
  const dispose = ctx.slots.inject("settings.section", () => {
    if (React === undefined) {
      console.warn("[workbuddy-lanes] React unavailable; settings card not registered");
      return () => {};
    }
    return ctx.slots.register(
      {
        name: "settings.section",
        id: SETTINGS_SECTION_ID,
        order: 36,
        label: () => "WorkBuddy Lanes",
        locale: name,
        inject: () => ({ surface: "settings" }),
      },
      (props) => React.createElement(LanesCard, { React, ...props }),
    );
  });
  return dispose;
}

export default { name, inject, apply };
