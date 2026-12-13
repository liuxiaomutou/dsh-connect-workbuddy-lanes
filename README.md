# dsh-connect-workbuddy-lanes

把 WorkBuddy 的账号池拆成**多条独立路由（lane）**：每条 lane 是一个独立 provider，有自己的账号排序、自己的"当前账号"、自己的失败降级顺序。

> 仓库：<https://github.com/liuxiaomutou/dsh-connect-workbuddy-lanes>

## 前置条件：必须与原插件同时安装

**本插件不能单独工作。** 它没有自己的账号库、没有自己的传输层、没有自己的模型目录——这些全部
来自 `dsh-connect-workbuddy`。只装本插件的结果是：没有账号可用，也发不出任何请求。

```bash
# 两者都在，顺序无所谓；升级时整包替换
dsh-connect-workbuddy         # 必须有：账号、凭据、上游传输、模型目录
dsh-connect-workbuddy-lanes   # 本插件：在它之上加"多套排序"
```

### 复用了原插件的哪些东西

| 能力 | 谁提供 | 说明 |
|---|---|---|
| **账号与凭据** | 原插件 | 同一个 vault。本插件只读，绝不写；所有 lane 看到的是同一批账号 |
| **上游传输** | 原插件 | 11128 通道闸救援阶梯、流式、markup 恢复、重试都在原插件里 |
| **账号探测** | 原插件 | `.workbuddy-pool.<region>.json` 只读；本插件从不写它 |
| **模型目录** | 原插件 | lane 的模型列表 = 原插件的勾选结果，经 `deriveCatalog` 投影 |
| **排序规则** | 原插件 | `rankPool`：可用性 → 临期积分 → 你排的顺序 → 余额 → 凭据有效期 |
| **上下文折叠 / thinking 修复** | 原插件 | 本插件不重写请求体 |
| **设置页** | 原插件 | 账号、模型勾选、积分都在原插件的卡片里改 |

本插件自己只做两件事：**把同一个账号集合拆成多条独立的 provider 路由**，以及**为每条路由保存
自己的排序与策略**。决策一律不复制——例如"哪个账号可用"永远问原插件的 `rankPool`，所以两个
插件不会给出互相矛盾的答案。

### 原插件的 provider 要不要留着

两条 lane 生效后，模型选择器里会同时出现「WorkBuddy」和每条 lane，而它们指向同一批账号。
要不要留原插件那个入口，在卡片里有一个开关：

- **关闭（默认）**：两个入口都在。适合还在用原插件设置页、希望随时对照的人。
- **打开「隐藏原插件的 provider」**：模型选择器里只剩各条 lane。

它做的事只有一件：把原插件设置里的 `regions.<region>.enabled` 置为 false。**不卸载任何东西、
不动凭据、不动账号、原插件的设置页仍然可用**，关掉开关会恢复原状。

## 为什么需要它

`dsh-connect-workbuddy` 每个区域只有**一个**账号池：一个排序、一个"当前账号"。这意味着

- 定时任务选模型时，无法指定"花哪个账号的钱"——选的是 `workbuddy` + 模型名，谁付钱由池子当场决定；
- 想让 A 类任务走便宜号、B 类走余额多的号，做不到；
- 想让某条流水线**轮流**分摊积分、另一条**固定**一个号，做不到。

lane 补上的就是这条缺失的轴：**同一个账号集合，可以有多种排序，同时生效，各自计费。**

```
                    vault（单一真源，仍由原插件写）
                              │
        ┌─────────────────────┼─────────────────────┐
   lane: pool            lane: cheap            lane: fixed
   provider:             provider:              provider:
   workbuddy-pool        workbuddy-cheap        workbuddy-fixed
   mode: priority        mode: round-robin      mode: manual
   order: [A, B, C, D]   order: [B, C]          pinned: D
```

## 三种 mode

先说清楚一件事：**原插件没有轮转。** 它的唯一定价逻辑是每次请求取「排在最前的可用账号」，
同一个号会被一直用到不可用为止（`applyPoolSelection` → `rankPool(...).find(可用)`）。
它甚至在 3.2.0 里**主动删掉**过「按积分自动轮换」，理由是「轮换是持久改选、换号是按请求
借用，两者并存会让人无法回答现在到底谁在计费」。

所以 `round-robin` 是**本插件新增的**，其余两种才是对原插件行为的表达。

