# Changelog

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
