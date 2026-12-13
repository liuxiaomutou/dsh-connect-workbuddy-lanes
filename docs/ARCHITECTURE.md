# 架构

## 一句话

**lane = 一套账号排序 + 一个独立 provider 路由**；执行、传输、排序规则全部委托给 `dsh-connect-workbuddy`。

## 分层

```
┌──────────────────────────────────────────────────────────────┐
│ DSH 宿主                                                      │
│   ctx.llm.registerAdapter([route], adapter)                   │
│   ctx.llm.registerConfigurableProviders([...])                │
│   ctx.get("webserver").route({...})                           │
└───────────────────────────┬──────────────────────────────────┘
                            │
┌───────────────────────────▼──────────────────────────────────┐
│ lib/index.mjs          host 半边                              │
│   · 每个 region 一份共享服务（store / client / catalog）        │
│   · 每条 lane 一套 shim + adapter                             │
│   · 把 lane 的 prepareAccount / failoverAccount 接进 shim     │
└───────────────────────────┬──────────────────────────────────┘
                            │
      ┌─────────────────────┼─────────────────────┐
      ▼                     ▼                     ▼
┌───────────┐        ┌───────────┐        ┌───────────┐
│ lib/lane  │        │lib/config │        │lib/routes │
│ 选择语义   │        │ 归一化     │        │ 只读接口   │
│ 3 种 mode │        │ 逐项降级   │        │ 回环校验   │
└─────┬─────┘        └───────────┘        └───────────┘
      │
      ▼
┌──────────────────────────────────────────────────────────────┐
│ lib/upstream.mjs   唯一接触原插件的地方                        │
│   loadUpstream()  → 能力探测，缺符号点名                       │
│   rankLane()      → 经 workBuddyWebStatus 调原插件 rankPool   │
│   firstUsable() / nextUsable()                                │
└───────────────────────────┬──────────────────────────────────┘
                            │ import
┌───────────────────────────▼──────────────────────────────────┐
│ dsh-connect-workbuddy（原插件，不改一行）                       │
│   WorkBuddyCredentialStore / WorkBuddyUpstreamClient          │
│   WorkBuddyCatalog / createWorkBuddyShim / createWorkBuddyAdapter│
│   workBuddyWebStatus → poolSectionOf → workBuddyWebPool       │
│                                        → rankPool ★           │
└──────────────────────────────────────────────────────────────┘
```

## 为什么 rankPool 要绕道取

`rankPool` 未导出（已核对三处：`lib/index.js` 末尾 `export {}`、`index.d.ts`、`package.json#exports`）。它的依赖同样未导出：

```
exclusionOf       ❌   retryDueOf    ❌   recoversAtOf  ❌
scoreOf           ❌   readPoolProbes ❌  workbuddyPoolStorePath ❌
```

若自己重写，就等于把下面 7 条规则复制一份，然后随上游升级慢慢漂移：

1. 可用性优先（probe 未过期的排除项排最后）
2. 有临期积分优先
3. **用户手动顺序** ← lane 的 order 就挂在这里
4. 临期金额大的优先
5. 积分高的优先
6. token 更晚过期的优先
7. accountId 兜底（保证全序可复现）

而 `workBuddyWebStatus` 是导出的，内部就是 `rankPool(members, now, preferences.orderAccountIds)`。
把它需要的 `deps.pool` 换成我们的实现，**排序函数本身完全不动**。

### 必须提供的 deps 字段（共 8 个）

`workBuddyWebStatus` 里有 29 处 `deps.*` 读取。逐个删除验证后，只有这 8 个是必需的：

```
store  regionEnabled  displayModels  enabledModelIds
imageModelIds  offModelIds  contextBudgets  pool
```

其余 21 处（`busyLevels` / `cliBridge*` / `dropForeignThinking` / `preferredImageModel` / `pollIntervalMs` / `showCreditsInMainUi` …）缺失即取默认。

## 一条 lane 的生命周期

