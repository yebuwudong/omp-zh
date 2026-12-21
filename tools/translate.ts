#!/usr/bin/env bun
/**
 * One-command dictionary maintenance: scan gaps, translate, review, install,
 * verify, and (optionally) publish.
 *
 * Upgraded pipeline:
 *   - Single-pass gap scan via `tools/extract-gaps.ts` (oxc-parser + in-process
 *     `decideAll()` verdict filtering — eliminates the redundant 22 MB
 *     `patch.ts probe --keys` parse!)
 *   - High-concurrency cached translation with smart Pass 2 refinement
 *   - Phase-by-phase timing breakdown
 *   - Optional quality audit gate (`--quality-audit`)
 *
 * Usage:
 *   bun tools/translate.ts                  # 全自动：扫描 → 翻译 → 并入 → 验证
 *   bun tools/translate.ts --review         # 停在审阅（只产出候选，不写词典）
 *   bun tools/translate.ts --dry-run        # 只扫描 + 翻译，不写词典
 *   bun tools/translate.ts --no-templates   # 跳过插值模板片段
 *   bun tools/translate.ts --review-all     # 强制对 100% 条目做二次复核
 *   bun tools/translate.ts --no-review      # 单轮翻译（最快）
 *   bun tools/translate.ts --no-apply       # 写入词典后跳过 apply/test
 *   bun tools/translate.ts --push           # 验证通过后自动 commit + push
 */

import * as path from "node:path";

const WORK = path.resolve(import.meta.dir, "..");
const GAPS_PATH = path.join(WORK, "report-gaps.json");
const CANDIDATES_PATH = path.join(WORK, "dict-candidates.json");

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
	const i = args.indexOf(name);
	return i === -1 ? undefined : args[i + 1];
};
const has = (name: string): boolean => args.includes(name);

const MODEL = flag("--model") ?? process.env.OMP_ZH_MODEL;
const STOP_FOR_REVIEW = has("--review") || has("-r");
const DO_PUSH = has("--push");
const DRY_RUN = has("--dry-run");
const NO_APPLY = has("--no-apply");

const run = async (
	cmd: string[],
	opts: { cwd?: string; inherit?: boolean } = {},
): Promise<{ code: number; out: string; err: string; both: string }> => {
	const proc = Bun.spawn(cmd, {
		cwd: opts.cwd ?? WORK,
		stdout: opts.inherit ? "inherit" : "pipe",
		stderr: opts.inherit ? "inherit" : "pipe",
		env: process.env,
	});
	let out = "";
	let err = "";
	if (!opts.inherit) {
		[out, err] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
	}
	const code = await proc.exited;
	return { code, out, err, both: out + err };
};

const step = (n: number, text: string): void => console.log(`\n\u001b[1m[${n}/6]\u001b[0m ${text}`);
const timings: [string, number][] = [];
const tTotal = performance.now();

// ── 1. scan (single-pass Oxc + in-process decideAll verdicts) ───────────────

step(1, "扫描缺口（oxc-parser 单次遍历 + 进程内补丁器判定）");
const t1 = performance.now();
const scanArgs = ["bun", path.join(WORK, "tools", "extract-gaps.ts"), "--quiet", "--json", GAPS_PATH];
if (has("--no-templates")) scanArgs.push("--no-templates");
if (has("--include-other")) scanArgs.push("--include-other");
const scan = await run(scanArgs);
timings.push(["scan", performance.now() - t1]);
if (scan.code !== 0) {
	console.error(scan.both.slice(-2000));
	process.exit(1);
}
console.log(scan.out.trim());

const gaps = JSON.parse(await Bun.file(GAPS_PATH).text()) as {
	entries: { key: string; role: string; count: number; snippet: string }[];
};
if (gaps.entries.length === 0) {
	console.log("没有缺口——词典已覆盖当前产物的全部界面字符串。");
	process.exit(0);
}

// ── 2. translate ────────────────────────────────────────────────────────────

step(2, MODEL ? `高速并发翻译 + 智能复核（模型：${MODEL}）` : "高速并发翻译 + 智能复核（自动读取 models.yml）");
const t2 = performance.now();
const trArgs = ["bun", path.join(WORK, "tools", "auto-translate.ts"), "--gaps", GAPS_PATH];
if (MODEL) trArgs.push("--model", MODEL);
if (has("--endpoint")) trArgs.push("--endpoint", flag("--endpoint")!);
if (has("--batch")) trArgs.push("--batch", flag("--batch")!);
if (has("--concurrency")) trArgs.push("--concurrency", flag("--concurrency")!);
if (has("--no-review")) trArgs.push("--no-review");
if (has("--review-all")) trArgs.push("--review-all");
if (has("--no-cache")) trArgs.push("--no-cache");
const tr = await run(trArgs, { inherit: true });
timings.push(["translate", performance.now() - t2]);
if (tr.code !== 0) process.exit(tr.code);
if (!(await Bun.file(CANDIDATES_PATH).exists())) {
	console.error("翻译未产出候选文件");
	process.exit(1);
}

