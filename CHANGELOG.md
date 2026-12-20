# Changelog / 更新日志

本文件记录 `dsh-session-mgr` 的所有重要变更。格式遵循 [Keep a Changelog](https://keepachangelog.com/)，版本号遵循 [Semantic Versioning](https://semver.org/)。

All notable changes to `dsh-session-mgr` are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.6.12] - 2026-12-20

### 中文

#### 新增
- **工作区分组可以折叠了。** 会话管理页里的每个工作区、未分组，以及「无法读取的会话文件夹」标题列，现在都可以点击折叠／展开（列首的 ▾ 会随之转向）。折叠后只保留标题与数量，操作按钮仍按已勾选的会话生效。折叠选择保存在浏览器的 `localStorage`，下次打开页面仍会保持；也可以用键盘 Enter／空格切换。

#### 清理
- **移除过时的插件宣告。** `dsh.client.inject` 里已不存在的 `@deepseek-ai/dsh-client-runtime`（0.2.x 起就没有这个包）已删除；`peerDependencies` 里的 `react`／`react-dom` 也已移除——React 由 DSH 运行时提供，不再需要版本宣告。

#### 修复
- **「无法读取的会话文件夹」标题不再重复显示数量。** 标题文字本身已带数量，旁边又挂了一次数字徽章；现在只显示标题文字里的那一个。
- **会话标题列的「移动…」按钮失败时不再静默。** 若读取工作区列表失败，以前错误只存在状态里却没有任何画面显示（对话框没开），现在会在按钮旁显示错误消息。

### English

#### Added
- **Workspace groups can be collapsed.** Every workspace header, the ungrouped group and the "unreadable session folders" header on the session manager page now toggle collapse/expand when clicked (the ▾ marker turns accordingly). Collapsing keeps just the header and its count, and batch actions still apply to the sessions already selected. The choice is remembered in `localStorage` across reloads, and Enter/Space toggle it from the keyboard.

#### Cleanup
- **Dropped stale manifest declarations.** Removed `@deepseek-ai/dsh-client-runtime` from `dsh.client.inject` (the package has not existed since 0.2.x) and removed `react` / `react-dom` from `peerDependencies` — React is supplied by the DSH runtime, so the version declaration is no longer needed.

#### Fixes
- **The "unreadable session folders" header no longer shows its count twice.** The label already contained the number and a count badge was rendered next to it; now only the label's number shows.
- **The header "Move…" button no longer fails silently.** If loading the workspace list failed, the error was stored in state but never rendered (the dialog never opened); it is now shown beside the button.

## [0.6.11] - 2026-11-30

### 中文

