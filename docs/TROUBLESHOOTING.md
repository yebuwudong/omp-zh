# 故障排查

## 先做这三步

```bash
cd ~/.omp-zh
./omp-zh.sh status      # 状态、目标版本、启动方式、PATH 检查
bun patch.ts doctor     # 环境、目标路径、产物形态、备份清单
./omp-zh.sh verify      # 产物完整性与不变量
```

`doctor` 在**目标解析失败时也不会崩**——那正是最需要它的时候。提 issue 时请贴
`status` 与 `doctor` 的完整输出，以及 omp 版本（`omp --version`）与安装方式。

Windows 用 `.\omp-zh.ps1 status` / `.\omp-zh.ps1 doctor`，其余见 [WINDOWS.md](WINDOWS.md)。

---

## 界面还是英文

**确认你在用哪个命令启动。** 预编译二进制安装（`curl https://omp.sh/install | sh`）
下，官方 `omp` 永远是英文，必须用 `omp-zh`。`./omp-zh.sh status` 最后一行会写明启动方式。

如果 `omp-zh` 本身就是英文：

```bash
bun patch.ts check            # 只检查不改写，看分类与词典匹配
bun patch.ts probe "某段英文"  # 看这个字符串每处出现的角色与判定
```

- `banned:*` / `skipped` → 该文本在逻辑/身份位，按设计不翻译（通常是枚举值、协议名、模型名）。
- 角色是 `propDisplay` 但没命中词典 → 词典缺条目，跑 `bun tools/translate.ts` 补。
- 上游刚发版 → 先 `./omp-zh.sh apply`，再看有没有锚点失配输出。

**只有部分英文**（半句话是中文）说明这是带插值的模板：`__omp_i18n_f` 逐片段查表，
缺的片段就渲染英文。错误路径的插值片段（如 `" is not supported by "`）是刻意保留的，
逐片段翻译会破坏中文语序。

## `apply` 看起来卡住没反应

`apply` 正常耗时约 **60 秒**，其中两段没有输出：

| 阶段 | 耗时 | 输出 |
|---|---|---|
| 还原旧汉化 + 解析 21 MB 产物 | 0–10 秒 | 几乎没有 |
| 扫描、分类、改写、锚点适配 | 10–40 秒 | 刷数百行 |
| 预编译字节码二进制（约 190 MB） | 40–52 秒 | **没有输出** |
| 断言 + 生成启动器 | 52–60 秒 | 少量 |

在非 TTY 环境（管道、`tee`、部分 IDE 终端）里 stdout 是块缓冲的，整段日志会等到
结束才一次性吐出，看起来就像卡死。想确认还活着：

```bash
OMP_ZH_NO_NATIVE=1 ./omp-zh.sh apply   # 跳过 11 秒编译，约 45 秒完成（启动回退到 1.1 秒）
```

真正可能无限等待的是 `install.sh` 里的 `git pull`（无超时）。网络或凭据卡住时：

```bash
cd ~/.omp-zh && git pull && ./omp-zh.sh apply
```

## 打补丁后正在运行的 omp 无响应

`apply` 会重建预编译二进制，其 mtime 参与 daemon 的 build stamp 计算，
于是下次启动会看到 `Upgrading the omp daemon` 并重启共享 daemon，
正在运行的 TUI 会话可能短暂无响应（停在 `Working...`）。

**打补丁前先退出所有运行中的 `omp-zh`**，打完再开。

## 启动比官方慢

| 情况 | 启动耗时 | 处理 |
|---|---|---|
| 预编译二进制可用 | 约 0.2 秒 | 正常 |
| 走了 bun 跑 JS（回退） | 约 1.1 秒 | 看 `apply` 里预编译为什么失败 |
| 每次都要 5 秒以上 | 异常 | `bun patch.ts doctor` 看目标解析 |

预编译失败常见原因：Bun < 1.4.4、磁盘空间不足（每版本约 190 MB）、
二进制比 `cli.js` 旧（重跑 `apply` 会先删再编）。单独重建：`bun patch.ts native`。

## 报错

**`ENOENT: ~/.bun/install/global/...`**
扫描工具找错了目标。新版已改为向补丁器询问路径；若仍出现，显式指定：

```bash
export OMP_ZH_SRC=/path/to/dist/cli.js   # 或 OMP_PKG=/path/to/package
```

**`Bun runtime must be >= 1.4.4`**
用旧 bun 编出的二进制。升级 bun 后 `bun patch.ts native` 重编。

**`Failed to generate bytecode`**
预编译参数不对（必须 `--format=esm`）或 cwd 不在侧载目录内。直接
`OMP_ZH_NO_NATIVE=1 ./omp-zh.sh apply`，功能不受影响。

**`bun: command not found`**
`bash -lc` 等非交互 shell 的 PATH 里常常没有 bun（交互 shell 才有 `~/.bun/bin`）。
用绝对路径 `~/.bun/bin/bun`，或把 `~/.bun/bin` 加进 PATH。

**`anchor not applied` / `anchor not unique`**
上游改了文案或重排了代码。`bun patch.ts anchors` 列出全部锚点的命中情况；
维护者处理方式见 [MAINTAINING.md](MAINTAINING.md#锚点为什么不能直接改文本)。

## 还原与备份

```bash
./omp-zh.sh restore      # 还原官方英文版（同时删除预编译二进制）
./omp-zh.sh list         # 列出备份
```

备份在 `<omp 安装目录>/dist/.omp-zh-backup/`（多个版本、多份 clone 共用），
带时间戳，可手工拷回。`apply` 是幂等的：重复执行会先还原再重打，不会叠加。

## 临时切英文

```bash
OMP_ZH=0 omp-zh     # 二进制安装
OMP_ZH=0 omp        # npm / bun -g 就地安装
```

不改任何文件，用于确认某个问题是汉化引起的还是上游本身的行为。
