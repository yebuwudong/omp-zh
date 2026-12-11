#!/usr/bin/env bun
/**
 * Extract display-position English strings that are NOT yet in the dictionary.
 *
 * Uses the same role classifier as patch.ts, then reports what is missing in
 * each display role so the gap can be translated.
 *
 *   bun tools/extract-gaps.ts            # summary + full list
 *   bun tools/extract-gaps.ts settings   # only settings-schema ui blocks
 */

import { parse } from "@babel/parser";
import * as path from "node:path";
import { existsSync } from "node:fs";

interface AstNode {
	type: string;
	start?: number | null;
	end?: number | null;
	[key: string]: unknown;
}
const isAstNode = (v: unknown): v is AstNode =>
	typeof v === "object" && v !== null && typeof (v as { type?: unknown }).type === "string";

const WORK = path.resolve(import.meta.dir, "..");
const PKG = process.env.OMP_PKG ??
	path.join(process.env.HOME ?? "~", ".bun/install/global/node_modules/@oh-my-pi/pi-coding-agent");
const LEGACY_CLI = path.join(PKG, "dist/cli.js");
const detectCli = (): string => {
	if (process.env.OMP_ZH_SRC) return process.env.OMP_ZH_SRC;
	if (process.env.OMP_PKG) return LEGACY_CLI;

	// Keep this tool independent of patch.ts module state: asking `path` to
	// resolve an official binary can itself materialize a sidecar and print
	// diagnostics. The gap scanner only needs the already-patched bundle path,
	// then it switches to the newest pristine backup below.
	const bun = process.execPath || "bun";
	const proc = Bun.spawnSync([bun, path.join(WORK, "patch.ts"), "path"], {
		stdout: "pipe",
		stderr: "ignore",
	});
	const resolved = proc.exitCode === 0 ? proc.stdout.toString().trim().split(/\r?\n/).filter(Boolean).at(-1) : undefined;
	if (resolved && existsSync(resolved)) return resolved;
	return LEGACY_CLI;
};
let CLI_PATH = detectCli();

// The installed bundle is usually patched, which hides the English originals
// (they are wrapped in helper calls). Scan the pristine backup instead so the
// gap list reflects upstream text.
if (process.env.OMP_ZH_SRC === undefined) {
	const installed = await Bun.file(CLI_PATH).text();
	if (installed.includes("__omp_i18n_on=")) {
		const backups = [
			path.join(path.dirname(CLI_PATH), ".omp-zh-backup"),
			path.join(path.resolve(import.meta.dir, ".."), "backup"),
		];
		// Pick the newest unpatched snapshot: it mirrors the currently
		// installed upstream version, which is what the gap list should
		// describe. `pristine` (the oldest file) would hide every string added
		// since the first install.
		let best: { path: string; mtime: number } | null = null;
		for (const dir of backups) {
			let names: string[] = [];
			try {
				names = await Array.fromAsync(new Bun.Glob("cli.js.orig-*").scan({ cwd: dir }));
			} catch { continue; }
			for (const name of names) {
				const full = path.join(dir, name);
				const stat = await Bun.file(full).stat().catch(() => null);
				if (!stat) continue;
				if (!best || stat.mtimeMs > best.mtime) best = { path: full, mtime: stat.mtimeMs };
			}
		}
		if (best) CLI_PATH = best.path;
	}
}

const dict: Record<string, string> = { ...(await Bun.file(path.join(WORK, "dict.json")).json()), ...(await Bun.file(path.join(WORK, "dict-extra.json")).json()) };
const code = await Bun.file(CLI_PATH).text();
const ast = parse(code, { sourceType: "module", errorRecovery: true }) as unknown as AstNode;

const childrenOf = (node: AstNode): AstNode[] => {
	const out: AstNode[] = [];
	for (const k of Object.keys(node)) {
		if (k === "start" || k === "end" || k === "loc" || k === "range" || k === "leadingComments" || k === "trailingComments") continue;
		const v = node[k];
		if (Array.isArray(v)) { for (const c of v) if (isAstNode(c)) out.push(c); }
		else if (isAstNode(v)) out.push(v);
	}
	return out;
};
const nameOf = (n: AstNode | undefined): string => (n === undefined ? "" : String(n.name ?? ""));
const propKeyOf = (node: AstNode): string => {
	const key = node.key as AstNode | undefined;
	if (!key) return "";
	if (key.type === "Identifier") return String(key.name ?? "");
	return key.type === "StringLiteral" ? String(key.value ?? "") : "";
};
const propNameOf = (member: AstNode | undefined): string => {
	if (!member || member.type !== "MemberExpression" || member.computed) return "";
	return nameOf(member.property as AstNode | undefined);
};

