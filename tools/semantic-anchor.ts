/**
 * Semantic (AST-based) anchors.
 *
 * ## Why this exists
 *
 * The text anchors in `ANCHOR_PATCHES` locate a rewrite site by *what the code
 * looks like*: `showWarning(e,t){let n=()=>Ms(Oyo,{...`. Every omp release
 * re-minifies the bundle, and the wildcard fallback in `tools/loose-anchor.ts`
 * absorbs the usual case — identifiers getting renamed while the structure
 * stays put (`s` → `r`, `i` → `s`).
 *
 * What it cannot absorb is a *structural* change, and upstream does that
 * constantly:
 *
 *   19.2  renderFooter(e,t,n){return this.chipRanges=[],n?n():ce(E.fg("dim",t),e)}
 *   19.2  UKi(e,t,n){...}
 *   19.3  DSs(e,t,n){...}            ← function renamed *and* rewritten
 *
 *   19.2  showWarning(e,t){let s=new re(`Warning: ${e}`,1,0)...}
 *   19.3  showWarning(e,t){let n=()=>Ms(Oyo,{tone:"warning",message:e})...}
 *
 * Each of those broke an anchor and aborted `apply`, even though the thing we
 * actually care about — *the warning message a user sees* — did not move.
 *
 * So a semantic anchor names the **contract** instead of the code shape: "the
 * first parameter of the method named `showWarning`", "the bag of
 * tone→label strings". The method name is part of the TUI's internal API and
 * survives refactors (19.2 → 19.3 kept all three sink names verbatim); the
 * body around it does not.
 *
 * ## Safety
 *
 * A semantic anchor is only rewritten when it resolves to exactly one site.
 * Zero matches is a hard failure (same policy as text anchors — a silent skip
 * would look like a successful patch), and so is ambiguity, because wrapping
 * the wrong method would corrupt unrelated UI text.
 */

import { parse } from "@babel/parser";

export type AstNode = {
	type: string;
	start?: number | null;
	end?: number | null;
	[key: string]: unknown;
};

/** A JSX/JS method or function that semantic anchors can target by name. */
export interface MethodSite {
	/** Method or function name as it appears in the bundle. */
	name: string;
	/** Absolute offset of the method's `{` body start (or params for arrows). */
	bodyStart: number;
	/** Absolute offset of the method's closing `}`. */
	bodyEnd: number;
	/** Parameter names, in declaration order (destructuring gives `undefined`). */
	params: (string | undefined)[];
	/** Absolute offset just inside the body, where a statement can be inserted. */
	injectAt: number;
	/** True when `injectAt` needs a `;` terminator (expression-bodied arrow). */
	needsSemicolon: boolean;
}

const isNode = (v: unknown): v is AstNode =>
	typeof v === "object" && v !== null && typeof (v as AstNode).type === "string";

/** Name of an object/class member key, when it is a plain identifier or string. */
const memberName = (node: AstNode): string | undefined => {
	if (node.computed === true) return undefined;
	const key = node.key as AstNode | undefined;
	if (!key) return undefined;
	if (key.type === "Identifier") return String(key.name);
	if (key.type === "StringLiteral") return String(key.value);
	if (key.type === "PrivateName") {
		const inner = key.id as AstNode | undefined;
		if (inner?.type === "Identifier") return `#${String(inner.name)}`;
	}
	return undefined;
};

/** Walk every node, calling `visit` with the node and its parent chain. */
const walk = (root: AstNode | AstNode[], visit: (node: AstNode, parents: AstNode[]) => void): void => {
	const parents: AstNode[] = [];
	if (Array.isArray(root)) {
		for (const node of root) visit(node, parents);
		return;
	}
	const rec = (node: AstNode): void => {
		visit(node, parents);
		parents.push(node);
		for (const key of Object.keys(node)) {
			if (key === "loc" || key === "leadingComments" || key === "trailingComments") continue;
			const value = node[key];
			if (Array.isArray(value)) {
				for (const item of value) if (isNode(item)) rec(item);
			} else if (isNode(value)) {
				rec(value);
			}
		}
		parents.pop();
	};
	rec(root);
};

/** Parameter name list, preserving `undefined` holes for destructuring patterns. */
const paramNames = (params: unknown): (string | undefined)[] =>
	(Array.isArray(params) ? params : []).map(p =>
		isNode(p) && p.type === "Identifier" ? String(p.name) : undefined,
	);

/**
 * Collect every method/function definition whose name is in `names`.
 *
 * Covers class methods, object methods, and function declarations, because
 * upstream moves the same helper between all three shapes across releases.
 */
