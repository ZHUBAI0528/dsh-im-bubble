# dsh-im-bubble

在 `@xmanrui/dsh-im` 之上挂的子插件：把回复拆成一条条气泡逐条发出去，更像真人连发。
插件本体不改 dsh-im；**群消息范围那一项需要配套补丁**（见下）。

## 它解决什么

| 需求 | 实现 |
| --- | --- |
| 单条推送、内容不重复 | 同一轮对话里同样的内容只发一次（内容指纹去重）；重复调用会被跳过。终稿复述由注入给模型的提示压住（`finalTextPolicy`） |
| 思考过程不推送 | 气泡只发 `text` 参数；dsh-im 的 QQ 通道本身是 `finalAnswerOnly`，reasoning / 工具进度不会进消息 |
| 群聊私聊皆适用 | **路由跟随当前会话**：从 `sessionId` 反查 dsh-im 的会话键（`group:<openid>` / `c2c:<openid>`），用 draft 目标直发当前群/当前私聊；找不到绑定就不发 |
| 按 QQ 群机器人设置读取 | 平台侧 QQ 权限已经过滤过消息，本侧固定按 `all` 放行（见下文「群消息范围」）；收到的群消息都会起 turn，并把最近 N 条归档消息注入给模型 |
| 连发合并 | 配套补丁 `patches/patch-dsh-im-qq-coalesce.ps1`：同一个人 2.5 秒内连发的纯文本合成一条（`\n` 连接、同文案去重）交给模型 |

## 工具

- `im_bubble`：发**一条**气泡（想补一句话时用）。文本里有多段时只发第一段，并在结果里说明丢弃了几段。
- `im_bubbles`：按**行**切分，只在不"半句话"的行尾断（行尾是冒号/逗号/顿号/开括号则并进下一条），空行一定断条；逐条按节奏发（默认间隔 1500ms + 0~500ms 抖动）。

## 支持的渠道

路由靠 dsh-im 的会话键反查，已覆盖：`qq`（群/私聊）、`weixin`（仅私聊）、`feishu`（群/私聊）、`dingtalk`、`wecom`（群/私聊）、`wecom-app`（仅私聊）、`telegram`（群/私聊）、`discord`、`whatsapp`、`slack`（仅私聊/频道）、`matrix`（dm/room）、`imessage`（仅私聊，需 macOS）、`email`（仅当会话键里是邮箱地址）。

认不出的键形一律返回 `null` 并放弃发送——绝不猜目标。

## 配置（cordis.patch.yml）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `botId` | `''` | 机器人 id；留空 = 自动挑第一个 QQ 机器人 |
| `followSession` | `true` | 跟随当前会话；`false` 退回静态 `targetId`（旧行为） |
| `targetId` | `''` | 仅 `followSession:false` 时用；留空 = 取该机器人第一个已保存目标 |
| `intervalMs` | `1500` | 气泡间隔基础值 |
| `format` | `plain` | `plain` / `markdown` |
| `groupMaxBubbles` | `5` | 群聊单轮上限；**超出不丢内容**：前 `cap-1` 条照发，余下全部合并进最后一条（合并后超 500 字再硬切） |
| `privateMaxBubbles` | `8` | 私聊单轮上限 |
| `finalTextMode` | `confirm` | `confirm` = 一句 ≤12 字自然确认；`brief` = ≤6 字。**旧键 `finalTextPolicy` 及 `empty` 值已废弃**（字面「正文留空」会诱发占位符事故），传 `short` 会按 `brief` 兼容 |
| `groupScopeDefault` | `mention-recent` | 群里没单独配置时的默认档 |
| `recentCount` | `30` | 注入给模型的"最近群消息"条数（1..30，取自群归档） |
| `groupScopes` | 空 | 单群覆盖：`<groupOpenId>: all` / `mention-recent` / `mention-only` |

## 群消息范围三档（对齐 QQ 群机器人设置）

| 档 | QQ 里的设置 | 行为 |
| --- | --- | --- |
| `all` | 获取群内全部消息 | 非 @ 消息也起 turn、也逐条回复；模型能看到最近 N 条 |
| `mention-recent` | 读取 @ 时最近的消息 | 只有 @ 起 turn；模型能看到最近 N 条 |
| `mention-only` | 仅 @ 时回复 | 只有 @ 起 turn；不给历史，模型只知道当前这条 |

**2026-12-15 定论：本侧不再分档，固定 `all`。**
QQ 群机器人的权限设置一改，推送到本机的就已经是过滤后的结果：设成「仅获取@机器人的消息」时，非 @ 消息连归档都不会进（实测：归档条数只 +1，即那条 @ 消息）。因此本侧再按三档拦一次，只会把本来能收的消息也拦掉。
- `qq-group-scope.json`：`default` 与 `effective` 均为 `all`，`overrides` 清空
- `cordis.patch.yml`：`groupScopeDefault: all`

