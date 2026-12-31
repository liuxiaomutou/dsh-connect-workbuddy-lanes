# Changelog

## 0.22.12

### 修复：网关 401 发生时继续换号

- lanes 的 provider 现在会把 `gateway_auth` 401 临时映射为可换号的
  `server` 失败（仅当还存在其他可用账号），让上游 shim 自动切换到下一个
  账号，避免单个账号的边缘 401 直接终止当前请求。
- 最后一个可用账号失败时仍保留原始 `gateway_auth`，错误不会伪装成普通
  上游异常；原有 6h/24h/待复测隔离继续生效。
- 新增单元测试覆盖 gateway 401 换号、最后一个账号保留原始错误和无可换
  账号不映射的情况。

## 0.22.11

### 修复：gateway_auth 401 隔离与账号状态文案

- lanes 侧新增 gateway 401 连续失败隔离：首次 6 小时，第二次 24 小时，
  第 3 次起标记「待复测」并保持隔离，直到出现更新的成功 probe。
- 隔离记录写入 lanes 独立账本 `.workbuddy-lanes-gateway.<region>.json`，
  不被上游 probe 重写覆盖。
- lanes 通用非 `ok` 状态文案改为「冷却已过」；「待复测」只保留给连续
  gateway 401 隔离的账号。

## 0.22.10

### 修复：lane 的模型勾选与原插件不同步

- `enabledModelIds` / `contextBudgets` 不再在挂载时快照，改为每次应用模型选择、
  刷新模型与生成状态时实时读取上游的 volatile `regions` 字段。
- 保留未经过滤的原始 roster：在原插件里取消再重新勾选模型，也能在下次打开
  lanes 面板（`/status`）或点「刷新模型」后立即生效，无需重启或重装。
- 图片模型集合随上游图片勾选实时重算；`buildLane` 与 `refreshModels` 统一走
  `installRoster`，避免刷新后又被旧快照覆盖。
- 新增回归测试 `test/model-selection-sync.test.js`。

## 0.22.9

### 兼容 DSH 0.4.0

- `engines.dsh` 从 `>=0.1.7-rc.1 <0.4.0-0` 放宽到 `>=0.1.7-rc.1 <0.5.0-0`，
  修复 0.4.0-rc.1 下插件被兼容性检查直接跳过、路由全部 404 的问题。
- `peerDependencies["@deepseek-ai/dsh-llm"]` 上限同步放宽到 `<0.5.0-0`，与上游
  `dsh-connect-workbuddy` 5.43.8 一致。
- 适配器、路由、settings.mutate、configEditor 与客户端槽位在 0.4 中接口未变，
  无需代码改造；上游导出符号仍全部可用。

## 0.22.8

### 兼容 DSH 0.3.0-rc.2

- `engines.dsh` 从继承 peer 改为显式声明 `>=0.1.7-rc.1 <0.4.0-0`，放开 0.3.x。
- `peerDependencies["@deepseek-ai/dsh-llm"]` 上限同步放宽到 `<0.4.0-0`。
- 客户端注入项 `@deepseek-ai/dsh-client-ui-locale` 在 0.3 中已改名为
  `@deepseek-ai/dsh-client-locale`，同步更新。

## 0.22.7

### 修复：Hy4 flash 收不了图 —— `regions` 是 volatile 字段，四个读者还在按普通对象读它

现象：上游卡片里明明勾了「支持图片」，这个模型在 lanes 里依然拒绝图片。同一个 bug 还让另外
三件事静默失效：lanes 不显示上下文窗口、picker 里冒出用户没勾的模型、上游选的思考档位到不了请求。

**根因只有一个：`regions` 是 volatile 设置字段，宿主交给你的不是数据，是 `{ get(): T }`。**

```js
row.value.regions[region]            // ← 对 volatile 形状永远是 undefined
row.value.regions.get()[region]      // ← 真正的读法
```

`unwrapRegionsField` 早就为这个写过，`regionEnabledOf` 也一直在用；但它的四个兄弟读者没有，
各自复制了 `ctx.get("settings") → describe() → row.value.regions[region]` 这段形状判断：

| 读者 | 读不到时的默认值 | 用户看到的结果 |
|---|---|---|
| `upstreamImageModelIds` | `[]` | hy4flash-free 拒绝图片（**本次报的问题**） |
| `upstreamContextBudgets` | `{}` | lanes 不显示上下文窗口 |
| `upstreamEnabledModelIds` | `[]` | 未勾选的模型出现在 picker 里 |
| `defaultThinkingEfforts` | `{}` | 上游选的档位不生效 |

**修法：抽出 `upstreamRegionSlot(ctx, region)`，一处读、四处委托。** 每个读者自带的 try/catch
和重复的 settings 探测一起删掉——冗余本身就是这个 bug 的成因（同一段形状判断抄四遍，改一处
不会同步另外三处）。

**关键细节：服务不可用时返回 `undefined`，不是 `{}`。**

```js
if (settings === undefined || typeof settings.describe !== "function") return undefined; // 竞态，降级
return slot !== null && typeof slot === "object" ? slot : {};                            // 真实答案，含空
```

「宿主还没有 settings 服务」是挂载顺序竞态，必须降级；「服务在、这个 region 的槽位是空的」是
用户的真实选择，必须尊重。把两者塌缩成 `{}`，正是「看起来空的勾选」被当成「用户没选，套用默认」
的原因——而这条路径正是本 bug 的入口。

### 顺带：静态 fallback 目录也过 `applySelection`

`seedFallback` 以前只补图片标记，成员筛选留给「实时目录到达时」。但 fallback 是**网关的完整
清单**，而实时目录可能永远不到（离线、冷启动、网关过期）。于是那条路径会广告用户没勾的模型——
同一个账号在 picker 里出现两种答案，选额外的那个还会花掉用户已经关掉的额度。

现在 fallback 和实时目录走**同一条** `applySelection`（上游自己的 `deriveCatalog` + 图片标记）。
「这个账号有哪些模型」只有一条规则，与网络是否应答无关。

### 测试：`test/volatile-region-readers.test.js`（新增，3 项）

为什么原来 254 项测试一个都没抓到：**它们全部把 `regions` 当普通对象传入**
（`test/model-selection.test.js:21`、`test/image-capability.test.js:27`、
`test/lane-capabilities.test.js:23`），那是字段变 volatile 之前才存在的形状。生产里真正跑的
那条读法，从来没被测过。新文件按宿主的真实行为挂载（`regions: { get: () => ({ cn: slot }) }`），
一次钉住四个答案：

- 目录里不含未勾选的 id；`hy4flash-free` 的 `inputModalities` 含 `"image"`；`glm-5.4` 不含；
- `image.context.contextWindow === 424242`（静态 roster 该模型是 960000，预算作上限 `Math.min`
  保留 424242——这条同时验证预算确实从 volatile 字段读到了）；
- 无 settings 服务时仍能挂载、`defaultEffort` 不抛、`listModels` 可读（降级分支）。

全套 257 项通过（本机 17 项因未安装 `@earendil-works/pi-ai` 等 peer 依赖无法运行，改动前后
失败集合逐条一致）。`/tmp/lane3` 里 peer 齐全的副本跑出 257/257。

## 0.22.6

### 修复：「没勾选的账号」出现在积分浮层里

现象：在卡片上取消勾选某个账号之后，敲开 composer 上的积分浮层，它仍然躺在列表里。
勾选看起来只是"不生效"，但它其实是**被理解错了**。

**根因是 `order` 被当成了偏好，而不是成员清单。**

`orderWithPin` 原来的逻辑是"把你勾的排到前面，再把档案库里其它账号追加在后面"：

```js
const base = order.filter(...);            // 勾选的
const rest = available.filter((id) => !base.includes(id));   // ← 其余全部补进来
return [...base, ...rest];
```

于是"没勾选"从来没有表达过任何东西——它只是"排在后面"。而 `/status` 的 `ranked`
就是按这个列表生成的，浮层又是逐个 `ranked` 渲染的，所以未勾选的账号必然出现在浮层里。
比显示更严重的是：主力号被限流时，这些账号**真的会被接手并扣积分**——用户以为自己限制了
预算，其实没有。

**修法：`order` 就是成员清单。**

```js
const base = saved.length === 0 ? available.slice() : saved.filter((id) => present.has(id));
```

未列出的账号不再是"排在后面"，而是**不在这条 lane 里**：不进排名、不进浮层、不会 failover
接手。

**为什么 `order: []` 仍然等于"全部账号"，而不是"没有账号"。**

空 order 是任何人还没勾过时的状态——新加的 lane、手写配置、旧版本写下的配置，都是这个值。
把它读成"零成员"会让这些 lane 变成**没有任何账号的死 provider**，而屏幕上不会解释原因。
这个项目已经把这种情况当成最该避免的失败模式（见 README「为什么默认关」：本插件与原插件
都关掉时，用户一个 WorkBuddy 模型都没有）。所以：空 = 还没限制过 = 全部参与；勾上第一个
起，清单就以勾选为准。卡片在空状态下**用文字说明**这一点，不留给用户去猜。

### 顺带

- 编辑器提示与折叠态文案改成两种状态：未勾选时明说"等于全部账号参与"，勾选后仍是"没勾的
  不参与"。原来的文案只有后一句，与空 order 的实际行为矛盾。
- `config.js` 里 `order` 的 schema 描述同步改写（"Unlisted accounts sort after these"
  正是那个错误语义）。
- `docs/CONFIG-EXAMPLE.yml` 的 fixed lane 补上 `order` 成员清单——固定号 lane 靠
  `pinned` 也能工作，但把成员写清楚才不会被将来某个勾选动作意外改掉。
- 测试：`orderWithPin` 由 14 条增到 15 条，其中三条专门钉住新语义（成员筛选、空 order
  不等于空成员、pin 在各 mode 下的归属）。

## 0.22.5

### 真凶：`HMR transactions cannot be nested`

0.22.4 那行诊断把答案直接打出来了：

```
恢复写入被拒绝：cn write-refused (HMR transactions cannot be nested)
```

**根因是写入的时机，不是内容。** 完整因果链：

```
mount()                      ← 宿主在 reconcile 这份 profile patch,本身就在一个 HMR 事务里
  └─ settings.mutate()
       └─ configEditor.edit()
            └─ hmr.runExclusive()   ← AsyncLocalStorage 检测到已嵌套 → 拒绝
```

`runExclusive` 的实现就一句检查：

```js
if (this.executing.getStore()) return Promise.reject(new Error("HMR transactions cannot be nested"));
```

所以从 `mount` 里发出的每一次设置写入都被拒绝了——而 payload 是对的、volatile 路径校验是通过的、
读回也是对的。**前三个版本我一直在检查内容，而问题在时机。**

### 什么能逃出事务，实测过

| 方式 | 结果 |
|---|---|
| 直接调用 | ✗ 被拒 |
| `queueMicrotask` | ✗ 微任务继承上下文 |
| `setTimeout` / `setImmediate` | ✗ **定时器回调同样继承 `AsyncLocalStorage`** |
| `AsyncResource.runInAsyncScope` | ✗ 仍被拒 |
| `hmr.executing.exit(fn)` | ✓ |
| 入站 HTTP 请求（新上下文） | ✓ |

注意第三行：**单纯"延迟一下"是不够的**。我一开始就是这么想的，实测才发现没用。

现在用 `hmr.executing.exit()`（HMR 自己在 `watchConfig` 里用的同一个口子），并加了一层
重试（0 / 250 / 750 / 2000ms）兜底——嵌套状态是瞬态的，事务结束就恢复。

那个 private 字段是防御式读取的：拿不到就退化成重试，不假装知道内部结构。

### 测试

新增 2 项，用 node 自己的 `AsyncLocalStorage` 复现宿主的嵌套检查（不 mock）：

- `executing.exit()` 能让写入通过；
- **裸 `setTimeout` 不能**——锁住这一点，防止后来人以为"延迟一下就行了"而把 escape hatch 删掉。

全套 233 项通过（其余 14 项因本机未安装 `@earendil-works/pi-ai` 等 peer 依赖无法运行，
改动前后失败集合逐条一致）。
## 0.22.4

### 让"开关没反应"变成一句能回答的话

0.22.3 之后 `regions.cn.enabled` 仍是 `false`。我把能静态排除的全部排除了：

- 写入 payload 形状正确（`{op:"set", path:["regions"], value:{cn:{enabled:true,...}}}`）；
- `regionEnabledOf` 读得回；
- `isVolatilePath(schema, ["regions"])` 在真实 `schemastery 3.19.0` 上返回 `true`；
- `volatileForm` 确实包含 `regions`；
- 上游 entry id 精确匹配 `dsh-connect-workbuddy`；
- `inject` 声明与上游一致；
- 恢复分支前后没有提前 `return`。

也就是说：**代码在静态层面是对的，而失败发生在真实宿主里我观测不到的那一段。**

这个功能的所有失败模式都是**静默**的：`mutate` 可能抛错（被 catch 成一条 warn）、
可能返回成功却不改文档、也可能整段没被执行。三者从外面看一模一样——"选择器里还是两组"——
而区分它们一直靠读源码猜。

**现在每一次尝试都被记录下来**，并同时出现在：

- `/status` 与 `/diagnose` 的 `adoptReport` / `lastAdopt`；
- 设置卡片里，当开关是关的却没能恢复时，直接写出属于哪一种：
  - `恢复没有执行：没有找到需要恢复的区域（计划为空）` + 可配置区域与 settings 服务状态；
  - `恢复写入被拒绝：cn <原因>`（含 `detail`）；
  - `写入报告成功，但读回仍是关闭：cn` —— 宿主接受了修改却没落盘。

这三种各自对应完全不同的修法，现在不需要再猜。

### 测试

