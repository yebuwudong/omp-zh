/**
 * Fast shared AST & bundle utilities built on oxc-parser.
 *
 * Replaces @babel/parser across the entire toolchain:
 *   - 4x-10x faster parsing of 20+ MB bundles via native Rust oxc-parser
 *   - Zero-allocation parent stack traversal using oxc's static visitorKeys
 *   - In-place ESTree -> Babel-compatible node normalization so existing
 *     classifiers and semantic anchors work identically without copies
 *   - Fast in-process cli.js / pristine backup / dictionary resolution
 *     (eliminating redundant `bun patch.ts path` subprocess spawns)
 */

import * as fs from "node:fs";
import Module from "node:module";
import * as os from "node:os";
import * as path from "node:path";

export const WORK_DIR = path.resolve(import.meta.dir, "..");

// Resolve the native `@oxc-parser/binding-*` .node binary explicitly so
// `oxc-parser`'s internal `createRequire(import.meta.url)` works even when
// `bun test` follows bun's global cache symlinks. Restore the env var right
// after loading so we never interfere with any other napi-rs native addon.
const loadOxcParser = (): typeof import("oxc-parser") => {
	const req = Module.createRequire(path.join(WORK_DIR, "package.json"));
	let nativePath: string | undefined;
	if (!process.env.NAPI_RS_NATIVE_LIBRARY_PATH) {
		const scopeDir = path.join(WORK_DIR, "node_modules", "@oxc-parser");
		try {
			if (fs.existsSync(scopeDir)) {
				const prefix = `binding-${process.platform}-${process.arch}`;
				const dirs = fs.readdirSync(scopeDir).filter(
					d => d.startsWith(prefix) || (process.platform === "darwin" && d === "binding-darwin-universal"),
				);
				for (const d of dirs) {
					const fullDir = path.join(scopeDir, d);
					const files = fs.readdirSync(fullDir).filter(f => f.endsWith(".node"));
					if (files.length > 0) {
						nativePath = path.join(fullDir, files[0]);
						break;
					}
				}
			}
		} catch { /* fall back to default resolution */ }
	}
	const prev = process.env.NAPI_RS_NATIVE_LIBRARY_PATH;
	if (nativePath) process.env.NAPI_RS_NATIVE_LIBRARY_PATH = nativePath;
	try {
		return req("oxc-parser") as typeof import("oxc-parser");
	} finally {
		if (nativePath) {
			if (prev === undefined) delete process.env.NAPI_RS_NATIVE_LIBRARY_PATH;
			else process.env.NAPI_RS_NATIVE_LIBRARY_PATH = prev;
		}
	}
};

let _oxcCache: typeof import("oxc-parser") | null = null;
export const getOxc = (): typeof import("oxc-parser") => (_oxcCache ??= loadOxcParser());

export const parseSync: typeof import("oxc-parser").parseSync = (...args) =>
	getOxc().parseSync(...args);

export const getVisitorKeys = (): typeof import("oxc-parser").visitorKeys =>
	getOxc().visitorKeys;

/** Backwards-compatible lazy proxy so callers doing `visitorKeys[type]` don't load oxc until used. */
export const visitorKeys = new Proxy({} as typeof import("oxc-parser").visitorKeys, {
	get(_target, prop) {
		return (getOxc().visitorKeys as Record<PropertyKey, unknown>)[prop];
	},
	has(_target, prop) {
		return prop in getOxc().visitorKeys;
	},
	ownKeys() {
		return Reflect.ownKeys(getOxc().visitorKeys);
	},
	getOwnPropertyDescriptor(_target, prop) {
		return Object.getOwnPropertyDescriptor(getOxc().visitorKeys, prop);
	},
});

export interface AstNode {
	type: string;
	start?: number | null;
	end?: number | null;
	[key: string]: unknown;
}

export const isAstNode = (v: unknown): v is AstNode =>
	typeof v === "object" && v !== null && typeof (v as { type?: unknown }).type === "string";

export const nameOf = (node: AstNode | undefined): string =>
	node === undefined ? "" : String(node.name ?? "");

export const propKeyOf = (node: AstNode): string => {
	const key = node.key as AstNode | undefined;
	if (!key) return "";
	if (key.type === "Identifier") return String(key.name ?? "");
	if (key.type === "StringLiteral" || (key.type === "Literal" && typeof key.value === "string")) {
		return String(key.value ?? "");
	}
	return "";
};

