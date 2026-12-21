#!/usr/bin/env bun
/**
 * Cross-platform release packaging helper for omp-zh precompiled binaries.
 *
 * Used by `.github/workflows/release-binaries.yml` and local release builds:
 *   1. `record`: after `bun patch.ts apply && bun patch.ts native --outfile ...`,
 *      writes a per-target metadata JSON (`meta-<slug>.json`) containing the
 *      exact `patchedCliSha256`, binary SHA-256, file size, and optional
 *      platform `.node` native addon SHA-256.
 *   2. `merge`: combines all per-target `meta-*.json` files into a unified
 *      `manifest-release.json` (consumed by `fetchPrebuiltNative()` in patch.ts)
 *      and `SHA256SUMS.txt`, asserting every platform built from the EXACT same
 *      `patchedCliSha256`.
 *
 * Usage:
 *   bun tools/build-release.ts record --slug linux-x64 --version 19.8.6 --cli <cli.js> --bin <file> [--addon <node>] --out <meta.json>
 *   bun tools/build-release.ts merge --dir <artifactsDir> --out-dir <releaseDir>
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

interface TargetMeta {
	slug: string;
	version: string;
	patchedCliSha256: string;
	file: string;
	sha256: string;
	size: number;
	addon?: { file: string; sha256: string; size: number };
}

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name: string): string | undefined => {
	const i = args.indexOf(name);
	return i === -1 ? undefined : args[i + 1];
};

const sha256File = (filePath: string): { sha256: string; size: number } => {
	const buf = fs.readFileSync(filePath);
	return {
		sha256: crypto.createHash("sha256").update(buf).digest("hex"),
		size: buf.byteLength,
	};
};

if (cmd === "record") {
	const slug = flag("--slug");
	const version = flag("--version");
	const cliPath = flag("--cli");
	const binPath = flag("--bin");
	const addonPath = flag("--addon");
	const outPath = flag("--out");
	if (!slug || !version || !cliPath || !binPath || !outPath) {
		console.error("usage: build-release.ts record --slug <slug> --version <ver> --cli <cli.js> --bin <file> [--addon <.node>] --out <meta.json>");
		process.exit(1);
	}
	const cliHash = sha256File(cliPath).sha256;
	const binInfo = sha256File(binPath);
	const meta: TargetMeta = {
		slug,
		version,
		patchedCliSha256: cliHash,
		file: path.basename(binPath),
		sha256: binInfo.sha256,
		size: binInfo.size,
	};
	if (addonPath && fs.existsSync(addonPath)) {
		const addonInfo = sha256File(addonPath);
		meta.addon = {
			file: path.basename(addonPath),
			sha256: addonInfo.sha256,
			size: addonInfo.size,
		};
	}
	fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
	fs.writeFileSync(outPath, JSON.stringify(meta, null, 2) + "\n");
	console.log(`recorded ${slug}: ${meta.file} (${(meta.size / 1e6).toFixed(1)}MB, sha256=${meta.sha256.slice(0, 12)}…)`);
} else if (cmd === "merge") {
	const dir = flag("--dir");
	const outDir = flag("--out-dir") ?? dir;
	if (!dir || !outDir) {
		console.error("usage: build-release.ts merge --dir <artifactsDir> [--out-dir <releaseDir>]");
		process.exit(1);
	}
	const metaFiles: string[] = [];
	const walk = (d: string): void => {
		for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
			const full = path.join(d, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (/^meta-.+\.json$/.test(entry.name)) metaFiles.push(full);
		}
	};
	walk(dir);
	if (metaFiles.length === 0) {
		console.error(`no meta-*.json files found in ${dir}`);
		process.exit(1);
	}
	const metas = metaFiles.map(f => JSON.parse(fs.readFileSync(f, "utf8")) as TargetMeta);
	metas.sort((a, b) => a.slug.localeCompare(b.slug));

	const version = metas[0].version;
	const patchedCliSha256 = metas[0].patchedCliSha256;
	for (const m of metas) {
		if (m.version !== version) {
			throw new Error(`version mismatch: ${m.slug} has ${m.version}, expected ${version}`);
		}
		if (m.patchedCliSha256 !== patchedCliSha256) {
			throw new Error(
				`patchedCliSha256 mismatch on ${m.slug}: ${m.patchedCliSha256} != ${patchedCliSha256}`,
			);
		}
	}

	const assets: Record<string, { file: string; sha256: string; size: number; addon?: { file: string; sha256: string; size: number } }> = {};
	const sums: string[] = [];
	for (const m of metas) {
		assets[m.slug] = {
			file: m.file,
			sha256: m.sha256,
			size: m.size,
			...(m.addon ? { addon: m.addon } : {}),
		};
		sums.push(`${m.sha256}  ${m.file}`);
		if (m.addon) sums.push(`${m.addon.sha256}  ${m.addon.file}`);
	}

	const manifest = {
		version,
		patchedCliSha256,
		builtAt: new Date().toISOString(),
		assets,
	};
	fs.mkdirSync(outDir, { recursive: true });
	fs.writeFileSync(path.join(outDir, "manifest-release.json"), JSON.stringify(manifest, null, 2) + "\n");
	fs.writeFileSync(path.join(outDir, "SHA256SUMS.txt"), sums.join("\n") + "\n");
	console.log(`merged ${metas.length} targets for omp-${version} (patchedCliSha256=${patchedCliSha256.slice(0, 12)}…)`);
} else {
	console.error("unknown command (expected record | merge)");
	process.exit(1);
}