新增 1 项，锁住"报告必须存在、且卡片必须区分三种失败"。全套 231 项通过（其余 14 项因本机
未安装 `@earendil-works/pi-ai` 等 peer 依赖无法运行，改动前后失败集合逐条一致）。

### 说明

这一版**没有声称修好了开关**。它把不可观测变成可观测：下一轮可以基于事实定位，而不是继续
在推断上叠推断。前三版的问题正是我先推一份修复再去看证据，顺序反了。
## 0.22.3

### 诊断：「取消隐藏」仍然无效——先让它可观测

0.22.2 之后 `regions.cn.enabled` 仍是 `false`。我在本地把写入 payload 完整验过一遍：
`mutate(ns, [{op:"set", path:["regions"], value:{cn:{enabled:true,...}}}])` 形状正确，
`regionEnabledOf` 也读得回来。所以问题不在"算错了该写什么"，而在**这次写入在真实宿主上
没有落盘**——而这一点我此前一直靠推断。

同一个症状至少有四种成因，各自需要不同的修法：

1. 这个 fiber 里根本没有 `settings` 服务；
2. `describe()` 里找不到上游那一行；
3. 宿主接受了 op 但文档没变（快照 / 只重建不写盘）；
4. 恢复分支压根没被执行。

**新增 `GET /plugins/dsh-connect-workbuddy-lanes/diagnose`（只读）**，从**服务端**回答这四个
问题：`settings` 服务在不在、上游行是哪个、每个区域**读回来的真实 `enabled`**、开关保存的意图、
以及「现在关掉开关会恢复哪些区域」（`restorePlan`）。

它不写任何东西。要的就是让"按钮没反应"变成一句可回答的话。

### 写入结果现在会被读回验证

`mutate` 返回 ok **不等于**值变了。恢复分支现在写完立刻**读回**，不一致就 warn，并把该区域
需要手填的 YAML 一起打出来——包含 `enabled: true`。同时把恢复计划本身也打进日志：

```
workbuddy-lanes: restore plan = [{"region":"cn","to":true}] (configured=["cn"], remembered=null)
```

这条日志能直接区分"没算对"和"没写进去"。

### 测试

新增 2 项路由测试（诊断路由报告决策、缺 handler 时给原因）；两条路由计数断言随新增路由更新。
全套 230 项通过（其余 14 项因本机未安装 `@earendil-works/pi-ai` 等 peer 依赖无法运行，
改动前后失败集合逐条一致）。
## 0.22.2

### 修复：取消了隐藏，但原先的 provider 依然没有出现

这是我 0.22.1 的**盲区**，不是新问题。

0.22.0 把 `regions.<region>.enabled` 改成 `false` 却不记录原值（`remember` 那时还不存在）。
0.22.1 补上了 `remember`，但恢复逻辑**只信 `remember`**：

```
你的 profile：regions.cn.enabled = false   ← 0.22.0 写的
              adoptModelPicker.remember  = 不存在

0.22.1 的恢复分支：targets = []  → 什么都没做 → provider 永远不回来
```

升级到一个「记住了原值」的版本，并不能凭空补出**升级之前**就已经被改掉的那个值。

**修法：`remember` 为空时不能等同于「我从没改过」。** 恢复的目标改成三个来源合并：

1. 本进程观察到的原值（`adopted.previous`）；
2. 持久化的 `remember[region]`——**包括 `false`**，用户在这个开关存在之前就关掉的区域，
   恢复时必须是「关」，不能被"一律打开"覆盖；
3. 兜底：**已配置 lane 的区域里、上游当前处于隐藏的**，恢复为开启。这是升级路径唯一
   可用的证据。

既不在配置里、也没有记录的来源**不碰**——开关不能伸手去打开用户没在用的区域。

### 顺带把一个假测试换成真的

上一版为这个场景写的测试是**在测试里重新推导了一遍逻辑**，再断言推导结果——真实代码改坏了它也不会红。
我做了反向验证才发现：把恢复逻辑整段删掉，那条测试依然通过。

现在决策抽成纯函数 `restoreTargetsOf()`（`upstream-provider.js`），测试直接驱动它。反向验证：

- 删掉「当前已隐藏」这条兜底 → 3 条红
- 让 `remember: false` 被忽略 → 1 条红

### 测试

新增 4 项、删除 2 项无效测试。全套 228 项通过（其余 14 项因本机未安装
`@earendil-works/pi-ai` 等 peer 依赖无法运行，改动前后失败集合逐条一致）。
## 0.22.1

### 修复：「隐藏原插件的 provider」勾了却不生效

现象：勾上开关，卡片说已保存，模型选择器里仍然同时出现「WorkBuddy」和每条 lane。

三个独立缺陷叠在一起，任何一个都足以让它看起来"按钮坏了"。

**一、写的是子路径，而 `regions` 是 volatile 字段。**

`regions` 在上游 schema 里是 `asVolatile(...)`，schemastery 会把它解析成**活引用**
`{get(): T}`。而 `mutate` 就是把你给的东西存到那个 path 上。于是

```js
path: ["regions", "cn", "enabled"]   // ← 下钻一个不是文档的对象
```

写不进真正被读的那份文档。上游自己踩过同一类坑并写进了注释（"THE VALUE THIS MODULE
WRITES IS THE `regions` FIELD, NOT THE SETTINGS SECTION"），它的所有写入都是**整个字段**
`path: ["regions"]` + 合并后的值，从不写子路径。已改为同一种写法：先 unwrap 活引用得到
纯数据，再一次性写回合并后的整个字段，兄弟区域与该区域其它键原样保留。

**二、读端把活引用当成了空槽。**

`regionEnabledOf` 里 `value.regions[region]` —— 活引用上唯一的键是 `get`，所以它对
**每个区域、永远**返回 `undefined`。两个后果：卡片报不出当前状态；"记住原值"这一步
记下的是 `undefined`，回退时被 `?? true` 兜成 `true`——于是关掉开关时，用户**故意关掉**
的区域被重新打开。读端现在走同一个 `unwrapRegionsField`。

**三、`remember` 是死代码。**

`normalizeAdopt` 一直在归一化 `adoptModelPicker.remember`，但**没有任何代码写它**。原值只
存在内存数组 `adopted` 里，而这个插件会被自己的保存动作重载——等用户去取消勾选时，内存早没了。
所以"关掉开关恢复原状"在重启后静默失效，provider 保持隐藏而开关显示未勾选，只能手工改 YAML。
现在 `applyAdopt` 会把探测到的原值持久化进 `remember`，并且**第一次观察到的值优先**（重载后
读到的是被自己改成的 `false`，记它会让恢复永远变成空操作）。

### 顺带修的两处

- **写入失败时，开关会说谎。** 卡片原来只渲染"保存的意图"，从不显示上游的**实际状态**。
  现在宿主在 `settings.upstreamProvider` 里报每个区域真实的 `enabled`，卡片在两者不一致时
  明确写出"原插件在这些区域仍然是开启的"，读不到时也直说，而不是让勾选框自说自话。
- **开关的作用范围。** 原来只处理"已构建成功"的 lane 所在区域，构建失败的区域被跳过，
  开关看起来只生效了一半。现在按**已配置**的区域算；「关掉」这个方向不再有任何前置条件
  （恢复是修复动作，必须总能执行），只有「开启」保留"至少有一条 lane 能服务"的守卫，
  避免把两边同时关掉让用户没有 WorkBuddy 模型可用。

### 测试

新增 11 项，其中三条做过反向验证：改回子路径写入 → 3 条红；读端改回直接索引 → 2 条红。
覆盖：整字段合并写入且兄弟区域逐字节不变、活引用可读、三种 `describe()` 形状 unwrap 一致、
写入后可读回、`remember` 经归一化保留 `false`、恢复时不得把记住的 `false` 兜成 `true`、
以及卡片在意图与实况不一致时必须出声。

全套 224 项通过（其余 14 项因本机未安装 `@earendil-works/pi-ai` 等 peer 依赖无法运行，
改动前后失败集合逐条一致）。
## 0.22.0

### 修复：每次提示都是同一个账号被切换——lane 从不记录失败

现象：回复里反复出现「[dsh-connect-workbuddy] 「刘小木头」被限流，已改用池中另一个账号回答」，
明明每次答案确实来自别的账号，但被点名的永远是同一个。

**根因：lane 的 shim 没有 `onAccountFailure`。**

原插件把失败写进 `.workbuddy-pool.<region>.json` 的代码是挂在自己那个 shim 实例上的：

```js
// 原插件的 shim 实例
onAccountFailure: (accountId, failure) => recordAccountFailure(region, accountId, failure)
```

`createWorkBuddyShim` 逐实例读 `options.*`，没有模块级共享状态。lane 自己 create 了一个 shim，
却从来没传这个字段——所以 `options.onAccountFailure` 是 `undefined`，回调永不触发，
**「这个号被限流了」从来没被写下来**。排名因此没有理由降级它，下一个请求又选它、又失败、又报同一个名字。

**第二个缺口：请求路径不读探测文件。**

即使写进去了，`rank()` 也只从 `memberCache` 取判定，而 `memberCache` 只有 `describe()`（设置页、
胶囊轮询）才会填。没人开面板的会话里，`prepareAccount()` 拿着一份没有任何判定的排名去选号。
现在 `laneMembers()` 每次排名都读一次探测文件：内存里刚观察到的判定优先，文件覆盖本进程没见过的。
也正因为如此，**原插件写下的判定现在会被 lane 读到**——它是同一个文件的第二个写入者。

### 纠正：删掉手抄的上游规则

上一版在 lane 里手写了一套失败→outcome 映射表和 ISO 时间正则，注释还写着「未导出」。核对后发现
`outcomeOfFailure`、`cooldownOf`、`parseRetryAfter`、`classifyUpstreamError` **四个都是公开导出的**
（上游 124 个导出符号里）。已改为调用上游函数，并在 `OPTIONAL` 依赖里正式声明；
测试用哨兵值锁住「必须走上游分类器」，另一个测试直接读上游源码确认这两个符号仍在导出表里。

`TRANSPORT_COOLDOWN_MS`（60 秒）是唯一保留在本地的常量：上游的 `recordAccountFailure` 对
status 0 也是本地窗口，不走 `cooldownOf`，且该常量未导出。

### 测试

新增 7 项：失败必须真的落盘并带冷却时间、并发写入必须合并而不是覆盖、请求路径必须读到
原插件写的判定（去掉文件读取这条会红）、失败判定必须来自上游分类器、shim 必须拿到失败回调
（摘掉接线这条会红）、不归因于账号的失败（client 4xx / channel_reject）不得记录、
以及 `diagnostics` 必须穿过私有 forwarder 拿到真实快照时间。

全套 217 项通过（其余 14 项因本机未安装 `@earendil-works/pi-ai` 等 peer 依赖无法运行，
与本次改动无关；改动前后失败集合逐条一致）。
## 0.21.3

### 修复：积分和账号状态时有时无——「不测量」被写成了「永不测量」

现象：输入框那个积分胶囊打开后，四个账号的积分全是「—」，账号下面也没有「当前选用 / 被限流」
这类状态行；有时候又多出来。设置页里一切正常。

**根因一：`/status` 是唯一的读取方，而它从不测量。** 0.21.2 为了修「设置页打开慢」，把
`describe()` 改成了无条件 `peek`。但 `peek` 的设计前提是「设置页的 `/accounts` 会先读一轮」——
而积分胶囊和它的 60 秒轮询只调 `/status`，从不碰 `/accounts`。于是：

```
没打开过设置页 → 没有任何快照 → peek 永远返回 undefined → 积分和状态全空（且永远不恢复）
打开过设置页   → /accounts 存了快照 → 胶囊这时才显示                            ← 「有时候」的来源
```

现在 `peek` 加了一个**冷启动例外**：没有快照时允许读一轮（`cold: true`），有了快照之后照样免费。
失败的那一轮不会按轮询频率重试（`COLD_RETRY_MS = 15s`），所以上游挂掉也不会把胶囊变成请求循环。

**根因二：面板的「刷新」按钮没有传 `?refresh=1`。** 它调的是同一个不带参数的 `load()`，也就是
又 peek 了一次刚读到的快照。在一个从未测量过的区域上，这个按钮等于没有。

**根因三：空快照会伪装成「刚刚刷新过」。** 页脚原来打印的是**浏览器取数时的时间**，所以一个
积分全是「—」的面板仍然写着「最近刷新 14:24」——这句话让它读起来像渲染 bug，而不是「还没读过」。
现在页脚用宿主真给的 `diagnostics.measuredAtMs`；没有快照时显示「尚未读取积分，点「刷新」读一次」，
并单独说明为什么每一格都是「—」。

**顺带：失败的余额读取现在会带原因到面板上。** `/status` 的排名行原来丢掉了 `creditError`，
只在 `/accounts`（设置页）保留，于是面板上「没读过」「读失败」「响应没有总额」三种情况长得一模一样。
原因现在跟着行走，作为「—」的 tooltip。

### 测试

新增 7 项：冷启动必须真的读一轮且只读一轮、失败的一轮不被缓存也不被反复重试、刷新按钮必须带
`refresh=1`（把参数去掉这条会红）、从未测量的区域不得显示「最近刷新」、屏幕上有数字时不得说
「尚未读取」、失败原因必须出现在排名行上、`diagnostics` 必须穿过私有 forwarder 拿到真实快照时间。
全套 210 项通过（其余 14 项因本机未安装 `@earendil-works/pi-ai` 无法运行，与本次改动无关）。

## 0.21.2

### 修复：设置页打开还是慢——`/status` 仍在每次读取余额

0.21.0 把 `/accounts` 的重复测量消掉了，但打开设置页仍然要等好几秒。继续量下去发现剩下的问题在
**测量本身被放在了 `/status` 的必经路径上**，而且中间还有一个转发丢参数的 bug。