**QQ 没有开放 API 暴露这个设置**，只能镜像：`~/.dsh/integrations/dsh-im/qq-group-scope.json`
`{ default, effective: {群openid: 档}, detected: {...}, overrides: {...} }`
dsh-im 只读 `effective`（缺省回落 `default`）。插件负责写 `detected`（按归档推断）与 `effective`；`overrides` 是 yml 里 `groupScopes` 的镜像。

推断规则：取该群最近 200 条 —— 一条非 @ 都没有 → `mention-only`；非 @ 都紧贴在某条 @ ±3 条内 → `mention-recent`；存在远离 @ 的非 @ → `all`。

## 配套补丁（改的是 dsh-im 的 lib/index.js）

`package.json` 的 `postinstall` 会在安装后运行 `patches/auto-apply.cjs`（幂等、失败不阻断安装）。它列出补丁作用并询问是否执行：**交互安装**可选两个都打 / 只打闸门 / 跳过；**非交互安装（CI、管道）默认什么都不打，不改动 dsh-im**，两项补丁都要明确选择后才执行（交互选 `1`/`2`，或设 `DSH_IM_BUBBLE_APPLY_PATCHES=1`，也可装完手动跑）。`DSH_IM_BUBBLE_SKIP_PATCH=1` 可连提示一起跳过。

| 脚本 | 作用 | 幂等 |
| --- | --- | --- |
| `patches/patch-dsh-im-group-scope.ps1` | 闸门 `pl`（旧版 `Lg`）按 `qq-group-scope.json` 决定谁能起 turn；锚点自适应两代命名 | 是（见 `__qqScopeData`） |
| `patches/patch-dsh-im-qq-coalesce.ps1` | QQ 桥连发合并：窗口内同发送者纯文本缓冲成一条（`__qqCob` 标记） | 是（见 `__qqCob`） |

两个脚本都自动备份（`lib/index.js.bak-scope` / `.bak-coalesce`），并用 `node --check` 自检，失败自动回滚。**dsh-im 升级后需要重跑。**

## 会话键从哪来

两级来源，互为兜底：

1. 监听 dsh-im 广播的 `dsh-im/session-pre-bind` / `dsh-im/session-unbind` 事件（实时、精确）。
2. 读 `~/.dsh/integrations/dsh-<channel>/bots/<botId>/state.json` 的 `sessions` 字段，反查 `sessionId → 会话键`（30 秒 TTL）。

## 安装 / 更新

```powershell
dsh plugin --profile desktop add 'file:<插件源码目录>'
# 装完 postinstall 会询问是否打补丁；非交互安装默认不打，需明确选择。
# 两项都打用 npm run patch:all；只补连发合并用：
npm --prefix '%USERPROFILE%\.dsh\profiles\desktop' run patch:coalesce
```

profile 里装的是**文件副本**，改完源码要重新 add（或直接覆盖 `%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-im-bubble\` 下的 `index.js` / `cordis.patch.yml`），然后**重启 DSH** 生效。

## 已知边界

- 只发非空纯文本；`sent:true` 只代表平台接受，不代表对方看到。
- 插件走的是 dsh-im 的**主动投递**（没有 `msgId`），不占 QQ 被动回复 5 条额度；但 QQ 侧主动消息本身有平台限额，撞限额会报错，届时按报错降条数。
- 群聊前端限制：单轮气泡上限默认 5（`groupMaxBubbles`）；超出的部分合并进最后一条发送，不丢内容。
- 无历史、无重试：任何一条失败就停下并报告。
- `node:sqlite` 不可用时群范围退化为默认档，最近消息不注入，不影响发送。
- 连发合并靠内存缓冲：DSH 进程重启时，未到窗口的消息会丢（最多 3 秒的量）。窗口参数：QQ 侧 `DSH_QQ_COALESCE_MS`（0..3000，默认 2500）。
- **客户端与 IM 是两条独立通道**：DSH 客户端只显示终稿正文（如「发好了」），气泡由 `im.send` 直接投递到 IM，不写入会话记录。想知道气泡到底发了什么，去 IM 端看，或展开工具调用参数。
- **连发合并：QQ 靠 `patches/patch-dsh-im-qq-coalesce.ps1`；Telegram/Slack/Matrix/WhatsApp/iMessage/Email/Discord 走上游原生 `coalesceWindowMs`；其余渠道没有**。
 - QQ（随包的 `patches/patch-dsh-im-qq-coalesce.ps1`，挂在 QQ 桥入站 `#D(t)`，手动执行一次）：条件为 `kind` 是 `c2c`/`group`、纯文本无附件、非 `/` `!` 开头、非机器人；键为「群 openid / 私聊发送者 + 发送者」；窗口 `DSH_QQ_COALESCE_MS` 默认 2.5 秒（0..3000，0 为关闭）、单批上限 10 条、累计 4000 字；达上限时**立即 flush 保序**（不再单发打断），同文案去重、`\n` 连接。
 - 飞书/钉钉/企微/Telegram/Discord/Slack/WhatsApp/iMessage/Email 仍逐条独立处理（Telegram/Slack/Matrix/WhatsApp/iMessage/Email/Discord 走上游原生 `coalesceWindowMs`；其余渠道没有）。