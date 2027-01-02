# Changelog

## [Unreleased]

- Pi: an answer that Telegram cannot take at that moment is sent later. With the network down for more than about 2 s, or Telegram's servers failing for more than about 4 s, it used to be in the terminal only. Pi now hands it to the gateway, as Claude Code does, and the gateway sends it once it can, in order, with a note such as "（网络中断，补发 3 分钟前的回复）" above it. The answers after it take the same way until none waits. While the gateway is away as well, the last 10 wait in Pi. All of this is in memory only. Long code stays in the text of such an answer instead of coming as a file; pictures and notices of failed tools are not sent again.

- Claude Code and Codex: an answer outlasts a failure of Telegram's servers (HTTP 5xx). After about 4 s of that it was dropped; a broken network and the rate limit were waited for already. It now waits in the same place, with "（Telegram 故障，补发 N 分钟前的回复）". An answer that gets nothing but 5xx for an hour is given up, so that it does not hold up the others.

- Claude Code: permission cards and questions outlast a gateway restart. A tap on one that was still open only said "已处理": nothing was allowed, and the terminal alone could answer. The plugin now brings its open question to the new gateway, and the card in the topic goes on working; a tap in the first 10 s waits for that. A question that comes up while the gateway or Telegram is away gets its card afterwards. `/prompt` replies with the card's `messageId` and takes it back in the same field; `held` in its reply means to ask again. A tap on a card that no session waits for any more says "这张卡片已处理或已失效，请看终端。" A permission card that was answered in the terminal says so again ("已在终端处理。") when the turn is over; it kept its buttons, as Claude Code (2.1.358) no longer tells the plugin.

- Codex: with two sessions in one directory, the topic stays with the one it had when the gateway restarts. The gateway took the first one Codex lists, which is the older one, so messages could reach the wrong session. The one whose answer was posted last now comes first.

- `/restart` also works for a Pi or Claude Code that is the tmux pane's own command (`tmux new pi`). Its pane closed when it exited, and nothing could start it again. The pane now stays (tmux 3.0 or later), and a login shell is opened in it for the start command.

- Pi: answers reach the topic while the gateway is down or restarting. Pi sends them itself, but gave up its topic as soon as the gateway was out of reach. It still does when the gateway refuses it (`a2t disable`).

- Codex: a turn that is running when the gateway starts is taken up. After a restart of the gateway in the middle of a turn, `/stop` said "当前没有进行中的回合。" and the topic did not show typing.

- Claude Code: `/stop` works in the first turn after an upgrade. Claude Code loads the plugin again just after that turn has started, and the new copy did not know the turn. In the upgrade to this version it can still fail once: the old copy does not note the turn.

- Messages sent while the gateway is down, or before their session has registered again, are handled now. They used to be refused ("没有在线…"): the gateway takes messages at once, its sessions are back about 5 s later. For the first 10 s after its start it now keeps a message (also a tapped button in Pi's topic) for a session that is not back yet, and refuses it only when that time is over. The messages after it wait too, so their order stays and a second restart loses none. A message to a topic whose session is really gone therefore holds up the Bot's other topics, until second 10 at the latest. Nothing changes after that.

- Codex: turns that end while the gateway is down or restarting reach Telegram, as Claude Code's do: in order, at most the last 10 of a session, and with "（网关中断，补发 N 分钟前的回复）" above those that are a minute late or more; one that was on its way to Telegram when the gateway stopped can come twice. The gateway notes the last posted turn of each session in `codex/runtime/posted.json`, and has Codex list the newest turns when it connects again. The first turn of a new session now arrives too when it ends before the gateway has found the session (up to 5 s). Turns from a time in which the directory was not enabled are not posted.

- Claude Code and Codex: an answer that Telegram's rate limit refuses on all 8 tries is no longer dropped. Like one that the network holds back, it stays in the gateway's memory and goes out in order once the limit allows, with "（Telegram 限流，补发 N 分钟前的回复）" above it.

- Claude Code: a session stays in the topic of its own directory when Claude Code reloads the plugin. After a shell `cd` in the session, a reload registered it under the folder the shell was in, and it went on in a new topic of that name. Only sessions started with `--plugin-dir`, as `/restart` in Telegram does, reload the plugin by themselves (after an upgrade). This upgrade brings them back to their own topic, some only with their next message: an idle Claude Code does not always notice new files. The extra topic can be deleted.

- Claude Code: messages and answers outlast a reload of the plugin. It comes twice in an upgrade, when the files change and again just after the next message, and the messages that waited for Claude to be idle and the answers the gateway had not taken were gone without a word. The plugin now keeps them in Claude Code's `$.state` as well and goes on with them in order; the two messages around that moment can become one turn. It also tells the gateway how many events it has taken (the optional field `taken` of `/open`): the gateway brings those that never arrived, and no longer reports the others as "没有处理". The plugin has a new file, `types/index.d.ts`, without which Claude Code would not load it. Upgrading from an older plugin still loses what waits at that moment, so do it while such sessions are idle.

- Claude Code: the notice that `/restart` works in tmux only names `claude`; it still named `ctg`, a launcher that no longer exists.

- Claude Code: an answer that is finished while the gateway restarts reaches Telegram; it used to be in the terminal only. The plugin keeps what the gateway has not taken (the last 10 answers, in memory) and hands it over, in order, once the session is registered again. One that is a minute late or more starts with "（网关中断，补发 N 分钟前的回复）"; one that was on its way to Telegram when the gateway stopped can come twice. Nothing is kept for a directory that is not enabled. Takes effect in a session after its next `/restart`. `/turn-complete` takes the optional field `ageMs` and replies within 20 s: `{}` when the gateway has the answer, `{"unknown":true}` when it does not know the session. A session that still runs the older plugin behaves as before.

- After a gateway restart, sessions are served at once in the topics on record. Registering used to wait until Telegram had said whether the topic still exists, and it answers that a few at a time: with 16 Claude Code sessions the last one was back after 17.5 s, and messages until then were refused ("没有在线…"). Now that check runs behind. Claude Code goes on meanwhile; Pi and Codex, which need its outcome, find the messages waiting. A deleted topic is replaced when the check, or an answer, finds out. Messages in the first 5 s or so, until the sessions have registered again, wait for them (see above).

- Telegram's rate limit on one of the gateway's own notices no longer holds up the Bot's other topics. "没有在线…", "暂不支持…", the notices about photos and files and the changes of a permission card or question now go out in the background, and a tapped or typed answer reaches Claude Code at once. Codex's "会话已接入" no longer holds up its thread either. Two answers of one session that the limit holds back arrive in order.

- New directories that connect at the same moment each keep their topic. Their records overwrote each other, and after the next gateway restart all but one got a second topic. A directory also gets one new topic, not two, when the check and an answer find the old one deleted at the same time.

- Pi: a message that only starts like a command reaches the model as it was typed. Every `_` in its first word became a `-` (`/srv/my_data` arrived as `/srv/my-data`) and a line break after that word became a space, in captions too. Only the name of one of Pi's own templates still gets its `-` back, for one picked from Telegram's menu while Pi's command list cannot be read.

- Claude Code and Codex: messages no longer vanish when the session is gone. What came in after Claude Code was killed, before the gateway noticed (up to 10 s), used to be lost without a word; now the topic says how many messages were not handled, as it does for Pi. That covers text, commands, photos and files, one handed over at that very moment, and a Claude Code that is frozen (noticed after about a minute). An album still being collected, or a file still downloading, goes to whoever serves the topic by then, or gets the "没有在线…" notice. When only the connection broke, or Claude Code loaded the plugin again, the session gets what came in meanwhile. Messages it had already taken, such as those waiting until it is idle, are not counted.

- Claude Code: a download that hangs no longer stops the Bot's other topics for 5 minutes (Node's own limit). After 1 minute it has failed: the topic says so, and everything else goes on. `GatewayDeps.saveFile` now gets an `AbortSignal`.