**问题一：`/status` 不该读余额。** 它只需要**排名**，排名需要余额的**数值**，但不需要**新鲜的**。
余额由 `/accounts` 负责读一轮，`/status` 应该直接用那一轮。现在 `describe()` 默认 `peek`：有快照就
用，没有就渲染「未读取」——不发起任何上游请求。`?refresh=1`（刷新 / 重新读取）仍然会真读。

**问题二：转发包装把参数丢了。** lane 里有一层私有 `measure()` 包装，原本写成

```js
async function measure() { return runtime.measure(); }   // ← options 被吞掉
```

于是上层传的 `{ peek: true }` 永远到不了 `createMeasurement`，peek 分支写了却从来没被执行过。
这正是「优化做了、还是慢」的直接原因：标志实现了、注释写了、实际是死代码。

**问题三：同一条排名路径下 vault 被重复读。** `rankLane` 走上游的 `detail:"fast"` 本地路径，但本地
路径仍会读凭据库 3~4 次（`accounts` / `status` / `current` / `selectionLost`），5 条 lane 就是约 20 次。
现在 region 级共享一个 2 秒 TTL 的只读 memo（写入与 `setRotatedAccount` 直通），5 条 lane 共用一轮。

**实测（同一套桩，5 lane × 4 账号，模拟卡片打开时两路并发）**：

```
旧代码 (0.20.2)    575ms   vault 读取 10 次   余额请求 20 次
新代码 (0.21.2)    135ms   vault 读取  2 次   余额请求  4 次
```

### 测试

新增 2 项：`describe()` 必须转发 `peek`（锁死转发丢参数这个 bug）、`/status` 不发起余额轮次而
`/accounts` 发起且被复用。全套 223 项。

## 0.21.1

### 修复：图片仍然失败——`ctx.get` 默认是严格读取

**报错**：`pi-ai image input requires the durable attachment service`
（`UNSUPPORTED_CONTENT`），出现在**已经装了 attachments 服务的宿主**上。

**根因是 Cordis 的读取语义，不是服务缺失。** `ctx.get(name)` 的签名是
`get(name, strict = true)`：严格模式**只返回 fiber 已经 active 的实现**。而 profile 把
`attachment-local` 和本插件放在**同一批 patch** 里加载，第一次发图时服务已注册、fiber 还没提交，
严格读取返回 `undefined`，pi-ai 于是报「服务不存在」。

直接对真实 Cordis 复现过：

```
同一批挂载     · 默认严格读取 → undefined   ← 报错
同一批挂载     · 加非严格回退 → 拿到服务   ✓
provider 先提交 · 两种读法都拿到服务        ✓
```

所以 0.20.0 的「每次现读」是必要的、但**不充分**——现读同样会撞上这个窗口。

**修法**：抽出 `lib/attachments.js`，严格读取优先（最诚实的答案），失败后用
`ctx.get(name, false)` 兜底并**记一行日志**（说明是「已注册、未 active」这个状态）。服务真的不存在时
两种读法都给 `undefined`，仍然按「本宿主不支持图片」处理，不会伪造一个服务把错误推到更深处。

### 顺带修正一处会误导人的注释

`withImageSelection` 里留着一段「没有 attachments 服务就把模型全标纯文本」的说明，但那段守卫在
0.18.1 已经回退（服务其实一直存在，是当初只 grep 了 profile 目录才误判）。代码里没有守卫、注释却
还在，会让人以为有保护。现在注释说明真实规则：模态按 `imageModelIds` / `imageDefaultFor` 标记，
服务状态在每次请求时由 `resolveAttachmentService` 回答。

### 说明：`Hy4 flash` 发图失败是正确行为

它（`hy4flash` / `hy4flash-free`）既不在你的 `imageModelIds` 里，也不在上游的
`NATIVE_MODALITY_BY_MODEL_ID` 多模态表中。要发图请选 `Hy4`（`hy4std`）、
`DeepSeek-V4.1-Flash`、`GLM-5.3-Flash`、`Space-Bunny`、`MiniMax-M3.1-Flash`、`Kimi-K3` 之一。

### 测试

新增 5 项，直接打真实 resolver（对着忠实模拟 Cordis 两种读法的桩）：注册但未 active 必须可用、
active 时只走严格读取、真缺失仍返回 undefined、缺 `readImageRequest` 视为不可用、查询抛错被吞住。
全套 222 项。

## 0.21.0

### 修复：设置页打开慢——一次打开要读 28 次余额

**根因是「每 lane 各自测量、两条路由各测一遍」。**

`/status` 里每条 lane 的 `describe()` 都会自己跑一遍 `measure()`，而 `measure()` 对**每个账号**发一次
余额请求；紧接着 `/accounts` 又把同一批账号重新读了一遍。这台机器上是 5 条 lane、4 个账号：

```
/status   = 5 lane × 4 账号 = 20 次
/accounts =                  8 次
一次打开设置页 =            28 次
```

余额是**账号**的属性，不是 lane 的属性。现在按 region 只测一轮，所有 lane 与两条路由共用：

```
一次打开设置页 =  4 次（账号数）
```

- 并发调用会**加入**进行中的那一轮，不会各开一轮；
- 结果缓存 5 秒，够两次路由读完；
- 卡片的「刷新」「重新读取」带 `?refresh=1`，**绕过缓存**重新读——刻意刷新永远不会拿到旧数；
- 每个账号仍独立降级：一个账号读失败只让它自己显示「—」，原因（`creditError`）照旧随行，不拿空值换速度。

### 修复：一次操作出现两个「保存中…」，且保存完还挂着

**两个「保存中…」是两个渲染点都在无条件输出。** 勾选「隐藏原插件的 provider」时，lane 状态行（在模型
列表和编辑器**上方**，手机上好几屏远）和开关下方那行同时打印了「保存中…」，看起来像两个操作在跑。

现在写入带上来源标记：开关的写入只由开关下方那行报告，lane 的写入只由状态行报告。

**「保存完还挂着」是因为成功提示在等一次注定要重试的读取。** 保存落盘后宿主会重建插件，随后 `/status`
在几秒内 404 是正常的；旧代码把「确认」挂在这次带重试的重新读取后面，于是一直到读通为止都显示
「保存中…」。现在：

- 保存一返回 `ok` 就立刻结束「保存中…」，并直接采用宿主规范化后的 lane 列表；
- 随后的重新读取改为**后台静默**：它失败不再把「已保存」覆盖成「读不到插件状态」。

### 测试

新增 6 项：每 region 一轮测量（5 lane × 4 账号只读 4 次）、`refresh` 必须绕过缓存、单账号失败只降级
自己、lane 运行时确实用共享测量、`?refresh=1` 传到路由、一次写入只出现一个「保存中…」且保存后立即
停止。全套 216 项。

## 0.20.2

### 修复：「隐藏原插件的 provider」勾了不生效

**根因是首次运行的接管分支把开关吞了。**

插件第一次保存时，profile 里还没有它的 config 行，于是走「自我接管」那条路。那条分支只返回

```js
return { ok: true, adopted: true, lanes }
```

—— `adoptModelPicker` 被丢掉，**却仍然回答 `ok: true`**。于是界面显示勾上了、配置文件里没有
这个字段、原插件 provider 也从没被隐藏。

**一个静默丢掉一半载荷的成功，比失败更糟**：没有可重试的东西，也没有可读的错误。

现在接管时把开关一起写进去；返回体也带上它，客户端读回的状态和实际落盘的一致。

### 修复：操作结果提示跑到页面顶部

开关的成功/失败提示原本写进共享状态行，而那一行在模型列表和 lane 编辑器**上方**——从开关点一
下，确认信息出现在几屏之外，看起来就像什么都没发生。

现在提示就渲染在开关下方，并且给开关的状态打上 `fromSwitch` 标记，共享状态行不再重复它。

### 测试

新增 1 项：首次接管必须把 `adoptModelPicker` 和 `lanes` 一起写进配置。全套 210 项。
## 0.20.1

### 修复：点「设置」后积分浮层不关闭，压在设置页上

浮层是 `position: fixed; z-index: 1100`，所以它**画在设置面板之上**——一个浮动的积分列表
盖住了你已经读不了的表单。

没有任何东西关闭它，因为：

- 打开设置是宿主的行为，这个组件不知道
- 点击发生在浮层**内部**，而「点击外部关闭」的处理器正是忽略内部点击的

所以必须由浮层自己关：`onClick` 里先 `onClose()`，再 `onOpenSettings(event)`。顺序不能反，
否则设置页会先被打开、然后浮层仍然盖在上面。

`onClose` 缺失时不抛错（只读宿主可能不传）。

### 测试

新增 2 项：关闭必须在打开之前、`onClose` 缺失也要能工作。断言落在源码里——这个面板是模块内
闭包，没有导出，而真正要保证的是**两个调用的先后顺序**，那是处理函数体的属性。全套 209 项。
## 0.20.0

### 修复：图片仍然失败——`ctx` 又不在作用域里

报错是 `pi-ai image input requires the durable attachment service`，读起来像宿主没有这个服务。
实际不是：**`resolveAttachments` 里的 `ctx` 未定义**，`ctx.get("attachments")` 抛错，被 `try`
吞掉返回 `undefined`。

这是**同一个错误第二次出现**：`upstreamImageModelIds` 之前也因为 `ctx` 不在作用域而静默失效。
两次都是「模块级函数里引用了只有 mount 才有的变量」。

现在 `ctx` 作为参数传进 `buildLane`。实测：

```
resolveAttachments 返回: 服务对象 ✅
图片模型数: 6
```

并且 `resolveAttachments` 拿不到服务时会**记一条 warn 说明是哪一种**——服务不存在 / 存在但
没有 `readImageRequest` / 查找本身抛错，三者的修法完全不同，沉默只会让下一个人重新查一遍。

### 修复：浮层依然半透明

之前把不透明背景写进了样式表（`.wbl-panel{...background:#ffffff !important}`），实机上仍透明。
样式表只注入一次，先前的注入会短路后续更新，宿主规则也可能参与竞争。

现在背景**直接写在内联 style 上**：内联样式不会被 class 覆盖，也不依赖 style 标签是否注入成功。
`color` 一起加上——白底配继承来的浅色文字比半透明更糟。

### 测试

新增 1 项，断言的是 `resolveAttachments()` 的**返回值**而不是「函数存在」——一个永远返回
`undefined` 的函数也能通过弱检查。全套 207 项。
## 0.19.0

### 修复：lane 里没有任何图片模型，而原插件卡片上大部分都勾着「图片」

截图里原插件的模型列表上，「图片」勾选框大部分是选中的。但那些勾**不是用户存的**，是原插件的
**默认规则**预先勾上的——profile 里根本没有 `imageModelIds`。

我的实现只读保存的列表，于是：

- 用户没动过勾选 → 保存列表为空 → lane 里 0 个图片模型
- 而旁边的原插件卡片显示一大片「图片」已勾

**同一批模型，两个答案。**

根因是上游导出没接全：`imageDefaultFor`（分类规则）不在 `loadUpstream` 的 `OPTIONAL` 名单里，
所以 `api.imageDefaultFor` 永远是 `undefined`，默认规则从来没能生效。

现在：

1. `imageDefaultFor` 加入 `OPTIONAL`
2. 分类器**作为参数**传给分类逻辑，不再依赖一个在 mount 期间才被赋值的模块全局——那个全局在
   赋值之前被读到时是 `undefined`，会把默认规则静默关掉（这正是 0.18.x 反复失效的同一个机制）

实测（用户什么都没勾）：

```
模型数: 16
图片模型: hy4std, deepseek-v4.1-flash, glm-5.3-flash, space-bunny,
          minimax-m3.1-flash, kimi-k3-1
```

### 语义不变

- `imageSelectionExplicit: true` 时**只**用保存的列表，空列表就是「用户关掉了全部图片模型」，
  不能塌回默认规则
- 默认规则只用于「用户从未编辑过」的情况

### 测试

新增 2 项：没保存过时默认规则必须给出图片模型、显式保存时默认规则不得插手。全套 206 项。
## 0.18.1

### 撤销 0.18.0 里的「无 attachments 服务就全标纯文本」

**那个判断是错的，而且是我查证方法出错导致的。**

0.18.0 说「这个宿主没有 attachments 服务，原插件也发不了图片」。实际是我只在 profile 的
`node_modules` 里 `grep`，而提供该服务的包在宿主的安装目录里：

```
/app/node_modules/@deepseek-ai/dsh-attachment        super(ctx, "attachments")   ← 注册服务
/app/node_modules/@deepseek-ai/dsh-attachment-local  readImageRequest(...)       ← 真实实现
```

所以服务是存在的，图片能力一直可用。0.18.0 的抑制逻辑会在真机上把所有模型标成纯文本，
**把能用的功能关掉**——比原来的 bug 更糟。

现在恢复：只要 `ctx.get("attachments")` 拿到的对象带 `readImageRequest`，就按上游的
`imageModelIds` / `imageDefaultFor` 规则标记模态。

### 保留的部分

- 红点改为只认 `excludedBy`（与设置页「可用」一致）
- 浮层改为不透明实色

### 教训

`grep` 的范围本身就是结论的一部分。只扫一个目录就断言「整个安装里没有」，是把「我没搜到」
当成了「不存在」。
## 0.18.0

### 修复：红点与设置页「可用」矛盾

面板里判断账号状态用的是 `probe.outcome` —— 那是**上次探测的历史结果**。冷却期已过的账号，
`rankPool` 已经把它算作可用（`excludedBy` 为空），但历史结果还是 `unavailable`，于是面板画了
红点，设置页同一行写着「可用」。

**同一件事，两处答案。** 现在面板只认 `excludedBy`：它是 rankPool 实际用过的判定。
`probe` 缺失时画灰点（「没有证据」不等于「验证可用」），而不是红点或绿点。

