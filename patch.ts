#!/usr/bin/env bun
/**
 * omp zh-CN patcher — translates display-only string literals inside the
 * bundled `dist/cli.js` of @oh-my-pi/pi-coding-agent.
 *
 * Version-agnostic: upstream ships a new build every few days, so nothing here
 * may assume a particular version. Anchors declare their alternate upstream
 * spellings (`alts`) and fall back to identifier wildcards, so a release only
 * needs a code change when upstream alters wording or removes a UI surface.
 *
 * Model
 * -----
 * Every rewrite replaces one string literal with a call to an injected
 * runtime lookup: `"Dark Theme"` → `__omp_i18n_t("Dark Theme")`, where the
 * helper maps the original English text to its zh-CN translation (falling
 * back to the original when unknown). This keeps the English source as the
 * lookup key, mirrors the upstream `oh-my-pi-cn` design, and makes the patch
 * reversible at runtime (`OMP_ZH=0`) as well as on disk (`restore`).
 *
 * Safety
 * ------
 * Only literals in roles that cannot participate in identity/lookup logic
 * are rewritten:
 *   - propDisplay  value of a display-ish property (label, description, ...)
 *   - styleCall    argument of a theme style call (fg / bold / hint, ...)
 *   - classDisplay class property assigned a display key (label = "...")
 *   - assignDisplay x.label = "..."
 *   - arrayElem    element of a homogeneous string array (non-token)
 *   - other        plain literal position (phrase-like keys only)
 *
 * A key whose text occurs anywhere in a logic-family role (comparison, switch
 * case, computed member, regexp source, mutation calls, short-token arrays)
 * is downgraded to direct-display roles only, so identity flows (group names
 * checked with indexOf, enum tokens, protocol markers) can never be split
 * between English and Chinese.
 *
 * Commands
 * --------
 *   bun patch.ts report    dry-run: statistics, translate list, skip list
 *   bun patch.ts apply     backup + rewrite bundle in place
 *   bun patch.ts verify    re-parse patched bundle, assert rewrite invariants
 *   bun patch.ts restore   restore newest backup
 *   bun patch.ts path      print the resolved omp cli.js location
 */

import type { TextMatches } from "./tools/anchor-worker";
import { auditSource } from "./tools/audit.mjs";
import { parseSync, visitorKeys } from "oxc-parser";
import { parse } from "@babel/parser";
import { enableWatch, disableWatch } from "./tools/watch";
import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import * as os from "node:os";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { planSink, planToneTable } from "./tools/semantic-anchor";
import { locateTemplates } from "./tools/patch-templates";
import { linkLaunchers } from "./tools/launchers";

/**
 * Locate the installed omp bundle. omp ships in four shapes and only one of
 * them is patchable in place:
 *
 *   bun global / npm / nix   -> dist/cli.js (plain JS text)      [patchable]
 *   prebuilt binary          -> single-file executable            [not patchable]
 *   homebrew                 -> formula wrapping the npm package  [usually JS]
 *   source checkout          -> built cli.js                      [patchable]
 *
 * The prebuilt binary embeds bytecode, not source, so it cannot be rewritten.
 * For that case we materialise the *same version* from npm into a sidecar
 * directory and patch that, then emit an `omp-zh` launcher. Everything the
 * patcher does afterwards is identical.
 */

/** True when the file starts with a native executable magic number. */
const isNativeBinary = (bytes: Uint8Array): boolean => {
	const b = bytes;
	if (b.length >= 4 && b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46) return true; // ELF
	if (b.length >= 4 && b[0] === 0xcf && b[1] === 0xfa && b[2] === 0xed && b[3] === 0xfe) return true; // Mach-O LE
	if (b.length >= 4 && b[0] === 0xfe && b[1] === 0xed && b[2] === 0xfa && b[3] === 0xcf) return true; // Mach-O BE
	if (b.length >= 4 && b[0] === 0xca && b[1] === 0xfe && b[2] === 0xba && b[3] === 0xbe) return true; // fat Mach-O
	if (b.length >= 2 && b[0] === 0x4d && b[1] === 0x5a) return true; // PE
	return false;
};

/** Read a file's header and decide whether it is a prebuilt binary. */
const looksLikeNativeBinary = async (p: string): Promise<boolean> => {
	try {
		const probe = new Uint8Array(await Bun.file(p).slice(0, 4).arrayBuffer());
		return isNativeBinary(probe);
	} catch {
		return false;
	}
};

const SIDECAR_ROOT = path.join(os.homedir(), ".omp-zh", "runtime");
const LAUNCHER_DIR = path.join(os.homedir(), ".omp-zh", "bin");
// Declared before the first top-level await: the launcher is generated while
// the module is still evaluating, so anything used there must already be
// initialised (a later `const` would still be in its temporal dead zone).
const WORK = import.meta.dir;

const IS_WINDOWS = process.platform === "win32";
const READ_ONLY = process.argv[2] === "doctor";
const launcherPath = path.join(LAUNCHER_DIR, IS_WINDOWS ? "omp-zh.cmd" : "omp-zh");
const sidecarCliPath = (version: string): string =>
	path.join(SIDECAR_ROOT, version, "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js");

/**
 * Windows installs of a CLI never put a bare `omp` on PATH: npm and bun both
 * emit wrapper scripts (`omp.cmd`, `omp.ps1`, `omp.bat`) that exec the real JS
 * entry point. `Bun.which("omp")` therefore returns the *shim*, and treating it
 * as the bundle makes Babel parse batch syntax and the backup `mkdir` fail with
 * ENOTDIR. Recognise those extensions and resolve through to the package.
 */
const SHIM_EXTENSIONS = [".cmd", ".bat", ".ps1", ".psm1"];

const isShellShim = (p: string): boolean =>
	SHIM_EXTENSIONS.includes(path.extname(p).toLowerCase());

/**
 * `chmod` is a no-op on Windows (and throws on some filesystems), while the
 * executable bit is what keeps the launcher runnable on POSIX. Swallow
 * failures everywhere: a lost mode bit is never worth aborting a patch for.
 */
const makeExecutable = async (p: string, mode = 0o755): Promise<void> => {
	if (IS_WINDOWS) return;
	await fs.chmod(p, mode).catch(() => { /* read-only FS or unsupported: ignore */ });
};

interface OmpTarget {
	/** Path to the patchable cli.js. */
	cliPath: string;
	/** "installed" | "sidecar" */
	kind: "installed" | "sidecar";
	/** Version string when known (e.g. "18.4.2"). */
	version?: string;
	/** Launcher path created for sidecar installs. */
	launcher?: string;
}

const packageRoot = (cli: string): string => path.dirname(path.dirname(cli));

/** Read the version a bundle reports, without executing it. */
const bundleVersion = async (cli: string): Promise<string | undefined> => {
	try {
		const head = await Bun.file(cli).slice(0, 4_000_000).text();
		return head.match(/"(\d+\.\d+\.\d+)"/)?.[1];
	} catch {
		return undefined;
	}
};

/** Ask the installed omp for its version (works for binaries too). */
const probeVersion = (exe: string): string | undefined => {
	try {
		const proc = Bun.spawnSync([exe, "--version"], { stdout: "pipe", stderr: "ignore" });
		const out = proc.stdout.toString().trim();
		return out.match(/(\d+\.\d+\.\d+)/)?.[1];
	} catch {
		return undefined;
	}
};

/**
 * Materialise `<version>` from npm into the sidecar directory and return its
 * cli.js path. Uses `bun add` so the dependency tree matches what the binary
 * was built from.
 */
const materializeSidecar = async (version: string): Promise<string> => {
	const dir = path.join(SIDECAR_ROOT, version);
	const cli = path.join(dir, "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js");
	if (existsSync(cli)) return cli;
	// Progress goes to stderr, never stdout: this runs while `resolveTarget`
	// computes CLI_PATH, and `patch.ts path` prints CLI_PATH on stdout for
	// callers that capture it verbatim. Anything written to stdout here ends up
	// glued onto that path, so `[[ -f "$CLI" ]]` in omp-zh.sh fails and the
	// patch silently never applies.
	console.error(`二进制安装无法就地打补丁，正在获取同版本 JS 包（${version}）到 ${dir} …`);
	await fs.mkdir(dir, { recursive: true });
	const pkgJson = path.join(dir, "package.json");
	if (!existsSync(pkgJson)) {
		await Bun.write(pkgJson, JSON.stringify({ name: `omp-zh-runtime-${version}`, private: true, type: "module" }, null, 2) + "\n");
	}
	const proc = Bun.spawnSync(["bun", "add", `@oh-my-pi/pi-coding-agent@${version}`], {
		cwd: dir,
		// `bun add` is noisy and must not reach stdout either.
		stdout: "ignore",
		stderr: "inherit",
	});
	if (proc.exitCode !== 0 || !existsSync(cli)) {
		throw new Error(`failed to fetch @oh-my-pi/pi-coding-agent@${version} into ${dir}`);
	}
	return cli;
};

/**
 * Absolute path to the bun that is running this patcher. The launcher must not
 * rely on `bun` being on PATH: `~/.bun/bin` is commonly exported only by
 * interactive shell config (and fish/bash differ), while `omp-zh` may be
 * invoked from scripts, editors or a bare `sh`. Falls back to the bare name so
 * a moved bun still works when PATH does provide one.
 */
const BUN_PATH = ((): string => {
	try {
		const exe = process.execPath;
		if (exe && existsSync(exe) && /(^|[/\\])bun(?:\.exe)?$/i.test(exe)) return exe;
	} catch { /* fall through */ }
	const which = Bun.which("bun");
	return which ?? "bun";
})();

/** Compare dotted versions; returns -1, 0 or 1. */
const cmpVersion = (a: string, b: string): number => {
	const x = a.split(".").map(Number);
	const y = b.split(".").map(Number);
	for (let i = 0; i < 3; i++) {
		const d = (x[i] ?? 0) - (y[i] ?? 0);
		if (d !== 0) return d < 0 ? -1 : 1;
	}
	return 0;
};

/**
 * Minimum bun version the sidecar requires, read from its own package.json
 * (`engines.bun`, e.g. ">=1.4.4").
 *
 * Upstream raises that floor between releases — 19.0.0 wants >= 1.4.4 — and
 * the sidecar aborts at startup on an older bun. So the launcher must not
 * simply point at whatever bun happens to be on PATH: the interactive `bun`
 * here is 1.3.14 while a managed 1.4.4 copy lives in `toolchain/`, and a
 * launcher pinned to the former dies with "Bun runtime must be >= 1.4.4".
 */
const sidecarBunFloor = async (cli: string): Promise<string | undefined> => {
	const pkg = path.join(path.dirname(path.dirname(cli)), "package.json");
	try {
		const engines = JSON.parse(await fs.readFile(pkg, "utf8")).engines ?? {};
		const m = /(\d+\.\d+\.\d+)/.exec(String(engines.bun ?? ""));
		return m?.[1];
	} catch {
		return undefined;
	}
};

/** Bun executables worth trying, best first. */
const bunCandidates = (): string[] => {
	const out: string[] = [];
	// Managed copies under the repo's toolchain/ come first: they are the only
	// ones guaranteed to satisfy the sidecar's engine floor.
	const toolchain = path.join(WORK, "toolchain");
	try {
		const dirs = readdirSync(toolchain)
			.filter(d => /^bun-\d/.test(d))
			.sort((a, b) => cmpVersion(b.replace(/^bun-/, ""), a.replace(/^bun-/, "")));
		for (const d of dirs) {
			const exe = path.join(toolchain, d, "bun");
			if (existsSync(exe)) out.push(exe);
		}
	} catch { /* no toolchain directory */ }
	try {
		const exe = process.execPath;
		if (exe && existsSync(exe) && /(^|[/\\])bun(?:\.exe)?$/i.test(exe)) out.push(exe);
	} catch { /* ignore */ }
	const which = Bun.which("bun");
	if (which) out.push(which);
	return [...new Set(out)];
};

/** Version reported by a bun executable, or undefined when it cannot run. */
const bunVersionOf = (exe: string): string | undefined => {
	try {
		const proc = Bun.spawnSync([exe, "--version"], { stdout: "pipe", stderr: "ignore" });
		if (proc.exitCode !== 0) return undefined;
		return proc.stdout.toString().trim().match(/(\d+\.\d+\.\d+)/)?.[1];
	} catch {
		return undefined;
	}
};

/**
 * Pick a bun that satisfies the sidecar's engine floor.
 *
 * When nothing satisfies it the highest version found is returned anyway, so
 * the caller can still try and report a precise error instead of failing
 * silently.
 */
const resolveSidecarBun = async (cli: string): Promise<{ exe: string; floor: string | undefined }> => {
	const floor = await sidecarBunFloor(cli);
	const candidates = bunCandidates();
	let best: { exe: string; version: string } | undefined;
	for (const exe of candidates) {
		const version = bunVersionOf(exe);
		if (!version) continue;
		if (!floor || cmpVersion(version, floor) >= 0) return { exe, floor };
		if (!best || cmpVersion(version, best.version) > 0) best = { exe, version };
	}
	const fallback = best?.exe ?? candidates[0] ?? BUN_PATH;
	if (floor && best) {
		console.error(`警告：没有满足 >= ${floor} 的 bun（最高 ${best.version}），启动器将使用 ${fallback}。`);
	}
	return { exe: fallback, floor };
};

/**
 * Standalone precompiled binary for a sidecar version, next to the JS bundle it
 * was built from.
 */
const nativeBinaryPath = (version: string): string =>
	path.join(SIDECAR_ROOT, version, "omp-zh-native");

/**
 * Remove sidecar directories for versions other than the ones still in use.
 *
 * Each sidecar is a full npm dependency tree: ~400 MB, or ~1 GB when the
 * precompiled binary lives beside it. Upstream ships a release every few days,
 * and `apply` materialises a new sidecar each time, so without pruning the
 * directory grows without bound (2.3 GB across four versions in the first two
 * days of this feature). Only the sidecars the launcher can actually select are
 * worth keeping:
 *
 *   - the version matching the installed omp (what the launcher prefers), and
 *   - the newest patched sidecar (the launcher's fallback when the installed
 *     version has not been patched yet — i.e. right after an upgrade).
 *
 * Anything older can never be launched, so it is deleted. `OMP_ZH_KEEP_SIDECARS`
 * pins extra versions (comma-separated) for bisecting a regression.
 */
const pruneSidecars = async (keepVersion: string | undefined): Promise<void> => {
	if (!existsSync(SIDECAR_ROOT)) return;
	const pinned = (process.env.OMP_ZH_KEEP_SIDECARS ?? "")
		.split(",").map(v => v.trim()).filter(Boolean);

	let installed: string | undefined;
	try {
		const which = Bun.which("omp");
		if (which) installed = probeVersion(which);
	} catch { /* keep undefined */ }

	const entries = await fs.readdir(SIDECAR_ROOT).catch(() => [] as string[]);
	const versions = entries.filter(name => /^\d+\.\d+\.\d+$/.test(name));

	// The newest patched sidecar is the launcher's fallback after an upgrade.
	let newestPatched: string | undefined;
	for (const v of versions) {
		const cli = sidecarCliPath(v);
		if (!existsSync(cli)) continue;
		const head = await Bun.file(cli).slice(0, 4_000_000).text().catch(() => "");
		if (!head.includes(`var ${DICT_VAR}=`)) continue;
		if (!newestPatched || newerVersion(v, newestPatched)) newestPatched = v;
	}

	const keep = new Set<string>(pinned);
	for (const v of [keepVersion, installed, newestPatched]) if (v) keep.add(v);

	let freed = 0;
	for (const v of versions) {
		if (keep.has(v)) continue;
		const dir = path.join(SIDECAR_ROOT, v);
		const size = await dirSize(dir);
		await fs.rm(dir, { recursive: true, force: true });
		freed += size;
		console.error(`已清理旧侧载 ${v}（${(size / 1e6).toFixed(0)} MB）`);
	}
	if (freed > 0) {
		console.error(`共释放 ${(freed / 1e6).toFixed(0)} MB；保留 ${[...keep].filter(v => versions.includes(v)).join("、")}`);
	}
};

/** Recursive byte size, for reporting what a prune reclaimed. */
const dirSize = async (dir: string): Promise<number> => {
	let total = 0;
	const walk = async (d: string): Promise<void> => {
		const entries = await fs.readdir(d, { withFileTypes: true }).catch(() => []);
		for (const e of entries) {
			const full = path.join(d, e.name);
			if (e.isDirectory()) await walk(full);
			else {
				const st = await fs.stat(full).catch(() => null);
				if (st) total += st.size;
			}
		}
	};
	await walk(dir);
	return total;
};

/** Compare dotted versions; true when a > b. */
const newerVersion = (a: string, b: string): boolean => {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < 3; i++) {
		if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
	}
	return false;
};

/**
 * Precompile the patched sidecar into a standalone binary that carries Bun's
 * bytecode cache.
 *
 * The sidecar is a ~30 MB JavaScript bundle, so `bun cli.js` re-parses and
 * re-compiles it on every launch — ~1.2 s measured on this arm64 machine. A
 * standalone binary built with `--bytecode` embeds the compiled bytecode and
 * skips that work: ~0.3 s for the same bundle, i.e. 4x faster startup, at the
 * cost of ~5.5 s of build time and ~190 MB of disk per version.
 *
 * `--format=esm` is mandatory, not cosmetic. `--bytecode` defaults to CommonJS,
 * CJS has no top-level `await`, and the upstream bundle uses it in 162 places;
 * without the flag Bun aborts with a bare "Failed to generate bytecode" that
 * names neither the format nor the await.
 *
 * Best-effort by design: any failure leaves the JS path working, because a
 * slower Chinese UI beats no Chinese UI.
 */
const compileNative = async (cli: string, version: string, expectedHash?: string): Promise<string | undefined> => {
	if (process.env.OMP_ZH_NO_NATIVE === "1") return undefined;
	// Windows CMD launchers use the JS runtime, so compiling here adds no benefit.
	if (IS_WINDOWS) {
		console.error("Windows 启动器使用 Bun 直接运行 JS，跳过可选字节码预编译。");
		return undefined;
	}
	const destination = nativeBinaryPath(version);
	const out = `${destination}.${process.pid}.tmp`;
	const sourceHash = expectedHash ?? sha256(await readBundle(cli));
	// cwd must be inside the sidecar so `bun build` resolves the package's own
	// dependencies (`@oh-my-pi/pi-natives/vcs` and friends); from an unrelated
	// directory the build dies with "Could not resolve".
	const cwd = path.dirname(path.dirname(path.dirname(path.dirname(path.dirname(cli)))));
	const distDir = path.dirname(cli);
	// Upstream 18.11.x reads static files from `import.meta.dir` at runtime
	// (compressed rule/model corpora, markdown renderer, docs index). A
	// `--compile` binary mounts its JS at `/$bunfs/root/`, which is also where
	// `import.meta.dir` resolves, so every sibling asset must be embedded with
	// `--asset` under its bare file name — passing the directory embeds nothing,
	// because bun only inlines assets the entry imports. The .node native addon
	// is deliberately excluded: it resolves through ~/.omp/natives/<version>/
	// instead and must be copied there separately.
	// Only regular files are embeddable. The backup directory the patcher writes
	// next to the bundle (`dist/.omp-zh-backup/`) is a directory: handing it to
	// `bun build` makes bun treat it as an entry point and abort with
	// "ModuleNotFound resolving .../.omp-zh-backup (entry point)".
	const assets = (await fs.readdir(distDir, { withFileTypes: true }))
		.filter(e => e.isFile() && e.name !== "cli.js" && e.name !== "types" && !e.name.endsWith(".node"))
		.map(e => ["--asset", path.join(distDir, e.name)]);
	if (assets.length === 0) {
		console.error("警告：产物目录没有可嵌入的静态资源，编译产物可能只能用于 --version");
	}
	console.error(`正在预编译字节码二进制（含 ${assets.length} 个静态资源）：${out} …`);
	// The compiled binary embeds the bun that built it, and the sidecar aborts
	// on a bun older than its engine floor. So the build must run with a bun
	// that satisfies the floor, not with whatever `bun` is on PATH.
	const { exe: bunExe } = await resolveSidecarBun(cli);
	const proc = Bun.spawnSync(
		[bunExe, "build", "--compile", "--bytecode", "--format=esm", ...assets.flat(), cli, "--outfile", out],
		{ cwd, stdout: "ignore", stderr: "pipe" },
	);
	if (proc.exitCode !== 0 || !existsSync(out)) {
		await fs.rm(out, { force: true });
		const why = proc.stderr.toString().trim().split("\n").pop() ?? `exit ${proc.exitCode}`;
		console.error(`预编译失败，继续使用 JS 路径（启动稍慢）：${why}`);
		return undefined;
	}
	await makeExecutable(out);
	// The bundle loads its native addon from `~/.omp/natives/<version>/`, a
	// path outside the binary — inside it the addon request resolves to the
	// virtual `/$bunfs/` root, which cannot hold a `.node` dlopen target. The
	// sidecar's node_modules ships the platform addon, so place a copy where
	// the loader looks. Best-effort: its absence only breaks features that
	// need the addon, and upstream's own binary install has the same layout.
	const addon = (await fs.readdir(distDir).catch(() => [] as string[])).length > 0
		? (await Array.fromAsync(
			new Bun.Glob("**/*.node").scan({ cwd: path.join(cwd, "node_modules"), onlyFiles: true }),
		))
		: [];
	if (addon.length > 0) {
		const nativesDir = path.join(os.homedir(), ".omp", "natives", version);
		await fs.mkdir(nativesDir, { recursive: true });
		for (const rel of addon) {
			const dest = path.join(nativesDir, path.basename(rel));
			await fs.copyFile(path.join(cwd, "node_modules", rel), dest).catch(() => { /* best effort */ });
		}
		console.error(`原生插件 → ${nativesDir}（${addon.length} 个）`);
	}
	// A restore or another patch may have replaced cli.js during the build.
	if (sha256(await readBundle(cli)) !== sourceHash) {
		await fs.rm(out, { force: true });
		return undefined;
	}
	await fs.rename(out, destination);
	console.error(`已生成字节码二进制：${destination}`);
	return destination;
};

/**
 * Write the `omp-zh` launcher that runs the patched sidecar bundle.
 *
 * The launcher must NOT hard-code one versioned sidecar path. A prebuilt omp
 * binary is upgraded in place (the manager swaps `versions/<v>` and re-points
 * `bin/omp`), while the sidecar for the new version only appears when someone
 * runs `apply` again. Pinning the path therefore leaves `omp-zh` silently
 * running the previous release until the user notices — the exact "official
 * omp is 18.10.1 but omp-zh is still on 18.10.0" report. Resolve the version at
 * launch time instead: prefer the sidecar matching the installed omp, fall
 * back to the newest patched sidecar, and say so when neither is patched.
 */
const writeLauncher = async (cli: string): Promise<string> => {
	await fs.mkdir(LAUNCHER_DIR, { recursive: true });
	const launcher = launcherPath;
	// The launcher must run the sidecar on a bun that satisfies the sidecar's
	// engine floor; the bun that happens to be on PATH often does not.
	const { exe: bunExe, floor } = await resolveSidecarBun(cli);
	if (IS_WINDOWS) {
		const linked = await linkLaunchers(launcher, cli, bunExe, [LAUNCHER_DIR], true);
		if (!linked.length) throw new Error(`cannot create or refresh generated launcher: ${launcher}`);
		return launcher;
	}
	// The embedded script is POSIX sh and must stay portable: macOS ships BSD
	// userland, so `sort -V` and `sed` back-reference greediness both bite.
	// Version comparison goes through awk (POSIX) and extraction through
	// `grep -oE`, which take the first version token instead of trimming one.
	const body =
		`#!/bin/sh\n` +
		`# Generated by omp-zh. Runs the patched omp bundle.\n` +
		`# Uses an absolute bun path so the launcher works without ~/.bun/bin on PATH.\n` +
		`BUN=${JSON.stringify(bunExe)}\n` +
		`[ -x "$BUN" ] || BUN=bun\n` +
		`# Minimum bun the sidecar accepts (engines.bun of the pinned release).\n` +
		`REQUIRED_BUN=${JSON.stringify(floor ?? "")}\n` +
		`\n` +
		`# Resolve the sidecar at launch: the official omp is upgraded in place,\n` +
		`# and a hard-coded path would keep running the previous release until\n` +
		`# someone re-ran \`apply\`. FALLBACK is the sidecar this launcher was\n` +
		`# generated for.\n` +
		`RUNTIME_ROOT=${JSON.stringify(SIDECAR_ROOT)}\n` +
		`FALLBACK=${JSON.stringify(cli)}\n` +
		`\n` +
		`# Version the installed official omp reports (binary or JS package).\n` +
		`WANT=""\n` +
		`for OMP_BIN in omp "$HOME/.local/bin/omp" "$HOME/bin/omp"; do\n` +
		`\tcommand -v "$OMP_BIN" >/dev/null 2>&1 || continue\n` +
		`\tWANT=$("$OMP_BIN" --version 2>/dev/null | grep -oE '[0-9]+\\.[0-9]+\\.[0-9]+' | head -n1)\n` +
		`\t[ -n "$WANT" ] && break\n` +
		`done\n` +
		`\n` +
		`sidecar_js() { echo "$RUNTIME_ROOT/$1/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js"; }\n` +
		`sidecar_native() { echo "$RUNTIME_ROOT/$1/omp-zh-native"; }\n` +
		`# A standalone binary embeds the bytecode, so it starts ~4x faster than\n` +
		`# handing the 30MB bundle to bun.\n` +
		`#\n` +
		`# Validity is checked by file shape, never by running it: actually invoking\n` +
		`# the binary to probe it costs ~0.19s, which would be paid on every single\n` +
		`# launch and eat most of the 0.35s→0.13s saving. A truncated or wrongly\n` +
		`# compiled file is caught by its ELF/PE magic plus the size floor instead.\n` +
		`native_ok() {\n` +
		`\t[ -f "$1" ] || return 1\n` +
		`\t[ -s "$1" ] || return 1\n` +
		`\t# Bytecode binaries are ~190MB; anything tiny is a stub or a failed build.\n` +
		`\t[ "$(wc -c <"$1" 2>/dev/null || echo 0)" -gt 1000000 ] || return 1\n` +
		`\t# ELF (\\177ELF) or PE (MZ) header, read as two leading bytes.\n` +
		`\t[ "$(dd if="$1" bs=1 count=2 2>/dev/null | od -An -tx1 | tr -d ' \\n')" = "7f45" ] && return 0\n` +
		`\t[ "$(dd if="$1" bs=1 count=2 2>/dev/null | od -An -tx1 | tr -d ' \\n')" = "4d5a" ] && return 0\n` +
		`\treturn 1\n` +
		`}\n` +
		`# Freshness guards the upgrade case: rewriting cli.js makes an older binary\n` +
		`# stale, and running it would show the previous release's UI.\n` +
		`native_fresh() {\n` +
		`\tN=$(sidecar_native "$1")\n` +
		`\tJ=$(sidecar_js "$1")\n` +
		`\tnative_ok "$N" || return 1\n` +
		`\t[ -f "$J" ] || return 0\n` +
		`\t[ "$N" -nt "$J" ]\n` +
		`}\n` +
		`is_patched() { [ -f "$1" ] && grep -q 'var __omp_i18n_d=' "$1" 2>/dev/null; }\n` +
		`# 1 when $1 is a newer dotted version than $2.\n` +
		`newer_than() {\n` +
		`\tawk -v a="$1" -v b="$2" 'BEGIN{split(a,x,".");split(b,y,".");\n` +
		`\t\tfor(i=1;i<=3;i++){if((x[i]+0)>(y[i]+0)){print 1;exit}\n` +
		`\t\t\tif((x[i]+0)<(y[i]+0)){print 0;exit}} print 0}'\n` +
		`}\n` +
		`\n` +
		`CLI=""\n` +
		`NATIVE=""\n` +
		`CHOSEN_VER=""\n` +
		`WANT_HAS_SIDECAR=""\n` +
		`if [ -n "$WANT" ]; then\n` +
		`\tCAND=$(sidecar_js "$WANT")\n` +
		`\t[ -f "$CAND" ] && WANT_HAS_SIDECAR=1\n` +
		`\tif native_fresh "$WANT"; then NATIVE=$(sidecar_native "$WANT"); fi\n` +
		`\tif [ -n "$NATIVE" ] || is_patched "$CAND"; then CLI="$CAND"; CHOSEN_VER="$WANT"; fi\n` +
		`fi\n` +
		`if [ -z "$CLI" ] && [ -z "$WANT_HAS_SIDECAR" ]; then\n` +
		`\t# No usable sidecar for the installed version: apply has not been re-run\n` +
		`\t# since the upgrade. Use the newest sidecar that actually carries the\n` +
		`\t# patch so the UI stays Chinese instead of dropping to English — and say\n` +
		`\t# so, because running an older release silently is how "官方 18.10.1、\n` +
		`\t# omp-zh 还停在 18.10.0" goes unnoticed.\n` +
		`\tBEST_VER=""\n` +
		`\tfor DIR in "$RUNTIME_ROOT"/*/; do\n` +
		`\t\t[ -d "$DIR" ] || continue\n` +
		`\t\tV=$(basename "$DIR")\n` +
		`\t\tif native_fresh "$V" || is_patched "$(sidecar_js "$V")"; then :; else continue; fi\n` +
		`\t\tif [ -z "$BEST_VER" ] || [ "$(newer_than "$V" "$BEST_VER")" = 1 ]; then\n` +
		`\t\t\tBEST_VER="$V"\n` +
		`\t\tfi\n` +
		`\tdone\n` +
		`\tif [ -n "$BEST_VER" ]; then\n` +
		`\t\tCLI=$(sidecar_js "$BEST_VER"); CHOSEN_VER="$BEST_VER"\n` +
		`\t\tif native_fresh "$BEST_VER"; then NATIVE=$(sidecar_native "$BEST_VER"); fi\n` +
		`\tfi\n` +
		`fi\n` +
		`[ -n "$CLI" ] || CLI="$FALLBACK"\n` +
		`\n` +
		`# Braces are required around any variable followed by a CJK glyph: bash\n` +
		`# reads the leading byte of a multibyte character as part of the name and\n` +
		`# silently truncates the value.\n` +
		`if [ -n "$WANT" ] && [ -z "$WANT_HAS_SIDECAR" ] && [ "$CHOSEN_VER" != "$WANT" ]; then\n` +
		`\tif [ -n "$CHOSEN_VER" ]; then\n` +
		`\t\techo "omp-zh: 官方 omp 已是 \${WANT}，当前运行的是 \${CHOSEN_VER} 的汉化运行时。" >&2\n` +
		`\telse\n` +
		`\t\techo "omp-zh: 官方 omp 已是 \${WANT}，但没有可用的汉化运行时。" >&2\n` +
		`\tfi\n` +
		`\techo "        请等待自动汉化完成后重新启动。若持续未完成，请查看 \${HOME}/.omp-zh/watch/watch.log 或手动执行 \${HOME}/.omp-zh/omp-zh.sh apply" >&2\n` +
		`fi\n` +
		`# Fail fast when the bun at hand is older than the sidecar's floor: the\n` +
		`# sidecar aborts with "Bun runtime must be >= X" and hides the real cause.\n` +
		`if [ -n "$REQUIRED_BUN" ]; then\n` +
		`\tBVER=$("$BUN" --version 2>/dev/null | grep -oE '[0-9]+\\.[0-9]+\\.[0-9]+' | head -n1)\n` +
		`\tif [ -n "$BVER" ]; then\n` +
		`\t\tOK=$(awk -v a="$BVER" -v b="$REQUIRED_BUN" 'BEGIN{split(a,x,".");split(b,y,".");for(i=1;i<=3;i++){if((x[i]+0)<(y[i]+0)){print 0;exit}if((x[i]+0)>(y[i]+0)){print 1;exit}}print 1}')\n` +
		`\t\t[ "$OK" = 1 ] || { echo "omp-zh: bun 版本过低（需要 >= $REQUIRED_BUN，实际 $BVER）" >&2; exit 1; }\n` +
		`\tfi\n` +
		`fi\n` +
		`# Prefer the bytecode binary; fall back to bun reading the JS bundle.\n` +
		`if [ -n "$NATIVE" ]; then exec "$NATIVE" "$@"; fi\n` +
		`exec "$BUN" "$CLI" "$@"\n`;
	await Bun.write(launcher, body);
	await makeExecutable(launcher);
	return launcher;
};

