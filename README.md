# magpie-agentscope

给 [magpie](https://usemagpie.ai) 用的 **AgentScope Platform**（<https://platform.agentscope.io>）插件：

- 账号密码登录，支持多账号（每个账号单独保存登录态，自动续签轮换的 refresh token）
- 每日自动签到：触发平台「每日登录 +1 贡献值」
- 自动领取可领取的活动礼包（如 1024 程序员节 Credits 礼包）
- 贡献值达到阈值时自动兑换成 Credits（**10 贡献值 = 100 Credits**）
- 在 `magpie quota` 里显示 Credits 余额和可兑换贡献值

> 注意：AgentScope 没有「每日送 Credits」的活动，每日登录只给 **1 贡献值**（≈10 Credits）。
> 本插件做的是每天自动拿到这 1 贡献值，并在攒够阈值（默认 10）时自动兑换。

## 安装

```sh
magpie plugin add github:leolinyoyo-code/AgentScope-magpie-plugs
```

本地开发时也可以直接加载目录：

```sh
magpie plugin add ./AgentScope-magpie-plugs
```

## 登录（每个账号一次）

```sh
magpie plugin login agentscope
```

会依次问「AgentScope 账号（邮箱）」和「密码」。再次执行同一命令并输入另一个邮箱即可添加第二个账号。

登录信息（access / refresh token、邮箱、密码）保存在 magpie 的 `plugin-auth.json`（权限 0600）里。
密码会存一份，用于每日签到时执行一次真正的登录——平台的「每日登录 +1」是在登录时记账的。

## 打开每日签到开关

在 magpie 界面里打开该供应商的「每日签到」开关；或手动编辑 `~/.config/magpie/settings.json`，在 `pluginCheckins` 里加上：

```json
"pluginCheckins": {
  "agentscope": true
}
```

签到时间由 magpie 的 `checkinAt` 设置控制（默认 09:00 北京时间）：

```sh
magpie settings set checkinAt 09:00
```

## 插件选项（阈值等）

选项通过 `magpie plugin options` 设置（**整体替换**，所以每次请给出完整对象）；名字用 `magpie plugin list` 里显示的那个（github 安装一般是 `AgentScope-magpie-plugs`，或直接用完整 spec `github:leolinyoyo-code/AgentScope-magpie-plugs`）：

```sh
magpie plugin options AgentScope-magpie-plugs '{"redeemThreshold": 10, "autoRedeem": true, "autoClaimCampaigns": true}'
```

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `redeemThreshold` | `10` | 可兑换贡献值达到该值（且不低于平台单次最低值 `redeem_min`）时自动兑换；兑换数量取 `min(可兑换贡献值, 今日剩余额度, redeem_max)` |
| `autoRedeem` | `true` | 是否自动兑换贡献值为 Credits |
| `autoClaimCampaigns` | `true` | 是否自动领取可领取的活动礼包 |

查看当前选项：

```sh
magpie plugin options AgentScope-magpie-plugs
```

## 查看额度

```sh
magpie quota
```

## 平台接口

| 用途 | 接口 |
| --- | --- |
| 登录 | `POST /api/v1/auth/login {account, password}` |
| 续签 | `POST /api/v1/auth/refresh {refreshToken}`（refresh token 每次轮换） |
| 用户信息 | `GET /api/v1/auth/userinfo` |
| Credits / 可兑换贡献值 | `GET /api/v1/users/me/credits` |
| 活动礼包 | `GET /api/v1/users/me/credits/campaigns`、`POST /api/v1/users/me/credits/campaigns/{code}/claim` |
| 兑换 | `POST /api/v1/users/me/credits/redeem {amount}` |
| 贡献值流水（核对 daily_login） | `GET /api/v1/community/me/contribution/events?page=1&page_size=20` |

## 开发 / 测试

```sh
node --test test/*.test.mjs
```

沙箱里试跑（不影响日常 magpie）：

```sh
sb=$(mktemp -d)
m() { env HOME=$sb XDG_CONFIG_HOME=$sb/.config XDG_CACHE_HOME=$sb/.cache MAGPIE_ADDR=127.0.0.1:3499 magpie "$@"; }
m plugin add ./AgentScope-magpie-plugs
m plugin --json
m plugin login agentscope
m quota
```

## License

MIT