### 修复：浮层依然半透明

背景是 `var(--dsw-specific-menu, Canvas)`。在实机上这个变量解析成了半透明值，而 `Canvas` 是
系统颜色关键字、部分主题下本身就是透明的 —— 面板压在聊天文字上，两边都读不清。

改成显式 `#fff` + 实色文字 + 更实的边框与阴影。设置浮层没有理由透明，主题变量只保留在边框和
阴影上（那里取不到也只是少一层装饰）。

### 图片：这不是本插件的 bug，但插件之前没说真话

报错是 `pi-ai image input requires the durable attachment service`。查证结果：

- 上游自己的适配器要求 `svc !== undefined && typeof svc.readImageRequest === "function"`
- 而 **这个宿主里 `readImageRequest` 一次都没出现过** —— `attachments` 服务不存在
- 也就是说，**原插件在这个宿主上同样发不了图片**

插件之前的问题在于：它仍然把模型标成支持图片，于是用户选好图片模型、附上文件之后才收到
`UNSUPPORTED_CONTENT`。现在：

- `resolveAttachments` 按上游同一条件校验（服务存在且 `readImageRequest` 是函数），并且**实时
  读取**（服务可能在插件挂载之后才注册）
- **没有可用服务时，目录里所有模型都标为纯文本** —— 让选择器说真话，而不是等到发送时失败

实测两种态势：

```
有 attachments 服务 → 图片模型: glm-5.3
无 attachments 服务 → 图片模型: （无，诚实降级）
```

### 测试

新增「无可用的 attachments 服务时所有模型都是纯文本」；`image-capability` 的 fixture 补上
`readImageRequest`。全套 205 项。
## 0.17.0

### 修复：图片仍报「模型不支持」——根因是 `ctx is not defined`

两个 bug 叠在一起，第二个是致命的。

**1. 目录流水线少了一步。** 上游是 `withImageSelection(deriveCatalog(...), effectiveImageIds(...))`，
我只调用了 `deriveCatalog`，`multimodal` 字段根本没被设置。而 adapter 判定图片能力读的正是它
（`workBuddyModelInput`: `info.multimodal === true ? ["text","image"] : ["text"]`）。

**2. `upstreamImageModelIds(ctx, …)` 在一个签名里没有 `ctx` 的模块级函数里被调用**，每次抛
`ctx is not defined`，又被 `catch` 吞掉。所以图片列表永远是空的，连第 1 步修好了也没用。

修法：`ctx` 作为参数传进 `createRegionServices`；兜底名册在构造时同步打上模态标记（不必等真实
名册到位）；`imageDefaultFor` 分类规则在拿到实时名册后再精化一次。

实测：

```
glm-5.3 → inputModalities: ["text","image"]   ✅
```

### 修复：积分的浮层看不清、红点误导、点设置后不关闭

- **浮层改成不透明白底**（原来用了半透明变量，压在聊天文字上完全读不出）。
- **状态点只表示可用性**：可用绿、不可用红。之前「当前账号」也用红点，读起来像「这个号有
  问题」，意思正好相反。当前账号改用「（当前）」文字标记。
- **交互后关闭浮层**：点开设置页时先收起面板，避免它浮在下一个界面上。

### 测试

新增 `image-capability` 3 项：被勾选的模型必须带 `image` 模态、未勾选的必须不带、
`imageSelectionExplicit: true` + 空列表等于「一个图片模型都没有」（不能塌回默认规则）。

全套 204 项。
## 0.17.0

### 积分读数按原插件的形态重做：单芯片 + 浮层面板 + 真实交互态

同一张截图里能同时看到三个毛病，它们其实是三个独立缺陷：

**1. 每条 lane 各画一个芯片，把输入框那一行撑乱了。**

旧实现把一个 `flex-wrap: wrap` 容器里的芯片按 lane 逐个渲染。配了 5 条 lane 就是 5 个胶囊
挤在输入框工具行里，整行换行、组件比输入框还高。

现在按上游自己的规则改成**一个芯片**：读宿主的 `modelSelection` 投影，只画「本会话当前
选中的那个 provider」对应的 lane。宿主太旧、拿不到投影时，退化成**一个汇总芯片**
（「N 条 lane」），面板里按 lane 分节列出全部账号——仍然是一个芯片，不会换行。

**2. 展开面板是 `position: absolute`，被输入框的裁剪盒切掉，压在账号名上。**

面板现在用 `createPortal` 挂到 `document.body`，并按触发器的实测位置算 `position: fixed`，
所以它浮在输入框上方，既不挤压正文也不被裁切。

**3. 芯片是个裸 `span` 加 `onClick`，没有任何点击样式。**

内联 style 根本表达不了 `:hover` / `:active` / `:focus-visible`，这就是「没有点击样式」的
根因。现在芯片是真正的 `<button>` 加类名，四种状态都有定义（含 `aria-expanded` 的展开态），
并带 `aria-haspopup="dialog"` 与可朗读的 `aria-label`。

### 面板布局对齐原插件

标题「WB CN 积分 · 吴晓木」+ 右上「刷新」「设置」两个控件；表头「账号 / 积分」；
每行左侧状态点（绿=可用、红=不可用、灰=未测）、名字下方一行状态（「当前选用」+
「✗ 连不上上游——上游没有给出可用答复」）；底部「最近刷新 HH:mm」。
余额按上游的规则**向下取整**并千分位分组——四舍五入会显示账户并不拥有的积分。

### 另外修掉的两处

- **加载中不再整块返回 `null`。** 那和「插件没注册成功」在屏幕上完全一样，是这个功能历史上
  最难诊断的形态。现在加载态也画芯片（「读取中…」），失败态画「读数失败」并说明原因。
- **`react-dom` 改成受保护的 require。** 缺这个包时只退化成原位面板，不会让整个卡片加载失败。

### 测试

`readout-registration` 重写为 14 项，全部断言**渲染出的文本与 DOM 结构**：
配置多条 lane 时仍然只有一个芯片、芯片是 button 且带类名、非本插件 provider 时渲染为空、
无投影时是一个汇总芯片、加载态有文字、面板里账号顺序与宿主排名一致、空 lane 明确说「还没有账号」、
CSS 里确实定义了三种交互态且面板确实 portal。

全套 201 项：151 通过；其余 39 项为本地缺 `@deepseek-ai/schemastery` 依赖导致的环境性失败，
与本次改动无关（改动前后同为这 39 项）。

## 0.16.4

### 修复：输入框旁始终没有积分读数

根因是**注册时机**，不是数据。

原来的写法是先 `fetch("/status")`、在 `.then()` 里按取到的 lane 逐条注册槽位。但宿主只在
`apply` 执行期间接受注册——`fetch` 一定晚于它返回，所以那次注册**从来没被看见**，页面上
自然什么都没有。

上游对它的同类芯片写得很清楚：

> Registration is unconditional; the gate reads the Host's modelSelection projection
> and returns null for every other provider.

现在照这个规则改：

1. **`apply` 里同步、无条件**注册两个槽位（`conversation.input.right` + `conversation.composer.dock`），
   每个槽位只有**一个**组件，不再按 lane 循环。
2. 组件自己拉 `/status` 并渲染**所有** lane，所以新增 lane 不需要重新注册。

### 芯片上带 provider

`WB CN · pool · 1,856` —— 两个 lane 显示名相近时，provider 是唯一能区分它们的字段。

### 顺带修掉两处会让余额变空的问题

- `wouldServe` 为 `null`（宿主还没排完序）时回退到「第一个可用账号」，之前严格按它筛选会让
  余额变成 `undefined`，于是芯片写「0 个账号」而下面的表里明明有四行。
- `credits` 的数字/对象两种形状都读。

### 测试

新增 `readout-registration` 6 项，全部断言渲染文本：

- 两个槽位在 `apply` 返回前就已注册（这条正是回归点）
- 每条 lane 一个芯片，空 lane 也列出
- 芯片带 provider
- 数字形状的 `credits` 渲染成余额
- 有账号的 lane 有数字、空 lane 写「0 个账号」

> 写这批测试时踩了一个自己的坑，记在这里：槽位注册的是**包装函数**，它只返回
> `createElement(LaneReadouts, …)`，不跑 hook。测试必须解出 `.type` 再调用，否则 effect 不触发、
> fetch 不发生，所有断言都停在 loading——看起来像产品坏了，其实是 harness 没渲染到内层。

全套 193 项。
## 0.16.3

### 修复：积分面板显示「0 个账号」，读不到余额

两个错误，第二个是根因。

**1. 字段形状读错。** `/status` 的排行行里 `credits` 是**数字**（`credits: 1856.02`），
而 `/accounts` 是**对象**（`credits: { total }`）。读数组件只找 `.total`，于是真实响应里
余额永远是 `undefined`，芯片渲染成「lane 名 · 0 个账号」——看起来像面板坏了，实际是一个
字段名。

**2. 多了一个数据源。** 之前还去读原插件的 `account-credits`，它返回第三种形状
（`{ id, accountName, selected, credits: <数字> }`）且每个账号一次上游读。两个形状要 reconcile，
而 reconcile 正是余额变 `undefined` 的地方。

现在只读 `/status`：`ranked[]` 已带 `accountId` / `accountName` / `credits` / `probe` /
`excludedBy`，`wouldServe` 指明当前计费账号。一个源，一种形状。

### 为什么原插件的面板不能直接复用

查证结果：它的客户端模块只 `exports.apply`，`ComposerCreditsGate` 是闭包（依赖内部的 `t`、
`settingsScope`、`useProjection`、`composerCreditsRegionOf`、`selectedProviderOf`），而且

```js
const WORKBUDDY_COMPOSER_PROVIDERS = { "workbuddy": "cn", "workbuddy-global": "global" };
```

**只认这两个 provider 名**。lane provider（`workbuddy-lane-1`…）不在映射里，`owned` 为
`undefined`，组件按构造就 `return null`。抄不到闭包，也不可能让它的映射认识我的 provider。

所以：**数据复用原插件（同一个 vault、同一份探测），界面自己画。**

### 顺带

- 展开后逐个列出账号：状态灯（可用绿/不可用红）、名字、当前账号标「（当前）」、余额。
- 折叠时是「● lane 名 · 当前账号余额」，最小可读。

### 测试

新增 `credit-readout` 3 项，第一条断言的就是**真实数字** `1,856`：

- 数字形状的 `credits` 必须显示成余额，且不能出现「0 个账号」
- 对象形状也能读
- fetch 未完成时仍渲染 lane 名

全套 187 项。
## 0.16.2

### 修复：开关勾了没反应

两处都断了：

1. **写入后没有执行。** `applyAdopt()` 才是真正去改原插件 `regions.<region>.enabled` 的函数，
   它只在**挂载时**调用一次。保存路由只把 `adoptModelPicker.enabled` 存进本插件的配置，然后
   就结束了 —— 存下一个意图，没人执行。现在保存后立即调用 `applyAdopt()`，实测
   `enabled: true → false`，日志出现 `withdrew the upstream WorkBuddy provider for cn`。

2. **配置文件里根本没有这个字段。** 0.16.1 装上后 `cordis.patch.yml` 里 `adoptModelPicker`
   仍是 0 处，因为当时 `applyAdopt` 没被调用、写入路径也没验证过端到端。现在一次 `mutate`
   同时写 `lanes` 与 `adoptModelPicker`，并紧接着应用。

### 修复：积分面板仍然没有

两个错误叠加：

1. **注册错了槽位。** 只注册了 `conversation.composer.dock`（输入框下方那条），而用户说的
   「WB CN · 积分」是**发送按钮旁边**那个 chip —— `conversation.input.right`。现在两个槽位
   都注册，同一组件，宿主渲染哪个都能看到真实数据。

2. **槽位 spec 缺 `position`。** list 槽位用 `position` 决定条目落点；没有它的组件没有槽位语义。
   现在按槽位分别传 `composer` / `stats`（与原插件一致）。

顺带：读数在 fetch 完成前也**必然画出文字**（lane 名）。之前 loading 时返回 `null`，看起来
和"根本没注册"一模一样 —— 这正是这个功能反复"没有"的观感来源。

### 测试

新增 `composer-slots` 4 项：必须注册到 `conversation.input.right`、每个读数都带 `position`、
fetch 未完成时也渲染可见文字、槽位 id 唯一。全套 184 项。
## 0.16.1

### 修复：每次请求都 500「sessionConversationIdEnabled is not a function」

`sessionConversationId` 传给 shim 时是**布尔值 `false`**，而 shim 把它当函数调用：

```js
if (sessionConversationIdEnabled?.() !== true) return void 0;
```

可选调用 `?.()` 只挡 `null` / `undefined`，**不挡 `false`** —— `false?.()` 直接抛 TypeError。
于是每个请求都以 `500 internal: TypeError` 失败，重试 5 次、退避 8 秒。

现在传 `() => false`。它本来就是函数式的原因：上游实时读它，所以开关不用重启就生效。

> 这类错误的共性是**跨边界没有类型检查**：shim 是普通函数，从 options 上读属性，谁都没法在
> 编译期发现传错了形状。所以新增了一条源码级测试：`sessionConversationId` 必须是函数表达式，
> 任何写成裸布尔的改动都会在测试里变红。

### 修复：开关不需要再点保存

0.13.0 已经删掉了全局「保存」按钮，但开关的说明还写着「改动需要点「保存」生效」——**一句指向
不存在按钮的文案**。

现在勾选即写：

- 勾上/取消 → 立刻发一次窄写入（只带开关和原样的 lane 列表）
- 成功：「✓ 已隐藏原插件的 provider」/「✓ 已恢复原插件的 provider」
- 失败：**复选框弹回原状** 并显示原因——留着已勾选的样子而实际没存，是这个交互最不该出现的
  结果

窄写入的意义：翻转一个开关不可能连带改动任何 lane 的顺序或内容。

