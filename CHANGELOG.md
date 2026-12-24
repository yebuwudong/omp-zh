# 更新日志

本文件记录补丁器与词典的行为变更，按「适配的 omp 版本 / 发布日期」倒序排列。
升级适配的机制说明见 [docs/MAINTAINING.md](docs/MAINTAINING.md)；安装与使用见 [README.md](README.md)。

版本号规则：本仓库不单独发版，条目中的版本指**被适配的 omp 版本**。

---

## omp 19.8.14 — 2026-12-25

- **补齐 118 条 UI 文案译文**：覆盖设置项说明（语音/实时模型、思考标题、图片与音频淘汰步长、模型指令、旁注与引导行为等）、会话/循环/语音状态与校验错误提示、设置面板动态键位提示（新增 `` `${key} to close` `` 锚点，底部提示不再残留 `to close`）。`tools/extract-gaps.ts` 未译显示串由 319 降至 201（余下为品牌、主题名、模型名、命令示例等有意保留项）。
- **修复打开设置面板闪退**：19.8.14 将 `toItem` 的 submenu 改为 `submenuValue` 形态后，`settings row value labels (submenu)` 的旧宽松锚点误匹配并注入了已不存在的 `x(oe)`，导致 `ReferenceError: x is not defined`。新增 19.8.14 精确锚点（用 `submenuOptions(oe)` 生成 `valueLabels`），旧 alt 加 `typeof x === "function"` 守卫与 `oe.options` 回退。
- **自动监听重试加固**：官方二进制可能先于 npm 包发布（本次 19.8.14 即因 `No version matching "19.8.14"` 失败）。监听器由原来的 3 次短重试（2/4/6 秒）改为指数退避 **5s → 15s → 30s → 60s → 120s → 300s → 600s**（最多 7 次，约 19 分钟，仅针对 npm 未发布/网络类可恢复错误；非可恢复错误立即停止重试）。监听本身仍是 systemd `.path` / `fs.watch` 事件驱动，成功后不轮询，失败重试过程写入 `watch/watch.log`。
- 补齐 19.8.14 新增 14 条文案（auth-broker / auth-gateway / plugin / usage 帮助注释、hotkeys 旁注与 `acpDescription`、text-tools 与 dose 命令描述）。
- 渲染层自动退役随上游改写的 `setup progress` 锚点，补丁与 100/100 校验正常完成。
- 新增 `omp 19.8.14` 补丁位置缓存。

---

## omp 19.8.9 — 2026-12-22

- **通用渲染层翻译（面向未来未知改动）**：新增 [tools/render-hooks.ts](tools/render-hooks.ts)，按 AST 结构自动定位 TUI 渲染内核的三类语义入口——主题 `fg/fgResolved/bg/bgFill/palette/style` 文本方法、`{s,t}` span 序列化循环、元素渲染分发函数——在布局前即时翻译动态标签、标题、拼接文案；不再为每个界面单独补锚点。
- **运行时 UI 翻译器**：注入 `__omp_i18n_ui`，支持精确词典、保留首尾空白的裁剪查表、`{{placeholder}}` 模板匹配（90 条模板）、结果缓存；在渲染分发处包装显示 props（`label/title/head/spans/...`），并隔离 `md/code/diff/json/doc/web/ansi/image/editor/input/chart/tool` 内容区，保证对话、代码、diff、工具输出与用户输入不被翻译。
- **CLI 输出层**：非 TUI 的帮助/错误输出经 stdout/stderr 行级翻译（精确 + 模板 + 最长词组替换）；通过 raw mode / alternate screen 自动识别并避让 TUI 帧，不影响助手流式输出。
- **锚点退役机制**：渲染层激活后，纯显示锚点在未来版本失配时自动退役并记入 `obsoleteAnchors`，不再中断整体打补丁；仅值标签与设置搜索索引 3 个语义锚点保持硬门禁。
- 修复 19.8.9 两处锚点失配（键位提示行改为行内 span、设置面板标题并入模态 `title` 字段），并补齐 19.8.9 新增 8 条文案译文（帮助 flags、Sarvam 模型、hotkeys 旁注、循环模式 `acpDescription`）。
- 新增运行时门禁 [tools/test-render-hooks.ts](tools/test-render-hooks.ts)（动态标签 / 占位模板 / 内容区屏蔽 / 输入框保护 / CLI 帮助行 / `OMP_ZH=0`）并接入 `./omp-zh.sh test`。
- 新增 `omp 19.8.9` 补丁位置缓存 `plans/f6943f85d6ca….json.gz`。