export const findMethods = (code: string, names: readonly string[], root?: AstNode | AstNode[]): MethodSite[] => {
	const wanted = new Set(names);
	let ast: AstNode | AstNode[];
	try {
		ast = root ?? parse(code, { sourceType: "module", errorRecovery: true, plugins: ["typescript"] }) as unknown as AstNode;
	} catch {
		return [];
	}
	const sites: MethodSite[] = [];
	const push = (name: string, params: unknown, body: AstNode): void => {
		if (typeof body.start !== "number" || typeof body.end !== "number") return;
		const blockBody = body.type === "BlockStatement";
		// An expression body (`=> expr`) still needs a statement boundary after
		// the injected code; a block body does not.
		const injectAt = blockBody ? body.start + 1 : body.start;
		sites.push({
			name,
			bodyStart: body.start,
			bodyEnd: body.end,
			params: paramNames(params),
			injectAt,
			needsSemicolon: !blockBody,
		});
	};
	walk(ast, node => {
		if (node.type === "ClassMethod" || node.type === "ObjectMethod" ||
			node.type === "ClassPrivateMethod" || node.type === "TSDeclareMethod") {
			const name = memberName(node);
			const body = node.body as AstNode | undefined;
			if (name && wanted.has(name) && body) push(name, node.params, body);
			return;
		}
		if (node.type === "FunctionDeclaration") {
			const id = node.id as AstNode | undefined;
			const body = node.body as AstNode | undefined;
			if (id?.type === "Identifier" && wanted.has(String(id.name)) && body) {
				push(String(id.name), node.params, body);
			}
			return;
		}
		// `const showWarning = (e,t) => {...}` — upstream sometimes hoists a
		// method into a module-level arrow.
		if (node.type === "VariableDeclarator") {
			const id = node.id as AstNode | undefined;
			const init = node.init as AstNode | undefined;
			if (id?.type !== "Identifier" || !init) return;
			if (init.type !== "ArrowFunctionExpression" && init.type !== "FunctionExpression") return;
			const body = init.body as AstNode | undefined;
			if (wanted.has(String(id.name)) && body) push(String(id.name), init.params, body);
		}
	});
	return sites;
};

/**
 * Is this method body a pass-through rather than the place the notice is built?
 *
 * Upstream ships pairs like:
 *
 *   showError(e){this.#u(()=>Ms(Notice,{tone:"error",message:e}))}   ← builds UI
 *   showError(e){this.#ct.showError(e)}                             ← shell
 *   showError(e){this.#o.setMessage(),clearWorking(),this.#ct.showError(e)} ← shell + reset
 *
 * The last one shows why "how many statements" is the wrong question. What
 * separates them is that the building site *constructs a node* from the
 * message, while every shell eventually delegates to the same-named method.
 * So: a body whose only same-named call is the last thing it does, with no
 * node construction anywhere, is a shell.
 */
const isForwardingShell = (code: string, site: MethodSite): boolean => {
	const body = code.slice(site.bodyStart, site.bodyEnd);
	let ast: AstNode | AstNode[];
	try {
		ast = parse(`(function(){${body.slice(1)})`, { sourceType: "module", errorRecovery: true }) as unknown as AstNode;
	} catch {
		return false;
	}
	let buildsNode = false;
	let delegatesSameName = false;
	walk(ast, node => {
		if (node.type === "CallExpression") {
			const callee = node.callee as AstNode | undefined;
			const prop = callee?.type === "MemberExpression" ? callee.property as AstNode | undefined : undefined;
			const calledName = prop?.type === "Identifier" ? String(prop.name)
				: prop?.type === "StringLiteral" ? String(prop.value) : undefined;
			if (calledName === site.name) delegatesSameName = true;
			// A JSX factory call with a component + props object is the render
			// site; that is where the message actually becomes UI text.
			const args = (node.arguments ?? []) as AstNode[];
			if (args.some(a => a.type === "ObjectExpression")) buildsNode = true;
		}
		// JSX compiled to the classic runtime, or a direct construction.
		if (node.type === "NewExpression") buildsNode = true;
	});
	// Real implementation: builds a props/component object from the message.
	if (buildsNode) return false;
	// No node construction and it delegates to its own name: pure shell.
	return delegatesSameName;
};

/**
 * Rewrite the first statement of a resolved method so that parameter `index`
 * is wrapped in `wrap(param)`.
 *
 * This is the injection primitive behind the "sink" anchors: rather than
 * matching the body text (which upstream rewrites), insert a normalising
 * assignment at the top of the method and leave the rest untouched. The body
 * keeps working because the parameter is reassigned before any read.
 */
export interface SinkSpec {
	/** Method names to resolve. All must resolve to exactly one site each. */
	methods: readonly string[];
	/** Which parameter carries the user-visible message text. */
	param: number;
	/** Runtime helper to wrap with; must accept and return a string. */
	wrap: string;
}

export interface SinkRewrite {
	method: string;
	start: number;
	end: number;
	insert: string;
}

/**
 * Plan the insertions for one sink spec.
 *
 * Returns `{ rewrites }` on success or `{ error }` describing exactly which
 * method failed to resolve — a caller can then fall back to the text-anchored
 * spelling for that release.
 */
