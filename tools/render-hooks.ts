/**
 * Version-agnostic renderer hooks.
 *
 * UI copy is translated at the TUI render boundary instead of at hundreds of
 * call sites. Three small semantic invariants are discovered structurally —
 * never by minified identifier name:
 *
 *   1. the theme class exposing `fg` + `style` + `bg` + `fgSgr` methods
 *      (their text arguments are translated before ANSI styling / layout);
 *   2. loops that serialize `{s, t}` spans into text
 *      (`for (let r of t) n += r.s ? theme.style(r.s, r.t) : r.t`);
 *   3. the renderer dispatch function `fn(node) => roleRenderer ?? kindRenderer`
 *      whose kind-registry map is the one populated by the `Br(kind, fn)`
 *      setter. Its returned function is wrapped with content-kind suppression
 *      and display-prop translation.
 *
 * Every hook is a tiny local rewrite (method prologue, member wrap, dispatch
 * call wrap), so offsets never collide with literal/anchor patches.
 */

import { keysForNode, normalizeNode, type AstNode } from "./fast-ast";

export const FN_UI = "__omp_i18n_ui";
export const FN_RENDER = "__omp_i18n_ur";
export const UI_DEPTH_VAR = "__omp_i18n_us";
export const UI_WRAP_CACHE_VAR = "__omp_i18n_uw";
export const UI_CACHE_VAR = "__omp_i18n_ucache";
export const UI_CONTENT_VAR = "__omp_i18n_uc";
export const UI_PROPS_VAR = "__omp_i18n_uk";
export const UI_TPL_VAR = "__omp_i18n_ut";

/** Element kinds whose rendered body is user/model/file/tool data, never UI chrome. */
export const CONTENT_KINDS = [
	"md", "code", "diff", "json", "doc", "web", "ansi", "image",
	"editor", "input", "chart", "tool",
] as const;

/** Props that carry rendered UI copy (never identity/data fields). */
export const DISPLAY_PROPS = [
	"label", "title", "head", "spans", "description", "hint", "subtitle", "placeholder",
	"emptyText", "tooltip", "about", "notice", "caption", "detail", "warning",
	"heading", "message", "text", "selectorText", "helpText", "tips", "footer",
	"header", "lead", "empty", "contextNote", "note", "summary", "aria",
	"displayName", "progressLabel", "missingKeyMessage", "modeDescription",
	"acpDescription", "action",
] as const;

export interface RenderHookOp {
	name: string;
	start: number;
	end: number;
	replace: string;
	marker: string;
}

const keyName = (node: AstNode | undefined): string => {
	if (!node) return "";
	const key = node.key as AstNode | undefined;
	if (!key) return "";
	if (key.type === "Identifier" || key.type === "PrivateIdentifier") return String(key.name ?? "");
	if (key.type === "StringLiteral") return String(key.value ?? "");
	if (key.type === "Literal") return String(key.value ?? "");
	return "";
};

const propName = (node: AstNode): string => {
	if (node.type !== "MemberExpression") return "";
	if (node.computed) {
		const p = node.property as AstNode | undefined;
		if (p?.type === "StringLiteral") return String(p.value ?? "");
		return "";
	}
	const p = node.property as AstNode | undefined;
	return p?.type === "Identifier" ? String(p.name ?? "") : "";
};

const isIdent = (node: AstNode | undefined, name?: string): boolean =>
	node?.type === "Identifier" && (name === undefined || node.name === name);

/** Walk the normalized AST, normalizing descendants in place. */
const walk = (
	root: AstNode,
	enter: (node: AstNode, parents: readonly AstNode[]) => void,
): void => {
	const parents: AstNode[] = [];
	const visit = (node: AstNode): void => {
		normalizeNode(node);
		enter(node, parents);
		const keys = keysForNode(node.type);
		parents.push(node);
		for (const key of keys) {
			const value = node[key];
			if (Array.isArray(value)) {
				for (const child of value) {
					if (child && typeof child === "object" && typeof (child as AstNode).type === "string") visit(child as AstNode);
				}
			} else if (value && typeof value === "object" && typeof (value as AstNode).type === "string") {
				visit(value as AstNode);
			}
		}
		parents.pop();
	};
	visit(root);
};

/**
 * Plan all renderer hooks for `code`. Returns concrete replacement operations
 * and a short human-readable summary for logs / manifest diagnostics.
 */