### 测试

新增 `shim-option-shapes` 3 项（含 `false?.()` 会抛错这条机制的直测、函数形状的源码守卫）；
开关两条改写为「勾选即保存」与「失败回滚」。全套 180 项。
## 0.16.0

### 新增：隐藏原插件 provider 的开关

之前这个逻辑（`adoptModelPicker`）在代码里已经写好了，但**没有进 Config、也没有界面**，
所以用户永远存不进去，等于不存在。

现在卡片底部有一个复选框：

- **不勾（默认）**：模型选择器里同时出现「WorkBuddy」和每条 lane
- **勾上**：模型选择器里只剩各条 lane

它做的事只有一件：把原插件设置里的 `regions.<region>.enabled` 置为 false。
**不卸载任何东西、不动凭据、不动账号，原插件的设置页仍然可用**；关掉开关会恢复原状。

文案按**结果**措辞（"隐藏原插件的 provider"），而不是按机制（"翻转另一个插件的配置字段"）——
没人应该为了回答"我想不想要两个 WorkBuddy 入口"去理解后者。

开关与 lane 列表在**同一次 mutate** 里写入，所以不会出现"lane 存了、开关没存"的中间态。

### README：补「必须与原插件同时安装」

原来的说法是"不是替代品，是它的上层"，但没有正面写出前置条件。现在开头就是：

> **本插件不能单独工作。** 它没有自己的账号库、没有自己的传输层、没有自己的模型目录——
> 这些全部来自 `dsh-connect-workbuddy`。只装本插件的结果是：没有账号可用，也发不出任何请求。

并附一张表，逐项列出复用的是谁的什么能力（账号与凭据 / 上游传输 / 账号探测 / 模型目录 /
排序规则 / 上下文折叠 / 设置页），以及本插件自己只做两件事：拆出多条 provider 路由、为每条
保存自己的排序与策略。

### 顺带修掉测试 harness 的两个 bug

- `register` 的第一个参数是**槽位对象**（`{name, id, ...}`），不是名字字符串。harness 按
  字符串判断，导致后注册的输入框读数把主卡片覆盖掉，34 个用例里有 5 个在测错误的对象。
- "每个账号一个勾选框"的断言把新加的开关也算进去了。

### 测试

新增：开关的文案与作用域（不动凭据、设置页仍可用）、开关与 lanes 一起提交、
`adoptModelPicker` 必须是 volatile（否则存不进去）。全套 176 项。
## 0.15.0

### 新增：每条 lane 在输入框显示自己的账号与积分

原插件的 provider 在输入框右侧有一个「WB CN · 积分」读数（点开是按账号的余额列表），而新建的
lane 什么都没有 —— 看起来像是「这个 provider 没有账号」。余额其实一直在，只是没有一个界面说
出来。

现在每条 lane 注册一个 `conversation.composer.dock` 槽位，显示该 lane 的名字与**当前会用账号
的余额**，鼠标悬停可看到账号名。它读的是 `/status`（宿主已经算好的排行与余额），所以不会出现
第二个数据源。

一条 lane 的槽位注册失败只影响它自己：设置卡片和其它 lane 的读数都不受影响。

### 修复：图片等能力不可用，提示「不支持」

`createWorkBuddyAdapter` 的 `resolveAttachments` 从来没传过。没有它，adapter 无法把图片附件
转成网关接受的形式，于是**任何图片请求都被判成「这个模型不支持图片」**——而模型本身是支持的
（`hy4std`、`space-bunny` 都在名册里）。编辑器里模型数据看着正常，所以症状很容易被当成模型能
力问题，而不是接线漏了。

现在把宿主的 `attachments` 服务按原插件的方式传进去；宿主没有这个服务时降级为纯文本，不影响
挂载。

### 修复：`defaultThinkingEfforts` 被写死成 `{}`

每个模型的默认推理档位之前固定返回空对象，于是你在原插件里选的档位到不了 lane 的请求。现在
同原插件一样**实时读设置**（而不是捕获快照），改完下一次请求就生效。

### 测试

新增 `lane-capabilities` 3 项；`client-edit` 里 500 那条断言放宽为「必须停下来并显示」，因为
输入框读数也会拉 `/status`。全套 173 项。
## 0.14.3

### 修复：点「完成」保存成功，页面却弹出「HTTP 404」

这不是启动时的问题，而是**保存触发的重载**。

保存会写 profile → 宿主 `reconcileProfilePatches` → 本插件的 fiber 被销毁并重新挂载。路由属于
fiber，所以在重载的那一小段里它们**真的不存在**。而卡片在保存成功后立刻 `reload()`，正好撞进
这个窗口，于是读到 404，并把它渲染成「插件没有启用，或宿主还没重启」——一个把成功说成失败的
提示。

修法：

1. **`getJson` 对 404/503 重试**（约 6 秒，20 次 × 300ms）。404 = fiber 暂不在，
   503 = 已回来但还在启动，两者都是「等一会儿」。**500/403 不重试**——那是真实错误，
   重试只会把问题藏起来。
2. **保存失败信息区分重载**：如果错误是 `HTTP 404/503`，文案改为「插件正在重载，配置可能
   已经保存。稍等几秒后点「重新读取」确认。」而不是「写不进去」。

### 为什么重试是必要的，不是防御性编程

`reconcileProfilePatches` 是宿主写入路径的一部分：任何一次在卡片里保存都会触发重载。也就是说
这个窗口不是偶发竞态，而是**每次保存的必经之路**。

### 测试

新增 2 项：

- 前两次 `/status` 返回 404 时，卡片最终仍能加载完成，且不显示 404 错误
- `/status` 返回 500 时**只请求一次**并如实显示——重试不能把真实错误掩盖掉

全套 170 项。
## 0.14.2

### 修复：启动期间打开设置页会看到 HTTP 404

路由注册原本是 `mount` 的**最后一步**，排在「逐条构建 lane」（解析凭据、开 shim）之后。
设置面板可以在这段时间被打开，于是拿到 404 —— 而这个提示读起来就是「插件没装」，把用户
引去找一个并不存在的安装问题。

现在把顺序倒过来：

1. **先注册四条路由**，handler 是一个**晚绑定的委托**；
2. 在 `createRoutes` 跑完之前，请求得到 **503 + 「插件正在启动，请稍后刷新。」**；
3. 之后正常服务。

503 是诚实的回答，404 是误导。另外 lane 构建已改为逐条容错（0.14.1），所以这个窗口通常
只有一两秒。

### 诊断字段

`mount` 现在返回 `routePaths`（实际注册成功的路径），`apply` 会把
`lastMountOutcome = { ok, at, routes }` 记下来，并在日志里打一行
`mounted; routes: [...]`。下次再遇到 404，看这一行就知道是没注册、还是注册了但请求打歪了。

### 测试

新增 `early-routes` 4 项：

- 四条路由在任何 lane 构建之前就已注册
- 启动期间的请求得到 503 或 200，**绝不是 404**
- 挂载完成后路由返回真实数据
- `routePaths` 反映实际注册的路径

全套 168 项。
## 0.14.1

### 修复：一条 lane 建不起来，整个设置页变成 HTTP 404

`buildLane` 在取模型名册时会 `store.resolve()`。刚建好的 lane `order` 是空的，没有可用账号，
`resolve()` 就抛错；这个异常一路冒到外层的 `catch`，把 `upstreamError` 置上，`mount` 于是在
**注册卡片路由之前**就返回了。

结果：整页只有一句「读不到插件状态：HTTP 404」「插件没有启用，或宿主还没重启」——而插件其实
装好了，只是被一条空 lane 拖垮。这个提示把用户引向完全错误的方向。

现在：

1. **名册读取是可选步骤**：`store.resolve()` 失败只记一句 info，catalog 保留静态兜底名册，
   等选了账号再刷新即可。空 lane 是完全正常的状态，不是错误。
2. **每条 lane 独立构建**：某条失败只记进 `laneErrors` 并跳过，其余照常服务，卡片照常加载。
3. **`laneErrors` 出现在状态响应里**：卡片能报告「配置里有这条但没起来」，而不是让它无声消失
   —— 渲染两条而配置有三条，会让人以为「我的编辑丢了」。

### 修复：折叠态的账号列显示成原始 id 字符串

`measured` 映射里只有积分和探测结果，没有 `accountName`。编辑器读的是 `props.accounts`，所以
编辑器里正常；折叠表格走 `measured[id]`，于是打印出 `2d686f4c…`。

现在映射里带上名称（优先用 `/accounts` 的，缺失时回退到排行里的），两处显示一致。

### 顺带

删除了一处重复的 `describe()` 方法——它是 `describeInternal` 的旧副本，会覆盖前者，导致
`laneErrors` 永远读不到。

### 测试

新增 `lane-isolation` 3 项：空 lane 仍能挂载且路由存在、`laneErrors` 始终是数组、
每一行排行都带非空 `accountName`。全套 164 项。
## 0.14.0

### 折叠态直接列出账号，不再是一行摘要

之前折叠时只有一句「4 个账号参与；现在会用：X」。但「哪些账号、什么顺序、现在还可用吗」
正是这个页面存在的理由，一句话只答了三分之一。

现在折叠态就是**账号表格**：顺序、账号名、积分、状态四列，与编辑器里同一份数据，只是没有
勾选框和 ↑↓。「编辑」因此是在一份你已经读过的列表上增加排序能力，而不是先点开才知道有什么。

### 移除页面底部的「实际排序」区块

它和折叠态现在展示的是同一批数据（同样来自 rankPool 的结果），两份表并排只是重复。删掉
之后一个页面上每条 lane 只有一处账号列表。

### 模型列表改为页面底部单独一块

之前每个 lane 摘要里都挂一个「模型（N）」。但同一区域内所有 lane 暴露的是**同一份列表**
（都投影自上游勾选），逐条重复会让人以为每条 lane 的模型不一样。

现在底部单独一块「生效的模型 N 个」，旁边就是「刷新模型」按钮 —— 唯一会改变它的操作。

### 顺带修掉：折叠态把账号 id 当名字显示

`measured` 映射里只有积分和探测结果，没有 `accountName`，所以摘要把 `2d686f4c` 这样的 id
截断后当名字显示。补上名称后，折叠与编辑两处显示一致。

### 测试

161 项全过。渲染层验证：折叠态出现账号名与积分、不出现 id、模型区块只有一处、旧的实际排序
区块已消失。
## 0.13.0

### 移除全局「保存」按钮，「完成」负责提交

截图里「完成」和底部的「保存」是同一个问题（提交改动）的两个答案：

- 没有打开任何编辑器时，「保存」也能按，但它什么都不会保存
- 它的存在暗示「未保存的改动可以跨 lane 累积」，而单编辑器规则已经保证了不会

现在只有「完成」：**保存成功才关闭编辑器**。保存失败时编辑器保持打开、错误就在眼前——
否则改动会像被接受一样消失，下次读取时悄悄回滚。

底部只留状态行（保存中 / ✓ 已保存 / 保存失败：原因），因为「完成」会关掉编辑器，结果
否则也跟着一起消失。

### 顺带修掉：`scope` 缺失时保存被静默跳过

`save()` 开头有 `if (scope === undefined) return;`。但主写入路径是宿主端点，`scope` 只是
没有端点时的回退。于是浏览器解析不到 namespace 的宿主上，「完成」被按下、什么都没发生、
改动消失——按钮看起来正常，行为是死的。现在只要求 `draft` 存在。

### 删除自动提交

删除会关闭编辑器，所以如果它只改草稿，用户就没有任何可见的方式保存那一次删除，行会在下次
读取时重新出现。破坏性操作「看起来删掉了其实没删」是最坏的结果，所以删除现在**先写盘再报
成功**。

### 测试

- 新增：没有全局保存按钮、`完成` 在编辑器里、删除立即写通
- 改写：原来点「保存」的 12 处用例改为点「完成」

全套 161 项。
## 0.12.0

### 新增：「刷新模型」按钮

默认仍然是**重启生效**——模型列表只在你编辑上游勾选时才变，而那是低频的主动操作；为检测
它而定时拉 `/v3/config` 是长期成本换一个你已经知道的变化。

但重启确实麻烦，所以加了一个手动按钮：

- 位置：顶部工具栏，「重新读取」右边
- 作用：让**每条已挂载的 lane** 重新读上游名册，并按保存的勾选重新投影
- 反馈：逐条报告结果——刷新三条 lane 可能两条成功一条失败，一句「刷新失败」会藏起是哪条
- 结果提示会写明「已刷新 N 个模型」

`POST /plugins/dsh-connect-workbuddy-lanes/models/refresh`（可选 `?region=` 限定区域）。
用 POST 而不是 GET，因为它会触发一次上游读取——和保存路由同一个理由。

### 新增：每条 lane 显示自己生效的模型

摘要卡里多一个可折叠的「模型（N）」：列出这条 lane **实际对外提供的**模型名与积分倍率
（免费标成 `x0（免费）`）。

这一条直接回应之前的困惑——lane 和上游插件的列表曾经不一致，而从界面上无法判断谁对。
现在 lane 自己的答案就写在它下面，与模型选择器里看到的必然一致（同一个 catalog）。

### 测试

新增 `model-refresh` 5 项：逐 lane 报告、region 参数透传、单条失败不掩盖其他条、GET 被拒
（因为会花钱）、跨源被拒。全套 160 项。
## 0.11.0

### 修复：lane 暴露了原插件没有勾选的模型

截图里 lane 分组列出了 Hy3 / GLM-5v-Turbo / GLM-5.3，而原插件的卡片里这些都没勾。

原因：lane 的 `WorkBuddyCatalog` 一直停在**静态兜底名册**上，也就是网关发布的全部模型。
原插件的勾选（`regions.<region>.enabledModelIds`）从来没有被应用过，所以两边对「这个账号有
哪些模型」给出了不同答案——而且从 lane 选一个被关掉的模型，会真的按它计费。