- Claude Code sessions are back within seconds after a gateway restart. Registering used to wait until the "会话已接入" notice was sent, and with many sessions at once Telegram's rate limit holds some notices for longer than the 30 s Claude Code waits: the terminal said "Telegram 网关未运行", and it took up to two minutes and several tries. These notices, and "正在重启…" of `/restart`, now go out in the background, one per session.

- Pi: a saved `/context-budget` also applies to the session that `/new` from Telegram starts. That session, and a `/fork` after it, took themselves for part of the old session's Telegram command and refused the budget: only the terminal said so ("上下文预算未应用…"), and Pi went on with the model's full window and compacted much later. Without a `/new` before them, `/clone`, `/reload`, `/resume`, `/fork` and `/cd` were not affected.

- Pi: a path typed in the topic answers the dialog that asks for it. After a bare `/cd`, `/srv/project` was taken for an unknown command and went to the model. Now only real commands pass a waiting dialog; any other text is its answer, or gets the "A dialog is waiting in the terminal…" notice when the dialog takes no text.

- Pi: what is sent after Pi was killed, before the gateway notices (up to 10 s), is no longer handed to the dead connection: the topic says how many messages were not handled. That includes one handed over at that very moment, or to a Pi that is frozen (noticed after about 90 s at the latest). A Pi that is still running gets what came in meanwhile with its next poll.

- Pi: a text sent right after a photo or file waits until that is downloaded; it used to be handled first. A download that takes over 2 minutes has failed: the topic says so, and the text goes on. Commands and answers to dialogs do not wait, and `/stop` ends the download too. A caption that is a command or such an answer is handled at once, without downloading the file.

- Pi: messages sent while Pi replaces its session are no longer lost. After `/new`, `/clone`, `/reload`, `/cd <folder>`, `/resume` or `/fork`, from Telegram or in the terminal, what came next used to vanish, and two `/new` in a row could lock the directory out for over a minute ("此目录已有另一个 Pi 会话接入…"). The plugin now holds what follows such a command (3 to 10 s; `/stop` and button taps pass) and hands it back with its goodbye; the gateway keeps it, with the topic, for the next session of the same Pi, which handles it in order. When the switch is cancelled, the session that stays handles it. When no session follows in that directory within 10 s (always so after a `/cd`), the topic says how many messages were not handled, as it now does for any Pi session that is dropped with messages waiting. `/close` takes the optional fields `replaced` and `unhandled`, and the `/open` reply says `handover: true`; an older plugin or gateway on the other side behaves as before. The first messages of a session no longer overtake each other.

- `/context-budget` opens from Telegram. The title of its model list contained "登录", so the topic took it for a login dialog and held it back. The title is reworded; the login filter is unchanged.

- A command's output that is too long for the topic is sent as its last 5 messages, with a note that the terminal has all of it. `/changelog` used to post some 200 messages (Pi prints every version, the newest last).

- Pi is no longer tied to a version. The list of accepted versions is gone (any other Pi used to switch the whole plugin off) and the peer dependency is `*`. The plugin checks the Pi interfaces it uses instead: when they are all there everything is on, also when the version cannot be read; a missing one turns off only what depends on it, and the status bar, the log and the command's reply name it, e.g. "无法执行 /model：此 Pi（1.12.0）缺少接口 TUI.setFocus。请在终端里执行；聊天、/stop、/status 不受影响。". `/context-budget` still refuses to apply when anything it needs is missing. Run for real on Pi 1.4.0, 1.5.0 and 1.12.0, and on 1.12.0 with one kind of interface taken away at a time (table in `docs/pi.md`). OMP keeps its 18.12.x gate.

- Pi: plain chat no longer needs Pi's terminal. When the terminal cannot be captured, text, quotes, photos and files, `/stop`, `/status` and `/restart` keep working and terminal commands answer with a notice; when the session object cannot be captured either, messages go through Pi's official extension API. A message takes one way only, never both. On that last way Pi does not say whether it took a message, so the topic is told when nothing has started after 10 s, and when a dialog is waiting in the terminal that Telegram cannot answer.

- Pi can run in a container with the gateway on the host (details and mounts in `docs/pi.md`). `A2T_PID_UNAVAILABLE=1` registers the session without a pid; the gateway then goes by its poll connection: a session whose connection broke is gone after 10 s unless it is back, at the latest after the usual 60 s without a poll, and the topic says how many messages arrived in between unhandled. `A2T_RESTART_FILE=<absolute path>` makes `/restart` leave a marker (`{"version":1,"sessionFile":"…"}`, one line, mode 600, renamed into place) and exit for the launcher to start Pi again, without tmux or the helper; Pi does not exit when the marker cannot be written, and the marker is removed when Pi has not exited within 30 s. A read-only or locked `tg.json` no longer stops a start or a message: a save nobody asked for that fails is only logged. Pi now waits for its sign-off to reach the gateway before it exits.