| mode | 每个请求选谁 | 该请求内失败时 | 典型用途 |
|---|---|---|---|
| `priority` | 排序第一个可用账号 | 换下一个可用账号 | 默认；与原插件行为一致 |
| `round-robin` | 在可用账号间轮流 | 换下一个可用账号 | 分摊积分消耗，避免单个号被打空 |
| `manual` | 只用 `pinned` | **不换号，直接报错** | 定时任务等需要预算可控的场景 |

**三者共用同一套排序和安全规则**，区别只在「谁先上」：

1. 排序由原插件的 `rankPool` 计算 —— 可用性 → 临期积分 → 你排的顺序 → 余额 → 凭据有效期。
2. **被判定不可用的账号，任何模式下都不会被使用**：限流冷却中的、被上游停权的、凭据失效的、
   积分耗尽的，无论排多前、无论有没有被 pin。
3. `manual` 的语义是「选定是谁」，不是「跳过安全检查」——指定的号不可用时它**拒绝发请求**，
   而不是硬上或偷偷换号。

## 排序从哪来：原插件的 rankPool

`rankPool` **没有**出现在 `dsh-connect-workbuddy` 的 export 列表里（已核对 `lib/index.js` 末尾的 `export {}`、`index.d.ts`、`package.json#exports`），它的依赖 `exclusionOf` / `scoreOf` / `retryDueOf` 同样未导出。

但它被 `workBuddyWebStatus → poolSectionOf → workBuddyWebPool` 调用，而 **`workBuddyWebStatus` 是导出的**，且调用时用的是我们传入的 `deps.pool`：

```js
rankPool(members, Date.now(), preferences.orderAccountIds)
```

所以本插件把 lane 的 order 作为 `orderAccountIds` 传进去，**拿到的就是原插件的排序函数本身**——规则、优先级、以后上游的改进，全部自动跟进，不存在"自己写的排序慢慢和上游漂移"。

上游 `rankPool` 的 7 条比较键（本插件全部继承，一条没改）：

1. **可用性**（probe 判定不可用的排最后，且不参与选择）
2. 有临期积分 → 优先
3. **用户手动顺序**（= 本 lane 的 order）
4. 临期金额大的优先
5. 积分高的优先
6. token 更晚过期的优先
7. accountId 兜底（保证全序、可复现）

`deps` 的必要字段只有 8 个（`store` / `regionEnabled` / `displayModels` / `enabledModelIds` / `imageModelIds` / `offModelIds` / `contextBudgets` / `pool`）。`workBuddyWebStatus` 里共 29 处 `deps.*` 读取，其余 21 处逐个删除验证过均可省略。

**成本**：`detail: "fast"` 走纯本地路径，不走网络。实测单次 **0.075ms**（200 次 15.0ms）。

## 安装

本插件是 DSH bundle，装进一个 profile 后出现在插件列表，并在设置卡片里提供账号排序。

### 方式一：直接从 GitHub 装（推荐）

```bash
dsh plugin --profile web add github:liuxiaomutou/dsh-connect-workbuddy-lanes
```

等价于在 profile 的 `package.json` 里加：

```json
"dependencies": { "dsh-connect-workbuddy-lanes": "github:liuxiaomutou/dsh-connect-workbuddy-lanes" },
"dsh": { "profile": { "bundles": [ "…", "dsh-connect-workbuddy", "dsh-connect-workbuddy-lanes" ] } }
```

然后 `dsh plugin --profile web install`。

### 方式二：本地目录（改代码时用）

```bash
git clone https://github.com/liuxiaomutou/dsh-connect-workbuddy-lanes \
  "$DSH_PROFILE_DIR/vendor/dsh-connect-workbuddy-lanes"

# package.json 里改成相对路径
# "dsh-connect-workbuddy-lanes": "file:vendor/dsh-connect-workbuddy-lanes"
dsh plugin --profile web install
```

> **为什么克隆到 profile 内的 vendor：**pnpm 对 `file:` 依赖是每次 install 重新读
> 文件并重算 integrity。指向临时目录或下载目录时，文件一旦被清理，之后任何一次装/
> 卸插件都会以 `ENOENT` 失败。放进 profile 自己里面，profile 就是完整的安装源。

> **同版本替换不生效。**pnpm 按「路径 + 版本」判断，只更新 lockfile 的 integrity，
> `node_modules` 里仍是旧内容（`--force` 也一样）。升级时要么提版本号，要么先删掉
> `node_modules/dsh-connect-workbuddy-lanes` 再 install。

### 装完

**完全退出再启动 DSH**（宿主插件不做热重载），然后刷新浏览器页面。客户端卡片是
浏览器侧代码，只 reload 宿主不够。

