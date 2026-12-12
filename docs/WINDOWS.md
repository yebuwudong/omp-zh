# Windows 使用说明

omp 官方为 Windows 提供预编译的 `.exe`，字节码产物无法就地改写，因此汉化走**侧载**路线：
把同版本的 JS 运行时放到 `~\.omp-zh\runtime\<版本>\`，再生成 `omp-zh.cmd` 启动器调用它。
官方 `omp` 保持英文——这是设计如此，不是补丁失败。

## 安装

### 方式一：官方预编译二进制（最常见）

先装 bun，然后一行命令：

```powershell
powershell -c "irm bun.sh/install.ps1 | iex"     # 装 bun（已装可跳过）
irm https://raw.githubusercontent.com/yebuwudong/omp-zh/main/install.ps1 | iex
```

`install.ps1` 会拉取补丁仓库到 `$env:USERPROFILE\.omp-zh`（可用 `OMP_ZH_HOME` 覆盖），
安装依赖，然后委托 `patch.ts setup` 完成「还原→应用→校验→值标签断言」。

启动：

```powershell
omp-zh          # 中文
omp             # 官方版，仍是英文
```

侧载目录 `~\.omp-zh\runtime\<版本>\`；启动器 `~\.omp-zh\bin\omp-zh.cmd`，
同时复制一份到 `%APPDATA%\npm`（npm 在 Windows 上放进用户 PATH 的目录）。

### 方式二：npm / bun 全局包（就地汉化）

如果 omp 是用 npm / bun 装的（不是 `.exe`），产物是纯 JS，可以直接改写：

```powershell
cd $env:USERPROFILE\.omp-zh
\.\omp-zh.ps1 apply
```

之后直接敲 `omp` 就是中文，不需要启动器。

### 日常命令

```powershell
.\omp-zh.ps1 status     # 状态（实际调用 patch.ts doctor）
.\omp-zh.ps1 apply      # 应用 / 重新应用（omp 升级后重跑）
.\omp-zh.ps1 verify     # 校验产物
.\omp-zh.ps1 restore    # 还原英文版
.\omp-zh.ps1 doctor     # 环境诊断，贴 issue 用
```

编排逻辑全在 `patch.ts setup` 里，与 bash 版共用同一份实现；`omp-zh.ps1`
只负责启动进程与透传参数。

## 指定 omp 位置

自动解析失败时（自定义安装路径、绿色版、Scoop 等），显式指定：

```powershell
$env:OMP_PKG = 'C:\path\to\omp.exe'          # 预编译二进制
$env:OMP_PKG = 'C:\path\to\packagedir'       # 包目录
$env:OMP_ZH_SRC = 'C:\path\to\dist\cli.js'   # 直接指定产物（绕过一切探测）
```

`OMP_PKG` 指向 `.exe` 时识别为预编译二进制，自动走侧载；
指向 `.cmd` / `.ps1` 包装脚本时会顺着脚本内容找出它真正执行的 JS 产物
（npm、bun、pnpm、nvm-windows 的布局都被覆盖）。

## 与 Linux 的差异

| 项目 | Linux / macOS | Windows |
|---|---|---|
| 启动器 | `bin/omp-zh`（sh） | `bin/omp-zh.cmd`（批处理） |
| 放到 PATH | 软链 `~/.local/bin`（不覆盖已有） | 复制到 `%APPDATA%\npm` |
| 预编译字节码二进制 | 默认启用（约 0.2 秒） | **跳过**，启动约 0.9 秒 |
| 权限位 | `chmod +x` | 不适用（改 `.cmd` 内容） |
| 一键安装 | `install.sh`（sh） | `install.ps1`（PowerShell） |

Windows 跳过预编译是刻意的：`.cmd` 直接让 bun 跑 JS，比给 `.exe` 打字节码更稳定。
需要更强启动性能时，可在 WSL 或 Git Bash 下按 Linux 路线安装（与 Linux 完全一致）。

批处理里 sh 分支用 POSIX 正斜杠、bun 分支用反斜杠——这是 `.cmd` 解析器的要求，
手工改启动器时务必保留。

## 已验证范围

- x64 / PowerShell 7 / Bun ≥ 1.4.4 / omp 18.11.1 及之后版本：
  侧载汉化、中文启动、`OMP_ZH=0` 回退、`verify` 校验、字节一致还原，全部实测通过。
- Linux 上的 `pwsh` 已验证 `status` / `verify` 两条路径的脚本兼容性。
- **未验证**：Windows arm64、Windows 上的 npm 全局包形态、Windows Terminal 之外的终端。
  遇到问题请附 `.\omp-zh.ps1 doctor` 的完整输出。

## 限制

- 需要 PowerShell 5.1 或更新版本（脚本用到的 cmdlet 在 5.1 之前不存在）。
  推荐 PowerShell 7。
- 不做符号链接、不改权限位：Windows 上一律用 `.cmd` 包装。
- 无 `git` 时用 tarball 覆盖更新；本地有未提交改动时 `git pull` 会失败并回退到 tarball
  （原目录会被移到 `~\.omp-zh.bak`）。
- 原生 CMD 里 `install.sh` / `omp-zh.sh` 不可用；Git Bash 与 WSL 下与 Linux 相同。
