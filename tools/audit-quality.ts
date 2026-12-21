#!/usr/bin/env bun
/**
 * Fast dictionary quality linter & mechanical fixer for dict.json / dict-extra.json.
 *
 * Checks every entry in <200ms for:
 *   - Hard errors: empty values, placeholder/digit mismatches, ANSI/SQL leaks, truncated translations
 *   - Terminology violations: context-aware term locks (e.g. Compact -> 压缩 unless layout/density context)
 *   - Formatting/style defects: identity entries (k===v), cross-file duplicates, mismatched Chinese/ASCII
 *     parentheses, halfwidth punctuation inside Chinese prose, spurious trailing periods, inconsistent
 *     register (您 vs 你, 设定 vs 设置), leading/trailing whitespace mismatches, and untranslated English
 *     phrase leaks inside Chinese translations.
 *
 * Usage:
 *   bun tools/audit-quality.ts                    # full audit report
 *   bun tools/audit-quality.ts --file dict-extra.json
 *   bun tools/audit-quality.ts --fix-mechanical   # safely fix mechanical issues (2-space indent)
 *   bun tools/audit-quality.ts --json out.json    # export structured findings
 *   bun tools/audit-quality.ts --strict           # exit 1 if any hard errors remain
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { WORK_DIR } from "./fast-ast";
import { looksLikeSql } from "./sql-guard";

const DICT_PATH = path.join(WORK_DIR, "dict.json");
const DICT_EXTRA_PATH = path.join(WORK_DIR, "dict-extra.json");

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
	const i = args.indexOf(name);
	return i === -1 ? undefined : args[i + 1];
};
const has = (name: string): boolean => args.includes(name);

export interface TermLockRule {
	re: RegExp;
	zh: string;
	/** Optional alternative Chinese word allowed when `altContext` matches the English key. */
	altZh?: string;
	altContext?: RegExp;
	/** Skip rule when English key matches this exception pattern (e.g. code/flag/proper noun). */
	skipIf?: RegExp;
}

/** Context-aware terminology locks shared between audit-quality.ts and auto-translate.ts. */
export const CONTEXT_TERM_LOCKS: readonly TermLockRule[] = [
	{
		re: /\bCompact(?:ion|ed|ing)?\b/i,
		zh: "压缩",
		altZh: "紧凑",
		altContext: /\bcompact\s+(?:layout|mode|view|field|row|rows|table|display|style|header|footer|width|height|padding|spacing|density|theme|format|grid|sidebar|bar|panel|ui|list|cards?|lines?|rendering|output)\b|^compact$/i,
	},
	{ re: /\bVibe\b/, zh: "氛围", skipIf: /\bMistral Vibe\b/i },
	{ re: /\bAdvisor\b/, zh: "顾问" },
	{ re: /\bPrewalk\b/i, zh: "预执行", skipIf: /--(?:no-)?prewalk|prewalk\./ },
	{ re: /\bTodos?\b/, zh: "待办", skipIf: /\/todo|\btodo\b/ },
	{ re: /\bSkill(?:s|ful)?\b/, zh: "技能", skipIf: /Skillshare|--(?:no-)?skills?\b|skills\.omp\.sh/i },
	{ re: /\bSession\b/, zh: "会话", skipIf: /--(?:no-)?session|session\.jsonl/i },
	{ re: /\bProvider\b/, zh: "提供商", skipIf: /--provider\b/ },
	{ re: /\bHandoff\b/i, zh: "交接" },
	{ re: /\bSubagents?\b/i, zh: "子代理" },
	{ re: /\bWorktrees?\b/i, zh: "工作树", skipIf: /\bomp worktree\b/ },
	{ re: /\bClipboard\b/i, zh: "剪贴板" },
	{ re: /\bWorkspace\b/, zh: "工作区", skipIf: /\bworkspace\s+API\b/i },
];