const STYLE_CALLS: Record<string, true> = {
	fg: true, bg: true, bold: true, dim: true, italic: true, underline: true, strikethrough: true,
	inverse: true, muted: true, accent: true, success: true, error: true, warning: true, info: true, hint: true,
	showStatus: true, showWarning: true, showError: true, showInfo: true, setStatus: true, output: true,
	notice: true, notify: true, toast: true, print: true, log: true, write: true, render: true, pe: true,
};
const DISPLAY_KEYS: Record<string, true> = {
	label: true, description: true, title: true, displayName: true, placeholder: true, hint: true,
	subtitle: true, helpText: true, emptyText: true, tooltip: true, about: true, notice: true,
	caption: true, detail: true, warning: true, heading: true, message: true, text: true,
	selectorText: true, tips: true, footer: true, header: true,
	action: true,
	// Styled inline spans: `{s:"muted", t:"navigate"}`. `t` carries the rendered
	// text of hint bars and status fragments — the `/` history footer
	// ("↑/↓ navigate · ⏎ select · ⌫ 末尾删除 · Esc cancel") was half English
	// because only the parts spelled as whole literals were seen.
	t: true, doc: true, lead: true, empty: true, contextNote: true, note: true, head: true,
	// Capability/feature summaries reach `omp --help` verbatim; keep this in
	// sync with patch.ts DISPLAY_KEYS or the gap report and the patcher
	// disagree about what is translatable.
	summary: true,
};
const MODEL_FACING_SIBLINGS: Record<string, true> = {
	parameters: true, inputSchema: true, loadMode: true,
	// NOTE: `summary` is intentionally absent. It is a *tool schema* sibling
	// (model-facing docs) in some objects and a *capability summary* shown in
	// `omp --help` in others. Treating it as universally model-facing is what
	// kept 33 capability lines English while every gap report said 0. The
	// capability objects are told apart by their sibling `defaultState`
	// (see classifyCapabilitySummary below); everywhere else `summary` is
	// simply a display key.
};

/** Skip strings that are code, flags, paths, or placeholders rather than prose. */
/**
 * Shapes that are definitely not UI copy.
 *
 * Deliberately narrow. It used to exclude any string containing `=`, `;`, `<`
 * or `>`, on the theory that those belong to code. In practice UI prose cites
 * flags and settings constantly — "no time limit unless --max-time is set",
 * "skipped when a --config overlay would change that frame" — and those
 * descriptions were dropped from the gap list entirely. That is the worst kind
 * of miss: `extract-gaps` reported "0 untranslated", the dictionary looked
 * complete, and the English still reached `--help`.
 *
 * So the test is now about *structure*, not punctuation:
 *   - raw control characters, newlines, tabs
 *   - placeholder syntax ({{x}}, ${x}, %s, %d)
 *   - a URL scheme
 *   - a leading `-`/`/`/`@` (the whole string is a flag or path)
 *   - a single SCREAMING_CONSTANT
 *   - code punctuation that never appears in prose when dense: `=>`, `&&`,
 *     `||`, `!==`, a JSON-ish `{"` or `":[`
 *
 * A lone `=` or `;` inside a sentence is allowed through; the role classifier
 * and the model-facing guards downstream still decide whether it is copy.
 */