- Pi menus: `/resume` marks the current session again (the field behind the mark was renamed in Pi 1.5.0), and commands with a hyphen picked from Telegram's menu (`/scoped_models`, `/my_template`) run instead of reaching the model as text. A saved `/context-budget` now also applies to one-shot runs (`pi -p`).

- Claude Code and Codex answers with a Markdown table now go out as Telegram Rich Messages, which show a real bordered table, as Pi's already do (answers resent after a network outage too). Answers without a table are unchanged. When Telegram refuses the Rich Message or the answer is over 30,000 characters, the HTML layout is used, and that layout no longer sets columns apart by spaces alone: each row is a block of "**header**: value" lines (all Agents; narrow two-column ASCII tables keep their box).

- Claude Code `/model` in Telegram also lists every model Claude Code discovered from the API gateway (`cache/gateway-models.json` in its config directory, an undocumented cache), below the Opus / Sonnet / Haiku shortcuts. Without that file the menu keeps the three shortcuts and says so. After a tap the session's model is read back: a switch that did not happen is reported instead of "已切换". A tap no longer hangs on the terminal's "Switch model?" question: a `PreModelSwitch` hook allows switches tapped in Telegram (the menu says the history is re-read), while terminal switches still ask. When `/model` or `/effort` has not finished after 5 s, the topic says the terminal may be waiting for an answer.