export const planRenderHooks = (
	code: string,
	ast: AstNode,
): { ops: RenderHookOp[]; summary: { themeMethods: string[]; spanLoops: number; spanWraps: number; spanReturns: number; dispatch?: string } } => {
	const ops: RenderHookOp[] = [];
	const seenOps = new Set<string>();
	const addOp = (op: RenderHookOp): void => {
		const key = `${op.start}:${op.end}:${op.replace}`;
		if (seenOps.has(key)) return;
		seenOps.add(key);
		ops.push(op);
	};

	const themeMethods: string[] = [];
	const spanLoops: { node: AstNode; variable: string }[] = [];
	const functions: AstNode[] = [];
	let spanWraps = 0;
	let spanReturns = 0;

	const loopVariable = (left: AstNode | undefined): string => {
		if (!left) return "";
		if (left.type === "Identifier") return String(left.name ?? "");
		if (left.type === "VariableDeclaration") {
			const decl = (left.declarations as AstNode[] | undefined)?.[0];
			const id = decl?.id as AstNode | undefined;
			if (id?.type === "Identifier") return String(id.name ?? "");
		}
		return "";
	};

	walk(ast, node => {
		if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
			const body = node.body as AstNode | undefined;
			const members = Array.isArray(body?.body) ? body!.body as AstNode[] : [];
			const methods = members.filter(m => m.type === "ClassMethod" || m.type === "ClassPrivateMethod");
			const names = new Set(methods.map(m => keyName(m)));
			if (names.has("fg") && names.has("style") && names.has("bg") && names.has("fgSgr")) {
				for (const method of methods) {
					const name = keyName(method);
					if (!["fg", "fgResolved", "bg", "bgFill", "palette", "style"].includes(name)) continue;
					const params = method.params as AstNode[] | undefined;
					const bodyNode = method.body as AstNode | undefined;
					const textParam = params?.[1];
					if (!isIdent(textParam) || bodyNode?.type !== "BlockStatement" || typeof bodyNode.start !== "number") continue;
					if (code[bodyNode.start] !== "{") continue;
					const param = String((textParam as AstNode).name ?? "");
					const insert = `{${param}=${FN_UI}(${param});`;
					addOp({
						name: `theme.${name}`,
						start: bodyNode.start,
						end: bodyNode.start + 1,
						replace: insert,
						marker: insert,
					});
					themeMethods.push(name);
				}
			}
		}
		if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression") {
			functions.push(node);
		}
		if (node.type === "ForOfStatement" && typeof node.start === "number" && typeof node.end === "number") {
			const src = code.slice(node.start, node.end);
			if (src.length < 400 && /\.style\(/.test(src) && /\.s\b/.test(src) && /\.t\b/.test(src)) {
				const variable = loopVariable(node.left as AstNode | undefined);
				if (variable) spanLoops.push({ node, variable });
			}
		}
	});

	// Span serializer loops: wrap `<loopVar>.t` value reads in the runtime
	// translator. Content renderer loops are guarded at paint time, so this is
	// safe even though md/code/diff use the same span shape.
	for (const { node, variable } of spanLoops) {
		const visitLoop = (current: AstNode, parent: AstNode | undefined): void => {
			if (current.type === "MemberExpression" && !current.computed &&
				propName(current) === "t" && isIdent(current.object as AstNode | undefined, variable) &&
				typeof current.start === "number" && typeof current.end === "number") {
				let skip = false;
				if (parent?.type === "MemberExpression" && parent.object === current) skip = true; // r.t.replace(...)
				if (parent?.type === "AssignmentExpression" && parent.left === current) skip = true;
				if (parent?.type === "UpdateExpression" && parent.argument === current) skip = true;
				if (!skip) {
					const original = code.slice(current.start, current.end);
					const replacement = `${FN_UI}(${original})`;
					addOp({
						name: "span.text",
						start: current.start,
						end: current.end,
						replace: replacement,
						marker: replacement,
					});
					spanWraps++;
				}
			}
			for (const key of keysForNode(current.type)) {
				const value = current[key];
				if (Array.isArray(value)) {
					for (const child of value) {
						if (child && typeof child === "object" && typeof (child as AstNode).type === "string") visitLoop(child as AstNode, current);
					}
				} else if (value && typeof value === "object" && typeof (value as AstNode).type === "string") {
					visitLoop(value as AstNode, current);
				}
			}
		};
		visitLoop(node, undefined);
	}

	// Serializer functions: translate direct returns of the `spans` parameter
	// when it is a plain string (`if (typeof t === "string") return t`,
	// `return n ? theme.style(n, t) : t`). Styled branches are already covered
	// by the theme hook; direct identifier branches must be wrapped here.
	const spanFnRanges = new Set<string>();
	for (const { node } of spanLoops) {
		let fn: AstNode | undefined;
		// Find the closest enclosing function by walking? We collected loops
		// without parents; locate a function whose range contains the loop.
		let best: AstNode | undefined;
		let bestSize = Infinity;
		for (const candidate of functions) {
			if (typeof candidate.start !== "number" || typeof candidate.end !== "number") continue;
			if (candidate.start <= (node.start ?? -1) && candidate.end >= (node.end ?? -1)) {
				const size = candidate.end - candidate.start;
				if (size < bestSize) { best = candidate; bestSize = size; }
			}
		}
		fn = best;
		if (!fn || typeof fn.start !== "number" || typeof fn.end !== "number") continue;
		const rangeKey = `${fn.start}:${fn.end}`;
		if (spanFnRanges.has(rangeKey)) continue;
		spanFnRanges.add(rangeKey);
		const params = fn.params as AstNode[] | undefined;
		const spanParam = params?.[1];
		if (!isIdent(spanParam) || typeof fn.start !== "number" || typeof fn.end !== "number") continue;
		const spanName = String((spanParam as AstNode).name ?? "");
		const visitReturn = (current: AstNode, parent: AstNode | undefined): void => {
			if (current.type === "ReturnStatement") {
				const arg = current.argument as AstNode | undefined;
				const wrapDirect = (expr: AstNode | undefined): void => {
					if (!expr) return;
					if (isIdent(expr, spanName) && typeof expr.start === "number" && typeof expr.end === "number") {
						const original = code.slice(expr.start, expr.end);
						const replacement = `${FN_UI}(${original})`;
						addOp({
							name: "span.plain-string",
							start: expr.start,
							end: expr.end,
							replace: replacement,
							marker: replacement,
						});
						spanReturns++;
						return;
					}
					if (expr.type === "ConditionalExpression") {
						wrapDirect(expr.consequent as AstNode | undefined);
						wrapDirect(expr.alternate as AstNode | undefined);
					}
				};
				wrapDirect(arg);
			}
			for (const key of keysForNode(current.type)) {
				const value = current[key];
				if (Array.isArray(value)) {
					for (const child of value) {
						if (child && typeof child === "object" && typeof (child as AstNode).type === "string") visitReturn(child as AstNode, current);
					}
				} else if (value && typeof value === "object" && typeof (value as AstNode).type === "string") {
					visitReturn(value as AstNode, current);
				}
			}
		};
		visitReturn(fn, undefined);
	}

	// Identify the element renderer registry setter:
	//   function Br(kind, fn) { Registry.set(kind, fn) }
	// and distinguish it from unrelated map setters by the kinds it receives:
	// the real registry is called with the core TUI element kinds.
	const setterCandidates: { node: AstNode; name: string; mapVar: string }[] = [];
	for (const fn of functions) {
		if (fn.type !== "FunctionDeclaration") continue;
		const id = fn.id as AstNode | undefined;
		const params = fn.params as AstNode[] | undefined;
		const body = fn.body as AstNode | undefined;
		if (!isIdent(id) || !params || params.length !== 2 || !isIdent(params[0]) || !isIdent(params[1])) continue;
		const statements = body?.type === "BlockStatement" ? (body.body as AstNode[] | undefined) : undefined;
		if (!statements || statements.length !== 1) continue;
		const expr = statements[0]?.type === "ExpressionStatement" ? statements[0].expression as AstNode : undefined;
		if (expr?.type !== "CallExpression") continue;
		const callee = expr.callee as AstNode | undefined;
		if (callee?.type !== "MemberExpression" || propName(callee) !== "set") continue;
		const mapObj = callee.object as AstNode | undefined;
		const args = expr.arguments as AstNode[] | undefined;
		if (!isIdent(mapObj) || !args || args.length !== 2) continue;
		if (!isIdent(args[0], String(params[0].name ?? "")) || !isIdent(args[1], String(params[1].name ?? ""))) continue;
		setterCandidates.push({
			node: fn,
			name: String(id.name ?? ""),
			mapVar: String(mapObj.name ?? ""),
		});
	}

	let dispatchVar: string | undefined;
	let dispatchName: string | undefined;
	if (setterCandidates.length > 0) {
		const candidateNames = new Map(setterCandidates.map(c => [c.name, c]));
		const kindsBy = new Map<string, Set<string>>();
		walk(ast, node => {
			if (node.type !== "CallExpression") return;
			const callee = node.callee as AstNode | undefined;
			if (!isIdent(callee) || !candidateNames.has(String(callee.name ?? ""))) return;
			const args = node.arguments as AstNode[] | undefined;
			const first = args?.[0];
			if (first?.type !== "StringLiteral") return;
			const name = String(callee.name ?? "");
			const set = kindsBy.get(name) ?? new Set<string>();
			set.add(String(first.value ?? ""));
			kindsBy.set(name, set);
		});
		const core = ["text", "row", "col", "md", "code"];
		let chosen = setterCandidates.find(c => {
			const kinds = kindsBy.get(c.name) ?? new Set<string>();
			return core.every(k => kinds.has(k));
		});
		if (!chosen) {
			// Future registry may use different core names; fall back to the
			// setter that receives the most distinct string kinds.
			chosen = [...setterCandidates].sort((a, b) => (kindsBy.get(b.name)?.size ?? 0) - (kindsBy.get(a.name)?.size ?? 0))[0];
		}
		if (chosen && (kindsBy.get(chosen.name)?.size ?? 0) >= 5) {
			dispatchVar = chosen.mapVar;
			// Find `function pPo(node) { return roleLookup(node) ?? Registry.get(node.kind) }`.
			let dispatchFn: AstNode | undefined;
			for (const fn of functions) {
				if (fn.type !== "FunctionDeclaration") continue;
				const id = fn.id as AstNode | undefined;
				const params = fn.params as AstNode[] | undefined;
				const body = fn.body as AstNode | undefined;
				if (!isIdent(id) || !params || params.length !== 1 || !isIdent(params[0])) continue;
				const statements = body?.type === "BlockStatement" ? (body.body as AstNode[] | undefined) : undefined;
				if (!statements || statements.length !== 1 || statements[0]?.type !== "ReturnStatement") continue;
				const arg = statements[0].argument as AstNode | undefined;
				if (arg?.type !== "LogicalExpression" || arg.operator !== "??") continue;
				const right = arg.right as AstNode | undefined;
				if (right?.type !== "CallExpression") continue;
				const callee = right.callee as AstNode | undefined;
				if (callee?.type !== "MemberExpression" || propName(callee) !== "get") continue;
				if (!isIdent(callee.object as AstNode | undefined, dispatchVar)) continue;
				const args = right.arguments as AstNode[] | undefined;
				const first = args?.[0];
				if (first?.type !== "MemberExpression" || propName(first) !== "kind") continue;
				if (!isIdent(first.object as AstNode | undefined, String(params[0].name ?? ""))) continue;
				if (typeof arg.start !== "number" || typeof arg.end !== "number") continue;
				dispatchFn = fn;
				dispatchName = String(id.name ?? "");
				const original = code.slice(arg.start, arg.end);
				const replacement = `${FN_RENDER}(${String(params[0].name ?? "")},${original})`;
				addOp({
					name: "render.dispatch",
					start: arg.start,
					end: arg.end,
					replace: replacement,
					marker: replacement,
				});
				break;
			}
			if (!dispatchFn) {
				console.warn(`render hook: registry setter ${chosen.name} found but dispatch function not located for map ${dispatchVar}`);
			}
		} else {
			console.warn("render hook: element renderer registry setter not recognized");
		}
	} else {
		console.warn("render hook: element renderer registry setter not found");
	}

	ops.sort((a, b) => a.start - b.start || a.end - b.end);
	return {
		ops,
		summary: {
			themeMethods,
			spanLoops: spanLoops.length,
			spanWraps,
			spanReturns,
			dispatch: dispatchName,
		},
	};
};