const NON_PROSE =
	/[\\\n\t\r]|\{\{|\}\}|\$\{|%\d|%s|:\/\/|=>|&&|\|\||===|!==|^--|^- |^\/|^@|^[A-Z_]{3,}$|\{"|":\[/;
/** Prose test: has a space or looks like a sentence. */
const PROSE_LIKE = /[\s]|^[A-Z][a-z]{3,}[.!?…]?$/;
/**
 * Type signatures, token counts and literal snippets are documentation for
 * developers, not UI copy — a translator can only mangle them.
 *
 * Loosening `NON_PROSE` (so descriptions citing `--flag names` survive) also
 * let these through. They are cheap to filter structurally:
 *   `string | null`, `string > 0`        type expressions
 *   `~500 tokens`, `~12.5K tokens`      unit quantities
 *   `<file path>`                        angle-bracket placeholder
 *   `name=value; name=value; ...`       usage grammar
 *   `{'@scope/pkg': '^1.2.0', ...}`     a literal object/JSON snippet
 */
const NON_COPY = /^(?:~?[\d.]+\s*[KM]?\s*(?:tokens?|cells?|px|ms|s|B|KB|MB)|<[a-z][^>]*>|^[\w"\']+(?:\s*[|>]\s*[\w"'~\[\]]+)+$|\{[\s\S]*\}|[\w.{{}}]+=[^\s]+(?:;\s*[\w."]+=[^\s]+)*(?:\s*\.\.\.)?)$/i;

interface Gap {
	value: string;
	role: string;
	via: string;
	count: number;
	snippet: string;
}

const gaps = new Map<string, Gap>();

const classify = (node: AstNode, parents: AstNode[]): { role: string; via: string } => {
	const parent = parents[parents.length - 1];
	const grand = parents[parents.length - 2];

	if (parent?.type === "ReturnStatement") {
		// Settings rows compute their copy in a getter
		// (`get description(){ return "How long to wait for a prediction; …" }`),
		// so the parent is a ReturnStatement, not an object property. Mirror of
		// patch.ts: a getter named after a display key returns copy by definition.
		for (let i = parents.length - 2; i >= 0 && i >= parents.length - 5; i--) {
			const q = parents[i];
			if (q.type === "ObjectMethod" || q.type === "ClassMethod" || q.type === "ClassPrivateMethod") {
				const k = propKeyOf(q);
				if (k && DISPLAY_KEYS[k]) return { role: "propDisplay", via: `return:get ${k}` };
				break;
			}
			if (q.type === "FunctionDeclaration" || q.type === "FunctionExpression" || q.type === "ArrowFunctionExpression") break;
		}
	}
	if (parent && (parent.type === "ObjectProperty" || parent.type === "ClassProperty" || parent.type === "PropertyDefinition")) {
		const key = propKeyOf(parent);
		if (parent.value === node && !parent.computed && DISPLAY_KEYS[key]) {
			// model-facing guard（CLI 参数定义 `ns.*({description, required})` 属于 --help 文本，放行）
			const enclosing = parents[parents.length - 2];
			if (enclosing?.type === "ObjectExpression") {
				const siblings = (enclosing.properties as AstNode[]).filter(p => isAstNode(p) && p.type === "ObjectProperty");
				const nsCall = grand?.type === "ObjectProperty" &&
					(grand.value as AstNode | undefined)?.type === "CallExpression" &&
					((grand.value as AstNode).callee as AstNode | undefined)?.type === "MemberExpression" &&
					nameOf((((grand.value as AstNode).callee as AstNode).object) as AstNode | undefined) === "ns";
				// 工具定义（`{name, label, description, parameters}`）里的 `label`
				// 是工具调用标题（UI），`description`/`parameters` 才是模型侧；整对象
				// 跳过会让 `label:"Log Experiment"` 永远不进入缺口清单（与 patch.ts
				// 的 prop:toolLabel 分支保持一致）。
				if (!nsCall && key === "label" && siblings.map(propKeyOf).some(n => MODEL_FACING_SIBLINGS[n])) {
					return { role: "propDisplay", via: "toolLabel" };
				}
				if (!nsCall && siblings.map(propKeyOf).some(n => MODEL_FACING_SIBLINGS[n])) return { role: "skip", via: "modelFacing" };
				if (grand?.type === "ObjectProperty" && propKeyOf(grand) === "properties") return { role: "skip", via: "jsonSchema" };
			}
			if (enclosing?.type === "ClassBody") return { role: "skip", via: "toolClass" };
			return { role: parent.type === "ObjectProperty" ? "propDisplay" : "classDisplay", via: key };
		}
	}
	if (parent?.type === "CallExpression" && parent.callee) {
		const callee = parent.callee as AstNode;
		const calleeName = callee.type === "MemberExpression" ? propNameOf(callee) : nameOf(callee);
		if (Array.isArray(parent.arguments) && parent.arguments.includes(node) && STYLE_CALLS[calleeName]) {
			return { role: "styleCall", via: calleeName };
		}
		// Positional setting descriptors — keep in sync with patch.ts. Kept
		// duplicated rather than imported because this tool must stay runnable
		// without patch.ts's module side effects.
		if (parent.callee.type === "Identifier" && Array.isArray(parent.arguments) && parent.arguments.includes(node)) {
			const args = parent.arguments as AstNode[];
			const first = args[0];
			const firstIsId = first?.type === "StringLiteral" &&
				/^[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)+$/.test(String(first.value));
			const idx = args.indexOf(node);
			const text = String(node.value ?? "");
			if (firstIsId && idx >= 1 && idx <= 2 && /\s/.test(text.trim()) && /^[A-Z(]/.test(text.trim())) {
				return { role: "propDisplay", via: `positional:${idx}` };
			}
		}
	}
	return { role: "skip", via: parent?.type ?? "?" };
};

const visit = (node: AstNode, parents: AstNode[]): void => {
	// A string containing both `"` and `'` is emitted by the bundler as a
	// *template literal* with no substitutions
	// (`` `Let lsp diagnostics with file "*" run the project's checkers …` ``).
	// Scanning only StringLiteral made every such settings description invisible:
	// the dictionary never got the text, so the patcher's template path had
	// nothing to resolve and the panel stayed English while this tool reported 0.
	let value: string | undefined;
	if (node.type === "StringLiteral" && typeof node.value === "string") value = node.value;
	else if (node.type === "TemplateLiteral" && Array.isArray(node.quasis) && (node.quasis as AstNode[]).length === 1 &&
		Array.isArray(node.expressions) && (node.expressions as AstNode[]).length === 0) {
		const q = node.quasis[0] as { value?: { cooked?: string; raw?: string } };
		value = String(q.value?.cooked ?? q.value?.raw ?? "");
	}
	if (value !== undefined && typeof node.start === "number") {
		// Control sequences (ANSI styling) are not copy: they must never enter
		// the gap list, or the translator would "translate" escape codes.
		if (dict[value] === undefined && !/[\u001b\x00-\x08\x0e-\x1f]/.test(value) &&
			/[A-Za-z]{2,}/.test(value) && !NON_PROSE.test(value) && !NON_COPY.test(value.trim()) && PROSE_LIKE.test(value) && value.length >= 4) {
			const { role, via } = classify(node, parents);
			if (role !== "skip") {
				const prev = gaps.get(value);
				if (prev) prev.count++;
				else {
					gaps.set(value, {
						value, role, via, count: 1,
						snippet: code.slice(Math.max(0, node.start - 70), Math.min(code.length, node.start + 100)).replace(/\n/g, "↵"),
					});
				}
			}
		}
	}
	for (const child of childrenOf(node)) visit(child, [...parents, node]);
};
visit(ast, []);

const list = [...gaps.values()].sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
const byRole = new Map<string, number>();
for (const g of list) byRole.set(g.role, (byRole.get(g.role) ?? 0) + 1);

console.log(`bundle: ${(code.length / 1e6).toFixed(1)}MB, dict entries: ${Object.keys(dict).length}`);
console.log(`untranslated display strings: ${list.length}`);
console.log("\nby role:");
for (const [r, n] of [...byRole.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)}  ${r}`);

const mode = process.argv[2] ?? "all";
const filtered = mode === "settings" ? list.filter(g => g.role === "propDisplay" || g.role === "classDisplay") : list;

console.log(`\n--- ${filtered.length} strings ---`);
for (const g of filtered) {
	console.log(`${JSON.stringify(g.value)}\t[${g.role}|${g.via}] x${g.count}`);
}

// Machine-readable output for tools/auto-translate.ts: `--json <path>`.
// Includes the snippet so the translator sees the call site, and the role so
// it can skip anything that looks like an identifier.
const jsonIdx = process.argv.indexOf("--json");
if (jsonIdx !== -1 && process.argv[jsonIdx + 1]) {
	const payload = {
		generatedAt: new Date().toISOString(),
		source: CLI_PATH,
		entries: filtered.map(g => ({ key: g.value, role: g.role, via: g.via, count: g.count, snippet: g.snippet })),
	};
	await Bun.write(process.argv[jsonIdx + 1], JSON.stringify(payload, null, 2));
	console.log(`→ ${process.argv[jsonIdx + 1]} (${filtered.length} entries)`);
}

const tsv = filtered.map(g => `${JSON.stringify(g.value)}\t${g.role}\t${g.via}\t${g.count}`).join("\n") + "\n";
await Bun.write(path.join(WORK, "report-gaps.tsv"), tsv);
await Bun.write(path.join(WORK, "report-gaps-detail.txt"),
	filtered.map(g => `\n===== ${JSON.stringify(g.value)}  [${g.role}|${g.via}] x${g.count}\n  …${g.snippet}…`).join("\n"));
console.log(`\n→ report-gaps.tsv / report-gaps-detail.txt`);
