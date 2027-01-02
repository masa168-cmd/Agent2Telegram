# Agent2Telegram

在 Telegram 里操作本机正在运行的 AI 编程 Agent：**每个 Agent 一个 Bot、一个论坛群，每个工作目录一个话题**。Telegram 与终端里是**同一个**会话，两边都能发任务、看回复、中断、答复审批和选择题，先答的一方生效。

目前支持：

| Agent | 状态 | 接入方式 |
| --- | --- | --- |
| [Pi coding agent](https://pi.dev)（不限版本） | 可用，实际跑过 1.4.0、1.5.0、1.12.0 | Pi 扩展 + 常驻网关 |
| [Claude Code](https://code.claude.com) 2.1.316+ | 可用 | Claude Code 插件（mod）+ 常驻网关 |
| [Codex](https://github.com/openai/codex) CLI 0.166+ | 可用 | 网关直连 Codex 的共享 app-server（不装插件） |

## 安装

需要 Linux、Node.js ≥ 22.19、npm、curl。

```bash
curl -fsSL https://raw.githubusercontent.com/masa168-cmd/Agent2Telegram/main/install.sh | bash
```

安装脚本会询问接入哪些 Agent（也可加参数：`… | bash -s -- --pi --claude --codex`），然后：

- 把程序装到 `~/.agent2telegram/app`，在本机安装依赖并编译；
- 建立命令 `a2t`（`~/.local/bin/a2t`）；
- Claude Code：把插件装成本地插件（直接从 `~/.agent2telegram/app` 读取）；
- Codex：不往 Codex 里装任何东西；
- 安装用户级 systemd 服务 `agent2telegram-gateway`：一个常驻网关，替所有 Agent 的 Bot 收消息，再按话题分给对应会话（旧版本的 `agent2telegram-claude` 服务会被替换）。

**脚本不会询问或保存 Bot Token。** 重复运行同一条命令即是升级，配置和数据不受影响。

> 网关是 systemd 用户服务。要在 SSH 全部断开后仍然运行，需要开启 linger：`loginctl enable-linger $USER`。

## 配置

1. 在 [@BotFather](https://t.me/BotFather) 为每个 Agent 各建一个 Bot；各建一个**开启话题（Topics）的私密超级群**，把对应 Bot 设为管理员，并给「管理话题」权限。
2. 在终端运行（Token 只在这里输入，输入时不显示）：

   ```bash
   a2t setup pi        # 或
   a2t setup claude    # 或
   a2t setup codex
   ```

   需要填：Bot Token、论坛群 ID（以 `-100` 开头：复制群里任意消息的链接 `t.me/c/<数字>/…`，在 `<数字>` 前加 `-100`）、你的 Telegram 用户 ID（必填，私聊 [@userinfobot](https://t.me/userinfobot) 可查到；只有这个账号能操作 Agent）。

   每个 Agent 只能有一个 Bot；重新运行 `a2t setup` 就是更换。Bot 只在这里配置，Agent 里不再管理 Bot。

3. 配置后重启网关：`a2t gateway restart`。

## 按目录开启

只有开启过的目录才会接入 Telegram（子目录跟随父目录）：

```bash
cd ~/my-project
a2t enable pi       # 之后在该目录启动的 pi 会接入
a2t enable claude   # 该目录的 Claude Code 会话约 5 秒内自动接入
a2t enable codex    # 该目录在终端里运行的 Codex 会话约 5 秒内自动接入
```

`a2t disable pi|claude|codex [目录]` 关闭：正在运行的会话约 10 秒内断开，话题里会提示；再 `a2t enable` 后约 5 秒内自动接回，不用重启。群里会为每个目录自动建一个话题，话题名是目录名；同一目录同时只接一个会话。

## 在 Telegram 里使用

在对应目录的话题里直接发文字，就是给 Agent 发任务；回合结束后最终回复发回话题，工作期间显示「正在输入…」。

图片和文件：Pi 和 Claude Code 能收（可带说明文字）。Claude Code 收到的图片和文件由网关存到 `~/.agent2telegram/cache/uploads/<目录名>/`（不自动清理；文件名只保留英文字母、数字和 `._-`，原名写在提示里），再把路径连同说明文字交给 Claude 查看；一次发多个（相册）合成一条，最后一个到后约 5 秒交出，收满 10 个立即交出。超过 20 MB 的文件 Telegram 不允许机器人下载，话题里会提示；1 分钟内没下载完（Pi 是 2 分钟）也会提示。Codex 暂不收图片和文件；语音、视频、音频等发给 Claude Code 或 Codex 时，话题里会提示「暂不支持」。

网关重启后，会话约 5 秒自动接回。网关停着时和这几秒里发来的消息会先留着，会话一接回就处理；网关启动 10 秒后还没接回的，话题里才提示「没有在线」。这期间完成的回复也会送到话题：Pi 自己直接发，Claude Code 和 Codex 的等接回后补发。还没点的审批卡片和选择框照样能点。

断网、Telegram 故障或限流时完成的回复，恢复后按顺序补发，开头注明原因和晚了多久。它们只留在内存里，网关这时重启就没有了（终端里仍有）。

**Claude Code** 话题里的 `/` 菜单：

| 命令 | 作用 |
| --- | --- |
| `/stop` | 中断当前回合 |
| `/status` | 一条消息看全：模型与强度、目录、会话 ID、对话轮数、上下文占用、用量、本会话花费 |
| `/model` | 按钮切换 Opus / Sonnet / Haiku，以及 Claude Code 从 API 网关查到的各具体版本（没有这份列表时只有前三项）；**同时设为新会话的默认模型**（和终端里 `/model 名称` 一样） |
| `/effort` | 按钮切换思考强度 low / medium / high / xhigh / max；同时设为该模型的默认强度，模型不支持的档位自动降级 |
| `/commands` | 按钮列出你的技能和插件命令，点了就执行 |
| `/compact` | 压缩上下文 |
| `/clear` | 清空对话 |
| `/usage` | 5 小时与每周用量、重置时间、本会话花费 |
| `/restart` | 重启 Claude Code 并接回同一会话，保留原启动参数（须运行在 tmux 窗格里；用 `tmux new claude` 直接启动的也行，需 tmux 3.0 以上） |

- **审批**：Claude 请求权限时，话题里出现「✅ 允许 / ❌ 拒绝」；终端的审批框同时存在，先答的一方生效，另一边自动收回（先在终端里答的，话题里的按钮到回合结束才收回）。
- **选择题**：按选项出按钮，另有「✏️ 自定义输入」（下一条文字即答案）和「💬 先聊聊」；多个问题逐题提问。
- `/model`、`/effort`、`/commands` 的按钮 5 分钟内没点会自动收回。
- 终端里来自 Telegram 的消息会标注 “Prompt from the agent2telegram plugin”，Claude 读到的是你的原话。
- 接入时话题里会提示「Claude Code 会话已接入」及对应目录；同一会话断线重连不重复提示，新会话或网关重启后会再提示一次（`/restart` 只提示「已重启」）。
- Claude Code 崩溃或被强制结束时，它没收到的消息不会悄悄丢掉：约 10 秒内话题里会说明有几条没处理，请重新发送（卡死约 1 分钟后说明）。已经收到、还在排队等它空闲的消息不计在内。

**Codex**：在 tmux / SSH 终端里运行 `codex`（终端版会连本机共享的 Codex 后台服务，网关从那里接入同一会话）。话题里发的任务和回复，终端里同步显示；终端里直接对话的回合，最终回复也发到话题。Codex 正在工作时再发文字，会插入当前回合（和在终端里边跑边打字一样）。接入时话题里会提示「Codex 会话已接入」及对应目录。`/` 菜单：

| 命令 | 作用 |
| --- | --- |
| `/stop` | 中断当前回合 |
| `/compact` | 压缩上下文 |
| `/usage` | 用量额度（API key 登录时没有额度窗口） |

- Codex 的协议审批（命令执行确认）由终端处理，Telegram 不显示审批按钮；在对话里用文字确认的流程（例如 AGENTS.md 要求先出计划再执行）直接在话题里回复即可。
- 一个刚启动、还没对话过的 Codex 会话，第一轮只在结束后发回最终回复；从第二轮起正常显示「正在输入…」。
- VS Code 里的 Codex 会话不在支持范围内。

**Pi** 的命令、菜单与话题规则见 [docs/pi.md](docs/pi.md)。Pi 换版本后若缺少插件要用的接口，只停用对应功能并说明缺什么，聊天、`/stop`、`/status` 仍可用（[版本与降级](docs/pi.md#版本与降级)）；Pi 也可以放在容器里、网关留在主机上（[在容器里运行](docs/pi.md#在容器里运行)）。

## a2t 命令

| 命令 | 作用 |
| --- | --- |
| `a2t status` | 查看安装、网关、已开启的目录 |
| `a2t setup <pi\|claude\|codex>` | 配置 Bot |
| `a2t enable / disable <pi\|claude\|codex> [目录]` | 按目录开启 / 关闭 |
| `a2t gateway <restart\|status\|logs>` | 网关服务（所有 Agent 共用） |
| `a2t migrate [--apply]` | 迁移旧版本数据（默认只列清单；执行前自动备份） |
| `a2t uninstall` | 卸载插件、服务；配置与数据保留 |

## 数据位置

全部在 `~/.agent2telegram/`（可用环境变量 `AGENT2TELEGRAM_DIR` 改位置）：

```text
~/.agent2telegram/
  app/       程序
  bin/a2t    命令行
  pi/        Pi 的 Bot 配置 tg.json、话题记录、目录绑定、日志、网关 socket
  claude/    Claude Code 的 Bot 配置、话题记录、已开启目录、网关 socket
  codex/     Codex 的 Bot 配置、话题记录、已开启目录、回复发到哪个回合的记录、网关 socket
  bots/      每个 Bot 归属哪个 Agent（同一个 Bot 不会被两个 Agent 同时使用）
  cache/     Telegram 发来的附件
  backup/    a2t migrate 的备份
```

宿主程序只认固定位置的东西都只是指向 `app` 的入口：Pi 的 `<目录>/.pi/extensions/agent2telegram.ts`、Claude Code 的插件登记、`~/.config/systemd/user/agent2telegram-gateway.service`、`~/.local/bin/a2t`。

## 安全须知

- **白名单只限制谁能操作，不限制谁能看。** 群里其他成员能看到回复和附件，请用只有你和 Bot 的私密群。
- Token 只存在本机配置文件里（权限 600），不要发到聊天里或提交到仓库。
- 插件以 Agent 进程的权限运行，不是沙箱。

## 开发

```bash
git clone https://github.com/masa168-cmd/Agent2Telegram.git && cd Agent2Telegram
npm ci
npm run check:offline        # 全部离线测试 + 类型检查（隔离 HOME，不连网）
A2T_SOURCE="$PWD" bash install.sh   # 从本地源码安装
```

设计与阶段计划见 [DESIGN.md](DESIGN.md)。

## 来源与许可

MIT。Pi 部分以 [pi-telegram-plus](https://github.com/jalyfeng/pi-telegram-plus)（jalyfeng）为基础，参考了 [pi-telegram-mux](https://github.com/hkfires/pi-telegram-mux) 的设计；详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
