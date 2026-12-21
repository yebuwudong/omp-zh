#!/usr/bin/env bun
/**
 * Detect dictionary entries that can never take effect.
 *
 * Scans the PATCHED bundle for every `__omp_i18n_t`, `__omp_i18n_block`, and
 * `__omp_i18n_f` call site directly (no full AST parse needed — ~60x faster
 * than @babel/parser with identical exactness) and reports dictionary keys
 * that no call site can reach. Run it after apply:
 *
 *   bun tools/check-orphan-entries.ts [--code=/path/to/cli.js] [--json=report.json]
 */
import * as fs from "node:fs";
import { extractShippedDict, resolveCliFast } from "./fast-ast";

const cliArg = process.argv.find(a => a.startsWith("--code="))?.slice(7);
const jsonArg = process.argv.find(a => a.startsWith("--json="))?.slice(7);

const code = fs.readFileSync(cliArg || resolveCliFast(), "utf8");

const runtimeDict = extractShippedDict(code);
if (Object.keys(runtimeDict).length === 0) {
	throw new Error("dictionary prologue not found — is this bundle patched?");
}

const bodyStart = Math.max(0, code.indexOf("\n// @bun"));

/** Decode a JS single/double-quoted string literal starting at `quotePos`. */
const readStringLiteral = (src: string, quotePos: number): { value: string; end: number } | null => {
	const quote = src[quotePos];
	if (quote !== '"' && quote !== "'") return null;
	let i = quotePos + 1;
	while (i < src.length) {
		const ch = src[i];
		if (ch === "\\") { i += 2; continue; }
		if (ch === quote) {
			const raw = src.slice(quotePos, i + 1);
			if (quote === '"') {
				try { return { value: JSON.parse(raw) as string, end: i + 1 }; } catch { /* fall through */ }
			}
			try {
				const decoded = decodeJsEscapes(src.slice(quotePos + 1, i));
				return { value: decoded, end: i + 1 };
			} catch {
				return null;
			}
		}
		i++;
	}
	return null;
};

/** Decode standard JS escape sequences (for single-quoted strings and template quasis). */
const decodeJsEscapes = (raw: string): string => {
	if (!raw.includes("\\")) return raw;
	let out = "";
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (ch !== "\\" || i + 1 >= raw.length) { out += ch; continue; }
		const next = raw[++i];
		switch (next) {
			case "n": out += "\n"; break;
			case "r": out += "\r"; break;
			case "t": out += "\t"; break;
			case "b": out += "\b"; break;
			case "f": out += "\f"; break;
			case "v": out += "\v"; break;
			case "0": out += "\0"; break;
			case "\\": out += "\\"; break;
			case "'": out += "'"; break;
			case '"': out += '"'; break;
			case "`": out += "`"; break;
			case "$": out += "$"; break;
			case "\n": break;
			case "\r": if (raw[i + 1] === "\n") i++; break;
			case "x": {
				const hex = raw.slice(i + 1, i + 3);
				if (/^[0-9a-fA-F]{2}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 2; }
				else out += next;
				break;
			}
			case "u": {
				if (raw[i + 1] === "{") {
					const close = raw.indexOf("}", i + 2);
					if (close !== -1) {
						out += String.fromCodePoint(parseInt(raw.slice(i + 2, close), 16));
						i = close;
						break;
					}
				}
				const hex = raw.slice(i + 1, i + 5);
				if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 4; }
				else out += next;
				break;
			}
			default: out += next; break;
		}
	}
	return out;
};