修法：复用原插件自己的两步——

1. `client.fetchModels(credential, undefined, enabledModelIds)` 取名册
2. `deriveCatalog(roster, new Set(enabledModelIds), contextBudgets)` 投影

`deriveCatalog` 是**原插件卡片用的同一个函数**，所以两边的规则天然一致，包括「空选择 = 用
内置默认规则」这条语义（不是「什么都不给」）。

本机实测：

```
原插件勾选 (5): hy4flash-free, deepseek-v4.1-flash, glm-5.4, glm-5.3-flash, minimax-m3.1-flash
lane 暴露  (5): hy4flash-free, deepseek-v4.1-flash, glm-5.4, glm-5.3-flash, minimax-m3.1-flash
多出来的: （无）
```

上下文预算（`contextBudgets`）也一并继承，这样 lane 里每个模型的窗口与上游一致。

### 顺带

- 名册读取失败时退回静态兜底并记一条 warn——与原插件同一种降级，不会让 lane 起不来。
- 名册只在**构建 lane 时**取一次，不在请求路径上。

### 测试

新增 `model-selection` 2 项：lane 暴露的模型必须精确等于上游勾选集（不允许有多余项）、
空勾选时不能把目录清空。全套 155 项。
## 0.10.0

### 布局重构：lane 默认折叠为摘要卡，点「编辑」才展开

之前每条 lane 都把输入框、下拉、勾选框、↑↓ 全部铺开。两条 lane 就把一屏填满，而想确认
「这条 lane 现在是什么」还得读完整张表单。

现在：

- **摘要态**：一条 lane 一行 —— 显示名称、模式徽标、`id · provider`，加上一句
  「N 个账号参与；现在会用：X」。右侧是「编辑」「删除」。
- **编辑态**：点「编辑」后展开，名称、模式、pinned、账号表、↑↓ 都在这时出现，右上角是
  「完成」「删除」。
- **只允许同时编辑一条**：草稿是共享的，同时开两条会静默丢弃前一条未保存的改动。
- **新建后自动进入编辑**：刚建的 lane 没有账号，留成摘要只会显示「还没有选择账号」而没有
  可操作的东西。

### 移除：lane id 不再可编辑

id 是 lane 的稳定标识，provider 路由由它派生（`workbuddy-<id>`）。允许改名会静默让所有
指向该 provider 的引用失联——会话里的模型选择、定时任务的 provider 字段——而界面上不会
有任何东西说明「是改名导致的」。

所以 id 以只读形式展示（`id lane-1 · workbuddy-lane-1`），**改名属于删除重建**，不是编辑。
真正该改的显示名称仍然可编辑，并且改名不影响已有引用。

### 测试

`client-edit` 重写为围绕「摘要 → 编辑」的交互：新增 `openFirstEditor` helper，所有触控件的
用例先点「编辑」。新增/改写覆盖：id 不可编辑而显示名称可编辑、摘要卡上有编辑与删除、
新建后进入编辑。全套 153 项。
## 0.9.1

### 修复：lane 名称改了保存不生效

界面上只有一个输入框，它绑定的是 **`id`**——lane 的稳定标识，而不是显示名称。显示名称
（`label`，模型选择器里那一组叫什么）**根本没有编辑控件**，只会在 id 变化时按
`WorkBuddy · <id>` 派生。所以你写进去的“名字”其实改的是标识符，要么被下次派生覆盖，
要么和你要的显示名不是一回事。

现在拆成两个字段：

| 字段 | 作用 | 是否跟随 id |
|---|---|---|
| **lane id** | 稳定标识，provider 名是 `workbuddy-<id>` | — |
| **显示名称** | 模型选择器里的分组名 | 只在它还是默认派生值时跟随 |

「跟随」这条有实际作用：全新 lane 的显示名是默认的 `WorkBuddy · lane-1`，此时把 id 改成
`primary`，显示名会一起变成 `WorkBuddy · primary`——否则每次改名都会留下一个写着旧名字的
标签。而一旦你手工填过显示名，改名就**不再**覆盖它。

### 测试

新增 3 项：

- 显示名称有独立输入框，输入后保存的是这个值
- 先自定义名称、再改 id：**自定义名称必须保留**，id 与 provider 各自更新
- 名称仍是默认值时改 id：名称跟着变

全套 156 项。
## 0.9.0

### 修复：宿主有 lane，编辑器却说「还没有配置任何 lane」

状态行写着「已注册 1 条 lane」、下面的排序表也画着 lane-1，可上面的编辑器显示空状态。
**同一屏的两半在讲不同的事。**

原因：编辑器的草稿**只**从 settings scope 取，而 scope 在浏览器侧不一定能解析到
（namespace 是宿主派生的 loader id，`forms.get()` 未必认得那两个硬编码的候选名）。

三处一起改：

1. **草稿改为「scope 优先，host 兜底」**：scope 拿不到时，用 `/status` 里宿主自己的
   lane 列表回填。宿主说有哪些 lane，编辑器就编辑哪些。
2. **`describe()` 补全可编辑字段**：之前只返回运行时的 `ranked`，没有 `order` /
   `label` / `enabled`，草稿回填了也没有东西可编辑。现在把保存的那份配置一并返回。
3. **`scopeOf()` 改为枚举匹配**：不再赌两个写死的名字，而是列出 forms 服务实际提供的
   namespace，挑出属于本插件的那个（且**不会**误选原插件的 `workbuddy`）。

### 修复：编辑控件被错误地判定为不可用

`editable` 之前是 `scope !== undefined`，于是 scope 解析不到时整块编辑 UI 消失、状态行还
写着「卡片为只读」。但**主写入路径是宿主端点 `/save`，与 scope 无关**。现在控件始终显示，
保存失败时如实报原因，而不是提前猜「你不能编辑」。

### 新增：卡片标题

设置区的每个分页都长一样，一进来只有一行状态、没有标题，读起来像页面没加载完。

- 标题：**WorkBuddy 账号通道**
- 副标题：每条通道是一个独立的模型分组，有自己的账号顺序；同一批账号可以出现在多条通道里。

### 测试

新增 3 项：宿主有 lane 但 scope 不可用时编辑器仍然出现且不显示空状态、标题与副标题存在、
`describe()` 必须包含 `id/provider/label/region/mode/enabled/order`。全套 153 项。
## 0.8.1

### 修复：lane 名称输入框打一个字就失去焦点

**原因**：lane 编辑器的 React `key` 用的是 `lane.id`，而 id 正是这个组件里可编辑的字段。
改一个字符 → key 变了 → React 认为这是一张新卡片 → 卸载旧的、挂载新的 → 用户正在输入的
`<input>` 被销毁，焦点回落到 body。表现就是「只能打一个字」。

**修法**：key 改用**位置**（`lane-at-0`、`lane-at-1`）。位置在一次编辑过程中是稳定的——
只有增删 lane 时才会变，而那时本来就该重建。

### 附带修掉的两处（都在测试里）

- `adopt-entry` 里有个用例的 URL 写成了 `/save`，缺少 `/plugins/dsh-connect-workbuddy-lanes`
  前缀，路由匹配不上、Promise 永不 resolve，整个文件挂住。
- 同一文件里两次 `mount()` 但只 dispose 一次，留下一个监听 socket。现在统一在 `after`
  钩子里 `releaseAllMounts()`。

### 测试

新增 2 项直接钉住这次的 bug：

- 在 id 输入框里打一个字后，**输入框仍然存在且值已更新**（焦点丢失在测试里表现为节点被替换）
- 编辑器的 key 里**不包含 lane id**

做了变异验证：把 key 改回 `lane.id`，第二项变红。

全套 150 项。
## 0.8.0

### 新增：首次运行时自己创建配置项，不再要求手工改 YAML

**这是「能看见但保存不了」的最后一环。**

插件只通过自己的 `cordis.patch.yml` 做 insert 挂载，profile 里没有对应的 `config` 块。
宿主因此不为它建立设置表单，`settings.describe()` 里也就没有它 —— 而卡片写入正是靠那个
服务。之前只能告诉用户「去文件里加 5 行」，而那个目录在只读挂载下改不了，等于死路。

关键发现：`configEditor.edit()` **本来就能新增缺失的配置行**
（`dsh-config-editor/lib/index.js` 里的 `else if (index < 0) document.add(...)`）。
所以现在：

1. **启动时**先查 `settings.describe()` 里有没有本插件；没有就用 `configEditor.edit()`
   把 `- id: dsh-connect-workbuddy-lanes` + `config: { lanes: [...] }` 补上；
2. **保存时**如果仍然找不到 ns，同样先补再写，这样即使启动那次被拒也不会卡死；
3. 两种情况都失败时，才回退到「贴这段 YAML」的提示，并附上失败原因。

### 为什么这件事可以无人值守地做

它只增加**本插件自己那一行**，内容就是插件刚被挂载时的 `lanes`。不碰任何其他行、任何
上游设置、任何凭据。写入失败（profile 被 home patch 覆盖、安装只读）也只是记一条 warn，
卡片仍然可用，保存时会给出可粘贴的 YAML —— 用户不会比之前更糟。

而且它在 `publish()` **之后**执行：连 provider 都没注册成功的插件，不会去改用户的 profile。

### 测试

新增 `adopt-entry` 5 项：首次运行创建自己那行、已存在时不重写、只写 `lanes`、
被拒时是 warning 而非挂载失败、宿主没有 configEditor 也不崩。全套 146 项。
## 0.7.5

### 修复：积分列显示成 `[object Object]`

宿主返回的 `credits` 是一个**对象**（`{ total, expiringSoon?, nearestExpiryMs? }`），
而卡片把它当数字直接渲染了。React 于是打印出对象的 `toString()`，一整列都是
`[object Object]`。

这个错误之所以能漏过去：宿主半边和卡片半边各自都对，只是**对数据形状的理解不一致**，
而跨这个边界没有任何类型检查。

现在按 `.total` 取值并格式化；`total` 不是有限数字时显示 `—` 并注明「余额响应里没有总额」
—— 不能把它当成 0，因为 0 意味着「这个账号付不起」，比「没读到」强得多。

### 余额偏低/耗尽有视觉提示

- 0 及以下标红，悬停说明「余额为 0，付费模型将不可用」
- 低于 100 标黄，悬停说明「余额偏低」
- 有临期积分时，悬停里附带「其中 N 即将到期」

### 测试

`client-edit` 新增 3 项，其中一条专门断言渲染文本里**不出现** `[object Object]`：

- 对象形状的 credits 必须被格式化成数字
- 低余额仍显示数字
- 读不到余额时显示 `—` 而不是编造一个 0

全套 141 项。
## 0.7.4

### 修复：`/accounts` 不带积分，编辑器的积分列只能空着

编辑器的账号表是从 `/accounts` 建的，而积分只由 `/status` 的排行提供。两个接口各取各的，
于是 `/status` 的测量一旦出问题，表格里每一格都是 `—`，而账号列表本身完全正常 ——
一个看起来像「功能没做」的空白，实际是两个数据源各说各话。

现在 `/accounts` 自己就把积分读好并带上：

- 每个账号的余额（`credits.total` / `expiringSoon` / `nearestExpiryMs`）
- 上次探测结论（`probe.outcome`）
- 读失败时的原因（`creditError`）

客户端优先用这份数据，`/status` 只负责补 `excludedBy`（权威的可用性判定），且**永远不会
用 `undefined` 覆盖已有的积分**。

代价是打开面板时每账号一次余额调用 —— 和「请求路径一次上游调用都不发」并不冲突，因为
这只在人工打开卡片时发生。

### 诊断更具体

积分全部读不到时，卡片直接列出**每个账号**失败的原因（取不到凭据 / 余额响应没有总额 /
请求异常），不再只有一句「暂时读不到」。悬停 `—` 也能看到同一个原因。

### 测试

138 项无变化（本次是数据来源的调整）。
## 0.7.3

### 修复：整条路由链从未注册，卡片读不到自己的数据

**这是「积分和状态全空」「/status 打不开」的真正根因。**

插件只声明了 `inject = ["llm"]`，但代码里读的是 `ctx.webServer` 与 `ctx.get("settings")`。
Cordis 对服务是**按声明门控**的：没声明就拿到 `undefined`，而不是抛错。于是路由注册那段
被静默跳过，`/status`、`/accounts`、`/save` 三条全部不存在。

三个症状因此是同一个原因：

| 症状 | 实际发生了什么 |
|---|---|
| `/status` 打不开 | 路由不存在 |
| 积分与状态全空 | 卡片从没拿到数据，不是数据没算出来 |
| 保存失败「没有 settings entry」 | 写路由也不存在，客户端的 `fetch` 落到 404 |

上游插件声明的是 `inject = ["llm", "settings"]`，它用 `ctx.webServer` 能工作是因为宿主
已把 `webServer` 提供给已激活的插件；本插件此前连 `settings` 都没声明，服务访问全部落空。

现在声明：`["llm", "settings", "webServer"]`。

> **教训**：`ctx.xxx` 为 `undefined` 这件事，在 Cordis 里不是错误，是**配置**。任何
> 「功能不生效但不报错」的现象，先看 inject 声明。

### 仍然需要你手工加一次配置块

`bundles` 里有本插件，但 profile 的 `cordis.patch.yml` 里没有对应的 `config` 条目，
所以宿主没有为它建立可配置 namespace —— 这是保存失败的最后一道门：

```yaml
- id: dsh-connect-workbuddy-lanes
  name: dsh-connect-workbuddy-lanes
  config:
    lanes: []
```

加完重启，卡片里就能新建/删除/排序/保存。

### 测试

新增 `inject` 3 项：每个被读取的服务都必须在 `inject` 里声明、`inject` 是字符串数组、
用带 `webServer` 的 ctx 挂载后三条路由都真的注册了。全套 138 项。
## 0.7.2