---

## omp 19.8.6 — 2026-12-22（重大更新：翻译质量、覆盖率、冷启动与工具链提速）

> **建议所有现有用户重新执行一次安装命令或 `git pull && ./omp-zh.sh apply` 获取本次全面升级。**

### 翻译覆盖率大幅提升（清除 19.8.6 及历史 AST 盲区）

- **单源 AST 分类器补齐 6 类长期漏翻界面**：
  - `[...].join("\n")` 界面帮助与报告数组（`isUiJoinArray`）：全面覆盖 `/mcp`（TUI + ACP）、`/ssh`、`/todo`、`/marketplace`、`/skills`、OAuth 授权横幅、Secrets / Rate-limit 报告与终端状态面板，同时严格排除代码/diff/提示词数组。
  - 压缩 2 参数着色包装器自动识别（`styleWrapperCollector`）：按 AST 结构动态追踪 `Zo=(e,t)=>$e().fg(e,t)`、`kHo(e,t)` 等随版本改名的样式包装函数，不再遗漏 `Commands:`、`Templates:`、连接/授权状态提示。
  - 交互确认与输入弹窗（`DIALOG_CALLS`）：放行 `showHookConfirm`、`showHookInput`、`showHookEditor`、`showHookNotify` 的标题与正文参数，补齐 33 处弹窗文案。
  - 新增 19.x 专属 UI 字段与模板支持：`missingKeyMessage`、`modeDescription`、`acpDescription`、`progressLabel`、`aria`、`detectedWhen`、带 `url` 兄弟字段的登录 `instructions`、2 参数 `style()`/`fg()`/`bg()`，以及 `static examples = [...]` 中带插值的示例注释。
  - `VALUE_LABELS` 扩充 15 个选项枚举标签；新增 `restore`/`preset` 示例与 `find` 条件锚点（`OMP_ZH=0` 安全）；`check-ui-coverage.ts` 补齐 `--flag` 说明列、`#` 示例注释与分段标题检测。
- **词典增量**：补译并审校合入 **1,260 条**新词条（1,118 条 19.8.6 UI 缺口 + 142 条斜杠帮助/交互弹窗），合并词典达 **10,828 条**，补丁命中 `helper calls` 由 9,790 增至 **11,360**，`block calls` 59 → **88**，锚点 **100/100**。

### 翻译质量体系与历史词典清理

- 新增统一术语规范 [glossary.json](glossary.json)（约 75 个核心术语映射 + 16 组多角色 few-shot 示例，直接注入翻译 Prompt）。
- 新增毫秒级词典质检器 [tools/audit-quality.ts](tools/audit-quality.ts)（64ms 扫描 10,800+ 条，检测恒等条目、重复键、截断译文、占位符/数字丢失、分场景术语漂移、首尾空白、中英文标点与括号混用、敬语/口吻不一致与英文残漏），并接入 `translate.ts` 自动门禁。
- 历史词典深度清理：删除 **284 条**无效恒等词条与 **20 条**跨文件重复词条，机械规范化 **190 处**标点与用语，人工修正 **43 处**术语漂移与残漏（如统一 `提供方→提供商`、`worktree→工作树`、`并行子 agent→并行子代理`、`设定→设置`），总告警由 **588 降至 73**（余下均为有意保留项），数据安全门禁 **0 fatal**。

### 冷启动与运行启动性能翻倍

