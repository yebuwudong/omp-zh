#!/usr/bin/env bun
/**
 * Runtime assertions for the render-time UI translation layer.
 *
 * The patcher injects a small runtime layer into the bundle prologue:
 *   __omp_i18n_ui    — exact + whitespace + {{placeholder}} template lookup
 *   __omp_i18n_ur    — renderer wrapper: content-kind suppression and
 *                      display-prop translation
 *
 * This test executes the shipped prologue in-process and checks that dynamic
 * labels, modal titles, placeholder templates, whitespace preservation,
 * content suppression (md/code/user input) and OMP_ZH=0 all behave.
 *
 *   bun tools/test-render-hooks.ts
 *   OMP_ZH=0 bun tools/test-render-hooks.ts
 */

import { readPrologueFast, resolveCliFast } from "./fast-ast";

const CLI = resolveCliFast();
const prologue = readPrologueFast(CLI);
if (!prologue) {
	console.error("FAIL: runtime prologue not found — bundle not patched?");
	process.exit(1);
}
const helpers = new Function(`${prologue}; return {
	ui: __omp_i18n_ui,
	render: __omp_i18n_ur,
	cli: __omp_ui_uct,
	dict: __omp_i18n_d,
	templates: __omp_i18n_ut
};`)() as {
	ui: (s: unknown) => unknown;
	render: (node: unknown, fn: (node: any, ctx: unknown) => unknown) => (node: any, ctx: unknown) => unknown;
	cli: (s: string) => string;
	dict: Record<string, string>;
	templates: [string, string, Record<string, string>][];
};

const off = process.env.OMP_ZH === "0";
let failed = 0;
const check = (name: string, got: unknown, want: unknown): void => {
	const ok = got === want;
	if (!ok) failed++;
	console.log(`  ${ok ? "ok  " : "FAIL"} ${name}: got ${JSON.stringify(got)}${ok ? "" : ` want ${JSON.stringify(want)}`}`);
};

console.log(`bundle: ${CLI}`);
console.log(`OMP_ZH=0 kill switch active: ${off}`);

// Dynamic display labels and modal titles: exact dictionary lookup at the
// render boundary, independent of call-site anchors.
const settingsZh = helpers.dict.Settings;
check("dynamic label Settings", helpers.ui("Settings"), off ? "Settings" : settingsZh);
check("dynamic label cancel", helpers.ui("cancel"), off ? "cancel" : helpers.dict.cancel);
check("dynamic label save", helpers.ui("save"), off ? "save" : helpers.dict.save);
check("idempotent lookup", helpers.ui(helpers.ui("Settings")), off ? "Settings" : settingsZh);
check("non-string unchanged", helpers.ui(123), 123);
check("empty string unchanged", helpers.ui(""), "");

// Whitespace around a display key is preserved when the core resolves.
check("whitespace preserved", helpers.ui("  Settings  "), off ? "  Settings  " : `  ${settingsZh}  `);

// Placeholder templates (e.g. `{{count}} issues`) translate with the dynamic
// captures kept intact.
const tplEntry = Object.entries(helpers.dict).find(([en, zh]) => {
	if (!en.includes("{{") || !zh.includes("{{")) return false;
	const names = [...en.matchAll(/\{\{([A-Za-z0-9_]+)\}\}/g)].map(m => m[1]);
	return names.some(n => zh.includes(`{{${n}}}`));
});
check("placeholder template dictionary present", Boolean(tplEntry), true);
if (tplEntry) {
	const [en, zh] = tplEntry;
	const filled = en.replace(/\{\{[A-Za-z0-9_]+\}\}/g, "7");
	const wantZh = zh.replace(/\{\{[A-Za-z0-9_]+\}\}/g, "7");
	check("placeholder template lookup", helpers.ui(filled), off ? filled : wantZh);
}
check("runtime template descriptors loaded", helpers.templates.length > 0, true);
check(
	"CLI help heading translated",
	helpers.cli("USAGE\n"),
	off ? "USAGE\n" : `${helpers.dict.USAGE}\n`,
);
const helpLine = `  --provider-session-id=<value>    ${"Reuse a provider-side session ID for continuity and cache scoping"}`;
check(
	"CLI help line description translated",
	helpers.cli(helpLine),
	off ? helpLine : `  --provider-session-id=<value>    ${helpers.dict["Reuse a provider-side session ID for continuity and cache scoping"]}`,
);

// Renderer boundary: text/UI chrome nodes get display props translated, while
// content kinds (md/code) and user input (`text` prop of input/editor) stay raw.
const renderText = (props: unknown) => {
	const node = { kind: "text", props: () => props };
	const fn = helpers.render(
	node,
	(n: any) => {
		const p = n.props();
		return p.spans ? `${p.text}|${p.spans.map((s: any) => s.t).join(",")}` : p.text;
	},
	);
	return fn(node, {} as unknown);
};
const textOut = renderText({ text: "Settings", spans: [{ s: "muted", t: "cancel" }] });
check(
	"text renderer props (text + spans)",
	textOut,
	off ? "Settings|cancel" : `${settingsZh}|${helpers.dict.cancel}`,
);

const mdNode = { kind: "md", props: () => ({ text: "Settings" }) };
let renderedMd = "";
helpers.render(mdNode, (n: any) => { renderedMd = n.props().text; })(mdNode, {});
check("content kind md suppressed", renderedMd, "Settings");

const codeNode = { kind: "code", props: () => ({ text: "Settings", title: "Settings" }) };
let renderedCode = "";
helpers.render(codeNode, (n: any) => {
	const p = n.props();
	renderedCode = `${p.title}|${p.text}`;
})(codeNode, {});
check("content kind code suppressed", renderedCode, "Settings|Settings");

const inputNode = { kind: "input", props: () => ({ text: "Settings", placeholder: "Settings" }) };
let renderedInput = "";
helpers.render(inputNode, (n: any) => {
	const p = n.props();
	renderedInput = `${p.text}|${p.placeholder}`;
})(inputNode, {});
check(
	"input keeps user text, translates placeholder",
	renderedInput,
	off ? "Settings|Settings" : `Settings|${settingsZh}`,
);

if (failed > 0) {
	console.error(`\n${failed} assertion(s) failed`);
	process.exit(1);
}
console.log("all render-hook assertions hold");
