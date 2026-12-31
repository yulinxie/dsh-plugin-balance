# dsh-plugin-balance

作者：谢玉林（GitHub: <https://github.com/yulinxie>）

在 DSH（DeepSeek Harness）窗口底部显示一条细长状态栏：
**余额 · 今日消费 · 本月消费 · 今日 Token · 本月 Token · 本月均价（每百万 Token）**，数据来自宿主已登录的 DeepSeek 账户，插件不接触任何 API Key。赠金、当前模型、累计消费、各类型 Token 明细与更新时间放在悬停提示（tooltip）里。

- 服务端：`GET /dsh-plugin-balance/state` → `{ ok, wallets, bonusWallets, usage: { ok, updatedAt, stale?, currency, today, month, totalCost, model, unitPrice, breakdown } }`；沿用宿主的路由鉴权（默认要求已登录的 Peer）。
- 客户端：注册进 `shell.bottom` 底部插槽（`id: balance-pill`、`priority: -10`），每 60 秒轮询一次；悬停显示明细，窄窗口自动换行。
- 余额按账户设置页的规则格式化（两位小数、千分位、不足一分显示 `<0.01`）；赠送余额（bonusWallets）大于 0 时在 tooltip 中显示「赠金」。
- 文字标签随宿主语言切换（en / zh），配色全部使用 `--dsw-alias-*` 主题变量，浅色 / 深色主题自适应；图标为静态配色；数值可选中复制。

## 数据来源

| 数据 | 来源 |
|---|---|
| 余额 / 赠金 | 宿主的 `deepseekAccount.getBalance()`（与账户设置页同一来源） |
| 今日、本月消费 | `platform.deepseek.com/api/v0/usage/cost?month=&year=` |
| 今日、本月 Token（含输入、缓存命中、缓存未命中、输出） | `platform.deepseek.com/api/v0/usage/amount?month=&year=` |
| 累计消费 | `platform.deepseek.com/api/v0/users/get_user_summary`（`total_costs`） |
| 当前模型 | 最近活跃的主会话 `requestContext().model`，退回默认模型选择，再退回本月用量最大的模型 |
| 本月均价（每百万 Token） | 由本月该模型的 成本 ÷ Token × 1e6 计算出的有效均价（缓存命中 / 未命中 / 输出三类），不是平台挂牌目录价 |

- 用量接口是 DeepSeek 开放平台网页控制台使用的**私有接口**（不是公开 API），认证沿用宿主 `deepseekAccount.getPlatformSession()` 持有的账户令牌，只在 Host 内以 `x-dsh-auth-token` 发往账户所属 origin；令牌不会进入浏览器或路由响应，响应只包含汇总数字。平台调整该接口时只会使「用量」部分不可用，余额不受影响。
- 今日 / 本月按北京时间（UTC+8）的日桶汇总；平台统计数据可能有延迟，今日数值偏小属正常。
- 用量结果在 Host 内缓存 5 分钟，缓存键包含凭据指纹（换个账号登录不会读到上一个账号的缓存）；刷新失败时保留上一次成功结果并标记 `stale`，tooltip 会写明「更新于 HH:MM · 显示的是上次结果（刷新失败）」。未登录时隐藏；余额失败时显示「余额 暂不可用」，用量失败时显示「用量 暂不可用」，每分钟自动重试。
- 路由最多等待用量 4 秒：用量接口若卡住，先返回余额，用量在后台继续并在下一次轮询（已入缓存）出现。

## 兼容性

- 面向 DSH `0.4.0-rc.1` 及 `0.4.x`（`engines.dsh: ^0.4.0-rc.1`）。
- 变更记录：
  - 0.3.0：底栏新增今日消费、本月消费、今日/本月 Token 与本月均价（每百万 Token）；赠金、模型、累计消费与 Token 明细在 tooltip；Host 增加 `usage.mjs` 读取平台用量并做 5 分钟缓存（含凭据指纹）。
  - 0.2.0：适配 0.4.0 的 `deepseekAccount.getBalance()` 返回结构；移除已不存在的客户端依赖 `@deepseek-ai/dsh-client-runtime`；从 `shell.overlay` 顶部胶囊改为 `shell.bottom` 底部栏；`deepseekAccount` 改为可选服务。
- 注意：`shell.bottom` 是单占位插槽（最低 `priority` 生效）。本插件占用后，内置 DevTools 的底部面板（`@deepseek-ai/dsh-experimental-inspector`）不会再渲染；需要 DevTools 底部面板时请禁用本插件。若同时启用了其他占用 `shell.bottom` 的插件（如 `@mineuchi/dsh-status-bar`），两者会互相覆盖。

## 安装

插件页 → **添加插件**，填本地目录绝对路径：

```
C:\Users\SD1\Documents\deepseek-harness\default-workspace\balance-plugin
```

或命令行（非 desktop profile）：

```sh
dsh plugin --profile web add file:/path/to/balance-plugin
```

## 验证

- 界面底部出现「余额 ¥… · 今日消费 ¥… · 本月消费 ¥… · 今日 Token … · 本月 Token … · 本月均价/百万 缓存命中 ¥… · 缓存未命中 ¥… · 输出 ¥…」，悬停可见模型、累计消费、Token 明细与更新时间。
- 直接请求 `http://127.0.0.1:<端口>/dsh-plugin-balance/state`（需要登录态；未带凭据会得到 401），应返回 `{"ok":true,"wallets":[...],"usage":{"ok":true,...}}`。
- 返回 404 = 插件没被加载（组合包未启用或包未装进 profile）。
- `usage.ok=false` = 平台用量接口不可用（令牌过期 / 平台接口调整 / 网络问题）。

## 打包

```sh
cd balance-plugin
pnpm pack --pack-destination ..
```

产物是 `dsh-plugin-balance-<version>.tgz`，包含 `package.json`、`index.mjs`、`usage.mjs`、`client.js`、`cordis.patch.yml`、`README.md`、`locale/*.json`、`icon.svg`。