- Claude Code: a turn an API error ends (rate limit, overload, a gateway's 429, …) now shows the error in Telegram, e.g. "⚠️ API Error: Request rejected (429) · …", instead of "（本回合没有文字回复）". The text is the terminal's own line, taken from the `StopFailure` hook that comes just before `turn.complete`; without it the topic gets "⚠️ 本回合因 API 错误中断，详情见终端。".

- Gateway: a final answer (Claude Code, Codex) that cannot reach Telegram because the network is down is no longer lost. It is held in memory (at most 50, oldest dropped; a gateway restart drops them) and tried again every 5 s; once Telegram is reachable the held answers go out in order, each starting with "（网络中断，补发 N 分钟前的回复）". While answers are held, new ones queue behind them. Answers Telegram refuses still fail as before. Pi is unchanged.

- Claude Code sessions now announce themselves in their topic when they connect, as Codex does: "Claude Code 会话已接入。本话题对应目录 ~/…". The gateway remembers the last announced session per directory, so reconnects of the same session stay quiet; a new session, or the first connect after a gateway restart, is announced; a `/restart` keeps its own "已重启" notice. Pi and Codex are unchanged.

- Claude Code permission cards in Telegram are shorter: the title carries the call's own description when the tool gives one (Bash, Agent), and the body shows at most 8 lines / 400 characters of the input, ending with "…（共 N 行，完整内容见终端）" when cut (it used to show up to 1500 characters of a command, or 800 of other input).

- Claude Code topics take files too (documents, "send as file"): the gateway saves them next to photos under a cleaned ASCII form of their name with the extension, and prompts with `[Telegram 文件] <original name> → <path>`; a group of files, or photos with files, becomes one prompt like an album. A file over the Bot API's 20 MB download limit gets a "文件太大" notice without a download attempt. Codex still answers files with a notice. `GatewayDeps.savePhoto` is now `saveFile(cwd, fileId, fileName?)`.

- Claude Code `/usage` and `/status` in Telegram: the plan's 5-hour and weekly limits (plus the Sonnet/Opus weekly ones when present) are now read where the terminal's `/usage` reads them (`https://api.anthropic.com/api/oauth/usage`, an undocumented endpoint), through `$.session.authorize()` so the plugin never sees the login. The engine's per-response readings, which can be empty, remain the fallback; with neither, the reply says to check `/usage` in the terminal instead of showing only the cost. Reset times are rounded to the minute.

- Claude Code topics take photos: the gateway saves the largest size to `~/.agent2telegram/cache/uploads/<launch dir name>/` (as Pi does, not cleaned up) and prompts with the caption plus `[Telegram 图片] <path>`. An album (one `media_group_id`) becomes one prompt with `[Telegram 图片 i/n] <path>` lines: the gateway waits 5 s after each item for the next (Telegram does not say how many there are), at once when it reaches 10 items; a failed item is named and the rest still go through. Thin-mode topics used to drop any message without text silently (a photo and its caption were lost); now other media (file, video, audio, voice, animation, sticker), and photos for Codex, get a "暂不支持…" notice, and a failed download says so.

- Removed the inherited end-to-end suites (`scripts/e2e/`, the `test:e2e*` npm scripts and the test of their pending list): they were written for the pre-gateway design (Pi polling Telegram itself, private chats, no forum topics) and no longer ran.

- Pi renderer: a reply is pinned to its send lease when it starts, not only when text first streams, so a reply with no streamed text (an error, a non-streamed answer) is no longer sent to a new session's topic after a session switch.

- Pi renderer: removed the switched-off merged "⚙️ 过程" message and streaming "🤖 正在输出…" preview code (`PROCESS_MESSAGES_ENABLED`, `STREAM_PREVIEW_ENABLED`) and merged the duplicate `agent_start` handler, so the "Working…" placeholder is edited once. Behavior is unchanged: only final answers, plus tool failures (brief) or tool results (full); a reply still keeps the send lease taken when its text first streams.

- The gateway's systemd service description now names Codex too: `agent2telegram gateway (Pi, Claude Code and Codex)`.

- `a2t setup`: the questions now stay on screen in a terminal (readline's line refresh used to wipe them, leaving an empty line).

- Pi: the input-area command keyboard is gone (it popped up on its own on phones). The "已接入" notice now takes away a keyboard an older version left; a stale "📋 命令" tap only removes it. `sendText`'s `replyKeyboard` option is replaced by `removeKeyboard`.

- Claude Code topics: new `/status` (model and effort, directory, session, turns, context use, rate limits, cost), `/model` (Opus / Sonnet / Haiku buttons), `/effort` (low…max buttons) and `/commands` (your skills and plugin commands as buttons). `/model` and `/effort` run Claude Code's own `/model <name>` and `/effort <level>`, which also save the choice as the default for new sessions; unanswered menus are taken back after 5 minutes.

- Codex support: the gateway connects to Codex's shared app-server (WebSocket on `~/.codex/app-server-control/app-server-control.sock`) and serves each loaded terminal thread of a directory enabled with `a2t enable codex` in its own topic of the Codex Bot's forum group. Prompts become turns (steered into a running turn), final answers of every turn go to the topic, `/stop`, `/compact` and `/usage` map to app-server requests; nothing is installed into Codex. `a2t setup|enable|disable|status codex` and `install.sh --codex`. New dependency: `ws`. Thin-mode commands are now per agent (the "/" menu and the "unsupported" reply list only what the agent supports).

- Removed Pi's `/tg-forum` (its `retry` went with 4b's gateway; the status bar, `/tg → 🧵 Online sessions` and `a2t status` cover what was left).

- `a2t` manages Bots and folders; agents no longer do. `a2t setup pi|claude` requires your Telegram user ID, and pairing (pairing codes, `/pair`) is removed: without a user ID the gateway does not poll that Bot. Pi's `/tg` drops the Bots and Project items (and their add/update/remove/pairing/connect flows); it keeps Commands, Config, Online sessions and Debug info. An old per-folder `enabled: false` is ignored. `a2t disable` now drops a running session within about 10 seconds and says so in its topic; after `a2t enable` it comes back within about 5 seconds (refused sessions retry every 5 seconds) without a restart and announces itself in the topic again; the notice names the directory (`~/…`). `a2t setup` replaces the old Bot only after every answer checked out, so a typo keeps the old one.

- Pi now joins the same long-lived gateway as Claude Code: one systemd user service `agent2telegram-gateway` (replaces `agent2telegram-claude`) polls every agent's Bot and hands each directory's topic to its online session over a Unix socket (`~/.agent2telegram/<agent>/gateway.sock`). Pi receives the raw updates and still answers Telegram itself. Removed from Pi: leader election between instances, local forwarding, history replay, instance switching, private-chat mode, the Telegram `!`/`!!` Shell entry, and the `/tg` Config items Thinking and Shell confirm; `/tg` Project no longer picks a Bot (each agent uses its default Bot). When a session connects, the gateway reopens its recorded topic (closed → reopened, deleted → recreated once; other errors keep the topic) for Pi and Claude Code alike.

- One agent, one Bot: adding a second Bot to an agent is refused (`/tg → Bots` offers ➕ Add bot only while there is none; replace with `a2t setup pi`). The ⭐ Default bot submenu and per-folder Bot binding flows are removed; an old per-folder `botId` is ignored, so Pi and the gateway always use the same Bot.

- Renamed to **agent2telegram**. One-line install/upgrade (`install.sh`) and the `a2t` command (`status`, `setup`, `enable`/`disable` per directory, `gateway`, `migrate`, `uninstall`). Everything lives under `~/.agent2telegram/`; Pi's Telegram data moves there from `~/.pi/agent` (read in place until `a2t migrate --apply`), per-directory Pi bindings are stored centrally instead of `<dir>/.pi/telegram.json`, uploads go to `~/.agent2telegram/cache/uploads/`. `/tg-setup` is replaced by `a2t enable pi`.

- Claude Code support: a Claude Code plugin (mod) plus one long-lived gateway per Bot (`agent2telegram-claude` systemd user service). Each enabled directory gets its own forum topic; prompts, final answers, typing, `/stop`, `/compact`, `/clear`, `/usage`, `/restart` (tmux, resumes the same session with its original flags); permission dialogs and AskUserQuestion are answered first-wins from the terminal or Telegram.

- A Bot is claimed by one agent (`~/.agent2telegram/bots/`); the Claude gateway refuses a Bot claimed by another agent or used by a live Pi.

- Forum mode: an unpaired Bot now accepts `/pair <code>` in a private chat with the Bot (previously every update was dropped before pairing could run, so a forum Bot could never be paired from Telegram). Group messages stay ignored until a user is paired.

- Pairing codes now expire 10 minutes after creation and are cancelled after 5 wrong `/pair` attempts; `/pair` is accepted only in a private chat. Codes stored without an expiry (older configs) count as expired and are replaced at startup for unpaired bots.

- Stop sending the streaming `🤖 正在输出…` preview in Telegram: intermediate notes followed by tool calls no longer flash and disappear. Final answers are sent whole after each reply ends; the typing action and `/status` still show that Pi is working.

- `restart-helper.mjs` accepts a job without a session file and then types plain `cd <dir> && pi`; `/restart` still always passes its session file. The user-level `/tg-setup` extension now reuses this helper to restart Pi automatically (no confirmation) after writing a new project entry.

- In forum mode, hide global `Bots`/`Project` maintenance only from Telegram `/tg`; SSH `/tg` now keeps those entries available for bot replacement and project binding.

- Hide the merged Telegram `⚙️ 过程` message (thinking summaries, tool start/update lines, and intermediate assistant text) so final answers do not race with a process bubble. Explicit brief tool failures and `full` tool results remain visible as standalone messages.

- When a Telegram command has no argument but its extension exposes fixed argument completions, show those choices as an interactive menu and dispatch the selected value; explicit arguments still execute directly. This makes `/ultrafast` open its `on`/`off`/`toggle`/`status`/`help` menu. Existing required custom-text commands such as `/import` and `/cd` continue to use their input prompts; optional-argument commands keep their no-argument behavior.

- Add a "⭐ 设为默认：关/开" footer toggle to the Telegram `/model` and `/thinking` lists. With it on, tapping a row moves the cursor there and sends ctrl+s, Pi's own `app.models.save` / `app.thinking.save`, which saves the default and applies it to the session. The saved default is marked "(默认)". `/thinking` (`ThinkingSelectorComponent`) is now read by the pi-list adapter from its inner `SelectList`.
- The input-area command keyboard is no longer `is_persistent`, so it stops popping up whenever the system keyboard is hidden; open it from the keyboard icon.

- Shorten the attachment block sent to the model to one line per attachment (local path, original file name for documents, or the save failure reason); drop the photo frame count and Telegram file IDs. A successful save no longer posts a Telegram receipt; a failed save still posts "⚠️ 附件未保存".
- Save incoming Telegram attachments under `${XDG_CACHE_HOME:-~/.cache}/pi-telegram/uploads/<launch dir name>/` (0700 dir, 0600 files) instead of the project directory; nothing is cleaned automatically. Hide SSH-only `login`, `logout`, `tg_setup` and `tg_forum`, and the terminal-bound `scoped_models` (Ctrl+P cycle only), from the BotMenu, and treat `/tg-setup` as SSH-only in forum mode.
- Add a reply keyboard, attached to the forum "已接入" notice, because phone clients show no `/` command icon in groups and the Bot API cannot add one there (`setChatMenuButton` is private-chat only). The keyboard holds every synced menu command as a `/name` button (3 per row, capped at 99, menu order); tapping one sends that command. The notice waits for the menu sync so the keyboard is complete. A tap auto-replies to the notice in groups; that reply is not passed to the model as a quote. The earlier single "📋 命令" button now answers with the full keyboard, and stale `tgplus:cmds:` list pages answer "已过期". `sendText` accepts `replyKeyboard` rows, attached to the first chunk only, and skips the rich-message path for that send.
- Show Chinese BotMenu descriptions for the plugin's own and Pi 1.4.0's built-in commands (a fixed table that overrides the host's English text); commands of other extensions keep their own description. The SSH-only `/tg-forum` is no longer listed in the BotMenu (sending it still gets the SSH notice), and its description is now Chinese.
- Add `/restart` (Telegram and SSH, runs at once without a confirmation): an online Pi in a tmux pane exits and a detached helper (`lib/pi/restart-helper.mjs`) waits for it to end, checks the pane is back at a shell and types `cd <cwd> && pi --session <current session file>` (single-quoted). Refused outside tmux, with `--no-session`, or while busy/queued. The update cursor is committed first so the restarted Pi does not run `/restart` again. Failures are appended to `tg-runtime/restart.jsonl`; nothing is retried. Because session capture replaces the runner's shutdown handler with a notice, `/restart` calls the mode's original handler, saved at bind time for the active session only, and refuses up front when it is unavailable.
- Remove `/quit` and `/exit` from Telegram: they are no longer registered or listed in the BotMenu. Sending them gets a notice and is never forwarded to the host or the model. Pi's own terminal `/quit` is unchanged. Previously the Telegram commands only showed the shutdown notice and never exited.
- One forum topic per Pi launch directory (`realpath(cwd)`), stored in `tg-runtime/<tokenHash>/topics.json` under the state lock. `/new`, fork, resume and later Pi processes in the same directory reuse it and post a session separator. Closed topics are reopened; a confirmed-deleted topic is recreated once; an unknown create result or unreadable map still requires `/tg-forum retry`. A second online Pi in the same directory is not connected. Topic names are the home-relative path. Old per-session bindings seed the map once; new bindings are no longer appended to sessions. Both Pi processes must restart together (heartbeat registration gained `cwdKey`). Existing topics are not renamed.
- Stop prefixing every forum-topic message with a `[telegram quoted message]` block for the implicit topic-creation reply (`reply_to_message.message_id === message_thread_id`). Real replies inside a topic keep their quote context.
- Bot replies in forum topics no longer quote the user's message (`reply_parameters`); topic targeting relies on `message_thread_id` only, as in private mode.
- Add `/context-budget` (Telegram `/context_budget`) with one shared local/remote menu for per-model context windows and compaction thresholds. Read Pi's cached authenticated chat-model availability; persist only project `context-budget.json`, confirm edits, verify live values, and defer reset until reload.
- Bound the budget model picker with the SDK's scrolling `SelectList`, retaining selection on terminal resize and using the existing Telegram adapter/pagination. Keep unlisted saved rules in a separate removal-only view, recheck availability before edits are committed, and leave runtime status independent of the picker filter. Add large-list, regular/fullscreen layout and simulated dual-end regression tests; no Pi core or shared bridge changes.
- Use a Pi 1.4.0 instance-only, reversible compaction-reserve getter adapter: ordinary settings saves must not erase the budget. Preserve Provider behavior and native settings; reject stale sessions, conflicting overrides and concurrent file edits. This is version-specific compatibility code, not an official cross-version extension hook.
- Add offline data/runtime/command and forum-routing regression coverage. No live-host/Telegram acceptance or automatic migration/deletion of old settings is implied.
- No npm publication or release tag is authorized. The links below identify source targets, not proof of a pushed release.

## [0.1.0] — 2026-10-27 (local offline candidate)

- Forked `pi-telegram-plus` at `50d39ff9b2e0ad60d165920956a5bd92ff078891`; retain the upstream author and MIT declaration.
- Add per-session forum-topic bindings using public Pi custom entries and local authenticated multi-instance update forwarding.
- Separate the Bot's single polling role from each online session's complete sending/UI/file pipeline; fence stale generations and duplicate claims/updates.
- Add non-blocking, rate-limited assistant text previews (up to the last 600 characters), replace them with complete final answers, and reject stale-generation continuations.
- Require cursor persistence before forum forwarding; explain non-execution on a failed checkpoint. Add offline entry, real SessionManager persistence and independent Node-peer routing tests plus a credential-isolated `check:offline` runner.
- Resume the same topic; new/fork/clone create new topics; deleted topics and unknown creation results require explicit SSH recovery.
- Mirror non-sensitive local dialogs into their bound topic; keep credentials/login/maintenance in SSH, prohibit group shell entry, and confirm sharing/exit.
- Preserve legacy private-chat mode when no `forumChatId` is configured. Target Pi 1.4.0; real Telegram and live-host acceptance remain separate from offline tests.
- Disable inherited npm-publishing jobs. GitHub synchronization and deployment require their own approval.

## Upstream historical snapshot

The remaining sections are retained upstream history, not compatibility or verification claims for this fork.

Notable changes to `pi-telegram-plus`. Versions follow the published npm releases;
dates are the publish dates from the npm registry.

This file is a user-facing summary: what changed, and what it means for you. Design
rationale and investigation detail live in the linked docs and in the commit messages,
which are written to stand on their own. Generate a starting draft for a new release with
`npm run changelog:draft`.

Write entries under `## [Unreleased]` as you go. Releasing moves that section under the
new version number automatically — `npm run changelog:roll` locally, or as part of the
publish workflow — and re-points the `[Unreleased]` link. `npm run changelog:check` fails
if this file does not describe the version in `package.json`, so a release whose notes are
missing or mislabelled cannot be published.

## [Upstream snapshot]

Telegram now behaves like the host's own terminal: host commands run in the host, host dialogs appear in
the chat as buttons, and either side can answer them. This release drops a large amount of plugin-side
reimplementation and several settings, so read **Breaking changes** before upgrading.

### Breaking changes

- **Only pi `1.4.0` and OMP `18.12.x` are supported.** On any other version, or when the version cannot be
  read, the extension refuses to start, shows the reason in the status line, and answers Telegram
  messages with it. The multi-version compatibility matrix (`test:pi-versions`, `compat:gen`,
  `compat:check`, `docs/compat-results.json`) is gone.
- **The `tuiBridge` setting is removed.** There is one mode: the host draws its own dialogs and the plugin
  brings them to Telegram. An old `tuiBridge` value in a config file is ignored with a warning.
- **The flat `/tg-*` commands are removed.** Everything lives in the `/tg` menu; typing an old `/tg-*`
  command gets a pointer to `/tg`.
- **The plugin no longer reimplements host commands.** `/model`, `/scoped-models`, `/settings`, `/login`,
  `/logout`, `/session`, `/name`, `/resume`, `/tree`, `/fork`, `/clone`, `/compact`, `/export`, `/share`,
  `/changelog` and every other host command are submitted to the host and run there; their pickers and
  prompts reach Telegram as described under **Added**.
- **`/debug` belongs to the host.** The plugin's own debug report moved to `/tg` → 🛠 Debug info.
- **All plugin text is in English** (buttons, menus, notices, dialog titles).
- **`/tg` menu layout.** Bots: ➕ Add bot, Bot list (Update / Pairing / Remove per bot), ⭐ Default bot.
  Project: the bound bot and the real connection state (🟢 Connected, 🔄 Connecting, 🟡 In use by another
  instance, ⚪ Disconnected) instead of `Enabled: ● on / ○ off`.

### Added

- **Host dialogs in Telegram.** A dialog raised by a command or turn started from Telegram is drawn by the
  host in the terminal and shown in the chat at the same time; whoever answers first wins, and the other
  side's dialog or keyboard is withdrawn.
  - Extension `select` / `confirm` / `input` (both hosts) and OMP's `editor`, `ask` tool and tool
    approvals are answered by handing the value straight to the waiting call and closing the host's copy
    through its cancel signal - no simulated keystrokes.
  - pi's built-in pickers (models, scoped models, sessions, session tree, fork/clone messages, settings
    with search and submenus, project trust, login providers) are read from the components' own fields.
  - OMP's built-in pickers and settings pages (including `/model`'s role assignment step) are read from
    the components' semantic description and answered with structured events.
  - OMP lists show their tabs, scopes and action bar as buttons (for example `/tree`'s Default / No tools /
    User only / Labeled / All filters and its Switch / Summarize / Label actions), and text sent to a
    searchable list becomes its search term. An empty list keeps these buttons, so a filter that hides
    every entry can still be switched.
  - Every OMP settings control can be changed from the chat: on/off and choice rows, numbers (a short
    range cycles, a long one opens an input), text (secret rows are masked), multi-select and action rows.
    Only key bindings stay in the terminal. While a search is active the page shows only the matches.
  - OMP's own text prompts, such as the API key field of `/login`, are answered from the chat; key-like
    fields are treated as secrets.
  - OMP's settings page takes a typed word as its search term, so the chat can start a search the way
    the terminal does ("Type to search").
  - A dialog the plugin cannot model gets a plain "answer it in the terminal" notice with one Cancel
    button; the plugin never mirrors screen text or guesses keys.
  - An open dialog follows late changes in the terminal (for example a list that loads after it opens).
