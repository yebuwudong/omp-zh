#!/usr/bin/env bun
/**
 * Coverage gate for the two surfaces `--help` cannot see: the settings panel
 * and the slash-command list.
 *
 * ## Why `--help` coverage was not enough
 *
 * `tools/check-ui-coverage.ts` proves the CLI help is translated, and it was
 * green while the settings panel still showed `Bash`, `LSP`, `Out`,
 * `GitHub CLI` and English descriptions. Those two surfaces are built from
 * completely different tables inside the bundle:
 *
 *   settings   `ie({id:"tui.x", ui:{tab, group, label, description, options:[…]}})`
 *   commands   `{name:"read", description:"Read numbered lines …"}`
 *
 * Nothing in the `--help` path touches either, so a green help gate says
 * nothing about them. This tool walks both tables in the *patched* bundle and
 * reports display strings that still have no translation.
 *
 * ## What it can and cannot prove
 *
 * It reports strings the dictionary cannot resolve — a hard, checkable claim.
 * It cannot prove the runtime actually wraps every site (that needs a real
 * TUI); `tools/test-value-labels.ts` covers the value-cell path and
 * `--help` coverage covers the CLI path. Together they bracket the surface.
 *
 *   bun tools/check-panel-coverage.ts           # report
 *   bun tools/check-panel-coverage.ts --json
 *   bun tools/check-panel-coverage.ts --include-brands   # don't skip bare brands
 *
 * Exit code 1 when untranslated copy remains, so CI can gate on it.
 */

import { parse } from "@babel/parser";
import * as fs from "node:fs";
import * as path from "node:path";

const WORK = path.resolve(import.meta.dir, "..");

interface AstNode {
	type: string;
	start?: number | null;
	end?: number | null;
	[key: string]: unknown;
}

const isNode = (v: unknown): v is AstNode =>
	typeof v === "object" && v !== null && typeof (v as AstNode).type === "string";

const cli = ((): string => {
	const probe = Bun.spawnSync([process.execPath, path.join(WORK, "patch.ts"), "path"], {
		stdout: "pipe", stderr: "ignore",
	});
	const p = probe.exitCode === 0 ? probe.stdout.toString().trim().split("\n").pop()?.trim() : "";
	return p ?? "";
})();
if (!cli || !fs.existsSync(cli)) {
	console.error("无法定位 omp 产物；先跑 ./omp-zh.sh apply");
	process.exit(1);
}

const code = fs.readFileSync(cli, "utf8");
const ast = parse(code, { sourceType: "module", errorRecovery: true }) as unknown as AstNode;

/** Merged dictionary, matching how patch.ts builds it (identity entries drop out). */
const dict: Record<string, string> = (() => {
	const base = JSON.parse(fs.readFileSync(path.join(WORK, "dict.json"), "utf8"));
	const out: Record<string, string> = { ...base };
	const extraPath = path.join(WORK, "dict-extra.json");
	if (fs.existsSync(extraPath)) {
		for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(extraPath, "utf8")))) {
			if (k !== v) out[k] = v as string;
		}
	}
	return out;
})();

/**
 * Dictionary keys with the padding stripped. `patch.ts` keys entries by the
 * literal verbatim, so a padded row such as `"tiers T1→T6  "` (two trailing
 * spaces used as column padding) is translated at runtime, but the span walker
 * below trims every value before recording it — a padded key then looked
 * missing. Compare against both spellings.
 */
const dictTrimmed = new Set(Object.keys(dict).map(k => k.trim()));

/**
 * Values a translator cannot improve: product names, protocol names, format
 * names. Reported separately so they do not drown the real misses.
 */
/**
 * Proper nouns a translator must not touch.
 *
 * Deliberately tiny and explicit. A regex heuristic ("a Capitalised word") was
 * wrong in the expensive direction: it classified `Bash`, `LSP`, `Grep` and
 * `Glob` as brands, so the gate reported success while the settings panel
 * showed them in English. Those are *tool and protocol* names that DO get a
 * Chinese gloss (`Bash` → `Bash 终端`).
 *
 * Only model vendors, editors and font foundries belong here; everything else
 * is expected to have a dictionary entry.
 */
