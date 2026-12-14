#!/usr/bin/env bash
# omp 汉化 —— 一行命令入口（始终拉取最新补丁）
#
#   curl -fsSL https://raw.githubusercontent.com/yebuwudong/omp-zh/main/install.sh | bash
#
# 可选参数（透传给 omp-zh.sh）：
#   curl -fsSL .../install.sh | bash -s -- status    # 查看状态
#   curl -fsSL .../install.sh | bash -s -- restore   # 还原英文
#
# 环境变量：
#   OMP_ZH_HOME   补丁仓库的本地目录（默认 ~/.omp-zh）
set -euo pipefail

REPO="https://github.com/yebuwudong/omp-zh.git"
TARBALL="https://github.com/yebuwudong/omp-zh/archive/refs/heads/main.tar.gz"
DIR="${OMP_ZH_HOME:-$HOME/.omp-zh}"
CMD="${1:-apply}"

die() { echo "错误：$*" >&2; exit 1; }

command -v bun >/dev/null 2>&1 || die "需要 bun（https://bun.sh）——请先安装：curl -fsSL https://bun.sh/install | bash"

# 拉取或更新补丁仓库。git 不可用时退回 tarball（无法增量更新，但保证能装上）。
if [[ -d "$DIR/.git" ]]; then
	# Pull the upstream default branch, not whatever branch happens to be
	# checked out: a user who switched branches while debugging (or who cloned
	# a fork) has no tracking information, and a bare `git pull` then exits 1
	# with "There is no tracking information for the current branch" — the
	# installer would refuse to update even though the remote is reachable.
	if ! git -C "$DIR" pull --ff-only --quiet origin main; then
		# Diverged or offline: fall back to a hard sync so the update still lands.
		git -C "$DIR" fetch --quiet origin main || die "更新 $DIR 失败，请检查网络；如需强制同步：rm -rf $DIR 后重跑本命令"
		git -C "$DIR" checkout --quiet -B main origin/main || die "同步 $DIR 到 origin/main 失败；如需强制同步：rm -rf $DIR 后重跑本命令"
	fi
elif [[ -d "$DIR" && -n "$(ls -A "$DIR" 2>/dev/null)" ]]; then
	# 目录存在但不是 git 仓库（旧 tarball 安装）：原地覆盖为最新版
	if command -v git >/dev/null 2>&1; then
		rm -rf "$DIR"
		git clone --depth 1 --quiet "$REPO" "$DIR" || die "克隆 $REPO 失败"
	else
		curl -fsSL "$TARBALL" | tar -xz -C "$DIR" --strip-components=1 --overwrite || die "下载最新版失败"
	fi
elif command -v git >/dev/null 2>&1; then
	git clone --depth 1 --quiet "$REPO" "$DIR" || die "克隆 $REPO 失败"
else
	mkdir -p "$DIR"
	curl -fsSL "$TARBALL" | tar -xz -C "$DIR" --strip-components=1 || die "下载最新版失败"
fi

cd "$DIR"
[[ -f ./omp-zh.sh ]] || die "$DIR 里没有 omp-zh.sh，仓库内容异常"

# 预编译二进制安装：补丁器会侧载同版本 JS 运行时并生成启动器，
# 之后用 `omp-zh` 启动（而不是 `omp`）。这里给出提示。
if command -v omp >/dev/null 2>&1; then
	case "$(head -c 4 "$(command -v omp)" 2>/dev/null | od -An -tx1 | tr -d ' \n')" in
	7f454c46|feedface|feedfacf|cffaedfe|cafebabe|4d5a)
		echo
		echo "检测到 omp 是预编译二进制：汉化会侧载同版本 JS 运行时。"
		echo "完成后用 \`omp-zh\` 启动中文版（原 omp 保持不变）。"
		echo
		;;
	esac
fi

# babel/parser 用于解析 23MB 产物；首次安装或依赖缺失时自动补齐。
if [[ ! -d ./node_modules/@babel/parser ||  ! -d ./node_modules/oxc-parser ]]; then
	echo "安装依赖……"
	bun install --silent || bun install || die "依赖安装失败：cd $DIR && bun install"
fi

exec ./omp-zh.sh "$CMD"