- **`!` / `!!` shell commands run through the host**, so extensions that guard shell commands see them;
  the **Shell confirm** policy still applies, and the final output is sent once the command finishes.
- **`/export` sends the exported session file** back to the chat (HTML and JSONL).
- **`/quit` and `/exit` ask for confirmation** from Telegram; `/hotkeys` explains how to use the chat
  instead of listing terminal keys.
- **Pairing page** under `/tg` → Bots → Bot list → <bot> → Pairing: show the pairing code, issue a new
  one, or unpair.
- **`npm run test:e2e:state`**: does the same operation once in the terminal and once from Telegram on
  fresh hosts and checks that the resulting host state matches.

### Changed

- **Project disconnect sticks.** Disconnecting in `/tg` → Project is saved (also for projects that use the
  default bot) and survives restarts; the instance hands over to another pi instance immediately. You
  reconnect from the terminal with `/tg`.
- **Text sent while a dialog is open** goes to the dialog when it takes text (input fields, searchable
  lists); otherwise the chat is told a dialog is waiting instead of the text becoming a prompt. A new
  command from the same chat closes that chat's open dialog first.
- **E2E suites skip commands that reach external services** (`/share`, `/collab`, `/join`, `/leave`,
  `/update`, `/upgrade`).
- **`/tg` → Config → Thinking level is shown on OMP only.** pi has its own `/thinking` picker, which now
  reaches Telegram directly.

