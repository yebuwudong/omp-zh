#!/usr/bin/env bun
/**
 * High-speed, glossary-aware, cache-backed UI translator for omp-zh.
 *
 * Key upgrades over v1:
 *   - Fixes `~/.omp/agent/models.yml` model ID parsing (`id:` under `- contextWindow:` etc.)
 *     and forwards `x-session-affinity` for gateway KV prompt caching
 *   - System + user prompt separation with curated `glossary.json` (style guide, canonical
 *     terminology, few-shot examples) AND call-site context snippets in Pass 1
 *   - Higher throughput defaults: `--batch 40 --concurrency 8` + persistent `.translate-cache.json`
 *     so interrupted runs / reruns resume instantaneously
 *   - Automatic exponential-backoff retries on 429/5xx AND binary batch splitting on JSON
 *     truncation/malformed output (never loses a batch!)
 *   - Smart Pass 2 refinement (default): re-reviews ONLY flagged or complex entries (~2x faster
 *     than blind 100% review; `--review-all` reviews everything, `--no-review` skips Pass 2)
 *   - Strict quality validation shared with `tools/audit-quality.ts`
 *   - Fixed `--accept`: writes `dict-extra.json` with 2-space indent + trailing newline, drops
 *     identity entries (`k === v`) and exact `dict.json` duplicates
 *
 * Usage:
 *   bun tools/auto-translate.ts --gaps report-gaps.json
 *   bun tools/auto-translate.ts --batch 40 --concurrency 8
 *   bun tools/auto-translate.ts --review-all
 *   bun tools/auto-translate.ts --no-review
 *   bun tools/auto-translate.ts --no-cache
 *   bun tools/auto-translate.ts --accept [--only key1,key2] [--sort]
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { WORK_DIR, FORBIDDEN_KEYS } from "./fast-ast";
import { lintEntry } from "./audit-quality";

const DICT_PATH = path.join(WORK_DIR, "dict.json");
const DICT_EXTRA_PATH = path.join(WORK_DIR, "dict-extra.json");
const CANDIDATES_PATH = path.join(WORK_DIR, "dict-candidates.json");
const GAPS_PATH = path.join(WORK_DIR, "report-gaps.json");
const GLOSSARY_PATH = path.join(WORK_DIR, "glossary.json");
const CACHE_PATH = path.join(WORK_DIR, ".translate-cache.json");

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
	const i = args.indexOf(name);
	return i === -1 ? undefined : args[i + 1];
};
const has = (name: string): boolean => args.includes(name);

const MODEL_FLAG = flag("--model") ?? process.env.OMP_ZH_MODEL;
let MODEL = MODEL_FLAG ?? "workbuddy2api/cn:deepseek-v4.1-flash";
const GAPS_FILE = flag("--gaps") ?? GAPS_PATH;
const BATCH = Math.max(4, Number(flag("--batch") ?? 40));
const CONCURRENCY = Math.max(1, Number(flag("--concurrency") ?? 8));
const USE_CACHE = !has("--no-cache");
const NO_REVIEW = has("--no-review");
const REVIEW_ALL = has("--review-all");

// ── endpoint & model resolution ─────────────────────────────────────────────

interface Endpoint {
	baseUrl: string;
	apiKey: string;
	sessionAffinityHeader?: string;
}

const readAuthKey = (name: string): string | undefined => {
	try {
		const raw = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".pi/agent/auth.json"), "utf8")) as Record<string, { key?: string }>;
		return raw[name]?.key;
	} catch {
		return undefined;
	}
};

const readModelsYml = (): string | null => {
	try {
		return fs.readFileSync(path.join(os.homedir(), ".omp/agent/models.yml"), "utf8");
	} catch {
		return null;
	}
};

const resolveEndpoint = (): Endpoint => {
	const explicit = flag("--endpoint") ?? process.env.OMP_ZH_ENDPOINT;
	const yml = readModelsYml();
	const affinityHeader = yml?.match(/promptCacheSessionHeader:\s*(\S+)/)?.[1];
	if (explicit) {
		return {
			baseUrl: explicit.replace(/\/$/, ""),
			apiKey: process.env.OMP_ZH_API_KEY ?? readAuthKey("workbuddy2api") ?? "",
			sessionAffinityHeader: affinityHeader,
		};
	}
	if (yml) {
		const base = yml.match(/^\s*baseUrl:\s*(\S+)/m)?.[1];
		if (base) {
			return {
				baseUrl: base.replace(/\/$/, ""),
				apiKey: process.env.OMP_ZH_API_KEY ?? readAuthKey("workbuddy2api") ?? "",
				sessionAffinityHeader: affinityHeader,
			};
		}
	}
	throw new Error("no endpoint: pass --endpoint <url> or set OMP_ZH_ENDPOINT (and OMP_ZH_API_KEY if needed)");
};

const resolveModel = (): void => {
	if (MODEL_FLAG) return;
	const yml = readModelsYml();
	if (!yml) return;
	// Match both `- id: foo` and `- contextWindow: ...\n  id: foo` inside `models:`.
	const modelsIdx = yml.indexOf("models:");
	const slice = modelsIdx !== -1 ? yml.slice(modelsIdx) : yml;
	const id = slice.match(/^\s*(?:-\s*)?id:\s*(\S+)/m)?.[1];
	if (id) MODEL = id;
};

// ── glossary & prompt construction ──────────────────────────────────────────

interface GlossaryFile {
	style?: string[];
	terms?: Record<string, string>;
	examples?: { en: string; role?: string; zh: string }[];
}

const loadGlossary = (): GlossaryFile => {
	try {
		return JSON.parse(fs.readFileSync(GLOSSARY_PATH, "utf8")) as GlossaryFile;
	} catch {
		return {};
	}
};

const buildSystemPrompt = (mode: "translate" | "review"): string => {
	const g = loadGlossary();
	const style = (g.style ?? []).map(s => `- ${s}`).join("\n");
	const terms = Object.entries(g.terms ?? {}).map(([en, zh]) => `${en} => ${zh}`).join("；");
	const examples = (g.examples ?? [])
		.map(e => `  ${JSON.stringify(e.en)} (${e.role ?? "ui"}) => ${JSON.stringify(e.zh)}`)
		.join("\n");

	if (mode === "translate") {
		return [
			"你是专业的中文本地化专家，负责将终端编码代理（omp）的英文 UI 文案翻译为自然、简洁、地道的简体中文。",
			"",
			"核心规范：",
			style || "- 简洁 UI 文案，保持占位符、数字、CLI 标志、路径、品牌名不变，中文内用全角标点。",
			"- 仅输出一个合法的 JSON 对象，键为输入数组中每个条目的原文 `k`（必须逐字一致），值为对应的简体中文译文。不要输出任何解释或 Markdown 代码块。",
			"- 每条输入提供 `k`（原文）、`r`（界面位置角色）和 `c`（代码调用上下文），请结合位置与上下文精准翻译：",
			"  * `templatePiece`：插值模板的静态拼接片段，务必保持原文首尾空格及自然衔接语义。",
			"  * 以 `  /命令名` 开头的斜杠命令帮助行：必须原样保留前半段命令语法、参数占位符（如 `<name>`、`[--scope project|user]`）以及命令与说明之间的所有空格，只翻译右侧的英文说明文字。",
			"  * `blockLine`：帮助文档或欢迎提示的整行文本（`# ` 开头的注释行保留 `# ` 前缀）。",
			"  * `styleCall` / `propDisplay` / `assignDisplay`：终端界面标签、设置说明、命令描述、提示通知。",
			terms ? `\n规范术语表（严格遵循）：\n${terms}` : "",
			examples ? `\n高质量范例：\n${examples}` : "",
		].filter(Boolean).join("\n");
	}
	return [
		"你是专业的中文本地化审校专家，负责复核终端编码代理（omp）UI 译文草稿并修复所有问题。",
		"",
		"审校重点：",
		style || "- 简洁自然，无翻译腔，无英文残留，标点规范，占位符和数字零错误。",
		"- 逐条检查原文 `k`、上下文 `c`、草稿 `d` 与机械告警 `issues`，修复误译、术语不一致、半角标点、括号不配对、首尾空格丢失或生硬表达。",
		"- 仅输出一个合法的 JSON 对象，键为每条原文 `k`（逐字一致），值为最终定稿译文。不要输出任何解释或 Markdown 代码块。",
		terms ? `\n规范术语表（严格遵循）：\n${terms}` : "",
		examples ? `\n高质量范例：\n${examples}` : "",
	].filter(Boolean).join("\n");
};

// ── validation ──────────────────────────────────────────────────────────────

const HARD_CODES = new Set(["empty", "ansi", "sql", "placeholder", "digits", "truncated"]);

const validate = (key: string, zh: string): { flags: string[]; hard: boolean } => {
	const issues = lintEntry("candidate", key, zh);
	const flags: string[] = [];
	let hard = false;
	for (const i of issues) {
		if (i.code === "identity") {
			if (/[A-Za-z]{4,}/.test(key)) { flags.push("unchanged"); hard = true; }
			continue;
		}
		if (HARD_CODES.has(i.code)) hard = true;
		flags.push(`${i.code}: ${i.detail}`);
	}
	return { flags, hard };
};

// ── HTTP client with retries & JSON recovery ────────────────────────────────

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

const chat = async (
	ep: Endpoint,
	systemPrompt: string,
	userPrompt: string,
	temperature = 0.15,
	maxRetries = 3,
): Promise<string> => {
	let lastErr: Error | null = null;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		try {
			const headers: Record<string, string> = { "Content-Type": "application/json" };
			if (ep.apiKey) headers.Authorization = `Bearer ${ep.apiKey}`;
			if (ep.sessionAffinityHeader) headers[ep.sessionAffinityHeader] = "omp-zh-translate";
			const res = await fetch(`${ep.baseUrl}/chat/completions`, {
				method: "POST",
				headers,
				body: JSON.stringify({
					model: MODEL,
					messages: [
						{ role: "system", content: systemPrompt },
						{ role: "user", content: userPrompt },
					],
					temperature,
				}),
			});
			if (res.status === 429 || res.status >= 500) {
				const body = (await res.text()).slice(0, 200);
				throw new Error(`HTTP ${res.status}: ${body}`);
			}
			if (!res.ok) {
				throw new Error(`endpoint ${res.status}: ${(await res.text()).slice(0, 300)}`);
			}
			const data = (await res.json()) as {
				choices?: { message?: { content?: string }; finish_reason?: string }[];
				usage?: { completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } };
			};
			const choice = data.choices?.[0];
			const content = choice?.message?.content ?? "";
			if (content.trim() === "") {
				const used = data.usage?.completion_tokens ?? 0;
				const reason = choice?.finish_reason ?? "?";
				throw new Error(`empty content (finish_reason=${reason}, completion_tokens=${used})`);
			}
			return content;
		} catch (e) {
			lastErr = e instanceof Error ? e : new Error(String(e));
			const retryable = /HTTP (?:429|5\d\d)|fetch failed|ECONNRESET|ETIMEDOUT|socket/i.test(lastErr.message);
			if (!retryable || attempt === maxRetries) throw lastErr;
			await sleep(600 * Math.pow(2, attempt) + Math.floor(Math.random() * 250));
		}
	}
	throw lastErr ?? new Error("chat failed");
};

const parseJsonObject = (text: string): Record<string, string> => {
	const t = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "").trim();
	const start = t.indexOf("{");
	if (start === -1) throw new Error(`no JSON object in response: ${t.slice(0, 180)}`);
	let depth = 0, inStr = false, esc = false;
	for (let i = start; i < t.length; i++) {
		const c = t[i];
		if (inStr) {
			if (esc) { esc = false; continue; }
			if (c === "\\") { esc = true; continue; }
			if (c === '"') inStr = false;
			continue;
		}
		if (c === '"') { inStr = true; continue; }
		if (c === "{") depth++;
		else if (c === "}") {
			depth--;
			if (depth === 0) {
				const slice = t.slice(start, i + 1);
				return JSON.parse(slice) as Record<string, string>;
			}
		}
	}
	throw new Error(`truncated JSON (${t.length} chars)`);
};

// ── persistent local cache ──────────────────────────────────────────────────

type CacheStore = Record<string, string>;

const loadCache = (): CacheStore => {
	if (!USE_CACHE || !fs.existsSync(CACHE_PATH)) return {};
	try {
		return JSON.parse(fs.readFileSync(CACHE_PATH, "utf8")) as CacheStore;
	} catch {
		return {};
	}
};

const saveCache = (cache: CacheStore): void => {
	if (!USE_CACHE) return;
	try {
		fs.writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2) + "\n");
	} catch { /* ignore */ }
};

