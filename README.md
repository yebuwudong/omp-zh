# omp 中文界面汉化

<p align="center">
  <img src="assets/logo.svg" alt="omp-zh" width="720">
</p>

<p align="center">
  <a href="https://linux.do"><img src="https://img.shields.io/badge/社区-LINUX%20DO-blue" alt="LINUX DO"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/许可-MIT-green" alt="MIT"></a>
  <a href="./CHANGELOG.md"><img src="https://img.shields.io/badge/更新日志-CHANGELOG-informational" alt="CHANGELOG"></a>
</p>

把已安装的官方 omp 界面汉化为简体中文：**不改变版本、不替换安装、不动运行时结构**。
补丁器按 AST 角色定位、随上游持续适配，不绑定具体版本号——上游发新版后重跑一条命令即可。

- 词典 9,800+ 条，改写约 6,200 处字面量、3,100+ 处模板片段
- 支持 npm / bun 全局包（就地汉化）与官方预编译二进制（侧载运行时）
- 自带三层门禁：语法完整、显示位无残留英文、数据通道零改写

本项目已链接认可 [LINUX DO](https://linux.do) 社区，并参与其
[开源推广](https://linux.do/t/topic/1776670)。

## 安装

Linux / macOS（一条命令，始终用最新补丁）：

```bash
curl -fsSL https://raw.githubusercontent.com/yebuwudong/omp-zh/main/install.sh | bash
```

Windows（PowerShell 7+）：

```powershell
irm https://raw.githubusercontent.com/yebuwudong/omp-zh/main/install.ps1 | iex
```

手动安装（等价）：

```bash
git clone https://github.com/yebuwudong/omp-zh.git ~/.omp-zh
cd ~/.omp-zh && ./omp-zh.sh apply
```

依赖：[Bun](https://bun.sh) ≥ **1.4.4**、`git`（无 git 时自动回退 tarball 下载）。
安装目录默认 `~/.omp-zh`，可用 `OMP_ZH_HOME` 覆盖。

### 装完怎么启动

| omp 安装方式 | 汉化做法 | 启动命令 |
|---|---|---|
| `bun install -g` / npm / nix | 就地改写包内 `dist/cli.js` | `omp`（直接就是中文） |
| **官方预编译二进制** | 侧载同版本 JS 运行时 + 生成启动器 | `omp-zh`（官方 `omp` 保持英文） |
| 源码构建 | 改写构建产物 | `omp` |

二进制安装时**官方 `omp` 仍是英文，这是设计如此**，不是补丁失败。
`omp-zh` 会自动软链到 `~/.local/bin`（已存在则不覆盖），新开终端即可直接敲。

不确定该用哪个？`./omp-zh.sh status` 最后一行会写明启动方式。

## 使用

```bash
cd ~/.omp-zh
./omp-zh.sh status     # 当前状态、启动方式、PATH 检查
./omp-zh.sh apply      # 应用 / 重新应用（omp 升级后重跑）
./omp-zh.sh verify     # 产物完整性与不变量断言
./omp-zh.sh test       # verify + 门禁 + 运行时断言
./omp-zh.sh restore    # 还原官方英文版
./omp-zh.sh report     # 逐键统计：哪些词条命中、哪些落空
```

临时切回英文（不改文件）：

```bash
OMP_ZH=0 omp-zh     # 二进制安装
OMP_ZH=0 omp        # npm / bun -g 就地安装
```

### 更新

补丁跟随上游持续更新，两种方式等价：

```bash
# 方式一：重跑安装命令（自动 pull + 应用）
curl -fsSL https://raw.githubusercontent.com/yebuwudong/omp-zh/main/install.sh | bash

# 方式二：更新已 clone 的目录
cd ~/.omp-zh && git pull && ./omp-zh.sh apply
```

`git pull` 只对已 clone 过的目录有效；首次安装请用上面的安装命令。

### omp 升级后

`omp upgrade` / `bun install -g` 会覆盖 `dist/cli.js`，汉化随之丢失，重跑 `./omp-zh.sh apply` 即可。
补丁器自带两层自动适配，绝大多数上游发版无需人工介入：

1. **标识符重命名**——官方每次重打包都会重命名压缩后的内部变量（`$3e`→`Sje`），
   锚点精确匹配失败时切换到通配匹配，自动捕获新名字。
2. **文案改为动态渲染**——上游把写死的提示改成按快捷键表拼装时，字面量彻底消失，
   由锚点的 `alts` 多形态声明逐形态尝试。

只有上游**改动文案或删除代码**（既非重命名、也非形态变化）才会真正失配，
此时 `apply` 会报错退出且不写出坏产物（英文版原样保留），把报错贴到 issue 即可。

细节见 [docs/MAINTAINING.md](docs/MAINTAINING.md) 与 [CHANGELOG.md](./CHANGELOG.md)。

## 启动性能

侧载运行时是约 30 MB 的 JS 产物，每次启动都要重新解析编译。`apply` 会自动把它预编译成
带字节码的独立二进制（`runtime/<版本>/omp-zh-native`），启动器优先使用：

| 启动路径 | 耗时（arm64 实测） |
|---|---|
| 字节码二进制（默认） | **约 0.2 秒** |
| bun 读取 JS 产物（回退） | 约 1.1 秒 |
| 官方 omp（原生，无汉化） | 约 0.13 秒 |

原包、补丁规则和词典与已验证记录匹配时，`apply` 复用补丁位置并核对产物 SHA-256。
本机 omp 19.6.0 实测约 2 秒可用，另计依赖和运行时下载。不同原包的记录按 SHA-256 分开保存。首次遇到没有匹配记录的版本时，需要完整分析。
字节码在后台生成，每版本约占 190 MB。编译期间或失败时，启动器直接运行 JS。
可设 `OMP_ZH_NO_NATIVE=1` 跳过，或 `bun patch.ts native` 单独重建。

> 编译接口有三个硬性约束（`--format=esm` 必需、必须在侧载目录内编译、二进制须比 `cli.js` 新），
> 原因写在 `patch.ts` 注释与 [docs/MAINTAINING.md](docs/MAINTAINING.md#预编译字节码二进制) 中。

Windows 的启动器走 JS 路径、默认跳过预编译，上表不适用；见 [docs/WINDOWS.md](docs/WINDOWS.md)。

## 汉化范围

**已汉化**：设置面板（分组、条目、描述、页脚提示、右列值标签）、欢迎屏与首启向导、
供应商登录说明、状态栏通知、错误与警告文案、斜杠命令描述与状态、27 条欢迎提示。

**不汉化**（有意保留英文）：

| 类别 | 例子 | 原因 |
|---|---|---|
| 面向模型的提示词 | 工具 JSON-Schema 的 `description`、`summary` | 属 prompt，翻译会改变 agent 行为 |
| 枚举与协议值 | `low`/`high`/`xhigh`、`braille`、`rebuild`、`true`/`false` | 参与 `===`、`switch` 与持久化，翻译破坏逻辑 |
| 设置分组标识 | `TAB_GROUPS` 数组与 `ui.group` | 排序用 `indexOf` 匹配，两侧必须一致 |
| 命令与参数名 | `--auto-approve`、`/settings` | 输入标识符 |
| 用户数据 | 模型名、提供商名、版本号、工作目录 | 运行时数据，非界面文案 |

## 安全设计

补丁器只改写**能证明是展示用途**的字符串字面量，判定基于 AST 上下文：

- ✅ `label:`/`description:`/`title:` 等属性值、主题样式函数参数（`fg`/`bold`/`showStatus`）、
  设置分组名（属性侧与 `TAB_GROUPS` 数组侧同时翻译）、`return` 中的短状态标签
- ❌ 对象键、import 源、比较运算、`switch` 分支、正则、计算属性、枚举数组、
  集合构造调用、模型侧 schema 子树

任何字符串只要在某处出现在逻辑/身份位，就**整条跳过**，避免同一文本半英半中。
拼接模板单独处理：整段包进运行时片段函数 `__omp_i18n_f`，在拼装完成后逐片段查表。

`./omp-zh.sh verify` 会重新解析产物并断言：语法完整（约 21 MB 零解析错误）、
所有 CJK 字面量都经翻译函数、调用参数都在词典内、无标识符粘连、无原型属性名被包裹。

<details>
<summary>原型链陷阱（曾静默破坏 25 处上游防护，已修复）</summary>

```js
// 上游源码：跳过原型污染键
if (k === "__proto__" || k === "constructor") continue;
// 错误改写后：__omp_i18n_t("__proto__") 返回 Object.prototype，比较恒为 false
```
`dict["__proto__"]` 返回 `Object.prototype` 而非 `undefined`，会骗过 `!== undefined` 守卫。
修复：所有查表改用 `Object.hasOwn`，并用 `FORBIDDEN_KEYS` 显式拒绝 13 个原型属性名。
</details>

## 诊断

```bash
bun patch.ts doctor
```

输出环境信息、解析到的目标路径、产物形态与备份清单；**目标解析失败时也不会崩**
（这正是最需要诊断的时候）。Windows 上额外输出 `USERPROFILE`、`APPDATA`、`PATHEXT`、
是否找到 `sh`，以及包装脚本解析出的真实 bundle 路径。提 issue 时贴整段即可。

`doctor` 只检查现有文件，不下载侧载运行时、不创建启动器。其余故障见
[docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)。

## 维护者

上游每次发版会带来十几条新文案，补译一条命令：

```bash
cd ~/.omp-zh && bun tools/translate.ts   # 扫描 → 翻译 → 自查 → 并入 → 验证（--push 才发布）
```

流程、参数、质量门禁与全部底层工具见 [docs/MAINTAINING.md](docs/MAINTAINING.md)。

## 文档

| 文档 | 内容 |
|---|---|
| [CHANGELOG.md](./CHANGELOG.md) | 版本适配记录与行为变更 |
| [docs/MAINTAINING.md](docs/MAINTAINING.md) | 补译流程、锚点机制、门禁与工具说明 |
| [docs/WINDOWS.md](docs/WINDOWS.md) | Windows 安装、验证范围与限制 |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | 常见故障与排查顺序 |

## 已知限制

- 少量词典未收录条目仍为英文；错误路径的插值片段（如 `" is not supported by "`）
  逐片段翻译会破坏中文语序，暂保持英文。
- 译文源自社区分支，个别术语可能与上游新增功能不完全对齐。
- Windows 仅在 x64 + PowerShell 7 真机验证，arm64 与 npm 全局包形态待反馈。

## 来源与许可

以 [MIT](./LICENSE) 发布。译文取自 [yequ172672/oh-my-pi-cn](https://github.com/yequ172672/oh-my-pi-cn)
（MIT，与上游 [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi) 同许可），
本地仅做版本适配与安全裁剪，未改动译文语义。再分发时请保留 `LICENSE` 中的原始版权声明。
