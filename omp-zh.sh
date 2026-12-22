#!/usr/bin/env bash
# omp 汉化 —— 一键操作入口
#
#   ./omp-zh.sh apply    首次执行一次，汉化并启用更新监听
#   ./omp-zh.sh unwatch  停止监听，保留汉化
#   ./omp-zh.sh restore  停止监听并还原为官方英文版
#   ./omp-zh.sh verify   校验当前产物完整性
#   ./omp-zh.sh test     校验 + 运行时值标签/回退断言
#   ./omp-zh.sh report   生成翻译清单（不修改文件）
#   ./omp-zh.sh status   查看当前状态
set -euo pipefail

HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

if ! command -v bun >/dev/null 2>&1; then
	echo "需要 bun（https://bun.sh）：bun 未安装或不在 PATH 中" >&2
	exit 1
fi

# 依赖只用于解析产物 AST；缺失时自动补齐（首次运行需要网络）
if [[ ! -d "$HERE/node_modules/oxc-parser" ]]; then
	echo "首次运行：安装依赖……"
	(cd "$HERE" && bun install --silent) || {
		echo "依赖安装失败，请手动执行：cd $HERE && bun install" >&2
		exit 1
	}
fi

if [[ "${1:-}" == unwatch ]]; then
	exec bun "$HERE/patch.ts" unwatch
fi

if [[ "${1:-status}" == apply ]]; then
	cd "$HERE"
	exec bun patch.ts setup
fi

# omp 安装路径由 patch.ts 自行探测（OMP_PKG 可覆盖）。
# `patch.ts path` 约定只往 stdout 写一行路径，但模块加载期的进度输出
# （首次侧载新版本时跑 `bun add`）曾经混进来，使 $CLI 变成多行、`[[ -f ]]`
# 判定失败而静默不打补丁。这里取最后一行并显式校验，避免重演。
CLI_RAW="$(cd "$HERE" && bun run patch.ts path 2>/dev/null || true)"
CLI="$(printf '%s\n' "$CLI_RAW" | grep -v '^[[:space:]]*$' | tail -n1)"

run_patch() {
	cd "$HERE"
	bun run patch.ts "$1"
}

case "${1:-status}" in
test)
	cd "$HERE"
	export OMP_ZH_SRC="$CLI"
	TMPDIR_TEST="$(mktemp -d)"
	trap 'rm -rf "$TMPDIR_TEST"' EXIT

	# 所有只读门禁彼此独立，并行执行以缩短总耗时（~55s -> ~4s）
	bun run patch.ts verify >"$TMPDIR_TEST/1.out" 2>&1 & P1=$!
	bun tools/test-value-labels.ts >"$TMPDIR_TEST/2.out" 2>&1 & P2=$!
	bun tools/test-anchors.ts >"$TMPDIR_TEST/3.out" 2>&1 & P3=$!
	bun tools/check-ui-coverage.ts >"$TMPDIR_TEST/4.out" 2>&1 & P4=$!
	bun tools/check-panel-coverage.ts >"$TMPDIR_TEST/5.out" 2>&1 & P5=$!
	bun tools/check-data-safety.ts >"$TMPDIR_TEST/6.out" 2>&1 & P6=$!
	(OMP_ZH=0 bun tools/test-value-labels.ts && OMP_ZH=0 bun tools/test-anchors.ts) >"$TMPDIR_TEST/7.out" 2>&1 & P7=$!
	(bun tools/test-render-hooks.ts && OMP_ZH=0 bun tools/test-render-hooks.ts) >"$TMPDIR_TEST/8.out" 2>&1 & P8=$!

	FAIL=0
	wait "$P1" || FAIL=1
	wait "$P2" || FAIL=1
	wait "$P3" || FAIL=1
	wait "$P4" || FAIL=1
	wait "$P5" || FAIL=1
	wait "$P6" || FAIL=1
	wait "$P7" || FAIL=1
	wait "$P8" || FAIL=1

	cat "$TMPDIR_TEST/1.out"
	echo
	cat "$TMPDIR_TEST/2.out"
	echo
	cat "$TMPDIR_TEST/3.out"
	echo
	echo "--- UI 覆盖率门禁（实测 --help 输出）---"
	cat "$TMPDIR_TEST/4.out"
	echo
	echo "--- 面板覆盖率门禁（设置面板 + 斜杠命令）---"
	cat "$TMPDIR_TEST/5.out"
	echo
	echo "--- 数据安全门禁（SQL / URL / 路径 / 环境变量）---"
	cat "$TMPDIR_TEST/6.out"
	echo
	echo "--- OMP_ZH=0 回退检查 ---"
	cat "$TMPDIR_TEST/7.out"
	echo
	echo "--- 渲染层运行时翻译门禁（动态标签 / 模板 / 内容区屏蔽 / OMP_ZH=0）---"
	cat "$TMPDIR_TEST/8.out"

	exit "$FAIL"
	;;