export const propNameOf = (member: AstNode | undefined): string => {
	if (!member || member.type !== "MemberExpression" || member.computed) return "";
	return nameOf(member.property as AstNode | undefined);
};

/**
 * Normalize one ESTree node from oxc-parser into the Babel-style node names
 * used throughout patch.ts and tools/. Mutates in place to preserve object
 * identity for sibling/reference comparisons.
 */
export const normalizeNode = (node: AstNode): void => {
	switch (node.type) {
		case "Literal":
			if (typeof node.value === "string") node.type = "StringLiteral";
			break;
		case "Property":
			node.type = node.method || node.kind !== "init" ? "ObjectMethod" : "ObjectProperty";
			break;
		case "MethodDefinition":
			node.type = (node.key as AstNode | undefined)?.type === "PrivateIdentifier"
				? "ClassPrivateMethod"
				: "ClassMethod";
			break;
		case "PropertyDefinition":
			node.type = (node.key as AstNode | undefined)?.type === "PrivateIdentifier"
				? "ClassPrivateProperty"
				: "ClassProperty";
			break;
	}
};

/** Visitor keys mapped from normalized Babel-style types back to ESTree keys. */
const NORMALIZED_KEYS: Record<string, readonly string[]> = {
	StringLiteral: [],
	ObjectProperty: ["key", "value"],
	ObjectMethod: ["key", "params", "body"],
	ClassMethod: ["key", "params", "body"],
	ClassPrivateMethod: ["key", "params", "body"],
	ClassProperty: ["key", "value"],
	ClassPrivateProperty: ["key", "value"],
};

export const keysForNode = (type: string): readonly string[] =>
	NORMALIZED_KEYS[type] ?? visitorKeys[type as keyof typeof visitorKeys] ?? [];

/** Parse JS/TS source with oxc-parser (native speed). */
export const parseFast = (code: string, filename = "cli.js"): AstNode => {
	const result = parseSync(filename, code, { sourceType: "module", preserveParens: false });
	if (result.errors.length > 0) {
		// Retry loosely only when parsing snippets; bundles should parse cleanly.
		if (!result.program) throw new Error(result.errors[0].message);
	}
	return result.program as unknown as AstNode;
};

/**
 * Drop-in replacement for `@babel/parser`'s `parse()` powered by `oxc-parser`.
 * Returns a `{ type: "File", program }` wrapper whose nodes are pre-normalized
 * to Babel-compatible type names (`StringLiteral`, `ObjectProperty`,
 * `ObjectMethod`, `ClassMethod`, `ClassProperty`, etc.) in a single pass.
 */
export const parseBabelCompat = (code: string, _opts?: Record<string, unknown>): AstNode => {
	const program = parseFast(code, "cli.js");
	walkNormalized(program, () => {});
	return {
		type: "File",
		start: program.start ?? 0,
		end: program.end ?? code.length,
		program,
	};
};

/**
 * Walk an oxc AST while normalizing nodes in place and maintaining a mutable
 * parent stack (zero array allocations per node).
 *
 * Returning `false` from `enter` skips descending into the node's children.
 */