- **零 Fork 快路径启动器**：重构 POSIX `bin/omp-zh`，未升级时仅靠 shell 内置 `stat` 校验原生二进制与 `.omp-zh-fastpath` 戳记直接 `exec`，不再每次启动冷读 313 MB 官方 `omp --version` 与 100 MB `bun --version`；同步修复 `native_ok()` 漏认 macOS Mach-O 魔数导致回退慢速 JS 的问题。
- **两阶段 PGO 字节码重排**：`compileNative()` 默认启用 `--no-compile-autoload-dotenv --no-compile-autoload-bunfig`，并经 `BUN_BYTECODE_ORDER_OUT` 采集启动热路径后用 `--bytecode-order` 重排字节码页，大幅减少冷启动磁盘缺页。
- **真实 ext4 磁盘冷启动实测（arm64）**：`bin/omp-zh --help` 冷启动 **717 ms → 342 ms（2.1×）**、`models --help` 冷启动 **1331 ms → 572 ms（2.3×）**，均快于官方 313 MB 原生二进制（491 ms / 1113 ms）。
- **Windows 本地原生编译支持**：`patch.ts` 放开 Windows 原生预编译支持（`omp-zh-native.exe`，`omp-zh.cmd` 优先调用并在缺失时自动回退 Bun）。

### 工具链与补翻译流水线全面提速

- 全仓库彻底移除 `@babel/parser` 运行期依赖，统一迁移至共享 Rust 原生解析模块 [tools/fast-ast.ts](tools/fast-ast.ts)（`oxc-parser` 懒加载 + 零分配遍历 + 分块读 prologue）与单一事实来源分类器 [tools/classifier.ts](tools/classifier.ts)（含全部 59 个 `tools/*.ts` 脚本）。
- 工具实测提速：`check-orphan-entries.ts` **25.7×**（3.45s → 0.13s）、`test-value-labels.ts` **13.3×**（0.48s → 0.036s）、`test-anchors.ts` **11.8×**（0.40s → 0.034s）、`check-ui-coverage.ts` **10.5×**（41.4s → 3.9s，12 并发）、`./omp-zh.sh test` 全套门禁并行 **~9×**（~55s → ~6s）、`patch.ts anchors` **7.2×**（25.1s → 3.5s）、`extract-gaps.ts` 进程内完成 `decideAll` 免去二次解析（8.9s → 3.1s）、`regressions.test.ts` 中 `doctor` 单测从超时降至 **64 ms**。
- 重构 [tools/auto-translate.ts](tools/auto-translate.ts)：修复 `models.yml` 解析与 `x-session-affinity` KV 缓存透传，默认 **40 词/批 × 8 并发** + 持久化断点缓存 `.translate-cache.json` + 429/5xx 退避重试 + 截断/漏翻自动二分拆分 + 仅对告警/长句做智能 Pass 2 复审。
- 新增 `omp 19.8.6` 补丁位置缓存 `plans/19d9ce32c288….json.gz`。

---

## omp 19.6.1 — 2026-12-14

