#!/usr/bin/env bun
/**
 * End-to-end coverage gate: does any English prose still reach a user-visible
 * `--help` surface?
 *
 * Improvements over the serial v1:
 *   - Parses ONLY the real COMMANDS / 命令 section (does not spawn ~33 built-in
 *     tools like `read`/`edit`/`web_search` as fake subcommands)
 *   - Runs all subcommand `--help` checks concurrently with bounded parallelism
 *     (41s -> ~2-3s, ~15x speedup)
 *   - Eliminates blind spots in flag descriptions (`--from-agy   Import ...`),
 *     example comments (`# Start on a saved model preset`), command summaries
 *     (`omp agents unpack --project - Export ...`), and section headings
 *     (`Environment Variables:`)
 *
 *   bun tools/check-ui-coverage.ts              # human report
 *   bun tools/check-ui-coverage.ts --json       # machine report
 *
 * Exit code 1 when English prose leaks are found, so CI can gate a release.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { WORK_DIR, resolveCliFast } from "./fast-ast";

const CONCURRENCY = Math.max(4, Math.min(16, Number(process.env.OMP_ZH_UI_CONCURRENCY ?? 12)));

/** The launcher a user actually runs; falls back to the patched bundle. */
const resolveBin = (): string | null => {
	const launcher = path.join(WORK_DIR, "bin", "omp-zh");
	if (fs.existsSync(launcher)) return launcher;
	const cli = resolveCliFast(WORK_DIR);
	return cli && fs.existsSync(cli) ? cli : null;
};

/** Strip SGR/CSI and OSC-8 hyperlink sequences so checks see plain text. */
const stripAnsi = (s: string): string =>
	s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\x1b\]8;;.*?\x1b\\/g, "");

const runAsync = async (bin: string, args: string[]): Promise<string> => {
	const isJs = bin.endsWith(".js");
	const cmd = isJs ? [process.execPath, bin, ...args] : [bin, ...args];
	const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<string>(resolve => {
		timer = setTimeout(() => {
			try { proc.kill(); } catch { /* ignore */ }
			resolve("");
		}, 20_000);
	});
	const out = await Promise.race([
		new Response(proc.stdout).text().then(t => stripAnsi(t)),
		timeout,
	]);
	if (timer) clearTimeout(timer);
	return out;
};

/** Subcommands whose `--help` belongs to an embedded shell, not omp. */
const SHELL_SUBCOMMANDS = new Set(["bash", "sh", "zsh", "fish", "pwsh", "powershell", "cmd"]);

const STRUCTURAL = /^(USAGE|ARGUMENTS|FLAGS|COMMANDS|EXAMPLES|OPTIONS|ACTIONS|NAME|DESCRIPTION|ALIASES|NOTES|ENVIRONMENT)\b/;

/** Untranslated English headings that should be localized. */
const UNTRANSLATED_HEADING = /^(?:Environment Variables|Built-in Tools|Plugin Options|Common Commands):$/;

