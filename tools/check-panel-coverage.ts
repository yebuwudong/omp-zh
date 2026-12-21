#!/usr/bin/env bun
/**
 * Coverage gate for the surfaces `--help` cannot see: the settings panel,
 * slash-command list, login instructions, option labels, and wrapped templates.
 *
 * Powered by oxc-parser (fast-ast.ts) — no @babel/parser, no `patch.ts path` spawn.
 *
 *   bun tools/check-panel-coverage.ts                  # report
 *   bun tools/check-panel-coverage.ts --json
 *   bun tools/check-panel-coverage.ts --include-brands # don't skip bare brands
 *
 * Exit code 1 when untranslated copy remains, so CI can gate on it.
 */

import * as fs from "node:fs";
import {
	type AstNode,
	WORK_DIR,
	loadMergedDictSync,
	parseFast,
	propKeyOf,
	resolveCliFast,
	walkNormalized,
} from "./fast-ast";

const cli = resolveCliFast(WORK_DIR);
if (!cli || !fs.existsSync(cli)) {
	console.error("无法定位 omp 产物；先跑 ./omp-zh.sh apply");
	process.exit(1);
}

const code = fs.readFileSync(cli, "utf8");
const ast = parseFast(code, "cli.js");
const dict = loadMergedDictSync(WORK_DIR);
const dictTrimmed = new Set(Object.keys(dict).map(k => k.trim()));

const BRANDISH = new RegExp(
	"^(?:" + [
		// Model vendors / inference hosts.
		"Fireworks", "Mnemopi", "Exa", "Aube", "Bubbie", "Codex", "Epoch", "Ladder",
		"Leher", "Haetsal", "Hanul", "Himari", "Windsurf", "Cerebras", "Groq",
		"Anthropic", "OpenAI", "Google", "Gemini", "DeepSeek", "Qwen", "Kimi",
		"xAI", "Mistral", "Cohere", "Perplexity", "OpenRouter", "Vercel",
		"Helmcode", "SingularityAPI", "Otari", "Keenable", "Sofya", "TypeSafe",
		"StepFun", "Wafer", "ArkaneCloud", "Verda", "Scaleway", "Kiro", "ClinePass",
		// Reverse-engineering / tooling products people write plugins for.
		"IDA Pro", "IDA Python", "Ghidra", "Ghidra Python", "Binary Ninja", "Binary Ninja Python",
		// Editor/terminal brands that appear as setting labels.
		"Neovim", "Vim", "Emacs", "JetBrains", "VS Code", "Zed",
		// VCS / vendor names used as settings group headings.
		"GitHub", "GitLab", "Git",
	].join("|") + ")$",
);

const includeBrands = process.argv.includes("--include-brands");

const DISPLAY_KEYS = new Set([
	"label", "description", "title", "group", "summary", "hint", "placeholder",
	"subtitle", "helpText", "text", "message",
	"action", "doc", "lead", "empty", "contextNote", "note", "head",
	"missingKeyMessage", "modeDescription", "acpDescription", "progressLabel", "aria",
]);

interface Miss {
	surface: "settings" | "commands";
	id: string;
	field: string;
	value: string;
}

const misses: Miss[] = [];
const brands: Miss[] = [];
const seen = new Set<string>();

const nearestProp = (parents: readonly AstNode[], name: string): string | undefined => {
	for (let i = parents.length - 1; i >= 0; i--) {
		const p = parents[i];
		if (p.type === "ObjectProperty" && propKeyOf(p) === name) {
			const v = p.value as AstNode | undefined;
			if (v?.type === "StringLiteral") return String(v.value);
		}
	}
	return undefined;
};

const displayText = (v: AstNode | undefined): string | null => {
	if (!v) return null;
	if (v.type === "StringLiteral") return typeof v.value === "string" ? v.value : null;
	if (v.type === "TemplateLiteral") {
		const exprs = (v.expressions ?? []) as AstNode[];
		const quasis = (v.quasis ?? []) as { value?: { cooked?: string; raw?: string } }[];
		if (exprs.length !== 0 || quasis.length !== 1) return null;
		return String(quasis[0].value?.cooked ?? quasis[0].value?.raw ?? "");
	}
	if (v.type === "CallExpression") {
		const callee = v.callee as AstNode | undefined;
		const name = callee?.type === "Identifier" ? String(callee.name) : "";
		if (name === "__omp_i18n_t" || name === "__omp_i18n_f") {
			const args = (v.arguments ?? []) as AstNode[];
			return displayText(args[0]);
		}
	}
	return null;
};

const returnedLiteral = (fn: AstNode): string | null => {
	const body = fn.body as AstNode | undefined;
	const stmts = body?.type === "BlockStatement" ? ((body.body ?? []) as AstNode[]) : [];
	for (const s of stmts) {
		if (s.type !== "ReturnStatement") continue;
		const arg = s.argument as AstNode | undefined;
		if (!arg) continue;
		const text = displayText(arg);
		if (text !== null) return text;
	}
	return null;
};

