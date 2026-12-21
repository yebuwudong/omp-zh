/**
 * Semantic (AST-based) anchors — powered by oxc-parser.
 *
 * Locates rewrite sites by contract (e.g., "the first parameter of the real
 * `showWarning` renderer", "the tone→label table") instead of fragile minified
 * code shapes. Uses oxc-parser (via fast-ast.ts) instead of @babel/parser for
 * 5x-10x faster execution and zero Babel overhead.
 */

import { type AstNode, isAstNode, keysForNode, normalizeNode, parseFast } from "./fast-ast";

export type { AstNode };

/** A JSX/JS method or function that semantic anchors can target by name. */
export interface MethodSite {
	name: string;
	bodyStart: number;
	bodyEnd: number;
	params: (string | undefined)[];
	injectAt: number;
	needsSemicolon: boolean;
}

/** Name of an object/class member key, when it is a plain identifier or string. */
const memberName = (node: AstNode): string | undefined => {
	if (node.computed === true) return undefined;
	const key = node.key as AstNode | undefined;
	if (!key) return undefined;
	if (key.type === "Identifier") return String(key.name);
	if (key.type === "StringLiteral" || (key.type === "Literal" && typeof key.value === "string")) {
		return String(key.value);
	}
	if (key.type === "PrivateIdentifier") return `#${String(key.name)}`;
	if (key.type === "PrivateName") {
		const inner = key.id as AstNode | undefined;
		if (inner?.type === "Identifier") return `#${String(inner.name)}`;
	}
	return undefined;
};

/** Walk either a pre-collected node array (from patch.ts) or an AST root. */
const walk = (root: AstNode | AstNode[], visit: (node: AstNode) => void): void => {
	if (Array.isArray(root)) {
		for (let i = 0; i < root.length; i++) visit(root[i]);
		return;
	}
	const rec = (node: AstNode): void => {
		normalizeNode(node);
		if ((node.type === "ObjectMethod" || node.type === "ClassMethod" || node.type === "ClassPrivateMethod") && !node.body) {
			const fn = node.value as AstNode | undefined;
			if (fn) { node.params = fn.params; node.body = fn.body; }
		}
		visit(node);
		const keys = keysForNode(node.type);
		for (let i = 0; i < keys.length; i++) {
			const value = node[keys[i]];
			if (Array.isArray(value)) {
				for (let j = 0; j < value.length; j++) if (isAstNode(value[j])) rec(value[j]);
			} else if (isAstNode(value)) {
				rec(value);
			}
		}
	};
	rec(root);
};

/** Parameter name list, preserving `undefined` holes for destructuring patterns. */
const paramNames = (params: unknown): (string | undefined)[] =>
	(Array.isArray(params) ? params : []).map(p =>
		isAstNode(p) && p.type === "Identifier" ? String(p.name) : undefined,
	);

/** Collect every method/function definition whose name is in `names`. */
export const findMethods = (code: string, names: readonly string[], root?: AstNode | AstNode[]): MethodSite[] => {
	const wanted = new Set(names);
	let ast: AstNode | AstNode[];
	try {
		ast = root ?? parseFast(code, "bundle.ts");
	} catch {
		return [];
	}
	const sites: MethodSite[] = [];
	const push = (name: string, params: unknown, body: AstNode): void => {
		if (typeof body.start !== "number" || typeof body.end !== "number") return;
		const blockBody = body.type === "BlockStatement";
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
			node.type === "ClassPrivateMethod" || node.type === "TSDeclareMethod" ||
			node.type === "MethodDefinition") {
			const name = memberName(node);
			const fn = (node.body ? node : (node.value as AstNode | undefined));
			const body = fn?.body as AstNode | undefined;
			if (name && wanted.has(name) && body) push(name, fn?.params, body);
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

/** Is this method body a pass-through forwarding shell rather than the real notice renderer? */
const isForwardingShell = (code: string, site: MethodSite): boolean => {
	const body = code.slice(site.bodyStart, site.bodyEnd);
	let ast: AstNode;
	try {
		ast = parseFast(`(function(){${body.slice(1)})`, "body.js");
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
				: (prop?.type === "StringLiteral" || (prop?.type === "Literal" && typeof prop.value === "string"))
					? String(prop.value)
					: undefined;
			if (calledName === site.name) delegatesSameName = true;
			const args = (node.arguments ?? []) as AstNode[];
			if (args.some(a => a.type === "ObjectExpression")) buildsNode = true;
		}
		if (node.type === "NewExpression") buildsNode = true;
	});
	if (buildsNode) return false;
	return delegatesSameName;
};

export interface SinkSpec {
	methods: readonly string[];
	param: number;
	wrap: string;
}

export interface SinkRewrite {
	method: string;
	start: number;
	end: number;
	insert: string;
}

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
		rewrites.push({
			method: wanted,
			start: site.injectAt,
			end: site.injectAt,
			insert: `${param}=${spec.wrap}(${param});`,
		});
	}
	return { ok: true, rewrites };
};

export interface ToneTableSpec {
	entries: Readonly<Record<string, string>>;
}

export interface ToneTableRewrite {
	start: number;
	end: number;
	replace: string;
	keys: string[];
}

export const planToneTable = (
	code: string,
	spec: ToneTableSpec,
	wrap: string,
	root?: AstNode | AstNode[],
): { ok: true; rewrites: ToneTableRewrite[] } | { ok: false; error: string } => {
	let ast: AstNode | AstNode[];
	try {
		ast = root ?? parseFast(code, "bundle.ts");
	} catch {
		return { ok: false, error: "bundle failed to parse" };
	}
	const wanted = Object.entries(spec.entries);
	const found: ToneTableRewrite[] = [];
	walk(ast, node => {
		if (node.type !== "ObjectExpression") return;
		const props = (node.properties ?? []) as AstNode[];
		if (typeof node.start !== "number" || typeof node.end !== "number") return;
		const pairs = new Map<string, AstNode>();
		for (const p of props) {
			if ((p.type !== "ObjectProperty" && p.type !== "Property") || p.computed === true) continue;
			const key = p.key as AstNode | undefined;
			const value = p.value as AstNode | undefined;
			if (!key || !value) continue;
			const k = key.type === "Identifier" ? String(key.name)
				: (key.type === "StringLiteral" || (key.type === "Literal" && typeof key.value === "string"))
					? String(key.value)
					: undefined;
			if (k !== undefined) pairs.set(k, value);
		}
		const missing = wanted.filter(([k, v]) => {
			const nodeV = pairs.get(k);
			const isStr = nodeV && (nodeV.type === "StringLiteral" || (nodeV.type === "Literal" && typeof nodeV.value === "string"));
			return !isStr || String(nodeV.value) !== v;
		});
		if (missing.length > 0) return;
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