/**
 * Make `omp-zh` reachable without the user editing shell config by hand.
 *
 * A binary install cannot be patched in place, so the Chinese UI lives behind
 * the `omp-zh` launcher — but the launcher directory is not on PATH by
 * default, and a user who runs plain `omp` sees English and concludes the
 * patch failed. Symlink the launcher into every standard user bin directory
 * that already exists or can be created, so whichever directory the user's
 * shell already exports picks it up.
 *
 * Refreshes generated Windows shims on re-apply; unrelated files and links
 * are preserved, and the user is told which launchers are usable.
 */
const USER_BIN_DIRS = IS_WINDOWS
	? [
		// %APPDATA%\npm is what npm puts on the user PATH on Windows, and it is
		// where a `omp-zh.cmd` shim is actually found. Symlinking does not work
		// there: creating links needs admin rights or Developer Mode, and .cmd
		// resolution goes through PATHEXT rather than the executable bit.
		path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "npm"),
		path.join(os.homedir(), ".omp-zh", "bin"),
	]
	: [
		path.join(os.homedir(), ".local", "bin"),
		path.join(os.homedir(), "bin"),
	];

const linkLauncherIntoPath = (launcher: string, cli: string): Promise<string[]> =>
	linkLaunchers(launcher, cli, BUN_PATH, USER_BIN_DIRS, IS_WINDOWS);

/**
 * Follow a Windows/npm wrapper script to the JS bundle it actually runs.
 *
 * The shim is a two-line batch or PowerShell file whose text embeds the entry
 * path (`...\node_modules\@oh-my-pi\pi-coding-agent\dist\cli.js`). Parsing that
 * text is more reliable than guessing a global root, because npm, bun, pnpm and
 * nvm each place the package somewhere different. Returns undefined when no
 * `dist/cli.js`-shaped path can be recovered, in which case callers fall back
 * to the conventional global locations.
 */
const cliFromShim = async (shim: string): Promise<string | undefined> => {
	const REL = ["@oh-my-pi", "pi-coding-agent", "dist", "cli.js"];
	// Both npm and bun place the wrapper beside the tree it execs:
	//   <prefix>\omp.cmd  +  <prefix>\node_modules\@oh-my-pi\...
	// This probe alone covers both, without depending on how the shim spells
	// its path. Windows wrappers also `cd` nowhere, so the sibling layout is
	// what the shim's own `%~dp0` resolves to anyway.
	const sibling = path.join(path.dirname(shim), "node_modules", ...REL);
	if (existsSync(sibling)) return sibling;
	try {
		const text = await Bun.file(shim).text();
		// Batch uses backslashes; PowerShell uses both. Normalise, then strip
		// variable references (`%dp0%`, `$PSScriptRoot`) so only literal text
		// remains to match against.
		const normalised = text
			.replace(/\\/g, "/")
			.replace(/%~?dp0%|\$PSScriptRoot|\$\{PSScriptRoot\}/gi, "")
			.replace(/%[^%\r\n]+%|\$[A-Za-z_][A-Za-z0-9_]*/g, "");
		const marker = "@oh-my-pi/pi-coding-agent/dist/cli.js";
		const pattern = new RegExp(`[^\\s"'\`;|()<>]*${marker.replace(/[/.]/g, "\\$&")}`, "g");
		for (const m of normalised.matchAll(pattern)) {
			const at = m[0].indexOf("@oh-my-pi/");
			const prefix = m[0].slice(0, at);
			// An absolute prefix (drive letter or POSIX root) is used verbatim;
			// anything else is relative to the shim.
			const isAbs = /^([A-Za-z]:[\\/]|[\\/])/.test(prefix);
			const base = isAbs ? path.normalize(prefix) : path.join(path.dirname(shim), prefix);
			const candidate = path.join(base, ...REL);
			if (existsSync(candidate)) return candidate;
		}
	} catch { /* unreadable shim: the caller falls back to conventional roots */ }
	return undefined;
};

/** Candidate global package roots to probe when no shim reveals the path. */
const globalPackageRoots = (): string[] => {
	const roots: string[] = [];
	const pm = path.join(os.homedir(), ".bun", "install", "global", "node_modules");
	roots.push(path.join(pm, "@oh-my-pi", "pi-coding-agent", "dist", "cli.js"));
	if (IS_WINDOWS) {
		const appData = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
		const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
		// npm global prefix on Windows is %APPDATA%\npm; nvm-windows and pnpm
		// keep their own trees, so probe the common ones rather than guessing.
		roots.push(path.join(appData, "npm", "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js"));
		roots.push(path.join(localAppData, "pnpm", "global", "5", "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js"));
		const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
		roots.push(path.join(programFiles, "nodejs", "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js"));
	}
	return roots;
};

/** True when `dir` is already exported by the current PATH. */
const dirOnPath = (dir: string): boolean =>
	(process.env.PATH ?? "").split(path.delimiter).some(p => p !== "" && path.resolve(p) === path.resolve(dir));

/** Resolve a native install without materializing anything for read-only diagnostics. */
const resolveBinaryTarget = async (exe: string): Promise<OmpTarget> => {
	if (process.env.OMP_ZH_NO_SIDECAR === "1") {
		throw new Error(`omp at ${exe} is a native binary; set OMP_PKG to a JS package`);
	}
	const version = probeVersion(exe) ?? await bundleVersion(exe);
	if (!version) throw new Error(`cannot determine omp version from ${exe}`);
	if (READ_ONLY) return { cliPath: sidecarCliPath(version), kind: "sidecar", version, launcher: launcherPath };
	const cli = await materializeSidecar(version);
	const launcher = await writeLauncher(cli);
	const linked = await linkLauncherIntoPath(launcher, cli);
	console.error(`已生成启动器：${launcher}`);
	if (linked.length > 0) {
		console.error(`启动器可用：${linked.join("、")}`);
	} else if (IS_WINDOWS) {
		console.error(`未能写入 PATH 中的启动器；可直接运行：${launcher}`);
	} else {
		console.error(`未能自动加入 PATH，请手动执行：export PATH="${LAUNCHER_DIR}:$PATH"`);
	}
	return { cliPath: cli, kind: "sidecar", version, launcher };
};

/**
 * Resolve what to patch. Explicit OMP_PKG always wins; otherwise the `omp` on
 * PATH decides, and a native binary triggers the sidecar path. `OMP_ZH_NO_SIDECAR=1`
 * disables the sidecar fallback (CI uses it to keep runs hermetic).
 */
const resolveTarget = async (): Promise<OmpTarget> => {
	const envPkg = process.env.OMP_PKG;
	if (envPkg) {
		if (isShellShim(envPkg)) {
			// Users on Windows reach for `OMP_PKG=...\omp.cmd` because that is
			// the path they see on PATH; resolve through it the same way.
			const fromShim = await cliFromShim(envPkg);
			if (fromShim) return { cliPath: fromShim, kind: "installed", version: await bundleVersion(fromShim) };
			throw new Error(
				`OMP_PKG points at a shell shim (${envPkg}) and the bundle path could not be read from it.\n` +
				`  Point OMP_PKG at the package directory instead, e.g. OMP_PKG=<...>/node_modules/@oh-my-pi/pi-coding-agent`,
			);
		}
		// A prebuilt binary (the official Windows installer drops omp.exe into
		// %LOCALAPPDATA%\omp) cannot be patched in place, so it must take the
		// sidecar route — treating it as a package dir would produce the
		// meaningless `<...>\omp.exe\dist\cli.js`.
		if (await looksLikeNativeBinary(envPkg)) return resolveBinaryTarget(envPkg);
		const cli = envPkg.endsWith(".js") ? envPkg : path.join(envPkg, "dist", "cli.js");
		return { cliPath: cli, kind: "installed", version: await bundleVersion(cli) };
	}
	const fromPath = Bun.which("omp");
	const candidates: string[] = [];
	if (fromPath) {
		try { candidates.push(realpathSync(fromPath)); } catch { candidates.push(fromPath); }
	}
	candidates.push(...globalPackageRoots());

	for (const candidate of candidates) {
		if (!existsSync(candidate)) continue;
		// A Windows/npm wrapper is not a bundle: resolve through it to the real
		// cli.js before anything tries to parse or back it up.
		if (isShellShim(candidate)) {
			const cli = await cliFromShim(candidate);
			if (cli) {
				return { cliPath: cli, kind: "installed", version: await bundleVersion(cli) };
			}
			// No recoverable path: keep looking rather than handing a .cmd file
			// to Babel (which fails with a syntax error that names the wrong
			// problem) or to the backup mkdir (which fails with ENOTDIR).
			continue;
		}
		if (await looksLikeNativeBinary(candidate)) return resolveBinaryTarget(candidate);
		return { cliPath: candidate, kind: "installed", version: await bundleVersion(candidate) };
	}
	return { cliPath: candidates[candidates.length - 1], kind: "installed" };
};

/**
 * Resolved at module scope because nearly every command needs it, but a
 * *failure* here must not take `doctor` down with it: diagnosing a broken or
 * unsupported install is exactly when resolution fails, and a stack trace tells
 * the user nothing. Fall back to a best-effort path and let `doctor` report.
 */
const command = process.argv[2] ?? "report";
if (command === "unwatch" || command === "restore") disableWatch();
if (command === "unwatch") process.exit(0);

const TARGET: OmpTarget = await resolveTarget().catch((e: unknown) => {
	if (!READ_ONLY) throw e;
	const envPkg = process.env.OMP_PKG;
	// Never concatenate onto something that is not a package directory:
	// `omp.cmd/dist/cli.js` and `omp.exe/dist/cli.js` are not paths anyone can
	// act on. Report the conventional location instead and let `doctor` explain
	// the real problem.
	const usable = envPkg !== undefined && !isShellShim(envPkg) && !envPkg.match(/\.exe$/i);
	const fallback = usable
		? (envPkg!.endsWith(".js") ? envPkg! : path.join(envPkg!, "dist", "cli.js"))
		: globalPackageRoots()[0];
	console.error(`警告：无法确定 omp 目标（${e instanceof Error ? e.message : String(e)}）`);
	console.error(`      已回退到 ${fallback}，请运行 \`bun patch.ts doctor\` 查看完整诊断。`);
	return { cliPath: fallback, kind: "installed" as const };
});
const CLI_PATH = TARGET.cliPath;
const PKG = packageRoot(CLI_PATH);


/**
 * Read the bundle and fail with an actionable message when the target is not
 * a JavaScript text file. `Bun.file().text()` happily decodes a binary
 * launcher into replacement characters, and Babel then reports a syntax error
 * at line 1 column 0 with no hint about the real problem (seen in the wild on
 * macOS installs where `omp` resolved to a compiled binary).
 */
const readBundle = async (target: string): Promise<string> => {
	const bytes = new Uint8Array(await Bun.file(target).arrayBuffer());
	if (bytes.length === 0) throw new Error(`bundle is empty: ${target}`);
	const head = bytes.subarray(0, 512);
	const nulCount = head.filter(b => b === 0).length;
	const text = new TextDecoder().decode(bytes);
	const replacement = (text.slice(0, 1024).match(/\uFFFD/g) ?? []).length;
	if (nulCount > 0 || replacement > 4) {
		throw new Error(
			`not a JavaScript bundle: ${target}\n` +
			`  looks like a binary or compressed file (NUL bytes: ${nulCount}, invalid UTF-8 runs: ${replacement})\n` +
			`  this patcher rewrites dist/cli.js — the plain JS file shipped inside the package.\n` +
			`  If your omp is a compiled single-file binary, point the patcher at the package instead:\n` +
			`    OMP_PKG=/path/to/node_modules/@oh-my-pi/pi-coding-agent ./omp-zh.sh apply`,
		);
	}
	return text;
};
const DICT_PATH = path.join(WORK, "dict.json");
const DICT_EXTRA_PATH = path.join(WORK, "dict-extra.json");
// Backups live next to the installed bundle, not inside the patch repo:
// multiple clones of this repo can manage the same omp install, and the
// pristine copy must stay reachable no matter which clone applied the patch.
// Earlier releases kept them under the repo (`<repo>/backup`); that location
// stays readable so existing installs keep working, and the first write
// migrates them next to the bundle.
const PRIMARY_BACKUP_DIR = process.env.OMP_ZH_BACKUP ?? path.join(path.dirname(CLI_PATH), ".omp-zh-backup");
const LEGACY_BACKUP_DIR = path.join(WORK, "backup");

/** Directories that may hold backups, primary first. */
const backupDirs = (): string[] => {
	const dirs = [PRIMARY_BACKUP_DIR];
	if (path.resolve(LEGACY_BACKUP_DIR) !== path.resolve(PRIMARY_BACKUP_DIR)) dirs.push(LEGACY_BACKUP_DIR);
	return dirs;
};

const listBackupEntries = async (): Promise<{ dir: string; name: string; mtimeMs: number }[]> => {
	const out: { dir: string; name: string; mtimeMs: number }[] = [];
	for (const dir of backupDirs()) {
		const entries = await fs.readdir(dir).catch(() => [] as string[]);
		for (const name of entries) {
			if (!name.startsWith("cli.js.orig-")) continue;
			const stat = await fs.stat(path.join(dir, name)).catch(() => null);
			if (stat) out.push({ dir, name, mtimeMs: stat.mtimeMs });
		}
	}
	return out;
};

/** Path of the pristine bundle, wherever it currently lives. */
/**
 * Path of the pristine (unpatched) bundle, wherever it lives.
 *
 * The patcher writes timestamped snapshots (`cli.js.orig-<iso>`), and only an
 * older release ever wrote the fixed name `cli.js.orig-pristine`. Tools that
 * need English originals (`report`, `probe`) therefore used to fail on any
 * install created by the current patcher. Fall back to the newest timestamped
 * snapshot, which mirrors the currently installed version.
 */
/** Newest `cli.js.orig-*` snapshot inside `dir`, or null when there is none. */
const newestBackupIn = async (dir: string): Promise<string | null> => {
	let names: string[] = [];
	try {
		names = await Array.fromAsync(new Bun.Glob("cli.js.orig-*").scan({ cwd: dir }));
	} catch {
		return null;
	}
	let best: { path: string; mtime: number } | null = null;
	for (const name of names) {
		const full = path.join(dir, name);
		const stat = await Bun.file(full).stat().catch(() => null);
		if (!stat) continue;
		if (!best || stat.mtimeMs > best.mtime) best = { path: full, mtime: stat.mtimeMs };
	}
	return best?.path ?? null;
};

const pristinePath = async (): Promise<string | null> => {
	for (const dir of backupDirs()) {
		const candidate = path.join(dir, "cli.js.orig-pristine");
		if (await Bun.file(candidate).exists()) return candidate;
	}
	let best: { path: string; mtime: number } | null = null;
	for (const entry of await listBackupEntries()) {
		if (!best || entry.mtimeMs > best.mtime) best = { path: path.join(entry.dir, entry.name), mtime: entry.mtimeMs };
	}
	return best?.path ?? null;
};

/**
 * Newest unpatched snapshot sitting next to an explicitly named bundle.
 *
 * `check --code <path>` is used by CI against a freshly downloaded package, but
 * a maintainer may point it at an installed (already patched) file. Scanning
 * the patched text makes every anchor miss, which reads as a real regression.
 * Fall back to the sibling `.omp-zh-backup/` the patcher wrote, preferring the
 * newest snapshot so the report describes the current upstream version.
 */
const newestPristineBeside = (target: string): Promise<string | null> =>
	newestBackupIn(path.join(path.dirname(target), ".omp-zh-backup"));

/**
 * Copy every backup found in a legacy location into the primary
 * (bundle-adjacent) directory. Without this, a second clone of the repo sees
 * "汉化已应用" but has no pristine copy to restore from, and `apply` dies.
 * Runs before any command that reads backups.
 */
const migrateBackups = async (): Promise<void> => {
	const primary = path.resolve(PRIMARY_BACKUP_DIR);
	await fs.mkdir(primary, { recursive: true });
	for (const entry of await listBackupEntries()) {
		if (path.resolve(entry.dir) === primary) continue;
		const dest = path.join(primary, entry.name);
		if (await Bun.file(dest).exists()) continue;
		// Preserve mtime: restore ranks backups by it, and a fresh copyFile
		// timestamp would make an old bundle look like the newest one.
		await fs.copyFile(path.join(entry.dir, entry.name), dest);
		const srcStat = await fs.stat(path.join(entry.dir, entry.name));
		await fs.utimes(dest, srcStat.atime, srcStat.mtime);
	}
};

// Backups may live in either directory. Computed on demand in each command.
const BACKUP_DIR = PRIMARY_BACKUP_DIR;

const FN = "__omp_i18n_t";
const FN_BLOCK = "__omp_i18n_block";
const FN_FRAG = "__omp_i18n_f";
/** Builds a per-setting {raw value → display label} map from the setting def. */
const FN_VLM = "__omp_i18n_vlm";
/** Resolves the compact row's value cell: item map first, global table second. */
const FN_VR = "__omp_i18n_vr";
const DICT_VAR = "__omp_i18n_d";
const VAL_VAR = "__omp_i18n_vd";
const FLAG_VAR = "__omp_i18n_on";

// ── AST plumbing ────────────────────────────────────────────────────────────

interface AstNode {
	type: string;
	start?: number | null;
	end?: number | null;
	[key: string]: unknown;
}

const isAstNode = (v: unknown): v is AstNode =>
	typeof v === "object" && v !== null && typeof (v as { type?: unknown }).type === "string";

const nameOf = (node: AstNode | undefined): string =>
	node === undefined ? "" : String(node.name ?? "");

const propKeyOf = (node: AstNode): string => {
	const key = node.key as AstNode | undefined;
	if (!key) return "";
	if (key.type === "Identifier") return String(key.name ?? "");
	return key.type === "StringLiteral" ? String(key.value ?? "") : "";
};

const propNameOf = (member: AstNode | undefined): string => {
	if (!member || member.type !== "MemberExpression") return "";
	if (member.computed) return "";
	return nameOf(member.property as AstNode | undefined);
};

// ── role tables ─────────────────────────────────────────────────────────────

const CMP_OPS: Record<string, true> = {
	"==": true, "===": true, "!=": true, "!==": true, "<": true, ">": true, "<=": true, ">=": true,
};
const LOGIC_CALLS: Record<string, true> = {
	includes: true, startsWith: true, endsWith: true, indexOf: true, lastIndexOf: true, search: true,
	match: true, matchAll: true, test: true, exec: true, split: true, replace: true, replaceAll: true,
	localeCompare: true, charAt: true, slice: true, substring: true, equals: true, has: true, get: true,
	join: true, concat: true, filter: true, find: true, some: true, every: true, map: true, reduce: true,
};
const MUTATE_CALLS: Record<string, true> = {
	add: true, push: true, unshift: true, splice: true, set: true, insert: true, append: true, define: true,
};
/**
 * Theme/style helpers whose string arguments are rendered, verified against
 * upstream bundles: `fg`/`bold`/`dim`/`showStatus`/`showWarning`/... all
 * forward their text to the TUI. Minified names (`st`, `ts`, ...) are NOT
 * listed here even when they look display-ish — several of them are pure
 * data transforms (`e_`, `sZ`), so a name-based guess is unsafe at bundle
 * level. Unknown call sites fall through to `other`, which is only trusted
 * for phrase-like keys that appear exclusively outside logic roles.
 */
const STYLE_CALLS: Record<string, true> = {
	fg: true, bg: true, bold: true, dim: true, italic: true, underline: true, strikethrough: true,
	inverse: true, muted: true, accent: true, success: true, error: true, warning: true, info: true, hint: true,
	showStatus: true, showWarning: true, showError: true, showInfo: true, setStatus: true, output: true,
	notice: true, notify: true, toast: true, print: true, log: true, write: true, render: true,
	// `pe` is the bundle's visible-width helper; its argument is the very string
	// that gets rendered, so localizing it keeps the measurement correct.
	pe: true,
};
/** Calls that consume a string as data (lookup key, comparison basis, persisted value). */
const DATA_CALLS: Record<string, true> = {
	set: true, get: true, has: true, add: true, define: true, defineProperty: true, getOwnPropertyDescriptor: true,
	getModelRole: true, setSessionName: true, appendModeChange: true,
};
/**
 * Sibling property names that mark the enclosing object as model-facing
 * (tool definitions and their JSON-Schema parameters). Those descriptions are
 * part of the prompt, so translating them changes agent behavior — never touch
 * them, even when the text looks like ordinary copy.
 */
const MODEL_FACING_SIBLINGS: Record<string, true> = {
	parameters: true, inputSchema: true, loadMode: true,
	// NOTE: `summary` is intentionally absent. It is a *tool schema* sibling
	// (model-facing docs) in some objects and a *capability summary* shown in
	// `omp --help` in others. Treating it as universally model-facing is what
	// kept 33 capability lines English while every gap report said 0. The
	// capability objects are told apart by their sibling `defaultState`
	// (see classifyCapabilitySummary below); everywhere else `summary` is
	// simply a display key.
};
/** Sibling property names that mark the enclosing object as a UI descriptor. */
const UI_MARKERS: Record<string, true> = {
	tab: true, group: true, currentValue: true, value: true, values: true, options: true,
	category: true, icon: true, handle: true, handleTui: true, aliases: true, acpDescription: true,
};
const DISPLAY_KEYS: Record<string, true> = {
	label: true, description: true, title: true, displayName: true, placeholder: true, hint: true,
	subtitle: true, helpText: true, emptyText: true, tooltip: true, about: true, notice: true,
	caption: true, detail: true, warning: true, heading: true, message: true, text: true,
	selectorText: true, tips: true, footer: true, header: true,
	// Keyboard-shortcut panel rows: `{keys:[…], action:"Move by word"}`.
	// `action` was absent, so the whole panel rendered from untranslated
	// literals even though every phrase had a dictionary entry.
	action: true,
	// Styled inline spans: `{s:"muted", t:"navigate"}`. `t` carries the rendered
	// text of hint bars and status fragments — the `/` history footer
	// ("↑/↓ navigate · ⏎ select · ⌫ 末尾删除 · Esc cancel") was half English
	// because only the parts spelled as whole literals were seen.
	t: true,
	// Command/tool documentation strings that reach the `/` menu.
	doc: true,
	// Descriptive leads and empty-state text.
	lead: true, empty: true, contextNote: true, note: true, head: true,
	// Capability/feature summaries (`{debug:{summary:"Debug a running process
	// over DAP"}}`). These reach `omp --help` verbatim but had no display key,
	// so the classifier marked them `skip` and they stayed English while every
	// gap report said 0.
	summary: true,
};
const SCHEMA_KEYS: Record<string, true> = {
	inputSchema: true, parameters: true, properties: true, jsonSchema: true, argsSchema: true,
};
/**
 * Properties whose values are identities, lookups, or persisted configuration.
 * A key that ever appears in one of these positions is a data token, not copy,
 * so it is never translated — the same English string must keep matching
 * itself on both the producer and the consumer side.
 */
const DATA_PROPS: Record<string, true> = {
	default: true, values: true, name: true, id: true, key: true, type: true, kind: true,
	role: true, value: true, choices: true, enum: true, source: true, target: true, mode: true, op: true,
	tag: true, category: true, family: true, command: true, path: true, url: true, env: true, dir: true,
	file: true, action: true, selector: true, variant: true, icon: true, tab: true, scope: true,
};

/**
 * Text shapes that must not be rewritten: escapes, template placeholders,
 * printf specifiers, embedded code. Leading/trailing spaces are allowed —
 * several UI suffixes ("${sym} for commands") rely on them, and the lookup
 * preserves them verbatim.
 */