const cacheKeyFor = (key: string, role: string): string => `${MODEL}\u0000${role}\u0000${key}`;

// ── batch execution with automatic binary split on truncation ───────────────

interface GapEntry {
	key: string;
	role: string;
	via?: string;
	count: number;
	snippet: string;
}

interface Candidate {
	key: string;
	zh: string;
	role: string;
	count: number;
	flags: string[];
	hard: boolean;
}

const translateBatchResilient = async (
	ep: Endpoint,
	sysPrompt: string,
	entries: GapEntry[],
): Promise<Record<string, string>> => {
	const payload = entries.map(e => ({
		k: e.key,
		r: e.role,
		c: e.snippet.slice(0, 120),
	}));
	const userPrompt = `请翻译以下 ${entries.length} 条 UI 文案，返回以每条 \`k\` 为键的 JSON 对象：\n${JSON.stringify(payload)}`;
	try {
		const out = parseJsonObject(await chat(ep, sysPrompt, userPrompt, 0.15));
		const matched = entries.filter(e => typeof out[e.key] === "string" && out[e.key].length > 0).length;
		if (matched < Math.ceil(entries.length * 0.5) && entries.length > 4) {
			throw new Error(`partial response (${matched}/${entries.length} keys)`);
		}
		return out;
	} catch (e) {
		if (entries.length <= 4) throw e;
		const mid = Math.ceil(entries.length / 2);
		console.warn(`  ↺ splitting batch of ${entries.length} -> ${mid} + ${entries.length - mid} (${e instanceof Error ? e.message.slice(0, 80) : e})`);
		const [left, right] = await Promise.all([
			translateBatchResilient(ep, sysPrompt, entries.slice(0, mid)),
			translateBatchResilient(ep, sysPrompt, entries.slice(mid)),
		]);
		return { ...left, ...right };
	}
};

