/**
 * Minifier-proof anchor matching.
 *
 * The bundle is re-minified on every omp release and every internal
 * identifier is renamed (`Ke` -> `$e`, `KJr` -> `qZr`), so an anchor written
 * against one build stops matching the next. These helpers compile an anchor
 * into a regex in which every identifier-shaped token becomes a wildcard
 * capture, while string literals, punctuation and property names are matched
 * verbatim. The captured spellings are then substituted into the patch's
 * replacement text, so a rename adapts automatically instead of failing the
 * apply.
 */

const ID_START = /[A-Za-z_$]/;
const ID_CHAR = /[A-Za-z0-9_$]/;

const JS_KEYWORDS = new Set((
	"function return if else let var const new typeof instanceof in of true false null undefined " +
	"this void delete await async for while do switch case break continue throw try catch finally " +
	"yield class extends super default export import from"
).split(/\s+/));

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Index of the `}` matching the `{` at `open` (string/backtick aware). */
export const matchingBrace = (text: string, open: number): number => {
	let depth = 0;
	for (let i = open; i < text.length; i++) {
		const c = text[i];
		if (c === '"' || c === "'" || c === "`") {
			i++;
			while (i < text.length) {
				if (text[i] === "\\") { i += 2; continue; }
				if (text[i] === c) break;
				i++;
			}
			continue;
		}
		if (c === "{") depth++;
		else if (c === "}") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
};

export interface LoosePattern {
	regex: RegExp;
	/** Identifier spellings captured, in group order. */
	names: string[];
	/**
	 * Longest verbatim run inside the pattern (a string or template chunk).
	 *
	 * The pattern must match a substring of the bundle that contains this text
	 * literally, so its occurrences are the only places a match can start near.
	 * Scanning 20 MB once per anchor cost ~280 ms; starting from these positions
	 * costs about a millisecond and finds the same hits.
	 */
	probe: string;
	probeAt: number;
	chunks: string[];
}

/**
 * Compile an anchor into a wildcard regex. Non-identifier identifiers after a
 * dot and JS keywords stay verbatim; every other identifier-shaped token
 * becomes a capture group. Template literals are walked so `${...}`
 * interpolations are wildcarded too, while their literal text stays exact.
 */
export const compileLooseAnchor = (find: string): LoosePattern => {
	const out: string[] = [];
	const names: string[] = [];
	let probe = "";
	let probeAt = 0;
	const chunks: string[] = [];
	/** Remember a verbatim run long enough to be worth an `indexOf` absence check. */
	const offerChunk = (text: string): void => {
		if (text.length >= 6 && !chunks.includes(text)) chunks.push(text);
	};
	/** Record a verbatim run as the probe candidate, keeping its offset in `find`. */
	const offerProbe = (text: string, at: number): void => {
		offerChunk(text);
		if (text.length > probe.length) {
			probe = text;
			probeAt = at;
		}
	};
	let i = 0;
	while (i < find.length) {
		const c = find[i];
		if (c === '"' || c === "'") {
			let j = i + 1;
			while (j < find.length) {
				if (find[j] === "\\") { j += 2; continue; }
				if (find[j] === c) { j++; break; }
				j++;
			}
			out.push(escapeRe(find.slice(i, j)));
			offerProbe(find.slice(i, j), i);
			i = j;
		} else if (c === "`") {
			let j = i + 1;
			// Start of the verbatim chunk being accumulated; every chunk is a
			// probe candidate, because the literal text around an interpolation
			// is usually the most distinctive part of a template anchor.
			let chunkAt = i + 1;
			let closed = false;
			while (j < find.length) {
				if (find[j] === "\\") { j += 2; continue; }
				if (find[j] === "`") {
					// Only the first chunk carries the opening backtick; chunks
					// after an interpolation start with their own text.
					out.push(escapeRe(`${chunkAt === i + 1 ? "`" : ""}${find.slice(chunkAt, j)}${"`"}`));
					offerProbe(find.slice(chunkAt, j), chunkAt);
					j++;
					closed = true;
					break;
				}
				if (find[j] === "$" && find[j + 1] === "{") {
					out.push(escapeRe(`${chunkAt === i + 1 ? "`" : ""}${find.slice(chunkAt, j)}${"${"}`));
					offerProbe(find.slice(chunkAt, j), chunkAt);
					const close = matchingBrace(find, j + 1);
					// An anchor may cut a `${...}` short (it only has to be a
					// substring of the bundle). Compile whatever follows as the
					// expression body and stop — there is no closing brace to
					// consume.
					if (close === -1) {
						const inner = compileLooseAnchor(find.slice(j + 2));
						out.push(inner.regex.source);
						names.push(...inner.names);
						// A literal inside the interpolation is just as verbatim as
						// one outside it, so it can serve as the probe too.
						offerProbe(inner.probe, j + 2 + inner.probeAt);
						for (const chunk of inner.chunks) offerChunk(chunk);
						j = find.length;
						chunkAt = j;
						break;
					}
					const inner = compileLooseAnchor(find.slice(j + 2, close));
					out.push(inner.regex.source);
					names.push(...inner.names);
					offerProbe(inner.probe, j + 2 + inner.probeAt);
					for (const chunk of inner.chunks) offerChunk(chunk);
					out.push("}");
					j = close + 1;
					chunkAt = j;
					continue;
				}
				j++;
			}
			if (!closed && chunkAt < find.length) {
				out.push(escapeRe(find.slice(chunkAt)));
				offerProbe(find.slice(chunkAt), chunkAt);
			}
			i = j;
		} else if (c === "." && i + 1 < find.length && ID_START.test(find[i + 1])) {
			// Member chain: `.a.b.c` — the whole chain is one wildcard-sized
			// token. A refactor can replace `this.deps.agentId` with
			// `this.#g.agentId`, and anchoring on the property name would
			// break; capturing the chain keeps the surrounding literals exact.
			let j = i;
			while (j < find.length && find[j] === "." && j + 1 < find.length && ID_START.test(find[j + 1])) {
				j++;
				while (j < find.length && ID_CHAR.test(find[j])) j++;
				if (find[j] === "#") { j++; while (j < find.length && ID_CHAR.test(find[j])) j++; }
			}
			const chain = find.slice(i, j);
			out.push("(\\.[A-Za-z0-9_$#.]+)");
			names.push(chain);
			i = j;
		} else if (c === "#" && i + 1 < find.length && ID_START.test(find[i + 1])) {
			// Private fields (`#y`) are one token: the minifier may rename the
			// name, so capture `#name` as a unit and let renameTokens map it.
			let j = i + 1;
			while (j < find.length && ID_CHAR.test(find[j])) j++;
			const word = find.slice(i, j);
			out.push("(#[A-Za-z_$][A-Za-z0-9_$]*)");
			names.push(word);
			i = j;
		} else if (ID_START.test(c)) {
			let j = i;
			while (j < find.length && ID_CHAR.test(find[j])) j++;
			const word = find.slice(i, j);
			const prev = i > 0 ? find[i - 1] : "";
			if (prev === "." || JS_KEYWORDS.has(word)) out.push(word);
			else { out.push("([A-Za-z_$][A-Za-z0-9_$]*)"); names.push(word); }
			i = j;
		} else {
			out.push(escapeRe(c));
			i++;
		}
	}
	return { regex: new RegExp(out.join(""), "g"), names, probe, probeAt, chunks };
};

/** Replace identifier-shaped tokens word-boundary-safely. */
export const renameTokens = (text: string, renames: Map<string, string>): string => {
	const names = [...renames].filter(([from, to]) => from !== to).map(([from]) => from)
		.sort((a, b) => b.length - a.length);
	if (!names.length) return text;
	// One pass prevents o→r, r→s from accidentally rewriting o into s too.
	// Member chains/private fields include their own leading punctuation.
	const pattern = names.map(from => from.startsWith(".") || from.startsWith("#")
		? `${escapeRe(from)}(?![A-Za-z0-9_$])`
		: `(?<![A-Za-z0-9_$])${escapeRe(from)}(?![A-Za-z0-9_$])`).join("|");
	return text.replace(new RegExp(pattern, "g"), from => renames.get(from)!);
};

export interface LooseHit {
	start: number;
	end: number;
	/** Captured identifier spellings, old anchor name -> current bundle name. */
	renames: Map<string, string>;
}

/** Index all anchor probes together. Hash collisions are checked against the full spelling. */
export const indexProbes = (code: string, probes: Set<string>) => {
	const positions = new Map<string, number[]>();
	const buckets: { probe: string; hits: number[] }[][] = new Array(65536);
	const hash = (text: string, i: number) =>
		((text.charCodeAt(i) * 131 + text.charCodeAt(i + 1)) * 131 + text.charCodeAt(i + 2)) & 65535;
	for (const probe of probes) {
		if (probe.length < 3) continue;
		const hits: number[] = [];
		positions.set(probe, hits);
		const bucket = buckets[hash(probe, 0)] ??= [];
		bucket.push({ probe, hits });
	}
	for (let i = 0; i + 2 < code.length; i++) {
		const bucket = buckets[hash(code, i)];
		if (!bucket) continue;
		for (const { probe, hits } of bucket) {
			if (code.startsWith(probe, i)) hits.push(i);
		}
	}
	return positions;
};

/**
 * Match `find` against `code` allowing identifier renames. Returns every hit
 * with its rename map; an empty result means no structural match.
 */
/** Positions of a probe in the bundle; one `indexOf` sweep, shared by the exact and loose passes. */
export const probeOccurrences = (code: string, probe: string): number[] => {
	const out: number[] = [];
	if (!probe) return out;
	for (let at = code.indexOf(probe); at !== -1; at = code.indexOf(probe, at + 1)) out.push(at);
	return out;
};

export const matchLoose = (
	code: string,
	find: string,
	pattern?: LoosePattern,
	occurrences?: readonly number[],
): LooseHit[] => {
	const { regex, names, probe } = pattern ?? compileLooseAnchor(find);
	const hits: LooseHit[] = [];
	const seen = new Set<number>();
	const scan = (from: number, to: number): void => {
		for (const m of code.slice(from, to).matchAll(regex)) {
			const start = from + (m.index ?? 0);
			if (seen.has(start)) continue;
			seen.add(start);
			const renames = new Map<string, string>();
			for (let g = 0; g < names.length; g++) {
				const captured = m[g + 1];
				if (captured && !renames.has(names[g])) renames.set(names[g], captured);
			}
			hits.push({ start, end: start + m[0].length, renames });
		}
	};
	const result = (): LooseHit[] => hits.sort((a, b) => a.start - b.start);
	// Without a long literal there is nothing to probe: the wildcard regex has
	// to see the whole bundle. Short patterns are rare (mostly punctuation
	// tables) and cheap to scan, so this stays a one-off cost.
	// A pattern with no literal longer than two characters (`"dim"`, `"on"`)
	// still has a probe; it is just too common to be selective, so the windows
	// get cheap and small rather than disappearing. Thousands of occurrences
	// would overlap into a full scan, so degenerate cases scan once instead.
	if (probe.length < 2) {
		scan(0, code.length);
		return result();
	}
	const at = occurrences ?? probeOccurrences(code, probe);
	// The probe is a verbatim part of the pattern, so a bundle without it
	// cannot hold a match. This is the common case for an alternative spelling
	// written from an older release, and skipping it avoids a full scan.
	if (at.length === 0) return [];
	// Beyond a few thousand occurrences the windows tile the bundle, and one
	// scan is cheaper than thousands of slices.
	if (at.length > 4_096) {
		scan(0, code.length);
		return result();
	}
	// A match containing the probe starts within the pattern's own prefix of it,
	// and that prefix is bounded by the pattern text (wildcards expand, but a
	// minified identifier or member chain never grows into kilobytes). The hits
	// therefore lie inside a window around a probed position; the only question
	// is how to share a scanning budget when the probe is common.
	const pass = (budget: number): void => {
		const window = Math.max(512, Math.min(8_192, Math.floor(budget / at.length)));
		for (const pos of at)
			scan(Math.max(0, pos - window), Math.min(code.length, pos + probe.length + window));
	};
	// Two windows sized from the probe's own rarity rather than a flat budget.
	pass(1 << 20);
	if (hits.length > 0) return result();
	// A rare probe is cheap to widen around, which covers a pattern whose
	// wildcards expanded more than its text suggests.
	if (at.length <= 8) {
		for (const pos of at) scan(Math.max(0, pos - 262_144), Math.min(code.length, pos + probe.length + 262_144));
	}
	return result();
};

/** Human-readable rename summary for logs (`$3e→Sje`). */
export const describeRenames = (renames: Map<string, string>): string =>
	[...renames].filter(([a, b]) => a !== b).map(([a, b]) => `${a}→${b}`).join(", ");

/** Prefer a unique alternative over an ambiguous wildcard; keep ambiguity for callers to reject. */
export const resolveAnchorSpellings = (
	code: string,
	spellings: readonly { find: string; replace: string }[],
	all = false,
	positions?: Map<string, number[]>,
): { start: number; end: number; replace: string; adapted: string }[] => {
	// Compile once per spelling and reuse the probe positions: the exact pass
	// pins a match start arithmetically from them, the loose pass scans around
	// them, and one `indexOf` sweep over the bundle serves both.
	const prepared = spellings.filter(sp => sp.find).map(spelling => {
		const pattern = compileLooseAnchor(spelling.find);
		return { spelling, pattern, occurrences: positions?.get(pattern.probe) ?? probeOccurrences(code, pattern.probe) };
	});
	for (const { spelling, pattern, occurrences } of prepared) {
		if (pattern.probe.length < 2) {
			const exact: { start: number; end: number; replace: string; adapted: string }[] = [];
			for (let at = code.indexOf(spelling.find); at !== -1; at = code.indexOf(spelling.find, at + spelling.find.length))
				exact.push({ start: at, end: at + spelling.find.length, replace: spelling.replace, adapted: "" });
			if (exact.length > 0) return exact;
			continue;
		}
		const exact: { start: number; end: number; replace: string; adapted: string }[] = [];
		for (const at of occurrences) {
			// An exact match contains the probe verbatim at this offset, so its
			// start is arithmetic — no scan of the whole bundle per spelling.
			const start = at - pattern.probeAt;
			if (start >= 0 && code.startsWith(spelling.find, start))
				exact.push({ start, end: start + spelling.find.length, replace: spelling.replace, adapted: "" });
		}
		if (exact.length > 0) return exact;
	}
	let ambiguous: ReturnType<typeof resolveAnchorSpellings> = [];
	for (const { spelling, pattern, occurrences } of prepared) {
		const hits = matchLoose(code, spelling.find, pattern, occurrences).map(h => ({
			start: h.start, end: h.end,
			replace: renameTokens(spelling.replace, h.renames),
			adapted: describeRenames(h.renames),
		}));
		if (hits.length === 1 || (all && hits.length > 0)) return hits;
		if (ambiguous.length === 0 && hits.length > 1) ambiguous = hits;
	}
	return ambiguous;
};
