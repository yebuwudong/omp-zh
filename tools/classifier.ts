/**
 * Single source of truth for AST role classification and key-level verdicts.
 *
 * Shared by both `patch.ts` and `tools/extract-gaps.ts` so the patcher and the
 * gap scanner can never drift apart, and so gap extraction computes exact
 * `decideAll` verdicts in a single Oxc pass without spawning `patch.ts probe`.
 */

import {
	type AstNode,
	FORBIDDEN_KEYS,
	dictGet,
	isAstNode,
	nameOf,
	propKeyOf,
	propNameOf,
} from "./fast-ast";
import { looksLikeSql } from "./sql-guard";

// ── role tables ─────────────────────────────────────────────────────────────

export const CMP_OPS: Record<string, true> = {
	"==": true, "===": true, "!=": true, "!==": true, "<": true, ">": true, "<=": true, ">=": true,
};

export const LOGIC_CALLS: Record<string, true> = {
	includes: true, startsWith: true, endsWith: true, indexOf: true, lastIndexOf: true, search: true,
	match: true, matchAll: true, test: true, exec: true, split: true, replace: true, replaceAll: true,
	localeCompare: true, charAt: true, slice: true, substring: true, equals: true, has: true, get: true,
	join: true, concat: true, filter: true, find: true, some: true, every: true, map: true, reduce: true,
};

export const MUTATE_CALLS: Record<string, true> = {
	add: true, push: true, unshift: true, splice: true, set: true, insert: true, append: true, define: true,
};

/**
 * Style helpers whose first argument is a style/color token (`"muted"`,
 * `"accent strong"`, `"dim"`) and whose second argument is rendered text.
 * Treating arg 0 as `dataValue` and arg 1 as `styleCall` unlocks all
 * `theme.style(...)` sites while guaranteeing style names are never translated.
 */
export const TWO_ARG_STYLE_CALLS: Record<string, true> = {
	fg: true,
	bg: true,
	style: true,
};

/**
 * Interactive modal/dialog calls where specific positional arguments are pure UI
 * copy (titles, body messages, placeholders) while later arguments are options
 * objects or severity tokens.
 */
export const DIALOG_CALLS: Record<string, readonly number[]> = {
	showHookConfirm: [0, 1],
	showHookInput: [0, 1],
	showHookEditor: [0],
	showHookNotify: [0],
};

/** Theme color/style tokens accepted as arg 0 of minified 2-arg color wrappers. */
export const THEME_COLOR_TOKENS: Record<string, true> = {
	accent: true, muted: true, dim: true, warning: true, error: true, success: true,
	strong: true, bold: true, text: true, border: true, borderMuted: true,
	toolTitle: true, mdHeading: true, mdLink: true, thinkingText: true, customMessageLabel: true,
};

/**
 * Theme/style helpers whose string arguments are rendered.
 * Minified names are never listed here — only verified upstream helpers.
 */
export const STYLE_CALLS: Record<string, true> = {
	fg: true, bg: true, style: true, bold: true, dim: true, italic: true, underline: true, strikethrough: true,
	inverse: true, muted: true, accent: true, success: true, error: true, warning: true, info: true, hint: true,
	showStatus: true, showWarning: true, showError: true, showInfo: true, setStatus: true, output: true,
	notice: true, notify: true, toast: true, print: true, log: true, write: true, render: true,
	pe: true,
};

/** Calls that consume a string as data (lookup key, comparison basis, persisted value). */
export const DATA_CALLS: Record<string, true> = {
	set: true, get: true, has: true, add: true, define: true, defineProperty: true, getOwnPropertyDescriptor: true,
	getModelRole: true, setSessionName: true, appendModeChange: true,
};

/** Sibling property names marking the enclosing object as model-facing tool/schema docs. */
export const MODEL_FACING_SIBLINGS: Record<string, true> = {
	parameters: true, inputSchema: true, loadMode: true,
};

/** Sibling property names marking the enclosing object as a UI descriptor. */
export const UI_MARKERS: Record<string, true> = {
	tab: true, group: true, currentValue: true, value: true, values: true, options: true,
	category: true, icon: true, handle: true, handleTui: true, aliases: true, acpDescription: true,
};

export const DISPLAY_KEYS: Record<string, true> = {
	label: true, description: true, title: true, displayName: true, placeholder: true, hint: true,
	subtitle: true, helpText: true, emptyText: true, tooltip: true, about: true, notice: true,
	caption: true, detail: true, warning: true, heading: true, message: true, text: true,
	selectorText: true, tips: true, footer: true, header: true,
	action: true,
	t: true,
	doc: true,
	lead: true, empty: true, contextNote: true, note: true, head: true,
	summary: true,
	// Verified pure-UI keys added for 19.5-19.8+:
	missingKeyMessage: true,
	modeDescription: true,
	acpDescription: true,
	progressLabel: true,
	aria: true,
	detectedWhen: true,
};

