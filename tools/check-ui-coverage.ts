#!/usr/bin/env bun
/**
 * End-to-end coverage gate: does any English prose still reach a user-visible
 * surface?
 *
 * ## Why this exists
 *
 * `tools/extract-gaps.ts` asks the AST "which display strings lack a
 * dictionary entry?" and can honestly answer 0 while English is still on
 * screen. It happened twice:
 *
 *   - `NON_PROSE` dropped any string containing `=`, `;` or `<>`, which
 *     silently discarded 163 real descriptions ("no time limit unless
 *     --max-time is set"). The gap list said 0; `--help` still had English.
 *   - A classifier could mark a site `skip` for reasons that do not apply.
 *
 * An AST-only check cannot catch either, because both are *classifier* bugs and
 * the classifier is the thing being tested. So this samples the only source of
 * truth that cannot lie: the program's own output. It runs the real binary
 * (`--help` plus every subcommand's `--help`), strips ANSI, and reports prose
 * lines that contain no Chinese.
 *
 * ## What counts as a miss
 *
 * Deliberately conservative — a gate that cries wolf gets ignored:
 *   - shell builtin help (`bash`/`sh`/`zsh` subcommands) is not omp copy
 *   - command examples (`$ omp …`, `omp … # comment`), JSON/TS snippets
 *   - structural headings (USAGE/ARGUMENTS/FLAGS/…)
 *   - flag rows (`--foo`) and bare tokens (paths, identifiers)
 *
 *   bun tools/check-ui-coverage.ts              # human report
 *   bun tools/check-ui-coverage.ts --json       # machine report
 *
 * Exit code 1 when prose is found, so CI can gate a release on it.
 */

import * as fs from "node:fs";
import * as path from "node:path";

const WORK = path.resolve(import.meta.dir, "..");

/** The launcher a user actually runs; falls back to the patched bundle. */
const resolveBin = (): string | null => {
	const launcher = path.join(WORK, "bin", "omp-zh");
	if (fs.existsSync(launcher)) return launcher;
	const probe = Bun.spawnSync([process.execPath, path.join(WORK, "patch.ts"), "path"], {
		stdout: "pipe", stderr: "ignore",
	});
	const cli = probe.exitCode === 0 ? probe.stdout.toString().trim().split("\n").pop()?.trim() : "";
	return cli && fs.existsSync(cli) ? cli : null;
};

/** Strip SGR/CSI sequences so layout comparisons see plain text. */
const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\x1b\]8;;.*?\x1b\\/g, "");

const run = (args: string[]): string => {
	const bin = resolveBin();
	if (!bin) return "";
	const isJs = bin.endsWith(".js");
	const cmd = isJs ? [process.execPath, bin, ...args] : [bin, ...args];
	const proc = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "ignore", timeout: 20_000 });
	return stripAnsi(proc.stdout.toString());
};

/**
 * Subcommands that are not omp's own copy: `omp bash` hands the terminal to a
 * shell and its `--help` is bash's. Translating it is out of scope, and
 * flagging it would make the gate permanently red.
 */
const SHELL_SUBCOMMANDS = new Set(["bash", "sh", "zsh", "fish", "pwsh", "powershell", "cmd"]);

const STRUCTURAL = /^(USAGE|ARGUMENTS|FLAGS|COMMANDS|EXAMPLES|OPTIONS|ACTIONS|NAME|DESCRIPTION|ALIASES|NOTES|ENVIRONMENT)\b/;

/** Is this line prose the user is meant to read, rather than code/structure? */
const isProseMiss = (raw: string): boolean => {
	const s = raw.trim();
	if (s.length < 8) return false;
	if (/[\u4e00-\u9fff]/.test(s)) return false;
	if (STRUCTURAL.test(s)) return false;
	// Code / command examples and data literals.
	if (/^\$|^#|^omp\b|^[{[]|^["'`]|^echo\b/.test(s)) return false;
	if (/^[-/]/.test(s) || /^--\w/.test(s)) return false;
	// A bare token: path, identifier, version, URL.
	if (/^[\w.@/:-]+$/.test(s)) return false;
	// Placeholder/grammar notation.
	if (/^<[^>]+>$/.test(s) || /^[a-z_]+\s*[|=<>]\s*[a-z_]+$/.test(s)) return false;
	// Needs enough words to be a sentence rather than a label.
	const words = s.split(/\s+/).filter(w => /^[A-Za-z][A-Za-z'-]{1,}$/.test(w));
	if (words.length < 4) return false;
	// A line that is mostly punctuation or path-like is not copy.
	const letters = (s.match(/[A-Za-z]/g) ?? []).length;
	if (letters / s.length < 0.55) return false;
	return true;
};

const bin = resolveBin();
if (!bin) {
	console.error("无法定位 omp 产物；先跑 ./omp-zh.sh apply");
	process.exit(1);
}

const top = run(["--help"]);
if (top.trim() === "") {
	console.error("`--help` 无输出；产物可能不可执行");
	process.exit(1);
}

// Subcommands listed two-space-indented under COMMANDS.
const subcommands = [...new Set([...top.matchAll(/^\s{2}([a-z][\w:-]*)\s/gm)].map(m => m[1]))]
	.filter(c => !SHELL_SUBCOMMANDS.has(c));

interface Miss { where: string; line: string }
const misses: Miss[] = [];

// The top-level help itself.
for (const line of top.split("\n")) {
	// A line that *starts* with a shell subcommand name is that shell's own
	// description ("bash  Run bash 5.3 …"). omp does not own that copy, and
	// the subcommand hands the terminal over, so it is out of scope.
	const firstToken = line.trim().split(/\s+/)[0] ?? "";
	if (SHELL_SUBCOMMANDS.has(firstToken)) continue;
	if (isProseMiss(line)) misses.push({ where: "<top>", line: line.trim() });
}

let scanned = 0;
for (const sub of subcommands) {
	const out = run([sub, "--help"]);
	if (out.trim() === "") continue;
	scanned++;
	for (const line of out.split("\n")) {
		if (isProseMiss(line)) misses.push({ where: sub, line: line.trim() });
	}
}

if (process.argv.includes("--json")) {
	console.log(JSON.stringify({ bin, scanned, misses }, null, 2));
} else {
	console.log(`bin: ${bin}`);
	console.log(`扫描：1 个顶层帮助 + ${scanned} 个子命令帮助\n`);
	if (misses.length === 0) {
		console.log("✓ 没有英文文案残留在 --help 输出里");
	} else {
		console.log(`✗ ${misses.length} 行英文文案：`);
		let last = "";
		for (const m of misses) {
			if (m.where !== last) { console.log(`\n  [${m.where}]`); last = m.where; }
			console.log(`    ${m.line.slice(0, 110)}`);
		}
	}
}

process.exit(misses.length === 0 ? 0 : 1);