### 新增：读不到积分时把原因显示出来

0.7.1 修好了两个确定的原因（探测文件名少个点、测量快照从没被填），本机实测已经能拿到
真实数据（`measured: 4`，四行积分齐全）。但如果在你的宿主里仍然空白，说明还有第三个
原因，而**「静默失败」和「账号真的没余额」在界面上长得一模一样**。

所以现在：当所有行的积分都为空时，卡片会直接显示诊断信息 ——

- 读到积分的账号数
- 探测文件的实际路径与读到的条数
- 测量过程抛出的异常原文

这三条足以区分「路径不对」「上游拒绝」「凭据取不到」三种情况。

### 顺带

测量失败的每一处都单独记日志，不再统一吞掉：取不到凭据、余额读到但没有 `total`、
请求抛错，三种情况各有各的提示。企业网关或权限不足时余额接口可能返回一个没有总额的
响应，这种情况以前会静默显示成 `—`。

### 测试

135 项无变化（本次是诊断能力，不改数据路径）。
## 0.7.1

### 修复：积分与状态永远是「— / 未检测」

两个独立原因，都在同一条链上。

**1. 探测文件名少了开头那个点。** 上游写的是 `.workbuddy-pool.<region>.json`
（`POOL_STORE_PREFIX = ".workbuddy-pool"`），我拼成了 `workbuddy-pool.<region>.json`，
读文件永远 ENOENT。「什么都没测到」于是被渲染成每一行都是「未检测」——一个看起来
像「功能没做完」的空白，实际是一次路径拼错。

**2. 测量快照从来没被填过。** `memberCache` 只有 `seed()` 会写，而没有任何地方调过
`seed()`。所以即使文件找对了，积分列也还是空的。

现在 `describe()` 会先做一次真实测量：读本机账号 → 逐个取积分（`client.fetchCredits`）
→ 读平台的探测结论 → 再拿去排序。**只在打开面板时付这个代价**，请求路径仍然一次
上游调用都不发（翻一页对话变成 N 次调用是不能接受的）。

### 修复：状态列会与排序结果自相矛盾

`excludedBy` 才是权威判定——它是 rankPool 实际用过的结论。之前的实现直接显示
`probe.outcome`，于是冷却期已过、池子正在用的账号会被标成「连不上上游」，与紧挨着的
排序表直接打架。

现在：状态列读 `excludedBy`；上次结果降级为鼠标悬停时的提示，并注明这是历史。

### 修复：保存失败时给出可执行的提示

`settings.describe()` 里没有本插件的 ns 时，原来只回一句「找不到 namespace」。真实原因
通常是：bundle 只通过自己的 `cordis.patch.yml` 做了 insert，**profile 里没有对应的 config
块**，宿主因此没有为它建立可配置条目。

现在错误里直接给出一段可以粘贴的 YAML，并附上宿主当前认识的 ns 列表，便于对照。

> 这是本插件唯一需要手工配置的一步：第一次安装要在 profile 的 `cordis.patch.yml` 里加
> `- id: dsh-connect-workbuddy-lanes` + `config: { lanes: [] }`，之后所有改动都能在卡片里完成。

### 测试

新增 `lane-measure` 6 项：文件必须用带点的名字、缺文件/坏 JSON/未知版本都读成「没测过」、
坏条目逐条丢弃、region 参与文件名。全套 135 项。
## 0.7.0

### 修复：保存失败「宿主拒绝写入（值未落盘）」

原来只走 `scope.set(field, value)`。而它发的是**浏览器镜像拼出来的整个字段**，宿主
收到什么就存什么 —— 镜像一旦过期，写进去的就是替换而不是合并。原插件为此专门加了
自己的 `/__save` 端点，让合并在**权威值旁边**发生。

现在补上同一条路：

- 新增 `POST /plugins/dsh-connect-workbuddy-lanes/save`
- 客户端**先走端点**，端点成功就不再碰 `scope.set`；端点不可用才退回 `scope.set`
- 两条路都失败时，把宿主给的真实原因显示出来，而不是只说「拒绝写入」

端点本身只写 `lanes` 一个字段，且写前先做一次归一化，所以落盘的形态与重启后读到的一致。
它也要求 `Content-Type: application/json` —— 跨站表单发不出这个类型，这是写入面的边界。

顺带修掉 namespace 匹配：原来按常量 `workbuddy-lanes` 精确匹配，而实际的 ns 是宿主
按挂载方式派生的，可能不同。改成包含匹配（并排除原插件的 ns）。

### 新增：选账号时就能看到积分与状态

账号表加了 **积分** 与 **状态** 两列，数据来自宿主用原插件 rankPool 算出的排行：

- 积分：耗尽标红、低于 100 标黄；从未测过显示 `—`（不编造 0）
- 状态：可用 / 被限流（冷却中）/ 积分耗尽 / 登录已失效 / 被上游限制 / 连不上上游 ……
  鼠标悬停可看上游原文

积分是按账号测的，与 lane 无关，所以多条 lane 共用同一份读数。

### 新增：换号对 token 消耗的影响

卡片顶部「三种模式的区别」里增加一节，把实测结论写出来：

- **部分模型的前缀缓存按账号隔离**：deepseek-v4.1-flash 实测 A 号命中 97.4% →
  换到 B 号首次 0.0% → 换回 A 号 97.3%，每次换号按原价重读整段历史
- **也有模型跨号共享**：glm-5.2 换号后首次请求照样命中 4096

由此给出取舍：`priority` 只在当前号不可用时才换，代价最低；`round-robin` 每个请求
都可能换号，在按账号隔离的模型上会让缓存反复失效，适合短对话或明确要分摊积分时；
`manual` 完全不换，长对话与定时任务最省。

并点明：被限流导致的换号是**不得不付**的代价，为分摊而主动换号是**选择要付**的代价。

### 测试

新增 `save-route` 9 项（只写 lanes、非 JSON 拒绝、跨源拒绝、GET 拒绝、坏 body 拒绝、
lanes 非数组拒绝、写入被拒时透出原因、读路由不受影响、来源校验）。
`client-edit` 增 5 项（端点优先于 scope、端点 body 不含 ranked/wouldServe/serving、
积分与状态可见、被排除账号标出原因、token 说明含实测数据）。

全套 129 项。
## 0.6.2

### 文档与界面：把三种模式讲清楚（含一处必须纠正的表述）

**原插件没有轮转。** 追问「设置里轮转的逻辑是不是和原插件一样」时查了代码：原插件唯一
的选号逻辑是 `applyPoolSelection` 里的「取排序第一个可用账号」，`grep round.robin` 在
整个 `lib/index.js` 里是 0 处；它的 3.2.0 还**主动删掉**过「按积分自动轮换」，理由是
轮换（持久改选）与换号（按请求借用）并存会让「现在谁在计费」无法回答。

所以：

| mode | 来源 |
|---|---|
| `priority` | 表达的就是原插件的行为 |
| `manual` | 原插件「关闭账号池后手动选号」的等价物 |
| `round-robin` | **本插件新增**，原插件没有 |

之前的 README 写「priority = 等价原插件的池行为」是对的，但整张表没有点明轮转是新增的，
容易让人以为三者都是原插件能力。现在明确写出。

### 界面

卡片顶部新增可展开的「三种模式的区别」，含两条共享规则：

1. 排序由原插件 `rankPool` 计算：可用性 → 临期积分 → 你排的顺序 → 余额 → 凭据有效期
2. 被判定不可用的账号，**任何模式下都不会被使用**

每条 lane 的模式说明也改写成两句：谁先上、失败怎么办。

### 测试

`client-edit` 新增 3 项：三种模式标签都在界面上、界面明确写着「原插件没有轮转」、
共享的可用性规则与 `rankPool` 出现在文案里。全套 115 项。
## 0.6.1

### 修复：点 ↑↓ 只改了数字，行没动

真实 bug。账号表原来按**本机账号列表**的固定顺序渲染，`move()` 改的只是 `draft.order`
里的位置，于是「顺序」列的编号变了、行的位置没变 —— 看上去就是按钮没反应。

现在表格按**lane 自己的 order** 渲染：参与这条 lane 的账号按 order 排在前，未参与的
账号排在后面并置灰。所以点 ↑↓ 时行会真的上下移动，眼睛看到的顺序就是保存后的顺序。

顺带修正了两处相关行为：
- 未参与的账号不再显示为「顺序 —」挤在中间，而是统一落到表格下方
- 末行的 ↓ 与首行的 ↑ 正确禁用（之前用的是整份 roster 的长度，边界判断会差一位）

### 布局调整

按使用顺序重排：

- **顶部**：新建 lane ／ 重新读取
- 中间：lane 编辑器
- **每条 lane 底部**：删除这条 lane
- **全部编辑器之后**：保存（主按钮）

保存从顶部移到底部是有意的：主操作放在它作用的表单**上方**，容易在还没改任何东西时
就被按下；表单变长之后，它也会滚出视野。

### 测试

`client-edit` 从 9 项扩到 13 项，新增四项直接钉住这次的 bug：

- 点 ↓ 后**渲染出来的行顺序**必须交换（断言的是 DOM 顺序，不是 order 数组）
- 点 ↑ 后能换回去
- 未参与账号渲染在已参与账号之后
- 新建按钮在保存之上、删除在保存之上

全套 112 项。
## 0.6.0

### 修复：空配置下卡片看不到账号，也没有新建入口

截图里的两个现象，根因各一个：

**1. 「本机 0 个账号」**

`services`（store / catalog / client）原来只为「已有 lane 提到的区域」创建。而空配置
没有任何 lane，于是没有 service，`/accounts` 只能返回空数组 —— 恰好把用户创建第一条
lane 所需要的账号藏了起来。

现在为 `cn` 与 `global` 两个区域都创建 service。创建 store/catalog/client 很便宜且
不占端口，只有 build lane 才会开监听。

**2. 「没有地方做设置」**

空状态只提示「去改 cordis.patch.yml」，对一个刚装好插件的人来说是死路 —— 第一条 lane
是数据，不是一次配置文件编辑。

现在卡片提供完整的增删改：

- **新建 lane**：自动生成 `lane-N` / `workbuddy-lane-N`，默认 region=cn、mode=priority
- **删除 lane**：从配置里移除，不影响账号与凭据
- **编辑 lane id**：provider 名跟随 `workbuddy-<id>`
- 勾选账号、↑↓ 调序、切 mode、选 pinned、保存

### 测试

`client-edit` 从 6 项扩到 9 项，新增：空配置能建出第一条 lane（断言 id/provider/region/
mode/order/enabled 全部落地）、删除后写出空列表、id 可改且 provider 跟随。

另加一条实现层验证：空 `lanes` 配置下 `/accounts?region=cn` 返回真实账号
（此前返回 0）。全套 108 项。
## 0.5.0

### 修复：没有导出 `Config` schema，宿主因此不提供可编辑表单

这是「看不到设置入口 / 改了没反应」的根因。

卡片不自己存数据，它通过宿主的 `configForms` 服务写。而那个服务**只为声明了
schema 的插件**提供 namespace：插件没导出 `Config`，namespace 就是不可见的，
`forms.get(ns)` 返回 `undefined`，卡片只能静默降级成只读。

现在导出 `Config`（schemastery，和原插件同一套）：

```js
export const Config = z.object({
  lanes: z.array(laneSchema).default([]).description(...).volatile(),
});
```

**为什么 `lanes` 必须 `.volatile()`**：DSH 只允许热改 volatile 路径
（`isVolatilePath`，dsh-settings）。非 volatile 字段会接受写入但要求重启，表现
就是"点了保存什么都没变"。

**为什么内部字段不能再标 volatile**：`validateVolatileSchema` 会抛
「volatile fields require a fixed object path without an enclosing volatile
field」—— 嵌套 volatile 会让整个 schema 失效，宿主照样不提供表单。

### 验证方式

测试里**照抄了宿主的 `volatileForm` 算法**（dsh-settings/lib/index.js:122）并断言它对
本 schema 返回 `{ lanes: <array> }`。这个函数返回 `undefined` 就意味着"没有任何可
编辑字段"，所以它是最接近"宿主会不会给我表单"的可离线断言。

新增 `test/config-schema.test.js` 6 项：导出存在、只有 `lanes` 一个字段、
`lanes` 是 volatile、`volatileForm` 能投影出可编辑数组、lane 对象声明了卡片会写的
全部 8 个字段、内部字段没有重复标 volatile。

全套 105 项，真实上游环境 0 跳过 EXIT=0。
## 0.4.0

### 新增：卡片可编辑（每条 lane 的账号参与、顺序、mode、pinned）

之前卡片是只读的，看不出「怎么改」。现在每个 lane 是一块编辑器：

- **勾选**要参与这条 lane 的账号（没勾的不参与）
- **↑ / ↓** 调整顺序
- **下拉**切换 mode（priority / round-robin / manual）
- manual 模式下再选一个 **pinned** 账号
- 底部 **保存**，保存后自动重读，下方「实际排序」立刻反映新配置

排序表仍然是**只读**的，因为它是宿主用原插件 `rankPool` 算出来的 —— 你能改的是
「输入」（order / mode / pinned），看到的是「输出」。这样界面上显示的永远是真正会
计费的顺序。

### 写入范围

只写本插件自己的 `lanes` 字段。vault、原插件设置、probe 文件一律不碰。保存时
**只发本卡片拥有的字段**（id / provider / label / region / mode / order / pinned /
enabled），不会把宿主算出的 `ranked` / `wouldServe` / `serving` 回写进配置。

### 配置服务是探测而不是注入

`configForms` 通过 `ctx.get()` 探测，不放进 `inject`。放进 `inject` 的话，任何不提供
该服务的宿主都会让整个客户端模块加载失败，卡片直接消失；探测则让它降级成只读，
并显示「当前宿主未提供配置服务，卡片为只读」。

