import { resolveAnchorSpellings, compileLooseAnchor, indexProbes } from "./loose-anchor";
import { locateTemplates } from "./patch-templates";

type Spelling = { find: string; replace: string };
type Patch = Spelling & { name: string; alts?: Spelling[]; all?: boolean };

type Input = { code: string; patches: Patch[]; dict: Record<string, string>; wrap: string };

const matchText = ({ code, patches, dict, wrap }: Input) => {
	const started = performance.now();
	const probes = new Set(patches.flatMap(patch => [patch, ...(patch.alts ?? [])])
		.map(spelling => compileLooseAnchor(spelling.find).probe));
	const positions = indexProbes(code, probes);
	const matches = new Map<string, ReturnType<typeof resolveAnchorSpellings>>();
	for (const patch of patches) {
		matches.set(patch.name, resolveAnchorSpellings(code, [patch, ...(patch.alts ?? [])], patch.all, positions));
	}
	// Concatenated hints are invisible to the literal scan; wrap those templates
	// so the runtime fragment translator can finish the job.
	const { ops: tmplOps, missing: tmplMissing } = locateTemplates(code);
	for (const missing of tmplMissing) console.warn(`template target skipped: ${missing}`);

	// Styled inline spans: `{s:"muted",t:"navigate"}`.
	//
	// `t` is already a display key, but these values are lowercase words
	// (`navigate`, `select`, `cancel`) and the same literal also appears in
	// protocol positions — `"sec-fetch-mode":"navigate"` in the browser headers,
	// `new Event("navigate")`, `"popstate"` dispatch. One protocol occurrence
	// bans the key wholesale, so the hint bar rendered half in English while the
	// dictionary had every translation.
	//
	// A `{s:…,t:…}` pair is unambiguous: `s` is a style name, so this object is a
	// rendered span. Wrap those and nothing else.
	const spanOps: { start: number; end: number; wrap: string | null; kind: "literal"; name?: string }[] = [];
	for (const m of code.matchAll(/\{s:"[a-z][a-z ]*",t:"((?:[^"\\]|\\.){1,80})"\}/g)) {
		const raw = m[1];
		if (!/[A-Za-z]{2,}/.test(raw)) continue;
		const prefixLen = m[0].indexOf('t:"') + 't:"'.length;
		const start = (m.index ?? 0) + prefixLen;
		spanOps.push({ start, end: start + raw.length, wrap, kind: "literal", name: `span:${raw}` });
	}
	if (spanOps.length > 0) console.log(`styled span literals: ${spanOps.length} site(s)`);

	// Panel/table headings spelled as a bare `head:"Word"`.
	//
	// These are single words, so the scan classifies them as data tokens, and
	// the same string almost always appears somewhere else in the bundle as a
	// protocol value — one such occurrence bans the key wholesale and the
	// heading stays English (`/hotkeys` Key/Action, usage/pause/agent panels).
	// `head:` is unambiguous though: in this bundle it is always a rendered
	// heading, never a lookup key. Wrapping the literal is therefore safe and
	// needs no anchor per heading, so new panels are covered automatically.
	// Settings option labels (`options:[{value:"unicode",label:"Unicode"}]`).
	//
	// The scan wraps most of them, but a label whose literal also appears in a
	// data position elsewhere (a provider id, a wire token) gets banned wholesale
	// and the row then renders the raw value: `符号预设  Unicode`. `label` inside
	// an `options:` array is unambiguously a display string, so wrap it
	// regardless of what the key does elsewhere.
	const optionLabelOps: { start: number; end: number; wrap: string | null; kind: "literal"; name?: string }[] = [];
	for (const m of code.matchAll(/options:\[((?:\{[^{}]*\},?)+)\]/g)) {
		const blockStart = (m.index ?? 0) + m[0].indexOf(m[1]);
		const block = m[1];
		for (const lm of block.matchAll(/(?<![A-Za-z0-9_$])label:"((?:[^"\\]|\\.){1,80})"/g)) {
			const text = lm[1];
			if (!Object.hasOwn(dict, text)) continue;
			if (!/[A-Za-z]{2,}/.test(text)) continue;
			const start = blockStart + (lm.index ?? 0) + "label:".length;
			optionLabelOps.push({ start, end: start + lm[0].length - "label:".length, wrap, kind: "literal", name: `option:${text}` });
		}
	}
	if (optionLabelOps.length > 0) console.log(`option labels: ${optionLabelOps.length} site(s)`);

	const headOps: { start: number; end: number; wrap: string | null; kind: "literal"; name?: string }[] = [];
	for (const m of code.matchAll(/(?<![A-Za-z0-9_$])head:"((?:[A-Za-z][A-Za-z \/&'-]{0,40}))"/g)) {
		const text = m[1];
		if (!Object.hasOwn(dict, text)) continue;
		const start = (m.index ?? 0) + "head:".length;
		headOps.push({ start, end: start + m[0].length - "head:".length, wrap, kind: "literal", name: `head:${text}` });
	}
	if (headOps.length > 0) console.log(`head literals: ${headOps.length} site(s)`);

	if (process.env.OMP_ZH_PROFILE === "1") console.error(`  [profile] text: ${(performance.now() - started).toFixed(0)}ms`);
	return { matches, tmplOps, headOps, spanOps, optionLabelOps };
};

export type TextMatches = ReturnType<typeof matchText>;

self.onmessage = ({ data }: MessageEvent<Input>) => self.postMessage(matchText(data));