const candidates = JSON.parse(await Bun.file(CANDIDATES_PATH).text()) as {
	candidates: { key: string; zh: string; flags: string[]; hard?: boolean }[];
};
const hardBlocked = candidates.candidates.filter(c => c.hard);
const acceptable = candidates.candidates.filter(c => !c.hard && c.zh && c.zh !== c.key);
const softFlagged = acceptable.filter(c => c.flags.length > 0);
console.log(`\n候选汇总：${candidates.candidates.length} 条（可并入 ${acceptable.length}，软提示 ${softFlagged.length}，硬拦截 ${hardBlocked.length}）`);
if (hardBlocked.length > 0) {
	console.log("\n硬拦截条目（不会自动并入，需人工处理）：");
	for (const c of hardBlocked.slice(0, 20)) {
		console.log(`  ✗ ${JSON.stringify(c.key)}\n     ${JSON.stringify(c.zh)}  [${c.flags.join("; ")}]`);
	}
}

// ── 3. review ───────────────────────────────────────────────────────────────

if (DRY_RUN) {
	console.log(`\n--dry-run：停在审阅阶段。候选见 ${CANDIDATES_PATH}`);
	process.exit(0);
}
if (acceptable.length === 0) {
	console.log("没有可自动接受的条目。");
	process.exit(0);
}

step(3, "审阅候选");
console.log(`将并入 dict-extra.json：${acceptable.length} 条（完整清单见 ${CANDIDATES_PATH}）`);
if (STOP_FOR_REVIEW) {
	console.log("(--review：停在审阅阶段，不写入词典)");
	process.exit(0);
}

// ── 4. install ──────────────────────────────────────────────────────────────

step(4, "并入词典 dict-extra.json + 质量检查");
const t4 = performance.now();
const acc = await run(["bun", path.join(WORK, "tools", "auto-translate.ts"), "--accept"]);
console.log(acc.both.trim());
if (acc.code !== 0) process.exit(acc.code);

const audit = await run(["bun", path.join(WORK, "tools", "audit-quality.ts"), "--file", "dict-extra.json"]);
console.log(audit.out.split("\n").slice(0, 12).join("\n"));
timings.push(["install", performance.now() - t4]);

// ── 5. verify ───────────────────────────────────────────────────────────────

if (!NO_APPLY) {
	step(5, "应用补丁并运行并行测试门禁");
	const t5 = performance.now();
	const apply = await run(["./omp-zh.sh", "apply"]);
	if (apply.code !== 0) {
		console.error(apply.both.slice(-3000));
		process.exit(1);
	}
	const test = await run(["./omp-zh.sh", "test"]);
	timings.push(["verify", performance.now() - t5]);
	const summary = test.both
		.split("\n")
		.filter(l => /helper calls|stray CJK|invariants|assertions|英文文案|未译|FAIL|fatal/.test(l))
		.join("\n");
	console.log(summary);
	if (test.code !== 0) {
		console.error("\n验证失败——请检查上方输出。此时不要 push。");
		process.exit(1);
	}
} else {
	step(5, "跳过 apply/test (--no-apply)");
}

// ── 6. publish ──────────────────────────────────────────────────────────────

step(6, "耗时汇总与发布");
for (const [label, ms] of timings) {
	console.log(`  ${label.padEnd(12)} ${(ms / 1000).toFixed(2)}s`);
}
console.log(`  ${"TOTAL".padEnd(12)} ${((performance.now() - tTotal) / 1000).toFixed(2)}s`);

if (!DO_PUSH) {
	console.log("\n未指定 --push，跳过提交。要发布时执行：");
	console.log("  git add dict-extra.json && git commit -m '补译' && git push");
	process.exit(0);
}
const commitMsg = flag("--message") ?? `补译：新增 ${acceptable.length} 条界面译文`;
for (const cmd of [["git", "add", "dict-extra.json"], ["git", "commit", "-m", commitMsg], ["git", "push"]]) {
	const r = await run(cmd, { inherit: true });
	if (r.code !== 0) {
		console.error(`失败：${cmd.join(" ")}`);
		process.exit(1);
	}
}
console.log("已推送。");