export const SCHEMA_KEYS: Record<string, true> = {
	inputSchema: true, parameters: true, properties: true, jsonSchema: true, argsSchema: true,
};

/** Properties whose values are identities, lookups, or persisted configuration. */
export const DATA_PROPS: Record<string, true> = {
	default: true, values: true, name: true, id: true, key: true, type: true, kind: true,
	role: true, value: true, choices: true, enum: true, source: true, target: true, mode: true, op: true,
	tag: true, category: true, family: true, command: true, path: true, url: true, env: true, dir: true,
	file: true, action: true, selector: true, variant: true, icon: true, tab: true, scope: true,
};

export const RISKY_TEXT = /[\\\n\t\r]|\{\{|\}\}|\$\{|%\d|%s|:\/\/|[{}=;`]|^#|^--|^- /;

/** Strings verified by hand to be pure display despite living in structural positions. */
export const STRUCTURAL_UI_STRINGS: Record<string, true> = {
	"GitHub Repo": true,
	USAGE: true,
	COMMANDS: true,
	ARGUMENTS: true,
	FLAGS: true,
	EXAMPLES: true,
	"Annotate a diff or text from a file, prompt, latest reply, or session": true,
	NAME: true,
	STATE: true,
	PID: true,
	UPTIME: true,
	RESTARTS: true,
	COMMAND: true,
};

export const SPLIT_SAFE_ROLES: Record<string, true> = {
	propDisplay: true,
	classDisplay: true,
	styleCall: true,
	assignDisplay: true,
	groupKey: true,
	groupArrayElem: true,
};

export const SPLIT_UI_STRINGS: Record<string, true> = {
	"All models": true,
	Kind: true,
	Chat: true,
	General: true,
	Input: true,
	Bash: true,
	Speech: true,
	Stream: true,
	Compaction: true,
	"Rules (TTSR)": true,
	Experimental: true,
	"Startup & Updates": true,
	Power: true,
	Agent: true,
	Git: true,
	Skills: true,
	Memory: true,
	"Auto-Learn": true,
	Mnemopi: true,
	Hindsight: true,
	SharpShooter: true,
	Model: true,
	Context: true,
	Shell: true,
	Tools: true,
	Tasks: true,
	Providers: true,
	Composer: true,
	Thinking: true,
	Prewalk: true,
	Vision: true,
	Todos: true,
	Developer: true,
	Theme: true,
	"Approve and compact context": true,
	"Approve and execute": true,
	"Refine plan": true,
	"Approve a pending tool call": true,
	Debug: true,
	Ask: true,
	Security: true,
	"Speech Generation": true,
	"Web Search": true,
	"AST Grep": true,
	"AST Edit": true,
	"Run the local CDP relay that lets the browser prelude drive your own Chrome tabs": true,
	Find: true,
	Wait: true,
	Config: true,
	"Edit…": true,
	"By parent": true,
	Diagnostics: true,
	File: true,
	" daybreak": true,
	"Cancel job": true,
	Command: true,
	Commit: true,
	Configure: true,
	"Copy answer": true,
	Earlier: true,
	"empty deletes": true,
	Filter: true,
	Flat: true,
	Fork: true,
	"IDA Pro": true,
	Keep: true,
	Kill: true,
	Message: true,
	Path: true,
	Quit: true,
	References: true,
	Refresh: true,
	Remove: true,
	Scope: true,
	"Sign in to your providers": true,
	Stage: true,
	Staged: true,
	Stop: true,
	"Submit Result": true,
	Symbols: true,
	Tiny: true,
	Toggle: true,
	"user turns": true,
	"omp predict": true,
	"Search file contents by regex": true,
	"Synthesize an answer from long-term memory": true,
	Propose: true,
	" in ": true,
	Reject: true,
	// Added after 19.8.6 audit (pure display UI labels that also appear in data/protocol slots):
	Close: true,
	Retry: true,
	Skip: true,
	Show: true,
	New: true,
	Learn: true,
	"System default": true,
	"Open chat": true,
};

// ── role classification ─────────────────────────────────────────────────────

export type Role =
	| "objKey" | "importSrc" | "directive"
	| "logic" | "arrayTok" | "mutate" | "schema" | "dataValue"
	| "groupKey" | "groupArrayElem"
	| "propDisplay" | "styleCall" | "classDisplay" | "assignDisplay"
	| "arrayElem" | "other";

export interface Occurrence {
	start: number;
	end: number;
	role: Role;
	via: string;
	snippet: string;
}

export interface Classified {
	role: Role;
	via: string;
}

export const classifyLiteral = (node: AstNode, parents: readonly AstNode[]): Classified => {
	const parent = parents[parents.length - 1];
	const grand = parents[parents.length - 2];

	if (parent) {
		const isMemberish = parent.type === "ObjectProperty" || parent.type === "ObjectMethod" ||
			parent.type === "ObjectTypeProperty" || parent.type === "ClassProperty" ||
			parent.type === "ClassMethod" || parent.type === "PropertyDefinition";
		if (isMemberish && parent.key === node && !parent.computed) return { role: "objKey", via: parent.type };
		if ((parent.type.startsWith("Import") || parent.type.startsWith("Export")) && parent.source === node) {
			return { role: "importSrc", via: parent.type };
		}
		if (parent.type === "ExpressionStatement" && grand?.type === "Program") return { role: "directive", via: "program" };
		if (parent.type === "ReturnStatement") {
			for (let i = parents.length - 2; i >= 0 && i >= parents.length - 5; i--) {
				const q = parents[i];
				if (q.type === "ObjectMethod" || q.type === "ClassMethod" || q.type === "ClassPrivateMethod") {
					const key = propKeyOf(q);
					if (key && DISPLAY_KEYS[key] === true) return { role: "propDisplay", via: `return:get ${key}` };
					break;
				}
				if (q.type === "FunctionDeclaration" || q.type === "FunctionExpression" || q.type === "ArrowFunctionExpression") break;
			}
		}
		if (parent.type === "SwitchCase" && parent.test === node) return { role: "logic", via: "switch" };
		if (parent.type === "MemberExpression" && !parent.optional && parent.computed && parent.property === node) return { role: "logic", via: "computedMember" };
		if (parent.type === "NewExpression" && nameOf(parent.callee as AstNode | undefined) === "RegExp") return { role: "logic", via: "regexp" };
		if (parent.type === "BinaryExpression" && typeof parent.operator === "string" && CMP_OPS[parent.operator] &&
			(parent.left === node || parent.right === node)) {
			return { role: "logic", via: "cmp:" + parent.operator };
		}
		if (parent.type === "CallExpression" && parent.callee) {
			const callee = parent.callee as AstNode;
			const calleeName = callee.type === "MemberExpression"
				? propNameOf(callee)
				: nameOf(callee);
			const args = Array.isArray(parent.arguments) ? (parent.arguments as AstNode[]) : null;
			const argIdx = args ? args.indexOf(node) : -1;
			const isArg = argIdx !== -1;
			if (isArg && (LOGIC_CALLS[calleeName] || LOGIC_CALLS[nameOf(callee)])) return { role: "logic", via: "call:" + calleeName };
			if (isArg && (MUTATE_CALLS[calleeName] || MUTATE_CALLS[nameOf(callee)])) return { role: "mutate", via: "call:" + calleeName };
			if (isArg && DATA_CALLS[calleeName]) return { role: "dataValue", via: "call:" + calleeName };
			if (isArg && TWO_ARG_STYLE_CALLS[calleeName]) {
				// fg(color, text), bg(color, text), style(styleName, text):
				// arg 0 is always a style/color token; arg 1 is display text.
				if (argIdx === 0) return { role: "dataValue", via: "styleArg0:" + calleeName };
				if (argIdx === 1) return { role: "styleCall", via: "style:" + calleeName };
			} else if (isArg && Object.hasOwn(DIALOG_CALLS, calleeName)) {
				if (DIALOG_CALLS[calleeName].includes(argIdx)) {
					return { role: "styleCall", via: "dialog:" + calleeName };
				}
				return { role: "dataValue", via: "dialogArg:" + calleeName };
			} else if (isArg && STYLE_CALLS[calleeName]) {
				return { role: "styleCall", via: "style:" + calleeName };
			}
			// Positional setting descriptors: `oxt("codexResets.autoRedeem5h", "Label", "Description")`.
			if (isArg && parent.callee.type === "Identifier" && args && args.length >= 2) {
				const first = args[0];
				const firstIsId = first?.type === "StringLiteral" &&
					/^[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)+$/.test(String(first.value));
				if (firstIsId && argIdx >= 1 && argIdx <= 2) {
					const text = String(node.value ?? "");
					const prose = /\s/.test(text.trim()) && /^[A-Z(]/.test(text.trim());
					if (prose) return { role: "propDisplay", via: `positional:${argIdx}` };
				}
			}
		}
	}

	// schema subtree (model-facing tool docs) and describe() strings
	for (let i = parents.length - 1; i >= 0 && i >= parents.length - 9; i--) {
		const p = parents[i];
		if (!p) break;
		if (p.type === "ObjectProperty" && !p.computed && SCHEMA_KEYS[propKeyOf(p)]) return { role: "schema", via: "schema:" + propKeyOf(p) };
		if (p.type === "CallExpression" && Array.isArray(p.arguments) && p.arguments.includes(node)) {
			const c = p.callee as AstNode | undefined;
			if (c?.type === "MemberExpression" && propNameOf(c) === "describe") return { role: "schema", via: "describe" };
		}
	}

	// identity / persisted-configuration positions: never translate
	if (parent) {
		const isDataProp = (parent.type === "ObjectProperty" || parent.type === "ClassProperty" ||
			parent.type === "PropertyDefinition") && parent.value === node && !parent.computed &&
			DATA_PROPS[propKeyOf(parent)];
		if (isDataProp && propKeyOf(parent) === "action" && parent.value === node) {
			const text = String(node.value ?? "");
			const proseShaped = /\s/.test(text.trim()) && /^[A-Z]/.test(text.trim()) &&
				!/^[a-z]+(?:[._-][a-z]+)*$/.test(text.trim());
			if (proseShaped) return { role: "propDisplay", via: "prop:action" };
		}
		if (isDataProp) return { role: "dataValue", via: "data:" + propKeyOf(parent) };
		if (parent.type === "ArrayExpression" && grand) {
			const isDataArray = (grand.type === "ObjectProperty" || grand.type === "ClassProperty") &&
				grand.value === parent && !grand.computed && DATA_PROPS[propKeyOf(grand)];
			if (isDataArray) return { role: "dataValue", via: "dataArray:" + propKeyOf(grand) };
		}
		if (parent.type === "VariableDeclarator" && parent.init === node) {
			const idName = nameOf(parent.id as AstNode | undefined);
			if (/^[A-Z][A-Z0-9_]*$/.test(idName)) return { role: "dataValue", via: "const:" + idName };
		}
	}

	if (parent) {
		const isValueProp = (parent.type === "ObjectProperty" || parent.type === "ClassProperty" ||
			parent.type === "PropertyDefinition") && parent.value === node && !parent.computed;
		const key = isValueProp ? propKeyOf(parent) : "";
		// Provider login/API-key instructions (`{url: "...", instructions: "Copy your API key..."}`).
		// Distinguished from LLM judge rubrics (`{instructions, criteria}` or bare `{instructions}`)
		// by requiring the sibling `url` property.
		if (isValueProp && key === "instructions") {
			const enclosing = parents[parents.length - 2];
			if (enclosing?.type === "ObjectExpression") {
				const siblings = (enclosing.properties as AstNode[]).filter(p => isAstNode(p) && p.type === "ObjectProperty");
				const names = siblings.map(propKeyOf);
				if (names.includes("url") && !names.includes("criteria") && !names.some(n => MODEL_FACING_SIBLINGS[n])) {
					return { role: "propDisplay", via: "prop:loginInstructions" };
				}
			}
			return { role: "schema", via: "promptInstructions" };
		}
		if (isValueProp && DISPLAY_KEYS[key]) {
			const enclosing = parents[parents.length - 2];
			if (enclosing?.type === "ObjectExpression") {
				const siblings = (enclosing.properties as AstNode[]).filter(p => isAstNode(p) && p.type === "ObjectProperty");
				const names = siblings.map(propKeyOf);
				if (key === "label" && names.some(n => MODEL_FACING_SIBLINGS[n])) {
					return { role: "propDisplay", via: "prop:toolLabel" };
				}
				const nsCall = grand?.type === "ObjectProperty" &&
					(grand.value as AstNode | undefined)?.type === "CallExpression" &&
					((grand.value as AstNode).callee as AstNode | undefined)?.type === "MemberExpression" &&
					nameOf((((grand.value as AstNode).callee as AstNode).object) as AstNode | undefined) === "ns";
				if (!nsCall && names.some(n => MODEL_FACING_SIBLINGS[n])) return { role: "schema", via: "modelFacing" };
				if (grand?.type === "ObjectProperty" && propKeyOf(grand) === "properties") return { role: "schema", via: "jsonSchema" };
			}
			if (enclosing?.type === "ClassBody") return { role: "schema", via: "toolClass" };
			const role: Role = parent.type === "ObjectProperty" ? "propDisplay" : "classDisplay";
			return { role, via: (role === "propDisplay" ? "prop:" : "class:") + key };
		}
		if (parent.type === "AssignmentExpression" && parent.right === node) {
			const left = parent.left as AstNode | undefined;
			if (left?.type === "MemberExpression" && !left.computed && DISPLAY_KEYS[propNameOf(left)]) {
				return { role: "assignDisplay", via: "assign:" + propNameOf(left) };
			}
		}
		if (parent.type === "ArrayExpression") {
			if (isUiJoinArray(parent, parents, parents.length - 1)) {
				return { role: "styleCall", via: "joinArray:ui" };
			}
			// Nested spread array inside a UI join array: `[..., ...(cond ? ["  /marketplace ..."] : [])].join("\n")`
			if (grand?.type === "ConditionalExpression") {
				const gg = parents[parents.length - 3];
				const ggg = parents[parents.length - 4];
				if (gg?.type === "SpreadElement" && ggg?.type === "ArrayExpression" &&
					isUiJoinArray(ggg, parents, parents.length - 4)) {
					return { role: "styleCall", via: "joinArray:ui" };
				}
			}
			const elems = (parent.elements as (AstNode | null)[]).filter((e): e is AstNode => e !== null && isAstNode(e));
			if (elems.length >= 2 && elems.every(e => e.type === "StringLiteral")) {
				const shortTokens = elems.filter(e => typeof e.value === "string" &&
					(e.value as string).length <= 14 && !/\s/.test(e.value as string)).length;
				if (shortTokens / elems.length >= 0.7) return { role: "arrayTok", via: `arrayTok[${elems.length}]` };
				return { role: "arrayElem", via: `array[${elems.length}]` };
			}
			return { role: "arrayElem", via: `arrayMixed[${elems.length}]` };
		}
		if (parent.type === "ConditionalExpression" && grand?.type === "ArrayExpression" &&
			(parent.consequent === node || parent.alternate === node)) {
			if (isUiJoinArray(grand, parents, parents.length - 2)) {
				return { role: "styleCall", via: "joinArray:ui" };
			}
		}
	}
	return { role: "other", via: parent?.type ?? "?" };
};

const NON_UI_JOIN_LINE =
	/^(?:import |export |from |def |class |function |\(function |"use strict"|Traceback|  File "|<fieldset>|<legend>|## |# [A-Z][a-z]+(?: Repository| Status| Security)|[+-]\t|[+-]\d+[:│]|\[Screenshot| M | \?\? )|\bverifySessionCookie\b|\btodo failed, so todo progress\b/;

/**
 * True when `arr` is a `[...].join("\n")` array that constructs a user-facing
 * slash-command help panel or command report (e.g. `/mcp`, `/ssh`, `/todo`,
 * `/marketplace`, `/skills`, OAuth banner, Secrets/Usage reports), and NOT a
 * code snippet, diff fixture, or model-facing prompt.
 */
const isUiJoinArray = (arr: AstNode, parents: readonly AstNode[], arrIdx: number): boolean => {
	const arrParent = parents[arrIdx - 1];
	const arrGrand = parents[arrIdx - 2];
	if (!arrParent || arrParent.type !== "MemberExpression" || arrParent.computed ||
		arrParent.object !== arr || propNameOf(arrParent) !== "join") {
		return false;
	}
	if (!arrGrand || arrGrand.type !== "CallExpression" || arrGrand.callee !== arrParent) return false;
	const joinArg = (arrGrand.arguments as AstNode[] | undefined)?.[0];
	const isNewlineJoin =
		(joinArg?.type === "StringLiteral" && joinArg.value === "\n") ||
		(joinArg?.type === "TemplateLiteral" && ((joinArg.expressions as AstNode[] | undefined)?.length ?? 0) === 0 &&
			((joinArg.quasis as { value?: { cooked?: string; raw?: string } }[] | undefined)?.[0]?.value?.cooked === "\n" ||
			 (joinArg.quasis as { value?: { cooked?: string; raw?: string } }[] | undefined)?.[0]?.value?.raw === "\n"));
	if (!isNewlineJoin) return false;

	const elems = (arr.elements as (AstNode | null)[] | undefined) ?? [];
	const strings: string[] = [];
	let hasStyleCall = false;
	for (const el of elems) {
		if (!el || !isAstNode(el)) continue;
		if (el.type === "StringLiteral" && typeof el.value === "string") {
			strings.push(el.value);
		} else if (el.type === "ConditionalExpression") {
			for (const br of [el.consequent as AstNode | undefined, el.alternate as AstNode | undefined]) {
				if (br?.type === "StringLiteral" && typeof br.value === "string") strings.push(br.value);
			}
		} else if (el.type === "CallExpression") {
			const c = el.callee as AstNode | undefined;
			const cn = c?.type === "MemberExpression" ? propNameOf(c) : nameOf(c);
			if (TWO_ARG_STYLE_CALLS[cn] || STYLE_CALLS[cn]) hasStyleCall = true;
			else if (c?.type === "Identifier" && Array.isArray(el.arguments) && (el.arguments as AstNode[]).length === 2) {
				const a0 = (el.arguments as AstNode[])[0];
				if (a0?.type === "StringLiteral" && THEME_COLOR_TOKENS[String(a0.value)]) hasStyleCall = true;
			}
		}
	}
	if (strings.length < 2) return false;
	for (const s of strings) {
		if (NON_UI_JOIN_LINE.test(s)) return false;
	}
	let slashHelpLines = 0;
	let hasUiHeading = false;
	for (const s of strings) {
		if (/^  \/[a-z][\w-]*\b/.test(s)) slashHelpLines++;
		if (/^━━━ .+ ━━━$/.test(s) || /^(?:Saved secrets:|Saved rate-limit resets:|Terminal State)$/.test(s)) {
			hasUiHeading = true;
		}
	}
	if (slashHelpLines >= 2 || hasUiHeading || hasStyleCall) return true;
	return false;
};

/**
 * Collect minified 2-arg theme-color wrapper functions (e.g. `Zo=(e,t)=>$e().fg(e,t)`
 * or `function kHo(e,t){return R(...,R(cSe,{color:e,text:t}))}`) and promote their
 * call-site arguments after the AST walk finishes (independent of hoisting order).
 */
export const styleWrapperCollector = () => {
	const wrapperNames = new Set<string>();
	const calls: { name: string; arg0Start: number; arg1Start: number }[] = [];

	const hasColorTextObject = (node: unknown, p0: string, p1: string, depth = 0): boolean => {
		if (!node || typeof node !== "object" || depth > 8) return false;
		const n = node as AstNode;
		if (n.type === "ObjectExpression" && Array.isArray(n.properties)) {
			let hasColor = false;
			let hasText = false;
			for (const prop of n.properties as AstNode[]) {
				if (!prop || !isAstNode(prop)) continue;
				const k = propKeyOf(prop);
				const v = prop.value as AstNode | undefined;
				if (k === "color" && v?.type === "Identifier" && v.name === p0) hasColor = true;
				if (k === "text" && v?.type === "Identifier" && v.name === p1) hasText = true;
			}
			if (hasColor && hasText) return true;
		}
		for (const k of Object.keys(n)) {
			if (k === "start" || k === "end" || k === "loc" || k === "type") continue;
			const v = n[k];
			if (Array.isArray(v)) {
				for (const item of v) if (hasColorTextObject(item, p0, p1, depth + 1)) return true;
			} else if (v && typeof v === "object") {
				if (hasColorTextObject(v, p0, p1, depth + 1)) return true;
			}
		}
		return false;
	};

	const isWrapperFn = (fn: AstNode | undefined): boolean => {
		if (!fn) return false;
		if (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression" && fn.type !== "FunctionDeclaration") {
			return false;
		}
		const params = fn.params as AstNode[] | undefined;
		if (!params || params.length !== 2) return false;
		if (params[0]?.type !== "Identifier" || params[1]?.type !== "Identifier") return false;
		const p0 = String(params[0].name);
		const p1 = String(params[1].name);
		const body = fn.body as AstNode | undefined;
		if (!body) return false;
		// Pattern 1: `(e, t) => <expr>.fg(e, t)` / `.bg(e, t)` / `.style(e, t)`
		if (body.type === "CallExpression" && body.callee && Array.isArray(body.arguments)) {
			const c = body.callee as AstNode;
			const args = body.arguments as AstNode[];
			if (c.type === "MemberExpression" && TWO_ARG_STYLE_CALLS[propNameOf(c)] &&
				args.length === 2 &&
				args[0]?.type === "Identifier" && args[0].name === p0 &&
				args[1]?.type === "Identifier" && args[1].name === p1) {
				return true;
			}
		}
		// Pattern 2: `function f(e, t) { return ... { color: e, text: t } ... }`
		if (body.type === "BlockStatement" && hasColorTextObject(body, p0, p1)) {
			return true;
		}
		return false;
	};

	const visitDecl = (node: AstNode): void => {
		if (node.type === "VariableDeclarator" && (node.id as AstNode | undefined)?.type === "Identifier") {
			if (isWrapperFn(node.init as AstNode | undefined)) {
				wrapperNames.add(String((node.id as AstNode).name));
			}
		} else if (node.type === "FunctionDeclaration" && (node.id as AstNode | undefined)?.type === "Identifier") {
			if (isWrapperFn(node)) {
				wrapperNames.add(String((node.id as AstNode).name));
			}
		}
	};

	const visitCall = (node: AstNode): void => {
		if (node.type !== "CallExpression" || !Array.isArray(node.arguments)) return;
		const callee = node.callee as AstNode | undefined;
		const args = node.arguments as AstNode[];
		if (callee?.type !== "Identifier" || args.length !== 2) return;
		const a0 = args[0];
		const a1 = args[1];
		if (a0?.type === "StringLiteral" && THEME_COLOR_TOKENS[String(a0.value)] &&
			typeof a0.start === "number" && typeof a1?.start === "number") {
			calls.push({ name: String(callee.name), arg0Start: a0.start, arg1Start: a1.start });
		}
	};

	const promote = (occurrences: Map<string, Occurrence[]>): void => {
		if (wrapperNames.size === 0 || calls.length === 0) return;
		const arg0Map = new Map<number, string>();
		const arg1Map = new Map<number, string>();
		for (const c of calls) {
			if (!wrapperNames.has(c.name)) continue;
			arg0Map.set(c.arg0Start, c.name);
			arg1Map.set(c.arg1Start, c.name);
		}
		if (arg0Map.size === 0 && arg1Map.size === 0) return;
		for (const occs of occurrences.values()) {
			for (const o of occs) {
				const w0 = arg0Map.get(o.start);
				if (w0) { o.role = "dataValue"; o.via = `styleWrapperArg0:${w0}`; continue; }
				const w1 = arg1Map.get(o.start);
				if (w1) { o.role = "styleCall"; o.via = `styleWrapper:${w1}`; }
			}
		}
	};

	return { visitDecl, visitCall, promote, wrapperNames };
};

// ── structural group collector & display template predicate ─────────────────

export const groupCollector = () => {
	const propStarts = new Set<number>();
	const arrayStarts = new Set<number>();

	const isTabGroups = (node: AstNode): boolean => {
		if (node.type !== "ObjectExpression") return false;
		const props = (node.properties as AstNode[]).filter(p => isAstNode(p) && p.type === "ObjectProperty");
		if (props.length < 6) return false;
		let arraysOfStrings = 0;
		for (const p of props) {
			const v = p.value as AstNode | undefined;
			if (v?.type !== "ArrayExpression") continue;
			const elems = (v.elements as (AstNode | null)[]).filter((e): e is AstNode => !!e && isAstNode(e));
			if (elems.length >= 2 && elems.every(e => e.type === "StringLiteral")) arraysOfStrings++;
		}
		return arraysOfStrings >= 6;
	};

	const visit = (node: AstNode): void => {
		if (node.type === "ObjectProperty") {
			const key = propKeyOf(node);
			if (key === "group") {
				const v = node.value as AstNode | undefined;
				if (v?.type === "StringLiteral" && typeof v.start === "number") propStarts.add(v.start);
			}
		}
		const candidate = node.type === "ObjectProperty"
			? node.value as AstNode | undefined
			: node.type === "VariableDeclarator" || node.type === "AssignmentExpression"
				? (node.init ?? node.right) as AstNode | undefined
				: node.type === "CallExpression" && Array.isArray(node.arguments) && node.arguments.length === 1
					? node.arguments[0] as AstNode | undefined
					: undefined;
		if (candidate && isTabGroups(candidate)) {
			for (const p of (candidate.properties as AstNode[])) {
				if (!isAstNode(p) || p.type !== "ObjectProperty") continue;
				const arr = p.value as AstNode | undefined;
				if (arr?.type !== "ArrayExpression") continue;
				for (const e of (arr.elements as (AstNode | null)[])) {
					if (e && isAstNode(e) && e.type === "StringLiteral" && typeof e.start === "number") arrayStarts.add(e.start);
				}
			}
		}
	};
	return { visit, propStarts, arrayStarts };
};

export const isDisplayTemplate = (node: AstNode, parents: readonly AstNode[]): boolean => {
	const parent = parents[parents.length - 1];
	if (!parent) return false;
	const keyIsDisplay = (n: AstNode | undefined): boolean => {
		if (!n) return false;
		if (n.type !== "ObjectProperty" && n.type !== "ClassProperty" &&
			n.type !== "ObjectMethod" && n.type !== "ClassMethod" &&
			n.type !== "PropertyDefinition" && n.type !== "ClassPrivateMethod") return false;
		const key = propKeyOf(n);
		return Boolean(key) && DISPLAY_KEYS[key] === true;
	};
	if (parent.value === node && keyIsDisplay(parent)) return true;
	// Subcommand `static examples = [\`# comment\n  ${bin} ...\`, ...]`
	if (parent.type === "ArrayExpression") {
		const grand = parents[parents.length - 2];
		if (grand && (grand.type === "ClassProperty" || grand.type === "ObjectProperty" || grand.type === "PropertyDefinition") &&
			propKeyOf(grand) === "examples") {
			return true;
		}
	}
	// Direct argument of a verified style / status / toast rendering call.
	if (parent.type === "CallExpression" && parent.callee && Array.isArray(parent.arguments)) {
		const args = parent.arguments as AstNode[];
		const idx = args.indexOf(node);
		if (idx !== -1) {
			const callee = parent.callee as AstNode;
			const calleeName = callee.type === "MemberExpression" ? propNameOf(callee) : nameOf(callee);
			if (TWO_ARG_STYLE_CALLS[calleeName]) return idx === 1;
			if (Object.hasOwn(DIALOG_CALLS, calleeName)) return DIALOG_CALLS[calleeName].includes(idx);
			if (STYLE_CALLS[calleeName]) return true;
			// Minified 2-arg theme wrapper call with verified theme color token as arg 0.
			if (callee.type === "Identifier" && args.length === 2 && idx === 1 &&
				args[0]?.type === "StringLiteral" && THEME_COLOR_TOKENS[String(args[0].value)]) {
				return true;
			}
		}
	}
	// Getter / method body returning a display template.
	for (let i = parents.length - 1; i >= Math.max(0, parents.length - 4); i--) {
		const q = parents[i];
		if (q.type === "ObjectMethod" || q.type === "ClassMethod" ||
			q.type === "ClassPrivateMethod" || q.type === "PropertyDefinition") {
			return keyIsDisplay(q);
		}
		if (q.type === "ObjectProperty" || q.type === "ClassProperty") break;
	}
	return false;
};

// ── decision ────────────────────────────────────────────────────────────────

export const DIRECT_ROLES: Record<string, true> = {
	propDisplay: true, styleCall: true, classDisplay: true, assignDisplay: true,
};

export const TRANSLATABLE_ROLES: Record<string, true> = {
	...DIRECT_ROLES, arrayElem: true, other: true, groupKey: true, groupArrayElem: true,
};

export const BANNING_ROLES: Record<string, true> = {
	logic: true, arrayTok: true, mutate: true, dataValue: true, objKey: true, schema: true,
};

export interface KeyVerdict {
	key: string;
	zh: string;
	reason: string;
	translate: Occurrence[];
	skipped: Occurrence[];
}

export const decideAll = (occurrences: Map<string, Occurrence[]>, dict: Record<string, string>): KeyVerdict[] => {
	const verdicts: KeyVerdict[] = [];
	const PROSE = /[\s]|[.!?…。！？]$/;
	for (const [key, occs] of occurrences) {
		const zh = dictGet(dict, key) ?? key;
		if (Object.hasOwn(STRUCTURAL_UI_STRINGS, key) && !FORBIDDEN_KEYS.has(key)) {
			const translatable = occs.filter(o => o.role !== "objKey" && o.role !== "importSrc" && o.role !== "directive");
			verdicts.push({ key, zh, reason: "structural-ui:allowlisted", translate: translatable, skipped: occs.filter(o => !translatable.includes(o)) });
			continue;
		}
		if (Object.hasOwn(SPLIT_UI_STRINGS, key) && !FORBIDDEN_KEYS.has(key)) {
			const translatable = occs.filter(o => SPLIT_SAFE_ROLES[o.role]);
			if (translatable.length > 0) {
				verdicts.push({
					key, zh,
					reason: "split-ui:allowlisted",
					translate: translatable,
					skipped: occs.filter(o => !translatable.includes(o)),
				});
				continue;
			}
		}
		const ban = occs.find(o => BANNING_ROLES[o.role]);
		if (ban) {
			verdicts.push({ key, zh, reason: `banned:${ban.role}:${ban.via}`, translate: [], skipped: occs });
			continue;
		}
		if (looksLikeSql(key)) {
			verdicts.push({ key, zh, reason: "banned:sql", translate: [], skipped: occs });
			continue;
		}
		const phrase = /\s/.test(key);
		const riskyText = RISKY_TEXT.test(key);
		const lowerToken = !phrase && key === key.toLowerCase() && /^[a-z][a-z0-9]*$/.test(key);
		if (lowerToken) {
			const isLabelOnly = occs.every(o => o.role === "propDisplay" || o.role === "classDisplay" || o.role === "styleCall");
			if (!isLabelOnly) {
				verdicts.push({ key, zh, reason: "banned:lowercase-token", translate: [], skipped: occs });
				continue;
			}
			verdicts.push({ key, zh, reason: "lowercase-label", translate: occs, skipped: [] });
			continue;
		}
		const proseish = PROSE.test(key);
		const disallowed: Occurrence[] = [];
		const accepted: Occurrence[] = [];
		for (const o of occs) {
			if (riskyText && !DIRECT_ROLES[o.role]) { disallowed.push(o); continue; }
			if (DIRECT_ROLES[o.role] || o.role === "groupKey" || o.role === "groupArrayElem") { accepted.push(o); continue; }
			if (o.role === "other" && proseish && (key.length >= 12 || o.via === "ReturnStatement")) { accepted.push(o); continue; }
			if (o.role === "propDisplay" && o.via === "prop:head") { accepted.push(o); continue; }
			if (o.role === "arrayElem" && proseish) { accepted.push(o); continue; }
			disallowed.push(o);
		}
		if (disallowed.length > 0) {
			verdicts.push({
				key, zh,
				reason: `stray(${disallowed[0].role}:${disallowed[0].via})`,
				translate: [], skipped: occs,
			});
			continue;
		}
		verdicts.push({ key, zh, reason: phrase ? "phrase" : "single-word:direct", translate: accepted, skipped: [] });
	}
	return verdicts;
};