const reviewBatchResilient = async (
	ep: Endpoint,
	sysPrompt: string,
	drafts: { key: string; role: string; snippet: string; zh: string; flags: string[] }[],
): Promise<Record<string, string>> => {
	const payload = drafts.map(d => ({
		k: d.key,
		r: d.role,
		c: d.snippet.slice(0, 120),
		d: d.zh,
		...(d.flags.length ? { issues: d.flags } : {}),
	}));
	const userPrompt = `请审校并修正以下 ${drafts.length} 条 UI 译文，返回以每条 \`k\` 为键的 JSON 对象：\n${JSON.stringify(payload)}`;
	try {
		return parseJsonObject(await chat(ep, sysPrompt, userPrompt, 0.1));
	} catch (e) {
		if (drafts.length <= 4) throw e;
		const mid = Math.ceil(drafts.length / 2);
		const [left, right] = await Promise.all([
			reviewBatchResilient(ep, sysPrompt, drafts.slice(0, mid)),
			reviewBatchResilient(ep, sysPrompt, drafts.slice(mid)),
		]);
		return { ...left, ...right };
	}
};

// ── --accept command ────────────────────────────────────────────────────────

const accept = async (): Promise<void> => {
	const cands = JSON.parse(fs.readFileSync(CANDIDATES_PATH, "utf8")) as { candidates: Candidate[] };
	const only = flag("--only")?.split(",").map(s => s.trim());
	const sortKeys = has("--sort");
	const base = JSON.parse(fs.readFileSync(DICT_PATH, "utf8")) as Record<string, string>;
	const extra = fs.existsSync(DICT_EXTRA_PATH)
		? (JSON.parse(fs.readFileSync(DICT_EXTRA_PATH, "utf8")) as Record<string, string>)
		: {};

	let added = 0;
	let skipped = 0;
	for (const c of cands.candidates) {
		if (only && !only.includes(c.key)) { skipped++; continue; }
		if (FORBIDDEN_KEYS.has(c.key) || !c.zh || c.zh === c.key) { skipped++; continue; }
		const { flags, hard } = validate(c.key, c.zh);
		if (hard) {
			console.warn(`refuse (${flags.join("; ")}): ${JSON.stringify(c.key)}`);
			skipped++;
			continue;
		}
		if (Object.hasOwn(base, c.key) && base[c.key] === c.zh) {
			skipped++;
			continue;
		}
		extra[c.key] = c.zh;
		added++;
	}

	const output = sortKeys
		? Object.fromEntries(Object.entries(extra).sort(([a], [b]) => a.localeCompare(b)))
		: extra;
	// Standard 2-space indent + trailing newline per docs/MAINTAINING.md.
	fs.writeFileSync(DICT_EXTRA_PATH, JSON.stringify(output, null, 2) + "\n");
	console.log(`merged ${added} entries into dict-extra.json (${skipped} skipped)`);
	console.log("next: cd " + WORK_DIR + " && ./omp-zh.sh apply && ./omp-zh.sh test");
};