const RISKY_TEXT = /[\\\n\t\r]|\{\{|\}\}|\$\{|%\d|%s|:\/\/|[{}=;`]|^#|^--|^- /;

/* SQL detection lives in tools/sql-guard.ts so the patcher and the safety gate
 * share one definition (see that file for the incident it prevents). */
import { looksLikeSql } from "./tools/sql-guard";

/**
 * JavaScript prototype property names. A plain `dict["__proto__"]` returns
 * `Object.prototype` instead of `undefined`, so the usual `!== undefined`
 * guard silently treats these as dictionary HITS. Wrapping them corrupts real
 * logic: upstream code writes `if (k === "__proto__") continue` to skip
 * prototype-polluting keys, and `k === __omp_i18n_t("__proto__")` compares
 * against `Object.prototype` instead — the guard becomes dead code. Never
 * translate these, whatever the dictionaries say.
 */
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
	"__proto__",
	"constructor",
	"prototype",
	"__defineGetter__",
	"__defineSetter__",
	"__lookupGetter__",
	"__lookupSetter__",
	"hasOwnProperty",
	"isPrototypeOf",
	"propertyIsEnumerable",
	"toLocaleString",
	"toString",
	"valueOf",
]);

/** Own-property-only lookup; never walks the prototype chain. */
const dictGet = (dict: Record<string, string>, key: string): string | undefined =>
	Object.hasOwn(dict, key) && !FORBIDDEN_KEYS.has(key) ? dict[key] : undefined;

/**
 * Strings verified by hand to be pure display despite living in structural
 * positions (help section headers built with `push("USAGE")`, the daemon
 * table header array whose members only feed width math and rendering).
 * Listing them here keeps the general rules strict — `push`, short-token
 * arrays, and mutation calls stay banned for everything else — while these
 * specific labels still get translated.
 */
const STRUCTURAL_UI_STRINGS: Record<string, true> = {
	// GitHub ops table (pso): op→title map whose values are rendered as the
	// tool-call title; keys stay English. Only member is `repo_view` (11 chars,
	// below the prose threshold) so it needs an explicit entry.
	"GitHub Repo": true,
	USAGE: true,
	COMMANDS: true,
	ARGUMENTS: true,
	FLAGS: true,
	EXAMPLES: true,
	// Slash-command class field (`class mwt{api;name="annotate";description="..."}`):
	// the description renders in the "/" completion list, but a ClassBody
	// field is classified `schema:toolClass` because most such fields are
	// model-facing tool schemas. This one is UI.
	"Annotate a diff or text from a file, prompt, latest reply, or session": true,
	// daemon table header (jJ) — members are rendered verbatim, never compared
	NAME: true,
	STATE: true,
	PID: true,
	UPTIME: true,
	RESTARTS: true,
	COMMAND: true,
};

/**
 * Roles that render straight to the screen and can be translated on their own,
 * even when the same English text also lives in a data slot elsewhere.
 */
const SPLIT_SAFE_ROLES: Record<string, true> = {
	propDisplay: true,
	classDisplay: true,
	styleCall: true,
	assignDisplay: true,
	groupKey: true,
	groupArrayElem: true,
};

/**
 * Keys whose display copies are translated while their data copies stay
 * English (`SPLIT_SAFE_ROLES` only). Each entry was hand-audited with
 * `bun patch.ts probe <key>`: the display occurrences are pure labels (settings
 * rows, tab bar, tool renderers, sidebar groups), and the remaining occurrences
 * are lookup keys, persisted names, or protocol identifiers that must not move
 * (shellcheck `language:"Shell"`, todo phase `name:"Todos"`, TMDB `P178`,
 * tool-class `label="Debug"`).
 *
 * Without this list the conservative rule applies: a single data/identity
 * occurrence skips the whole key to avoid splitting one value across two
 * languages.
 */
const SPLIT_UI_STRINGS: Record<string, true> = {
	// Model picker tabs and kind filter: both render as labels, but the same
	// words also appear in `kind==="all"` comparisons and conditional returns.
	"All models": true,
	Kind: true,
	Chat: true,
	// Settings section headers inside a tab (`ui:{tab:"x",group:"General"}`).
	// The same word also appears in TAB_GROUPS (an ordering array compared with
	// indexOf), so the conservative rule skips the whole key; only the
	// rendered occurrence may be translated, the array element stays English.
	General: true,
	Input: true,
	Bash: true,
	Speech: true,
	Stream: true,
	Compaction: true,
	"Rules (TTSR)": true,
	Experimental: true,
	"Startup & Updates": true,
	Power: true,
	Agent: true,
	Git: true,
	Skills: true,
	Memory: true,
	"Auto-Learn": true,
	Mnemopi: true,
	Hindsight: true,
	SharpShooter: true,
	// settings tabs (tab bar labels; also present as category-map returns,
	// shellcheck language ids and statusline constants — all kept English)
	Model: true,
	Context: true,
	Shell: true,
	Tools: true,
	Tasks: true,
	Providers: true,
	// settings sidebar groups (also todo phase names / TMDB property names)
	Composer: true,
	Thinking: true,
	Prewalk: true,
	Vision: true,

	Todos: true,
	Developer: true,
	// settings sidebar group (also `super("Theme")` border title, which the
	// anchor table rewrites separately)
	Theme: true,
	// plan-mode options: rendered as choice labels, but also matched as
	// `P==="..."` decision strings and embedded in markdown option lists
	"Approve and compact context": true,
	"Approve and execute": true,
	"Refine plan": true,
	// plan/tooling description rendered with a choice label elsewhere
	"Approve a pending tool call": true,
	// tool rows in Settings → Tools and the matching tool-call renderers
	// (also tool-class `label=` display fields, which stay English)
	Debug: true,
	Ask: true,
	Security: true,
	"Speech Generation": true,
	"Web Search": true,
	"AST Grep": true,
	"AST Edit": true,
	// command list entry in --help (zwt={description}) vs the model-facing
	// class static description — only the help copy is translated.
	"Run the local CDP relay that lets the browser prelude drive your own Chrome tabs": true,
	// ── v18.10 audit ────────────────────────────────────────────────────────
	// Short labels whose *only* non-display occurrences are render helpers
	// (`Eo`/`ih` build a tool-call head, `rn`/`Ko` build buttons, `O` wraps a
	// span, `le` wraps text) or an identity copy that must stay English
	// (a discriminator like `k==="File"`, a table-header array, an XML tag).
	// Each was audited with `bun patch.ts probe <key>`; the split keeps the
	// identity copy English and translates the rendered one, so no producer /
	// consumer pair can end up in two languages.
	//
	// Deliberately NOT listed, because the label itself is the compared value:
	//   Abort / Approve / Revise  select() returns the option *label*, and the
	//                             caller compares it to decide the outcome.
	//   Authorization             HTTP header name (protocol identifier).
	//   internal error            error-classification substring.
	Find: true,
	Wait: true,
	Config: true,
	"Edit…": true,
	"By parent": true,
	Diagnostics: true,
	File: true,
	" daybreak": true,
	"Cancel job": true,
	Command: true,
	Commit: true,
	Configure: true,
	"Copy answer": true,
	Earlier: true,
	"empty deletes": true,
	Filter: true,
	Flat: true,
	Fork: true,
	"IDA Pro": true,
	Keep: true,
	Kill: true,
	Message: true,
	Path: true,
	Quit: true,
	References: true,
	Refresh: true,
	Remove: true,
	Scope: true,
	"Sign in to your providers": true,
	Stage: true,
	Staged: true,
	Stop: true,
	"Submit Result": true,
	Symbols: true,
	Tiny: true,
	Toggle: true,
	"user turns": true,
	"omp predict": true,
	// `BUILTIN_TOOL_HELP` capability summaries (`{grep:{summary:…,defaultState:"on"}}`)
	// reach `omp --help` verbatim. The same text is also a model-facing
	// `summary` class field on the tool class (`summary="Search file contents
	// by regex"`), which is classified `schema:toolClass` and bans the whole
	// key — so `--help` kept two English rows while the gap report said 0.
	// Allowlisted here: only the propDisplay copy is rewritten, the tool schema
	// keeps English.
	"Search file contents by regex": true,
	"Synthesize an answer from long-term memory": true,
	// Plan-review tool title (`{action:"apply",name:…,label:"Propose"}`). Its
	// sibling `labelPresenter("Propose","title")` is handled by an anchor, since
	// the minified local name (`cgl`) is invisible to role rules and the raw
	// call expression would otherwise ban the whole key.
	Propose: true,
	// Path row span (`{s:"muted",t:" in "}` → "src 位于 /path"). The same literal
	// is an element of the session-text compression table
	// (`[[" because of ","∴"],…,[" in ",":"],…]`), where it is a *matching key*
	// that must stay English — translating it would silently change how session
	// text is abbreviated, and `tools/regressions.test.ts` rejects wrapped code
	// fragments. `arrayElem` is not a split-safe role, so only the span moves.
	" in ": true,
	// Plan-review tool title (`{action:"discard",name:…,label:"Reject"}`). The
	// same word is an ACP permission option name
	// (`{optionId:"reject_once",name:"Reject",kind:"reject_once"}`), which is
	// protocol identity and must stay English; only the title is copy.
	Reject: true,
};

/**
 * Compact settings rows print the raw value (`true`, `auto`, `global`, ...)
 * taken straight from the schema, bypassing the dictionary. The reference
 * implementation maps those through `buildSettingValueLabels`, which sends
 * each value through `localizeUiText` — i.e. the same dictionary lookup used
 * for labels. Those keys are single lowercase tokens, which the scan must ban
 * as enum tokens (a `values:["auto",...]` array is a data slot), so the
 * mapping has to happen at the one render site instead of at each literal.
 *
 * Resolution is two-stage, mirroring the reference:
 *   1. per-item `valueLabels` built from the setting's own options
 *      (`__omp_i18n_vlm`, attached in `defToItem`) — this disambiguates
 *      collisions such as `none` meaning 关 / 无 / 隐藏 depending on the
 *      setting;
 *   2. this global table for everything without options: booleans and the
 *      option-less enums whose value cell cycles the raw token in place.
 * Keys below are the raw-value entries of the fork's settings table
 * (`zh-CN-settings.ts`, section "Raw enum/boolean values...") plus the
 * option-less enum tokens of v18. Anything else — paths, API keys, model ids,
 * free text — renders verbatim.
 */
const VALUE_LABELS: Record<string, string> = {
	true: "是",
	false: "否",
	auto: "自动",
	min: "最低",
	low: "低",
	medium: "中",
	high: "高",
	xhigh: "极高",
	max: "最高",
	default: "默认",
	on: "开",
	off: "关",
	none: "无",
	global: "全局",
	"per-project": "按项目",
	inherit: "继承",
	flex: "灵活",
	priority: "优先",
	// Raw tokens of the option-less enums (v18 keeps them as `type:"enum"`
	// rows that cycle in place; their value cell has no option label to map
	// through, so they resolve here). Unambiguous across every setting.
	always: "始终",
	discard: "丢弃",
	keep: "保留",
	once: "一次",
	"after-gap": "间隔后",
	aggressive: "激进",
	session: "会话",
	"per-call": "每次调用",
};

/**
 * Surgical rewrites at sites the literal scan cannot reach: panel border
 * titles drawn verbatim (`oi(e,"Settings")`, `ev(e,"Agent Hub",o)`,
 * `super("Queue Mode")`) and the compact row's value cell.
 *
 * Each entry is located by an exact substring of the current bundle and must
 * match exactly once — `apply` refuses to run otherwise. Anchors are claimed
 * before the scan's rewrites; a scan op overlapping an anchor is dropped with
 * a warning, because the anchor text is stable upstream code while scan ops
 * are heuristic hits.
 *
 * Titles deliberately NOT listed here, with the reason:
 *   - `"Save and quit"` — the same constant (`kbo`) feeds the plan-review
 *     action list and is compared with `h===kbo`; wrapping the definition
 *     would break that identity check.
 *   - `super("Theme")` / `super("Thinking Level")` / `super("Session Tree")` —
 *     already translated by the literal scan (their literals are reachable
 *     through `propDisplay`/`other` roles).
 *   - Every remaining `fg(`/`bold(` header is prose-shaped and already
 *     covered (or skipped) by the scan.
 */
interface AnchorPatch {
	name: string;
	find: string;
	replace: string;
	/** Allow (and rewrite) more than one occurrence. Default: require exactly one. */
	all?: true;
	/**
	 * Minifier-proof fallback. The bundle is re-minified on every release and
	 * every internal identifier is renamed (`Ke` -> `$e`, `KJr` -> `qZr`), so
	 * an anchor written against one build stops matching the next. `loose`
	 * carries the same anchor text with the volatile identifiers written as
	 * their old spellings; at apply time each identifier-shaped token is
	 * compiled to a wildcard capture and the captured spelling is substituted
	 * into the loose replacement's `$name` placeholders. Literals,
	 * punctuation and property names are still matched verbatim, so the
	 * anchor stays precise while surviving renames.
	 */
	loose?: { find: string; replace: string };
	/**
	 * Alternate spellings of the same anchor for upstream *refactors* (as
	 * opposed to renames, which the wildcard fallback handles). When upstream
	 * stops emitting a literal and starts building the same UI text from
	 * runtime values, the old `find` no longer exists in any release and no
	 * amount of wildcarding recovers it. Each alternate is tried with the same
	 * exact-then-wildcard strategy; whichever matches wins. Keeping the old
	 * spelling as the primary keeps every already-supported release working.
	 */
	alts?: readonly { find: string; replace: string }[];
}

const ANCHOR_PATCHES: readonly AnchorPatch[] = [
	// First-run setup uses its own renderer rather than the standard TUI text helpers.
	{ name: "setup scene heading", find: 'o=[le([O(n,"strong")])];if(r)o.push(le([O(r,"muted")]));', replace: `o=[le([O(${FN_FRAG}(n),"strong")])];if(r)o.push(le([O(${FN_FRAG}(r),"muted")]));`,
	  // v18.18: 首启页头从「数组字面量」改为两条条件 push（title/subtitle），并
	  // 改走 `ht(se([...]))` 的块包装。旧拼写在 18.18 产物里完全不存在，
	  // 通配兜底也救不回来（标识符外的结构也变了），只能按新形态补 alt。
	  alts: [{ find: 's.push(ht(se([O(r,"strong")],{role:"omp.setup.title"}),"title")),i)s.push(ht(se([O(i,"muted")],{role:"omp.setup.subtitle"}),"subtitle"))',
	    replace: `s.push(ht(se([O(${FN_FRAG}(r),"strong")],{role:"omp.setup.title"}),"title")),i)s.push(ht(se([O(${FN_FRAG}(i),"muted")],{role:"omp.setup.subtitle"}),"subtitle"))` },
	    // v19.2.0: 首启页改由 T9d 渲染，标题/副标题各自套一层 re(...)。
	    { find: 's.push(`${o}${re(n.style("strong",t.title),i)}`),t.subtitle)s.push(`${o}${re(n.fg("muted",t.subtitle),i)}`);',
	      replace: `s.push(\`\${o}\${re(n.style("strong",${FN_FRAG}(t.title)),i)}\`),t.subtitle)s.push(\`\${o}\${re(n.fg("muted",${FN_FRAG}(t.subtitle)),i)}\`);` }] },
	{ name: "setup sign-in subtitle", find: "`Sign in to one or more providers. Press ${wt(\"tui.select.cancel\")} when you're done.`", replace: ` ${FN}("Sign in to one or more providers. Press {{key}} when you're done.").replace("{{key}}",wt("tui.select.cancel"))`,
	  // v19.2.0: 取消键文案改由 Bh(Jo("tui.select.cancel","escape")) 动态渲染。
	  alts: [{ find: "get subtitle(){return`Sign in to one or more providers. Press ${Bh(Jo(\"tui.select.cancel\",\"escape\"))} when you're done.`}",
	    replace: `get subtitle(){return ${FN}("Sign in to one or more providers. Press {{key}} when you're done.").replace("{{key}}",Bh(Jo("tui.select.cancel","escape")))}` },
	    // v19.3.0: 键名解析再收一层，Bh(Jo(...)) → BDa()（内部统一算
	    // keymap 与 ascii/preset 两种写法）。模板前缀不变，{{key}} 现场求值。
	    { find: "`Sign in to one or more providers. Press ${BDa()} when you're done.`",
	      replace: ` ${FN}("Sign in to one or more providers. Press {{key}} when you're done.").replace("{{key}}",BDa())` }] },
	{ name: "setup progress", find: '`Setup step ${this.#n+1} of ${this.scenes.length}`', replace: ` ${FN}("Setup step {{current}} of {{total}}").replace("{{current}}",String(this.#n+1)).replace("{{total}}",String(this.scenes.length))`, all: true,
	  // v18.18: 进度行改由渲染器 #v(e,t) 用局部变量拼接（私有字段不复存在）。
	  alts: [{ find: '`Setup step ${s+1} of ${o.length}`',
	    replace: ` ${FN}("Setup step {{current}} of {{total}}").replace("{{current}}",String(s+1)).replace("{{total}}",String(o.length))` },
	    // v19.2.0: 进度行由 $Qu.term() 用 t.index() / t.scenes.length 拼装。
	    { find: 'step:`Setup step ${t.index()+1} of ${t.scenes.length}`',
	      replace: `step:${FN}("Setup step {{current}} of {{total}}").replace("{{current}}",String(t.index()+1)).replace("{{total}}",String(t.scenes.length))` }] },
	{ name: "setup saved heading", find: '`${E.status.success} Setup saved`', replace: `${FN_FRAG}(\`\${E.status.success} Setup saved\`)`, all: true,
	  // v19.2.0: 成功符号改由 theme.symbols.symbol("status.success") 提供。
	  alts: [{ find: 'vX(r.fg("success",`${r.symbols.symbol("status.success")} Setup saved`),o))',
	    replace: `vX(r.fg("success",${FN_FRAG}(\`\${r.symbols.symbol("status.success")} Setup saved\`)),o))` }] },
	// Help epilogue: environment-variable / tool / plugin / useful-command
	// reference block rendered by $3e (getExtraHelpText). Wrap the whole
	// template in the fragment translator so each row resolves through the
	// dictionary at runtime.
	{ name: "help epilogue block", find: "function $3e(){return`${H.bold(\"Environment Variables:\")}", replace: `function $3e(){return ${FN_FRAG}(\`\${H.bold("Environment Variables:")}` },
	// Closing half of the pair above. It exists only to finish the wrapper's
	// parenthesis, so once templates are rewritten per piece the whole span is
	// gone — `verify` treats it the same way as every other such anchor.
	{ name: "help epilogue close", find: "omp agents unpack --project - Export bundled subagents to ./.omp/agents`", replace: `omp agents unpack --project - Export bundled subagents to ./.omp/agents\`)` },
	// help examples: 9 template literals embedding the CLI binary via ${$e}.
	// Wrap each in the fragment translator so the comment lines resolve
	// through the dictionary (longest-match substitution).
	{ name: "help example: interactive mode", find: "`# Interactive mode\n  ${$e}`", replace: `${FN_FRAG}(\`# Interactive mode\n  \${$e}\`)` },
	{ name: "help example: interactive with prompt", find: '`# Interactive mode with initial prompt\n  ${$e} "List all .ts files in src/"`', replace: `${FN_FRAG}(\`# Interactive mode with initial prompt\n  \${$e} "List all .ts files in src/"\`)` },
	{ name: "help example: include files", find: '`# Include files in initial message\n  ${$e} @prompt.md @image.png "What color is the sky?"`', replace: `${FN_FRAG}(\`# Include files in initial message\n  \${$e} @prompt.md @image.png "What color is the sky?"\`)` },
	{ name: "help example: non-interactive", find: '`# Non-interactive mode (process and exit)\n  ${$e} -p "List all .ts files in src/"`', replace: `${FN_FRAG}(\`# Non-interactive mode (process and exit)\n  \${$e} -p "List all .ts files in src/"\`)` },
	{ name: "help example: continue", find: '`# Continue previous session\n  ${$e} --continue "What did we discuss?"`', replace: `${FN_FRAG}(\`# Continue previous session\n  \${$e} --continue "What did we discuss?"\`)` },
	{ name: "help example: shell shortcut", find: "`# Create a shell shortcut for a work profile\n  ${$e} --profile work --alias omp-work`", replace: `${FN_FRAG}(\`# Create a shell shortcut for a work profile\n  \${$e} --profile work --alias omp-work\`)` },
	{ name: "help example: fuzzy model", find: '`# Use different model (fuzzy matching)\n  ${$e} --model opus "Help me refactor this code"`', replace: `${FN_FRAG}(\`# Use different model (fuzzy matching)\n  \${$e} --model opus "Help me refactor this code"\`)` },
	{ name: "help example: limit models", find: "`# Limit model cycling to specific models\n  ${$e} --models claude-sonnet,claude-haiku,gpt-4o`", replace: `${FN_FRAG}(\`# Limit model cycling to specific models\n  \${$e} --models claude-sonnet,claude-haiku,gpt-4o\`)` },
	{ name: "help example: export html", find: "`# Export a session file to HTML\n  ${$e} --export ~/.omp/agent/sessions/--path--/session.jsonl`", replace: `${FN_FRAG}(\`# Export a session file to HTML\n  \${$e} --export ~/.omp/agent/sessions/--path--/session.jsonl\`)` },
	// v18.8 新增的 goal 模式示例。
	{ name: "help example: goal mode", find: '`# Start working on a goal immediately\n  ${$e} --goal "Investigate the importer"`', replace: `${FN_FRAG}(\`# Start working on a goal immediately\n  \${$e} --goal "Investigate the importer"\`)` },
	// CLI flag description composed via template interpolation (`--thinking`).
	// Runtime error/support messages composed via template interpolation.
	{ name: "cli missing-arg error", find: "`Missing required argument: ${c}`", replace: `${FN_FRAG}(\`Missing required argument: \${c}\`)` },
	// v18.8: usage 报表消息从模板改为拼接（`${u}` 插值消失），按新拼写补 alts。
	{ name: "usage no-credentials", find: "`No credentials found${u}. Run \\`omp\\` and use /login to add accounts.\n`", replace: `${FN_FRAG}(\`No credentials found\${u}. Run \\\`omp\\\` and use /login to add accounts.\n\`)`,
	  alts: [{ find: "c=\"No credentials found. Run `omp` and use /login to add accounts.\\n\"", replace: "c=__omp_i18n_f(\"No credentials found. Run `omp` and use /login to add accounts.\\n\")" }] },
	{ name: "usage no-data", find: "`No usage data${u}. Stored credentials are for providers without a usage endpoint.\n`", replace: `${FN_FRAG}(\`No usage data\${u}. Stored credentials are for providers without a usage endpoint.\n\`)`,
	  alts: [{ find: "c=`No usage data. Stored credentials are for providers without a usage endpoint.\n`;", replace: `c=${FN_FRAG}(\`No usage data. Stored credentials are for providers without a usage endpoint.\n\`);` }] },
	{ name: "plugin install hint", find: "`\nInstall plugins with: ${$e} plugin install <package>`", replace: `${FN_FRAG}(\`\nInstall plugins with: \${$e} plugin install <package>\`)` },
	{ name: "subcommand help hint", find: "`\nRun \\`${t} ${i.name} --help\\` for details.\n`", replace: `${FN_FRAG}(\`\nRun \\\`\${t} \${i.name} --help\\\` for details.\n\`)` },
	{ name: "subcommand usage header", find: "`USAGE\n  ${A0s(t,i.name,a)}\n`", replace: `${FN_BLOCK}(\`USAGE\n  \${A0s(t,i.name,a)}\n\`)` },
		// Autocomplete dropdown descriptions: run through the fragment translator so
		// dynamic labels like "Force: 12 active tools" resolve per-piece.
				// Slash-menu / status / update-notification dynamic copy: wrap each
		// template in the fragment translator and translate the fixed pieces.
		{ name: "force autocomplete desc", find: "t===0?\"Force: no active tools\":`Force: ${t} active tools`", replace: `t===0?${FN_FRAG}(\"Force: no active tools\"):${FN_FRAG}(\`Force: \${t} active tools\`)` },
		{ name: "green cmd desc", find: "description=\"Generate a prompt to iterate on CI failures until the branch is green\"", replace: `description=${FN}(\"Generate a prompt to iterate on CI failures until the branch is green\")` },
		{ name: "review cmd desc", find: "description=\"Launch interactive code review\"", replace: `description=${FN}(\"Launch interactive code review\")` },
		// /init 是 markdown 命令：这一行是 frontmatter **数据**，不是会被求值的
		// JS。包 helper 会把调用源码当成字符串塞进 description，运行时补全列表
		// 再过一次片段翻译，就显示成 `__omp_i18n_t("为当前代码库生成…")`（#6 真机
		// 反馈）。直接写译文。
		// 19.1.0 起，同一句英文在 bundle 里出现两次：一次是 /init 的 frontmatter，
		// 一次是上游 prompt-perturbation 表（JSON 里的 "source" 键）——后者的
		// 变体清单全英文，是给模型做扰动的匹配键，不该跟着译。把 name: init
		// 一起带上，锚点就只命中 frontmatter 这一处。
		{ name: "init cmd desc", find: "name: init\ndescription: Generate AGENTS.md for current codebase", replace: "name: init\ndescription: 为当前代码库生成 AGENTS.md" },
		{ name: "update notification", find: "`New version ${e} is available. Run: `", replace: `${FN_FRAG}(\`New version \${e} is available. Run: \`)`,
		  // v19.2.0: 版本号改从 e.version 取。
		  alts: [{ find: 'let t=`New version ${e.version} is available. Run: `',
		    replace: `let t=${FN_FRAG}(\`New version \${e.version} is available. Run: \`)` }] },
		{ name: "tool output expansion status", find: "`Tool output expansion: ${this.ctx.toolOutputExpanded?\"enabled\":\"disabled\"}`", replace: `${FN_FRAG}(\`Tool output expansion: \${this.ctx.toolOutputExpanded?\"enabled\":\"disabled\"}\`)` },
				// Settings panel bottom hint bar: fragment-translate the concatenated
		// key hints ("Enter to change \u00b7 Tab to jump tabs \u00b7 ...").
				// Agent Hub section tabs.
						// Central status/warning sinks: every showStatus/showWarning call in the
		// bundle flows through these two renderers, so fragment-translating the
		// message at the sink covers all dynamic templates at once.
				// Agent Hub hint bars (three width-dependent variants).
		{ name: "agent hub hint narrow",
		  find: "`${n}j/k:select  Enter:open  t:${s}  Tab:details  r/x:manage  Esc:close`",
		  replace: `${FN_FRAG}(\`\${n}j/k:select  Enter:open  t:\${s}  Tab:details  r/x:manage  Esc:close\`)`,
		  // 上游后来把快捷键提示改为动态渲染（`j/k:select` → ${keys(["j","k"])}:select），
		  // 字面量随之消失，只能按新形态另写一条。
		  alts: [
		    { find: "`${n}${zt([\"j\",\"k\"])}:select  ${we(\"enter\")}:open  ${we(\"t\")}:${s}  ${we(\"tab\")}:details  ${zt([\"r\",\"x\"])}:manage  ${we(\"escape\")}:close`",
		      replace: `${FN_FRAG}(\`\${n}\${zt(["j","k"])}:select  \${we("enter")}:open  \${we("t")}:\${s}  \${we("tab")}:details  \${zt(["r","x"])}:manage  \${we("escape")}:close\`)` },
		    // v19.2.0: 键位名改由 Mn()/Vr() 动态渲染。
		    { find: 'if(r<t7d)return e.theme.fg("dim",`${i}j/k:select  ${a}:open  t:${o}  ${d}:details  r/x:manage  ${l}:close`);',
		      replace: `if(r<t7d)return e.theme.fg("dim",${FN_FRAG}(\`\${i}j/k:select  \${a}:open  t:\${o}  \${d}:details  r/x:manage  \${l}:close\`));` },
		  ] },
		{ name: "agent hub hint detail",
		  find: "`${n}1:agents  2:activity  Tab:roster  PgUp/PgDn:scroll  Enter:open  t:${s}  Esc:roster`",
		  replace: `${FN_FRAG}(\`\${n}1:agents  2:activity  Tab:roster  PgUp/PgDn:scroll  Enter:open  t:\${s}  Esc:roster\`)`,
		  // 上游后来把快捷键提示改为动态渲染（`j/k:select` → ${keys(["j","k"])}:select），
		  // 字面量随之消失，只能按新形态另写一条。
		  alts: [
		    { find: "`${n}1:agents  2:activity  ${we(\"tab\")}:roster  ${zt([\"pageUp\",\"pageDown\"])}:scroll  ${we(\"enter\")}:open  ${we(\"t\")}:${s}  ${we(\"escape\")}:roster`",
		      replace: `${FN_FRAG}(\`\${n}1:agents  2:activity  \${we("tab")}:roster  \${zt(["pageUp","pageDown"])}:scroll  \${we("enter")}:open  \${we("t")}:\${s}  \${we("escape")}:roster\`)` },
		    // v19.2.0: 键位名改由 Mn()/Vr() 动态渲染。
		    { find: 'if(n)return e.theme.fg("dim",`${i}1:agents  2:activity  ${d}:roster  ${c}:scroll  ${a}:open  t:${o}  ${l}:roster`);',
		      replace: `if(n)return e.theme.fg("dim",${FN_FRAG}(\`\${i}1:agents  2:activity  \${d}:roster  \${c}:scroll  \${a}:open  t:\${o}  \${l}:roster\`));` },
		  ] },
		{ name: "agent hub hint wide",
		  find: "`${n}1:agents  2:activity  j/k/wheel:select  PgUp/PgDn:details  Enter/click:open  t:${s}  r:revive  x:kill  Esc:close`",
		  replace: `${FN_FRAG}(\`\${n}1:agents  2:activity  j/k/wheel:select  PgUp/PgDn:details  Enter/click:open  t:\${s}  r:revive  x:kill  Esc:close\`)`,
		  // 上游后来把快捷键提示改为动态渲染（`j/k:select` → ${keys(["j","k"])}:select），
		  // 字面量随之消失，只能按新形态另写一条。
		  alts: [
		    { find: "`${n}1:agents  2:activity  ${zt([\"j\",\"k\"])}/wheel:select  ${zt([\"pageUp\",\"pageDown\"])}:details  ${we(\"enter\")}/click:open  ${we(\"t\")}:${s}  ${we(\"r\")}:revive  ${we(\"x\")}:kill  ${we(\"escape\")}:close`",
		      replace: `${FN_FRAG}(\`\${n}1:agents  2:activity  \${zt(["j","k"])}/wheel:select  \${zt(["pageUp","pageDown"])}:details  \${we("enter")}/click:open  \${we("t")}:\${s}  \${we("r")}:revive  \${we("x")}:kill  \${we("escape")}:close\`)` },
		    // v19.2.0: 键位名改由 Mn()/Vr() 动态渲染。
		    { find: 'return e.theme.fg("dim",`${i}1:agents  2:activity  j/k/wheel:select  ${c}:details  ${a}/click:open  t:${o}  r:revive  x:kill  ${l}:close`)}function h7d',
		      replace: `return e.theme.fg("dim",${FN_FRAG}(\`\${i}1:agents  2:activity  j/k/wheel:select  \${c}:details  \${a}/click:open  t:\${o}  r:revive  x:kill  \${l}:close\`))}function h7d` },
		  ] },
		{ name: "agent hub roster hint",
		  find: "cs(b.fg(\"dim\",\"1:agents  j/k:select  Enter:transcript  Space:follow  f:filter  s:scope  /:search  Esc:close\"),e)",
		  replace: `cs(b.fg(\"dim\",${FN_FRAG}(\"1:agents  j/k:select  Enter:transcript  Space:follow  f:filter  s:scope  /:search  Esc:close\")),e)`,
		  // 上游后来把快捷键提示改为动态渲染（`j/k:select` → ${keys(["j","k"])}:select），
		  // 字面量随之消失，只能按新形态另写一条。
		  alts: [
		    { find: "`1:agents  ${zt([\"j\",\"k\"])}:select  ${we(\"enter\")}:transcript  ${we(\"space\")}:follow  ${we(\"f\")}:filter  ${we(\"s\")}:scope  /:search  ${we(\"escape\")}:close`",
		      replace: `${FN_FRAG}(\`1:agents  \${zt(["j","k"])}:select  \${we("enter")}:transcript  \${we("space")}:follow  \${we("f")}:filter  \${we("s")}:scope  /:search  \${we("escape")}:close\`)` },
		    // v19.2.0: 名册页脚改由 FOt(...o.fg("dim",...)) 渲染，键位名用 Mn()/Vr()。
		    { find: 'p.push(FOt(e,o.fg("dim",`1:agents  j/k:select  ${Mn("tui.select.confirm","enter",o)}:transcript  ${Vr(o,"space")}:follow  f:filter  s:scope  /:search  ${Mn("tui.select.cancel","escape",o)}:close`),n))',
		      replace: `p.push(FOt(e,o.fg("dim",${FN_FRAG}(\`1:agents  j/k:select  \${Mn("tui.select.confirm","enter",o)}:transcript  \${Vr(o,"space")}:follow  f:filter  s:scope  /:search  \${Mn("tui.select.cancel","escape",o)}:close\`)),n))` },
		  ] },
		// showError root renderer: same sink approach as status/warning.
		{ name: "error sink", find: "showError(e){let t=new re(`Error: ${e}`,1,0)", replace: `showError(e){e=${FN_FRAG}(e);let t=new re(\`Error: \${e}\`,1,0)`,
		  // v18.18: 错误行不再自建 `re(...)`，统一走状态行渲染器 `ure.line("error",e)`。
		  alts: [{ find: 'showError(e){this.ctx.present(ure.line("error",e))}',
		    replace: `showError(e){this.ctx.present(ure.line("error",${FN_FRAG}(e)))}` },
		    // v19.2.0: 错误行统一走 Ws(pvo,{tone:"error",message:e})。
		    { find: 'showError(e){this.#c(()=>Ws(pvo,{tone:"error",message:e}))}',
		      replace: `showError(e){e=${FN_FRAG}(e);this.#c(()=>Ws(pvo,{tone:"error",message:e}))}` }] },
		// 会话录制状态行：纯渲染文本（`Recording to <path> · /record again to stop`）。
		// 用 FN_FRAG 包裹，片段表按运行时拼接结果翻译；private 字段名（#$.path）
		// 不进锚点，匹配时由通配兜底捕获。
		// 面板底部键位提示条：20+ 种变体全部由 #Ct() 拼、renderFooter(e,t,n) 统一渲染。
		// 锚定渲染出口给 t 过一次片段翻译，所有变体（models/providers/type to
		// search/use for this session/kind/cancel…）一并覆盖，且新增变体无需改锚点。
		{ name: "panel footer bar", find: "renderFooter(e,t,n){return this.chipRanges=[],n?n():ce(E.fg(\"dim\",t),e)}", replace: `renderFooter(e,t,n){t=${FN_FRAG}(t);return this.chipRanges=[],n?n():ce(E.fg("dim",t),e)}`,
	  // v19.2.0: renderFooter 被 UKi(e,t,n)（paintPickerFooter）取代，
	  // 提示条文案在 typeof s==="string" 分支渲染。
	  alts: [{ find: 'function UKi(e,t,n){let r=e.props(),o=hT(e),i=[],s=o.hint===void 0?FKi(r.actions):o.hint;if(s!==null&&yTe(s).length>0){let a=typeof s==="string"?t.style("muted",s):Un(t,s);',
	    replace: `function UKi(e,t,n){let r=e.props(),o=hT(e),i=[],s=o.hint===void 0?FKi(r.actions):o.hint;if(s!==null&&yTe(s).length>0){let a=typeof s==="string"?t.style("muted",${FN_FRAG}(s)):Un(t,s);` },
	    // v19.3.0: UKi 重构为 DSs(e,t,n)，hint 判定辅助同步改名
	    // （hT→XT、FKi→LSs、yTe→oEe），字符串分支落点仍是 t.style("muted",s)。
	    { find: 'function DSs(e,t,n){let r=e.props(),o=XT(e),i=[],s=o.hint===void 0?LSs(t,r.actions):o.hint;if(s!==null&&oEe(s).length>0){let a=typeof s==="string"?t.style("muted",s):Un(t,s);',
	      replace: `function DSs(e,t,n){let r=e.props(),o=XT(e),i=[],s=o.hint===void 0?LSs(t,r.actions):o.hint;if(s!==null&&oEe(s).length>0){let a=typeof s==="string"?t.style("muted",${FN_FRAG}(s)):Un(t,s);` }] },
		// 滚动型面板的页脚不经 renderFooter，而是自己拼好再 setText：
		//   holdFocus(){this.#o=`<esc> to close`}
		//   let s=`<PgUp>/<PgDn> scroll · `
		// 两段都是纯展示文案，包片段翻译。
		// "/" 补全列表里的 skill 汇总行：`29 skills`。计数单位是纯展示文本。
		// 技能计数：中文不需要复数，直接把单位内联，避免片段替换把
		// "skills.omp.sh" 这类标识符里的 skills 也换掉。
		// 设置项 description 是带插值的模板串时，静态扫描收不到（只收无插值的），
		// 需单独包片段翻译。上游这类目前只有两条。
		// /model、/switch 补全项的描述前缀：`Model: <provider>/<id>`。
		// all:true 因为两个命令共用同一段内联函数。
		// "/" 补全列表的 skill 汇总行：`29 skills`。中文不需要复数，直接内联单位，
		// 避免片段替换把 "skills.omp.sh" 这类标识符里的 skills 也换掉。
		{ name: "slash skill count", find: 'description:`${i} skill${i===1?"":"s"}`', replace: `description:\`\${i} 个技能\`` },
		{ name: "slash model desc prefix", find: 'return t?`Model: ${t.provider}/${t.id}`:"Model: none selected"', replace: `return t?${FN_FRAG}(\`Model: \${t.provider}/\${t.id}\`):${FN_FRAG}("Model: none selected")`, all: true },
		// 设置面板外观页的预览区标题（多处独立字面量）。
		// 模型/角色选择器的页脚由 aCl() 独立拼好（四个 switch 分支各自 return 模板），
		// 不经 renderFooter。在调用点包片段翻译，四个分支一并覆盖。
		// 双击 Esc 的 getter 描述：带插值的模板，静态扫描收不到。
		// 鼠标点击聚焦：getter 里用局部变量 ${e} 拼 Shift，静态扫描收不到。
		// 设置项描述里的模板串（含运行时插值）：静态扫描只收无插值模板，
		// 这类必须靠锚点包片段翻译。
		// 设置项描述中的模板串（含运行时插值）：静态扫描收不到，必须锚点包片段翻译。
		// 模型面板标题：两种形态（All available models / <提供商> · N models），
		// 片段翻译拼好的整串（"N models" 等在片段表内）。
		{ name: "model panel title (all)", find: "r=`All available models${n}`;break}", replace: `r=${FN_FRAG}(\`All available models\${n}\`);break}`,
	  // v19.2.0: 标题改由 case/default 拼装，局部变量名由 n/r 变为 s/a。
	  alts: [{ find: 'default:a=`All available models${s}`}return r(e.style("muted",` ${a}`))',
	    replace: `default:a=${FN_FRAG}(\`All available models\${s}\`)}return r(e.style("muted",\` \${a}\`))` }] },
		// 键位提示行（move/select/cancel/save/close…）：全仓库几十处共用 Oi()
		// 渲染出口。label 是运行时变量，不能走 FN（verify 断言字面量实参），
		// 也不能走 FN_FRAG（子串替换会污染含同词的英文句子，实测误伤 3000+）。
		// 直接对运行时词典做 hasOwn 精确查表：命中即用译文，未命中回退原文。
		{ name: "keybinding hints", find: 'i.push(le([O(r.label,"muted")]))', replace: `i.push(le([O(Object.hasOwn(__omp_i18n_d,r.label)?__omp_i18n_d[r.label]:r.label,"muted")]))`, all: true,
	  // v19.2.0: 键位行改由 Tpd(e) 渲染（role:"omp.overlay.hints" 复用），
	  // 仍按运行时词典精确查表，不走子串替换。
	  alts: [{ find: 'function Tpd(e){return E("row",{align:"center",gap:"xs",children:[E("kbd",{keys:e.keys},void 0,!1,void 0,this),E("text",{spans:[{s:"muted",t:e.label}]},void 0,!1,void 0,this)]},e.nodeKey,!0,void 0,this)}',
	    replace: 'function Tpd(e){return E("row",{align:"center",gap:"xs",children:[E("kbd",{keys:e.keys},void 0,!1,void 0,this),E("text",{spans:[{s:"muted",t:Object.hasOwn(__omp_i18n_d,e.label)?__omp_i18n_d[e.label]:e.label}]},void 0,!1,void 0,this)]},e.nodeKey,!0,void 0,this)}' }] },
		{ name: "model panel title (provider)", find: 'r=`${t.label} \\xB7 ${t.annotation??"0"} models${n}`;', replace: `r=${FN_FRAG}(\`\${t.label} \\xB7 \${t.annotation??"0"} models\${n}\`);`,
	  // v19.2.0: 标题改由 case"provider" 的三个分支拼装（锁定/刷新中/正常）。
	  alts: [{ find: 'case"provider":a=i.locked?`${i.label} \\xB7 not configured`:t.isRefreshing(i.providerId)?`${i.label} \\xB7 refreshing model list\\u2026`:`${i.label} \\xB7 ${i.annotation??"0"} models${s}`;break;',
	    replace: `case"provider":a=i.locked?${FN_FRAG}(\`\${i.label} \\xB7 not configured\`):t.isRefreshing(i.providerId)?${FN_FRAG}(\`\${i.label} \\xB7 refreshing model list\\u2026\`):${FN_FRAG}(\`\${i.label} \\xB7 \${i.annotation??"0"} models\${s}\`);break;` }] },
{ name: "status sink", find: "showStatus(e,t){let s=this.ctx.chatContainer.children", replace: `showStatus(e,t){e=${FN_FRAG}(e);let s=this.ctx.chatContainer.children`,
		  // v18.9: 局部变量 s→n 后首选精确失配，而短锚点的通配兜底会命中 320 个方法（不唯一）。
		  // 加一条当前拼写（含后续判别式）作为 alt，精确匹配优先命中；旧版本仍走首选。
		  alts: [{ find: 'showStatus(e,t){let n=this.ctx.chatContainer.children,s=n.length>0?n[n.length-1]:void 0,i={styleFn:t?.dim??!0?(l)=>S.fg("dim",l):void 0,toast:t?.toast}', replace: `showStatus(e,t){e=${FN_FRAG}(e);let n=this.ctx.chatContainer.children,s=n.length>0?n[n.length-1]:void 0,i={styleFn:t?.dim??!0?(l)=>S.fg("dim",l):void 0,toast:t?.toast}` },
		    // v18.18.8: style 对象增加 action 字段，局部变量 r/s 重排，`S.fg`→`R.fg`。
		    // 首选拼写只是 `showStatus(e,t){let s=this...` 这么一段前缀，通配兜底会命中
		    // 380+ 处函数头（不唯一），所以这里必须给到完整判别式。
		    { find: 'showStatus(e,t){let n=this.ctx.chatContainer.children,r=n.length>0?n[n.length-1]:void 0,s={styleFn:t?.dim??!0?(l)=>R.fg("dim",l):void 0,toast:t?.toast,action:t?.action}',
		      replace: `showStatus(e,t){e=${FN_FRAG}(e);let n=this.ctx.chatContainer.children,r=n.length>0?n[n.length-1]:void 0,s={styleFn:t?.dim??!0?(l)=>R.fg("dim",l):void 0,toast:t?.toast,action:t?.action}` },
		    // v19.2.0: 状态行改走 shell.transcript + Ws(YEa,{message:e,...})。
		    { find: 'showStatus(e,t){let n=this.ctx.shell.transcript,r=t?.action,o=()=>Ws(YEa,{message:e,',
		      replace: `showStatus(e,t){e=${FN_FRAG}(e);let n=this.ctx.shell.transcript,r=t?.action,o=()=>Ws(YEa,{message:e,` }] },
		{ name: "warning sink", find: "showWarning(e,t){let s=new re(`Warning: ${e}`,1,0)", replace: `showWarning(e,t){e=${FN_FRAG}(e);let s=new re(\`Warning: \${e}\`,1,0)`,
		  // v18.18: 同 error sink，改由 `ure.line("warning",e)` 渲染；第二参数变成
		  // options（hideWithToolActivity），消息仍是第一个参数。
		  alts: [{ find: 'showWarning(e,t){let n=ure.line("warning",e);',
		    replace: `showWarning(e,t){let n=ure.line("warning",${FN_FRAG}(e));` },
		    // v19.2.0: 警告行改由 Ws(pvo,{tone:"warning",message:e}) 渲染。
		    { find: 'showWarning(e,t){let n=()=>Ws(pvo,{tone:"warning",message:e});this.#c(t?.hideWithToolActivity?()=>Ws(YPe,{visible:()=>!this.ctx.hideToolActivity,children:n()}):n)}',
		      replace: `showWarning(e,t){e=${FN_FRAG}(e);let n=()=>Ws(pvo,{tone:"warning",message:e});this.#c(t?.hideWithToolActivity?()=>Ws(YPe,{visible:()=>!this.ctx.hideToolActivity,children:n()}):n)}` },
	    // v19.3.0: JSX 组件渲染（Ms→E、Oyo→Oyo，此处只换出口名不动结构）。
	    // `Warning: ` 前缀由组件内 xba[tone] 拼，故只包消息本体。
	    { find: 'showWarning(e,t){let n=()=>Ms(Oyo,{tone:"warning",message:e});',
	      replace: `showWarning(e,t){let n=()=>Ms(Oyo,{tone:"warning",message:${FN_FRAG}(e)});` }] },
{ name: "agent hub tabs", find: "`${e(\"agents\",\"1 Agents\")}${b.fg(\"dim\",b.sep.dot)}${e(\"activity\",\"2 Activity\")}`", replace: ` ${FN_FRAG}(\`\${e(\"agents\",\"1 Agents\")}\${b.fg(\"dim\",b.sep.dot)}\${e(\"activity\",\"2 Activity\")}\`)`,
	  // v19.2.0: 页签渲染函数 g7d 改用 e.dimSep 分隔。
	  alts: [{ find: 'return`${r("agents","1 Agents")}${e.dimSep}${r("activity","2 Activity")}`',
	    replace: `return ${FN_FRAG}(\`\${r("agents","1 Agents")}\${e.dimSep}\${r("activity","2 Activity")}\`)` }] },
{ name: "settings hint bar", find: "c.push(hs(b.fg(\"dim\",this.#y()),e))", replace: `c.push(hs(b.fg(\"dim\",${FN_FRAG}(this.#y())),e))`,
	  // v19.2.0: 底部提示条改由 xjc(r,o,w) 拼好后经 Uwt 渲染。
	  alts: [{ find: '_.push(Uwt(n,n.fg("dim",xjc(r,o,w)),i)),_.push(eIr(n,i,n.symbols.box.bottomLeft,n.symbols.box.bottomRight))',
	    replace: `_.push(Uwt(n,n.fg("dim",${FN_FRAG}(xjc(r,o,w))),i)),_.push(eIr(n,i,n.symbols.box.bottomLeft,n.symbols.box.bottomRight))` },
	    // v19.3.0: 拼装函数 xjc→ymd，渲染函数 Uwt→x_t，边框 eIr→_zr。
	    { find: 'C.push(x_t(n,n.fg("dim",ymd(n,r,o,S)),i)),C.push(_zr(n,i,n.symbols.box.bottomLeft,n.symbols.box.bottomRight))',
	      replace: `C.push(x_t(n,n.fg("dim",${FN_FRAG}(ymd(n,r,o,S))),i)),C.push(_zr(n,i,n.symbols.box.bottomLeft,n.symbols.box.bottomRight))` }] },
{ name: "tool activity hidden status", find: "`Tool activity is hidden \\u2014 show it with ${t} before expanding`", replace: `${FN_FRAG}(\`Tool activity is hidden \\u2014 show it with \${t} before expanding\`)` },
	// 搜索框前缀：上游写成带两个空格的字面量。`"  Search: "` 同时出现在一处宽度计算
	// 用的字符串数组里，扫描会整键弃译，于是输入框一直显示英文；这里只包渲染用的
	// 那两处，`/^Search: /` 的正则和数组仍读原文。
	{ name: "search box prefix (style)", find: 'n.style("muted","  Search: ")', replace: `n.style("muted",${FN_FRAG}("  Search: "))` },
	{ name: "search box prefix (fg)", find: 'e.fg("muted","  Search: ")', replace: `e.fg("muted",${FN_FRAG}("  Search: "))` },
	{ name: "search box prefix (query)", find: 're(p?`  Search: ${p}`:"  Type to search",n,"")', replace: `re(p?${FN_FRAG}("  Search: ")+p:${FN_FRAG}("  Type to search"),n,"")` },
	// 占位符同理：字面量带两个前导空格，不是字典键，补键前先单独锚定。
	{ name: "search box placeholder (wrap)", find: 're("  Type to search",Math.max(1,r-2),"")', replace: `re(${FN_FRAG}("  Type to search"),Math.max(1,r-2),"")` },
	{ name: "search box placeholder (style)", find: 'n.style("muted","  Type to search")', replace: `n.style("muted",${FN_FRAG}("  Type to search"))` },
{ name: "autocomplete description resolver", find: "function KJr(e){if(\"getAutocompleteDescription\"in e&&typeof e.getAutocompleteDescription===\"function\")return e.getAutocompleteDescription()??e.description??\"\";return e.description??\"\"}", replace: `function KJr(e){var d;if(\"getAutocompleteDescription\"in e&&typeof e.getAutocompleteDescription===\"function\")d=e.getAutocompleteDescription()??e.description??\"\";else d=e.description??\"\";return ${FN_FRAG}(d)}` },
		// Keyboard Shortcuts panel: the markdown table is built by joining rows; wrap
		// the joined result in the fragment translator so each action phrase resolves.
				// Keyboard Shortcuts panel: the markdown table is built by joining rows; wrap
		// the joined result in the fragment translator so each action phrase resolves.
												// Keyboard Shortcuts panel: wrap the built markdown in the fragment translator
		// so each action phrase in the table resolves through the dictionary.
	{ name: "keyboard shortcuts panel", find: "M8(this.ctx,\"Keyboard Shortcuts\",e)", replace: `M8(this.ctx,${FN}(\"Keyboard Shortcuts\"),${FN_FRAG}(e))`,
	  // v18.8: 面板打开调用改为 this.#o(title, content)，内容构建函数改名 nen。
	  alts: [{ find: "this.#o(\"Keyboard Shortcuts\",nen(e))", replace: `this.#o(${FN}(\"Keyboard Shortcuts\"),${FN_FRAG}(nen(e)))` }] },
	// `/hotkeys` panels: their table headers are short tokens ("Key"/"Keys",
	// "Action"), below the fragment translator's length floor, so they must be
	// wrapped at the definition site. Two panel classes carry their own copy of
	// the same table, so both spellings are anchored.
	{ name: "hotkeys table headers", find: 'cols:[{id:"keys",head:"Key"},{id:"action",head:"Action",grow:1}]', replace: `cols:[{id:"keys",head:${FN}("Key")},{id:"action",head:${FN}("Action"),grow:1}]` },
	{ name: "hotkeys table headers (alt ids)", find: 'cols:[{id:"keys",head:"Keys"},{id:"does",head:"Action",grow:1}]', replace: `cols:[{id:"keys",head:${FN}("Keys")},{id:"does",head:${FN}("Action"),grow:1}]` },
	// One hotkeys row builds its action from a keybinding lookup, so the rendered
	// text ("… (↑ when empty)") never exists as a literal and the dictionary —
	// which stores the source spelling with the word "Up" — cannot match it.
	// Wrap the template so the finished string resolves through the dictionary.
	{ name: "hotkeys browse-history action", find: 'action:`Move cursor / browse history (${Ne("up")} when empty)`', replace: `action:${FN_FRAG}(\`Move cursor / browse history (\${Ne("up")} when empty)\`)` },

	{ name: "settings panel title", find: 'oi(e,"Settings")', replace: `oi(e,${FN}("Settings"))` },
	{ name: "btw history title", find: 'oi(e,"BTW history")', replace: `oi(e,${FN}("BTW history"))` },
	// two render paths of the same panel share the literal
	{ name: "agent hub title", find: 'oi(e,"Agent Hub")', replace: `oi(e,${FN}("Agent Hub"))`, all: true },
	// composed headers: `Agent Hub · <id>` renders through the fragment
	// translator, which substitutes the `Agent Hub` piece inside the finished
	// string (full-string lookup can never match a dynamic suffix).
	{ name: "agent hub header (dot-id)", find: "`Agent Hub \\xB7 ${r.id}`", replace: `${FN_FRAG}(\`Agent Hub \\xB7 \${r.id}\`)` },
	{ name: "agent hub header (agentId)", find: "`Agent Hub ${b.sep.dot} ${this.deps.agentId}`", replace: `${FN_FRAG}(\`Agent Hub \${b.sep.dot} \${this.deps.agentId}\`)`,
	  // v19.2.0: 头部改由 N8d 渲染，agentId 取自 t.deps。
	  alts: [{ find: 'o=[e.fg("accent",`Agent Hub ${r} ${n}`)]',
	    replace: `o=[e.fg("accent",${FN_FRAG}(\`Agent Hub \${r} \${n}\`))]` }] },
	{ name: "recent logs title", find: 'oi(this.#l,"Recent Logs")', replace: `oi(this.#l,${FN}("Recent Logs"))`,
	  // v18.8: 标题改传 `new yot({title:...})` 构造参数。
	  alts: [{ find: 'new yot({title:"Recent Logs"', replace: `new yot({title:${FN}("Recent Logs")` }] },
	{ name: "move-to-directory title", find: 'oi(t,"Move to directory")', replace: `oi(t,${FN}("Move to directory"))` },
	{ name: "raw provider stream title", find: 'oi(this.#u,"Raw Provider Stream")', replace: `oi(this.#u,${FN}("Raw Provider Stream"))`,
	  // v18.8: 标题改传 `new yot({title:...})` 构造参数。
	  alts: [{ find: 'new yot({title:"Raw Provider Stream"', replace: `new yot({title:${FN}("Raw Provider Stream")` }] },
	// v18.8: 标题提取为模块级常量 jsn，三处消费（Rc({title:jsn})、
	// Ac(e,jsn)、le(jsn,{role})）。在定义点包一次即可全部生效。
	{ name: "extension control center title", find: 'oi(e,"Extension Control Center")', replace: `oi(e,${FN}("Extension Control Center"))`,
	  alts: [{ find: 'var jsn="Extension Control Center"', replace: `var jsn=${FN}("Extension Control Center")` }] },
	// Table headers drawn by `QM` (bordered table chrome).
	// Table/sidebar titles: upstream moved these from a helper call
	// (`ev(e,"Models",s)`) to a constructor argument
	// (`new UPe("Models",{min,max},...)`) and an inline width computation
	// (`GD(e,"Agent Hub",w)`); the wildcard matcher absorbs the rename, the
	// finds below track the call shape.
	{ name: "agent hub table title", find: 'GD(e,"Agent Hub",o.left?.width??0)', replace: `GD(e,${FN}("Agent Hub"),o.left?.width??0)` },
	{ name: "models table title", find: 'new UPe("Models",', replace: `new UPe(${FN}("Models"),`,
	  // v19.3.0: 表格标题从构造参数挪进 class 字段（label="Models"）。
	  alts: [{ find: 'class kbo{id="models";label="Models";', replace: `class kbo{id="models";label=${FN}("Models");` }] },
	{ name: "agents table title", find: 'new UPe("Agents",', replace: `new UPe(${FN}("Agents"),`,
	  // v19.3.0: 同 models，改成 class 字段。
	  // v19.4.0: 改成 picker 的 title 字面量，扫描直接翻译，锚点退休。
	  alts: [{ find: 'class hbo{id="agents";label="Agents";', replace: `class hbo{id="agents";label=${FN}("Agents");` },
	    { find: 'R("picker",{title:"Agents"', replace: `R("picker",{title:${FN}("Agents")` }] },
	// Panel titles passed to `OverlayPanel` via `super(...)`.
	// v18.8: super() 第二参数新增 role id（omp.overlay.*），按新形态补 alts。
	// v19.2.0: 上游删除了「Queue Mode」浮层（队列改为 HUD 的 Steering / After yield
	// 分组）与「Show Images」浮层（改为设置项 Show Inline Images）。两处新文案都是
	// 普通字面量，扫描直接翻译，不再需要锚点。
	{ name: "debug tools title", find: 'super("Debug Tools")', replace: `super(${FN}("Debug Tools"))`,
	  // v19.4.0: 面板标题改由组件 title 属性承载；v19.4.1 两个面板各有一处，
	  // 组件名也不再是 Wza，故按 title 字面量精确锚定两处。
	  all: true,
	  alts: [{ find: '{title:"Debug Tools",items:', replace: `{title:${FN}("Debug Tools"),items:` },
	    { find: '{title:"Debug Tools",icon:"bug",noun:"tools"', replace: `{title:${FN}("Debug Tools"),icon:"bug",noun:"tools"` }] },
	// v19.2.0: 上游不再用 super("History") 画浮层边框（改为 E("picker",{title:...})），
	// 且 "History" 由扫描直接翻译，本锚点按 obsolete 退休（旧的 role-id 拼写一并删除：
	// 其字面量 "omp.overlay.history" 不是词典键，会让 obsolete 判定永远不成立）。
	{ name: "history title", find: 'super("History")', replace: `super(${FN}("History"))` },
	{ name: "theme selector title", find: 'super("Theme")', replace: `super(${FN}("Theme"))`,
	  alts: [{ find: 'super("Theme","omp.overlay.theme")', replace: `super(${FN}("Theme"),"omp.overlay.theme")` },
	    // v19.2.0: 主题选择并入首启场景 gWa；标题/副标题是普通字面量（扫描直接
	    // 翻译），step:"Theme" 落在 other 角色被扫描跳过，这里补译。
	    { find: 'step:"Theme"', replace: `step:${FN}("Theme")` }] },
	// v19.2.0: MCP 向导改用 op(theme,"Add MCP Server",...) 与 overlay head，
	// 两者都是普通字面量，扫描直接翻译，本锚点按 obsolete 退休。
	{ name: "add mcp server title", find: 'super("Add MCP Server")', replace: `super(${FN}("Add MCP Server"))`,
	  // v19.4.0: 标题只作为表格首行渲染（`du(t.theme,"Add MCP Server",…)`）。
	  alts: [{ find: 'du(t.theme,"Add MCP Server",o,t.width)', replace: `du(t.theme,${FN}("Add MCP Server"),o,t.width)` }] },
	// v19.2.0: 该标题改为 picker 的 title 字面量，扫描直接翻译，本锚点按 obsolete 退休。
	{ name: "spend rate-limit reset title", find: 'super("Spend a saved rate-limit reset")', replace: `super(${FN}("Spend a saved rate-limit reset"))`,
	  // v19.4.0: 标题变成 picker 数据对象的 title 字段，扫描直接翻译。
	  alts: [{ find: 'title:"Spend a saved rate-limit reset",rows:', replace: `title:${FN}("Spend a saved rate-limit reset"),rows:` }] },
	// both plugin panels build their sidebar label the same way and share
	// the `super("Plugins")` border title
	{ name: "plugins tab label", find: "label:`${b.icon.package} Plugins`", replace: `label:\`\${b.icon.package} \${${FN}("Plugins")}\``, all: true,
	  // v19.4.0: 侧栏标签不再拼图标，改为固定短语；两处面板标题各走 title/head。
	  // v19.4.0: 侧栏标签不再拼图标，改为固定短语；picker 标题由
	  // "plugins panel title" 覆盖，卡片 head 由本条覆盖。
	  alts: [{ find: 'R("card",{head:"Plugins",role:nVt', replace: `R("card",{head:${FN}("Plugins"),role:nVt` }] },
	{ name: "plugins panel title", find: 'super("Plugins")', replace: `super(${FN}("Plugins"))`, all: true,
	  // v18.8: 两个插件面板的 super 第二参数分叉（role id 与 图标常量 a9e），各补一条 alt。
	  alts: [
	    { find: 'super("Plugins","omp.overlay.plugins")', replace: `super(${FN}("Plugins"),"omp.overlay.plugins")` },
	    { find: 'super("Plugins",a9e)', replace: `super(${FN}("Plugins"),a9e)` },
	    // v19.2.0: 插件面板改用 E("picker",{title:"Plugins",...})；"Plugins" 在
	    // 其它 ObjectProperty 位置被判 stray，扫描整词跳过，故由锚点补译。
	    { find: 'title:"Plugins",icon:"plus",noun:"plugins"', replace: `title:${FN}("Plugins"),icon:"plus",noun:"plugins"` },
	  ] },
	// Providers settings page: a tab-bar section label, not the sidebar entry
	// v19.2.0: Providers 已是 settings 分区的 label 字面量，扫描直接翻译，本锚点按 obsolete 退休。
	{ name: "providers section label", find: 'new $E("Providers",', replace: `new $E(${FN}("Providers"),`,
	  // v19.4.0: 分组名是行数据里的 group 字段，同一字面量两处；设置树里另有 label。
	  alts: [{ find: 'group:"Providers",dot:', replace: `group:${FN}("Providers"),dot:` },
	    { find: 'providers:{label:"Providers",lead:', replace: `providers:{label:${FN}("Providers"),lead:` }] },
	// Compact settings row value cell: the raw value is printed as-is
	// (`true`/`false`/`auto`/`global`/...). Submenu rows (v18 routes every
	// enum/number/string setting that owns an option list here) get a
	// per-setting {raw value → display label} map attached in `defToItem`;
	// booleans and option-less enums fall back to the global table inside
	// `__omp_i18n_vr`, which is enough because their token sets are
	// unambiguous. Rows without a value set (text, provider limits,
	// multiselect) render verbatim.
	{
		name: "settings row value labels (submenu)",
		find: 'case"submenu":return{...s,currentValue:this.#P(e.path,t),submenu:',
		replace: `case"submenu":return{...s,currentValue:this.#P(e.path,t),valueLabels:${FN_VLM}(e.options),submenu:`,
		// v19.2.0: 行构造器 M() 改成 {...gt,shown:...}，选项表来自 x(ue)。
		alts: [{ find: 'case"submenu":return{...gt,shown:R(ue.path,Me)};',
		  replace: `case"submenu":return{...gt,currentValue:String(Me??""),valueLabels:${FN_VLM}(x(ue)),shown:R(ue.path,Me)};` }],
	},
	{
		name: "settings row value cell",
		find: 'te(String(e.currentValue??""),f,os.Omit)',
		replace: `te(${FN_VR}(e),f,os.Omit)`,
		// v19.2.0: 取值渲染改由 qCr(t.row,n) 承担；choice 控件自带 options
		// （value/label 对），switch 控件的真假走全局对照表。
		alts: [{ find: 'value:t.heading?"":qCr(t.row,n),heading:t.heading',
		  replace: `value:t.heading?"":${FN_VR}({currentValue:qCr(t.row,n),valueLabels:${FN_VLM}(t.row?.control?.options??[]),values:t.row?.control?.k==="switch"?["true","false"]:t.row?.control?.k==="choice"?(t.row.control.options??[]).map((Ot)=>String(Ot.value)):void 0}),heading:t.heading` }],
	},
	// The search index feeds every keystroke through the row text; the
	// translated option labels must be searchable too, else typing 重建 stops
	// finding the Resize Scrollback row.
	{
		name: "settings row search index",
		find: 'if(e.values)t+=` ${e.values.join(" ")}`;return Opn(t)}',
		replace: `if(e.values)t+=\` \${e.values.join(" ")}\`;if(e.valueLabels)t+=\` \${Object.values(e.valueLabels).join(" ")}\`;return Opn(t)}`,
		// v19.2.0: 索引行改用 e.cycle（选项原值）。
		alts: [{ find: 'if(e.cycle)t+=` ${e.cycle.join(" ")}`;return t.replaceAll("\\t","   ").replace(/[\\r\\n]+/g," ").replace(/\\s+/g," ").trim()}',
		  replace: `if(e.cycle)t+=\` \${e.cycle.join(" ")}\`;if(e.valueLabels)t+=\` \${Object.values(e.valueLabels).join(" ")}\`;return t.replaceAll("\\t","   ").replace(/[\\r\\n]+/g," ").replace(/\\s+/g," ").trim()}` }],
	},
	// Keyboard-shortcuts panel section titles.
	//
	// `title:"Navigation"` / `"Editing"` / `"Other"` sit in `propDisplay`, but the
	// same strings also appear as protocol discriminants elsewhere in the bundle
	// (`s.type==="Navigation"`), and one banning occurrence disqualifies the key
	// wholesale — so the panel titles stayed English while the dictionary had
	// every translation. Anchor the exact panel shape instead of the bare key.
	// Only the `title:"…"` span is rewritten. An earlier version included the
	// neighbouring `action:"End of line"` in the match, which *claimed* that
	// span: anchors are reserved before the scan runs, so the action text was
	// dropped from translation and stayed English — the very bug this panel was
	// supposed to fix. Keep the anchor tight so the scan still owns the actions.
	{ name: "keyboard shortcuts panel titles",
	  find: 'return[{title:"Navigation",rows:[{keys:[',
	  replace: `return[{title:${FN}("Navigation"),rows:[{keys:[` },
	{ name: "keyboard shortcuts editing title",
	  find: '}]},{title:"Editing",rows:[',
	  replace: `}]},{title:${FN}("Editing"),rows:[` },
	// Generic modal footer: `PgUp/PgDn scroll · Esc to close`. Built from a
	// conditional prefix plus the close key, so the literal never exists whole.
	{ name: "modal footer scroll hint",
	  find: 'let d=`${l?"PgUp/PgDn scroll \\xB7 ":""}${r.closeKey??"Esc"} to close`',
	  replace: `let d=${FN_FRAG}(\`\${l?"PgUp/PgDn scroll \\xB7 ":""}\${r.closeKey??"Esc"} to close\`)` },
	// MCP connect banner: `Connected to MCP 2 servers: a, b.` — count and names
	// are interpolated, so the phrase table has to carry the translated form.
	// Settings tab labels. Nine of the ten are wrapped by the scan; `files` sits
	// next to a tool-class property of the same name, and one banned occurrence
	// disqualifies the whole key, so that one tab stayed English.
	// Slash-command descriptors built by a positional helper:
	//   XUs("fast", "Toggle fast service (priority tier)")
	// The helper stores the argument in `description:t`, so wrapping inside the
	// helper would wrap a variable rather than the literal. Wrap at the call site.
	// Toggle status lines that interpolate an on/off word. The literal never
	// exists whole (`Skill listing: on`), so the dictionary key cannot match it;
	// wrap the template so the finished string resolves at runtime.
	// Toggle status lines. Wrapping the template alone is not enough: the on/off
	// word is produced by a ternary, so it is not part of the static text the
	// fragment table rewrites — the row rendered `技能列表：on`. Translate the
	// state word through the helper too.
	// Settings detail pane: the description and preview rows are printed straight
	// from the item (`e.fg("muted", n.description)`), so a `get description()`
	// that the scan already wrapped in `__omp_i18n_f` is re-read as plain text
	// here and rendered untranslated. Translate at this renderer instead.
	{ name: "settings detail description",
	  find: 'e.fg("accent",n.label)),t)),n.description)r.push(""),r.push(...Ye(e.fg("muted",n.description),t))',
	  replace: `e.fg("accent",n.label)),t)),n.description)r.push(""),r.push(...Ye(e.fg("muted",${FN_FRAG}(n.description)),t))` },

	// History-panel footer: `iQd` returns [keybinding, label] pairs and only
	// `delete at end` was wrapped, so the row rendered
	// "↑/↓ navigate · ⏎ select · ⌫ 末尾删除 · Esc cancel".
	{ name: "history footer labels",
	  find: 'return[[wc(e),"navigate"],[Mn("tui.select.confirm","enter",e),"select"],[Er(e,"delete"),"delete at end"],[Mn("tui.select.cancel","escape",e),"cancel"]]',
	  replace: `return[[wc(e),${FN}("navigate")],[Mn("tui.select.confirm","enter",e),${FN}("select")],[Er(e,"delete"),${FN}("delete at end")],[Mn("tui.select.cancel","escape",e),${FN}("cancel")]]` },

	// `Preview:` caption above the settings preview pane. The dictionary has the
	// entry, but the label is passed straight into `fg("muted", …)` at three
	// render sites, so the scan never saw it as a display literal.
	{ name: "settings preview caption (inline)", all: true,
	  find: 'r.push(...Ye(e.fg("muted","Preview:"),t))',
	  replace: `r.push(...Ye(e.fg("muted",${FN}("Preview:")),t))` },
	{ name: "settings preview caption (row)",
	  find: 'h=m?["",n.fg("muted","Preview:"),...m]:[]',
	  replace: `h=m?["",n.fg("muted",${FN}("Preview:")),...m]:[]` },
	{ name: "skill listing status",
	  find: 'getTuiAutocompleteDescription:(e)=>`Skill listing: ${lw.get(e.ctx.session.settings)?"on":"off"}`',
	  // `__omp_i18n_t` takes a literal, so wrap each ternary branch instead of
	  // the expression: `${t("on")}` is a literal arg, `${t(x?"on":"off")}` is not.
	  replace: `getTuiAutocompleteDescription:(e)=>${FN_FRAG}(\`Skill listing: \${lw.get(e.ctx.session.settings)?${FN}("on"):${FN}("off")}\`)` },
	{ name: "extended context status",
	  find: 'if(n==="status")return`Extended context is ${oBs(e)}.`',
	  replace: `if(n==="status")return ${FN_FRAG}(\`Extended context is \${oBs(e)}.\`)`,
	  // v19.4.0: 状态词不再走 oBs()，直接内联三目；后缀是 `"on"/"off"`。
	  alts: [{ find: 'if(r==="status")return`Extended context is ${o?"on":"off"}.`',
	    replace: `if(r==="status")return ${FN_FRAG}(\`Extended context is \${${FN}("on")}/\${${FN}("off")}.\`)` }] },
	// `oBs` returns the raw on/off word; translate at the source so every caller
	// benefits (`__omp_i18n_t(oBs(e))` would be a non-literal argument).
	{ name: "extended context state word",
	  find: 'function oBs(e){return I_.get(e)?"on":"off"}',
	  replace: `function oBs(e){return I_.get(e)?${FN}("on"):${FN}("off")}`,
	  // v19.4.0: `oBs` 改为签名头构造器（`{Authorization, "x-api-key"}`），
	  // on/off 词直接内联在上述状态行里，由那条锚点覆盖。
	  alts: [{ find: 'function oBs(e){return{...PGd(e),"anthropic-version":Vx(eOn)', replace: `function oBs(e){return{...PGd(e),"anthropic-version":Vx(eOn)` }] },
	{ name: "command descriptor: fast",
	  find: 'XUs("fast","Toggle fast service (priority tier)")',
	  replace: `XUs("fast",${FN}("Toggle fast service (priority tier)"))` },
	{ name: "command descriptor: ultrafast",
	  find: 'XUs("ultrafast","Toggle Ultrafast service on supported OpenAI-family models")',
	  replace: `XUs("ultrafast",${FN}("Toggle Ultrafast service on supported OpenAI-family models"))` },
	{ name: "settings tab label: files",
	  find: 'files:{label:"Files",lead:',
	  replace: `files:{label:${FN}("Files"),lead:` },
	{ name: "mcp connecting summary",
	  find: 'function HXs(e){return`Connecting to MCP servers: ${D1t(e)}\\u2026`}',
	  replace: `function HXs(e){return ${FN_FRAG}(\`Connecting to MCP servers: \${D1t(e)}\\u2026\`)}` },
	{ name: "mcp connected summary",
	  find: 'return`Connected to MCP ${UXs(n.length)}: ${D1t(n)}.`',
	  replace: `${FN_FRAG}(\`Connected to MCP \${UXs(n.length)}: \${D1t(n)}.\`)` },
	{ name: "mcp connecting",
	  find: 'n.set(ye().fg("muted",`\\u25CC "${e}" is still connecting...`))',
	  replace: `n.set(ye().fg("muted",${FN_FRAG}(\`\\u25CC "\${e}" is still connecting...\`)))`,
	  // v19.4.0: 渲染器改名 jo，成功/进行中两个分支同处一地。
	  alts: [{ find: 'r.set(jo("muted",`\\u25CC "${e}" is still connecting...`))',
	    replace: `r.set(jo("muted",${FN_FRAG}(\`\\u25CC "\${e}" is still connecting...\`)))` }] },
	{ name: "mcp connected one",
	  find: 'n.set(ye().fg("success",`${ye().symbols.symbol("status.enabled")} Connected to "${e}"`))',
	  replace: `n.set(ye().fg("success",${FN_FRAG}(\`\${ye().symbols.symbol("status.enabled")} Connected to "\${e}"\`)))`,
	  // v19.4.0: 图标查表改走 uX()，颜色包装改走 jo()。
	  alts: [{ find: 'r.set(jo("success",`${uX("status.enabled")} Connected to "${e}"`))',
	    replace: `r.set(jo("success",${FN_FRAG}(\`\${uX("status.enabled")} Connected to "\${e}"\`)))` }] },
	// Markdown export of the shortcut panel: headers and section titles are
	// pushed as bare literals (`t.push(\`**${r.title}**\`, "| Key | Action |", …)`),
	// so neither is reachable by the scan.
	{ name: "shortcuts markdown table header",
	  find: 't.push(`**${r.title}**`,"| Key | Action |","|-----|--------|")',
	  replace: `t.push(${FN_FRAG}(\`**\${r.title}**\`),${FN}("| Key | Action |"),${FN}("|-----|--------|"))` },
	{ name: "keyboard shortcuts other title",
	  find: '}]},{title:"Other",rows:[{keys:[',
	  replace: `}]},{title:${FN}("Other"),rows:[{keys:[` },
	// Plan-review tool title: `src/ui/tools/propose.tsx:46`
	// `labelPresenter("Propose","title")`. The helper is a module-local function,
	// so the bundler renames it (`cgl` in 19.4.10) — a role rule keyed on the
	// source name can never fire on the minified bundle. Anchor on the stable
	// string pair instead: the title is the first argument (UI copy), the second
	// (`"title"`) is the payload field name and stays English.
	{ name: "propose tool title",
	  find: '("Propose","title")',
	  replace: `(${FN}("Propose"),"title")` },

];

/**
 * Semantic anchors — resolved by AST role instead of by bundle text.
 *
 * The text anchors above each pin one *spelling* of a call site, so every
 * upstream refactor costs a new `alts` entry. These name the thing we actually
 * depend on and let the AST find it:
 *
 *   sink       wrap parameter #N of the method that really renders a notice,
 *              skipping the thin forwarding shells upstream keeps beside it.
 *   tone table wrap the tone→label strings a notice component looks its
 *              prefix up in.
 *
 * Being AST-based they survive renames, reordering, inlining into class
 * fields, and helper reshuffles — the three failure modes that broke
 * 18.18.1, 18.18.8 and 19.3.0 (see tools/semantic-anchor.ts for the history).
 * They are tried *before* the text spellings; whichever resolves first wins, so
 * an old release that only matches its text anchor keeps working.
 */
interface SinkAnchor {
	kind: "sink";
	name: string;
	/** Method names to resolve; each must land on exactly one real body. */
	methods: readonly string[];
	/** Index of the parameter carrying the user-visible message. */
	param: number;
	/**
	 * Text anchors this entry supersedes when it resolves. Listed so a release
	 * where the semantic form applies does not *also* apply the old spelling
	 * (which would double-wrap and push the key through the translator twice).
	 */
	supersedes?: readonly string[];
}

interface ToneTableAnchor {
	kind: "tone-table";
	name: string;
	entries: Readonly<Record<string, string>>;
	supersedes?: readonly string[];
}

type SemanticAnchor = SinkAnchor | ToneTableAnchor;

const SEMANTIC_ANCHORS: readonly SemanticAnchor[] = [
	// Every notice (error / warning / status) goes through a per-tone renderer
	// whose first parameter is the message. Wrapping it there catches all
	// dynamic templates at once — including ones upstream adds later.
	{ kind: "sink", name: "semantic: error sink", methods: ["showError"], param: 0,
	  supersedes: ["error sink"] },
	{ kind: "sink", name: "semantic: warning sink", methods: ["showWarning"], param: 0,
	  supersedes: ["warning sink"] },
	{ kind: "sink", name: "semantic: status sink", methods: ["showStatus"], param: 0,
	  supersedes: ["status sink"] },
	// The `Warning: `/`Error: ` prefixes the notice component renders come from
	// this table, not from the message — translating it covers the prefix even
	// when the sink anchor moves.
	{ kind: "tone-table", name: "semantic: notice tone table",
	  entries: { warning: "Warning", error: "Error" } },
];

// ── role classification ─────────────────────────────────────────────────────

type Role =
	| "objKey" | "importSrc" | "directive"
	| "logic" | "arrayTok" | "mutate" | "schema" | "dataValue"
	| "groupKey" | "groupArrayElem"
	| "propDisplay" | "styleCall" | "classDisplay" | "assignDisplay"
	| "arrayElem" | "other";

interface Occurrence {
	start: number;
	end: number;
	role: Role;
	via: string;
	snippet: string;
}

interface Classified {
	role: Role;
	via: string;
}

const classifyLiteral = (node: AstNode, parents: AstNode[]): Classified => {
	const parent = parents[parents.length - 1];
	const grand = parents[parents.length - 2];

	if (parent) {
		const isMemberish = parent.type === "ObjectProperty" || parent.type === "ObjectMethod" ||
			parent.type === "ObjectTypeProperty" || parent.type === "ClassProperty" ||
			parent.type === "ClassMethod" || parent.type === "PropertyDefinition";
		if (isMemberish && parent.key === node && !parent.computed) return { role: "objKey", via: parent.type };
		if ((parent.type.startsWith("Import") || parent.type.startsWith("Export")) && parent.source === node) {
			return { role: "importSrc", via: parent.type };
		}
		if (parent.type === "ExpressionStatement" && grand?.type === "Program") return { role: "directive", via: "program" };
		// `get description(){ return "How long to wait for a prediction; …" }` —
		// settings rows compute their copy in a getter, so the literal's parent is a
		// ReturnStatement and the object-literal rule below never sees it. Walk up
		// to the enclosing getter/method and trust its key: a getter named
		// `description`/`label`/`hint`/`title` returns copy by definition. The
		// predicate (value, condition) is not part of the returned text, so this
		// cannot translate logic.
		if (parent.type === "ReturnStatement") {
			for (let i = parents.length - 2; i >= 0 && i >= parents.length - 5; i--) {
				const q = parents[i];
				if (q.type === "ObjectMethod" || q.type === "ClassMethod" || q.type === "ClassPrivateMethod") {
					const key = propKeyOf(q);
					if (key && DISPLAY_KEYS[key] === true) return { role: "propDisplay", via: `return:get ${key}` };
					break;
				}
				if (q.type === "FunctionDeclaration" || q.type === "FunctionExpression" || q.type === "ArrowFunctionExpression") break;
			}
		}
		if (parent.type === "SwitchCase" && parent.test === node) return { role: "logic", via: "switch" };
		if (parent.type === "MemberExpression" && !parent.optional && parent.computed && parent.property === node) return { role: "logic", via: "computedMember" };
		if (parent.type === "NewExpression" && nameOf(parent.callee as AstNode | undefined) === "RegExp") return { role: "logic", via: "regexp" };
		if (parent.type === "BinaryExpression" && typeof parent.operator === "string" && CMP_OPS[parent.operator] &&
			(parent.left === node || parent.right === node)) {
			return { role: "logic", via: "cmp:" + parent.operator };
		}
		if (parent.type === "CallExpression" && parent.callee) {
			const callee = parent.callee as AstNode;
			const calleeName = callee.type === "MemberExpression"
				? propNameOf(callee)
				: nameOf(callee);
			const isArg = Array.isArray(parent.arguments) && parent.arguments.includes(node);
			if (isArg && (LOGIC_CALLS[calleeName] || LOGIC_CALLS[nameOf(callee)])) return { role: "logic", via: "call:" + calleeName };
			if (isArg && (MUTATE_CALLS[calleeName] || MUTATE_CALLS[nameOf(callee)])) return { role: "mutate", via: "call:" + calleeName };
			if (isArg && DATA_CALLS[calleeName]) return { role: "dataValue", via: "call:" + calleeName };
			if (isArg && STYLE_CALLS[calleeName]) return { role: "styleCall", via: "style:" + calleeName };
			// Positional setting descriptors: `oxt("codexResets.autoRedeem5h",
			// "Codex Auto-Redeem Saved Resets (5h)", "Spend saved …")`. These
			// build settings rows without any object literal, so the display-key
			// classifier never sees them and the labels stayed English. Recognise
			// the *shape* — id-shaped first argument, prose second/third — rather
			// than hard-coding `oxt`, because the helper is renamed per release
			// (`_o`, `A`, `KF`, … all appear in the same bundle).
			if (isArg && parent.callee?.type === "Identifier") {
				const args = (parent.arguments ?? []) as AstNode[];
				const first = args[0];
				const firstIsId = first?.type === "StringLiteral" &&
					/^[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)+$/.test(String(first.value));
				if (firstIsId && args.length >= 2) {
					const idx = args.indexOf(node);
					const text = String(node.value ?? "");
					// Argument 1 is the label, argument 2 the description. Both are
					// prose when they contain a space or start with a capital.
					const prose = /\s/.test(text.trim()) && /^[A-Z(]/.test(text.trim());
					if (idx >= 1 && idx <= 2 && prose) {
						return { role: "propDisplay", via: `positional:${idx}` };
					}
				}
			}
		}
	}

	// schema subtree (model-facing tool docs) and describe() strings
	for (let i = parents.length - 1; i >= 0 && i >= parents.length - 9; i--) {
		const p = parents[i];
		if (!p) break;
		if (p.type === "ObjectProperty" && !p.computed && SCHEMA_KEYS[propKeyOf(p)]) return { role: "schema", via: "schema:" + propKeyOf(p) };
		if (p.type === "CallExpression" && Array.isArray(p.arguments) && p.arguments.includes(node)) {
			const c = p.callee as AstNode | undefined;
			if (c?.type === "MemberExpression" && propNameOf(c) === "describe") return { role: "schema", via: "describe" };
		}
	}

	// identity / persisted-configuration positions: never translate
	if (parent) {
		const isDataProp = (parent.type === "ObjectProperty" || parent.type === "ClassProperty" ||
			parent.type === "PropertyDefinition") && parent.value === node && !parent.computed &&
			DATA_PROPS[propKeyOf(parent)];
		// `action` is a protocol token in most places (`{action:"stop"}`) but a
		// user-visible phrase in the keyboard-shortcut table
		// (`{keys:[…],action:"Move by word"}`). Decide by shape: a single
		// lowercase token is a protocol value, multi-word prose is copy.
		if (isDataProp && propKeyOf(parent) === "action" && parent.value === node) {
			const text = String(node.value ?? "");
			const proseShaped = /\s/.test(text.trim()) && /^[A-Z]/.test(text.trim()) &&
				!/^[a-z]+(?:[._-][a-z]+)*$/.test(text.trim());
			if (proseShaped) return { role: "propDisplay", via: "prop:action" };
		}
		if (isDataProp) return { role: "dataValue", via: "data:" + propKeyOf(parent) };
		// Array elements of an identity list (values:/choices:/enum:) are config tokens.
		if (parent.type === "ArrayExpression" && grand) {
			const isDataArray = (grand.type === "ObjectProperty" || grand.type === "ClassProperty") &&
				grand.value === parent && !grand.computed && DATA_PROPS[propKeyOf(grand)];
			if (isDataArray) return { role: "dataValue", via: "dataArray:" + propKeyOf(grand) };
		}
		if (parent.type === "VariableDeclarator" && parent.init === node) {
			const idName = nameOf(parent.id as AstNode | undefined);
			if (/^[A-Z][A-Z0-9_]*$/.test(idName)) return { role: "dataValue", via: "const:" + idName };
		}
	}

	if (parent) {
		const isValueProp = (parent.type === "ObjectProperty" || parent.type === "ClassProperty" ||
			parent.type === "PropertyDefinition") && parent.value === node && !parent.computed;
		if (isValueProp && DISPLAY_KEYS[propKeyOf(parent)]) {
			// Model-facing tool/parameter documentation must stay English: it is
			// prompt material, not UI copy. Skip it whenever the enclosing object
			// carries prompt-side siblings or sits directly in a JSON-Schema
			// properties block.
			const enclosing = parents[parents.length - 2];
			if (enclosing?.type === "ObjectExpression") {
				const siblings = (enclosing.properties as AstNode[]).filter(p => isAstNode(p) && p.type === "ObjectProperty");
				const names = siblings.map(propKeyOf);
				// A tool definition (`{name, label, description, parameters}`) is
				// model-facing for `description`, but `label` is the tool-call title
				// rendered in the transcript. Banning the whole object left
				// `label:"Log Experiment"` English even though the dictionary had
				// 记录实验 — the only copy in that object a user ever reads.
				if (propKeyOf(parent) === "label" && names.some(n => MODEL_FACING_SIBLINGS[n])) {
					return { role: "propDisplay", via: "prop:toolLabel" };
				}
				// CLI arg schemas (`ns.string({description, required, ...})` inside the
				// launchHelp args map) feed `--help`, not the model prompt: the enclosing
				// object is the argument of an `ns.*` call. Distinguish by shape —
				// grand is the `messages:` ObjectProperty whose value is the call.
				const nsCall = grand?.type === "ObjectProperty" &&
					(grand.value as AstNode | undefined)?.type === "CallExpression" &&
					((grand.value as AstNode).callee as AstNode | undefined)?.type === "MemberExpression" &&
					nameOf((((grand.value as AstNode).callee as AstNode).object) as AstNode | undefined) === "ns";
				if (!nsCall && names.some(n => MODEL_FACING_SIBLINGS[n])) return { role: "schema", via: "modelFacing" };
				if (grand?.type === "ObjectProperty" && propKeyOf(grand) === "properties") return { role: "schema", via: "jsonSchema" };
			}
			if (enclosing?.type === "ClassBody") return { role: "schema", via: "toolClass" };
			const role: Role = parent.type === "ObjectProperty" ? "propDisplay" : "classDisplay";
			return { role, via: (role === "propDisplay" ? "prop:" : "class:") + propKeyOf(parent) };
		}
		if (parent.type === "AssignmentExpression" && parent.right === node) {
			const left = parent.left as AstNode | undefined;
			if (left?.type === "MemberExpression" && !left.computed && DISPLAY_KEYS[propNameOf(left)]) {
				return { role: "assignDisplay", via: "assign:" + propNameOf(left) };
			}
		}
		if (parent.type === "ArrayExpression") {
			const elems = (parent.elements as (AstNode | null)[]).filter((e): e is AstNode => e !== null && isAstNode(e));
			if (elems.length >= 2 && elems.every(e => e.type === "StringLiteral")) {
				const shortTokens = elems.filter(e => typeof e.value === "string" &&
					(e.value as string).length <= 14 && !/\s/.test(e.value as string)).length;
				if (shortTokens / elems.length >= 0.7) return { role: "arrayTok", via: `arrayTok[${elems.length}]` };
				return { role: "arrayElem", via: `array[${elems.length}]` };
			}
			return { role: "arrayElem", via: `arrayMixed[${elems.length}]` };
		}
	}
	return { role: "other", via: parent?.type ?? "?" };
};

// ── scan ────────────────────────────────────────────────────────────────────

interface TemplateSite {
	start: number;
	end: number;
	snippet: string;
	/** Static text pieces; each is looked up as a whole key at runtime. */
	quasis: string[];
}

interface ScanOutcome {
	blocks: BlockRewrite[];
	semantic: AstNode[];
	occurrences: Map<string, Occurrence[]>;
	totalLiterals: number;
	dictMatched: number;
	/** Display-position template literals, wrapped with the fragment helper. */
	templateSites: TemplateSite[];
}

/**
 * Structural discovery of the two places a settings section name can live:
 *   - `ui.group: "Display"` metadata inside the schema
 *   - the `TAB_GROUPS` object, keyed by tab id, holding arrays of group names
 * Both sides feed `order.indexOf(def.group)`, so they must always be
 * translated together (or not at all) to keep the index match intact.
 */
interface GroupSites {
	/** start offsets of string literals that are `group:` property values */
	propStarts: Set<number>;
	/** start offsets of string literals inside the TAB_GROUPS arrays */
	arrayStarts: Set<number>;
}

const groupCollector = () => {
	const propStarts = new Set<number>();
	const arrayStarts = new Set<number>();

	// TAB_GROUPS: an object whose properties are tab ids with string-array values.
	const isTabGroups = (node: AstNode): boolean => {
		if (node.type !== "ObjectExpression") return false;
		const props = (node.properties as AstNode[]).filter(p => isAstNode(p) && p.type === "ObjectProperty");
		if (props.length < 6) return false;
		let arraysOfStrings = 0;
		for (const p of props) {
			const v = p.value as AstNode | undefined;
			if (v?.type !== "ArrayExpression") continue;
			const elems = (v.elements as (AstNode | null)[]).filter((e): e is AstNode => !!e && isAstNode(e));
			if (elems.length >= 2 && elems.every(e => e.type === "StringLiteral")) arraysOfStrings++;
		}
		return arraysOfStrings >= 6;
	};

	const visit = (node: AstNode): void => {
		if (node.type === "ObjectProperty") {
			const key = propKeyOf(node);
			if (key === "group") {
				const v = node.value as AstNode | undefined;
				if (v?.type === "StringLiteral" && typeof v.start === "number") propStarts.add(v.start);
			}
		}
		const candidate = node.type === "ObjectProperty"
			? node.value as AstNode | undefined
			: node.type === "VariableDeclarator" || node.type === "AssignmentExpression"
				? (node.init ?? node.right) as AstNode | undefined
				: node.type === "CallExpression" && Array.isArray(node.arguments) && node.arguments.length === 1
					? node.arguments[0] as AstNode | undefined
					: undefined;
		if (candidate && isTabGroups(candidate)) {
			for (const p of (candidate.properties as AstNode[])) {
				if (!isAstNode(p) || p.type !== "ObjectProperty") continue;
				const arr = p.value as AstNode | undefined;
				if (arr?.type !== "ArrayExpression") continue;
				for (const e of (arr.elements as (AstNode | null)[])) {
					if (e && isAstNode(e) && e.type === "StringLiteral" && typeof e.start === "number") arrayStarts.add(e.start);
				}
			}
		}
	};
	return { visit, propStarts, arrayStarts };
};

/**
 * Is this template literal in a position whose finished string reaches the
 * screen? Two shapes cover everything the settings panel and overlays render:
 *
 *   - direct value of a display-keyed property (`description:\`...\``);
 *   - the expression returned by a getter for such a key
 *     (`get description(){return \`...\`}`) — the parent chain here is
 *     ReturnStatement → BlockStatement → ObjectMethod/ClassMethod, so the
 *     key lives a few levels up, not on the immediate parent.
 *
 * Plain literals at these positions already flow through the dict scan; the
 * templates are the gap, because a template never equals a dictionary key.
 */
const isDisplayTemplate = (node: AstNode, parents: AstNode[]): boolean => {
	const parent = parents[parents.length - 1];
	if (!parent) return false;
	const keyIsDisplay = (n: AstNode | undefined): boolean => {
		if (!n) return false;
		if (n.type !== "ObjectProperty" && n.type !== "ClassProperty" &&
			n.type !== "ObjectMethod" && n.type !== "ClassMethod" &&
			n.type !== "PropertyDefinition" && n.type !== "ClassPrivateMethod") return false;
		const key = propKeyOf(n);
		return Boolean(key) && DISPLAY_KEYS[key] === true;
	};
	if (parent.value === node && keyIsDisplay(parent)) return true;
	// getter / method body: walk up to the enclosing member
	for (let i = parents.length - 1; i >= Math.max(0, parents.length - 4); i--) {
		const q = parents[i];
		if (q.type === "ObjectMethod" || q.type === "ClassMethod" ||
			q.type === "ClassPrivateMethod" || q.type === "PropertyDefinition") {
			return keyIsDisplay(q);
		}
		if (q.type === "ObjectProperty" || q.type === "ClassProperty") break;
	}
	return false;
};

/**
 * Rewrite one template literal so each *static* piece is looked up on its own:
 *
 *   `Enter/Space to change · ${x} to close`   →
 *   `${__omp_i18n_t("Enter/Space to change · ")}${x}${__omp_i18n_t(" to close")}`
 *
 * Wrapping the whole template instead would hand the helper the finished
 * string, which no dictionary key can ever equal — and the old substring pass
 * that "fixed" that also rewrote the interpolated data (tool output, paths,
 * ids) that these templates carry. Per-piece lookups keep both properties:
 * copy translates, data cannot be touched.
 *
 * Expressions are re-emitted from source, so runtime code inside `${…}` is
 * untouched. Returns null when nothing is translatable.
 */
/**
 * Split one template literal into (static piece | expression) segments, by text.
 *
 * A second full Babel pass over the 20 MB bundle costs ~2 GB of peak RSS on top
 * of the first one, which is what exhausted this machine's memory and froze it.
 * Templates are unambiguous to scan by hand: `\`` starts, an unescaped
 * backtick ends, `${…}` nests braces. Everything else is static text.
 */
const splitTemplate = (code: string, start: number): { pieces: string[]; exprs: string[]; close: number } | null => {
	if (code[start] !== "`") return null;
	const pieces: string[] = [];
	const exprs: string[] = [];
	let pieceStart = start + 1;
	let i = start + 1;
	while (i < code.length) {
		const ch = code[i];
		if (ch === "\\") {
			i += 2;
			continue;
		}
		if (ch === "`") {
			pieces.push(code.slice(pieceStart, i));
			return pieces.length === exprs.length + 1 ? { pieces, exprs, close: i } : null;
		}
		if (ch === "$" && code[i + 1] === "{") {
			pieces.push(code.slice(pieceStart, i));
			let depth = 1;
			let j = i + 2;
			while (j < code.length && depth > 0) {
				const c = code[j];
				if (c === "\\") { j += 2; continue; }
				if (c === "`") {
					// Nested template inside the expression: skip it whole.
					const inner = splitTemplate(code, j);
					if (inner === null) return null;
					j = inner.close + 1;
					continue;
				}
				if (c === "{") depth++;
				else if (c === "}") depth--;
				j++;
			}
			if (depth !== 0) return null;
			exprs.push(code.slice(i + 2, j - 1));
			pieceStart = j;
			i = j;
			continue;
		}
		i++;
	}
	return null;
};

/**
 * Rewrite one template literal so each *static* piece is looked up on its own:
 *
 *   `Enter/Space to change · ${x} to close`   →
 *   `${__omp_i18n_t("Enter/Space to change · ")}${x}${__omp_i18n_t(" to close")}`
 *
 * Wrapping the whole template instead would hand the helper the finished
 * string, which no dictionary key can ever equal — and the old substring pass
 * that "fixed" that also rewrote the interpolated data (tool output, paths,
 * ids) that these templates carry. Per-piece lookups keep both properties:
 * copy translates, data cannot be touched.
 *
 * Expressions are re-emitted from source, so runtime code inside `${…}` is
 * untouched. Returns null when nothing is translatable.
 */
/**
 * Rewrite one template literal so each *static* piece is looked up on its own:
 *
 *   `Enter/Space to change · ${x} to close`   →
 *   `${__omp_i18n_t("Enter/Space to change · ")}${x}${__omp_i18n_t(" to close")}`
 *
 * Wrapping the whole template instead hands the helper the finished string,
 * which no dictionary key can ever equal — and the substring pass that used to
 * "fix" that also rewrote the interpolated data (tool output, paths, ids) these
 * templates carry. Per-piece lookups keep both properties: copy translates,
 * data cannot be touched. Expressions are re-emitted verbatim from source.
 *
 * Returns null when no piece resolves.
 */
const rewriteTemplate = (
	code: string,
	start: number,
	resolve: (piece: string) => string | undefined,
): { replace: string; quasis: string[] } | null => {
	const split = splitTemplate(code, start);
	if (split === null) return null;
	let out = "`";
	const translated: string[] = [];
	for (let i = 0; i < split.pieces.length; i++) {
		const raw = split.pieces[i];
		// Raw source text is what must be re-emitted, so decode escapes only for
		// the lookup key.
		const cooked = raw.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (_, e: string) => {
			if (e.startsWith("u{")) return String.fromCodePoint(parseInt(e.slice(2, -1), 16));
			if (e[0] === "u" || e[0] === "x") return String.fromCharCode(parseInt(e.slice(1), 16));
			if (e === "n") return "\n";
			if (e === "t") return "\t";
			if (e === "r") return "\r";
			if (e === "0") return "\0";
			return e;
		});
		// Wrap only pieces that actually have a translation: a wrapped piece that
		// misses the table is a dead call, and `verify` requires every helper
		// argument to be a real key.
		// Never translate a fragment that is JavaScript syntax. Some templates do
		// not render text — they EMIT source code (the schema compiler builds
		// validators as strings), so a piece like ` in ` sits inside
		// `for(const k in x)`. Translating it produced `for(const k 在 x)`, the
		// emitted validator failed to parse, and every models.yml custom provider
		// was disabled with "Unexpected identifier '在'".
		const isCode = /(?:^|[^A-Za-z])(?:for|if|while|switch|return|const|let|var|function|typeof|instanceof|new|delete|in|of)\s*[({]/.test(cooked) ||
			/=>|\+\+|--|===|!==|&&|\|\||\?\.|\breturn\b|\btypeof\b/.test(cooked) ||
			/^\s*(?:in|of|let|const|var|new|typeof|void|yield|await)\s*$/.test(cooked);
		const whole = !isCode && /[A-Za-z]{2,}/.test(cooked) ? resolve(cooked) : undefined;
		// Long help blocks (the environment-variable reference) are never one
		// dictionary key, and source newlines are ESCAPED (`\\n`), so the raw
		// slice has no real line breaks. Split the cooked text on real newlines
		// and re-emit escaped ones; each line is looked up with its indentation,
		// which is how the dictionary stores these rows.
		const lines = cooked.split("\n");
		if (whole !== undefined) {
			out += "${" + FN + "(" + JSON.stringify(cooked) + ")}";
			translated.push(cooked);
		} else if (lines.length > 1) {
			for (let k = 0; k < lines.length; k++) {
				if (k > 0) out += "\\n";
				const line = lines[k];
				const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
				const body = line.slice(indent.length);
				const zh = /[A-Za-z]{3,}/.test(body) ? resolve(body) : undefined;
				if (zh !== undefined) {
					// Indentation stays outside the lookup so the key can be the plain
					// row text.
					out += indent + "${" + FN + "(" + JSON.stringify(body) + ")}";
					translated.push(body);
				} else {
					out += line.replace(/[`$\\]/g, "\\$&");
				}
			}
		} else {
			out += raw;
		}
		if (i < split.exprs.length) out += "${" + split.exprs[i] + "}";
	}
	out += "`";
	return translated.length === 0 ? null : { replace: out, quasis: translated };
};

const parseBundle = (code: string) => {
	const result = parseSync("cli.js", code, { sourceType: "module", preserveParens: false });
	if (result.errors.length) throw new Error(result.errors[0].message);
	return result.program as unknown as AstNode;
};

// Normalize ESTree nodes before classifying their children. The classifiers
// inspect siblings and compare references, so retain the original objects.
const normalize = (node: AstNode): void => {
	switch (node.type) {
		case "Literal":
			if (typeof node.value === "string") node.type = "StringLiteral";
			break;
		case "Property":
			node.type = node.method || node.kind !== "init" ? "ObjectMethod" : "ObjectProperty";
			break;
		case "MethodDefinition":
			node.type = (node.key as AstNode).type === "PrivateIdentifier" ? "ClassPrivateMethod" : "ClassMethod";
			break;
		case "PropertyDefinition":
			node.type = (node.key as AstNode).type === "PrivateIdentifier" ? "ClassPrivateProperty" : "ClassProperty";
			break;
	}
};

const scanBundle = (code: string, dict: Record<string, string>, ast = parseBundle(code)): ScanOutcome => {
	const occurrences = new Map<string, Occurrence[]>();
	const groups = groupCollector();
	const blocks: BlockRewrite[] = [];
	const collectBlock = blockCollector(dict, blocks);
	const semantic: AstNode[] = [];
	let totalLiterals = 0;
	let dictMatched = 0;
	const templateSites: TemplateSite[] = [];

	const visit = (node: AstNode, parents: AstNode[]): void => {
		// Display-position templates wrap in the fragment helper: the finished
		// string can never be a dictionary key, and its static fragments are
		// looked up at runtime instead. Schema-classified subtrees keep their
		// English (model-facing docs), as do templates without prose.
		if (node.type === "TemplateLiteral" && typeof node.start === "number") {
			const quasis = (node.quasis ?? []) as { value?: { raw?: string; cooked?: string } }[];
			const text = quasis.map(q => String(q.value?.cooked ?? q.value?.raw ?? "")).join("");
			const hasExpr = ((node.expressions ?? []) as AstNode[]).length > 0;
			// SQL is never copy: wrapping it rewrites column names and crashes the
			// database layer (see tools/sql-guard.ts).
			//
			// Test the *source* slice, not `text`: `text` is the quasis joined
			// together, which drops every `${…}` interpolation. In
			//   `SELECT ${cols} FROM message_rollup WHERE …`
			// joining leaves `SELECT  FROM message_rollup`, no longer matching the
			// `SELECT <cols> FROM <table>` shape — so 12 statements slipped through
			// and the guard looked like it was working.
			const sourceSlice = code.slice(node.start, node.end ?? node.start);
			if (looksLikeSql(text) || looksLikeSql(sourceSlice)) return;
			if (text.length >= 12 && !/[\u4e00-\u9fff]/.test(text) &&
				/[A-Za-z]{3,}[^A-Za-z]*[A-Za-z]{3,}/.test(text.replace(/\\x[0-9a-fA-F]{2}/g, " "))) {
				const { role } = classifyLiteral(node, parents);
				// `String.raw\`...\`` feeds RegExp/source material: wrapping the
				// template would splice a call between the tag and its literal,
				// which is a syntax error. The classifier cannot see the tag from
				// the literal alone, so check the immediate parent here.
				const immediateParent = parents[parents.length - 1];
				// The template literal IS the tagged expression's `quasi`.
				const tagged = immediateParent?.type === "TaggedTemplateExpression" && immediateParent.quasi === node;
				if (!tagged && role !== "schema" && role !== "logic" && role !== "dataValue" &&
					(isDisplayTemplate(node, parents) || hasExpr)) {
					const from = Math.max(0, node.start - 90);
					const to = Math.min(code.length, (node.end ?? node.start) + 90);
					templateSites.push({
						start: node.start,
						end: node.end ?? node.start,
						snippet: code.slice(from, to).replace(/\n/g, "↵"),
						quasis: quasis.map(q => String(q.value?.cooked ?? q.value?.raw ?? "")),
					});
				}
			}
		}
		if (node.type === "StringLiteral" && typeof node.value === "string" && typeof node.start === "number") {
			totalLiterals++;
			const value = node.value;
			// RISKY_TEXT (mustache templates, code fragments, flag tokens) is now a
			// per-occurrence guard instead of a per-key scan filter: a key that merely
			// contains ';' or '=' but sits in a display-only position (CLI flag
			// descriptions) still translates, while logic positions stay blocked.
			if (dictGet(dict, value) !== undefined) {
				dictMatched++;
				const { role: baseRole, via: baseVia } = classifyLiteral(node, parents);
				const isGroupValue = groups.propStarts.has(node.start);
				const isGroupElem = groups.arrayStarts.has(node.start);
				const role: Role = isGroupValue ? "groupKey" : isGroupElem ? "groupArrayElem" : baseRole;
				const via = isGroupValue ? "group:prop" : isGroupElem ? "group:array" : baseVia;
				const from = Math.max(0, node.start - 90);
				const to = Math.min(code.length, (node.end ?? node.start) + 90);
				const occ: Occurrence = {
					start: node.start,
					end: node.end ?? node.start,
					role,
					via,
					snippet: code.slice(from, to).replace(/\n/g, "↵"),
				};
				const list = occurrences.get(value) ?? [];
				list.push(occ);
				occurrences.set(value, list);
			}
		}
	};
	const parents: AstNode[] = [];
	const walk = (node: AstNode): void => {
		normalize(node);
		let keys: readonly string[];
		switch (node.type) {
			case "StringLiteral":
				collectBlock(node);
				visit(node, parents);
				return;
			case "Identifier": case "Literal": case "PrivateIdentifier": case "TemplateElement": return;
			case "ObjectExpression":
				for (const prop of node.properties as AstNode[]) {
					normalize(prop);
					if (prop.key) normalize(prop.key as AstNode);
					const value = prop.value as AstNode | undefined;
					if (value?.type === "ArrayExpression") {
						for (const item of value.elements as AstNode[]) if (item) normalize(item);
					}
				}
				semantic.push(node);
				if (parents.length) groups.visit(parents[parents.length - 1]);
				keys = ["properties"];
				break;
			case "ArrayExpression":
				for (const item of node.elements as AstNode[]) if (item) normalize(item);
				keys = ["elements"];
				break;
			case "ObjectProperty": case "ClassProperty": case "ClassPrivateProperty":
				if (node.value) normalize(node.value as AstNode);
				if (node.type === "ObjectProperty" && (node.value as AstNode).type === "StringLiteral") groups.visit(node);
				keys = ["key", "value"];
				break;
			case "ObjectMethod": case "ClassMethod": case "ClassPrivateMethod": {
				const fn = node.value as AstNode;
				node.params = fn.params;
				node.body = fn.body;
				semantic.push(node);
				keys = ["key", "params", "body"];
				break;
			}
			default:
				if (node.type === "VariableDeclarator" || node.type === "FunctionDeclaration") semantic.push(node);
				if (node.type === "TemplateLiteral") {
					collectBlock(node);
					visit(node, parents);
				}
				keys = visitorKeys[node.type as keyof typeof visitorKeys];
		}
		parents.push(node);
		for (const key of keys) {
			const value = node[key];
			if (Array.isArray(value)) {
				for (const child of value) if (child) walk(child);
			} else if (value) walk(value as AstNode);
		}
		parents.pop();
	};
	walk(ast);
	return { occurrences, totalLiterals, dictMatched, templateSites, blocks, semantic };
};

// ── decision ────────────────────────────────────────────────────────────────

const DIRECT_ROLES: Record<string, true> = { propDisplay: true, styleCall: true, classDisplay: true, assignDisplay: true };
const TRANSLATABLE_ROLES: Record<string, true> = {
	...DIRECT_ROLES, arrayElem: true, other: true, groupKey: true, groupArrayElem: true,
};
/**
 * Roles that mark a string as an identity / protocol / logic token. A key
 * touching any of these is skipped wholesale: translating half of its
 * occurrences would split English and Chinese versions of the same value
 * across producers and consumers (group ordering, switch dispatch, enum
 * persistence, tool identity).
 */
const BANNING_ROLES: Record<string, true> = {
	logic: true, arrayTok: true, mutate: true, dataValue: true, objKey: true, schema: true,
};

interface KeyVerdict {
	key: string;
	zh: string;
	reason: string;
	translate: Occurrence[];
	skipped: Occurrence[];
}

const decideAll = (occurrences: Map<string, Occurrence[]>, dict: Record<string, string>): KeyVerdict[] => {
	const verdicts: KeyVerdict[] = [];
	for (const [key, occs] of occurrences) {
		const zh = dictGet(dict, key) ?? key;
		// Hand-verified display strings that structurally look like data tokens
		// (help headers, table headers) bypass the banning heuristics. Object
		// keys still stay untouched: those occurrences are the community dict's
		// own literal keys, and rewriting them would corrupt the table.
		if (Object.hasOwn(STRUCTURAL_UI_STRINGS, key) && !FORBIDDEN_KEYS.has(key)) {
			const translatable = occs.filter(o => o.role !== "objKey" && o.role !== "importSrc" && o.role !== "directive");
			verdicts.push({ key, zh, reason: "structural-ui:allowlisted", translate: translatable, skipped: occs.filter(o => !translatable.includes(o)) });
			continue;
		}
		// Hand-audited split: render-time copies are safe to translate, the
		// remaining occurrences are identity keys and must stay English. Only
		// the roles in SPLIT_SAFE_ROLES are rewritten, so a `{shell:{label:"Shell"}}`
		// key or a `language:"Shell"` id is never touched.
		if (Object.hasOwn(SPLIT_UI_STRINGS, key) && !FORBIDDEN_KEYS.has(key)) {
			const translatable = occs.filter(o => SPLIT_SAFE_ROLES[o.role]);
			if (translatable.length > 0) {
				verdicts.push({
					key, zh,
					reason: "split-ui:allowlisted",
					translate: translatable,
					skipped: occs.filter(o => !translatable.includes(o)),
				});
				continue;
			}
		}
		const ban = occs.find(o => BANNING_ROLES[o.role]);
		if (ban) {
			verdicts.push({ key, zh, reason: `banned:${ban.role}:${ban.via}`, translate: [], skipped: occs });
			continue;
		}
		const phrase = /\s/.test(key);
		// Risky-shaped keys (mustache {{}}, code fragments, embedded flags) may
		// still translate when every occurrence is a direct display position —
		// the guard moves from scan-time (per key) to decision-time (per role).
		// A SQL statement reaching the dictionary would rewrite identifiers
		// (`provider` → `提供商`) and break every query that uses it.
		if (looksLikeSql(key)) {
			verdicts.push({ key, zh, reason: "banned:sql", translate: [], skipped: occs });
			continue;
		}
		const riskyText = RISKY_TEXT.test(key);
		const lowerToken = !phrase && key === key.toLowerCase() && /^[a-z][a-z0-9]*$/.test(key);
		if (lowerToken) {
			// A lowercase word is normally an enum token or path segment. It is safe
			// only when every occurrence is a rendered label (`{value:"auto",
			// label:"Auto"}` display side, or a style-call argument), never a bare
			// literal sitting in a data slot.
			const isLabelOnly = occs.every(o => o.role === "propDisplay" || o.role === "classDisplay" || o.role === "styleCall");
			if (!isLabelOnly) {
				verdicts.push({ key, zh, reason: "banned:lowercase-token", translate: [], skipped: occs });
				continue;
			}
			verdicts.push({ key, zh, reason: "lowercase-label", translate: occs, skipped: [] });
			continue;
		}
		// `other` occurrences are call sites whose callee is minified or unknown.
		// Only prose-shaped text is safe there: enum tokens, role tags, and path
		// segments are all short and space-free, so requiring whitespace or a
		// sentence-final punctuation keeps them out.
		//
		// `return "..."` is special: the value goes to the caller, and in this
		// bundle every short return-string that reaches the UI is a status
		// label (`return "Loop: off"` inside the autocomplete description).
		// Accept prose-shaped returns from 5 chars so `Loop: off` style labels
		// are not left behind; other call sites keep the stricter threshold.
		const PROSE = /[\s]|[.!?…。！？]$/;
		const proseish = PROSE.test(key);
		const disallowed: Occurrence[] = [];
		const accepted: Occurrence[] = [];
		for (const o of occs) {
			if (riskyText && !DIRECT_ROLES[o.role]) { disallowed.push(o); continue; }
			if (DIRECT_ROLES[o.role] || o.role === "groupKey" || o.role === "groupArrayElem") { accepted.push(o); continue; }
			if (o.role === "other" && proseish && (key.length >= 12 || o.via === "ReturnStatement")) { accepted.push(o); continue; }
			// Panel/table headers (`head:"Usage"`, `head:"Hook"`) are single words,
			// so they fail the prose test above and were reported as stray. A
			// `head` property is by definition a rendered heading — accept it
			// whenever the occurrence is the display-side of that property.
			if (o.role === "propDisplay" && o.via === "prop:head") { accepted.push(o); continue; }
			if (o.role === "arrayElem" && proseish) { accepted.push(o); continue; }
			disallowed.push(o);
		}
		if (disallowed.length > 0) {
			verdicts.push({
				key, zh,
				reason: `stray(${disallowed[0].role}:${disallowed[0].via})`,
				translate: [], skipped: occs,
			});
			continue;
		}
		verdicts.push({ key, zh, reason: phrase ? "phrase" : "single-word:direct", translate: accepted, skipped: [] });
	}
	return verdicts;
};

// ── template blocks (multiline UI corpora like tips.txt) ────────────────────

interface BlockRewrite {
	start: number;
	end: number;
	hits: number;
	lines: number;
	preview: string;
}

/**
 * Multiline UI corpora ("tips.txt" welcome-screen tips, help bodies) live in
 * either a no-substitution template literal or — as upstream ships the tips
 * corpus — a plain `"..."` string constant. Both must be found, or the whole
 * corpus silently stays English: the literal scanner sees one 3.5KB key that
 * no dictionary entry can match, and the block rewriter only looked at
 * templates.
 *
 * `FN_BLOCK` splits the finished string on newlines and looks up each line, so
 * a candidate qualifies when its lines are individually translatable. The
 * 0.25 hit ratio keeps unrelated multiline strings (embedded code, JSON blobs)
 * out; subcommand examples (`# comment` + command) clear it on the comment
 * line alone.
 */
const blockCollector = (dict: Record<string, string>, blocks: BlockRewrite[]) => {

	/** Cooked text of a node that is a single literal, or null. */
	const literalText = (node: AstNode): string | null => {
		if (node.type === "StringLiteral") return typeof node.value === "string" ? node.value : null;
		if (node.type !== "TemplateLiteral") return null;
		const exprs = node.expressions as unknown[] | undefined;
		const quasis = node.quasis as AstNode[] | undefined;
		if (!Array.isArray(exprs) || exprs.length !== 0 || !Array.isArray(quasis) || quasis.length !== 1) return null;
		const raw = String((quasis[0].value as { raw?: unknown } | undefined)?.raw ?? "");
		// Cook the quasi text the way the runtime will see it after the
		// template evaluates (\uXXXX escapes and \` sequences), so hits
		// are counted against the same strings FN_BLOCK will look up.
		return raw.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\`/g, "`");
	};

	const visit = (node: AstNode): void => {
		if (typeof node.start === "number" && typeof node.end === "number") {
			const cooked = literalText(node);
			if (cooked !== null && cooked.includes("\n") && !cooked.includes("{{")) {
				const lines = cooked.split("\n").map(l => l.trim()).filter(Boolean);
				const hits = lines.filter(l => dictGet(dict, l) !== undefined).length;
				if (lines.length >= 2 && hits >= 1 && hits / lines.length >= 0.25) {
					blocks.push({
						start: node.start,
						end: node.end,
						hits,
						lines: lines.length,
						preview: cooked.slice(0, 100).replace(/\n/g, "\\n"),
					});
				}
			}
		}
	};
	return visit;
};

// ── commands ────────────────────────────────────────────────────────────────

/**
 * The shipped translations come from two sources: `dict.json` (the community
 * oh-my-pi-cn table) and `dict-extra.json` (locally translated gaps for
 * upstream strings the community table never covered). Later files win on
 * conflict so a local override is always possible.
 */
const loadDict = async (): Promise<Record<string, string>> => {
	const base: Record<string, string> = await Bun.file(DICT_PATH).json();
	const merged: Record<string, string> = { ...base };
	if (await Bun.file(DICT_EXTRA_PATH).exists()) {
		const extra: Record<string, string> = await Bun.file(DICT_EXTRA_PATH).json();
		for (const [en, zh] of Object.entries(extra)) {
			if (zh === en) continue; // identity entries are "no translation decided"
			merged[en] = zh;
		}
	}
	return merged;
};

const sha256 = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

/** All start offsets of `needle` in `haystack` (non-overlapping scans). */
const findOccurrences = (haystack: string, needle: string): number[] => {
	const out: number[] = [];
	if (needle.length === 0) return out;
	let from = 0;
	for (;;) {
		const idx = haystack.indexOf(needle, from);
		if (idx === -1) return out;
		out.push(idx);
		from = idx + needle.length;
	}
};

// ── minifier-proof anchors ──────────────────────────────────────────────────

import { resolveAnchorSpellings } from "./tools/loose-anchor";

/** Resolve one anchor to concrete spans: exact match first, wildcard second. */
const resolveAnchor = (
	code: string,
	patch: AnchorPatch,
): { start: number; end: number; replace: string; adapted: string }[] => {
	return resolveAnchorSpellings(code, [patch, ...(patch.alts ?? [])], patch.all);
};

const report = async (): Promise<void> => {
	await migrateBackups();
	const dict = await loadDict();
	// Dry-run against the pristine bundle when the installed one is already
	// patched: on a patched file every wrapped call arg is a dict key again,
	// which double-classifies targets and buries the real verdicts.
	const pristine = await pristinePath();
	const installed = await readBundle(CLI_PATH);
	const usePristine = installed.includes(`var ${DICT_VAR}=`) && pristine !== null;
	const code = await Bun.file(usePristine ? pristine as string : CLI_PATH).text();
	if (usePristine) console.log(`(installed bundle is patched — reporting on ${path.basename(pristine as string)})\n`);
	const { occurrences, totalLiterals, dictMatched, templateSites, blocks } = scanBundle(code, dict);
	const verdicts = decideAll(occurrences, dict);

	const trans = verdicts.filter(v => v.translate.length > 0);
	const skipped = verdicts.filter(v => v.translate.length === 0);
	const transOcc = trans.reduce((a, v) => a + v.translate.length, 0);

	console.log(`bundle: ${(code.length / 1e6).toFixed(1)}MB, ${totalLiterals} string literals, ${dictMatched} dict-matched`);
	console.log(`keys: ${verdicts.length} | translate ${trans.length} keys / ${transOcc} occ | skip ${skipped.length} keys`);
	console.log(`template blocks: ${blocks.length}`);
	for (const b of blocks) console.log(`  [${b.hits}/${b.lines}] ${b.preview}`);

	const byReason = new Map<string, number>();
	for (const v of verdicts) {
		const cls = v.reason.split(/[(:]/)[0];
		byReason.set(cls, (byReason.get(cls) ?? 0) + 1);
	}
	console.log("\nkey classes:");
	for (const [r, n] of [...byReason.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(5)}  ${r}`);

	const roleCounts = new Map<string, number>();
	for (const v of trans) for (const o of v.translate) roleCounts.set(o.role, (roleCounts.get(o.role) ?? 0) + 1);
	console.log("\ntranslated occurrences by role:");
	for (const [r, n] of [...roleCounts.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(5)}  ${r}`);

	const skipReasons = new Map<string, number>();
	for (const v of skipped) {
		const key = v.skipped.map(o => `${o.role}`).join(",") + (v.skipped.length === 0 ? "no-translatable" : "");
		skipReasons.set(key, (skipReasons.get(key) ?? 0) + 1);
	}
	console.log("\nskipped-key reasons (roles present):");
	for (const [r, n] of [...skipReasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log(`  ${String(n).padStart(5)}  ${r}`);

	const lines: string[] = [];
	for (const v of trans.sort((a, b) => a.key.localeCompare(b.key))) {
		const roles = [...new Set(v.translate.map(o => o.role))].join("+");
		lines.push(`${JSON.stringify(v.key)}\t${JSON.stringify(v.zh)}\t${v.reason}\t${roles}\tx${v.translate.length}`);
	}
	await Bun.write(path.join(WORK, "report-translate.tsv"), lines.join("\n") + "\n");

	const detail: string[] = [];
	for (const v of trans) {
		detail.push(`\n===== ${JSON.stringify(v.key)} → ${JSON.stringify(v.zh)}  (${v.translate.length} occ, ${v.reason})`);
		for (const o of v.translate) detail.push(`  [${o.role}|${o.via}] …${o.snippet}…`);
	}
	await Bun.write(path.join(WORK, "report-translate-detail.txt"), detail.join("\n"));

	const skipDetail: string[] = [];
	for (const v of skipped) {
		skipDetail.push(`\n===== ${JSON.stringify(v.key)}  reason=${v.reason}  (${v.skipped.length} occ)`);
		const seen = new Set<string>();
		for (const o of v.skipped) {
			const sig = `${o.role}|${o.via}`;
			if (seen.has(sig)) continue;
			seen.add(sig);
			skipDetail.push(`  [${sig}] …${o.snippet}…`);
		}
	}
	await Bun.write(path.join(WORK, "report-skipped-detail.txt"), skipDetail.join("\n"));
	console.log(`\nwrote report-translate.tsv, report-translate-detail.txt, report-skipped-detail.txt`);
};

interface RewriteOp {
	start: number;
	end: number;
	key: string;
	zh: string;
	via: string;
}

const collectOps = (verdicts: KeyVerdict[], blocks: BlockRewrite[]): RewriteOp[] => {
	const ops: RewriteOp[] = [];
	for (const v of verdicts) {
		for (const o of v.translate) ops.push({ start: o.start, end: o.end, key: v.key, zh: v.zh, via: o.role + "|" + o.via });
	}
	for (const b of blocks) ops.push({ start: b.start, end: b.end, key: "<block>", zh: "<block>", via: `block[${b.hits}/${b.lines}]` });
	ops.sort((a, b) => a.start - b.start);
	for (let i = 1; i < ops.length; i++) {
		if (ops[i].start < ops[i - 1].end) {
			throw new Error(`overlapping rewrites at ${ops[i].start}: ${ops[i - 1].key} vs ${ops[i].key}`);
		}
	}
	return ops;
};

/**
 * Resolve every anchor against `code`, absorbing minifier renames (wildcard
 * capture) and upstream refactors (obsolete/rescue). Returns the concrete
 * rewrite sites plus the diagnostics the caller logs. Throws when an anchor
 * cannot be satisfied at all — a real regression must fail loud.
 */
interface AnchorPlan {
	anchorOps: { start: number; end: number; wrap: null; kind: "anchor"; name: string; replace: string; adapted?: string }[];
	obsoleteAnchors: string[];
	rescuedKeys: Set<string>;
	rescuedAnchors: string[];
	rescuedOps: { start: number; end: number; key: string }[];
	adapted: { name: string; detail: string }[];
}

const planAnchors = (code: string, occurrences: Map<string, Occurrence[]>, verdicts: KeyVerdict[], ast: AstNode[], matches?: Map<string, ReturnType<typeof resolveAnchor>>): AnchorPlan => {
	const anchorOps: AnchorPlan["anchorOps"] = [];
	const obsoleteAnchors: string[] = [];
	const rescuedKeys = new Set<string>();
	const rescuedAnchors: string[] = [];
	const rescuedOps: AnchorPlan["rescuedOps"] = [];
	const adapted: AnchorPlan["adapted"] = [];
	const RESCUE_SAFE = (role: string): boolean =>
		DIRECT_ROLES[role] === true || role === "arrayElem" || role === "other" ||
		role === "groupKey" || role === "groupArrayElem";

	// Semantic anchors resolve by AST role, so they come first: when one lands,
	// the text spellings it supersedes are skipped entirely (applying both would
	// wrap the same argument twice and push the key through the translator
	// twice, which the verify pass rejects as a bad arg). A release where the
	// semantic form does not apply falls through to the text chain below, which
	// is how every already-supported version keeps working.
	const semanticSuperseded = new Set<string>();
	for (const semantic of SEMANTIC_ANCHORS) {
		const planned = semantic.kind === "sink"
			? planSink(code, { methods: semantic.methods, param: semantic.param, wrap: FN_FRAG }, ast)
			: planToneTable(code, { entries: semantic.entries }, FN_FRAG, ast);
		if (!planned.ok) {
			console.warn(`semantic anchor skipped: ${semantic.name} (${planned.error})`);
			continue;
		}
		for (const r of planned.rewrites) {
			// A sink insertion is zero-width: `start === end` and the text lives in
			// `insert`. The tone table replaces a whole object literal.
			const insert = "insert" in r ? r.insert : r.replace;
			anchorOps.push({
				start: r.start, end: r.end, wrap: null, kind: "anchor",
				name: semantic.name, replace: insert,
			});
		}
		if ("method" in (planned.rewrites[0] ?? {})) {
			const methods = planned.rewrites.map(r => (r as { method: string }).method);
			console.log(`semantic anchor: ${semantic.name} → ${methods.join(", ")}`);
		} else {
			console.log(`semantic anchor: ${semantic.name} (${planned.rewrites.length} site)`);
		}
		for (const name of semantic.supersedes ?? []) semanticSuperseded.add(name);
		adapted.push({ name: semantic.name, detail: "semantic" });
	}

	for (const patch of ANCHOR_PATCHES) {
		if (semanticSuperseded.has(patch.name)) {
			console.log(`anchor superseded by semantic form: ${patch.name}`);
			obsoleteAnchors.push(patch.name);
			continue;
		}
		const anchorStart = performance.now();
		const hits = matches?.get(patch.name) ?? resolveAnchor(code, patch);
		if (process.env.OMP_ZH_PROFILE === "1" && performance.now() - anchorStart > 100)
			console.error(`  [profile] anchor ${patch.name}: ${(performance.now() - anchorStart).toFixed(0)}ms`);
		if (hits.length === 0) {
			// A missing span is not always a regression: upstream may have
			// refactored the call site into a display property the scan already
			// translates. Judge by whether the keys survive. Every spelling is
			// considered — an alt may carry the literals the current build uses.
			const keys = [patch, ...(patch.alts ?? [])]
				.flatMap(s => [...s.replace.matchAll(/"((?:[^"\\]|\\.)+)"/g)].map(m => m[1]));
			// The replacement may route a key through a helper; those arguments are
			// static template pieces, not dictionary keys. Judge only the keys the
			// scan itself can vet. When the anchor is gone AND every key it carried
			// is already translated at its scanned position, upstream moved the
			// literal into plain `title:`/`head:` markup and the anchor is retired.
			const vetting = keys.filter(k => occurrences.has(k));
			const covered = vetting.length > 0 && vetting.every(k =>
				verdicts.some(v => v.key === k && v.translate.length > 0));
			if (covered) {
				console.warn(`anchor obsolete (key covered by scan): ${patch.name}`);
				obsoleteAnchors.push(patch.name);
				continue;
			}
			const keyOccs = keys.map(k => ({ key: k, occs: occurrences.get(k) ?? [] }));
			const rescuable = keyOccs.length > 0 &&
				keyOccs.every(({ occs }) => occs.length > 0 && occs.every(o => RESCUE_SAFE(o.role)));
			if (rescuable) {
				rescuedAnchors.push(patch.name);
				for (const { key, occs } of keyOccs) {
					if (rescuedKeys.has(key)) continue;
					rescuedKeys.add(key);
					for (const o of occs) rescuedOps.push({ start: o.start, end: o.end, key });
				}
				console.warn(`anchor rescued (key wrapped at scan position): ${patch.name}`);
				continue;
			}
			throw new Error(`anchor missing: ${patch.name} (${JSON.stringify(patch.find)})`);
		}
		if (hits.length > 1 && !patch.all) {
			throw new Error(`anchor not unique: ${patch.name} (${hits.length} matches for ${JSON.stringify(patch.find)})`);
		}
		for (const hit of hits) {
			if (hit.adapted) {
				console.log(`anchor adapted: ${patch.name} (${hit.adapted})`);
				adapted.push({ name: patch.name, detail: hit.adapted });
			}
			anchorOps.push({ start: hit.start, end: hit.end, wrap: null, kind: "anchor", name: patch.name, replace: hit.replace, adapted: hit.adapted || undefined });
		}
	}
	anchorOps.sort((a, b) => a.start - b.start);
	for (let i = 1; i < anchorOps.length; i++) {
		if (anchorOps[i].start < anchorOps[i - 1].end) {
			throw new Error(`anchors overlap: ${anchorOps[i - 1].name} vs ${anchorOps[i].name}`);
		}
	}
	console.log(`anchors: ${anchorOps.length} site(s) from ${ANCHOR_PATCHES.length} entries`);
	return { anchorOps, obsoleteAnchors, rescuedKeys, rescuedAnchors, rescuedOps, adapted };
};

/**
 * Phase timer for `OMP_ZH_PROFILE=1`.
 *
 * First-time analysis of a bundle is the only slow path left (a cached plan
 * replays in about a second), and "slow" was never attributed to a phase, so
 * every optimisation started from a guess. Phases are timed independently and
 * printed to stderr, leaving stdout (which `path` and the launcher parse)
 * untouched.
 */
const phase = <T>(label: string, fn: () => T): T => {
	if (process.env.OMP_ZH_PROFILE !== "1") return fn();
	const start = performance.now();
	try {
		return fn();
	} finally {
		console.error(`  [profile] ${label}: ${(performance.now() - start).toFixed(0)}ms`);
	}
};

/** Absolute offsets in the original bundle. */
type PlanOp = {
	start: number;
	end: number;
	wrap: string | null;
	kind: "literal" | "template" | "anchor";
	name?: string;
	replace?: string;
	adapted?: string;
};

const buildPlan = async (code: string, dict: Record<string, string>) => {
	const worker = new Worker(path.join(WORK, "tools/anchor-worker.ts"));
	const pending = new Promise<TextMatches>((resolve, reject) => {
		worker.onmessage = event => resolve(event.data);
		worker.onerror = event => reject(new Error(event.message));
		worker.postMessage({ code, patches: ANCHOR_PATCHES, dict, wrap: FN });
	});
	try {
		const ast = phase("parse", () => parseBundle(code));
		const scan = phase("scan", () => scanBundle(code, dict, ast));
		return assemblePlan(code, dict, scan, await pending);
	} finally {
		worker.terminate();
	}
};

const assemblePlan = (code: string, dict: Record<string, string>, scan: ScanOutcome, text: TextMatches) => {
	const { occurrences, templateSites, blocks, semantic } = scan;
	const verdicts = phase("decide", () => decideAll(occurrences, dict));
	const ops = phase("collect", () => collectOps(verdicts, blocks));

	// Anchor rewrites target exact upstream spans the scan cannot reach
	// (panel titles passed verbatim to `oi`/`QM`/`super`, the compact row's
	// value cell). Each must match exactly once (or `all:true`) or apply
	// refuses, so a bundle change can never silently skip a site. When the
	// exact text is missing (a re-minified release renamed identifiers), the
	// wildcard matcher in tools/loose-anchor.ts captures the new spellings and
	// rewrites the replacement on the fly, so an upgrade no longer needs a
	// hand-edited anchor.
	const { anchorOps, obsoleteAnchors, rescuedKeys, rescuedAnchors, rescuedOps } = phase("anchors", () => planAnchors(code, occurrences, verdicts, semantic, text.matches));

	const { tmplOps, headOps, spanOps, optionLabelOps } = text;

	// Overlaps are resolved by span size: the widest span wins and everything
	// nested inside it is dropped. A template wrapper therefore beats the
	// literal rewrites inside it — correct, because the wrapper translates the
	// finished string at runtime, fragments included, while a nested literal
	// call would only cover one piece of it. Anchors outrank both: they are
	// exact upstream spans, so a scan op colliding with one is the heuristic
	// hit and gets dropped.
	const allOps: PlanOp[] = [
		...anchorOps,
		...ops.map(o => ({ start: o.start, end: o.end, wrap: (o.key === "<block>" ? FN_BLOCK : FN) as string | null, kind: "literal" as const })),
		...rescuedOps.map(o => ({ start: o.start, end: o.end, wrap: FN as string | null, kind: "literal" as const })),
		...tmplOps.map(o => ({ start: o.start, end: o.end, wrap: FN_FRAG as string | null, kind: "template" as const })),
		...headOps,
		...spanOps,
		...optionLabelOps,
		// Generic scan result: every display-position template (direct property
		// values and getter returns alike) wraps whole. Ranked below anchors — an
		// exact anchor span still wins on collision.
		...templateSites.map(o => ({ start: o.start, end: o.end, wrap: FN_FRAG as string | null, kind: "template" as const })),
	];
	allOps.sort((a, b) => a.start - b.start || b.end - a.end);
	const kept: typeof allOps = [];
	for (const op of allOps) {
		// Only the last accepted span can overlap the next sorted span.
		const clash = kept.at(-1);
		if (clash && op.start < clash.end && clash.start < op.end) {
			if (op.kind === "anchor") {
				// should be impossible: anchors are checked for internal overlap below
				throw new Error(`anchor overlap: ${op.name} vs ${clash.kind} @${op.start}`);
			}
			if (clash.kind === "anchor") {
				console.warn(`overlap resolved: dropped ${op.kind} @${op.start}..${op.end} (anchor ${clash.name})`);
				continue;
			}
			// equal spans: the literal rewrite carries the exact translation
			if (op.start === clash.start && op.end === clash.end && op.kind === "literal") {
				kept[kept.length - 1] = op;
				continue;
			}
			const dropped = op.end - op.start <= clash.end - clash.start ? op : clash;
			if (dropped === clash) kept.pop();
			console.warn(`overlap resolved: dropped ${dropped.kind} @${dropped.start}..${dropped.end}`);
			if (dropped === op) continue;
		}
		kept.push(op);
	}
	kept.sort((a, b) => a.start - b.start);
	for (let i = 1; i < kept.length; i++) {
		if (kept[i].start < kept[i - 1].end) {
			throw new Error(`unresolved overlap at ${kept[i].start}: ${kept[i].kind} vs ${kept[i - 1].kind}`);
		}
	}

	const metadata = {
		keys: verdicts.filter(v => v.translate.length > 0).map(v => ({ key: v.key, zh: v.zh, occ: v.translate.length, reason: v.reason })),
		blocks: blocks.map(b => ({ start: b.start, end: b.end, hits: b.hits, lines: b.lines })),
		anchors: anchorOps.map(a => ({ name: a.name, start: a.start, len: a.end - a.start, adapted: a.adapted ?? null, replace: a.replace })),
		obsoleteAnchors,
		rescuedAnchors,
		rescuedKeys: [...rescuedKeys],
		valueLabels: Object.keys(VALUE_LABELS).length,
		ops: ops.length,
	};
	return { kept, metadata, derived: {} as Record<string, string> };
};

type PatchPlan = ReturnType<typeof assemblePlan>;

const renderPatch = (code: string, dict: Record<string, string>, plan: PatchPlan, replay = false) => {
	const { kept, derived: pieces } = plan;
	// Static pieces a rewritten template may ask about are derived here — before
	// the rewrite pass — because a piece is only worth wrapping when it resolves.
	// Deriving needs the old piece-wise pass: the dictionary stores sentences
	// (`# Interactive mode`) while a template carries their surroundings
	// (`# Interactive mode\n  `). That pass runs on bundle text only and stores
	// its result as one whole key; a runtime string never goes through it.
	// The runtime dictionary must cover every string the helper can ever be asked
	// about: the wrapped call sites AND the static pieces of rewritten templates
	// (those never existed as standalone literals, so the scan cannot see them).
	// Banned keys are inert because no call site references them.
	const bakedFrags: Record<string, string> = { ...dict, ...pieces };
	const fragEntries = Object.entries(dict)
		.filter(([en]) => !FORBIDDEN_KEYS.has(en) && !en.includes("{") && en.length >= 6 && /\s/.test(en))
		// Longest match first: `Type to search` must win before `to search`.
		.sort((a, b) => b[0].length - a[0].length);
	// Look up possible matches by their first six characters. Re-scan after
	// each substitution because a translation may introduce another match.
	const prefixes = new Map<string, number[]>();
	for (let index = 0; index < fragEntries.length; index++) {
		const prefix = fragEntries[index][0].slice(0, 6);
		const list = prefixes.get(prefix) ?? [];
		list.push(index);
		prefixes.set(prefix, list);
	}
	const fragPass = (text: string): string => {
		let s = text;
		let next = 0;
		while (next < fragEntries.length) {
			let best = fragEntries.length;
			for (let pos = 0; pos <= s.length - 6; pos++) {
				const candidates = prefixes.get(s.slice(pos, pos + 6));
				if (!candidates) continue;
				for (const index of candidates) {
					if (index >= best) break;
					if (index >= next && s.startsWith(fragEntries[index][0], pos)) best = index;
				}
			}
			if (best === fragEntries.length) break;
			next = best + 1;
			const [en, zh] = fragEntries[best];
			let at = s.indexOf(en);
			let out = "";
			let from = 0;
			// Whole-token matches only. `Run` inside `Runs` or `expected` inside
			// `unexpected` produced `un应为` — a sentence unreadable in either
			// language.
			while (at !== -1) {
				const glueBefore = at > 0 && /[A-Za-z0-9_]/.test(s[at - 1]);
				const glueAfter = at + en.length < s.length && /[A-Za-z0-9_]/.test(s[at + en.length]);
				out += s.slice(from, at) + (glueBefore || glueAfter ? en : zh);
				from = at + en.length;
				at = s.indexOf(en, from);
			}
			s = out + s.slice(from);
		}
		return s;
	};
	const bakedCount = { exact: 0, derived: Object.keys(pieces).length };
	/** Translation for a static piece, baking it on first use. */
	const resolvePiece = (piece: string): string | undefined => {
		if (Object.hasOwn(bakedFrags, piece)) return bakedFrags[piece];
		if (replay) return undefined;
		const derived = fragPass(piece);
		if (derived === piece) return undefined;
		// Half-translated output (`un应为 token …`) is worse than English: the
		// sentence stops being readable in either language.
		const before = (piece.match(/[A-Za-z]/g) ?? []).length;
		const after = (derived.match(/[A-Za-z]/g) ?? []).length;
		if (before === 0 || 1 - after / before < 0.5) return undefined;
		pieces[piece] = derived;
		bakedFrags[piece] = derived;
		bakedCount.derived++;
		return derived;
	};

	const parts: string[] = [];
	let cursor = 0;
	for (const op of kept) {
		parts.push(code.slice(cursor, op.start));
		const src = code.slice(op.start, op.end);
		if (op.kind === "anchor") {
			parts.push(op.replace as string);
		} else if (op.wrap === null) {
			parts.push(src);
		} else {
			// Minified code glues keywords to literals (`return"Loop: off"`).
			// Inserting `__omp_i18n_t(` right after `return` would merge into the
			// single identifier `return__omp_i18n_t`, which parses fine but dies
			// at runtime. Separate them whenever the previous character can
			// continue an identifier.
			const prev = op.start > 0 ? code[op.start - 1] : "";
			const pad = /[A-Za-z0-9_$]/.test(prev) ? " " : "";
			parts.push(`${pad}${op.wrap}(${src})`);
		}
		cursor = op.end;
	}
	parts.push(code.slice(cursor));
	let out = parts.join("");

	// Unwrap whole-template helpers into per-piece lookups, by text only.
	//
	// Anchors, TEMPLATE_TARGETS and the generic scan all emitted
	// `__omp_i18n_f(\`…\`)`. With an exact-lookup helper that call can only ever
	// miss, so each one is rewritten into per-piece lookups here. Doing it as a
	// text pass (not a second Babel parse) is what keeps peak memory near one
	// parse: the 20 MB bundle parsed twice took ~2 GB and froze the machine.
	let unrolled = 0;
	{
		const marker = `${FN_FRAG}(`;
		const parts: string[] = [];
		let cursor = 0;
		for (;;) {
			const at = out.indexOf(marker, cursor);
			if (at === -1) break;
			let p = at + marker.length;
			while (out[p] === " ") p++;
			if (out[p] !== "`") { parts.push(out.slice(cursor, p)); cursor = p; continue; }
			const split = splitTemplate(out, p);
			if (split === null) { parts.push(out.slice(cursor, p)); cursor = p; continue; }
			let after = split.close + 1;
			while (out[after] === " ") after++;
			if (out[after] !== ")") { parts.push(out.slice(cursor, p)); cursor = p; continue; }
			const planned = rewriteTemplate(out, p, resolvePiece);
			if (planned === null) { parts.push(out.slice(cursor, after + 1)); cursor = after + 1; continue; }
			parts.push(out.slice(cursor, at));
			parts.push(planned.replace);
			cursor = after + 1;
			unrolled++;
		}
		parts.push(out.slice(cursor));
		out = parts.join("");
		console.log(`whole-template helpers unrolled to per-piece lookups: ${unrolled}`);
	}
	console.log(`template pieces baked: ${bakedCount.derived} derived`);
	const runtime =
		`var ${FLAG_VAR}=!(typeof process!=="undefined"&&process.env&&process.env.OMP_ZH==="0");\n` +
		`var ${DICT_VAR}=${JSON.stringify(bakedFrags)};\n` +
		`var ${VAL_VAR}=${JSON.stringify(VALUE_LABELS)};\n` +
		// Object.hasOwn guards keep prototype names (`__proto__`, `constructor`)
		// from resolving through Object.prototype: without it a lookup of
		// `__proto__` returns a truthy object and the caller breaks.
		`function ${FN}(s){if(!${FLAG_VAR})return s;var r=Object.hasOwn(${DICT_VAR},s)?${DICT_VAR}[s]:void 0;return r===void 0?s:r;}\n` +
		`function ${FN_BLOCK}(s){if(!${FLAG_VAR})return s;return s.split("\\n").map(function(l){return ${FN}(l);}).join("\\n");}\n` +
		// Value cells: raw enum/boolean tokens only. Anything unknown (paths,
		// keys, model ids, free text) is returned unchanged, and a missing
		// table entry can never be mistaken for a translation because lookups
		// are own-property only.
		//
		// Two-stage resolution, mirroring the reference implementation's
		// `buildSettingValueLabels`:
		//   vlm(options) builds { rawValue → option.label } for one setting
		//   (labels run through the dictionary again, so unwrapped tokens like
		//   `Off` resolve). Items without options fall through to the global
		//   raw-token table, which is enough for booleans and option-less
		//   enums because their token sets are unambiguous.
		`function ${FN_VLM}(o){if(!${FLAG_VAR}||!Array.isArray(o))return;var m={},n=0;for(var i=0;i<o.length;i++){var p=o[i];if(!p||p.label==null)continue;var k=String(p.value);if(k==="__proto__"||k==="constructor"||k==="prototype")continue;var l=${FN}(p.label);if(l!==k){m[k]=l;n++;}}return n?m:void 0;}\n` +
		`function ${FN_VR}(e){var s=String(e.currentValue??"");if(!${FLAG_VAR})return s;var m=e.valueLabels,l=m&&Object.hasOwn(m,s)?m[s]:void 0;if(l!==void 0)return l;if(!e.values)return s;return Object.hasOwn(${VAL_VAR},s)?${VAL_VAR}[s]:s;}\n` +
		// Exact lookup only. Call sites are templates that interpolate runtime
		// data (tool output, ids, paths); a substring pass over the finished
		// string rewrites that data. Static pieces are baked into the table, so
		// nothing else is needed.
		`function ${FN_FRAG}(s){if(!${FLAG_VAR})return s;return Object.hasOwn(${DICT_VAR},s)?${DICT_VAR}[s]:s;}\n`;

	const anchor = out.startsWith("#!") ? out.indexOf("\n") + 1 : 0;
	out = out.slice(0, anchor) + runtime + out.slice(anchor);

	return out;
};

const planPath = (hash: string) => path.join(WORK, "plans", `${hash}.json.gz`);

// A shipped plan is usable only for the exact original, rules and dictionary
// that passed verification. Replaying it must reproduce the entire output.
const planSignature = async (dict: Record<string, string>) => {
	const sources = ["patch.ts", "tools/semantic-anchor.ts", "tools/patch-templates.ts", "tools/sql-guard.ts", "tools/loose-anchor.ts", "tools/anchor-worker.ts", "tools/audit.mjs"];
	const hashes = await Promise.all(sources.map(async file => sha256(await Bun.file(path.join(WORK, file)).text())));
	return sha256(JSON.stringify([hashes, dict]));
};

type VerifiedPlan = { signature: string; before: string; after: string; plan: PatchPlan };

const readPlan = async (file: string, signature: string): Promise<VerifiedPlan | undefined> => {
	try {
		const bytes = await Bun.file(file).bytes();
		const saved = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(bytes))) as VerifiedPlan;
		if (saved.signature === signature && Array.isArray(saved.plan.kept)) return saved;
	} catch { /* Missing or damaged plans are rebuilt from the original. */ }
};

const savePlan = async (file: string, bytes: Uint8Array) => {
	await fs.mkdir(path.dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	await Bun.write(temp, bytes);
	await fs.rename(temp, file);
};

const schedulePrune = async () => {
	if (TARGET.kind !== "sidecar" || !TARGET.version) return;
	const log = await fs.open(path.join(SIDECAR_ROOT, "prune.log"), "a");
	try {
		const child = spawn(process.execPath, [import.meta.path, "prune-worker", TARGET.version], {
			detached: true, windowsHide: true, stdio: ["ignore", log.fd, log.fd],
			env: { ...process.env, OMP_PKG: CLI_PATH },
		});
		child.on("error", error => console.warn("后台清理启动失败", error));
		child.unref();
	} finally {
		await log.close();
	}
};

const prepareNative = async () => {
	if (TARGET.kind !== "sidecar" || !TARGET.version || IS_WINDOWS) return;
	const binary = nativeBinaryPath(TARGET.version);
	const stat = await fs.stat(binary).catch(() => null);
	if (stat && stat.size > 1_000_000 && stat.mtimeMs > (await fs.stat(CLI_PATH)).mtimeMs && await looksLikeNativeBinary(binary)) return;
	if (stat) await fs.rm(binary, { force: true });
	if (process.env.OMP_ZH_NO_NATIVE === "1") return;
	const log = await fs.open(`${binary}.log`, "a");
	try {
		const child = spawn(process.execPath, [import.meta.path, "native-worker", TARGET.version], {
			detached: true, stdio: ["ignore", log.fd, log.fd], env: { ...process.env, OMP_PKG: CLI_PATH },
		});
		child.on("error", error => console.warn("后台编译启动失败", error));
		child.unref();
		console.log(`汉化已可用，后台预编译日志：${binary}.log`);
	} finally {
		await log.close();
	}
};

const apply = async (): Promise<void> => {
	await migrateBackups();
	const dict = await loadDict();
	const signature = await planSignature(dict);
	const localPlan = path.join(BACKUP_DIR, "plan.json.gz");
	const original = await fs.stat(CLI_PATH);
	let code = await readBundle(CLI_PATH);
	let codeHash = sha256(code);
	const generate = process.argv[2] === "plan";
	if (code.includes(`var ${DICT_VAR}=`)) {
		const manifest = await Bun.file(path.join(WORK, "manifest.json")).json().catch(() => null);
		const before = manifest?.bundleBefore?.sha256;
		if (!generate && typeof before === "string" && /^[a-f0-9]{64}$/.test(before) &&
			manifest.bundleAfter?.sha256 === codeHash && typeof manifest.backup === "string" &&
			path.dirname(manifest.backup) === BACKUP_DIR && await Bun.file(manifest.backup).exists()) {
			const cached = await readPlan(planPath(before), signature) ?? await readPlan(localPlan, signature);
			if (cached?.before === before && cached.after === codeHash) {
				console.log("汉化产物与已验证版本一致，跳过重写。");
				return;
			}
		}
		code = await readBundle(await originalBackup());
		codeHash = sha256(code);
	}
	const sharedPlan = planPath(codeHash);
	const saved = generate ? undefined : await readPlan(sharedPlan, signature) ?? await readPlan(localPlan, signature);
	let plan: PatchPlan | undefined;
	let out = "";
	if (saved?.before === codeHash) {
		try {
			out = renderPatch(code, dict, saved.plan, true);
			if (sha256(out) === saved.after) plan = saved.plan;
		} catch { /* Invalid spans fall back to full analysis. */ }
	}
	let outputHash: string;
	if (plan && saved) {
		outputHash = saved.after;
		console.log("已复用补丁位置，产物 SHA-256 校验通过。");
	} else {
		console.log("正在分析原始产物并校验补丁……");
		plan = await buildPlan(code, dict);
		out = phase("render", () => renderPatch(code, dict, plan!));
		const verification = verify(out, plan.metadata, dict);
		outputHash = sha256(out);
		const verified: VerifiedPlan = { signature, before: codeHash, after: outputHash, plan };
		const bytes = Bun.gzipSync(Buffer.from(JSON.stringify(verified)));
		await verification;
		if (generate) return savePlan(sharedPlan, bytes);
		for (const file of [sharedPlan, localPlan]) {
			await savePlan(file, bytes).catch(error => console.warn("无法缓存补丁位置", error));
		}
	}
	await fs.mkdir(BACKUP_DIR, { recursive: true });
	let backupPath: string | null = null;
	for (const entry of await listBackupEntries()) {
		const candidate = Bun.file(path.join(entry.dir, entry.name));
		if (await candidate.exists() && sha256(await candidate.text()) === codeHash) {
			backupPath = path.join(entry.dir, entry.name);
			break;
		}
	}
	if (backupPath === null) {
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		backupPath = path.join(BACKUP_DIR, `cli.js.orig-${stamp}`);
		await Bun.write(backupPath, code);
	}
	// Copy the mode from the installed file: a write+rename creates a fresh
	// inode, and the launcher symlink (`~/.bun/bin/omp` → dist/cli.js) only
	// works while the file stays executable.
	const installedMode = (await fs.stat(CLI_PATH)).mode & 0o777;
	const tmpPath = `${CLI_PATH}.${process.pid}.tmp-patch`;
	await Bun.write(tmpPath, out);
	await makeExecutable(tmpPath, installedMode || 0o755);
	const current = await fs.stat(CLI_PATH);
	if (original.ino !== current.ino || original.size !== current.size || original.mtimeMs !== current.mtimeMs) {
		await fs.rm(tmpPath, { force: true });
		throw new Error("汉化期间 omp 已更新，请重试");
	}
	await fs.rename(tmpPath, CLI_PATH);

	const manifest = {
		appliedAt: new Date().toISOString(),
		bundleBefore: { size: code.length, sha256: codeHash },
		bundleAfter: { size: out.length, sha256: outputHash },
		...plan.metadata,
		backup: backupPath,
	};
	await Bun.write(path.join(WORK, "manifest.json"), JSON.stringify(manifest, null, 2));

	console.log(`patched ${manifest.ops} literal sites + ${manifest.anchors.length} anchor sites (${manifest.keys.length} keys)`);
	console.log(`size ${(code.length / 1e6).toFixed(2)}MB → ${(out.length / 1e6).toFixed(2)}MB`);
	console.log(`backup → ${backupPath}`);

	await schedulePrune().catch(error => console.warn("后台清理启动失败", error));
};

// Oxc's lazy visitor requires Node 22+. Bun uses the same checks on ESTree.
const auditBundle = async (code: string): Promise<ReturnType<typeof auditSource>> => {
	const helpers = [FN, FN_BLOCK, FN_FRAG, FN_VLM, FN_VR, FLAG_VAR, DICT_VAR, VAL_VAR];
	const node = Bun.which("node");
	if (node) {
		const child = Bun.spawn([node, "--preserve-symlinks", path.join(WORK, "tools/audit.mjs"), "--audit", ...helpers], {
			stdin: new Blob([code]), stdout: "pipe", stderr: "ignore",
		});
		const output = await new Response(child.stdout).text();
		if (await child.exited === 0 && output) return JSON.parse(output);
	}
	return auditSource(code, helpers, false);
};

const verify = async (bundle?: string, metadata?: PatchPlan["metadata"], baseDict?: Record<string, string>): Promise<void> => {
	const code = bundle ?? await readBundle(CLI_PATH);
	// Judge arguments against the dictionary the bundle actually ships: `apply`
	// bakes derived template pieces into it, and those keys exist nowhere on
	// disk.
	const shippedDict = (): Record<string, string> => {
		const at = code.indexOf(`var ${DICT_VAR}=`);
		if (at === -1) return {};
		const from = code.indexOf("{", at);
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
	const dict = { ...(baseDict ?? await loadDict()), ...shippedDict() };
	const parseStart = performance.now();
	const prologueEnd = code.indexOf("\n// @bun");
	const problems: string[] = [];
	const pendingAudit = auditBundle(code);
	// Anchor and value-table invariants: every anchor patch must have landed
	// verbatim, and the value helpers must exist when a call site references
	// them.
	let anchorsOk = 0;
	const anchorMisses: string[] = [];
	// Anchors may have been applied through the wildcard fallback, in which
	// case the on-disk replacement carries the freshly captured identifiers
	// rather than the literal template. The manifest records what was actually
	// written, so verify against that when it matches this bundle's shape.
	// Anchors listed as obsolete were absorbed by the literal scan (upstream
	// refactored the call site into a display property) and count as applied.
	let appliedAnchors: { name: string; replace: string }[] | null = null;
	let obsoleteAnchors: string[] = [];
	let rescuedAnchors: string[] = [];
	try {
		const manifest = metadata ?? await Bun.file(path.join(WORK, "manifest.json")).json() as {
			anchors?: { name?: string; replace?: string }[];
			obsoleteAnchors?: string[];
			rescuedAnchors?: string[];
		};
		if (Array.isArray(manifest.anchors) && manifest.anchors.every(a => typeof a.replace === "string")) {
			appliedAnchors = manifest.anchors.map(a => ({ name: a.name ?? "?", replace: a.replace as string }));
		}
		if (Array.isArray(manifest.obsoleteAnchors)) obsoleteAnchors = manifest.obsoleteAnchors;
		if (Array.isArray(manifest.rescuedAnchors)) rescuedAnchors = manifest.rescuedAnchors;
	} catch { /* no manifest: fall back to the literal templates */ }
	for (const patch of ANCHOR_PATCHES) {
		if (obsoleteAnchors.includes(patch.name) || rescuedAnchors.includes(patch.name)) { anchorsOk++; continue; }
		const candidates = appliedAnchors?.filter(a => a.name === patch.name).map(a => a.replace) ?? [];
		let hit = code.includes(patch.replace) || candidates.some(c => c.length > 0 && code.includes(c));
		if (!hit) {
			// Anchors come in per-version spellings and only one is compiled in, so
			// "this exact text is gone" cannot prove anything on its own. Two things
			// can: the manifest recorded a rewrite for this site, and the current
			// bundle still reflects it — either verbatim, as a rewritten template
			// (whole-template wrappers become per-piece lookups), or by every
			// literal key the anchor introduced still being reachable.
			const recorded = candidates.length > 0;
			const literals = [...patch.replace.matchAll(/__omp_i18n_[tf]\("((?:[^"\\]|\\.)*)"\)/g)].map(m => m[1]);
			if (literals.length === 0) {
				// Structural anchor (a bracket, a closing backtick): it carries no key
				// of its own, and the wrapper it completes may be erased by the
				// per-piece rewrite. `apply` already refused to continue if it did not
				// resolve, so the manifest record is the whole claim.
				hit = recorded;
			} else {
				hit = recorded && literals.every(k => code.includes(k));
			}
		}
		if (hit) anchorsOk++;
		else anchorMisses.push(patch.name);
	}
	for (const miss of anchorMisses) problems.push(`anchor not applied: ${miss}`);
	const valSites = findOccurrences(code, `${FN_VR}(`).filter(at => at > prologueEnd).length;
	const vlmSites = findOccurrences(code, `${FN_VLM}(`).filter(at => at > prologueEnd).length;
	const valDef = code.includes(`function ${FN_VR}(`) && code.includes(`function ${FN_VLM}(`);
	const valVar = code.includes(`var ${VAL_VAR}=`);

	const audit = await pendingAudit;
	const { parseErrors, calls, gluedNames, stray } = audit;
	console.log(`parse: ${parseErrors === 0 ? "OK" : `ERRORS=${parseErrors}`} (${(performance.now() - parseStart).toFixed(0)}ms)`);
	if (parseErrors) problems.push(`parse errors: ${parseErrors}`);
	let callArgs = 0;
	let blockArgs = 0;
	let badCallArg = 0;
	for (const [start, name, value] of calls) {
		if (name === FN_BLOCK) {
			blockArgs++;
			continue;
		}
		callArgs++;
		if (value === null) problems.push(`non-literal arg to ${FN} @${start}`);
		else if (FORBIDDEN_KEYS.has(value)) problems.push(`FORBIDDEN key wrapped @${start}: ${value}`);
		else if (dictGet(dict, value) === undefined) {
			const decoded = value.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
			if (dictGet(dict, decoded) !== undefined) continue;
			problems.push(`arg not in dict @${start}: ${value.slice(0, 50)}`);
		} else continue;
		badCallArg++;
	}
	const glued = gluedNames.length;
	const strayCjk = stray.length;
	for (const name of gluedNames) problems.push(`glued identifier: ${name}`);
	for (const start of stray) problems.push(`CJK outside helper @${start}: ${code.slice(start, start + 60)}`);
	console.log(`helper calls: ${callArgs} | block calls: ${blockArgs} | stray CJK literals: ${strayCjk} | bad args: ${badCallArg} | glued identifiers: ${glued}`);
	console.log(`anchors: ${anchorsOk}/${ANCHOR_PATCHES.length} applied | value sites: cell=${valSites}, labels=${vlmSites} | def: ${valDef}, table: ${valVar}`);
	console.log(`flag var present: ${code.includes(`var ${FLAG_VAR}=`)} | dict var present: ${code.includes(`var ${DICT_VAR}=`)}`);
	if ((valSites > 0 || vlmSites > 0) && !(valDef && valVar)) problems.push(`value helper used but not defined (def=${valDef}, table=${valVar})`);
	if (problems.length) {
		console.log(`\nPROBLEMS (${problems.length}):`);
		for (const p of problems.slice(0, 30)) console.log("  " + p);
		throw new Error("bundle verification failed");
	} else {
		console.log("all invariants hold");
	}
};

const originalBackup = async (): Promise<string> => {
	const backups = await listBackupEntries();
	if (backups.length === 0) throw new Error(`no backups found in ${backupDirs().join(" or ")}`);
	// Guard against version regressions: a stale backup (an older release
	// sitting next to a freshly upgraded install) must never be written back.
	// The package.json version is the source of truth; prefer the newest
	// backup that embeds it.
	const pkgVersion = await Bun.file(path.join(PKG, "package.json")).json()
		.then((p: { version?: string }) => p.version)
		.catch(() => undefined);
	const ranked = backups.sort((a, b) => b.mtimeMs - a.mtimeMs);
	let chosen = ranked[0];
	if (pkgVersion) {
		for (const entry of ranked) {
			const head = await Bun.file(path.join(entry.dir, entry.name)).slice(0, 4_000_000).text();
			if (head.includes(`"${pkgVersion}"`)) { chosen = entry; break; }
		}
	}
	return path.join(chosen.dir, chosen.name);
};

const restore = async (): Promise<void> => {
	await migrateBackups();
	if (TARGET.kind === "sidecar" && TARGET.launcher) {
		console.log(`这是二进制安装的侧载运行时（${TARGET.version}）——原 omp 二进制从未被修改。`);
		console.log(`还原即可回到英文：OMP_ZH=0 ${TARGET.launcher}   （或删除 ${SIDECAR_ROOT}）`);
	}
	const newest = await originalBackup();
	const data = await Bun.file(newest).text();
	const mode = (await fs.stat(CLI_PATH).mode & 0o777) || 0o755;
	await Bun.write(CLI_PATH, data);
	await makeExecutable(CLI_PATH, mode);
	console.log(`restored ${(data.length / 1e6).toFixed(2)}MB from ${newest}`);

	// The precompiled binary embeds the patched bundle, so leaving it behind
	// would keep serving the Chinese UI after a "restore to English" — the
	// launcher prefers it whenever it is newer than cli.js. Remove it so both
	// paths agree on the restored (English) bundle.
	if (TARGET.kind === "sidecar" && TARGET.version) {
		const stale = nativeBinaryPath(TARGET.version);
		if (existsSync(stale)) {
			await fs.rm(stale, { force: true });
			console.log(`removed precompiled binary (it embedded the patched bundle): ${stale}`);
		}
	}
};

const listBackups = async (): Promise<void> => {
	const entries = await listBackupEntries();
	for (const entry of entries.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
		const s = await fs.stat(path.join(entry.dir, entry.name));
		console.log(`${entry.name}  ${(s.size / 1e6).toFixed(2)}MB  ${s.mtime.toISOString()}  ${entry.dir}`);
	}
};

/**
 * `probe <key> [...]` — dump every occurrence of a dictionary key in the
 * pristine bundle with its classified role, plus the verdict the planner
 * reaches for it. Used to hand-audit keys the banning rules flag, so a split
 * (translate the display copies, keep the identifier copies) can be introduced
 * with evidence instead of guesswork.
 */
const probe = async (keys: string[]): Promise<void> => {
	await migrateBackups();
	if (keys.length === 0) {
		console.error("usage: bun patch.ts probe <en-key> [more keys...]");
		process.exitCode = 1;
		return;
	}
	const dict = await loadDict();
	const pristine = await pristinePath();
	if (pristine === null) {
		console.error(`pristine backup missing in ${backupDirs().join(" or ")}`);
		process.exitCode = 1;
		return;
	}
	const code = await Bun.file(pristine).text();
	const { occurrences } = scanBundle(code, dict);
	const verdicts = decideAll(occurrences, dict);
	for (const key of keys) {
		console.log(`\n===== ${JSON.stringify(key)} =====`);
		const occs = occurrences.get(key);
		if (!occs || occs.length === 0) {
			console.log("  (no dictionary-matched occurrences in pristine)");
			continue;
		}
		const v = verdicts.find(x => x.key === key);
		console.log(`  verdict: ${v?.reason ?? "?"} | translate=${v?.translate.length ?? 0} skipped=${v?.skipped.length ?? 0}`);
		for (const o of occs) {
			const flag = BANNING_ROLES[o.role] ? "  [BANNING]" : DIRECT_ROLES[o.role] ? "  [direct]" : "";
			console.log(`  [${o.role}|${o.via}]${flag} @${o.start}`);
			console.log(`      ...${code.slice(Math.max(0, o.start - 80), o.end + 40).replace(/\n/g, "\\n")}...`);
		}
	}
};

/**
 * `probe --keys <file>` — batch verdicts for a candidate list.
 *
 * `tools/translate.ts` is about to spend model calls on a gap list, and some
 * gap keys can never be rewritten: the same text also sits in a logic/identity
 * position, so `decideAll` bans the key wholesale and adding a dictionary entry
 * changes nothing. Translating those wastes calls and pollutes the dictionary
 * with entries that are inert forever. This prints the real verdict per key so
 * the caller can drop them *before* translating.
 *
 * Candidate keys are not in the dictionary yet, and `scanBundle` only collects
 * dictionary-matched literals — so a plain scan reports "no occurrences" for
 * every candidate. The verdicts are therefore computed against the dictionary
 * with the candidates temporarily injected, which is exactly the state that
 * would exist after translating them. Nothing is written: the merged table
 * lives in memory only.
 *
 * Reads a JSON array of keys (or a gap file with `.entries[].key`) from the
 * path given after `--keys`, writes `{source, verdicts[]}` to stdout.
 */
const probeBatch = async (keysPath: string): Promise<void> => {
	await migrateBackups();
	const raw = await Bun.file(keysPath).json() as unknown;
	const keys: string[] = Array.isArray(raw)
		? (raw as string[])
		: ((raw as { entries?: { key?: string }[] }).entries ?? []).map(e => e.key ?? "").filter(k => k !== "");
	const dict = await loadDict();
	const pristine = await pristinePath();
	if (pristine === null) {
		// Without English originals every verdict would be wrong; fail loud
		// rather than silently reporting "everything translatable".
		throw new Error(`pristine backup missing in ${backupDirs().join(" or ")}`);
	}
	const code = await Bun.file(pristine).text();
	// Inject a placeholder so the scanner sees each candidate as a dictionary
	// key. The value never reaches the output; only the role classification of
	// its occurrences matters here.
	const probeDict: Record<string, string> = { ...dict };
	for (const key of keys) if (!Object.hasOwn(probeDict, key)) probeDict[key] = key;
	const { occurrences } = scanBundle(code, probeDict);
	const verdicts = decideAll(occurrences, probeDict);
	const byKey = new Map(verdicts.map(v => [v.key, v]));
	const out = keys.map(key => {
		const v = byKey.get(key);
		return {
			key,
			reason: v?.reason ?? "no-occurrence",
			translatable: (v?.translate.length ?? 0) > 0,
			translate: v?.translate.length ?? 0,
			skipped: v?.skipped.length ?? 0,
		};
	});
	process.stdout.write(JSON.stringify({ source: pristine, verdicts: out }, null, 2) + "\n");
};

/**
 * `check [--code <path>]` — dry-run the full pipeline against a bundle
 * without writing anything. Used by CI to probe a fresh upstream release:
 * exits non-zero when anchors cannot be adapted, and prints the untranslated
 * display strings so the dictionary gap is visible in the issue.
 */
const check = async (codePath?: string, jsonPath?: string): Promise<void> => {
	const dict = await loadDict();
	let target = codePath ?? CLI_PATH;
	let code = await readBundle(target);
	// An already-patched bundle fails every anchor (the spans now carry helper
	// calls) and the resulting "anchor missing" is indistinguishable from a
	// real upstream regression. Detect the patch marker whatever path was
	// given, and fall back to the pristine backup next to it. Without this, a
	// CI job or a maintainer who points `--code` at the installed file gets a
	// bogus hard failure.
	if (code.includes(`var ${DICT_VAR}=`)) {
		const pristine = codePath === undefined
			? await pristinePath()
			: await newestPristineBeside(target);
		if (pristine !== null) {
			console.log(`(${path.basename(target)} is already patched — checking ${path.basename(pristine)})`);
			target = pristine;
			code = await readBundle(target);
		} else {
			throw new Error(
				`${target} is already patched and no pristine backup was found beside it\n` +
				`  restore first: OMP_PKG=… bun patch.ts restore\n` +
				`  or point --code at an unpatched bundle`,
			);
		}
	}
	console.log(`checking ${target} (${(code.length / 1e6).toFixed(2)}MB)`);

	const { occurrences, templateSites, blocks, semantic } = scanBundle(code, dict);
	const verdicts = decideAll(occurrences, dict);
	const ops = collectOps(verdicts, blocks);
	const { anchorOps, obsoleteAnchors, rescuedAnchors } = planAnchors(code, occurrences, verdicts, semantic);
	const { ops: tmplOps, missing: tmplMissing } = locateTemplates(code);

	const trans = verdicts.filter(v => v.translate.length > 0);
	const transOcc = trans.reduce((a, v) => a + v.translate.length, 0);
	console.log(`literal sites: ${ops.length} (${trans.length} keys / ${transOcc} occ) | blocks: ${blocks.length} | template wraps: ${tmplOps.length}`);

	// Gaps: display-position English the dictionary does not cover yet. These
	// are the strings that would stay English after applying, so CI reports
	// them for translation instead of failing outright.
	// Real gap detection: `verdicts` only covers literals that are already in
	// the dictionary, so it can never report a missing key. Ask the gap
	// extractor (same role classifier) to scan the bundle for display-position
	// English that has no entry yet.
	const gaps: string[] = [];
	let gapEntries: { key: string; role: string; via: string; count: number; snippet: string }[] = [];
	try {
		const tmp = path.join(os.tmpdir(), `omp-zh-gaps-${process.pid}.json`);
		const proc = Bun.spawnSync(["bun", path.join(WORK, "tools", "extract-gaps.ts"), "--json", tmp], {
			env: { ...process.env, OMP_ZH_SRC: target },
			stdout: "ignore",
			stderr: "pipe",
		});
		if (proc.exitCode === 0) {
			const parsed = JSON.parse(await Bun.file(tmp).text()) as { entries: typeof gapEntries };
			gapEntries = parsed.entries;
			gaps.push(...gapEntries.map(e => e.key));
			await fs.rm(tmp, { force: true });
		} else {
			console.warn(`gap scan failed (exit ${proc.exitCode}): ${proc.stderr.toString().slice(0, 200)}`);
		}
	} catch (e) {
		console.warn(`gap scan unavailable: ${e instanceof Error ? e.message : e}`);
	}
	if (gaps.length) {
		console.log(`\ndictionary gaps (${gaps.length}):`);
		for (const g of gaps.slice(0, 200)) console.log(`  ${JSON.stringify(g)}`);
	}
	if (jsonPath) {
		await Bun.write(jsonPath, JSON.stringify({ generatedAt: new Date().toISOString(), source: target, entries: gapEntries }, null, 2));
		console.log(`wrote ${gapEntries.length} gaps → ${jsonPath}`);
	}
	if (tmplMissing.length) {
		console.log(`\ntemplate targets missing (${tmplMissing.length}):`);
		for (const t of tmplMissing) console.log(`  ${t}`);
	}
	// Count covered *entries*, not sites: an `all: true` anchor rewrites several
	// spans, so adding site counts to the obsolete/rescued tallies overshoots
	// ANCHOR_PATCHES.length and makes a healthy run look wrong.
	const anchorEntriesOk = new Set([
		...anchorOps.map(a => a.name),
		...obsoleteAnchors,
		...rescuedAnchors,
	]).size;
	console.log(`\nsummary: anchors ${anchorEntriesOk}/${ANCHOR_PATCHES.length} entries ok (${anchorOps.length} sites, ${obsoleteAnchors.length} obsolete, ${rescuedAnchors.length} rescued), ${tmplMissing.length} template targets missing, ${gaps.length} dictionary gaps`);
	// Template targets are structural, like anchors: each one is a known UI
	// surface (the settings footer) that no literal rewrite can reach. Losing
	// one means that surface silently stays English, which is exactly the
	// failure mode this gate exists to catch — so it fails hard, not as a
	// dictionary-gap warning. Upstream removing the surface is handled by
	// updating TEMPLATE_TARGETS in the same commit.
	if (tmplMissing.length) process.exitCode = 1;
	else if (gaps.length) {
		// Dictionary gaps are soft: the patch still applies and only these
		// strings stay English until the dictionary catches up.
		process.exitCode = 2;
	}
};

/**
 * `doctor` — print everything needed to diagnose an install problem: the
 * resolved bundle, its shape, whether backups exist, which omp version is
 * installed, and the first bytes of the file (binary detection). Written for
 * issue reports where "it fails" is all we get.
 */
const doctor = async (): Promise<void> => {
	console.log(`platform: ${process.platform} ${process.arch}`);
	console.log(`bun: ${Bun.version}`);
	// Keep Windows environment details copy-pasteable for install diagnostics.
	if (IS_WINDOWS) {
		console.log(`env HOME/USERPROFILE: ${process.env.HOME ?? "(unset)"} / ${process.env.USERPROFILE ?? "(unset)"}`);
		console.log(`env APPDATA/LOCALAPPDATA: ${process.env.APPDATA ?? "(unset)"} / ${process.env.LOCALAPPDATA ?? "(unset)"}`);
		console.log(`PATHEXT: ${process.env.PATHEXT ?? "(unset)"}`);
		const sh = Bun.which("sh");
		console.log(`which sh: ${sh ?? "(not on PATH)"}  (.cmd launcher uses Bun directly)`);
	} else {
		console.log(`SHELL: ${process.env.SHELL ?? "(unset)"}`);
	}
	console.log(`install kind: ${TARGET.kind}${TARGET.version ? ` (omp ${TARGET.version})` : ""}`);
	if (TARGET.launcher) console.log(`launcher: ${TARGET.launcher}`);
	console.log(`CLI path: ${CLI_PATH}`);
	console.log(`  exists: ${existsSync(CLI_PATH)}`);
	console.log(`OMP_PKG env: ${process.env.OMP_PKG ?? "(unset)"}`);
	try {
		const fromPath = Bun.which("omp");
		console.log(`which omp: ${fromPath ?? "(not on PATH)"}`);
		if (fromPath) {
			// On Windows this is normally a .cmd/.ps1 wrapper, not the bundle.
			// Print what it is and where it points, because "the patcher picked
			// up omp.cmd" is the single most likely cause of a Windows failure.
			console.log(`  looks like shell shim: ${isShellShim(fromPath)}`);
			try { console.log(`  realpath: ${realpathSync(fromPath)}`); } catch { /* ignore */ }
			if (isShellShim(fromPath)) {
				const resolved = await cliFromShim(fromPath);
				console.log(`  resolved bundle from shim: ${resolved ?? "(could not parse — report this)"}`);
			}
		}
	} catch { /* ignore */ }
	console.log(`package: ${PKG}`);
	try {
		const pkg = await Bun.file(path.join(PKG, "package.json")).json() as { version?: string };
		console.log(`  version: ${pkg.version ?? "?"}`);
	} catch {
		console.log("  package.json: unreadable");
	}
	if (!existsSync(CLI_PATH)) {
		// Everything below reads the bundle; without it the report would be a
		// stack trace instead of the diagnostics the user came for.
		console.log(`bundle: MISSING at ${CLI_PATH}`);
		console.log(TARGET.kind === "sidecar"
			? "  hint: doctor is read-only; run bun patch.ts apply to download and patch this version"
			: "  hint: install omp first, or set OMP_PKG to the package dir");
		const backups0 = await listBackupEntries();
		console.log(`backups (${backups0.length})`);
		return;
	}
	const bytes = new Uint8Array(await Bun.file(CLI_PATH).arrayBuffer());
	console.log(`bundle: ${(bytes.length / 1e6).toFixed(2)}MB`);
	const nul = bytes.subarray(0, 512).filter(b => b === 0).length;
	const head = new TextDecoder().decode(bytes.subarray(0, 120)).split("\n")[0];
	console.log(`  first line: ${JSON.stringify(head.slice(0, 100))}`);
	console.log(`  NUL bytes in first 512: ${nul}${nul > 0 ? "  <-- binary, not a JS bundle" : ""}`);
	const text = new TextDecoder().decode(bytes);
	console.log(`  patched: ${text.includes(`var ${DICT_VAR}=`)}`);
	try {
		parse(text, { sourceType: "module", errorRecovery: true });
		console.log("  parses: yes");
	} catch (e) {
		console.log(`  parses: NO — ${e instanceof Error ? e.message.slice(0, 120) : e}`);
	}
	const backups = await listBackupEntries();
	console.log(`backups (${backups.length}):`);
	for (const b of backups.sort((a, b2) => b2.mtimeMs - a.mtimeMs)) {
		console.log(`  ${b.name}  ${new Date(b.mtimeMs).toISOString()}  ${b.dir}`);
	}
	// The launcher is only useful when the shell can find it. Report both the
	// link and whether its directory is exported, because "patched but still
	// English" almost always means the user ran plain `omp`.
	if (TARGET.launcher) {
		console.log(`launcher dir on PATH: ${dirOnPath(LAUNCHER_DIR)}`);
		for (const dir of USER_BIN_DIRS) {
			const dest = path.join(dir, IS_WINDOWS ? "omp-zh.cmd" : "omp-zh");
			const stat = await fs.lstat(dest).catch(() => null);
			console.log(`  ${dest}: ${stat ? (stat.isSymbolicLink() ? "symlink" : "present") : "absent"}  (dir on PATH: ${dirOnPath(dir)})`);
		}
		const fromPath = Bun.which("omp-zh");
		console.log(`which omp-zh: ${fromPath ?? "(not on PATH)"}`);
	} else {
		console.log(`install kind is ${TARGET.kind}: plain \`omp\` is patched in place, no launcher needed`);
	}
};

/**
 * Report every anchor's resolution status against the current bundle without
 * touching the file.
 *
 * `apply` aborts on the first unresolved anchor, so an operator learns about
 * one broken anchor per attempt — on a release that renamed or duplicated
 * several strings, that turns an upgrade into a guess-and-retry loop. This
 * walks the whole anchor table and reports every outcome at once: ok,
 * adapted (minifier rename absorbed by the wildcard fallback), obsolete
 * (the key is covered by the literal scan), rescued (the key was wrapped at
 * its scan position), MISSING (upstream dropped the text) or NOT-UNIQUE
 * (upstream reused the same string elsewhere).
 *
 * Reads the pristine backup when the installed bundle is already patched, so
 * it can be run against a live install without restoring first.
 */
const auditAnchors = async (): Promise<void> => {
	await migrateBackups();
	const dict = await loadDict();
	let target = CLI_PATH;
	let code = await readBundle(target);
	if (code.includes(`var ${DICT_VAR}=`)) {
		const pristine = await pristinePath();
		if (pristine === null) {
			throw new Error(
				`${target} is already patched and no pristine backup was found beside it\n` +
				`  restore first: bun patch.ts restore`,
			);
		}
		console.log(`(${path.basename(target)} is already patched — auditing ${path.basename(pristine)})\n`);
		target = pristine;
		code = await readBundle(target);
	}
	console.log(`auditing ${target} (${(code.length / 1e6).toFixed(2)}MB)\n`);

	const { occurrences } = scanBundle(code, dict);
	const verdicts = decideAll(occurrences, dict);
	const RESCUE_SAFE = (role: string): boolean =>
		DIRECT_ROLES[role] === true || role === "arrayElem" || role === "other" ||
		role === "groupKey" || role === "groupArrayElem";

	let broken = 0;
	const brokenRows: string[] = [];

	// Report the semantic layer first: it runs before the text chain in
	// planAnchors, so a text anchor it supersedes is expected to be unresolvable
	// on a new release. Auditing only the text anchors would report those as
	// MISSING and send the operator chasing a spelling that no longer needs to
	// exist.
	const semanticSuperseded = new Set<string>();
	for (const semantic of SEMANTIC_ANCHORS) {
		const planned = semantic.kind === "sink"
			? planSink(code, { methods: semantic.methods, param: semantic.param, wrap: FN_FRAG })
			: planToneTable(code, { entries: semantic.entries }, FN_FRAG);
		if (!planned.ok) {
			broken++;
			const row = `MISSING   ${semantic.name} (semantic)\n            ${planned.error}`;
			brokenRows.push(row);
			console.log(row);
			continue;
		}
		const detail = "method" in (planned.rewrites[0] ?? {})
			? ` → ${planned.rewrites.map(r => (r as { method: string }).method).join(", ")}`
			: ` (${planned.rewrites.length} site)`;
		console.log(`ok        ${semantic.name}${detail}`);
		for (const name of semantic.supersedes ?? []) semanticSuperseded.add(name);
	}
	if (semanticSuperseded.size > 0) {
		console.log(`\n(semantic anchors cover ${semanticSuperseded.size} text anchor(s): ${[...semanticSuperseded].join(", ")})`);
	}

	for (const patch of ANCHOR_PATCHES) {
		if (semanticSuperseded.has(patch.name)) {
			console.log(`ok        ${patch.name} (superseded by semantic form)`);
			continue;
		}
		const hits = resolveAnchor(code, patch);
		if (hits.length === 0) {
			// Same rescue rules as planAnchors, but reported instead of thrown.
			const keys = [patch, ...(patch.alts ?? [])]
				.flatMap(s => [...s.replace.matchAll(/"((?:[^"\\]|\\.)+)"/g)].map(m => m[1]));
			const covered = keys.length > 0 && keys.every(k =>
				verdicts.some(v => v.key === k && v.translate.length > 0));
			if (covered) {
				console.log(`ok        ${patch.name} (obsolete: key covered by scan)`);
				continue;
			}
			const keyOccs = keys.map(k => ({ key: k, occs: occurrences.get(k) ?? [] }));
			const rescuable = keyOccs.length > 0 &&
				keyOccs.every(({ occs }) => occs.length > 0 && occs.every(o => RESCUE_SAFE(o.role)));
			if (rescuable) {
				console.log(`ok        ${patch.name} (rescued: key wrapped at scan position)`);
				continue;
			}
			broken++;
			const row = `MISSING   ${patch.name}\n            find=${JSON.stringify(patch.find)}`;
			brokenRows.push(row);
			console.log(row);
			continue;
		}
		if (hits.length > 1 && !patch.all) {
			broken++;
			const row = `NOT-UNIQUE ${patch.name} (${hits.length} matches)\n            find=${JSON.stringify(patch.find)}`;
			brokenRows.push(row);
			console.log(row);
			continue;
		}
		const adapted = hits.filter(h => h.adapted).length;
		console.log(`ok        ${patch.name}${adapted ? ` (${adapted} 处适配)` : ""}`);
	}
	console.log(`\n锚点 ${ANCHOR_PATCHES.length} 条，失配 ${broken} 条`);
	if (broken > 0) {
		console.log("\n失配锚点的修法：给 find 加上下文前缀让它唯一（例：把 description 行改成带 name: init 前缀），");
		console.log("或确认这一处是否该译（上游给模型做扰动的匹配键通常保持原文）。");
		process.exitCode = 1;
	}
};

if (command === "doctor") {
	await doctor();
} else if (command === "path") {
	console.log(CLI_PATH);
} else if (command === "check") {
	const codeIdx = process.argv.indexOf("--code");
	const jsonIdx = process.argv.indexOf("--json");
	await check(
		codeIdx === -1 ? undefined : process.argv[codeIdx + 1],
		jsonIdx === -1 ? undefined : process.argv[jsonIdx + 1],
	);
} else if (command === "anchors") {
	await auditAnchors();
} else if (command === "migrate") {
	const before = await listBackupEntries();
	await migrateBackups();
	const after = await listBackupEntries();
	const copied = after.length - before.length;
	console.log(`backups: ${after.length} in ${PRIMARY_BACKUP_DIR}${copied > 0 ? ` (+${copied} migrated)` : ""}`);
} else
if (command === "report") await report();
else if (command === "plan") await apply();
else if (command === "prune-worker") {
	const version = process.argv[3];
	if (!/^\d+\.\d+\.\d+$/.test(version) || CLI_PATH !== sidecarCliPath(version)) throw new Error("sidecar path mismatch");
	await pruneSidecars(version);
}
else if (command === "native-worker") {
	const version = process.argv[3];
	if (CLI_PATH !== sidecarCliPath(version)) throw new Error("sidecar path mismatch");
	const source = await readBundle(CLI_PATH);
	if (!source.includes(`var ${DICT_VAR}=`)) process.exit(0);
	const lock = `${nativeBinaryPath(version)}.${sha256(source)}.lock`;
	const previous = await fs.stat(lock).catch(() => null);
	if (previous && Date.now() - previous.mtimeMs > 300_000) await fs.rm(lock, { force: true });
	try {
		await fs.writeFile(lock, String(process.pid), { flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") process.exit(0);
		throw error;
	}
	try {
		await compileNative(CLI_PATH, version, sha256(source));
	} finally {
		await fs.rm(lock, { force: true });
	}
}
else if (command === "apply") {
	await apply();
	await prepareNative().catch(error => console.warn("后台编译启动失败", error));
}
else if (command === "setup") {
	await apply();
	await makeExecutable(CLI_PATH);
	const labels = Bun.spawnSync([BUN_PATH, path.join(import.meta.dir, "tools", "test-value-labels.ts")], {
		cwd: import.meta.dir, stdout: "inherit", stderr: "inherit",
	});
	if (labels.exitCode !== 0) throw new Error(`value-label assertions failed (exit ${labels.exitCode})`);
	const fallback = Bun.spawnSync([BUN_PATH, path.join(import.meta.dir, "tools", "test-value-labels.ts")], {
		cwd: import.meta.dir, stdout: "ignore", stderr: "ignore",
		env: { ...process.env, OMP_ZH: "0" },
	});
	if (fallback.exitCode !== 0) throw new Error(`OMP_ZH=0 fallback assertions failed (exit ${fallback.exitCode})`);
	console.log("");
	const anchors = Bun.spawnSync([BUN_PATH, path.join(WORK, "tools", "test-anchors.ts")], {
		cwd: WORK, stdout: "inherit", stderr: "inherit",
	});
	if (anchors.exitCode !== 0) throw new Error("anchor assertions failed");
	await prepareNative().catch(error => console.warn("后台编译启动失败", error));
	if (process.env.OMP_ZH_WATCH === "1" || (!process.env.OMP_PKG && !process.env.CI && process.env.OMP_ZH_WATCH !== "0")) {
		try {
			enableWatch(WORK, CLI_PATH, TARGET.kind === "sidecar");
		} catch (error) {
			console.warn("自动汉化监听安装失败", error);
		}
	}
	const launchCmd = TARGET.kind === "sidecar" ? (IS_WINDOWS ? "omp-zh.cmd" : "omp-zh") : "omp";
	console.log("");
	console.log("汉化完成。");
	console.log(`  启动：${launchCmd}`);
	if (TARGET.kind === "sidecar") {
		console.log("        （官方 omp 二进制未改动，直接运行 omp 仍是英文）");
	}
	console.log(`  还原：OMP_ZH=0 ${launchCmd}   或   bun patch.ts restore`);
	console.log("  TUI 若已在运行，需退出后重新打开才会加载新界面。");
}
else if (command === "native") {
	if (TARGET.kind !== "sidecar" || !TARGET.version) {
		console.error("native: 仅二进制安装（侧载）需要预编译，就地安装的 JS 产物已是最优路径");
		process.exit(1);
	}
	const built = await compileNative(CLI_PATH, TARGET.version);
	if (!built) process.exit(1);
}
else if (command === "verify") await verify();
else if (command === "restore") await restore();
else if (command === "list") await listBackups();
else if (command === "probe") {
	const keysIdx = process.argv.indexOf("--keys");
	if (keysIdx !== -1) {
		const keysPath = process.argv[keysIdx + 1];
		if (!keysPath) {
			console.error("usage: bun patch.ts probe --keys <keys.json>");
			process.exit(1);
		}
		await probeBatch(keysPath);
	} else {
		await probe(process.argv.slice(3));
	}
}
else {
	console.error(`unknown command: ${command} (report|apply|verify|restore|list|probe|path|check|anchors|migrate|doctor|native)`);
	process.exit(1);
}