/**
 * Build runtime template descriptors for dictionary keys containing
 * `{{placeholder}}` syntax. Each descriptor is `[regexSource, translatedText,
 * { placeholderName: regexGroupName }]`. Compiled lazily by the runtime helper
 * only when a string misses exact lookup.
 */
export const buildUiTemplates = (dict: Record<string, string>): [string, string, Record<string, string>][] => {
	const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const out: { source: string; zh: string; map: Record<string, string>; weight: number }[] = [];
	const placeholderRe = /\{\{([A-Za-z0-9_]+)\}\}/g;
	for (const [en, zh] of Object.entries(dict)) {
		if (!en.includes("{{")) continue;
		if (!zh || zh === en) continue;
		// Unknown placeholders in the translation would be erased at runtime.
		const keyNames = new Set([...en.matchAll(placeholderRe)].map(m => m[1]));
		let valid = true;
		for (const m of zh.matchAll(placeholderRe)) {
			if (!keyNames.has(m[1])) { valid = false; break; }
		}
		if (!valid) continue;
		const map: Record<string, string> = {};
		const seen = new Map<string, string>();
		let source = "^";
		let last = 0;
		let groups = 0;
		let weight = 0;
		for (const m of en.matchAll(placeholderRe)) {
			const at = m.index ?? 0;
			const literal = en.slice(last, at);
			source += escapeRe(literal);
			weight += literal.length;
			const name = m[1];
			let group = seen.get(name);
			if (group === undefined && map[name] !== undefined) group = map[name];
			if (group === undefined) {
				group = `p${groups++}`;
				seen.set(name, group);
				map[name] = group;
				source += `(?<${group}>[\\s\\S]*?)`;
			} else {
				source += `\\k<${group}>`;
			}
			last = at + m[0].length;
		}
		source += escapeRe(en.slice(last)) + "$";
		weight += en.length - last;
		// Require a little literal context so a bare placeholder rule cannot
		// match arbitrary text.
		if (weight < 2) continue;
		out.push({ source, zh, map, weight });
	}
	out.sort((a, b) => b.weight - a.weight);
	return out.map(item => [item.source, item.zh, item.map]);
};
