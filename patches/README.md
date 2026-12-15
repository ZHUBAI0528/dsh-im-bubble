# patches/

改 `@xmanrui/dsh-im` 的 `lib/index.js` 的补丁，随插件包发布。

**装完插件会弹提示问要不要打补丁**：`package.json` 的 `postinstall` 调 `patches/auto-apply.cjs`，先逐条列出补丁作用，再让主人选：

- `1` = 两个都打（推荐）
- `2` = 只打闸门补丁
- `3` = 跳过，稍后手动执行（60 秒没选，按 3 处理）

非交互环境（没有 TTY，例如 CI 或管道安装）**默认跳过全部补丁，不改动 dsh-im**；两项补丁都需用户明确选择后才执行：交互安装时选 `1`/`2`，或设 `DSH_IM_BUBBLE_APPLY_PATCHES=1` 让两个都打，也可装完按上面命令手动执行。开关：

- `DSH_IM_BUBBLE_APPLY_PATCHES=1` 直接打、`=0` 直接跳过
- `DSH_IM_BUBBLE_SKIP_PATCH=1` 连提示都不出现

任何情况下都不会让安装失败；补丁自身幂等，锚点不匹配只跳过。

## 通用约定

- 全部幂等：已打过输出 `ALREADY_PATCHED` 后跳过；锚点变体找不到输出 `ANCHOR_MISSING` 并原样退出，不动文件。
- 打之前先 `-DryRun`：只做锚点匹配 + `node --check` 验证，不写线上文件。
- 正式打补丁前自动备份 `lib/index.js.bak-scope`，写入后复核标记，复核不过自动回滚。
- **dsh-im 升级会覆盖 bundle**，升级后必须重跑；先 `-DryRun`，锚点不匹配就别硬打。
- 脚本不写死本机路径：默认取 `%USERPROFILE%\.dsh\profiles\desktop`，可用 `-ProfilePath` 或环境变量 `DSH_PROFILE_DIR` 覆盖。

## 脚本清单

| 脚本 | 作用 | 执行方式 |
| --- | --- | --- |
| `patch-dsh-im-group-scope.ps1` | 把入站群消息闸门改成读 `qq-group-scope.json`，`all` 档下未 @ 的群消息也能起 turn | **默认**：装完自动跑（`postinstall` → `auto-apply.cjs`） |
| `patch-dsh-im-qq-coalesce.ps1` | QQ 连发合并：同一发送者窗口内（默认 2500ms，`DSH_QQ_COALESCE_MS` 可调 0..3000）的纯文本连发缓冲成一条再投递，多行用 `\n` 连接、同文案去重 | 手动跑一次 |
| `auto-apply.cjs` | 安装钩子：先列出每个补丁的作用，再询问是否执行；按 bundle 标记（`__qqScopeData` / `__qqCob`）判定结果，永不阻断安装 | 由 `postinstall` 自动调用 |

旧版 `patch-dsh-im-coalesce*.ps1` / `-bubble-split*.ps1` / `-finaltext-v4.ps1` 已从插件源码目录移除（**当前 bundle 的锚点已换代失效**）：

- 连发合并：**更正** —— `coalesceWindowMs` 只在继承 `TextHarnessBridge` 的渠道生效（WhatsApp/Telegram/Slack/Matrix/iMessage/Email/Discord）；QQ 桥是独立实现、不继承它，所以 QQ 侧连发合并必须靠 `patch-dsh-im-qq-coalesce.ps1`。
- 拆条与占位符过滤：插件自身 `bubhelper.js` 已实现，不必再改 dsh-im。
- 正文收尾策略：改为配置项 `finalTextMode`。

## 群消息范围事实（2026-12-15 核实）

- dsh-im 的 bundle 里**没有**读 `qq-group-scope.json` 的代码（`group-scope` / `scope.json` grep 命中 0）→ 不打本补丁时，这个文件是惰性的。
- 未 @ 的群消息是否进模型，取决于两处：QQ 开放平台群机器人「消息范围」档位（决定平台是否投递），以及 dsh-im 入站闸门（未 @ 一律拦掉）。
- `@` 时：QQ 投递 `GROUP_AT_MESSAGE_CREATE`，闸门放行，一次 1 条。
- 未 @ 时：平台「全部消息」档会投递，但当前闸门拦掉 → 起作用条数 0，直到打上本补丁且该群 `effective` 为 `all`。
- 插件注入给模型的「最近群消息」条数由 `recentCount` 控制，默认 30，代码 clamp 到 1..30。

## 执行示例

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File patches/patch-dsh-im-group-scope.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File patches/patch-dsh-im-group-scope.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File patches/patch-dsh-im-qq-coalesce.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File patches/patch-dsh-im-qq-coalesce.ps1
```

打完重启 DSH 生效。