```
配置 → normalizeSettings（逐项降级）
     → activeLanes（过滤 enabled）
     → buildLane:
          createLaneRuntime（自己的 order / cursor / pinned）
          createWorkBuddyShim({ prepareAccount, failoverAccount })
          createWorkBuddyAdapter({ provider: lane.provider, modelIdentity: lane.provider })
     → publish: registerAdapter([provider]) + registerConfigurableProviders

请求 → shim 调 prepareAccount
     → laneMembers()：读共享 store 的账号，按本 lane 的 order **筛出成员**
     → rankLane()：调原插件 rankPool（fast 模式，0.075ms，不走网络）
     → chooseAccount(ranked, mode, state)
     → store.setRotatedAccount(选中账号)   ← 运行时覆盖，不写设置
     → shim 照常 resolve() 发上游

失败 → shim 调 failoverAccount(tried)
     → 再次 rankLane
     → nextUsable(ranked, tried)   ← tried 是刹车，防无界重试
     → store.credentialFor(next)
```

## 三条不变量

**1. 可用性不可绕过。** 三种 mode 只决定"谁排第一"，`excludedBy` 的账号在任何 mode 下都不会被选中：

```js
// manual 模式 pin 到限流号 → 返回 undefined，而不是硬上
chooseAccount(ranked, "manual", { pinned: "限流号" }) === undefined
```

**2. 从不写用户的账号选择。** `setRotatedAccount` 是运行时覆盖（`store.rotatedAccountId`），不落盘、不改 `accounts[region]`。关掉插件，原插件的选择原样恢复。

**3. 只读原插件的一切。** 本插件不写 vault、不写 `.workbuddy-pool.<region>.json`、不改原插件 settings。唯一写入的是自己的 lane 配置。

## 共享什么，隔离什么

| 资源 | 策略 | 理由 |
|---|---|---|
| `WorkBuddyCredentialStore` | **每 region 一份共享** | vault 是单一真源，token 刷新不能跨 lane 竞态 |
| `WorkBuddyCatalog` | **每 region 一份共享** | 模型目录是区域属性，与账号无关；N lane ≠ N 次上游读 |
| `WorkBuddyUpstreamClient` | **每 region 一份共享** | 无状态 |
| `createWorkBuddyShim` | **每 lane 一个** | 它把 store 写死为构造参数；共享它就没法让两条 lane 各自选号 |
| `createWorkBuddyAdapter` | **每 lane 一个** | provider 路由 = lane |
| `setRotatedAccount` 覆盖 | **每 lane 独立** | 这是 lane 存在的全部意义 |

## 依赖失败时的行为

| 情况 | 行为 |
|---|---|
| 原插件未安装 | 抛 `UpstreamUnavailableError("not-installed")`，日志一条 warn，**插件仍加载**、不注册任何 provider |
| 原插件缺导出 | `UpstreamUnavailableError("missing-exports", "createWorkBuddyShim, …")`，**点名缺哪个符号** |
| 某条 lane 的 shim 起不来 | 15s 超时，该 lane 不注册，其余 lane 照常 |
| `prepareAccount` 出错 | 保留上一次的选择，请求照常发出（与原插件同语义） |
| `failoverAccount` 出错 | 返回 undefined，停止换号，如实报错 |

**为什么插件不因依赖失败而卸载**：设置卡片是用户得知"该装什么"的唯一入口。让整个 profile 因为一个可描述的依赖问题起不来，比带着一条明确的 warn 继续运行更糟。

## 测试策略

| 层 | 方式 | 数量 |
|---|---|---|
| `chooseAccount` / `orderWithPin` | 纯函数，无依赖 | 15 |
| `normalizeSettings` | 纯函数，逐条降级路径 | 15 |
| `createRoutes` / 回环校验 | 假 req/res | 12 |
| `loadUpstream` | 注入假 namespace 测缺导出 | 6 |
| 真实上游集成 | 真 vault + 真 rankPool | 4（原插件不可解析时跳过） |

集成测试的关键断言是**正序 vs 反序的镜像**：同一批成员、只把 order 反过来，可用账号的序列必须完全镜像。这证明"排序确实来自我们给的 order"，而不是巧合。
