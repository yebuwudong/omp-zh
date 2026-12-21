#!/usr/bin/env bun
/**
 * Extract display-position English strings that are NOT yet in the dictionary.
 *
 * Powered by oxc-parser (fast-ast.ts) and the exact same classifier & decision
 * rules as patch.ts (classifier.ts):
 *   - Single-pass native AST walk (no @babel/parser, no parent array copies)
 *   - Exact in-process decideAll() verdict filtering (eliminates the need to
 *     re-parse the 22 MB bundle with `patch.ts probe --keys`)
 *   - Covers all translatable UI surfaces:
 *       * direct UI properties/classes/style calls/assignments/groups
 *       * newly added UI fields (missingKeyMessage, modeDescription,
 *         acpDescription, progressLabel, aria, login instructions, theme.style)
 *       * short UI labels in options[].label / head / styled spans {s,t}
 *       * static pieces (quasis) of display-position interpolated templates
 *       * untranslated lines inside multiline UI blocks (tips.txt, help epilogue)
 *
 * Usage:
 *   bun tools/extract-gaps.ts                       # full gap scan
 *   bun tools/extract-gaps.ts settings              # settings/display props only
 *   bun tools/extract-gaps.ts templates             # template pieces only
 *   bun tools/extract-gaps.ts --no-templates        # exclude interpolated template pieces
 *   bun tools/extract-gaps.ts --include-banned      # keep keys patch.ts would ban
 *   bun tools/extract-gaps.ts --json /tmp/gaps.json # machine-readable output
 *   bun tools/extract-gaps.ts --quiet               # summary + files only
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
	type AstNode,
	FORBIDDEN_KEYS,
	WORK_DIR,
	loadMergedDictSync,
	parseFast,
	resolveCliFast,
	resolvePristineFast,
	walkNormalized,
} from "./fast-ast";
import {
	DIRECT_ROLES,
	type Occurrence,
	classifyLiteral,
	decideAll,
	groupCollector,
	isDisplayTemplate,
	styleWrapperCollector,
} from "./classifier";
import { looksLikeSql } from "./sql-guard";

const t0 = performance.now();

const args = process.argv.slice(2);
const noTemplates = args.includes("--no-templates");
const includeBanned = args.includes("--include-banned");
const includeOther = args.includes("--include-other");
const quiet = args.includes("--quiet");
const jsonIdx = args.indexOf("--json");
const jsonOut = jsonIdx !== -1 ? args[jsonIdx + 1] : undefined;
const mode = args.find(a => !a.startsWith("-") && a !== jsonOut) ?? "all";

const cliPath = resolvePristineFast(resolveCliFast(WORK_DIR), WORK_DIR);
const dict = loadMergedDictSync(WORK_DIR);
const code = fs.readFileSync(cliPath, "utf8");
const ast = parseFast(code, "cli.js");
const tParse = performance.now();

/**
 * Shapes that are definitely not UI copy.
 * Allows `{{var}}`, `%s`, `%d`, and single-sentence `--flag` / `=` references.
 */