export const placeholderShape = (s: string): string[] =>
	(s.match(/\{\{[^}]+\}\}|\$\{[^}]*\}|\{[A-Za-z0-9_.-]+\}|<[a-zA-Z][^>\s]*>|%[0-9.]*[sdf]|\\n|\\t|\\u[0-9a-fA-F]{4}/g) ?? [])
		// Typographic escapes (\u2014 em-dash, \u2013 en-dash, \u2026 ellipsis) legitimately translate to Chinese punctuation.
		.filter(p => !/^\\u(?:2013|2014|2026)$/i.test(p));

export const sameDigits = (a: string, b: string): boolean => {
	const norm = (s: string): string[] => (s.match(/\d+/g) ?? []).slice().sort();
	const xs = norm(a);
	const ys = norm(b);
	if (xs.length === ys.length && xs.every((x, i) => x === ys[i])) return true;
	// Allow English spelled-out `zero` -> `0` or `one` -> `1`.
	if (/\bzero\b/i.test(a) && ys.length === xs.length + 1 && xs.every(x => ys.includes(x))) {
		const extra = [...ys];
		for (const x of xs) extra.splice(extra.indexOf(x), 1);
		if (extra.every(x => x === "0")) return true;
	}
	return false;
};

/** Remove backticked code spans, URLs, CLI commands/flags, env vars, and placeholders before checking English leaks. */
const stripCodeTokens = (s: string): string =>
	s
		.replace(/`[^`]*`/g, " ")
		.replace(/https?:\/\/\S+/g, " ")
		.replace(/\b(?:omp|git|npm|bun|npx|curl|ssh|cargo)\s+[a-z0-9_.:@/-]+(?:\s+[a-z0-9_.:@/-]+)*/g, " ")
		.replace(/\{\{[^}]+\}\}|\$\{[^}]*\}|\{[^}]+\}|<[^>]+>/g, " ")
		.replace(/(?:^|\s)--?[a-zA-Z0-9_-]+(?:=[^\s）)]+)?/g, " ")
		.replace(/\b[A-Z][A-Z0-9_]{2,}\b/g, " ")
		.replace(/(?:~\/|\.\/|\/)[A-Za-z0-9._/@-]+/g, " ");

/** Detect an untranslated multi-word English prose leak embedded inside a Chinese string. */
export const findEnglishLeak = (zh: string): string | null => {
	if (!/[\u4e00-\u9fff]/.test(zh)) return null;
	const cleaned = stripCodeTokens(zh);
	// Match 4+ consecutive lowercase/mixed English prose words (excluding proper noun runs like "Google Vertex AI").
	const m = cleaned.match(/\b(?:[a-z]{2,}(?:'[a-z]+)?\s+){2,}[a-z]{2,}\b/);
	if (m) return m[0];
	// Also catch parenthetical English clauses like `(when a native judge model is available)`.
	const paren = cleaned.match(/\(([^)]*[a-z]{2,}\s+[a-z]{2,}\s+[a-z]{2,}[^)]*)\)/);
	if (paren && !/[\u4e00-\u9fff]/.test(paren[1])) return paren[0];
	return null;
};

export interface QualityIssue {
	file: string;
	key: string;
	zh: string;
	code:
		| "empty"
		| "identity"
		| "duplicate"
		| "ansi"
		| "sql"
		| "placeholder"
		| "digits"
		| "truncated"
		| "termLock"
		| "spaceMismatch"
		| "mismatchedParen"
		| "halfwidthPunct"
		| "trailingPeriod"
		| "register"
		| "englishLeak";
	severity: "error" | "warn";
	detail: string;
}

/** Validate a single (key, zh) pair and return all quality issues. */
export const lintEntry = (file: string, key: string, zh: string): QualityIssue[] => {
	const issues: QualityIssue[] = [];
	const push = (code: QualityIssue["code"], severity: QualityIssue["severity"], detail: string): void => {
		issues.push({ file, key, zh, code, severity, detail });
	};

	if (typeof zh !== "string" || zh.trim().length === 0) {
		push("empty", "error", "translation is empty");
		return issues;
	}
	if (key === zh) {
		push("identity", "warn", "identity entry (key === zh)");
		return issues;
	}
	if (/[\u001b\x00-\x08\x0e-\x1f]/.test(key) || /[\u001b\x00-\x08\x0e-\x1f]/.test(zh)) {
		push("ansi", "error", "contains ANSI or control character");
	}
	if (looksLikeSql(key)) {
		push("sql", "error", "source key looks like SQL");
	}

	// Placeholders
	const kPh = placeholderShape(key);
	const zPh = placeholderShape(zh);
	if ([...kPh].sort().join("\0") !== [...zPh].sort().join("\0")) {
		push("placeholder", "error", `${JSON.stringify(kPh)} vs ${JSON.stringify(zPh)}`);
	}

	// Digits
	if (!sameDigits(key, zh)) {
		const kd = (key.match(/\d+/g) ?? []).join(",");
		const zd = (zh.match(/\d+/g) ?? []).join(",");
		push("digits", "error", `${kd} vs ${zd}`);
	}

	// Suspicious truncation (long English sentence collapsed to tiny stub)
	if (key.trim().length >= 30 && zh.trim().length <= 4 && !/^[A-Z0-9_]+$/.test(key.trim())) {
		push("truncated", "error", `len ${key.length} -> ${zh.length}`);
	}

	// Context-aware term locks
	for (const rule of CONTEXT_TERM_LOCKS) {
		if (!rule.re.test(key)) continue;
		if (rule.skipIf && rule.skipIf.test(key)) continue;
		if (zh.includes(rule.zh)) continue;
		if (rule.altZh && rule.altContext && rule.altContext.test(key) && zh.includes(rule.altZh)) continue;
		push("termLock", "warn", `expected ${rule.zh}${rule.altZh ? ` (or ${rule.altZh} in layout ctx)` : ""}`);
	}

	// Leading/trailing whitespace parity (crucial for template fragments)
	const kLead = /^\s/.test(key);
	const zLead = /^\s/.test(zh);
	const kTrail = /\s$/.test(key);
	const zTrail = /\s$/.test(zh);
	// Fullwidth CJK punctuation naturally absorbs adjacent ASCII spaces:
	// " (foo)" -> "（foo）", "foo, " -> "foo，", "foo: " -> "foo：".
	const fullwidthLeadAbsorb = /^\s+[(\[—–·]/.test(key) && /^[（【——·]/.test(zh);
	const fullwidthTrailAbsorb = /[:,;—–?!.]\s+$/.test(key) && /[：，；——？！。、）]$/.test(zh);
	if ((kLead !== zLead && !fullwidthLeadAbsorb) || (kTrail !== zTrail && !fullwidthTrailAbsorb)) {
		push("spaceMismatch", "warn", `lead(${kLead}->${zLead}) trail(${kTrail}->${zTrail})`);
	}

	// Mismatched Chinese/ASCII parentheses (e.g. "（默认：~/.omp/agent)").
	// Only check fullwidth/halfwidth balance when the source key itself has balanced parens
	// (template fragments like " to expand)" legitimately carry a single closing paren).
	const keyNoCode = key.replace(/`[^`]*`/g, "");
	const zhNoTicks = zh.replace(/`[^`]*`/g, "");
	const kHalfOpen = (keyNoCode.match(/\(/g) ?? []).length;
	const kHalfClose = (keyNoCode.match(/\)/g) ?? []).length;
	const fullOpen = (zhNoTicks.match(/（/g) ?? []).length;
	const fullClose = (zhNoTicks.match(/）/g) ?? []).length;
	const halfOpen = (zhNoTicks.match(/\(/g) ?? []).length;
	const halfClose = (zhNoTicks.match(/\)/g) ?? []).length;
	const mixedPair = (fullOpen !== fullClose && halfOpen !== halfClose);
	if (mixedPair || (kHalfOpen === kHalfClose && (fullOpen !== fullClose || halfOpen !== halfClose))) {
		push("mismatchedParen", "warn", `full(${fullOpen}/${fullClose}) half(${halfOpen}/${halfClose})`);
	}

	// Halfwidth colon / semicolon / question / exclamation directly after a CJK character (outside backticks)
	const zhNoCode = stripCodeTokens(zh);
	if (/[\u4e00-\u9fff][:;?!]/.test(zhNoCode)) {
		push("halfwidthPunct", "warn", "halfwidth punctuation adjacent to CJK");
	}

	// Spurious trailing Chinese period when English source has no terminal period (single short phrase)
	if (!/[.!?…]$/.test(key.trim()) && /。$/.test(zh.trim()) && key.trim().length < 70 && !/[。！？]/.test(zh.trim().slice(0, -1))) {
		push("trailingPeriod", "warn", "spurious trailing 。");
	}

	// Register consistency
	if (zh.includes("您")) push("register", "warn", "uses 您 instead of 你");
	if (zh.includes("设定") && !/设定集|世界观设定/.test(zh)) push("register", "warn", "uses 设定 instead of 设置");

	// Embedded untranslated English clause inside Chinese translation
	const leak = findEnglishLeak(zh);
	if (leak) push("englishLeak", "warn", `untranslated English: ${JSON.stringify(leak)}`);

	return issues;
};

/** Apply ONLY 100% deterministic, zero-semantic-risk mechanical fixes. */
const fixMechanicalString = (key: string, zh: string): string => {
	let out = zh;
	// 1. Normalize register 您 -> 你 (safe in UI copy).
	if (out.includes("您")) out = out.replace(/您/g, "你");
	// 2. Fix mismatched parentheses like "（默认：~/.omp/agent)" -> "（默认：~/.omp/agent）".
	const fo = (out.match(/（/g) ?? []).length;
	const fc = (out.match(/）/g) ?? []).length;
	const ho = (out.match(/\(/g) ?? []).length;
	const hc = (out.match(/\)/g) ?? []).length;
	if (fo === fc + 1 && hc === ho + 1 && out.endsWith(")")) {
		out = out.slice(0, -1) + "）";
	} else if (fo === fc + 1 && hc === ho + 1) {
		out = out.replace(/（([^（）()]*)\)/g, "（$1）");
	}
	// 3. Halfwidth colon/exclamation/question immediately after CJK (outside backticks).
	if (!out.includes("`") && !out.includes("://")) {
		out = out.replace(/([\u4e00-\u9fff]):(\s?)/g, (_, cjk) => `${cjk}：`);
		out = out.replace(/([\u4e00-\u9fff]);\s?/g, "$1；");
	}
	// 4. Preserve leading space when source starts with space and translation dropped it (fragments).
	if (key.startsWith(" ") && !out.startsWith(" ") && !/^[（），。：；·]/.test(out)) {
		out = " " + out;
	}
	return out;
};

