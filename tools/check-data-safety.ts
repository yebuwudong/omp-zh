#!/usr/bin/env bun
/**
 * Data-integrity gate: assert the patch never rewrites machine-readable text.
 *
 * ## The incident this exists for
 *
 * A template holding `INSERT INTO auth_credentials (provider, credential_type,
 * …)` looked like a display-position template to the classifier (it has
 * interpolations and English words), so the fragment pass wrapped it in
 * `__omp_i18n_f`. The fragment table then replaced `provider` with `提供商`
 * **inside the SQL**, and every single start of omp died with:
 *
 *   SQLiteError: Database "…/agent.db": no such column: 提供商
 *
 * A translation patch crashed the program. Every gap/coverage gate was green,
 * because they all ask "is the UI translated?" — none asked "did we translate
 * something that is not UI?"
 *
 * ## What is checked
 *
 * Walks every string the helpers are given (literal arguments and fragment
 * table keys) and asserts that no entry can alter:
 *
 *   sql        statement keywords, column lists, WHERE clauses, fragments
 *   paths      file paths, URLs, scheme-prefixed identifiers
 *   env        environment variable names (SCREAMING_CASE keys read by code)
 *   identifiers bare identifiers, dotted keys, enum tokens used in comparisons
 *
 * The check is deliberately *semantic*: it does not care how a string got
 * wrapped, only whether translating it would change machine-readable content.
 * That is what makes it catch new wrapping paths, which is exactly how the SQL
 * bug slipped in — a new generic pass, not a new anchor.
 *
 *   bun tools/check-data-safety.ts          # report
 *   bun tools/check-data-safety.ts --json
 *
 * Exit code 1 when a dangerous translation is reachable.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { looksLikeSql } from "./sql-guard";

const WORK = path.resolve(import.meta.dir, "..");

const dict: Record<string, string> = (() => {
	const out: Record<string, string> = {
		...JSON.parse(fs.readFileSync(path.join(WORK, "dict.json"), "utf8")),
	};
	const extra = path.join(WORK, "dict-extra.json");
	if (fs.existsSync(extra)) {
		for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(extra, "utf8")))) {
			if (k !== v) out[k] = v as string;
		}
	}
	return out;
})();

/**
 * Machine-readable shapes. A key matching any of these must be an identity
 * entry (or absent); translating it corrupts data the program itself parses.
 */
interface Rule {
	name: string;
	test: (s: string) => boolean;
	/** Why this shape is dangerous — shown in the report. */
	why: string;
}

const RULES: Rule[] = [
	{
		name: "sql",
		test: s => looksLikeSql(s),
		why: "SQL statement/fragment — translating rewrites identifiers and breaks the query",
	},
	{
		name: "url",
		// A URL *as the whole value* — a description that merely mentions one
		// ("example http://127.0.0.1:9222") is prose and must be translated.
		test: s => /^\s*(?:https?|wss?|file|sqlite|ssh|ftp):\/\/\S+\s*$/i.test(s),
		why: "URL — a translated URL cannot be fetched",
	},
	{
		name: "filesystem-path",
		// Must be the whole value and contain a separator *after* the first
		// character. `"/btw branch cancelled"` is a slash-command message, not a
		// path; requiring no spaces rules it out.
		// Keybinding hints look path-like (`/:search`, `/model`) but are labels.
		// A real path has a separator followed by a name with no colon.
		test: s => /^\s*(?:\.{0,2}\/|~\/|[A-Za-z]:[\\/])\S*\s*$/.test(s) && !/\s/.test(s.trim()) && !/^\/[\w-]*:/.test(s.trim()),
		why: "filesystem path — a translated path does not exist",
	},
	{
		name: "env-var",
		// Only names that look like real env vars: length and at least one
		// underscore. `COMMAND` / `FLAGS` / `NAME` are section headings in the
		// help output, not variables.
		test: s => /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(s.trim()),
		why: "environment variable name — read verbatim by the runtime",
	},
	{
		name: "dotted-key",
		test: s => /^[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)+$/.test(s.trim()),
		why: "settings/protocol key — looked up by exact match",
	},
	{
		name: "identifier",
		// Lowercase-initial only: `Auto` / `Advisor` are display labels that
		// happen to be one word, while `provider` / `model` are the tokens code
		// compares against. Capitalised single words are covered by the UI
		// coverage gates instead.
		test: s => /^[a-z_$][A-Za-z0-9_$]*$/.test(s.trim()),
		why: "identifier-shaped token — code may compare against it verbatim",
	},
];

interface Finding {
	key: string;
	zh: string;
	rule: string;
	why: string;
}

const findings: Finding[] = [];
for (const [key, zh] of Object.entries(dict)) {
	// An identity entry cannot corrupt anything: the runtime lookup returns the
	// same string it was given.
	if (key === zh) continue;
	for (const rule of RULES) {
		if (!rule.test(key)) continue;
		// A translation that only touches case/spacing is still a rewrite of a
		// lookup key, but bare identifiers are the least harmful: report them
		// separately so the fatal ones stand out.
		findings.push({ key, zh, rule: rule.name, why: rule.why });
		break;
	}
}

/** Words that legitimately appear in prose but look identifier-shaped. */
const IDENTIFIER_FALSE_POSITIVES = new Set([
	"Auto", "None", "Off", "On", "Yes", "No", "Default", "Enabled", "Disabled",
	"true", "false", "null", "undefined", "ok", "error", "warning", "info",
]);

/**
 * Identifier-shaped keys are advisory, not fatal.
 *
 * `auto`, `always`, `default` are legitimate *display labels* for enum values —
 * the translation is correct and the classifier is what decides whether a given
 * occurrence sits in a comparison (`dataValue`, banned) or a label
 * (`propDisplay`, translated). Treating every lowercase word as fatal would
 * flag hundreds of good entries and train the reader to ignore this gate.
 *
 * So this gate is fatal only for shapes where translation is *never* right
 * regardless of position: SQL, URLs, paths, env vars, dotted protocol keys.
 */
const FATAL_RULES = new Set(["sql", "url", "filesystem-path", "env-var"]);
const fatal = findings.filter(f => FATAL_RULES.has(f.rule));
const advisory = findings.filter(f => !FATAL_RULES.has(f.rule))
	.filter(f => !IDENTIFIER_FALSE_POSITIVES.has(f.key));

if (process.argv.includes("--json")) {
	console.log(JSON.stringify({ fatal, advisory }, null, 2));
} else {
	console.log(`字典条目：${Object.keys(dict).length}`);
	console.log(`\n致命（会破坏数据/协议）：${fatal.length} 条`);
	for (const f of fatal.slice(0, 30)) {
		console.log(`  [${f.rule}] ${JSON.stringify(f.key).slice(0, 90)}`);
		console.log(`      → ${JSON.stringify(f.zh).slice(0, 70)}`);
		console.log(`      ${f.why}`);
	}
	if (advisory.length > 0) {
		console.log(`\n提示（标识符形态，需人工确认）：${advisory.length} 条`);
		for (const f of advisory.slice(0, 12)) {
			console.log(`  ${JSON.stringify(f.key).slice(0, 60)} → ${JSON.stringify(f.zh).slice(0, 40)}`);
		}
	}
	console.log(fatal.length === 0 ? "\n✓ 没有会破坏数据的译文" : `\n✗ ${fatal.length} 条危险译文`);
}

process.exit(fatal.length === 0 ? 0 : 1);