## 配置

写在 profile 的 `cordis.patch.yml`：

```yaml
- id: dsh-connect-workbuddy-lanes
  name: dsh-connect-workbuddy-lanes
  config:
    lanes:
      - id: pool
        region: cn
        mode: priority
        order:
          - <account-id-1>
          - <account-id-2>
      - id: cheap
        region: cn
        mode: round-robin
        order:
          - <account-id-2>
      - id: fixed
        region: cn
        mode: manual
        pinned: <account-id-4>
        label: WorkBuddy · 固定号
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `id` | `lane-N` | 稳定标识；provider 名由它派生 |
| `provider` | `workbuddy-<id>` | 必须匹配 `/^[a-z][a-z0-9-]*$/`，非法值自动回落到派生名 |
| `label` | `WorkBuddy · <id>` | 模型选择器里的分组名 |
| `region` | `cn` | `cn` / `global` |
| `mode` | `priority` | `priority` / `round-robin` / `manual` |
| `order` | `[]` | **参与账号清单 + 优先顺序**：只有列出的账号能服务；`[]` = 不限制（全部账号参与） |
| `pinned` | — | 仅 `manual` 有效 |
| `enabled` | `true` | `false` 时该 lane 从选择器消失，配置保留 |

每一项的非法值都**降级到默认**而不是抛错——手工编辑、旧版本写入、未来版本写入，对插件都是同一个"读不懂就用默认"。

> **`order` 是成员清单，不只是顺序。** 卡片上勾掉一个账号，就是把它从这条 lane 的成员里去掉：它不会再出现在积分浮层里，也不会在主力号被限流时被悄悄接手。历史上 `order` 只被当作"偏好"，未列出的账号会被追加到末尾继续参与——那正是"没勾选的账号也出现在浮层里"的来源。而 `order: []` 仍然表示"还没限制过"，等价于全部账号参与（否则手写配置或新加的 lane 会变成一个没有任何账号的死 provider）；勾上第一个账号起，清单就以勾选为准。

### 定时任务用哪个账号

lane 注册后，新建任务时模型选择器里会多出 `WorkBuddy · <label>` 分组：

```
provider: workbuddy-fixed
model:    hy4flash-free
```

选它就等于"这条任务永远用那条 lane 的账号"。**不需要给 automation 加任何字段。**

## 开关：`adoptModelPicker`（默认关闭）

装好本插件后，模型选择器里会出现**两组** WorkBuddy：

```
WorkBuddy · 池          ← 本插件的 lane
WorkBuddy · 分摊        ← 本插件的 lane
WorkBuddy               ← 原插件，仍在注册
```

`adoptModelPicker` 用来把原插件那组撤掉，让选择器只剩 lane。

```yaml
- id: dsh-connect-workbuddy-lanes
  name: dsh-connect-workbuddy-lanes
  config:
    adoptModelPicker:
      enabled: true        # 默认 false
    lanes:
      - id: pool
        region: cn
        mode: priority
        order: [<account-id-1>, <account-id-2>]
```

| 值 | 行为 |
|---|---|
| 不写 / `enabled: false` | **默认。完全不碰原插件。** 两组并存，你自己选 |
| `enabled: true` | 把本插件所服务区域的 `regions.<region>.enabled` 写成 `false`，原插件 `adapter.replace([])` 撤掉路由——选择器只剩 lane |

### 它到底改了什么

**只改一个字段**：`regions.<cn|global>.enabled`。原插件的注释说明了这个字段的语义（`lib/index.js:16412`）：

> A disabled region holds ZERO routes while staying registered: DSH allows `replace([])` for exactly this case… which is what makes the on/off switch reversible without a restart.

**不改**：vault、探测文件 `.workbuddy-pool.<region>.json`、账号选择、池配置、以及原插件的任何其他字段。

**关掉 provider 不影响原插件的设置卡片**——扫码加账号、看积分、签到照常可用，因为账号扫描（`refreshRegionUsability`，`lib/index.js:16407`）只看本地账号数量，与 `enabled` 无关。

### 为什么默认关

这是修改**另一个插件**的配置。自动执行会有三个后果，每一个都像 bug：

1. 你手写的 `enabled: true` 被程序覆盖，且 YAML 里看不出来是谁改的；
2. 卸载本插件后原插件仍是关的——选择器里 WorkBuddy 全没了，而现场没有任何解释；
3. 如果某条 lane 配错了（order 为空、账号 id 过期），你会**两边都没模型**，无路可退。

所以：开关存在、可一键、但**装上时不自动跑**。

### 失败时会怎样

开关开着但写入失败（宿主未把 `regions` 标为 volatile、或另一处写入抢先改了 revision），日志给一条 warn，并附上**可直接粘贴的 YAML**：

```
workbuddy-lanes: adoptModelPicker could not withdraw the upstream provider for cn
(write-refused: Config field "regions.cn.enabled" is not volatile).
Add this to cordis.patch.yml and reload instead:

- id: dsh-connect-workbuddy
  config:
    regions:
      cn:
        enabled: false
```

**lane 照常工作**，只是选择器里多一组。写不进去绝不拖垮启动。

### 如何恢复

三种方式，任选：

1. 把 `adoptModelPicker.enabled` 改回 `false` 并重载——插件会把**它改之前的值**写回去；
2. 卸载/停用本插件——disposer 同样会恢复；
3. 手动在 `cordis.patch.yml` 里把原插件的 `regions.<region>.enabled` 设回 `true`。

第 1、2 条依赖插件记住的 `previous` 值。它来自写入前的读取，不是常量——你原来的值本来是什么，就还回什么。

### 一个前提

`adoptModelPicker` 只在**有 lane 注册成功**时才执行。如果上游插件缺失、或所有 lane 都被禁用，它会明确跳过并 warn：

```
workbuddy-lanes: adoptModelPicker is on but no lane is registered;
leaving the upstream providers untouched
```

否则你会失去原插件的模型，却什么都没换到。

## 卡片的只读接口

```
GET /plugins/dsh-connect-workbuddy-lanes/status
GET /plugins/dsh-connect-workbuddy-lanes/accounts?region=cn
```

两条都只读，只接受回环 Host + 回环 Origin，`cache-control: no-store`。账号列表直接读原插件的 store，**不维护第二份副本**——所以不会出现"卡片说 A、实际计费 B"。

**改排序只改本插件自己的 settings**，不碰 vault、不碰原插件设置、不碰 probe 文件。

## 与原插件的关系

| 项目 | 归属 |
|---|---|
| 凭据 vault | 原插件（**唯一写者**） |
| 探测结果 `.workbuddy-pool.<region>.json` | 原插件（本插件只读） |
| 上游传输 / 11128 救援 / 流式 | 原插件 |
| thinking 修复 / 上下文折叠 / 图片预算 | 原插件 |
| **排序规则 `rankPool`** | 原插件 |
| **多套排序（lane）** | **本插件** |
| lane 的 order / mode / pinned | 本插件 |

### 建议的安全配置

```yaml
- id: dsh-connect-workbuddy
  config:
    regions:
      cn:
        enabled: false          # 撤掉原插件的 provider，避免模型选择器里两套并存
        pool:
          enabled: false        # 关掉原插件的池自动选号
          autoCheckin: false    # 关掉后台写请求
```

原插件的**设置卡片仍然可用**（扫码加账号、看积分、签到），因为它与 provider 注册是两件事。

## 已知限制

- **每个 lane 一个 shim、一个监听端口。** 实测 3 条 lane 同时挂载 227ms，4 条 shim 可同时监听/列模型/关闭。lane 数上到 10+ 需要先测资源占用。
- **同一账号出现在多条 lane 时会各自计费**，这是设计意图，不是 bug——但意味着总消耗是各 lane 之和。
- **`round-robin` 游标是进程内的**，重启归零。它不落盘，因为"轮转到第几个"是运行时事实，不是用户偏好。
- **依赖原插件的导出面。** `workBuddyWebStatus` 的 `deps` 不是公开契约；上游删符号时会抛 `UpstreamUnavailableError` 并在日志里点名缺哪个，而不是静默错乱。
- **`[::1]` 与 `::1` 两种写法都接受**，因为不同 Node 版本的 URL 解析对 IPv6 方括号处理不一致。

## 测试

```bash
node --test test/*.test.mjs
```

51 项。其中 4 项是**真实上游集成测试**（真 vault + 真 rankPool），原插件不可解析时自动跳过；在装了原插件的环境里全部执行。覆盖：

- 三种 mode 的选择语义（含"不可用账号永不被选"的反向断言）
- order 合并/去重/悬挂 id 清理
- 配置归一化的每一条降级路径
- 路由的回环边界（Host / Origin / IPv6 / 方法 / 未知路径）
- 上游缺失、缺导出、版本未知三种降级
- rankPool 真的按我们给的 order 排（正序 vs 反序镜像断言）

## 许可

MIT。