### 测试

新增 `test/client-edit.test.js` 6 项，用带真实 hook 状态的 React 替身渲染卡片并模拟
操作：

- 勾选框数量与勾选态对应本地账号
- 取消勾选后保存，写出的 order 里该账号确实消失
- 改 mode 后保存，mode 变了而 order 保留
- 写出的 payload 不含 `ranked` / `wouldServe` / `serving`
- 保存成功后出现「✓ 已保存」并重读
- 宿主拒绝写入（`set` 返回 false）时显示「保存失败：宿主拒绝写入」

全套 99 项，真实上游环境 0 跳过 EXIT=0。
## 0.3.1

### 修复：客户端模块没有通过 `__ModuleLoader__.load` 注册

报错原文：

```
client-modules: could not load "dsh-connect-workbuddy-lanes":
plugins/??dsh-connect-workbuddy-lanes/client.js: loaded without registering
"dsh-connect-workbuddy-lanes" via _ModuleLoader_.load
```

**根因**：宿主不把 `lib/client/index.js` 当 ES 模块执行。它把文件当浏览器脚本取回，
然后要求脚本**同步调用** `window.__ModuleLoader__.load({ id, factory })`。我写的是普通
ESM（`export const name` / `export function apply`），模块加载完成但从不注册，于是
卡片永远不出现。

**修法**：改成宿主期望的形状 —— 外层是 `window.__ModuleLoader__.load({ id, factory })`，
factory 内部是 CommonJS 风格（`module.exports` 承载插件表，`require("react")` 拿 React），
结束时 `return module.exports`。

现在请求的模块只有 `react` 一个 —— 多要任何一个宿主没有的模块，加载期就会失败，
结果同样是「卡片不出现」。

### 测试

新增 `test/client-loader.test.js` 5 项。用 Node 的 `vm` 按**浏览器脚本**求值，
桩掉 `window.__ModuleLoader__`，断言：只调用一次 load、id 正确、factory 返回的插件表
含 name/inject/apply、只 require 了 react、apply 能注册 `settings.section`、
slots 缺失时返回 no-op disposer 而不是抛。

做过变异验证：把客户端换回 ESM 写法，5 项全红。

全套 91 项。
## 0.3.0

### 新增设置界面

之前只有 provider 和只读 HTTP 路由，**没有卡片** —— 装上后在「设置」里找不到任何东西。
现在注册了一个 `settings.section`：

- 位置：设置 → 插件 → **WorkBuddy Lanes**（order 36，排在原插件 35 之后）
- 内容：每条 lane 的 mode、**原插件 rankPool 算出的实时排序**、每个账号的积分与
  不可用原因、以及"这条 lane 现在会用谁"
- 只读：卡片不改任何配置，不碰 vault / 原插件设置 / probe 文件

卡片是**薄客户端**：排序由宿主用原插件的 `rankPool` 算好，浏览器只渲染。这样屏幕上
看到的顺序就是真正会计费的顺序，不会出现"界面一套、实际一套"。

### 修复：路由从未注册成功

两处错误：

1. 服务是 **`ctx.webServer`**（有 `register` 方法），不是 `ctx.get("webserver").route()`。
   我原来写的那个调用永远走不到，`disposeRoutes` 一直是 undefined，卡片拿不到任何数据。
2. 路由按 `{ kind: "exact", path }` 逐条注册（与原插件一致），不是一个 `prefix` 条目。

现在两种服务名都尝试，注册不到时打一条 warn 说明"卡片会显示连接错误，但 provider 不受影响"。

### 修复：回环校验过严，反向代理下卡片全 403

原插件的 `issue #261` 记录过同一个坑：宿主 web server 可能绑定到局域网地址或被反代，
此时 socket 落在 127.0.0.1 而浏览器访问的是公网 authority，严格的 loopback 判断会让
**每一次卡片请求都 403**。

现在的规则收窄但诚实：
- 拒绝 Host 为空的、`0.0.0.0`、`::`（任何真实部署都不会用）
- 拒绝 Origin 指向其他 authority 的请求（浏览器跨源读必带 Origin）
- 接受同源的局域网部署，并容忍代理把 `localhost` 改写成 `127.0.0.1`

**这不是认证**，代码注释里写明了：本机任何进程都能伪造这两个头。对一个只读接口，
这是下限，不是替代品。

### 测试

86 项（新增 3 项路由策略）。`routes.test.js` 现在覆盖：跨源拒绝、局域网同源放行、
通配地址拒绝、代理改写 localhost→127.0.0.1 放行。
## 0.2.3

### 修复（真正的根因）：`apply` 返回对象被 Cordis 当成 effect

0.2.2 只改了 `ctx.effect` 的用法，但报错依旧 —— 因为根因不在那里。

Cordis 会把插件 **`apply` 的返回值**当作 effect 校验
（`cordis/lib/index.js:455-462`）：

```js
const effect = runner.execute.call(this);
if (typeof effect === "function") return runner.collect(effect);
else if (isNullable(effect)) {}
else if (isObject(effect) && "then" in effect) return effect.then(safeCollect);
```

其中 `isNullable` 是 `value === null || value === undefined`
（`@deepseek-ai/cosmokit`）。`apply` 是 async，结果必然是 Promise，于是走
`"then"` 分支，把**resolve 出来的值**交给 `safeCollect` —— 而它只接受函数或
null/undefined。我们返回的是 API 对象，于是抛 `Invalid effect`。

**这就是为什么报错看着和插件做的事无关**：插件其实已经挂载成功了，错在挂载
之后返回值的校验。

**修法**：
- `apply(ctx, cfg)` 只负责启动，**不返回任何东西**；
- 需要 API 的调用方（测试、脚本）改用新的 `mount(ctx, cfg)`，它返回完整 API；
- `apply` 兜住 `mount` 的一切异常，只记日志——一个从 `apply` 抛出的错误会让整个
  fiber 失败，用户连设置卡片都看不到，而那正是唯一能看到原因的地方。

### 0.2.2 的修复同样保留

`ctx.effect` 返回 async 函数也是真 bug（释放期才炸），只是不是这次的根因。
两层都修了。

### 测试

新增 `test/invalid-effect.test.js` 5 项，直接复刻运行时的 `safeCollect` 与
`isNullable`，断言 **`apply` 的 resolve 值必须是 undefined**。这条断言在旧代码上
必红 —— 它会打印实际resolve 出的类型。

真实 cordis 下 `plugin.apply()` 实测返回 `undefined`，注册输出
`adapter:workbuddy-pool` / `dir:workbuddy-pool`。全套 83 项。
## 0.2.2

### 修复：`TypeError: Invalid effect` 导致启用失败

报错原文：

```
启用失败：dsh: warning: 1 entry did not activate dsh-connect-workbuddy-lanes
(dsh-connect-workbuddy-lanes): TypeError: Invalid effect
```

**根因**：`ctx.effect(() => dispose, label)` 里的 `dispose` 是 `async` 函数。
Cordis 的契约是回调**返回清理函数本身**（`cordis/lib/index.js`：`if (typeof
effect === "function") runner.collect(effect)`），但它在释放时会**调用**那个
被收集的函数、把返回值当作 disposable。于是拿到的是 Promise，而 Promise 不可调用，
`safeCollect` 抛 `Invalid effect`。

这个 bug 的隐蔽之处：`typeof asyncFn === "function"` 成立，所以注册阶段一切正常，
只在 fiber 释放时才炸 —— 而释放发生在启用流程里，所以表现为「启用失败」。

**修法**：外层箭头返回一个**同步**清理函数，内部 fire-and-forget 启动异步拆卸：

```js
ctx.effect?.(() => () => { dispose().catch(() => {}); }, label);
```

### 测试

新增 `test/cordis-effect.test.js` 3 项，用**忠实复刻 Cordis 契约**的替身
（回调返回值必须是 callable / iterable / thenable / null；是函数时还要在释放期
调用它并检查返回值可调用）。

做过变异验证：把代码回退成 `() => dispose`，3 项全红。另外用**真实**的
`@deepseek-ai/cordis` `Context.effect` 跑了一遍 `apply()` + `dispose()`，
无 `Invalid effect`。

全套 78 项。

## 0.2.1

### 修复：空配置导致整个 bundle 启用失败

报错原文：

```
启用失败：dsh: warning: 1 entry did not activate dsh-connect-workbuddy-lanes
(dsh-connect-workbuddy-lanes): LlmError: a configurable-provider registration
must declare at least one provider
```

**根因**：`publish()` 在没有 lane 时调用 `registerConfigurableProviders([])`，
而宿主明确拒绝空注册（`dsh-llm/lib/index.js:1984` throws `INVALID_DIRECTORY`），
异常发生在 fiber 内，整个插件因此无法激活。首次安装的配置是空的，所以第一次
启用就必然踩中。

**修法**：没有 lane 时不注册任何东西，只给一条 info 说明怎么启用。宿主那边
「没有 configurable provider」本身就是「没有 provider」，而更早的注册已经由
disposer 撤掉，不需要再拿空数组去覆盖。

### 修复：dispose 未暴露，shim 端口无人关闭

`apply()` 返回的对象原先没有 `dispose`。宿主卸载时会走 fiber effect 清理，
但直接调用 `apply()` 的调用方（测试、脚本）没有任何办法停掉 shim，进程永不退出
——测试套件因此在真实上游环境下挂住。

现在把 disposer 提成具名 `dispose` 并暴露出来，幂等，重复调用安全。

### 测试

新增 `test/mount-empty.test.js` 7 项。宿主替身会**主动执行**真实的两条规则
（`registerAdapter([])` 与 `registerConfigurableProviders([])` 都抛错），
所以「空注册」这类回归无法蒙混过关。全套 75 项。

## 0.2.0

### 新增开关 `adoptModelPicker`（默认关闭）

装上本插件后模型选择器里会有两组 WorkBuddy（lane 一组、原插件一组）。
这个开关用来把原插件那组撤掉：

| 值 | 行为 |
|---|---|
| 不写 / `enabled: false` | **默认。完全不碰原插件。** |
| `enabled: true` | 把 `regions.<region>.enabled` 写成 false，原插件 `adapter.replace([])` 撤掉路由 |

只改 `regions.<region>.enabled` 一个字段；vault、探测文件、账号选择、池配置一律不动。
关掉 provider 不影响原插件的设置卡片（扫码、积分、签到照常）。

**默认关的理由**：这是改另一个插件的配置。自动执行会让手写的 `enabled: true` 被
静默覆盖；卸载后原插件仍是关的而现场无解释；lane 配错时两边都没模型、无路可退。

**可恢复**：写入前记住 `previous` 值，开关改回 false 或插件被卸载时写回去。不是
写常量 true。

**失败不拖垮启动**：写入被拒（宿主未把 regions 标为 volatile、或 revision 冲突）时
只 warn，并附可直接粘贴的 YAML；lane 照常工作。

**前置条件**：只在有 lane 注册成功时执行。上游缺失或所有 lane 被禁用时跳过并 warn，
避免「失去原插件模型却什么都没换到」。

### 测试

新增 13 项 `upstream-provider` 测试 + 4 项配置归一化测试，覆盖：绝不误认自己的
namespace、只写一个路径、值相同时不重写、分区独立、恢复写回记住的值、只读服务与
写入被拒都按名返回而不抛、粘贴片段用实际 namespace。

全套 68 项。

## 0.1.0

首个版本。把 WorkBuddy 的账号池拆成多条独立 lane。

### 核心

- **lane = 一套账号排序 + 一个独立 provider 路由。** 同一个账号集合可以有多套
  排序同时生效，各自计费，互不干扰。
- **三种 mode**：`priority`（排序第一个可用，失败往下走）、`round-robin`（按请求
  在可用账号间轮转）、`manual`（固定 pinned，不可用时报错不换号）。
- **排序完全复用原插件的 `rankPool`。** 它未导出，本插件经导出的
  `workBuddyWebStatus` 注入自己的 `deps.pool` 来调用它，因此上游的 7 条比较键
  （可用性 / 临期积分 / 手动顺序 / 临期金额 / 积分 / token 到期 / id 兜底）
  一条没复制、全部继承。
- **可用性不可绕过。** 被限流、停权、凭据失效的账号，无论排多前、无论 pin 没 pin，
  三种 mode 都不会选中它。`manual` 模式下 pin 到不可用账号返回 undefined 而不是硬上。

### 复用而非重写

以下全部来自 `dsh-connect-workbuddy`，本插件一行未写：

凭据发现与解密、vault 读写、上游传输、**11128 渠道校验四级救援阶梯**、流式与
markup 恢复、thinking 跨 provider 修复、上下文折叠、图片/视频预算、故障转移循环、
以及排序规则本身。

### 只读卡片接口

- `GET /plugins/dsh-connect-workbuddy-lanes/status`
- `GET /plugins/dsh-connect-workbuddy-lanes/accounts?region=cn`

仅接受回环 Host + 回环 Origin，`cache-control: no-store`。账号列表直接读原插件
的 store，不维护第二份副本。

### 依赖失败的处理

原插件未安装或缺导出时抛 `UpstreamUnavailableError` 并**点名缺哪个符号**，日志一条
warn，插件仍加载但不注册 provider —— 设置卡片保持可达，用户能从中得知该装什么。
单条 lane 的 shim 起不来只影响该 lane（15s 超时）。

### 测试

51 项，`node --test test/*.test.mjs`。其中 4 项是真实上游集成测试（真 vault + 真
rankPool），原插件不可解析时自动跳过；在装了原插件的环境里全部执行。

集成测试的核心断言是**正序 vs 反序的镜像**：同一批成员、只把 order 反过来，可用
账号的序列必须完全镜像 —— 证明排序确实来自传入的 order。