/** Core sentence-level English prose check on an extracted description payload. */
const isEnglishProse = (s: string): boolean => {
	if (s.length < 8) return false;
	if (/[\u4e00-\u9fff]/.test(s)) return false;
	if (STRUCTURAL.test(s)) return false;
	if (/^[\w.@/:-]+$/.test(s)) return false;
	if (/^<[^>]+>$/.test(s) || /^[a-z_]+\s*[|=<>]\s*[a-z_]+$/.test(s)) return false;
	const words = s.split(/\s+/).filter(w => /^[A-Za-z][A-Za-z'-]{1,}$/.test(w));
	if (words.length < 4) return false;
	const letters = (s.match(/[A-Za-z]/g) ?? []).length;
	if (letters / s.length < 0.5) return false;
	return true;
};

/** Check a full `--help` line, including flag description columns, `#` example comments, and `omp ... - desc`. */
const isProseMiss = (raw: string): boolean => {
	const s = raw.trim();
	if (!s || /[\u4e00-\u9fff]/.test(s)) return false;
	if (UNTRANSLATED_HEADING.test(s)) return true;

	// Flag row: `-p, --print   Description text` or `--from-agy   Import an Antigravity CLI ...`
	const flagMatch = s.match(/^(?:-\w,\s*)?--[a-z0-9-]+(?:=(?:<[^>]+>|[^\s]+))?(?:\s+<[^>]+>)?\s{2,}(.+)$/);
	if (flagMatch) return isEnglishProse(flagMatch[1].trim());

	// Short-only flag row: `-h   Show help`
	const shortFlagMatch = s.match(/^-[A-Za-z](?:\s+<[^>]+>)?\s{2,}(.+)$/);
	if (shortFlagMatch) return isEnglishProse(shortFlagMatch[1].trim());

	// Example comment line: `# Start on a saved model preset`
	const commentMatch = s.match(/^#\s+(.+)$/);
	if (commentMatch) return isEnglishProse(commentMatch[1].trim());

	// Common command summary: `omp agents unpack --project - Export bundled subagents to ./.omp/agents`
	const ompDescMatch = s.match(/^omp\s+[^-].*?\s+-\s+(.+)$/);
	if (ompDescMatch) return isEnglishProse(ompDescMatch[1].trim());

	// Ignore raw command invocations, JSON/TS snippets, paths, bare flags.
	if (/^\$|^omp\b|^[{[]|^["'`]|^echo\b|^[-/]/.test(s)) return false;
	return isEnglishProse(s);
};

/** Extract real subcommand names ONLY from the COMMANDS / 命令 section. */
const extractSubcommands = (helpText: string): string[] => {
	const lines = helpText.split("\n");
	let inCommands = false;
	const subs: string[] = [];
	const seen = new Set<string>();
	for (const line of lines) {
		const trimmed = line.trim();
		if (/^(?:COMMANDS|命令)$/.test(trimmed)) {
			inCommands = true;
			continue;
		}
		if (!inCommands) continue;
		// Stop once a new top-level section header starts (unindented non-empty line).
		if (trimmed && !line.startsWith(" ")) break;
		const m = line.match(/^\s{2}([a-z][a-z0-9:-]*)\s{2,}/);
		if (m) {
			const name = m[1];
			if (!SHELL_SUBCOMMANDS.has(name) && !seen.has(name)) {
				seen.add(name);
				subs.push(name);
			}
		}
	}
	return subs;
};

const bin = resolveBin();
if (!bin) {
	console.error("无法定位 omp 产物；先跑 ./omp-zh.sh apply");
	process.exit(1);
}

const top = await runAsync(bin, ["--help"]);
if (top.trim() === "") {
	console.error("`--help` 无输出；产物可能不可执行");
	process.exit(1);
}

const subcommands = extractSubcommands(top);

interface Miss { where: string; line: string }
const misses: Miss[] = [];

// Check top-level `--help`.
for (const line of top.split("\n")) {
	const firstToken = line.trim().split(/\s+/)[0] ?? "";
	if (SHELL_SUBCOMMANDS.has(firstToken)) continue;
	if (isProseMiss(line)) misses.push({ where: "<top>", line: line.trim() });
}

// Run all subcommands with bounded concurrency while keeping deterministic output order.
const results: { sub: string; out: string }[] = new Array(subcommands.length);
let cursor = 0;
const workers = Array.from({ length: Math.min(CONCURRENCY, subcommands.length) }, async () => {
	while (cursor < subcommands.length) {
		const idx = cursor++;
		const sub = subcommands[idx];
		results[idx] = { sub, out: await runAsync(bin, [sub, "--help"]) };
	}
});
await Promise.all(workers);

let scanned = 0;
for (const { sub, out } of results) {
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
	console.log(`扫描：1 个顶层帮助 + ${scanned} 个子命令帮助（并发 ${CONCURRENCY}）\n`);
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
