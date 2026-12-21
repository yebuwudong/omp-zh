# Windows 使用说明

omp 官方为 Windows 提供预编译的 `.exe`，字节码产物无法就地改写，因此汉化走**侧载**路线：
把同版本的 JS 运行时放到 `~\.omp-zh\runtime\<版本>\`，再生成 `omp-zh.cmd` 启动器调用它。
官方 `omp` 保持英文——这是设计如此，不是补丁失败。

## 安装

**首次安装或从旧版补丁升级时，执行一次安装命令即可。** 官方 `.exe` 和 npm / bun 全局包共用以下步骤。以后照常升级 omp，监听器会自动静默汉化。

```powershell
powershell -c "irm bun.sh/install.ps1 | iex"     # 装 bun（已装可跳过）
irm https://raw.githubusercontent.com/yebuwudong/omp-zh/main/install.ps1 | iex
```

`install.ps1` 会拉取补丁仓库到 `$env:USERPROFILE\.omp-zh`（可用 `OMP_ZH_HOME` 覆盖），
安装依赖，再由 `patch.ts setup` 应用补丁、校验并启用监听。监听器随当前用户登录启动。
最近一次自动汉化的日志在 `$env:USERPROFILE\.omp-zh\watch\watch.log`。

### 官方预编译二进制

```powershell
omp-zh          # 中文
omp             # 官方版，仍是英文
```

侧载目录 `~\.omp-zh\runtime\<版本>\`；启动器 `~\.omp-zh\bin\omp-zh.cmd`，
同时复制一份到 `%APPDATA%\npm`（npm 在 Windows 上放进用户 PATH 的目录）。

### npm / bun 全局包

安装脚本会就地汉化 JS 产物，直接运行 `omp` 即可。

### 日常命令

```powershell
cd $env:USERPROFILE\.omp-zh
.\omp-zh.ps1 status     # 状态（实际调用 patch.ts doctor）
.\omp-zh.ps1 apply      # 手动应用并开启监听
.\omp-zh.ps1 unwatch    # 停止监听，保留汉化
.\omp-zh.ps1 verify     # 校验产物
.\omp-zh.ps1 restore    # 停止监听并还原英文版
.\omp-zh.ps1 doctor     # 环境诊断，贴 issue 用
```

编排逻辑全在 `patch.ts setup` 里，与 bash 版共用同一份实现；`omp-zh.ps1`
只负责启动进程与透传参数。

## 指定 omp 位置

自动解析失败时（自定义安装路径、绿色版、Scoop 等），任选一个路径设置 `OMP_PKG`。自定义位置默认跳过监听，需自动汉化时同时设置 `$env:OMP_ZH_WATCH = '1'`，再运行安装命令。

```powershell
$env:OMP_PKG = 'C:\path\to\omp.exe'          # 预编译二进制
$env:OMP_PKG = 'C:\path\to\packagedir'       # 包目录
$env:OMP_PKG = 'C:\path\to\dist\cli.js'      # 直接指定产物
```

`OMP_PKG` 指向 `.exe` 时识别为预编译二进制，自动走侧载；
指向 `.cmd` / `.ps1` 包装脚本时会顺着脚本内容找出它真正执行的 JS 产物
（npm、bun、pnpm、nvm-windows 的布局都被覆盖）。

## 与 Linux 的差异

| 项目 | Linux / macOS | Windows |
|---|---|---|
| 启动器 | `bin/omp-zh`（零 Fork 快路径 sh） | `bin/omp-zh.cmd`（优先 `omp-zh-native.exe`，回退 Bun） |
| 放到 PATH | 软链 `~/.local/bin`（不覆盖已有） | 复制到 `%APPDATA%\npm` |
| 预编译字节码二进制 | 默认启用（支持自动复用官方 Release 或本地 PGO 编译） | **已启用**（支持自动复用 `omp-zh-windows-x64.exe` 或本地编译；可设 `OMP_ZH_NO_NATIVE=1` 跳过） |
| 权限位 | `chmod +x` | 不适用（改 `.cmd` 内容） |
| 一键安装 | `install.sh`（sh） | `install.ps1`（PowerShell） |

Windows 端现已同步支持预编译 `omp-zh-native.exe`：若远端 Release 有字节一致的 `omp-zh-windows-x64.exe` 将直接下载校验复用，否则在后台本地编译；编译期间或设 `OMP_ZH_NO_NATIVE=1` 时，`omp-zh.cmd` 自动回退 Bun 直接运行 JS。

批处理里 sh 分支用 POSIX 正斜杠、bun 分支用反斜杠——这是 `.cmd` 解析器的要求，
手工改启动器时务必保留。

## 已验证范围

- x64 / PowerShell 7 / Bun ≥ 1.4.4 / omp 18.11.1 及之后版本：
  侧载汉化、中文启动、`OMP_ZH=0` 回退、`verify` 校验、字节一致还原，全部实测通过。
- Linux 上的 `pwsh` 已验证 `status` / `verify` 两条路径的脚本兼容性。
- **未验证**：自动监听与登录自启动、Windows arm64、Windows 上的 npm 全局包形态、Windows Terminal 之外的终端。
  遇到问题请附 `.\omp-zh.ps1 doctor` 的完整输出。

## 限制

- 需要 PowerShell 5.1 或更新版本（脚本用到的 cmdlet 在 5.1 之前不存在）。
  推荐 PowerShell 7。
- 不做符号链接、不改权限位：Windows 上一律用 `.cmd` 包装。
- 无 `git` 时用 tarball 覆盖更新；本地有未提交改动时 `git pull` 会失败并回退到 tarball
  （原目录会被移到 `~\.omp-zh.bak`）。
- 原生 CMD 里 `install.sh` / `omp-zh.sh` 不可用；Git Bash 与 WSL 下与 Linux 相同。