if (import.meta.main) {
	const t0 = performance.now();
	const targetFile = flag("--file");
	const fixMechanical = has("--fix-mechanical");
	const jsonPath = flag("--json");
	const strict = has("--strict");

	const base = JSON.parse(fs.readFileSync(DICT_PATH, "utf8")) as Record<string, string>;
	const extra = fs.existsSync(DICT_EXTRA_PATH)
		? (JSON.parse(fs.readFileSync(DICT_EXTRA_PATH, "utf8")) as Record<string, string>)
		: {};

	if (fixMechanical) {
		let droppedIdentity = 0;
		let droppedDuplicate = 0;
		let fixedExtra = 0;
		let fixedBase = 0;

		if (!targetFile || targetFile === "dict-extra.json") {
			const cleanedExtra: Record<string, string> = {};
			for (const [k, v] of Object.entries(extra)) {
				if (k === v) { droppedIdentity++; continue; }
				const next = fixMechanicalString(k, v);
				if (next !== v) fixedExtra++;
				if (Object.hasOwn(base, k) && base[k] === next) { droppedDuplicate++; continue; }
				cleanedExtra[k] = next;
			}
			fs.writeFileSync(DICT_EXTRA_PATH, JSON.stringify(cleanedExtra, null, 2) + "\n");
		}
		if (!targetFile || targetFile === "dict.json") {
			const cleanedBase: Record<string, string> = {};
			for (const [k, v] of Object.entries(base)) {
				if (k === v) { droppedIdentity++; continue; }
				const next = fixMechanicalString(k, v);
				if (next !== v) fixedBase++;
				cleanedBase[k] = next;
			}
			const sortedBase = Object.fromEntries(
				Object.entries(cleanedBase).sort(([a], [b]) => a.localeCompare(b)),
			);
			fs.writeFileSync(DICT_PATH, JSON.stringify(sortedBase, null, 2) + "\n");
		}
		console.log(
			`mechanical fixes applied: dropped ${droppedIdentity} identity, ` +
			`dropped ${droppedDuplicate} duplicate, normalized ${fixedBase} in dict.json + ${fixedExtra} in dict-extra.json`,
		);
	}

	// Re-read after optional mechanical fix so the report reflects current disk state.
	const baseNow = JSON.parse(fs.readFileSync(DICT_PATH, "utf8")) as Record<string, string>;
	const extraNow = fs.existsSync(DICT_EXTRA_PATH)
		? (JSON.parse(fs.readFileSync(DICT_EXTRA_PATH, "utf8")) as Record<string, string>)
		: {};

	const allIssues: QualityIssue[] = [];
	const auditDict = (label: string, obj: Record<string, string>, checkDupAgainst?: Record<string, string>): void => {
		for (const [k, v] of Object.entries(obj)) {
			if (checkDupAgainst && Object.hasOwn(checkDupAgainst, k) && checkDupAgainst[k] === v) {
				allIssues.push({ file: label, key: k, zh: v, code: "duplicate", severity: "warn", detail: "identical entry already in dict.json" });
			}
			allIssues.push(...lintEntry(label, k, v));
		}
	};

	if (!targetFile || targetFile === "dict.json") auditDict("dict.json", baseNow);
	if (!targetFile || targetFile === "dict-extra.json") auditDict("dict-extra.json", extraNow, baseNow);

	const errors = allIssues.filter(i => i.severity === "error");
	const warns = allIssues.filter(i => i.severity === "warn");
	const byCode = new Map<string, QualityIssue[]>();
	for (const issue of allIssues) {
		let list = byCode.get(issue.code);
		if (!list) { list = []; byCode.set(issue.code, list); }
		list.push(issue);
	}

	const elapsed = (performance.now() - t0).toFixed(0);
	console.log(
		`audited dict.json (${Object.keys(baseNow).length}) + dict-extra.json (${Object.keys(extraNow).length}) in ${elapsed}ms`,
	);
	console.log(`issues: ${allIssues.length} total (${errors.length} error, ${warns.length} warn)\n`);

	for (const [code, list] of [...byCode.entries()].sort((a, b) => b[1].length - a[1].length)) {
		const sev = list[0].severity.toUpperCase().padEnd(5);
		console.log(`  ${String(list.length).padStart(4)}  [${sev}] ${code}`);
		for (const item of list.slice(0, 6)) {
			console.log(`        (${item.file}) ${JSON.stringify(item.key).slice(0, 65)} -> ${JSON.stringify(item.zh).slice(0, 65)} [${item.detail}]`);
		}
	}

	if (jsonPath) {
		fs.writeFileSync(jsonPath, JSON.stringify({
			generatedAt: new Date().toISOString(),
			counts: { total: allIssues.length, errors: errors.length, warns: warns.length },
			issues: allIssues,
		}, null, 2));
		console.log(`\n→ ${jsonPath}`);
	}

	if (strict && errors.length > 0) process.exit(1);
}