const NON_PROSE =
	/[\u001b\x00-\x08\x0e-\x1f\t\r]|\$\{|^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S*$|=>|&&|\|\||===|!==|^--|^- |^\/|^@|^[A-Z][A-Z0-9_]{2,}$|\{"|":\[/;

/** Prose test: has whitespace or looks like a standalone English word/label. */
const PROSE_LIKE = /[\s]|^[A-Z][a-z]{3,}[.!?…:]?$/;

/** Structural non-copy (type expressions, bare quantities, angle placeholders, literal JSON/grammar). */
const NON_COPY =
	/^(?:~?[\d.]+\s*[KM]?\s*(?:tokens?|cells?|px|ms|s|B|KB|MB)|<[a-z][^>]*>|[\w"']+(?:\s*[|>]\s*[\w"'~\[\]]+)+|\{[\s\S]*\}|[\w.{}]+=[^\s]+(?:;\s*[\w."]+=[^\s]+)*(?:\s*\.\.\.)?)$/i;

/** Explicit UI slots where 2–3 char labels ("New", "Off", "Key", "All") are genuine copy. */
const SHORT_LABEL_VIAS = new Set([
	"prop:label", "prop:head", "prop:t", "prop:group", "prop:tab", "prop:title",
	"prop:header", "prop:footer", "return:get label",
	"style:fg", "style:bg", "style:style", "style:bold", "style:dim",
]);

/** Multiline prose is only allowed in explicit long-form display properties. */
const MULTILINE_DISPLAY_VIAS = new Set([
	"prop:description", "prop:instructions", "prop:message", "prop:notice",
	"prop:warning", "prop:hint", "prop:helpText", "prop:doc",
	"prop:missingKeyMessage", "prop:modeDescription", "prop:acpDescription",
	"prop:subtitle", "prop:about", "prop:detail", "prop:contextNote", "prop:note",
	"return:get description", "return:get instructions", "return:get hint",
]);

/** Quick pre-filter for string values that could plausibly be untranslated UI copy. */
const isPlausibleCandidate = (val: string): boolean => {
	if (val.length < 2 || val.length > 600) return false;
	if (FORBIDDEN_KEYS.has(val)) return false;
	if (Object.hasOwn(dict, val)) return false;
	if (!/[A-Za-z]{2,}/.test(val)) return false;
	if (/[\u4e00-\u9fff]/.test(val)) return false; // already has Chinese
	if (NON_PROSE.test(val)) return false;
	if (looksLikeSql(val)) return false;
	return true;
};

/** Fine-grained copy test once we know the occurrence's role/via. */
const isCopyForRole = (val: string, role: string, via: string): boolean => {
	const trimmed = val.trim();
	if (!trimmed) return false;
	if (NON_COPY.test(trimmed)) return false;

	// Reject raw backslashes except escape-safe prose (e.g. Windows paths / regexes).
	if (/\\[^nrt"'\\]/.test(val)) return false;

	// Handle newlines carefully: allow clean multi-line prose only in long-form display props.
	if (val.includes("\n")) {
		if (!MULTILINE_DISPLAY_VIAS.has(via)) return false;
		if (val.split("\n").length > 8 || val.includes("```")) return false;
		return true;
	}

	// Skip pure slash-command syntax lines inside help arrays (no English description column after 2+ spaces).
	if (via === "joinArray:ui" && /^  \/[a-z][\w-]*\b/.test(val)) {
		// Genuine help entries have `  /cmd ...   Description text` (separated by >= 2 spaces).
		if (!/\S  +[A-Za-z(]/.test(val)) return false;
	}

	// Short 2–3 char labels only in explicit label slots.
	if (trimmed.length < 4) {
		return SHORT_LABEL_VIAS.has(via) && /^[A-Za-z][A-Za-z0-9 ]{1,2}$/.test(trimmed);
	}

	// Styled span `{s, t}` hint words can be single lowercase words ("navigate", "select").
	if (via === "prop:t" && /^[a-z][a-z -]{2,30}$/.test(trimmed)) return true;

	if (!PROSE_LIKE.test(trimmed)) return false;

	// For `other` / `arrayElem`, exclude by default (often mock fixtures/code/prompts) unless --include-other.
	if (role === "other" || role === "arrayElem") {
		if (!includeOther) return false;
		if (trimmed.length > 180) return false;
		if (trimmed.split(/\s+/).length < 2) return false;
		if (/^(?:You are |Return |Given |Output |Respond |Do not |Always |Never |System |Assistant |User )/i.test(trimmed)) {
			return false;
		}
		if (/[{}<>[\]]/.test(trimmed) && !/\{\{[\w.]+\}\}/.test(trimmed)) return false;
	}
	// Real settings group headings are Title-Case / Capitalized labels, not CLI grammar or lowercase wordlists.
	if (role === "groupArrayElem" || role === "groupKey") {
		if (!/^[A-Z]/.test(trimmed) || /[<>[|]/.test(trimmed) || trimmed.includes(",")) return false;
	}
	return true;
};

/** Filter static pieces (`quasis`) of display-position interpolated templates. */
const isGoodTemplatePiece = (val: string): boolean => {
	const trimmed = val.trim();
	if (trimmed.length < 3 || trimmed.length > 240) return false;
	if (FORBIDDEN_KEYS.has(val) || Object.hasOwn(dict, val) || Object.hasOwn(dict, trimmed)) return false;
	if (!/[A-Za-z]{2,}/.test(trimmed)) return false;
	if (/[\u4e00-\u9fff]/.test(trimmed)) return false;
	if (NON_PROSE.test(val) || NON_COPY.test(trimmed) || looksLikeSql(val)) return false;
	if (val.includes("\n") || val.includes("\\")) return false;
	// Skip bare punctuation/flag/code fragments like ", ", "ms", "px)", " --foo", ".json".
	if (/^(?:ms|s|px|kb|mb|gb|bytes?|pts?|fps|hz|%)[\s.,;:)]*$/i.test(trimmed)) return false;
	if (/^[.,;:!?/()[\]{}|·•\-–—]+$/.test(trimmed)) return false;
	if (/^\.[a-z0-9]+$/i.test(trimmed)) return false;
	// Keep pieces that contain at least one real English word (3+ letters) or a 2-letter word with space/punct.
	if (!/[A-Za-z]{3,}/.test(trimmed) && !/(?:^|\s)(?:of|to|in|on|at|by|or|no|ok)(?:\s|:|$)/i.test(trimmed)) {
		return false;
	}
	// Reject bare identifier/camelCase/snake_case tokens without spaces or trailing punctuation.
	if (!/\s/.test(trimmed) && !/[:!?…]$/.test(trimmed)) {
		if (!/^[A-Z][a-z]{3,}$/.test(trimmed)) return false;
	}
	return true;
};

const occurrences = new Map<string, Occurrence[]>();
const candidateDict: Record<string, string> = {};
const templateGaps = new Map<string, { value: string; via: string; count: number; snippet: string }>();
const blockLineGaps = new Map<string, { value: string; via: string; count: number; snippet: string }>();

const groups = groupCollector();
const styleWrappers = styleWrapperCollector();

const addOccurrence = (val: string, node: AstNode, parents: readonly AstNode[]): void => {
	if (typeof node.start !== "number" || typeof node.end !== "number") return;
	const { role, via } = classifyLiteral(node, parents, code);
	const occ: Occurrence = {
		start: node.start,
		end: node.end,
		role,
		via,
		snippet: "",
	};
	let list = occurrences.get(val);
	if (!list) { list = []; occurrences.set(val, list); }
	list.push(occ);
	candidateDict[val] = "\u4e2d";
};

const snippetAt = (start: number, end: number): string =>
	code.slice(Math.max(0, start - 50), Math.min(code.length, end + 60)).replace(/\n/g, "↵");

/** Check whether `node` lives inside a `static examples = [...]` / `examples: [...]` array. */
const isInsideExamplesArray = (parents: readonly AstNode[]): boolean => {
	const p1 = parents[parents.length - 1];
	const p2 = parents[parents.length - 2];
	if (p1?.type !== "ArrayExpression" || !p2) return false;
	if (p2.type !== "ClassProperty" && p2.type !== "ObjectProperty" && p2.type !== "PropertyDefinition") return false;
	const k = p2.key as AstNode | undefined;
	return k?.type === "Identifier" && String(k.name) === "examples";
};

/** Inspect multiline UI blocks (mirrors patch.ts blockCollector 0.25 hit ratio, plus `examples` comments). */
const inspectMultilineBlock = (val: string, node: AstNode, parents: readonly AstNode[]): void => {
	if (!val.includes("\n") || val.includes("{{") || typeof node.start !== "number") return;
	const lines = val.split("\n").map(l => l.trim()).filter(Boolean);
	if (lines.length < 2) return;

	const inExamples = isInsideExamplesArray(parents);
	let dictHits = 0;
	for (const line of lines) {
		if (Object.hasOwn(dict, line)) dictHits++;
	}
	const isKnownBlock = dictHits >= 1 && dictHits / lines.length >= 0.25;
	if (!isKnownBlock && !inExamples) return;

	for (const trimmed of lines) {
		if (Object.hasOwn(dict, trimmed)) continue;
		if (trimmed.length < 4 || trimmed.length > 260) continue;
		if (/[\u4e00-\u9fff]/.test(trimmed)) continue;
		if (!/[A-Za-z]{3,}/.test(trimmed)) continue;
		// In `examples`, only extract `# comment` lines (never shell commands).
		if (inExamples && !trimmed.startsWith("# ")) continue;
		// Skip pure command lines (`omp "..."`, `  omp --foo`, URLs, file paths).
		if (/^(?:\$|omp\s+(?:"|--|@|-p\b|-c\b|$)|https?:\/\/|docs\/|\/)/.test(trimmed)) continue;
		if (NON_PROSE.test(trimmed) || looksLikeSql(trimmed)) continue;
		const prev = blockLineGaps.get(trimmed);
		if (prev) prev.count++;
		else {
			blockLineGaps.set(trimmed, {
				value: trimmed,
				via: inExamples ? "examplesComment" : "multilineBlock",
				count: 1,
				snippet: code.slice(Math.max(0, node.start - 30), Math.min(code.length, node.start + 120)).replace(/\n/g, "↵"),
			});
		}
	}
};

walkNormalized(ast, (node, parents) => {
	if (node.type === "VariableDeclarator" || node.type === "FunctionDeclaration") {
		styleWrappers.visitDecl(node);
	} else if (node.type === "CallExpression") {
		styleWrappers.visitCall(node);
	}
	if (node.type === "ObjectExpression" && parents.length > 0) {
		groups.visit(parents[parents.length - 1]);
	} else if (node.type === "ObjectProperty" && (node.value as AstNode | undefined)?.type === "StringLiteral") {
		groups.visit(node);
	}

	if (node.type === "StringLiteral" && typeof node.value === "string") {
		const val = node.value;
		inspectMultilineBlock(val, node, parents);
		if (isPlausibleCandidate(val)) addOccurrence(val, node, parents);
		return;
	}

	if (node.type === "TemplateLiteral") {
		const exprs = (node.expressions ?? []) as AstNode[];
		const quasis = (node.quasis ?? []) as { value?: { cooked?: string; raw?: string }; start?: number; end?: number }[];
		if (exprs.length === 0 && quasis.length === 1) {
			const val = String(quasis[0].value?.cooked ?? quasis[0].value?.raw ?? "");
			inspectMultilineBlock(val, node, parents);
			if (isPlausibleCandidate(val)) addOccurrence(val, node, parents);
			return;
		}
		if (!noTemplates && exprs.length > 0 && isDisplayTemplate(node, parents) && typeof node.start === "number") {
			const parent = parents[parents.length - 1];
			const via = `template:${parent?.type ?? "?"}`;
			const inExamples = isInsideExamplesArray(parents);
			for (const q of quasis) {
				const cooked = String(q.value?.cooked ?? q.value?.raw ?? "");
				if (inExamples) {
					inspectMultilineBlock(cooked, node, parents);
					continue;
				}
				if (!isGoodTemplatePiece(cooked)) continue;
				const prev = templateGaps.get(cooked);
				if (prev) prev.count++;
				else {
					templateGaps.set(cooked, {
						value: cooked,
						via,
						count: 1,
						snippet: code.slice(Math.max(0, node.start - 40), Math.min(code.length, (node.end ?? node.start + 120) + 20)).replace(/\n/g, "↵"),
					});
				}
			}
		}
	}
});

// Apply exact patch.ts group promotion + style-wrapper promotion + verdict rules in-process!
for (const occs of occurrences.values()) {
	for (const o of occs) {
		if (groups.propStarts.has(o.start)) { o.role = "groupKey"; o.via = "group:prop"; }
		else if (groups.arrayStarts.has(o.start)) { o.role = "groupArrayElem"; o.via = "group:tabGroups"; }
	}
}
styleWrappers.promote(occurrences);
const verdicts = decideAll(occurrences, candidateDict);

interface Gap {
	value: string;
	role: string;
	via: string;
	count: number;
	snippet: string;
	verdict: "translatable" | "banned";
}

const gaps = new Map<string, Gap>();
let bannedCount = 0;

for (const v of verdicts) {
	if (v.translate.length === 0) {
		// Key would be banned or skipped by patch.ts.
		const hasDirect = v.skipped.some(o => DIRECT_ROLES[o.role] === true);
		if (hasDirect) bannedCount++;
		if (!includeBanned || !hasDirect) continue;
		const first = v.skipped.find(o => DIRECT_ROLES[o.role] === true)!;
		if (!isCopyForRole(v.key, first.role, first.via)) continue;
		gaps.set(v.key, {
			value: v.key,
			role: first.role,
			via: `${first.via} [BANNED:${v.reason}]`,
			count: v.skipped.length,
			snippet: snippetAt(first.start, first.end),
			verdict: "banned",
		});
		continue;
	}
	const primary = v.translate.find(o => DIRECT_ROLES[o.role] === true) ?? v.translate[0];
	if (!isCopyForRole(v.key, primary.role, primary.via)) continue;
	gaps.set(v.key, {
		value: v.key,
		role: primary.role,
		via: primary.via,
		count: v.translate.length,
		snippet: snippetAt(primary.start, primary.end),
		verdict: "translatable",
	});
}

// Merge multiline block untranslated lines (highest priority for help/tips).
for (const [key, b] of blockLineGaps) {
	if (gaps.has(key)) continue;
	gaps.set(key, {
		value: b.value,
		role: "blockLine",
		via: b.via,
		count: b.count,
		snippet: b.snippet,
		verdict: "translatable",
	});
}

// Merge display-position template pieces (excluding keys already captured as full literals).
for (const [key, t] of templateGaps) {
	if (gaps.has(key)) continue;
	// If this exact string appeared in a banned literal role elsewhere, skip it too.
	const occs = occurrences.get(key);
	if (occs && !verdicts.some(v => v.key === key && v.translate.length > 0)) continue;
	gaps.set(key, {
		value: t.value,
		role: "templatePiece",
		via: t.via,
		count: t.count,
		snippet: t.snippet,
		verdict: "translatable",
	});
}

const list = [...gaps.values()].sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
const filtered =
	mode === "settings" ? list.filter(g => g.role === "propDisplay" || g.role === "classDisplay") :
	mode === "templates" ? list.filter(g => g.role === "templatePiece") :
	mode === "direct" ? list.filter(g => g.role !== "templatePiece" && g.role !== "other") :
	list;

const byRole = new Map<string, number>();
for (const g of filtered) byRole.set(g.role, (byRole.get(g.role) ?? 0) + 1);

const tEnd = performance.now();
console.log(
	`bundle: ${(code.length / 1e6).toFixed(1)}MB, dict entries: ${Object.keys(dict).length} ` +
	`(parse ${(tParse - t0).toFixed(0)}ms, total ${(tEnd - t0).toFixed(0)}ms)`,
);
console.log(`untranslated display strings: ${filtered.length} (patch-banned filtered out: ${bannedCount})`);
console.log("\nby role:");
for (const [r, n] of [...byRole.entries()].sort((a, b) => b[1] - a[1])) {
	console.log(`  ${String(n).padStart(4)}  ${r}`);
}

if (!quiet) {
	console.log(`\n--- ${filtered.length} strings ---`);
	for (const g of filtered) {
		console.log(`${JSON.stringify(g.value)}\t[${g.role}|${g.via}] x${g.count}`);
	}
}

if (jsonOut) {
	const payload = {
		generatedAt: new Date().toISOString(),
		source: cliPath,
		verdictFiltered: !includeBanned,
		entries: filtered.map(g => ({
			key: g.value,
			role: g.role,
			via: g.via,
			count: g.count,
			snippet: g.snippet,
		})),
	};
	await Bun.write(jsonOut, JSON.stringify(payload, null, 2));
	console.log(`→ ${jsonOut} (${filtered.length} entries)`);
}

const tsv = filtered.map(g => `${JSON.stringify(g.value)}\t${g.role}\t${g.via}\t${g.count}`).join("\n") + "\n";
await Bun.write(path.join(WORK_DIR, "report-gaps.tsv"), tsv);
await Bun.write(
	path.join(WORK_DIR, "report-gaps-detail.txt"),
	filtered.map(g => `\n===== ${JSON.stringify(g.value)}  [${g.role}|${g.via}] x${g.count}\n  …${g.snippet}…`).join("\n"),
);
console.log(`\n→ report-gaps.tsv / report-gaps-detail.txt`);