### Fixed

- **Secrets are masked everywhere the plugin sends text**: dialog text and buttons, command output,
  assistant replies (including code blocks sent as files and Rich Messages), tool hints and plugin
  notices. Masking runs before HTML conversion, so keys containing `&`, `<` or `>` are caught. Secrets
  typed into the plugin's own secret prompts are tracked too, and everything is forgotten when a new
  session starts.
- **Commands that replace the session are not run twice.** The Telegram update cursor is saved before a
  command is handed to the host.
- **`/new` and `/reload` report their result.** Both replace the plugin's runtime, which discards any
  message the old one still had queued; the result now travels to the new runtime and is sent from there.
- **OMP `/clear` and `/delete` report their result** instead of an empty reply.
- **Telegram returns to the first page** when a dialog swaps in a different list (OMP model roles).
- **A settings page's sub-input behaves like a dialog of its own.** A value typed into OMP's secret
  settings row is deleted from the chat and masked like any other secret; a value the host refuses is
  reported instead of typed into the terminal behind the dialog, and the field stays open for a retry;
  a row whose change the host dropped no longer reports a successful press. Reopening the settings page
  starts on the rows instead of the input the previous visit left open.
- **Dialogs with many buttons are delivered.** Footer buttons wrap at three per row; Telegram rejects a row
  of more than eight, which used to make lists like OMP `/agents` never appear in the chat.
- **OMP sub-agents no longer reach Telegram or take the main connection down.** OMP re-runs the extension
  factory for every sub-agent session in the same process. The sub-agent's messages were forwarded to the
  chat, and the factory tore down the main session's Telegram runtime, so replies stopped arriving after a
  sub-agent ran. Sub-agent sessions are now inert, stop the timers their factory run started, and only the
  main session owns the runtime. (pi has no
  built-in sub-agents. A third-party extension that opens a nested session through the SDK would load the
  plugin again, and pi gives the plugin no way to tell that session apart; this is not handled.)
