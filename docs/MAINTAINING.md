# 维护者指南

面向要改补丁器、补词典、适配新版 omp 的人。用户安装与日常使用见 [../README.md](../README.md)，
变更历史见 [../CHANGELOG.md](../CHANGELOG.md)。

## 目录

- [仓库结构](#仓库结构)
- [工作原理](#工作原理)
- [补丁器的判定规则](#补丁器的判定规则)
- [锚点：为什么不能直接改文本](#锚点为什么不能直接改文本)
- [词典维护](#词典维护)
- [补译流程](#补译流程)
- [门禁与测试](#门禁与测试)
- [预编译字节码二进制](#预编译字节码二进制)
- [适配新版 omp 的步骤](#适配新版-omp-的步骤)
- [提交前的清单](#提交前的清单)

## 仓库结构

```
~/.omp-zh/
├── install.sh / install.ps1     # 一键安装（clone/拉取 + 调用 omp-zh.sh|ps1）
├── omp-zh.sh / omp-zh.ps1       # 编排入口：apply / unwatch / restore / verify / test / status …
├── patch.ts                     # 补丁器本体（解析、改写、锚点、启动器、PGO 预编译、门禁）
├── dict.json                    # 主词典（社区译文基线，排序、2 空格缩进）
├── dict-extra.json              # 增量词典（版本适配新增条目，2 空格缩进、未排序）
├── glossary.json                # 统一术语表、中文风格规范与 few-shot 示例（注入翻译 Prompt）
├── plans/                       # 按原包 SHA-256 缓存的已验证补丁位置
├── tools/                       # fast-ast、classifier、audit-quality、补译与门禁
├── analysis/                    # 上游产物的分析笔记
├── assets/                      # logo
└── .github/workflows/           # self-test（门禁）、upstream-watch（上游探测）
```

`bin/`（启动器）与 `runtime/`（侧载运行时，含上游闭源包）是本地产物，不入库。
备份写在 `<omp 安装目录>/dist/.omp-zh-backup/`，同一台机器上的多份 clone 共享它。

`patch.ts` 子命令：

| 命令 | 作用 |
|---|---|
| `apply` | 匹配补丁位置或完整分析 → 校验 → 备份并替换 → 后台预编译 |
| `verify` | 重新解析产物，断言语法完整与各项不变量 |
| `check` | 只检查不改写；`--code <file>` 检查指定文件（会自动找旁边的原始备份），`--json <file>` 输出机器可读结果 |
| `report` | 逐键统计命中与落空 |
| `restore` | 停止监听并从备份还原（含删除预编译二进制） |
| `list` | 列出备份 |
| `doctor` | 环境、目标路径、产物形态、备份清单诊断（不做任何写入） |
| `path` | 打印解析出的 `cli.js` 路径（供其他脚本调用，进度走 stderr） |
| `probe <key>` | 打印某个字符串在所有出现点的 AST 角色与判定结果 |
| `anchors` | 全量锚点体检（按 find 在产物中的命中次数与唯一性） |
| `migrate` | 把旧版本备份目录迁移到共享备份目录 |
| `native` | 单独重建本地预编译二进制（支持 `--no-pgo` 跳过 PGO 采样） |
| `setup` | 安装脚本和平台脚本 `apply` 的入口，执行汉化、值标签、回退及锚点断言，默认启用监听 |
| `unwatch` | 移除用户级监听，保留当前汉化 |

## 工作原理

1. **解析目标**：`OMP_PKG`（`cli.js`、包目录或 `.exe`）→
   向启动器询问 → `patch.ts path` 探测。产物形态分 `inplace`（npm/bun 全局包）与
   `sidecar`（官方预编译二进制，侧载同版本 JS 运行时）。
2. **备份**：首次改写前把原始 `cli.js` 存入共享备份目录（带时间戳，可多版本共存）。
3. **扫描与分类**：解析整包 AST，收集所有字符串字面量与模板字面量，按所在 AST
   角色判定「显示位 / 数据位 / 逻辑位 / 跳过」。
4. **改写**：把显示位的字面量包成 `__omp_i18n_t("英文")`；拼接模板整段包成
   `__omp_i18n_f`，由运行时在拼装完成后逐片段查表。
5. **注入渲染层运行时**（[tools/render-hooks.ts](../tools/render-hooks.ts)）：按 AST 结构
   自动发现主题文本方法（`fg/fgResolved/bg/bgFill/palette/style`）、`{s,t}` span 序列化
   循环与元素渲染分发函数，注入 `__omp_i18n_ui`（精确 + 裁剪空白 + `{{placeholder}}`
   模板 + 缓存）。渲染分发处包装显示 props，并对 `md/code/diff/json/doc/web/ansi/image/
   editor/input/chart/tool` 内容子树提高屏蔽深度，保证对话/代码/diff/工具输出与输入正文
   原样显示；CLI 帮助/错误另走 stdout/stderr 行级翻译（自动避让 TUI 帧）。`OMP_ZH=0`
   时全部函数原样返回，即完全英文行为。
6. **生成启动器**（仅 sidecar）：POSIX `bin/omp-zh` 顶部采用零 Fork 快路径（shell 内置 `stat` 校验原生二进制与 `.omp-zh-fastpath` 戳记后直接 `exec`）；版本变化或二进制缺失时才走慢路径探查 `omp --version` 并回退 Bun 运行 JS。Windows `omp-zh.cmd` 同样优先执行 `omp-zh-native.exe`。
7. **本地预编译**：见[下方](#预编译字节码二进制)。

## 补丁器的判定规则

所有 AST 解析与角色判定已统一收敛至 [tools/fast-ast.ts](../tools/fast-ast.ts)（Rust 原生 `oxc-parser` 懒加载）与 [tools/classifier.ts](../tools/classifier.ts)，`patch.ts` 与 `tools/extract-gaps.ts` 共享同一份实现，杜绝两边漂移。

| 角色 | 判定依据 | 是否翻译 |
|---|---|---|
| `propDisplay` | `label:` / `description:` / `title:` / `missingKeyMessage:` / `modeDescription:` / `acpDescription:` / `progressLabel:` / `aria:` / `detectedWhen:` / 带 `url` 的登录 `instructions:` 等 display key 属性值、getter 返回值、工具定义的 `label` | ✅ |
| `classDisplay` | 类字段上的 display key | ✅ |
| `styleCall` | 主题样式函数（`fg` / `bg` / `style` / `bold` / `showStatus`）、交互弹窗（`showHookConfirm` / `showHookInput` / `showHookEditor` / `showHookNotify`）、结构化识别的压缩着色包装器（`styleWrapperCollector`）及斜杠命令/报告 `[...].join("\n")` 数组（`isUiJoinArray`） | ✅ |
| `assignDisplay` | 赋值给 display 命名的变量 | ✅ |
| `groupKey` / `groupArrayElem` | 设置分组名（属性侧与数组侧同时翻译，保证 `indexOf` 两侧一致） | ✅ |
| `schema:toolClass` | 工具类字段（进模型 prompt 的 `description` / `summary` / `parameters`） | ❌ |
| `dataValue` / `logic` / `data:name` | 对象键、比较、`switch`、正则、枚举数组、持久化名、2 参数样式调用的第 0 参数 | ❌ |
| `directive` / `importSrc` | `"use strict"`、import 源 | ❌ |

两条硬规则：

- **一处逻辑位，整条跳过**。同一文本只要有一处落在禁用角色就整条不译，
  避免同一界面文本半英半中。例外是手工审计过的 `SPLIT_UI_STRINGS` 白名单
  （只改写 `SPLIT_SAFE_ROLES` 中的角色，其余出现保持英文）。
- **`Object.hasOwn` 查表**。`dict["__proto__"]` 会返回 `Object.prototype` 而非
  `undefined`，用 `!== undefined` 判断会让 13 个原型属性名骗过上游的防护代码。
  `FORBIDDEN_KEYS` 显式拒绝这些键，`verify` 也会断言它们没被包裹。

## 锚点：为什么不能直接改文本

压缩后的产物里没有稳定的标识符：官方每次重新打包都会重命名内部变量
（`$3e` → `Sje`），字面量也可能被内联或改写成动态渲染。因此对**必须改但分类器
覆盖不到**的位置，用 `ANCHOR_PATCHES` 声明：

```ts
{ name: "propose tool title",
  find: '("Propose","title")',
  replace: `(${FN}("Propose"),"title")` },
```

- `find` 是精确子串，**必须恰好命中一次**，否则整条锚点判失配（不写半成品）。
- `replace` 里用 `FN`（`__omp_i18n_t`）与 `FN_FRAG`（`__omp_i18n_f`）常量拼装，
  不要手写函数名。
- `alts` 声明同一位置的多种历史拼写，逐个精确尝试；`all: true` 表示允许多处命中。
- 通配匹配（`tools/loose-anchor.ts`）能吸收**重命名**，但救不了函数改名、
  调用形态变化、表达式改声明、连锁改名。

**锚点退役策略**：渲染层与 CLI 输出层激活后，纯显示文案锚点在未来版本失配时会自动记入
`obsoleteAnchors` 并继续应用（文本仍由渲染层翻译）；只有 `settings row value labels
(submenu)`、`settings row value cell`、`settings row search index` 三个承载语义/查表逻辑
的锚点保持硬门禁。新增界面文案优先补词典，不再为每个界面新增锚点；若上游新增动态模板
句子，补一条 `{{placeholder}}` 词典条目即可。`bun tools/test-render-hooks.ts` 验证运行时
翻译、内容区屏蔽、输入框保护与 CLI 帮助行，`bun patch.ts anchors` 仍可体检剩余锚点。

## 词典维护

- `dict.json`：基线词条，**有序**（`localeCompare`），2 空格缩进。
- `dict-extra.json`：增量词条，追加在末尾，2 空格缩进 + 末尾换行，**未排序**。
- 值为空字符串是合法的（片段拼接时用来吞掉多余成分）；`k === v` 的 identity
  条目在加载时被丢弃。
- 片段键必须**逐字保留首尾空格**：`" of "` 与 `"of"` 是两个不同的键，
  且前缀片段与插值拼接依赖空格位置。
- 长文案要**整句成键**，不要试图翻译插值片段。英文 `X is not supported by Y`
  在中文里要倒装，按前缀拼接必然得到别扭或错误的句子。

查某个字符串为什么没被翻译：

```bash
bun patch.ts probe "Some English text"
```

输出每处出现的角色、片段上下文与最终判定（`translate` / `skipped` / `banned`）。
`probe` 不是只读操作——它会重新物化侧载运行时并重生成启动器，只是不写产物。

## 补译流程

```bash
bun tools/translate.ts
```

六步：

1. 扫描缺口（复用 `tools/extract-gaps.ts`）。
2. 批量翻译，并由模型自查一次。
3. 打印候选（`--review` 时停在这里等人确认）。
4. 并入 `dict-extra.json`。
5. `apply` 并跑完整断言。
6. 仅当带 `--push` 时才 commit 与 push。

参数：`--dry-run`、`--review`、`--no-review`、`--model`、`--endpoint`、`--push`。

解析顺序：

- 端点：`--endpoint` → `OMP_ZH_ENDPOINT` → `~/.omp/agent/models.yml` 的 `baseUrl` → 报错。
- 模型：`--model` → `OMP_ZH_MODEL` → `models.yml` 第一个模型 id。

质量门禁：由 [tools/audit-quality.ts](../tools/audit-quality.ts) 与 [glossary.json](../glossary.json) 统一驱动，校验占位符集合、数字形态、首尾空白、截断、标点规范与分场景术语锁；`auto-translate.ts` 默认使用 **40 词/批 × 8 并发**、持久化断点缓存 `.translate-cache.json`、`x-session-affinity` KV 缓存透传、截断自动二分拆分及针对告警/长句的智能 Pass 2 复审（可传 `--review-all` 或 `--no-review`）。

底层工具：

```bash
bun tools/extract-gaps.ts --json report-gaps.json   # 单次 Oxc 扫描 + 进程内 decideAll 过滤
bun tools/auto-translate.ts [--accept]              # 并发补译，结果写 dict-candidates.json
bun tools/audit-quality.ts [--fix-mechanical]       # 64ms 全量词典质量体检
```

`OMP_PKG` 可指定目标，用于翻译**尚未安装**的版本。

## 门禁与测试

`./omp-zh.sh test` **并行执行**以下 7 项只读门禁（总耗时约 6 秒）：

| 步骤 | 检查内容 |
|---|---|
| `patch.ts verify` | 语法完整、CJK 均经翻译函数、参数在词典内、无标识符粘连、无原型键被包裹 |
| `tools/test-value-labels.ts` | 设置行右列值标签映射（`OMP_ZH=0` 再跑一次验证回退） |
| `tools/test-anchors.ts` | 锚点文本确实变中文，且 `OMP_ZH=0` 回退 |
| `tools/check-ui-coverage.ts` | `--help`、命令与工具描述无残留英文 |
| `tools/check-panel-coverage.ts` | 设置面板与 `/` 菜单无残留英文（认模板、getter 返回值与已包裹调用） |
| `tools/check-data-safety.ts` | 数据通道零改写 |
| 重复后两项 | 在 `OMP_ZH=0` 下不应有译文（验证回退不泄漏） |

`bun test tools/regressions.test.ts` 覆盖历史事故的回归：不包裹 JS 语法关键字、
`for/if/while/switch(` 头部不得含 CJK、原型链陷阱、锚点新旧形态。

**门禁失灵比门禁报错更危险。** 面板门禁曾经只认 `StringLiteral`，
于是打包器输出的无插值模板字面量既进不了缺口表也过不了门禁，报告 0 而界面全是英文。
改扫描器时，先确认它认识产物里字符串的**全部三种形态**：普通字面量、
无插值模板、已包裹的 `__omp_i18n_t` / `__omp_i18n_f`。

## 自动汉化

`tools/watch.ts` 在 Linux 上注册 `omp-zh-watch.path` 和同名用户服务。登录或 `PathChanged` 触发时执行 `watch.ts --once`，`ExitType=cgroup` 让后台清理和编译进程完成后再结束服务。macOS、Windows 和缺少 systemd 的 Linux 桌面使用 `fs.watch`。自动任务设置 `OMP_ZH_WATCH=0` 调用 `patch.ts setup`，避免重复安装监听器。直接运行 `bun patch.ts apply` 只执行补丁流程。

## 预编译字节码二进制

`apply` 在后台把 `runtime/<版本>/cli.js` 编译成独立字节码二进制（`omp-zh-native` / `omp-zh-native.exe`，约 250 MB），默认启用两项冷启动优化：

- `--no-compile-autoload-dotenv --no-compile-autoload-bunfig` 关闭运行期配置文件探测；
- 两阶段 PGO 布局重排：先生成一阶段二进制并运行 `--version` / `--help` / `models --help` 写入 `BUN_BYTECODE_ORDER_OUT`，再带 `--bytecode-order` 二次打包，使启动热路径字节码页连续分布。

三个硬性约束：

1. `--bytecode` 必须配 `--format=esm`——默认 CJS 不支持产物中 162 处顶层 await，
   否则只报 `Failed to generate bytecode`。
2. 编译的 cwd 必须在侧载目录内，否则 `@oh-my-pi/pi-natives/vcs` 子路径导出解析失败。
3. 二进制必须比 `cli.js` 新（`-nt`）：`apply` 先删旧二进制与 `.omp-zh-fastpath` 戳记，`restore` 一并删除。

后台编译失败时记录日志并回退 JS 路径，不让 `apply` 失败。需要 Bun ≥ 1.4.4；
旧版本编出的二进制会报 `Bun runtime must be >= 1.4.4`，重跑 `bun patch.ts native` 即可。

## 适配新版 omp 的步骤

```bash
cd ~/.omp-zh
./omp-zh.sh status          # 看当前目标与版本
bun patch.ts plan           # 完整分析并校验，生成 plans/<原包 SHA-256>.json.gz，随补丁和词典一同提交
./omp-zh.sh apply           # 确认复用补丁位置且 SHA-256 一致
bun patch.ts anchors        # 全量锚点体检：命中次数、是否唯一
bun tools/translate.ts      # 补译缺口
./omp-zh.sh test            # 门禁全绿
git add -A && git commit
```

失配的判定顺序：重命名（通配能救）→ 文案变化（补 `alts` 或新键）→ 代码删除（退役锚点与旧键）。
`apply` 在锚点失配时退出且不写坏产物，原始英文版保持可用。

## 提交前的清单

- [ ] `./omp-zh.sh test` exit 0
- [ ] `bun test tools/regressions.test.ts` 全绿
- [ ] `git diff --stat` 里没有纯格式抖动（缩进/排序变化）
- [ ] 新增词条的首尾空格、占位符与源文一致
- [ ] 失效的旧键已删除，不留永不命中的条目
- [ ] 提交信息写清「适配哪个 omp 版本 + 修了什么」