/** Advance past a `${ ... }` expression starting at the `{` index. */
const skipBracedExpr = (src: string, openBrace: number): number => {
	let depth = 1;
	let i = openBrace + 1;
	while (i < src.length && depth > 0) {
		const c = src[i];
		if (c === '"' || c === "'") {
			i++;
			while (i < src.length) {
				if (src[i] === "\\") { i += 2; continue; }
				if (src[i] === c) { i++; break; }
				i++;
			}
			continue;
		}
		if (c === "`") {
			i++;
			while (i < src.length) {
				if (src[i] === "\\") { i += 2; continue; }
				if (src[i] === "$" && src[i + 1] === "{") { i = skipBracedExpr(src, i + 1); continue; }
				if (src[i] === "`") { i++; break; }
				i++;
			}
			continue;
		}
		if (c === "{") depth++;
		else if (c === "}") depth--;
		i++;
	}
	return i;
};

/** Extract cooked static pieces (quasis) from a template literal starting at `` ` ``. */
const readTemplateQuasis = (src: string, tickPos: number): string[] => {
	const quasis: string[] = [];
	let i = tickPos + 1;
	let chunkStart = i;
	while (i < src.length) {
		const c = src[i];
		if (c === "\\") { i += 2; continue; }
		if (c === "`") {
			const cooked = decodeJsEscapes(src.slice(chunkStart, i));
			if (cooked) quasis.push(cooked);
			return quasis;
		}
		if (c === "$" && src[i + 1] === "{") {
			const cooked = decodeJsEscapes(src.slice(chunkStart, i));
			if (cooked) quasis.push(cooked);
			i = skipBracedExpr(src, i + 1);
			chunkStart = i;
			continue;
		}
		i++;
	}
	return quasis;
};

const isIdentChar = (codeUnit: number): boolean =>
	(codeUnit >= 48 && codeUnit <= 57) ||
	(codeUnit >= 65 && codeUnit <= 90) ||
	(codeUnit >= 97 && codeUnit <= 122) ||
	codeUnit === 95 || codeUnit === 36;

/** Keys reachable through a helper call. */
const reached = new Set<string>();
/** Fragment keys the runtime table can substitute. */
const fragKeys = new Set<string>();

const PREFIX = "__omp_i18n_";
for (let pos = code.indexOf(PREFIX, bodyStart); pos !== -1; pos = code.indexOf(PREFIX, pos + PREFIX.length)) {
	if (pos > 0 && isIdentChar(code.charCodeAt(pos - 1))) continue;
	const after = pos + PREFIX.length;
	let kind: "t" | "block" | "f" | null = null;
	let argOpen = -1;
	if (code.startsWith("t(", after)) { kind = "t"; argOpen = after + 2; }
	else if (code.startsWith("f(", after)) { kind = "f"; argOpen = after + 2; }
	else if (code.startsWith("block(", after)) { kind = "block"; argOpen = after + 6; }
	else continue;

	while (argOpen < code.length && (code[argOpen] === " " || code[argOpen] === "\t")) argOpen++;
	const ch = code[argOpen];
	if (ch === '"' || ch === "'") {
		const lit = readStringLiteral(code, argOpen);
		if (lit) reached.add(lit.value);
	} else if (kind === "f" && ch === "`") {
		for (const q of readTemplateQuasis(code, argOpen)) fragKeys.add(q);
	}
}

const usable = (key: string): boolean => reached.has(key) || fragKeys.has(key);
const orphans = Object.keys(runtimeDict).filter(k => !usable(k));

console.log(`runtime dictionary keys: ${Object.keys(runtimeDict).length}`);
console.log(`  reachable via helper: ${reached.size}`);
console.log(`  wrapped-template fragments: ${fragKeys.size}`);
console.log(`  orphan (translated but unreachable): ${orphans.length}`);

if (orphans.length > 0) {
	console.log("\nSample orphans:");
	for (const k of orphans.slice(0, 20)) console.log(`  ${JSON.stringify(k.slice(0, 90))}`);
}

if (jsonArg) {
	fs.writeFileSync(jsonArg, JSON.stringify({ orphans, reached: [...reached], fragKeys: [...fragKeys] }, null, 2));
	console.log(`\n→ ${jsonArg}`);
}

process.exit(0);