- **OMP dialogs no longer fail with `Maximum call stack size exceeded` after a long session.** The host hands
  out a fresh wrapper function every time a dialog method is read, so the plugin's "already wrapped" check
  never matched and it added another layer to `ask`, `approve`, `select` and the other dialog methods every
  second. After roughly 3000 checks (about 50 minutes) the next `ask` overflowed the stack. Each focus tracker
  now records what it has wrapped, so it wraps a method once; a tracker created when the plugin runtime is
  rebuilt (`/new`, `/reload`) still installs its own hooks.
- **OMP `/login` shows its sign-in dialog in Telegram.** The link, the instructions, the device code and
  the "Waiting for browser authentication…" status now appear for browser sign-ins, and the key prompt with
  the link appears for API-key providers such as DeepSeek, each with a Cancel button. The key you paste is
  passed to the host, never echoed back, and your message with it is deleted from the chat. Before, the
  dialog was filed under "progress" and never reached Telegram at all.
- **Telegram `!` commands always report their result, and no longer leave their text in the terminal's
  input box** (#17).
  - A `!` sent while the agent was replying ran in the host, but the host parks its output in the
    pending area until the next prompt, where the plugin did not look, so the result never reached
    Telegram. The plugin now picks it up there and sends it as soon as the command finishes.
  - A second `!` sent while the first was still running was refused by the host, and the first command's
    output ended up on the second command's message. Like the terminal, the plugin now refuses it up front
    with "A bash command is already running. Wait for it to finish, or send /stop to cancel it.", and the
    first command keeps its own result.
  - When the input box was empty before the command, the command text was left in it afterwards. The
    previous input is now restored either way; text you type while the command runs is kept.
- **`sendChatAction` honors a custom Bot API endpoint** (`apiBase` / `PI_TELEGRAM_API_BASE`). The typing
  indicator was always sent to the public endpoint. Thanks to BotoVed (#12).
- Several dialog, focus and output-capture fixes found by the end-to-end suites on both hosts.

## [0.0.12] — 2026-10-19

### Fixed

- **A shared cursor that sat past the end of the bot's `update_id` stream could never
  recover, so polling permanently asked for updates that do not exist.** Every cursor write
  is a monotonic max, so a `lastUpdateId` seeded from an update-id sequence the bot no longer
  belongs to — a re-created bot, a token reused for another bot, or an intermediary that
  assigns its own ids — was unreachable from below. Observed live: the cursor held
  `636583913` while the bot's stream was at `541383987`, and every poll asked for
  `636583914`. Messages still arrived only because the endpoint in use ignores an
  out-of-range offset; the documented contract is to return nothing, so the same state
  silently drops every message on a strict Bot API server. Polling now treats a delivered
  update below the offset it asked for as proof the cursor is foreign, logs `poll cursor is
  ahead of the update stream; rewinding`, and rewinds both the shared cursor and the project
  binding to one below the delivered update before handling the batch. A second signal
  covers the server that answers out-of-range requests with nothing at all (the documented
  contract): once per start, polling asks for the unconfirmed backlog with `offset: 0`,
  which confirms nothing, and rewinds if that backlog sits below the stored cursor.
- **Every Telegram message answered "π session is not ready yet." under OMP
  (`@oh-my-pi/pi-coding-agent`).** OMP's `AgentSession` has no `bindExtensions()`, so the
  extension loaded with `session capture disabled` and never held a session to drive. A
  `/pair <code>` reply still succeeded — pairing resolves before a session is needed — which
  made the failure look like a pairing bug. Capture now falls back to OMP's process-global
  agent registry, which holds the live top-level session.
  See [compatibility.md](docs/compatibility.md#omp-oh-my-pi-pi-coding-agent).
- **Released versions were shipped with their notes still labelled `[Unreleased]`.**
  `0.0.11` was published with 42 lines of release notes sitting under `## [Unreleased]`, its
  `[Unreleased]` link still comparing from `v0.0.10`. The publish workflow bumped
  `package.json` and tagged a release, but nothing ever moved the notes into a version
  section, so the published tarball described a released version as unreleased. The release
  now rolls this file, and `npm run changelog:check` fails any release whose CHANGELOG does
  not describe the version being published.
- **`package-lock.json` stayed pinned to the previous release on `master`.** The bump job
  committed `package.json` alone, so the lockfile still read `0.0.10` while `package.json`
  read `0.0.11`. Both files are now committed together.

### Added

- **`npm run changelog:roll`** — moves `## [Unreleased]` under the current version with
  today's date, inserts a fresh `[Unreleased]`, and re-points the `[Unreleased]` link. With
  `--auto-draft` it first fills an empty `[Unreleased]` from the conventional commits since
  the last tag, so a release never waits on hand-written notes. Zero dependencies.
- **`npm run changelog:check`** — verifies the CHANGELOG describes the version in
  `package.json`, that every version section has a link reference, that no version repeats,
  and that the trailing provenance note matches the referenced tags.

### Notes

- `prepublishOnly` now also runs `npm run changelog:check`, and the publish workflow rolls
  the CHANGELOG in the same commit as the version bump, so the tag and the notes cannot
  disagree. The bump job checks out full history and tags, which the draft step requires.

## [0.0.11] — 2026-10-18

### Fixed

- **Attachments sent to a self-hosted Bot API server went to the wrong host.**
  `downloadTelegramFile` hardcoded `https://api.telegram.org/file/...` while every other
  call honoured `PI_TELEGRAM_API_BASE` / `config.apiBase`, so downloads failed and leaked
  the file path and bot token to an origin the operator had routed away from.
- **npm refused to co-install with pi `0.86.0`–`0.99.2`, `1.2.0` or `1.3.0`.** Those
  versions were never broken — the matrix passes on all of them — but gaps in the peer
  range made npm-native installs fail with `ERESOLVE`. The range is now
  `>=0.80.7 <1.4.0`. `pi install npm:pi-telegram-plus` was unaffected (no peer validation).
- **pi `0.85.0` is supported again.** It was carved out in `0.0.7` because its published
  tarball imports an undeclared `@earendil-works/pi-server`. That upstream defect is real,
  but the drift-proofing below means it no longer affects this extension.
  See [compatibility.md](docs/compatibility.md#pi-0850-the-pi-server-packaging-defect).

### Changed

- **pi `@earendil-works/pi-coding-agent` is no longer imported as a static value.** Every
  reference is now `import type` or a guarded `import()`, and the optional classes
  (`FooterComponent`, `AgentSession`, `SessionManager`) degrade to a logged no-op instead
  of failing extension load. This protects non-CLI consumers (bundlers, test harnesses)
  from upstream packaging and dependency drift — including the `pi-codemode` drift that
  breaks plain-Node imports of pi `1.0.1`–`1.1.0`. The pi CLI masked both defects anyway.
  See [compatibility.md](docs/compatibility.md#why-the-extension-survives-upstream-breakage).

### Added

- **`npm run test:e2e`** — isolated end-to-end acceptance: a real pi in `tmux` against a
  mock Telegram Bot API and mock OpenAI provider, asserting the full round trip (`getMe` →
  `getUpdates` → injected message → real pi turn → reply delivered) on five pi versions.
- **The pi version matrix covers 21 versions** (`0.80.7`–`1.3.0`), and the README
  compatibility table is now generated from recorded results instead of maintained by hand.
  See [compatibility.md](docs/compatibility.md#keeping-this-honest).

### Notes

- `prepublishOnly` (mirrored by the publish workflow) runs `npm test`, `npm run typecheck`
  and `npm run compat:check`, which fails a release if the table, the test scripts and the
  peer range disagree. The matrix and E2E run manually and are recorded with `--record`.

## [0.0.10] — 2026-10-15

### Added

- Bot registry with project-level `.pi` binding, replacing path-bound bot tokens
  (PR #11).
- `/tg` interactive menu: multi-level navigation, single-message editing in place,
  per-project `Enabled` and `Default` toggles with confirmation before a switch that
  would disconnect an unbound project.
- Markdown tables in Telegram are rendered as native Rich Messages.

### Fixed

- `/pair` now persists `allowedUserId` to the bot registry.
- `/tg-config` direct-set reuses the shared menu flows; `/tg-switch` is registered in
  the TUI again.
- The `Enabled` toggle persists correctly, and its display is binding-based.

## [0.0.9] — 2026-10-10

### Added

- Configurable Telegram Bot API base URL, for self-hosted Bot API servers.
- `main` message mode, guaranteeing main-thread delivery during background workflows
  (issue #10).
- pi `1.0.x`/`1.1.x` added to the compatibility matrix.

### Changed

- Messages and workflow rendering follow fixed TUI-parity behavior, with the earlier
  mode-based rendering removed.
- Release and publish merged into a single `workflow_dispatch` workflow, fixing
  auto-publish (the previous `GITHUB_TOKEN` tag push did not trigger a second workflow).

### Fixed

- `/thinking` no longer collides with pi `1.x`.
- Concurrent `tg.json` writes are survived, and session start never wipes the Telegram
  configuration.
- Spurious failover notice suppressed on a single-instance restart.

## [0.0.8] — 2026-10-09

- CI: added the npm publish and release workflows.

## [0.0.7] — 2026-10-09

### Fixed

- Compatibility validation made portable for Windows.
- Telegram UI routing preserved with pi `0.85` (PR #9).

## [0.0.6] — 2026-08-09

### Added

- Multi-instance Telegram management with failover and history replay (PR #8).

### Fixed

- Guarded concurrent lock acquisition against `ENOENT` during candidate directory
  cleanup.

## [0.0.5] — 2026-07-22

### Fixed

- pi `0.80` model and auth compatibility.

## [0.0.4] — 2026-07-16

### Fixed

- Telegram messages are delivered during goal runs.

## [0.0.3] — 2026-07-08

### Added

- File-based JSON Lines logging, replacing silent `catch` blocks.
- Third-party TUI dialogs bridged to Telegram without disrupting the local TUI,
  including command-enqueued goal dialogs and multi-question forms.
- Mobile-first Telegram rendering overhaul: consistent table styling across message
  splits, oversized tables sent as a single file attachment.
- Telegram commands split into global and workspace scopes.

### Fixed

- Interactive modals no longer forward to the TUI base, which had caused selections to
  stick.
- Keyboard-strip race eliminated; questionnaire single-select auto-advances.
- Plain-text retry and warning spam suppressed on network errors.

## [0.0.2] — 2026-06-10

### Added

- `/status` command with beautified HTML output, BotMenu sync, and handler tests.
- Telegram markdown rendering aligned with the TUI style.

## [0.0.1] — 2026-06-03

- Initial release: Telegram control of the pi coding agent, with command bridging,
  interactive UI, and streaming output.

[Unreleased]: https://github.com/masa168-cmd/pi-telegram-plus-ex/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/masa168-cmd/pi-telegram-plus-ex/tree/main
[Upstream snapshot]: https://github.com/jalyfeng/pi-telegram-plus/blob/50d39ff9b2e0ad60d165920956a5bd92ff078891/CHANGELOG.md
[0.0.12]: https://github.com/jalyfeng/pi-telegram-plus/compare/v0.0.11...v0.0.12
[0.0.11]: https://github.com/jalyfeng/pi-telegram-plus/compare/v0.0.10...v0.0.11
[0.0.10]: https://github.com/jalyfeng/pi-telegram-plus/compare/v0.0.9...v0.0.10
[0.0.9]: https://github.com/jalyfeng/pi-telegram-plus/compare/v0.0.8...v0.0.9
[0.0.8]: https://github.com/jalyfeng/pi-telegram-plus/compare/f2b97fa...v0.0.8
[0.0.7]: https://github.com/jalyfeng/pi-telegram-plus/compare/1ba0d32...f2b97fa
[0.0.6]: https://github.com/jalyfeng/pi-telegram-plus/compare/e084124...1ba0d32
[0.0.5]: https://github.com/jalyfeng/pi-telegram-plus/compare/e67b202...e084124
[0.0.4]: https://github.com/jalyfeng/pi-telegram-plus/compare/f5a510b...e67b202
[0.0.3]: https://github.com/jalyfeng/pi-telegram-plus/compare/f9410e7...f5a510b
[0.0.2]: https://github.com/jalyfeng/pi-telegram-plus/compare/fffc6f5...f9410e7
[0.0.1]: https://github.com/jalyfeng/pi-telegram-plus/tree/fffc6f5

<!--
     Versions linked by tag: v0.0.8, v0.0.9, v0.0.10, v0.0.11, v0.0.12; versions
     without a tag are compared by commit SHA. The v0.0.1 tag points at the
     initial commit, whose package.json still read 0.1.0, so it is linked as a
     tree, not a range. The v0.0.8 tag (bb69f57) sits one commit past the 0.0.8
     release commit (f65e372). -->