const BRANDISH = new RegExp(
	"^(?:" + [
		// Model vendors / inference hosts.
		"Fireworks", "Mnemopi", "Exa", "Aube", "Bubbie", "Codex", "Epoch", "Ladder",
		"Leher", "Haetsal", "Hanul", "Himari", "Windsurf", "Cerebras", "Groq",
		"Anthropic", "OpenAI", "Google", "Gemini", "DeepSeek", "Qwen", "Kimi",
		"xAI", "Mistral", "Cohere", "Perplexity", "OpenRouter", "Vercel",
		"Helmcode", "SingularityAPI", "Otari", "Keenable", "Sofya", "TypeSafe",
		// Reverse-engineering / tooling products people write plugins for.
		"IDA Pro", "IDA Python", "Ghidra", "Ghidra Python", "Binary Ninja", "Binary Ninja Python",
		// Editor/terminal brands that appear as setting labels.
		"Neovim", "Vim", "Emacs", "JetBrains", "VS Code", "Zed",
		// VCS / vendor names used as settings group headings; also provider
		// identities elsewhere in the bundle, so translating them is wrong.
		"GitHub", "GitLab", "Git",
	].join("|") + ")$",
);

const includeBrands = process.argv.includes("--include-brands");

const DISPLAY_KEYS = new Set([
	"label", "description", "title", "group", "summary", "hint", "placeholder",
	"subtitle", "helpText", "text", "message",
	// Keyboard-shortcut rows (`{keys:[…], action:"Move by word"}`).
	"action",
	// Command docs and descriptive leads that reach the `/` menu and panels.
	"doc", "lead", "empty", "contextNote", "note", "head",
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

/** Nearest enclosing property value, walking outward from a node. */const nearestProp = (parents: AstNode[], name: string): string | undefined => {
	for (let i = parents.length - 1; i >= 0; i--) {
		const p = parents[i];
		if (p.type === "ObjectProperty" && (p.key as AstNode | undefined)?.type === "Identifier" &&
			String((p.key as AstNode).name) === name) {
			const v = p.value as AstNode | undefined;
			if (v?.type === "StringLiteral") return String(v.value);
		}
	}
	return undefined;
};

/**
 * The text a settings field actually renders.
 *
 * Three shapes reach a `ui:` block and only the first was checked:
 *   1. `label: "Workspace Diagnostics"` — a plain literal;
 *   2. ``description: `Let lsp diagnostics with file "*" run …` `` — the
 *      bundler emits a *template* literal whenever the text contains both
 *      quote characters. `lsp.workspaceDiagnostics` shipped English this way
 *      while this gate reported success;
 *   3. `description:__omp_i18n_f(\`…\`)` / `__omp_i18n_t("…")` — the already
 *      patched form. The helper looks the finished string up verbatim, so a
 *      wrapped string that is not in the dictionary still renders English;
 *      unwrap it and let `record` decide.
 * Returns null for anything computed (concatenation, interpolation) — those are
 * covered by the template gate instead.
 */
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

/** Literal returned by a `get label(){ return "…" }` settings getter, if any. */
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
	// Leading/trailing spaces are part of the rendered text (`"✓ Other: "` keeps a
	// space before the appended value, `"tiers T1→T6  "` pads a status row), and
	// patch.ts keys the dictionary by the literal verbatim. The span walker
	// trims before recording, so a correctly translated padded literal looked
	// missing: accept the trimmed key as resolved too.
	if (Object.hasOwn(dict, value.trim())) return;
	if (dictTrimmed.has(value.trim())) return;
	// A group heading that is a bare vendor/protocol name (`GitHub`, `Git`) reads
	// fine untranslated and is also used as an identity elsewhere in the bundle
	// (path joins, provider keys). Translating it would be wrong, not missing.
	if (field === "ui.group" && BRANDISH.test(value)) {
		brands.push({ surface, id: id ?? "?", field, value });
		return;
	}
	const dedupe = `${surface}\u0000${field}\u0000${value}`;
	if (seen.has(dedupe)) return;
	seen.add(dedupe);
	const miss: Miss = { surface, id: id ?? "?", field, value };
	// A bare proper noun ("Exa", "Ghidra") has no translation to give.
	if (!includeBrands && BRANDISH.test(value) && value.split(/\s+/).length <= 3) brands.push(miss);
	else misses.push(miss);
};

const walk = (node: AstNode, parents: AstNode[]): void => {
	// ── settings: ui: { tab, group, label, description, options:[{value,label}] } ──
	if (node.type === "ObjectProperty" && (node.key as AstNode | undefined)?.type === "Identifier" &&
		String((node.key as AstNode).name) === "ui" && (node.value as AstNode | undefined)?.type === "ObjectExpression") {
		const id = nearestProp(parents, "id");
		for (const p of ((node.value as AstNode).properties ?? []) as AstNode[]) {
			// `get description(){ return "…" }`: the copy is computed, so the
			// property value is a function, not a literal.
			if (p.type === "ObjectMethod" || p.type === "ClassMethod") {
				const field = (p.key as AstNode | undefined)?.type === "Identifier" ? String((p.key as AstNode).name) : "";
				if (!DISPLAY_KEYS.has(field)) continue;
				const text = returnedLiteral(p);
				if (text !== null) record("settings", id, `ui.${field}`, text);
				continue;
			}
			if (p.type !== "ObjectProperty") continue;
			const field = (p.key as AstNode | undefined)?.type === "Identifier" ? String((p.key as AstNode).name) : "";
			if (!DISPLAY_KEYS.has(field)) continue;
			// Plain literals, bundler-emitted templates, and the patched helper
			// form all land here; only interpolation is left to the template gate.
			const text = displayText(p.value as AstNode | undefined);
			if (text !== null) record("settings", id, `ui.${field}`, text);
		}
	}

	// ── keyboard-shortcut panel: [{title:"Navigation",rows:[{keys:[…],action:"…"}]}] ──
	// Walked as plain object properties so a section title and every action
	// phrase are checked. This panel is what the user sees on `/hotkeys`; it
	// was entirely English while every other gate was green, because none of
	// the keys it uses (`title` inside an array element, `action`) appeared in
	// the settings or command tables.
	if (node.type === "ObjectProperty" && (node.key as AstNode | undefined)?.type === "Identifier") {
		const field = String((node.key as AstNode).name);
		const v = node.value as AstNode | undefined;
		// `head` is a table column header. The scan skips single words (`Key`,
		// `Action`) as data tokens, so they need the anchor path — but the gate
		// still has to *see* them or it reports success while the panel shows
		// English. Check the wrapped form instead of the raw literal: these are
		// resolved by anchors, not by the dictionary scan.
		// `head` is a table/panel heading. Single words fail the scan's prose test,
		// so a heading is only translated when it is wrapped in a helper call —
		// checking the raw literal would flag headings that ARE translated.
		if (field === "head" && v?.type === "StringLiteral") {
			const text = String((v as AstNode).value).trim();
			if (/^[A-Za-z][A-Za-z ]{1,30}$/.test(text) && Object.hasOwn(dict, text)) {
				misses.push({ surface: "settings", id: "head", field: "head", value: text });
			}
		}
		if (field === "action" && v?.type === "StringLiteral") {
			const text = String(v.value);
			// `action` doubles as the argument-grammar field for slash commands
			// (`action:"'take' | 'drop'"`), which must stay verbatim. Only the
			// shortcut table holds prose here.
			const grammarish = /^['"\[<(]|[|]|^[a-z]+$/.test(text.trim());
			if (!grammarish && text.trim().split(/\s+/).length >= 2) {
				record("settings", nearestProp(parents, "title") ?? "hotkeys", "hotkeys.action", text);
			}
		}
	}

	// ── styled inline spans: {s:"muted", t:"navigate"} ──
	// Hint bars and status fragments are assembled from these spans. The `/`
	// history footer rendered "↑/↓ navigate · ⏎ select · ⌫ 末尾删除 · ⏎ cancel"
	// — half English — because only the pieces spelled as bare literals were
	// reachable. `t` carries the rendered text.
	if (node.type === "ObjectProperty" && (node.key as AstNode | undefined)?.type === "Identifier" &&
		String((node.key as AstNode).name) === "t" &&
		// Two shapes reach here: the raw literal (`t:"navigate"`) and the already
		// wrapped form the anchor pass produces (`t:__omp_i18n_t("navigate")`).
		// Unwrap the latter — otherwise the gate reads the helper call's source
		// text and reports `__omp_i18n_t( · Autoresearch)` as untranslated.
		((node.value as AstNode | undefined)?.type === "StringLiteral" ||
			((node.value as AstNode | undefined)?.type === "CallExpression" &&
				((((node.value as AstNode).arguments ?? []) as AstNode[])[0])?.type === "StringLiteral"))) {
		const valueNode = (node.value as AstNode).type === "StringLiteral"
			? (node.value as AstNode)
			: (((node.value as AstNode).arguments ?? []) as AstNode[])[0];
		const parent = parents[parents.length - 1];
		if (parent?.type === "ObjectExpression") {
			const siblings = ((parent.properties ?? []) as AstNode[])
				.map(p => (p.key as AstNode | undefined)?.type === "Identifier" ? String((p.key as AstNode).name) : "");
			// Only styled spans: a bare `t:` in a data object is a type token.
			if (siblings.includes("s") || siblings.includes("style")) {
				const text = String(valueNode.value).trim();
				// Markdown/markup token names (`bold`, `/tree`, `dim`) are syntax
				// vocabulary, not copy. Require a lowercase word that reads as UI
				// affordance text: a known hint verb, or a multi-word phrase.
				const isHintWord = /^(?:navigate|select|confirm|cancel|accept|close|search|toggle|expand|delete|move|back|next|previous|scroll|copy|paste|edit|save|quit|retry|skip|continue|open|submit|apply|reset|clear|filter|type to filter)$/i.test(text);
				const isPhrase = text.split(/\s+/).length >= 2 && /[A-Za-z]{3,}/.test(text);
				// Command grammar (`/btw <question>`, `omp plugin install <pkg>`) is
				// syntax the user types, not copy to translate.
				const isGrammar = /^(?:\/|omp\b|<)|[<>]|^[·•]\s/.test(text);
				// Defensive: if the literal still carries helper source (a stale
				// rewrite or a parse artefact), it is not a display value.
				const hasHelperSource = /_i18n_/.test(text);
				if (!hasHelperSource && !isGrammar && (isHintWord || isPhrase)) record("settings", "span", "span.t", text);
			}
		}
	}

	// ── slash commands / option labels: { name/description } and { value/label } ──
	if (node.type === "ObjectExpression") {
		const props = ((node.properties ?? []) as AstNode[]).filter(p => p.type === "ObjectProperty");
		const pick = (name: string): AstNode | undefined =>
			props.find(p => (p.key as AstNode | undefined)?.type === "Identifier" && String((p.key as AstNode).name) === name);
		const nameP = pick("name");
		const descP = pick("description");
		// Tool definitions (`{name, label, description, parameters}`) are model
		// facing: `description` is prompt material that patch.ts never translates
		// (`MODEL_FACING_SIBLINGS`), so demanding a translation here would keep
		// this gate red forever — `log_experiment` is the live example (its text
		// changed upstream and correctly stayed English). Their user-visible
		// `label` is covered by `tools/extract-gaps.ts` (`toolLabel` role).
		if (nameP && props.some(p => (p.key as AstNode | undefined)?.type === "Identifier" &&
			["parameters", "inputSchema"].includes(String((p.key as AstNode).name)))) {
			return;
		}
		// A described object with a name is a command/tool entry.
		if (nameP && descP && (descP.value as AstNode | undefined)?.type === "StringLiteral") {
			const nm = (nameP.value as AstNode | undefined);
			const id = nm?.type === "StringLiteral" ? String(nm.value) : nm?.type === "Identifier" ? String(nm.name) : undefined;
			// Environment-variable tables (`{name:"OPENAI_API_KEY", description:"OpenAI API"}`)
			// describe a provider, not a command. Their descriptions are product
			// names by nature; leave them.
			if (id !== undefined && /^[A-Z][A-Z0-9_]{3,}$/.test(id)) {
				brands.push({ surface: "commands", id, field: "description", value: String((descP.value as AstNode).value) });
				return;
			}
			const value = String((descP.value as AstNode).value);
			// Multi-word prose only: option enums are labelled by the settings pass.
			if (value.trim().split(/\s+/).length >= 2) record("commands", id, "description", value);
		}
	}

	parents.push(node);
	for (const k of Object.keys(node)) {
		if (k === "loc" || k === "start" || k === "end" || k === "leadingComments" || k === "trailingComments") continue;
		const v = node[k];
		if (Array.isArray(v)) {
			for (const item of v) if (isNode(item)) walk(item, parents);
		} else if (isNode(v)) walk(v, parents);
	}
	parents.pop();
};

walk(ast, []);

// ── interpolated templates: the static pieces must be translated ──
//
// A description built as `` `Some text ${x} more text` `` is translated by
// wrapping the template in `__omp_i18n_f`, which now does an exact lookup of
// each static piece. `apply` bakes those pieces into the table, so a piece that
// renders English means the bake dropped it — `Where the session draws in a
// plain terminal…` shipped English twice that way.
//
// Checking the rendered result, not the dictionary, is the only way to catch
// it: the key that fails is a *piece*, not the sentence anyone wrote down.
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
	const seen = new Set<string>();
	for (const m of code.matchAll(/get description\(\)\{return __omp_i18n_f\(`([^`]+)`\)/g)) {
		// First static fragment: the part before any `${…}`.
		const first = m[1].split(/\$\{[^}]*\}/)[0];
		if (!/[A-Za-z]{4,}/.test(first) || /[\u4e00-\u9fff]/.test(first)) continue;
		if (seen.has(first)) continue;
		seen.add(first);
		// The bundle carries the fragment table, so the helper resolves against
		// whatever was baked in at apply time. That makes the check report the
		// *last* apply, not the dictionary — which is what we want: if apply
		// dropped the key, the rendered string is English and this fires.
		// "Contains any Chinese" is not enough: short fragment keys (`session` →
		// 会话, `on` → 开) turn a couple of words Chinese while the sentence stays
		// effectively English, and that is exactly how this gate missed the
		// `Where the session draws…` regression. Require a real translation:
		// most of the ASCII letters must have been replaced.
		const rendered = helperSrc(first);
		const asciiBefore = (first.match(/[A-Za-z]/g) ?? []).length;
		const asciiAfter = (rendered.match(/[A-Za-z]/g) ?? []).length;
		const translated = asciiBefore === 0 ? 1 : 1 - asciiAfter / asciiBefore;
		if (translated < 0.5) untranslatedTemplates.push({ fragment: first });
	}
}

if (process.argv.includes("--json")) {
	console.log(JSON.stringify({ cli, misses, brands }, null, 2));
} else {
	console.log(`bundle: ${cli}`);
	const bySurface = (s: Miss["surface"]) => misses.filter(m => m.surface === s);
	console.log(`\n设置面板未译：${bySurface("settings").length} 条`);
	for (const m of bySurface("settings").slice(0, 40)) {
		console.log(`  [${m.id}] ${JSON.stringify(m.value).slice(0, 95)}`);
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