- 新用户和旧版补丁用户只需执行一次[最新安装命令](README.md#安装)，以后升级 omp 时自动静默汉化。
- Linux 优先使用 systemd `.path` 按需启动任务，macOS 和 Windows 支持登录自启动监听。`unwatch` 可停止监听并保留汉化，`restore` 同时停止监听并还原英文。
- 旧侧载运行时改为后台清理，新增 19.6.1 补丁位置缓存。

## omp 19.6.0 — 2026-12-14

- 按原包、规则和词典复用已验证的补丁位置，重复执行时跳过相同产物。
- 改用 Oxc 解析并合并 AST 遍历，锚点匹配与解析并行，首次汉化从约 24 秒降至约 5 秒。
- 侧载字节码改为后台编译，汉化完成即可启动。
- 补齐 `mv` 帮助、设置和命令描述中的 23 条文案。

## omp 19.4.10 — 2026-12-11

### 修复

- **设置面板与 `/` 命令菜单的英文残留清零**。三个并行根因：
  - 打包器遇到同时含 `"` 和 `'` 的文案会输出成*无插值模板字面量*。
    `tools/extract-gaps.ts` 只扫描 `StringLiteral`，`tools/check-panel-coverage.ts`
    也只认 `v.type === "StringLiteral"`，于是缺口报告写 0、门禁全绿，界面却是英文。
    现在缺口扫描覆盖无插值模板，面板门禁新增 `displayText()` / `returnedLiteral()`，
    能解包模板、getter 返回值与已包裹的 `__omp_i18n_t` / `__omp_i18n_f`。
  - `get description(){ return "…" }` 的字符串位于 `ReturnStatement` 中，被分类器当作
    逻辑位整条跳过。`patch.ts` 与 `tools/extract-gaps.ts` 的 `classify` 现在识别
    「display key 的 getter 返回字面量」，判为 `propDisplay`。
  - 带插值的模板由 `__omp_i18n_f` 逐静态片段精确查表，缺任一片段即渲染英文
    （表现为同一段说明前半中文、后半英文）。
- **工具定义对象的 `label` 不再漏译**。`{name,label,description,parameters}` 整对象因
  `description` 属模型侧提示词而被跳过，导致 `label:"Log Experiment"` 等工具调用标题
  长期英文。新增 `prop:toolLabel` 角色（两处分类器同步）。
- **`omp --help` 的 grep / reflect 两行**。`BUILTIN_TOOL_HELP` 的 `summary` 与工具类
  `summary` 同串，被整条 ban；加入 `SPLIT_UI_STRINGS` 后只翻译显示位。
- **计划审批工具的标题 `Propose`**。上游用 `labelPresenter("Propose","title")` 渲染，
  而该局部函数在产物中被压缩改名（`cgl`），基于函数名的分类规则永不命中；
  改用锚点 `("Propose","title")`，并把 `Propose` 加入白名单（另一处出现点是 ACP
  权限选项名 `reject_once`，属协议身份，必须保持英文）。

### 词典

- `dict-extra.json` 由 5,666 增至 **7,742** 条：16 条手工逐条翻译（设置说明 7 条、
  命令说明 9 条），1,060 条批量翻译（校验首尾空白、占位符集合、数字集合、
  反引号 token 与点分标识符必须逐字保留）。

### 门禁

- 回归测试「禁止包裹 JavaScript 语法」收紧为「裸关键字禁止」，并新增
  `for|if|while|switch(` 头部不得含 CJK 的断言。背景：`" in "` 既是路径行的显示片段，
  又是会话文本压缩表的匹配键，翻译匹配键会静默改变行为；压缩表保持英文，
  显示位由 `SPLIT_UI_STRINGS` 白名单单独放行。
- 面板门禁新增 `dictTrimmed` 比对，修掉「词典键带尾随空格、走查前 trim」造成的
  永久假阳性（`"tiers T1→T6  "`）。

### 验证

`.omp-zh.sh test`：`helper calls: 9835`、`whole-template helpers unrolled: 3186`、
`anchors 97/97`、`all invariants hold`，三道内容门禁全绿；
`bun test tools/regressions.test.ts` 14 passed / 1 skipped。

---

## omp 19.4.1 — 2026-12-02

- Debug Tools 锚点改为按 `title` 字面量精确匹配两处，修掉同名短串在整包中不唯一的问题。
- 补 8 条新文案。

---

## 19.3.x 系列 — 2026-12-01 ~ 2026-11-29

### 模板改为逐片精确查表（2026-12-01）

拼接模板不再做子串替换：整段包进 `__omp_i18n_f`，在拼装完成后**逐片段**精确查表。
子串替换会污染同时出现在数据位置的文本（英文里一个 `" of "` 替换成中文就会毁掉 `3 of 5`）。

### 严重修复：翻译污染 SQL 列名导致 omp 启动崩溃（2026-11-29）

词典条目命中了一段被当作 SQL 列名使用的字符串，改写后查询在启动期失败。
除修正该条目外，补丁器加强了对「同一字符串另有数据/身份出现点」的整条跳过判定，
并新增 `tools/check-data-safety.ts` 作为常驻门禁。

### 语义锚点：从「匹配代码文本」改为「按 AST 角色定位」（2026-11-29）

三次「新版汉化失败」（18.18.1 / 18.18.8 / 19.3.0）的根因都是锚点锚在「代码长什么样」。
新增 `tools/semantic-anchor.ts`，按 AST 角色定位渲染出口：

- **sink**：找到真正调用渲染器的方法，取第 N 个参数。靠 AST 结构区分真实现与透传壳
  （`showError(e){ this.#ct.showError(e) }`）。
- **tone-table**：`Warning: ` / `Error: ` 一类前缀查表。

语义锚点先运行，命中即跳过被其 supersede 的文本锚点；不命中则回落到文本拼写链
（精确 → 通配 → `alts` 多形态）。实测把 19.3.0 临时添加的 6 条 `alts` 全部删除后，
3 个 sink 锚点仍能独立命中。

顺带修复 `tools/anchor-check.ts` 只统计命中数、不校验唯一性（报 74/74 全绿而 `apply` 失败），
现在复用同一套拼写解析逻辑，并把「找不到」与「不唯一」分开报告。

### 18.18.8 — 状态行锚点不唯一

上游重排 `showStatus` 的局部变量（`s=`/`i=` → `r=`/`s=`），旧短前缀在 18.9 MB 产物中
命中 382 处（`anchor not unique: status sink (382 matches)`）。补一条带完整判别式
（含新增 `action` 字段）的 `alt`。

### 18.18.1 — 四个锚点消失

上游重构首启页与错误/警告渲染出口，`setup scene heading`、`setup progress`、
`error sink`、`warning sink` 全部失配 → 逐个补 `alts`。

`tools/anchor-check.ts` 原用手写括号配平提取 `ANCHOR_PATCHES` 数组，遇锚点注释里的
反引号会截断（报 `unbalanced ANCHOR_PATCHES array`），改用 Babel 取 AST 初始化器。

新增 `tools/test-anchors.ts`：在进程内驱动运行时序言，断言锚点文本确实变中文，
并验证 `OMP_ZH=0` 回退；不走 pty，避免被 TUI 帧卡住。

### TUI 面板残留英文

- 面板底栏有 20 多种变体，统一由 `renderFooter(e,t,n)` 渲染 → 锚定该出口。
- 模型面板标题存在两种形态 → 两条 `alts`。
- 键位提示行共用 `Oi()` 出口；短词经 `FRAGMENT_SHORT_KEYS` 豁免长度下限。
- 补 4 条 18.11.1 新增长文案。
- 面板底栏的 `kind` 等逻辑枚举名保留英文。

---

## 18.11.x — 预编译二进制与 Windows

### 预编译字节码二进制

侧载运行时是约 30 MB 的 JS 产物，启动约 1.1 秒。`apply` 现在把它预编译成独立二进制
（`runtime/<版本>/omp-zh-native`），启动降到约 0.2 秒。代价：每次约 5 秒编译、
每版本约 190 MB 磁盘。

三个硬性约束（违反时只报 `Failed to generate bytecode` 之类无提示的失败）：

1. `--bytecode` 必须配 `--format=esm`：默认 CJS 不支持产物中 162 处顶层 await。
2. 编译必须在侧载目录内进行（cwd），否则 `@oh-my-pi/pi-natives/vcs` 子路径导出解析失败。
3. 二进制必须比 `cli.js` 新（`-nt`）。`apply` 会先删旧二进制；`restore` 一并删除。

预编译是尽力而为的：失败回退 JS 路径。`OMP_ZH_NO_NATIVE=1` 跳过，
`bun patch.ts native` 单独重建。

### Windows 一键安装

新增 `install.ps1` 与 `omp-zh.ps1`。安装编排下沉到 `patch.ts setup` 子命令，
bash 与 PowerShell 共用同一份实现（restore-then-apply、verify、值标签断言含 `OMP_ZH=0`
回退、按安装形态提示启动方式），四处分份不再漂移。两个脚本均过 PowerShell 7
解析器校验，`status` / `verify` 在 Linux 上的 `pwsh` 实测通过。

### Windows 兼容性

- `resolveTarget()` 原在模块加载期执行且无兜底，解析失败会直接抛栈；
  现在 `doctor` 在目标解析失败时仍能输出诊断。
- `OMP_PKG` 指向 `.exe` 时识别为预编译二进制，改走侧载路径。
- 包装脚本解析支持 npm（`%~dp0`）、bun（绝对路径）、PowerShell（`$PSScriptRoot`）
  三种形态；此前把 `.cmd` 当作 JS 目标导致 Babel 解析批处理内容、备份 `mkdir` 报 `ENOTDIR`。

---

## 18.10.x — 2026-11（四类「界面仍英文」）

1. **启动器把版本号写死** → 改为运行时解析（先问 `omp --version`），并换成 POSIX 可移植
   写法（`awk` 比较版本、`grep -oE` 提取），不再依赖 BSD 专有的 `sort -V` 与 `sed` 反向引用。
2. **欢迎页 34 行 tips** 放在普通字符串常量里，而字面量收集只认无插值模板 → 两类都识别；
   `Tip: ` 前缀改走 `TEMPLATE_TARGETS`（整行片段翻译，避免影响 `startsWith` 判断）。
3. **设置页脚 `to change`** 做全局片段会误伤
   `Ask the user to change the setting themselves.` → 改成带中点的窄键 ` to change ·`。
4. **40 个短标签**经 `patch.ts probe` 逐个审计后，对「另有身份副本」的键启用
   `SPLIT_UI_STRINGS`。`Abort` / `Approve` / `Revise` **不拆分**：`select()` 返回所选
   选项的 label，调用方拿它做比较，拆开会让批准流程失效。工具类 `label` 只用于渲染，可安全翻译。

另：补译 134 条（121 缺口 + 13 tips 行）+ 40 条短标签，缺口 164 → 0。

`dict-extra.json` 写入器曾被改成 tab 缩进，产生 6,300 行纯格式 diff；现在统一
`localeCompare` 排序与固定缩进。

`/hotkeys` 两条渲染路径都漏译：markdown 表格整串是 fragment 但表头低于长度下限 →
词条覆盖表头与分隔行，锚点包裹两个面板类 `cols` 的 head；`（↑ when empty）` 由键位查表
拼成，词条存的是源码拼写 `Up`、匹配不上渲染结果 → 锚点包裹该模板，并按渲染文本补词条。

验证：18.10.1 / 18.10.2 均 65/65 锚点、0 缺口。

---

## 补译工具链 — 2026-11

### 三个影响可信度的流程问题

1. `chat()` 固定 `max_tokens: 4000`，20 条 JSON 回包被截断，解析器用 `lastIndexOf("}")`
   取到中间括号 → 整批 20 条静默丢失。现在**不传 `max_tokens`**：端点默认值才是正确上限，
   推理模型会先花预算在隐藏思考上，任何固定上限要么把 JSON 从中间截断，要么
   `finish_reason: "length"` 且内容为空。
2. 批次异常被 `continue` 吞掉，端点完全打不通也照样输出「完成」并 exit 0 →
   累计失败数，一条候选都没有时硬失败并打印端点地址。
3. 注定无效的词条（同一文本另在逻辑/身份位，补丁器必然整条跳过）在**花钱之前**用
   `patch.ts probe --keys` 批量剔除并打印清单。

解析器改为括号配平扫描：截断时明确报 `response was truncated`。

### 路径解析与「被救回锚点」的验证误报

- 扫描工具写死 npm 全局路径，二进制安装直接 `ENOENT: ~/.bun/install/global/...` →
  改为向补丁器询问实际目标（侧载 / npm / bun -g / `OMP_PKG` / `OMP_ZH_SRC` 均支持）。
- 「被救回」的锚点（锚点失配但对应键仍被字面量扫描翻译到）已写入产物，却被 `verify`
  报 `anchor not applied`，导致 `translate.ts` 第 5 步失败、无法发布 →
  `planAnchors` 显式返回救回名单并写入 manifest，`verify` 与 `obsolete` 同等对待。
- `check --code <已打补丁文件>` 自动回退到同目录的原始备份；`check` 摘要按条目名去重
  （避免出现 `63/61` 这类自相矛盾）。

---

## 动态渲染锚点与启动器修复 — 2026-11

- 上游把 Agent Hub 快捷键提示与设置页脚改为按键表动态渲染，6 处锚点/模板目标失效 →
  新增 `alts` 多形态锚点：精确逐形态尝试，最后通配兜底；回归测试覆盖新旧形态均 61/61。
- 启动器目录不在 `PATH`，用户敲 `omp` 看到英文就以为补丁失败 → 自动软链
  `~/.local/bin`（已存在不覆盖），并在 `status` / `doctor` 中报告。
- 启动器改用 `process.execPath` 绝对路径调用 bun，不依赖 `~/.bun/bin` 在 `PATH` 里。
- 首次侧载时 `bun add` 的进度混进 stdout，导致 `omp-zh.sh` 中 `$CLI` 变成多行、
  `[[ -f ]]` 失败后直接退出（补丁从未应用）→ 进度一律走 stderr，脚本取最后一行并显式校验。
- CI：模板目标失配从软警告（exit 2）升为硬失败（exit 1）。