export const walkNormalized = (
	root: AstNode,
	enter: (node: AstNode, parents: readonly AstNode[]) => boolean | void,
): void => {
	const parents: AstNode[] = [];
	const visit = (node: AstNode): void => {
		normalizeNode(node);
		// Pre-normalize immediate child structures that classifiers inspect directly
		// (ObjectExpression properties, ArrayExpression elements, method params/body).
		if (node.type === "ObjectExpression") {
			const props = node.properties as AstNode[];
			for (let i = 0; i < props.length; i++) {
				const prop = props[i];
				if (!prop) continue;
				normalizeNode(prop);
				if (prop.key) normalizeNode(prop.key as AstNode);
				const val = prop.value as AstNode | undefined;
				if (val) {
					normalizeNode(val);
					if (val.type === "ArrayExpression") {
						const elems = val.elements as (AstNode | null)[];
						for (let j = 0; j < elems.length; j++) if (elems[j]) normalizeNode(elems[j]!);
					}
				}
			}
		} else if (node.type === "ArrayExpression") {
			const elems = node.elements as (AstNode | null)[];
			for (let i = 0; i < elems.length; i++) if (elems[i]) normalizeNode(elems[i]!);
		} else if (node.type === "ObjectProperty" || node.type === "ClassProperty" || node.type === "ClassPrivateProperty") {
			if (node.value) normalizeNode(node.value as AstNode);
		} else if (node.type === "ObjectMethod" || node.type === "ClassMethod" || node.type === "ClassPrivateMethod") {
			const fn = node.value as AstNode | undefined;
			if (fn && !node.body) {
				node.params = fn.params;
				node.body = fn.body;
			}
		} else if (node.type === "CallExpression") {
			const args = node.arguments as AstNode[] | undefined;
			if (args) for (let i = 0; i < args.length; i++) if (args[i]) normalizeNode(args[i]);
		}

		if (enter(node, parents) === false) return;

		if (node.type === "StringLiteral" || node.type === "Identifier" ||
			node.type === "Literal" || node.type === "PrivateIdentifier" ||
			node.type === "TemplateElement") {
			return;
		}

		const keys = keysForNode(node.type);
		parents.push(node);
		for (let i = 0; i < keys.length; i++) {
			const v = node[keys[i]];
			if (Array.isArray(v)) {
				for (let j = 0; j < v.length; j++) {
					const c = v[j];
					if (c && typeof c === "object" && typeof (c as AstNode).type === "string") visit(c as AstNode);
				}
			} else if (v && typeof v === "object" && typeof (v as AstNode).type === "string") {
				visit(v as AstNode);
			}
		}
		parents.pop();
	};
	visit(root);
};

/**
 * Fast in-process resolution of the patched or installed `cli.js`.
 * Avoids spawning `bun patch.ts path` (~400ms each) when the path is already
 * known via OMP_ZH_SRC, OMP_PKG, manifest.json, or the sidecar runtime.
 */
export const resolveCliFast = (workDir = WORK_DIR): string => {
	if (process.env.OMP_ZH_SRC && fs.existsSync(process.env.OMP_ZH_SRC)) {
		return process.env.OMP_ZH_SRC;
	}
	if (process.env.OMP_PKG) {
		const p = process.env.OMP_PKG.endsWith(".js")
			? process.env.OMP_PKG
			: path.join(process.env.OMP_PKG, "dist", "cli.js");
		if (fs.existsSync(p)) return p;
	}
	// Check manifest.json -> backup directory -> sibling cli.js (instant, 0ms).
	try {
		const manifestPath = path.join(workDir, "manifest.json");
		if (fs.existsSync(manifestPath)) {
			const m = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { backup?: string };
			if (typeof m.backup === "string") {
				const candidate = path.join(path.dirname(path.dirname(m.backup)), "cli.js");
				if (fs.existsSync(candidate)) return candidate;
			}
		}
	} catch { /* fall through */ }
	// Check newest sidecar runtime directory.
	try {
		const rtRoot = path.join(os.homedir(), ".omp-zh", "runtime");
		if (fs.existsSync(rtRoot)) {
			const vers = fs.readdirSync(rtRoot)
				.filter(v => /^\d+\.\d+\.\d+$/.test(v))
				.sort((a, b) => {
					const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
					for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pb[i] - pa[i];
					return 0;
				});
			for (const v of vers) {
				const c = path.join(rtRoot, v, "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js");
				if (fs.existsSync(c)) return c;
			}
		}
	} catch { /* fall through */ }
	// Global bun install fallback.
	const globalCli = path.join(os.homedir(), ".bun/install/global/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js");
	if (fs.existsSync(globalCli)) return globalCli;
	// Last resort: ask patch.ts path.
	const proc = Bun.spawnSync([process.execPath || "bun", path.join(workDir, "patch.ts"), "path"], {
		stdout: "pipe",
		stderr: "ignore",
	});
	const resolved = proc.exitCode === 0
		? proc.stdout.toString().trim().split(/\r?\n/).filter(Boolean).at(-1)
		: undefined;
	if (resolved && fs.existsSync(resolved)) return resolved;
	return globalCli;
};

/**
 * Given a `cli.js` path, return the newest pristine unpatched backup if the
 * installed bundle is already patched; otherwise return `cliPath` itself.
 */