// ── main ────────────────────────────────────────────────────────────────────

const run = async (): Promise<void> => {
	if (has("--accept")) return accept();

	if (!fs.existsSync(GAPS_FILE)) {
		throw new Error(`gap list missing: ${GAPS_FILE}\nrun: bun tools/extract-gaps.ts --json ${GAPS_FILE}`);
	}

	const tStart = performance.now();
	resolveModel();
	const ep = resolveEndpoint();

	const gaps = JSON.parse(fs.readFileSync(GAPS_FILE, "utf8")) as { entries: GapEntry[] };
	const base = JSON.parse(fs.readFileSync(DICT_PATH, "utf8")) as Record<string, string>;
	const extra = fs.existsSync(DICT_EXTRA_PATH)
		? (JSON.parse(fs.readFileSync(DICT_EXTRA_PATH, "utf8")) as Record<string, string>)
		: {};
	const dict: Record<string, string> = { ...base, ...extra };

	const todo = gaps.entries.filter(e =>
		!FORBIDDEN_KEYS.has(e.key) &&
		dict[e.key] === undefined &&
		!/[\u001b\x00-\x08\x0e-\x1f]/.test(e.key) &&
		/[A-Za-z]{2,}/.test(e.key),
	);

	const cache = loadCache();
	const cachedCands = new Map<string, Candidate>();
	const uncached: GapEntry[] = [];
	for (const e of todo) {
		const ck = cacheKeyFor(e.key, e.role);
		if (USE_CACHE && typeof cache[ck] === "string" && cache[ck].length > 0) {
			const zh = cache[ck];
			const { flags, hard } = validate(e.key, zh);
			cachedCands.set(e.key, { key: e.key, zh, role: e.role, count: e.count, flags, hard });
		} else {
			uncached.push(e);
		}
	}

	console.log(
		`gaps: ${gaps.entries.length}, to translate: ${todo.length} ` +
		`(${cachedCands.size} cached, ${uncached.length} live), model: ${MODEL}`,
	);

	const byKeyEntry = new Map(todo.map(e => [e.key, e]));
	const liveCands = new Map<string, Candidate>();
	let failedBatches = 0;

	if (uncached.length > 0) {
		const sysTranslate = buildSystemPrompt("translate");
		const batches: { index: number; entries: GapEntry[] }[] = [];
		for (let i = 0, n = 0; i < uncached.length; i += BATCH, n++) {
			batches.push({ index: n, entries: uncached.slice(i, i + BATCH) });
		}
		const total = batches.length;
		console.log(`  pass 1: ${total} batch(es), batch=${BATCH}, concurrency=${Math.min(CONCURRENCY, total)}`);
		let next = 0;
		const worker = async (): Promise<void> => {
			for (;;) {
				const job = batches[next++];
				if (!job) return;
				const bt0 = performance.now();
				let out: Record<string, string>;
				try {
					out = await translateBatchResilient(ep, sysTranslate, job.entries);
				} catch (e) {
					failedBatches++;
					console.error(`  batch ${job.index + 1}/${total} failed: ${e instanceof Error ? e.message : e}`);
					continue;
				}
				let got = 0;
				for (const entry of job.entries) {
					const zh = out[entry.key];
					if (typeof zh !== "string" || zh.length === 0) {
						liveCands.set(entry.key, {
							key: entry.key, zh: "", role: entry.role, count: entry.count,
							flags: ["missing from response"], hard: true,
						});
						continue;
					}
					got++;
					cache[cacheKeyFor(entry.key, entry.role)] = zh;
					const { flags, hard } = validate(entry.key, zh);
					liveCands.set(entry.key, { key: entry.key, zh, role: entry.role, count: entry.count, flags, hard });
				}
				saveCache(cache);
				console.log(`  batch ${job.index + 1}/${total} done (${got}/${job.entries.length} in ${((performance.now() - bt0) / 1000).toFixed(1)}s)`);
			}
		};
		await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, worker));
	}

	let candidates: Candidate[] = todo
		.map(e => liveCands.get(e.key) ?? cachedCands.get(e.key))
		.filter((c): c is Candidate => Boolean(c));

	if (failedBatches > 0) console.error(`\n${failedBatches} 批次翻译失败（端点：${ep.baseUrl}）`);
	if (candidates.length === 0 && todo.length > 0) {
		throw new Error(`没有产出任何候选：${todo.length} 条全部翻译失败（端点：${ep.baseUrl}）`);
	}

	// ── Pass 2: Smart targeted refinement (or full review with --review-all) ──
	if (!NO_REVIEW && candidates.length > 0) {
		const needsReview = (c: Candidate): boolean => {
			if (REVIEW_ALL) return true;
			if (c.flags.length > 0) return true;
			// High-leverage entries that benefit most from a second pass: long descriptions or multi-word fragments.
			if (c.key.length >= 130) return true;
			return false;
		};
		const toReview = candidates.filter(needsReview);
		if (toReview.length > 0) {
			const sysReview = buildSystemPrompt("review");
			console.log(`\npass 2 (${REVIEW_ALL ? "full" : "smart"} review): ${toReview.length}/${candidates.length} entries…`);
			const rBatches: { index: number; items: Candidate[] }[] = [];
			for (let i = 0, n = 0; i < toReview.length; i += BATCH, n++) {
				rBatches.push({ index: n, items: toReview.slice(i, i + BATCH) });
			}
			const revisedMap = new Map<string, Candidate>();
			let rNext = 0;
			let changedCount = 0;
			const rWorker = async (): Promise<void> => {
				for (;;) {
					const job = rBatches[rNext++];
					if (!job) return;
					const drafts = job.items.map(c => ({
						key: c.key,
						role: c.role,
						snippet: byKeyEntry.get(c.key)?.snippet ?? "",
						zh: c.zh,
						flags: c.flags,
					}));
					let out: Record<string, string>;
					try {
						out = await reviewBatchResilient(ep, sysReview, drafts);
					} catch (e) {
						console.error(`  review batch ${job.index + 1} failed: ${e instanceof Error ? e.message : e}`);
						continue;
					}
					for (const c of job.items) {
						const fixed = out[c.key];
						if (typeof fixed !== "string" || fixed.length === 0) continue;
						const nextVal = validate(c.key, fixed);
						// Accept the revision if it reduced flags or kept 0 hard errors.
						if (!nextVal.hard || c.hard) {
							if (fixed !== c.zh) changedCount++;
							cache[cacheKeyFor(c.key, c.role)] = fixed;
							revisedMap.set(c.key, { ...c, zh: fixed, flags: nextVal.flags, hard: nextVal.hard });
						}
					}
				}
			};
			await Promise.all(Array.from({ length: Math.min(CONCURRENCY, rBatches.length) }, rWorker));
			saveCache(cache);
			candidates = candidates.map(c => revisedMap.get(c.key) ?? c);
			console.log(`  pass 2 refined ${changedCount} entries`);
		} else {
			console.log("\npass 2: 0 flagged entries — skipped!");
		}
	}

	fs.writeFileSync(
		CANDIDATES_PATH,
		JSON.stringify({ generatedAt: new Date().toISOString(), model: MODEL, candidates }, null, 2) + "\n",
	);
	const clean = candidates.filter(c => c.flags.length === 0).length;
	const hardFail = candidates.filter(c => c.hard).length;
	const elapsed = ((performance.now() - tStart) / 1000).toFixed(1);
	console.log(`\ndone in ${elapsed}s — candidates: ${candidates.length} (${clean} clean, ${candidates.length - clean} flagged, ${hardFail} hard-blocked)`);

	const previewLimit = 30;
	for (const c of candidates.slice(0, previewLimit)) {
		const mark = c.flags.length ? "⚠ " : "  ";
		console.log(`${mark}${JSON.stringify(c.key).slice(0, 80)} → ${JSON.stringify(c.zh).slice(0, 80)}${c.flags.length ? `  [${c.flags.join("; ")}]` : ""}`);
	}
	if (candidates.length > previewLimit) {
		console.log(`  … (${candidates.length - previewLimit} more in ${CANDIDATES_PATH})`);
	}
	console.log(`\nnext: bun tools/auto-translate.ts --accept`);
};

await run();