export const planSink = (
	code: string,
	spec: SinkSpec,
	root?: AstNode | AstNode[],
): { ok: true; rewrites: SinkRewrite[] } | { ok: false; error: string } => {
	const sites = findMethods(code, spec.methods, root);
	const rewrites: SinkRewrite[] = [];
	for (const wanted of spec.methods) {
		const hits = sites.filter(s => s.name === wanted);
		if (hits.length === 0) return { ok: false, error: `method not found: ${wanted}` };
		// Upstream keeps a thin forwarding shell next to the real implementation:
		//   showWarning(e,t){this.#ct.showWarning(e,t)}
		// Wrapping the shell is harmless but useless — it would look like a
		// successful patch while the text still rendered in English. Detect the
		// shell structurally: a body whose *only* statement is a call to the same
		// method name passing exactly the same parameters through unchanged.
		// A body that computes anything (builds a node, formats, branches) is the
		// real implementation even if it also calls itself.
		const consumer = hits.filter(s => !isForwardingShell(code, s));
		const candidates = consumer.length > 0 ? consumer : hits;
		if (candidates.length > 1) {
			return { ok: false, error: `method ambiguous: ${wanted} (${candidates.length} real implementations)` };
		}
		const site = candidates[0];
		const param = site.params[spec.param];
		if (param === undefined) {
			return { ok: false, error: `method ${wanted} has no plain parameter #${spec.param}` };
		}
		// Reassigning the parameter keeps every later read in the body correct
		// and needs no knowledge of how the body builds its message.
		rewrites.push({
			method: wanted,
			start: site.injectAt,
			end: site.injectAt,
			insert: `${param}=${spec.wrap}(${param});`,
		});
	}
	return { ok: true, rewrites };
};

/**
 * Semantic anchor: a set of tone→label strings rendered next to notices.
 *
 * 19.3.0 renders every `showError`/`showWarning` through one component and
 * looks its prefix up in a tone table (`{warning:"Warning",error:"Error"}`).
 * Anchoring that table's *shape* (an object literal whose values are exactly
 * these English tone labels) survives the table being moved, renamed, or
 * inlined into a class field — unlike anchoring one spelling of the call site.
 */
export interface ToneTableSpec {
	/** Entries that identify the table. All must be present. */
	entries: Readonly<Record<string, string>>;
}

export interface ToneTableRewrite {
	start: number;
	end: number;
	replace: string;
	/** Object keys in source order, for the manifest. */
	keys: string[];
}

/**
 * Locate an object literal whose properties include every `entries` pair.
 *
 * The rewrite wraps each matched value in the translator, leaving keys and any
 * extra properties untouched so unrelated behaviour cannot regress.
 */
export const planToneTable = (
	code: string,
	spec: ToneTableSpec,
	wrap: string,
	root?: AstNode | AstNode[],
): { ok: true; rewrites: ToneTableRewrite[] } | { ok: false; error: string } => {
	let ast: AstNode | AstNode[];
	try {
		ast = root ?? parse(code, { sourceType: "module", errorRecovery: true, plugins: ["typescript"] }) as unknown as AstNode;
	} catch {
		return { ok: false, error: "bundle failed to parse" };
	}
	const wanted = Object.entries(spec.entries);
	const found: ToneTableRewrite[] = [];
	walk(ast, node => {
		if (node.type !== "ObjectExpression") return;
		const props = (node.properties ?? []) as AstNode[];
		if (typeof node.start !== "number" || typeof node.end !== "number") return;
		// Build key→value-node for plain properties.
		const pairs = new Map<string, AstNode>();
		for (const p of props) {
			if (p.type !== "ObjectProperty" || p.computed === true) continue;
			const key = p.key as AstNode | undefined;
			const value = p.value as AstNode | undefined;
			if (!key || !value) continue;
			const k = key.type === "Identifier" ? String(key.name)
				: key.type === "StringLiteral" ? String(key.value) : undefined;
			if (k !== undefined) pairs.set(k, value);
		}
		const missing = wanted.filter(([k, v]) => {
			const nodeV = pairs.get(k);
			return !nodeV || nodeV.type !== "StringLiteral" || String(nodeV.value) !== v;
		});
		if (missing.length > 0) return;
		// Rewrite only the identifying values; extra entries stay as they are.
		const edits = wanted
			.map(([k]) => pairs.get(k)!)
			.filter(v => typeof v.start === "number" && typeof v.end === "number")
			.sort((a, b) => (b.start as number) - (a.start as number));
		let text = code.slice(node.start, node.end);
		for (const v of edits) {
			const relStart = (v.start as number) - node.start;
			const relEnd = (v.end as number) - node.start;
			text = text.slice(0, relStart) + `${wrap}(${text.slice(relStart, relEnd)})` + text.slice(relEnd);
		}
		found.push({ start: node.start, end: node.end, replace: text, keys: [...pairs.keys()] });
	});
	if (found.length === 0) return { ok: false, error: "tone table not found" };
	if (found.length > 1) return { ok: false, error: `tone table ambiguous (${found.length})` };
	return { ok: true, rewrites: found };
};