restore)
	run_patch restore
	chmod +x "$CLI"
	echo "已停止监听并还原为官方英文版。"
	;;
verify)
	run_patch verify
	;;
report)
	run_patch report
	;;
status)
	# macOS bash ships no `timeout`, so probe with it only when present:
	# `timeout 30 …` would exit 127 here and always print 无法执行.
	probe_version() {
		# Ask the generated launcher: it already resolves the sidecar, the
		# bytecode binary and a bun that satisfies the sidecar's engine floor.
		# Running "$CLI" directly would use whatever bun is on PATH, which can
		# be older than the floor and then report 无法执行 for a healthy install.
		local launcher="$HERE/bin/omp-zh"
		if [[ -x "$launcher" ]]; then
			"$launcher" --version 2>/dev/null && return 0
		fi
		if command -v timeout >/dev/null 2>&1; then
			timeout 30 "$CLI" --version 2>/dev/null
		else
			"$CLI" --version 2>/dev/null
		fi
	}
	echo "omp 版本:      $(probe_version || echo '（无法执行）')"
	echo "产物路径:      $CLI"
	if grep -q 'var __omp_i18n_d=' "$CLI"; then
		# BSD wc pads its count with spaces; trim so the message reads cleanly.
		n=$(grep -o '__omp_i18n_t(' "$CLI" | wc -l | tr -d '[:space:]')
		echo "汉化状态:      已应用（约 $n 处调用点）"
	else
		echo "汉化状态:      未应用（官方英文版）"
	fi
	b=$(cd "$HERE" && bun patch.ts list 2>/dev/null | head -1)
	echo "备份:          ${b:-（无）}"
	# Which command actually shows Chinese depends on the install shape, so
	# report the launcher state rather than leaving the user to guess.
	if [[ "$CLI" == *"/.omp-zh/runtime/"* ]]; then
		echo "启动方式:      omp-zh（预编译二进制安装；官方 omp 始终为英文）"
		# Whether omp-zh starts fast depends on the precompiled bytecode binary
		# being present AND newer than the bundle it was built from: an upgrade
		# rewrites cli.js and would otherwise leave the old UI shadowing it.
		VER_DIR="$(dirname "$(dirname "$(dirname "$(dirname "$(dirname "$CLI")")")")")"
		NATIVE="$VER_DIR/omp-zh-native"
		STAMP="$VER_DIR/.omp-zh-fastpath"
		if [[ -x "$NATIVE" && "$NATIVE" -nt "$CLI" ]]; then
			if [[ -f "$STAMP" ]]; then
				echo "启动性能:      字节码二进制（零 Fork 快路径 + PGO）"
			else
				echo "启动性能:      字节码二进制（约 0.15 秒）"
			fi
		elif [[ -x "$NATIVE" ]]; then
			echo "启动性能:      二进制已过期，正在回退 JS 路径（约 1.1 秒）"
			echo "               重跑 apply 可重建：./omp-zh.sh apply"
		else
			echo "启动性能:      JS 路径（约 1.1 秒）"
			echo "               生成字节码二进制可提速约 3 倍：bun patch.ts native"
		fi
		if command -v omp-zh >/dev/null 2>&1; then
			echo "               omp-zh 已在 PATH 中：$(command -v omp-zh)"
		else
			echo "               警告：omp-zh 不在 PATH 中，请执行：export PATH=\"\$HOME/.omp-zh/bin:\$PATH\""
		fi
	else
		echo "启动方式:      omp（就地汉化，直接运行即为中文）"
	fi
	;;
*)
	echo "用法: $0 {apply|unwatch|restore|verify|test|report|status}" >&2
	exit 1
	;;
esac