const record = (surface: Miss["surface"], id: string | undefined, field: string, value: string): void => {
	if (!/[A-Za-z]{2,}/.test(value)) return;
	if (Object.hasOwn(dict, value)) return;
	if (Object.hasOwn(dict, value.trim())) return;
	if (dictTrimmed.has(value.trim())) return;
	if (field === "ui.group" && BRANDISH.test(value)) {
		brands.push({ surface, id: id ?? "?", field, value });
		return;
	}
	const dedupe = `${surface}\u0000${field}\u0000${value}`;
	if (seen.has(dedupe)) return;
	seen.add(dedupe);
	const miss: Miss = { surface, id: id ?? "?", field, value };
	if (!includeBrands && BRANDISH.test(value) && value.split(/\s+/).length <= 3) brands.push(miss);
	else misses.push(miss);
};

walkNormalized(ast, (node, parents) => {
	// ── settings: ui: { tab, group, label, description, options:[{value,label}] } ──
	if (node.type === "ObjectProperty" && propKeyOf(node) === "ui" &&
		(node.value as AstNode | undefined)?.type === "ObjectExpression") {
		const id = nearestProp(parents, "id");
		for (const p of ((node.value as AstNode).properties ?? []) as AstNode[]) {
			const field = propKeyOf(p);
			if (p.type === "ObjectMethod" || p.type === "ClassMethod") {
				if (!DISPLAY_KEYS.has(field)) continue;
				const text = returnedLiteral(p);
				if (text !== null) record("settings", id, `ui.${field}`, text);
				continue;
			}
			if (p.type !== "ObjectProperty") continue;
			if (field === "options" && (p.value as AstNode | undefined)?.type === "ArrayExpression") {
				for (const item of ((p.value as AstNode).elements ?? []) as (AstNode | null)[]) {
					if (!item || item.type !== "ObjectExpression") continue;
					for (const op of (item.properties ?? []) as AstNode[]) {
						if (op.type === "ObjectProperty" && propKeyOf(op) === "label") {
							const text = displayText(op.value as AstNode | undefined);
							if (text !== null && !/^[a-z0-9._/-]+$/.test(text)) {
								record("settings", id, "ui.options.label", text);
							}
						}
					}
				}
				continue;
			}
			if (!DISPLAY_KEYS.has(field)) continue;
			const text = displayText(p.value as AstNode | undefined);
			if (text !== null) record("settings", id, `ui.${field}`, text);
		}
	}

	// ── keyboard-shortcut panel & table headings ──
	if (node.type === "ObjectProperty") {
		const field = propKeyOf(node);
		const v = node.value as AstNode | undefined;
		if (field === "head" && v?.type === "StringLiteral") {
			const text = String(v.value).trim();
			if (/^[A-Za-z][A-Za-z ]{1,30}$/.test(text) && Object.hasOwn(dict, text)) {
				misses.push({ surface: "settings", id: "head", field: "head", value: text });
			}
		}
		if (field === "action" && v?.type === "StringLiteral") {
			const text = String(v.value);
			const grammarish = /^['"\[<(]|[|]|^[a-z]+$/.test(text.trim());
			if (!grammarish && text.trim().split(/\s+/).length >= 2) {
				record("settings", nearestProp(parents, "title") ?? "hotkeys", "hotkeys.action", text);
			}
		}
		// Login / auth instructions & dedicated UI fields anywhere in objects.
		if (field === "missingKeyMessage" || field === "modeDescription" || field === "acpDescription" || field === "progressLabel") {
			const text = displayText(v);
			if (text !== null) record("settings", nearestProp(parents, "id") ?? nearestProp(parents, "name") ?? field, field, text);
		}
		if (field === "instructions") {
			const parent = parents[parents.length - 1];
			if (parent?.type === "ObjectExpression") {
				const sibs = ((parent.properties ?? []) as AstNode[]).map(propKeyOf);
				if (sibs.includes("url") && !sibs.includes("criteria") && !sibs.includes("parameters") && !sibs.includes("inputSchema")) {
					const text = displayText(v);
					if (text !== null) record("settings", nearestProp(parents, "id") ?? "auth", "instructions", text);
				}
			}
		}
		// Styled inline spans: {s:"muted", t:"navigate"}
		if (field === "t") {
			const text = displayText(v);
			if (text !== null) {
				const parent = parents[parents.length - 1];
				if (parent?.type === "ObjectExpression") {
					const siblings = ((parent.properties ?? []) as AstNode[]).map(propKeyOf);
					if (siblings.includes("s") || siblings.includes("style")) {
						const trimmed = text.trim();
						const isHintWord = /^(?:navigate|select|confirm|cancel|accept|close|search|toggle|expand|delete|move|back|next|previous|scroll|copy|paste|edit|save|quit|retry|skip|continue|open|submit|apply|reset|clear|filter|type to filter)$/i.test(trimmed);
						const isPhrase = trimmed.split(/\s+/).length >= 2 && /[A-Za-z]{3,}/.test(trimmed);
						const isGrammar = /^(?:\/|omp\b|<)|[<>]|^[·•]\s/.test(trimmed);
						const hasHelperSource = /_i18n_/.test(trimmed);
						if (!hasHelperSource && !isGrammar && (isHintWord || isPhrase)) {
							record("settings", "span", "span.t", trimmed);
						}
					}
				}
			}
		}
	}

	// ── slash commands / option descriptions: { name, description } ──
	if (node.type === "ObjectExpression") {
		const props = ((node.properties ?? []) as AstNode[]).filter(p => p.type === "ObjectProperty");
		const pick = (name: string): AstNode | undefined => props.find(p => propKeyOf(p) === name);
		const nameP = pick("name");
		const descP = pick("description");
		if (nameP && props.some(p => {
			const k = propKeyOf(p);
			return k === "parameters" || k === "inputSchema";
		})) {
			return false;
		}
		if (nameP && descP) {
			const descVal = displayText(descP.value as AstNode | undefined);
			if (descVal !== null) {
				const nm = nameP.value as AstNode | undefined;
				const id = nm?.type === "StringLiteral" ? String(nm.value) : nm?.type === "Identifier" ? String(nm.name) : undefined;
				if (id !== undefined && /^[A-Z][A-Z0-9_]{3,}$/.test(id)) {
					brands.push({ surface: "commands", id, field: "description", value: descVal });
					return;
				}
				if (descVal.trim().split(/\s+/).length >= 2) record("commands", id, "description", descVal);
			}
		}
	}
});

// ── interpolated templates: verify baked fragments actually translate ──
const helperSrc = (() => {
	const at = code.indexOf("var __omp_i18n_on=");
	const to = code.indexOf("\n// @bun");
	if (at === -1 || to === -1) return null;
	try {
		return new Function(`${code.slice(at, to)}; return __omp_i18n_f;`)() as (x: string) => string;
	} catch {
		return null;
	}
})();

const untranslatedTemplates: { fragment: string }[] = [];
if (helperSrc) {
	const seenFrag = new Set<string>();
	for (const m of code.matchAll(/(?:get description\(\)\{return |description:)__omp_i18n_f\(`([^`]+)`\)/g)) {
		const first = m[1].split(/\$\{[^}]*\}/)[0];
		if (!/[A-Za-z]{4,}/.test(first) || /[\u4e00-\u9fff]/.test(first)) continue;
		if (seenFrag.has(first)) continue;
		seenFrag.add(first);
		const rendered = helperSrc(first);
		const asciiBefore = (first.match(/[A-Za-z]/g) ?? []).length;
		const asciiAfter = (rendered.match(/[A-Za-z]/g) ?? []).length;
		const translated = asciiBefore === 0 ? 1 : 1 - asciiAfter / asciiBefore;
		if (translated < 0.5) untranslatedTemplates.push({ fragment: first });
	}
}

if (process.argv.includes("--json")) {
	console.log(JSON.stringify({ cli, misses, brands, untranslatedTemplates }, null, 2));
} else {
	console.log(`bundle: ${cli}`);
	const bySurface = (s: Miss["surface"]) => misses.filter(m => m.surface === s);
	console.log(`\n设置面板未译：${bySurface("settings").length} 条`);
	for (const m of bySurface("settings").slice(0, 40)) {
		console.log(`  [${m.id}] (${m.field}) ${JSON.stringify(m.value).slice(0, 95)}`);
	}
	console.log(`\n命令/工具描述未译：${bySurface("commands").length} 条`);
	for (const m of bySurface("commands").slice(0, 40)) {
		console.log(`  [${m.id}] ${JSON.stringify(m.value).slice(0, 95)}`);
	}
	if (brands.length > 0) {
		const distinct = [...new Set(brands.map(m => m.value))];
		console.log(`\n品牌/专名（按设计保持英文，未计入失败）：${distinct.length} 个`);
		console.log(`  ${distinct.slice(0, 20).join("、")}`);
	}
	if (untranslatedTemplates.length > 0) {
		console.log(`\n插值模板未译（片段表缺键）：${untranslatedTemplates.length} 条`);
		for (const t of untranslatedTemplates.slice(0, 12)) {
			console.log(`  ${JSON.stringify(t.fragment.slice(0, 95))}`);
		}
	}
	const total = misses.length + untranslatedTemplates.length;
	console.log(
		total === 0
			? "\n✓ 设置面板与命令描述没有未译文案"
			: `\n✗ 共 ${total} 条未译`,
	);
}

process.exit(misses.length + untranslatedTemplates.length === 0 ? 0 : 1);