#### 修复
- **汇入不会再装出同一个会话的第二份副本。** 以前汇入只检查「所选工作区的目标目录」是否已存在；如果同一个 id 已存在于本机的**另一个工作区**（典型场景：想搬移会话，或从某个工作区汇出后又汇入到别的工作区），汇入会照常成功，于是同一个 id 出现在两个 project 目录里。DSH 的 JSONL 后端要求 id 在整个 sessions 根目录内唯一，一旦重复，启动与每次会话列表都会直接抛 `duplicate JSONL session id ... appears in multiple project directories`，整个应用无法使用，只能手动搬走副本。现在汇入前会扫描整个 sessions 根目录的所有 project bucket，同 id 已存在于其他工作区就拒绝（`409 import-session-exists`），并在消息里提示改用「移动」或先删除旧副本；安装完成后还会再扫一次，万一期间有并发写入第二份就回滚本次安装。界面上的错误消息也同步说明这个情况。([#11](https://github.com/mienfong/dsh-session-mgr/issues/11)，感谢 @sxyysh 回报)

### English

#### Fixes
- **An import can no longer install a second copy of the same session.** The import used to check only whether the destination directory for the selected workspace existed. When the same id already lived in **another workspace** on the same machine — the usual case being a user who meant to move the session, or who exported it from one workspace and re-imported it into another — the import succeeded and the id ended up in two project directories. DSH's JSONL backend requires an id to be unique across the entire sessions root; with a duplicate, startup and every session listing throw `duplicate JSONL session id ... appears in multiple project directories`, leaving the whole app unusable until the extra copy is removed by hand. The import now scans every project bucket under the sessions root first and refuses with `409 import-session-exists` when the id lives in another workspace, pointing at Move instead (or asking to delete the existing copy); after installing, it scans again and rolls the install back if a concurrent writer added a second copy in the meantime. The UI's error message now explains this case too. ([#11](https://github.com/mienfong/dsh-session-mgr/issues/11), thanks @sxyysh)

## [0.6.10] - 2026-11-17

### 中文

#### 新增
- **界面显示版本号。** 设置页标题旁与「移动」对话框底部会显示当前版本（`v0.6.10`）。版本号由 host 半边读取自身的 `package.json` 提供，因此升级后不用进 profile 目录确认，也不会随发版忘记更新。

#### 修复
- **参数错误不再以 500 返回。** 缺少 `sessionId`／目标路径、会话不存在、会话正在运行、备份撞名这类「调用方的问题」以前一律回 500，浏览器控制台与日志里看起来像服务器崩了。现在分别返回 `400`／`404`／`409`，只有真正的内部失败（服务不可用、导出校验失败等）仍为 500。界面行为不受影响（前端本来就按 JSON 里的 `error.code` 显示消息）。
- **汇出包自相矛盾时不再装出「隐形会话」。** 如果包内 `manifest.json` 的 `sessionId` 与会话日志 header 里的 `id` 不一致，以前会照 manifest 的 id 建目录、日志却带着另一个 id——DSH 侧边栏按日志 id 列出、点开却定位不到，插件也管不了（列表里两个 id 都查不到）。现在会在写入后校验每个日志 header 的 id，不一致就整个回滚并返回 `import-session-mismatch`。
- **手动压缩的会话文件夹也能汇入了。** 没有 `manifest.json` 的包会按日志档名回推会话身份，但以前只认得旧档名 `session.jsonl`（及其 `.zstd`）；现代 DSH 写的是 `session.v4.jsonl`，这类文件夹会被误判成「缺 manifest」而拒绝。现在会找出包内最新世代的正规日志档。
- **汇入的会话不会再因为 header 缺 `isSeeded` 而变成「无法读取」。** 手工或第三方工具产出的包可能省略 header 的 `isSeeded` 字段；DSH 的会话语义要求这个字段，缺了就把整个会话目录列为 unreadable（列表里看不到、插件也管不了）。汇入时会在 header 补上 `isSeeded: false`（已有的值不覆盖）。
- **汇入包不能再借 `manifest.json` 把文件写到会话目录之外。** 手工建立的文件夹包可以自订 `logName`；带路径分隔符的名字会让汇入把日志写到目标会话目录之外的项目目錄，而一个残留的 `*.jsonl*` 档足以让 DSH 判定整个 sessions 根目录不合法——之后所有会话列表都回 500。现在 `logName` 必须是单纯的档名且符合日志档名格式，否则整包拒绝（`import-invalid-package`）；写入端另做一次检查作为防线。
- **包里声明却缺失的附件会在汇入时报告。** `manifest.json` 列出的附件若实际不在压缩包内，以前汇入静默成功、只还原了剩下的档案，直到还原后的会话第一次送出图片才报 `ATTACHMENT_NOT_FOUND`。现在汇入结果会带上 `missingAttachments`，界面在成功消息里一并警告（与备份端的同类警告对称）。
- **启动中的会话列表形状一致。** harness 服务尚未就绪时 `/list` 回传的降级结果以前少了 `unreadable`／`backupDefaultDir`／`version` 三个栏位，设定页标题旁会短暂出现一个空的 `v`。现在降级结果与正常结果形状完全相同。
- **删除后再汇入同一个会话，不会再装进多一层项目目录。** 以前汇入会从 registry 残留的 header 推导 sessions 根目录，少算一层，导致「备份 → 删除 → 汇入」以及「重复汇入同一个包」把会话装到 `<专案目录>/<专案目录>/<会话>`：列表里看不到、又被当成无法读取的会话，而「会话已存在」的防护也因为落到新路径而失效。现在会正确推导根目录，删除时也一并清掉 registry 里的 header／路径索引，重复汇入会如预期回 `409 import-session-exists`。
- **日志档名指向目录时回 400，不再是原始 EISDIR 500。** 手工包的 `logName` 可能刚好与包内一个目录同名；以前读取时抛出未处理的 `EISDIR`，现在安装前会确认它是普通档案，否则以 `import-invalid-package` 拒绝。
- **备份目标其实是个档案时回 400 `backup-dir-not-dir`，不再是原始 EEXIST 500。** 建立备份资料夹失败的常见情况（同名档案已存在、没有写入权限）现在都归一成同一个用户可读的错误码。

### English

#### Added
- **The UI shows its own version.** The settings page title and the move dialog's footer display the running version (`v0.6.10`). The host half reads it from the plugin's own `package.json`, so an upgrade can be confirmed without digging through the profile directory and it cannot drift at release time.

#### Fixes
- **Bad requests no longer answer 500.** A missing `sessionId` or destination, an unknown session, a running session, or a backup name collision used to look like a server crash in the browser console and logs. They now return `400` / `404` / `409`; only genuine internal failures (unavailable services, export verification) stay 500. The UI is unaffected (it already renders the JSON `error.code`).
- **A self-contradictory package no longer installs a "ghost" session.** When `manifest.json`'s `sessionId` disagreed with the `id` in the packaged session log's header, the import used to create a directory named after the manifest id while the log carried the other id: DSH's sidebar listed the log id but could not open it, and the plugin could manage neither id (both were missing from its list). Every installed log's header id is now verified after writing, and a mismatch rolls the whole import back with `import-session-mismatch`.
- **Hand-zipped session folders import again.** A package without `manifest.json` derives the session identity from its log file name, but only the legacy `session.jsonl` (and its `.zstd` variant) was recognised; the generation file name a modern DSH writes (`session.v4.jsonl`) was rejected as "missing manifest". The newest canonical generation in the package is now used.
- **An imported session can no longer be "unreadable" because its header lacks `isSeeded`.** A package produced by hand or by a third-party tool may omit the header's `isSeeded` field; the session backend requires it and lists the whole session folder as unreadable without it (invisible in the list, unmanageable by the plugin). The import now fills it in as `isSeeded: false` and never overwrites an existing value.
- **A package can no longer use `manifest.json` to write files outside the session directory.** A hand-built folder package may name its log freely; a `logName` containing a path separator made the import write that log into the project folder instead of the session directory, and one stray `*.jsonl*` file is enough for DSH to reject the WHOLE sessions root — every later listing then answers 500. `logName` must now be a bare file name in the canonical log format, otherwise the package is refused (`import-invalid-package`); the install also re-checks the name as a second line of defence.
- **Attachments a package lists but does not carry are reported on import.** A manifest whose `attachments` entries were missing from the archive used to import silently, restoring only the files that were present; the restored session then failed with `ATTACHMENT_NOT_FOUND` on its first send. The import result now carries `missingAttachments` and the UI warns in the success message (symmetric with the backup-side warning).
- **The session listing has one shape while the harness starts up.** The degraded `/list` response returned before the services were ready used to omit `unreadable`, `backupDefaultDir` and `version`, which briefly rendered an empty `v` beside the settings title. It now returns exactly the same shape as a full listing.
- **Delete then re-import no longer nests a session one project deep.** The import derived the sessions root from a header the registry still remembered and stopped one directory too high, so "backup → delete → import" and importing the same package twice installed the session under `<project>/<project>/<session>`: invisible to the list, reported as unreadable, and the "already exists" guard never fired because the nested path was new. The root is now derived correctly and a delete also drops the registry's header/path index, so a repeated import answers `409 import-session-exists` as intended.
- **A log name that points at a directory answers 400 instead of a raw EISDIR 500.** A hand-built package can name its `logName` after a directory it also contains; reading it used to throw an unhandled `EISDIR`. The import now requires a regular file and refuses with `import-invalid-package` otherwise.
- **A backup folder that is actually a file answers 400 `backup-dir-not-dir` instead of a raw EEXIST 500.** The common ways to fail creating the backup folder (a file with that name exists, no write permission) now map to one readable code.

## [0.6.9] - 2026-11-14

### 中文

#### 修复
- **移动「已打开但闲置」的会话后，它不再变成僵尸。** 以前只把会话从内存的 session store 逐出，它的 Agent 仍留在 agent registry 里，会拿着搬移前的 `cwd` 与旧事件继续「接收」后续提示——提示看似被接受，实际上既不回覆也不写入磁盘。现在会先注销 Agent 再逐出会话，下次打开会从改写后的磁盘 header 重新开始。感谢 [@deathbypain](https://github.com/deathbypain) 回报并修复（[#8](https://github.com/mienfong/dsh-session-mgr/issues/8) / [#7](https://github.com/mienfong/dsh-session-mgr/pull/7)）。
- **DSH 0.2.2+ 上，会话标题栏的「移动」对话框不再被裁掉。** 0.2.2 起标题栏是自带 clipping 的容器，插件原本的 `position: fixed` 覆盖层被裁掉而看不见；现在改用应用提供的 portaled Modal 渲染。若较旧的 DSH 没有该模组，仍回退到原本的覆盖层（不会因此载入失败）。感谢 [@deathbypain](https://github.com/deathbypain) 回报并修复（[#10](https://github.com/mienfong/dsh-session-mgr/issues/10) / [#9](https://github.com/mienfong/dsh-session-mgr/pull/9)）。

#### 变更
- 安全说明补充「移动时会一并注销 Agent」；`detachLive` 现在导出并附回归测试（`scripts/test-move.mjs`）。

### English

#### Fixes
- **A session moved while open-but-idle no longer turns into a zombie.** Previously only the session was evicted from the in-memory session store, while its Agent stayed in the agent registry and kept "accepting" later prompts against its pre-move `cwd` and stale event history — the prompts looked accepted but produced no reply and nothing was persisted. The Agent is now unregistered before the session is evicted, so the next open resumes from the rewritten on-disk header. Reported and fixed by [@deathbypain](https://github.com/deathbypain) ([#8](https://github.com/mienfong/dsh-session-mgr/issues/8) / [#7](https://github.com/mienfong/dsh-session-mgr/pull/7)).
- **On DSH 0.2.2+ the move dialog in the conversation header is no longer clipped away.** Since 0.2.2 the header is its own clipped container, so the plugin's `position: fixed` overlay was invisible; it now renders through the app's portaled Modal primitive. Harness builds without that module fall back to the plugin's own overlay instead of failing to load. Reported and fixed by [@deathbypain](https://github.com/deathbypain) ([#10](https://github.com/mienfong/dsh-session-mgr/issues/10) / [#9](https://github.com/mienfong/dsh-session-mgr/pull/9)).

#### Changed
- Safety notes now say the Agent is unregistered on move; `detachLive` is exported and covered by a regression test (`scripts/test-move.mjs`).

## [0.6.8] - 2026-10-04

### 中文

#### 文档
- 安装说明改以 **npm 为首选**：`dsh plugin --profile web add dsh-session-mgr`；从本仓库（`file:`）或手动放进 `node_modules` 仍为备选。
- 贡献指南写明 PR 政策：欢迎直接送 PR，我们会**先审查再决定是否并入 `main`**（以 [@ron0115](https://github.com/ron0115) 的 [#3](https://github.com/mienfong/dsh-session-mgr/pull/3) 为范例）。
- 贡献者表补上 [@kaschey9](https://github.com/kaschey9) 的 [#4](https://github.com/mienfong/dsh-session-mgr/issues/4) / [#5](https://github.com/mienfong/dsh-session-mgr/issues/5) / [#6](https://github.com/mienfong/dsh-session-mgr/issues/6)（连同 #1 / #2 共 5 张回報）。
- 精简 0.6.7 的说明文字：只陈述改了什么，不再标注发现途径；深入原理与量测数据保留在对应的 commit 讯息里。

本版**没有代码变更**，只有文件与打包内容。

### English

#### Docs
- Installation now leads with **npm**: `dsh plugin --profile web add dsh-session-mgr`; installing from a checkout (`file:`) or manually into `node_modules` stays as alternatives.
- The contributing guide states the pull-request policy: send a PR directly and we review it before deciding whether to merge into `main` (the model is [@ron0115](https://github.com/ron0115)'s [#3](https://github.com/mienfong/dsh-session-mgr/pull/3)).
- The contributor table now credits [@kaschey9](https://github.com/kaschey9)'s [#4](https://github.com/mienfong/dsh-session-mgr/issues/4), [#5](https://github.com/mienfong/dsh-session-mgr/issues/5) and [#6](https://github.com/mienfong/dsh-session-mgr/issues/6) alongside #1 and #2 — five reports in total.
- Tightened the 0.6.7 notes: they state what changed without labelling how it was found; the deeper rationale and the measurements stay in the corresponding commit messages.

This release contains **no code changes**, only documentation and package contents.

## [0.6.7] - 2026-10-04

### 中文

#### 修复
- 升级后尚未打开过的会话不再被误判为档案遗失（备份/移动曾回 `artifact-missing`）—— 日志解析改以目录中**最新实际存在**的世代为准。感谢 [@kaschey9](https://github.com/mienfong/dsh-session-mgr/issues/4)（[#4](https://github.com/mienfong/dsh-session-mgr/issues/4)）。
- 移动后侧边栏不再掉标题 —— 移动成功后会重新绑定投影快取记录的 `cwd`。感谢 [@kaschey9](https://github.com/mienfong/dsh-session-mgr/issues/5)（[#5](https://github.com/mienfong/dsh-session-mgr/issues/5)）。
- 删除会话时会一并回收它的投影快取记录，不再累积孤儿。感谢 [@kaschey9](https://github.com/mienfong/dsh-session-mgr/issues/6)（[#6](https://github.com/mienfong/dsh-session-mgr/issues/6)）。
- 归档状态不再在「备份 → 删除 → 汇入」之后遗失。
- 备份会回报「引用但本机已不存在」的附件（`missingAttachments`），不再等到还原后第一次发送才失败。
- 取消归档改为幂等（`ok` / `changed: false`，不再回 500）。
- 读不出日志的会话不再隐形：`/list` 回报 `unreadable`，设定页可删除它。
- 并发的移动/删除竞争改为回 `artifact-missing`，不再抛原始 `ENOENT`；备份的「同名拒绝覆盖」改为原子。
- 标题查询失败不再被永久记为「没有标题」；注册表索引落后时不再误报 `artifact-missing`。
- 补齐 `err.unsafe-archive-member` 三语讯息，移除两个死键。

#### 变更
- 单笔操作不再扫描全部会话：300 个会话时 backup / move / delete 由 ~0.5 秒降到 ~5–15 毫秒。
- 会话标题按日志 revision 快取：本机 11 个真实会话的列表由 ~0.7 秒降到 ~25 毫秒。
- 不可压缩的内容不再浪费 CPU（跳过 deflate、使用原生 CRC-32）：20 MB 附件备份由 836 毫秒降到 225 毫秒。
- 可从 npm 安装：`dsh plugin --profile web add dsh-session-mgr`。
- `package.json` 的 `files` 修正（补上 `README.EN.md` 与 `CHANGELOG.md`）。
- 新增三语一致性自我检查 `scripts/test-i18n.mjs`，并扩充单元与实机测试。

### English

#### Fixes
- A session not opened since an upgrade is no longer mistaken for a missing artifact (backup/move used to answer `artifact-missing`): log resolution now takes the newest generation actually on disk. Thanks [@kaschey9](https://github.com/mienfong/dsh-session-mgr/issues/4) ([#4](https://github.com/mienfong/dsh-session-mgr/issues/4)).
- The sidebar keeps the title after a move: the projection-cache record is re-keyed to the new `cwd`. Thanks [@kaschey9](https://github.com/mienfong/dsh-session-mgr/issues/5) ([#5](https://github.com/mienfong/dsh-session-mgr/issues/5)).
- Deleting a session reclaims its projection-cache record instead of leaving an orphan. Thanks [@kaschey9](https://github.com/mienfong/dsh-session-mgr/issues/6) ([#6](https://github.com/mienfong/dsh-session-mgr/issues/6)).
- The archived state survives Backup → Delete → Import.
- Backup reports attachments that are referenced but missing here (`missingAttachments`) instead of failing on the restored session's first send.
- Unarchiving is idempotent (`ok` / `changed: false`, no more 500).
- A session whose log cannot be read is reported as `unreadable` and can be deleted from the settings page.
- A racing move/delete answers `artifact-missing` instead of a raw `ENOENT`, and the backup "refuse to overwrite" guard is atomic.
- A failed title lookup is no longer cached as "no title"; a lagging registry header no longer misreports `artifact-missing`.
- Added the missing `err.unsafe-archive-member` message and removed two dead keys.

#### Changed
- Single-session operations no longer scan every session: ~0.5 s → ~5–15 ms at 300 sessions.
- Session titles are cached by log revision: ~0.7 s → ~25 ms for this machine's 11 real sessions.
- Incompressible content no longer pays for deflate (and uses the native CRC-32): a 20 MB attachment backup drops from 836 ms to 225 ms.
- Installable from npm: `dsh plugin --profile web add dsh-session-mgr`.
- `package.json` `files` corrected (adds `README.EN.md` and `CHANGELOG.md`).
- New trilingual self-check `scripts/test-i18n.mjs`, and more unit and live tests.

## [0.6.6] - 2026-09-29

### 中文

#### 修复
- **汇入压缩档时不再可能写到解压目录之外（zip-slip / tar-slip，CWE-22）。** `extractMembersToDir()` 现在会在任何版面处理之前先校验每一个成员名称：反斜线一律视为分隔符，绝对路径、磁盘机或 UNC 前缀、`..` 片段与内嵌 NUL 全部拒绝；空片段与 `.` 片段则正规化移除（`tar czf … .` 产生的 `./<name>` 仍可正常汇入，因为 `.` 无法逃逸）。只要有一个名称不安全，**整个包会被拒绝**（错误码 `unsafe-archive-member`）并且**不写入任何文件** —— 因此既不会逃逸到解压目录之外，也不会留下半汇入的残缺档案；`resolve` + `relative` 的容纳复查保留为第二道防线。感谢 [@kaschey9](https://github.com/kaschey9) 回报（[#1](https://github.com/mienfong/dsh-session-mgr/issues/1)）。
- **深色主题下主要按钮的文字不再看不见。** `.dsm-btn-primary` 不再写死白色文字，改用主题配对的 `--dsw-alias-label-primary-foreground`（深色主题下翻转为近黑，浅色主题为白），底色与 hover 改用设计系统自己的 `--dsw-alias-button-primary-fill` / `-hover`（原本 hover 那条同样写死了 `#fff`）；disabled 状态不再用 `opacity` 把整个按钮连文字一起淡化，改为只把底色换成中性的 `--dsw-alias-bg-layer-3`、文字用 `--dsw-alias-label-tertiary`，两个主题下都保持可读。感谢 [@kaschey9](https://github.com/kaschey9) 回报（[#2](https://github.com/mienfong/dsh-session-mgr/issues/2)）。

#### 已验证
- 已对 DeepSeek Harness **0.2.0-rc.2**（会话格式版本 **4**、事件词表 59 种）完成实机验证：会话列表、移动（含「目标目录不存在时以 `target-invalid` 拒绝」）、归档/恢复、v4 会话的可携式备份、汇入、删除全部与文件所述一致。新增的 `scripts/test-session-ops-live.mjs` 会在合成的 v4 会话上跑完整轮，同时也是本插件所依赖的工作区注册表接缝的升级相容性检查。

### English

#### Fixed
- **Importing an archive can no longer write outside the extraction directory (zip-slip / tar-slip, CWE-22).** `extractMembersToDir()` now validates every member name before any layout handling: backslashes are treated as separators, and absolute names, drive or UNC prefixes, `..` segments and an embedded NUL are all refused, while empty and `.` segments are normalised away (`./<name>` members — what `tar czf … .` produces — still import, since `.` cannot escape). A single unsafe name refuses the **whole package** (error code `unsafe-archive-member`) and **writes nothing at all** — so nothing escapes the extraction directory and no half-imported file is left behind; the `resolve` + `relative` containment check remains as a second line of defence. Thanks to [@kaschey9](https://github.com/kaschey9) for the report ([#1](https://github.com/mienfong/dsh-session-mgr/issues/1)).
- **Primary button labels are no longer invisible in the dark theme.** `.dsm-btn-primary` no longer hard-codes white text: it uses the theme's paired `--dsw-alias-label-primary-foreground` (near-black in the dark theme, white in the light one), and its fill and hover now use the design system's own `--dsw-alias-button-primary-fill` / `-hover` tokens (the hover rule hard-coded `#fff` as well). Disabled no longer dims the entire button — label included — through `opacity`; it swaps the fill for the neutral `--dsw-alias-bg-layer-3` and the label for `--dsw-alias-label-tertiary`, which stays readable in both themes. Thanks to [@kaschey9](https://github.com/kaschey9) for the report ([#2](https://github.com/mienfong/dsh-session-mgr/issues/2)).

#### Verified
- Verified live against DeepSeek Harness **0.2.0-rc.2** (session format version **4**, event vocabulary of 59 types): session list, move (including a destination that does not exist being refused with `target-invalid`), archive/unarchive, portable backup of a v4 session, import, and delete all behave as documented. The new `scripts/test-session-ops-live.mjs` runs that round trip on a synthetic v4 session and doubles as the compatibility check for the workspace-registry seam this plugin drives.

## [0.6.5] - 2026-09-22

### 中文

#### 修复
- **汇入失败不再留下残缺目录。** 安装过程中任何一步失败 —— 打包的日志不是它档名承诺的容器、写入失败、或安装后校验不通过 —— 都会删除已建立的会话目录，并回报编码错误（`import-log-unreadable` / `import-log-encoding` / `import-log-generation`），而不是留下一个让 DSH 读不到会话的空目录（原始 codec 讯息会附在错误里方便诊断）。另外 `unknownEvents` 改为按 `(type, seq)` 去重：一个包通常同时带旧世代与当前世代的日志、两份都会被标记，同一个事件不再被算两次。
- **由较新版本 DSH 写出的包，汇入成功但会话打不开。** 会话日志是事件溯源的：读取时只要遇到一个「本机词表里没有、且信封上没有 `ignorable: true` 标记」的事件，后端就会**拒绝整条会话** —— 于是 `import` 回报成功，打开会话却报 `failed to observe session … unknown to this harness and not marked ignorable`。写入方在引入新事件类型时本应自己打上该标记，漏打（例如 alpha 版写出的 `workspace/changes`）就会让旧版读不了。`import` 现在会在安装时用**本机 harness 自己的事件词表**（`@deepseek-ai/dsh-session` 的 `KNOWN_SESSION_EVENT_TYPES`）逐条比对，为这类事件补上 `ignorable: true`：只重压含该事件的那一帧，header 帧与其他帧保持原字节与校验和，事件数量、顺序与序号一律不变。被跳过的事件以 `unknownEvents` 回报（`{ type, count }`），界面同时提示「该包由更新版本的 DSH 写出：N 个本机不认识的事件（类型…）已标记为可跳过」。词表无法解析时行为与之前完全一致，不改动日志。

### English

#### Fixed
- **A failed import no longer strands a partial directory.** Any failure while installing — a packaged log that is not the container its name promises, a write error, or a failed post-install check — now removes the session directory it had created and answers with a coded error (`import-log-unreadable` / `import-log-encoding` / `import-log-generation`) instead of leaving an empty directory that makes DSH unable to read the session; the original codec message is kept inside the error for diagnosis. `unknownEvents` is now de-duplicated by `(type, seq)`: a package normally carries both the legacy and the current generation log, both are marked, and one event is no longer counted twice.
- **A package written by a newer DSH imported into a session that would not open.** Session logs are event-sourced: a single event whose type is absent from this build's vocabulary *and* whose envelope lacks the `ignorable: true` marker makes the backend refuse the **whole session** — the import reported success, then opening the conversation failed with `failed to observe session … unknown to this harness and not marked ignorable`. Writers of a new event type are expected to set that marker themselves; when they forget (an alpha build's `workspace/changes`, for instance) older builds cannot read the log. `import` now compares every event against **the local harness' own vocabulary** (`KNOWN_SESSION_EVENT_TYPES` from `@deepseek-ai/dsh-session`) and adds the missing marker: only the frames containing such an event are re-compressed, the header frame and every other frame keep their original bytes and checksum, and the event count, order and sequence numbering never change. What was skipped is reported as `unknownEvents` (`{ type, count }`) and surfaced in the UI ("this package came from a newer DSH: N event(s) … were marked skippable"). When the vocabulary cannot be resolved the import behaves exactly as before and leaves the log untouched.

## [0.6.4] - 2026-09-13

### 中文

#### 修复
- **导入的会话可能让整台机器的会话列表失效。** JSONL 后端只接受一种日志容器（`zstd`，或 `none`），而且读取时会检查**整个 sessions root**：只要有一个会话目录的 generation log 用了另一种容器，所有会话读取都会失败（设定页与侧边栏的会话列表一片空白/报错）。`import` 以前把来源机器的日志容器原样照搬，因此在容器设定不同的机器之间传输备份（或导入以纯文本日志打包的包）就会触发。现在 `import` 会把日志重新编码成本机容器，连同同目录的其他 generation log 一并处理。
- **日志文件名与 header 版本必须一致。** 后端会比对该会话的世代编号与 header 里的 `version`（例如「档名代表 v0，但 header 代表 v3」）。手工打包或较旧版本产出的包如今会在导入时自动改名为 header 宣告的世代（如 `session.jsonl` → `session.v3.jsonl.zstd`）。
- **导入后校验并回滚。** 安装完成后会重新读取每一个日志，确认「容器 = 本机编码」且「档名世代 = header 版本」；不符就删除刚安装的整个目录并回报错误（`import-log-unreadable` / `import-log-encoding` / `import-log-generation`，已提供中英三语讯息），因此不会再留下会让整台机器读不到会话的残缺产物。

### English

#### Fixed
- **An imported session could break the session list of the whole machine.** The JSONL backend accepts exactly one log container (`zstd`, or `none`) and validates the **entire sessions root** on read: a single session directory whose generation log uses the other container makes every session read fail (the Settings page and sidebar lists go blank / error). `import` used to copy the source machine's container verbatim, so transferring a backup between machines with different container settings (or importing a package built from plaintext logs) triggered it. `import` now re-encodes the log into this machine's container, including any sibling generation logs.
- **A log's filename must agree with its header version.** The backend cross-checks the generation it reads from the filename against the header's `version` (e.g. "filename identifies v0, but its header identifies v3"). Hand-built packages, or ones produced by older harness versions, are now renamed on import to the generation their header declares (`session.jsonl` → `session.v3.jsonl.zstd`).
- **Post-install verification with rollback.** After installing, every log is read back and checked for "container = local encoding" and "filename generation = header version"; a mismatch deletes the freshly installed directory and reports an error (`import-log-unreadable` / `import-log-encoding` / `import-log-generation`, with trilingual messages), so an import can no longer strand an artifact that makes the machine's sessions unreadable.

## [0.6.3] - 2026-09-13

### 中文

#### 新增
- **附件随备份一起打包。** `backup` 现在会扫描会话日志中引用的每一个 `attachmentId`（图片与文件），把对应的二进制内容打包进压缩档的 `attachments/v1/objects/<xx>/<sha256>`（文件附件另含 `file-objects/…`），并记录在 `manifest.json` 的 `attachments` 字段中；`import` 会把它们还原到本机的附件库。
- 附件内容按内容寻址（content-addressed）：本机已存在的文件会被跳过，因此重复导入同一个包时每个附件只会复制一次。

#### 修复
- **还原后的会话不再卡在第一张图片上。** 本版本之前的备份只包含会话目录，在另一台机器还原后 `prepareRequestImages` 会抛出 `ATTACHMENT_NOT_FOUND`，而该错误被 LLM 传输层报成误导性的 `DeepSeek API stream … failed`。旧包仍可导入（当 `manifest.json` 没有 `attachments` 时改由日志头推导）。
- 已针对 DeepSeek Harness **0.1.5-rc.2** 验证：会话格式版本仍为 `3`、header 结构未变，因此适配层无需改动。

### English

#### Added
- **Attachments travel with the backup.** `backup` now scans the session log for every referenced `attachmentId` (images *and* files), packs the matching blobs into the archive under `attachments/v1/objects/<xx>/<sha256>` (plus `file-objects/…` for file attachments), and lists them in `manifest.json` as `attachments`. `import` restores them into this machine's attachment store.
- Attachment payloads are content-addressed: a blob already present locally is skipped, so importing the same package twice copies each file once.

#### Fixed
- **Restored conversations no longer fail on their first image.** A backup taken before this release carried only the session folder, so after restoring it on another machine `prepareRequestImages` raised `ATTACHMENT_NOT_FOUND` — which the LLM transport reported as a misleading `DeepSeek API stream … failed`. Old packages still import (the log header is used when `manifest.json` has no `attachments`).
- Verified against DeepSeek Harness **0.1.5-rc.2**: session format version is still `3` and the header shape is unchanged, so no adapter changes were needed.

## [0.6.2] - 2026-08-28

### 中文

#### 修复
- **导入同时接受两种压缩包结构。** 无论包内文件位于压缩档根目录（`dsh-session-mgr` 的标准备份），还是被包在一层顶层文件夹里（例如 Windows「压缩文件夹」），现在都能正确解包：目录条目会被跳过，共同的最外层前缀会被剥离。这修复了导入文件夹包裹型 zip 时的 `EEXIST` 错误。
- **导入容忍缺失的 `manifest.json`。** 若包内只有会话日志，`import` 会从日志头推导清单（sessionId / cwd / createdAt 等），因此手工压缩的会话文件夹也能导入。

### English

#### Fixed
- **Import accepts both archive layouts.** A ZIP/tar.gz package is now unpacked whether its files sit at the archive root (a `dsh-session-mgr` backup) *or* wrapped in a top-level folder (e.g. a Windows "Compressed Folder"): directory entries are skipped and a common top-level prefix is stripped. This fixes the `EEXIST` error when importing a folder-wrapped zip.
- **Import tolerates a missing `manifest.json`.** If only the session log is present, `import` derives the manifest from the log header (sessionId / cwd / createdAt / …), so manually-zipped session folders import too.

## [0.6.1] - 2026-08-28

### 中文

#### 修复
- **兼容 DeepSeek Harness 0.1.2-rc.1**：`persistence.list()` 由裸 header 数组改为返回 `[{ header, revision, sizeBytes }]` 快照。新增 `headerOf()` 同时归一化旧的裸 header 形状（DSH ≤ 0.1.0-rc.7）与新的快照形状（DSH ≥ 0.1.2），并让 `findHeader` 与会话列表都经由它读取。会话列表不再渲染空行；`backup` / `import` / `move` / `delete` 在两个版本上都正常工作。

### English

#### Fixed
- **Compatibility with DeepSeek Harness 0.1.2-rc.1**: `persistence.list()` now returns `[{ header, revision, sizeBytes }]` snapshots instead of bare headers. Added `headerOf()` to normalise both the old bare-header shape (DSH ≤ 0.1.0-rc.7) and the new snapshot shape (DSH ≥ 0.1.2), and updated `findHeader` / session listing to read through it. The session list no longer renders empty rows; `backup`/`import`/`move`/`delete` keep working on both versions.

## [0.6.0] - 2026-08-28

### 中文

#### 新增
- **可携式压缩档备份**：`backup` 不再产出文件夹，改为产出一个压缩**档案**。格式由用户选择：`.zip`（适合 Windows）或 `.tar.gz`（适合 Linux），便于传到另一台机器后重新导入。
- **从压缩档导入**：`import` 可读取 `.zip` / `.tar.gz` 备份档（旧的文件夹包仍可导入），解压后把会话 header 的 `cwd` 重映射到目标位置并安装到本机。
- `lib/host.js` 内自带零依赖的 ZIP（DEFLATE）与 tar.gz（ustar）读写实现（纯函数，含单元测试）。

#### 变更
- `backup` 产出 `<sessionId>.zip` / `<sessionId>.tar.gz`；备份对话框新增格式选择；导入对话框改为选择压缩档文件。

### English

#### Added
- **Portable archive backup**: `backup` now produces a compressed **archive file** instead of a folder. The user picks the format: `.zip` (Windows-friendly) or `.tar.gz` (Linux-friendly), so a backup can be transferred and re-imported on another machine.
- **Import from archive**: `import` reads a `.zip` / `.tar.gz` backup archive (a legacy folder package still works), extracts it, remaps the session header `cwd` to the destination, and installs it here.
- Dependency-free ZIP (DEFLATE) and tar.gz (ustar) writers/readers in `lib/host.js` (pure, unit-tested).

#### Changed
- `backup` produces `<sessionId>.zip` / `<sessionId>.tar.gz`; the Backup dialog now has a format selector; the Import dialog asks for the archive file.

## [0.5.0] - 2026-08-24

### 中文

#### 新增
- **可携式备份 / 导出**：`backup` 产出一个可携式包——一个 `<sessionId>` 文件夹，内含 `manifest.json` 与完整会话日志（含所有产物）。可传到另一台机器。
- **导入**：在本机安装可携式包，并把会话 header 的 `cwd` 重写为本机存在的工作区/文件夹，让另一台机器上备份的会话无缝继续。
- 三语界面（English / 简体中文 / 繁體中文），跟随 harness 的语言设置；当 harness 语言为中文时，插件内提供简体/繁体切换。
- 主机端错误码（`fail(code, msg)`），让客户端能按语言本地化服务端消息。

#### 变更
- `backup` 语义变更：从「同机器文件夹复制」改为「跨机器可携式导出」。

### English

#### Added
- **Portable Backup / Export**: `backup` now produces a portable package — a `<sessionId>` folder with a `manifest.json` and the full session log (including any artifacts). Transferable to another machine.
- **Import**: install a portable package on this machine, rewriting the session header `cwd` to a workspace/folder that exists here, so a conversation backed up on another machine resumes seamlessly.
- Trilingual UI (English / 简体中文 / 繁體中文) that follows the harness language setting, with an in-plugin 简体/繁體 switch when the harness language is Chinese.
- Host error codes (`fail(code, msg)`) so the client can localize server messages per language.

#### Changed
- `backup` semantics: from a same-machine folder copy to a cross-machine portable export.

## [0.4.0] - 2026-08-24

### 中文

#### 新增
- **备份**（把会话文件夹复制到指定目录）。

### English

#### Added
- **Backup** (copy session folder to a chosen directory).

## [0.3.0] - 2026-08-24

### 中文

#### 新增
- **删除**（红色二次确认）与**恢复**（取消归档）；插件页面改名为「会话管理 / Session Manager」。

### English

#### Added
- **Delete** (red double-confirm) and **Restore** (un-archive); renamed the plugin page to "Session Manager / 会话管理".

## [0.2.0] - 2026-08-24

### 中文

#### 新增
- 通过工作区注册表的归档集合对会话进行**归档 / 恢复**。

### English

#### Added
- **Archive / Restore** of conversations via the workspace registry's archive set.

## [0.1.0] - 2026-08-24

### 中文

#### 新增
- 在设置页把会话（含已归档会话）移动到不同工作区，并提供「移动到工作区」的会话头部操作。

### English

#### Added
- Move conversations (including archived ones) between workspaces from the Settings page, plus a "Move to Workspace" header action.