export const resolvePristineFast = (cliPath: string, workDir = WORK_DIR): string => {
	if (process.env.OMP_ZH_SRC && fs.existsSync(process.env.OMP_ZH_SRC)) {
		return process.env.OMP_ZH_SRC;
	}
	// Check only the first 4KB for the patch marker instead of reading all 22MB twice.
	let patched = false;
	try {
		const fd = fs.openSync(cliPath, "r");
		const buf = Buffer.alloc(4096);
		const n = fs.readSync(fd, buf, 0, 4096, 0);
		fs.closeSync(fd);
		patched = buf.subarray(0, n).toString("utf8").includes("__omp_i18n_on=");
	} catch { /* ignore */ }
	if (!patched) return cliPath;

	const dirs = [
		path.join(path.dirname(cliPath), ".omp-zh-backup"),
		path.join(workDir, "backup"),
	];
	let best: { file: string; mtime: number } | null = null;
	for (const dir of dirs) {
		if (!fs.existsSync(dir)) continue;
		for (const name of fs.readdirSync(dir)) {
			if (!name.startsWith("cli.js.orig-")) continue;
			const full = path.join(dir, name);
			try {
				const st = fs.statSync(full);
				if (!best || st.mtimeMs > best.mtime) best = { file: full, mtime: st.mtimeMs };
			} catch { /* ignore */ }
		}
	}
	return best ? best.file : cliPath;
};

export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
	"__proto__", "constructor", "prototype",
	"__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__",
	"hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable",
	"toLocaleString", "toString", "valueOf",
]);

export const dictGet = (dict: Record<string, string>, key: string): string | undefined =>
	Object.hasOwn(dict, key) && !FORBIDDEN_KEYS.has(key) ? dict[key] : undefined;

/** Load merged dict.json + dict-extra.json (identity entries dropped). */
export const loadMergedDictSync = (workDir = WORK_DIR): Record<string, string> => {
	const base = JSON.parse(fs.readFileSync(path.join(workDir, "dict.json"), "utf8")) as Record<string, string>;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(base)) {
		if (!FORBIDDEN_KEYS.has(k) && k !== v) out[k] = v;
	}
	const extraPath = path.join(workDir, "dict-extra.json");
	if (fs.existsSync(extraPath)) {
		const extra = JSON.parse(fs.readFileSync(extraPath, "utf8")) as Record<string, string>;
		for (const [k, v] of Object.entries(extra)) {
			if (!FORBIDDEN_KEYS.has(k) && k !== v) out[k] = v;
		}
	}
	return out;
};

/**
 * Read only the injected runtime prologue (`var __omp_i18n_on=` .. `\n// @bun`)
 * from the head of a patched bundle in 1 MB chunks, avoiding a full 22 MB read.
 */
export const readPrologueFast = (cliPath: string): string | null => {
	const fd = fs.openSync(cliPath, "r");
	try {
		const CHUNK = 1024 * 1024;
		const buf = Buffer.allocUnsafe(CHUNK);
		let acc = "";
		let pos = 0;
		for (let iter = 0; iter < 16; iter++) {
			const n = fs.readSync(fd, buf, 0, CHUNK, pos);
			if (n <= 0) break;
			pos += n;
			acc += buf.subarray(0, n).toString("utf8");
			const end = acc.indexOf("\n// @bun");
			if (end !== -1) {
				const start = acc.indexOf("var __omp_i18n_on=");
				return start !== -1 && start < end ? acc.slice(start, end) : null;
			}
		}
		return null;
	} finally {
		fs.closeSync(fd);
	}
};

/** Extract the baked runtime dictionary literal (`var __omp_i18n_d={...}`) from a patched bundle. */
export const extractShippedDict = (code: string, dictVar = "__omp_i18n_d"): Record<string, string> => {
	const at = code.indexOf(`var ${dictVar}=`);
	if (at === -1) return {};
	const from = code.indexOf("{", at);
	if (from === -1) return {};
	let depth = 0, inStr = false, esc = false, end = -1;
	for (let i = from; i < code.length; i++) {
		const ch = code[i];
		if (inStr) {
			if (esc) { esc = false; continue; }
			if (ch === "\\") { esc = true; continue; }
			if (ch === '"') inStr = false;
			continue;
		}
		if (ch === '"') { inStr = true; continue; }
		if (ch === "{") depth++;
		else if (ch === "}") { depth--; if (depth === 0) { end = i; break; } }
	}
	if (end === -1) return {};
	try {
		return JSON.parse(code.slice(from, end + 1)) as Record<string, string>;
	} catch {
		return {};
	}
};
