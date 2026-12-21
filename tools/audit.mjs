import { readFileSync } from "node:fs";
import { getOxc } from "./fast-ast";

// Avoid materializing every identifier when no helper has an identifier neighbour.
// Decode Unicode escapes first so escaped names get the same AST check.
function mayHaveGluedNames(code, helpers) {
	const decoded = code.replace(/\\u(?:([\da-f]{4})|\{([\da-f]+)\})/gi, (_, fixed, braced) => {
		const value = Number.parseInt(fixed ?? braced, 16);
		return value <= 0x10ffff ? String.fromCodePoint(value) : _;
	});
	const adjacent = /[\w$\u0080-\uffff]/;
	const prefix = "__omp";
	for (let at = decoded.indexOf(prefix); at !== -1; at = decoded.indexOf(prefix, at + 1)) {
		for (const helper of helpers) {
			if (!decoded.startsWith(helper, at)) continue;
			if (adjacent.test(decoded.charAt(at - 1)) || adjacent.test(decoded.charAt(at + helper.length))) return true;
		}
	}
	return false;
}

export function auditSource(code, helpers, lazy) {
	const { parseSync, Visitor, experimentalGetLazyVisitor } = getOxc();
	const [translate, block] = helpers;
	const prologueEnd = code.indexOf("\n// @bun");
	const calls = [];
	const stray = [];
	const gluedNames = [];
	const helperArgs = new Set();

	function call(node) {
		if (node.start < prologueEnd) return;
		// Parentheses and escaped names can also start a helper call.
		if (!"_(\\".includes(code[node.start])) return;
		const name = node.callee.name;
		if (name !== translate && name !== block) return;
		for (const arg of node.arguments) helperArgs.add(arg.start);
		const arg = node.arguments[0];
		const value = arg?.type === (lazy ? "StringLiteral" : "Literal") && typeof arg.value === "string" ? arg.value : null;
		calls.push([node.start, name, value]);
	}
	function literal(node) {
		if (node.start < prologueEnd || (!lazy && typeof node.value !== "string")) return;
		// Escaped CJK in upstream literals is allowed. Inspect the original spelling.
		if (/[\u4e00-\u9fff]/.test(code.slice(node.start, node.end)) && !helperArgs.has(node.start)) stray.push(node.start);
	}
	function identifier(node) {
		if (node.end - node.start < translate.length) return;
		const name = node.name;
		if (name.includes("__omp") && !helpers.includes(name) && helpers.some(helper => name.includes(helper))) {
			gluedNames.push(`${name} @${node.start}`);
		}
	}
	const result = parseSync("cli.js", code, { sourceType: "module", preserveParens: false, experimentalLazy: lazy });
	const parseErrors = result.errors.length;
	if (lazy) {
		try {
			const LazyVisitor = experimentalGetLazyVisitor();
			const visitors = { CallExpression: call, StringLiteral: literal };
			if (mayHaveGluedNames(code, helpers)) {
				Object.assign(visitors, {
					IdentifierReference: identifier, IdentifierName: identifier,
					BindingIdentifier: identifier, LabelIdentifier: identifier,
				});
			}
			result.visit(new LazyVisitor(visitors));
		} finally {
			result.dispose();
		}
	} else {
		new Visitor({ CallExpression: call, Literal: literal, Identifier: identifier }).visit(result.program);
	}
	return { parseErrors, calls, stray, gluedNames };
}

if (!globalThis.Bun && process.argv[2] === "--audit") {
	const code = readFileSync(0, "utf8");
	process.stdout.write(JSON.stringify(auditSource(code, process.argv.slice(3), true)));
}
