import { spawn } from "node:child_process";
import { appendFileSync, closeSync, openSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const home = homedir();
const root = path.join(home, ".omp-zh", "watch");
const config = path.join(root, "config.json");
const log = path.join(root, "watch.log");
const name = "omp-zh-watch";
const windows = process.platform === "win32";
const mac = process.platform === "darwin";
const unit = path.join(home, ".config/systemd/user", `${name}.service`);
const pathUnit = path.join(home, ".config/systemd/user", `${name}.path`);
const desktop = path.join(home, ".config/autostart", `${name}.desktop`);
const plist = path.join(home, "Library/LaunchAgents", `org.omp-zh.watch.plist`);
const startup = path.join(process.env.APPDATA ?? home, "Microsoft/Windows/Start Menu/Programs/Startup", `${name}.vbs`);
const domain = `gui/${process.getuid?.()}`;

function write(file: string, data: string) {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, data, { mode: 0o600 });
}

function run(...args: string[]) {
	if (!Bun.which(args[0])) return false;
	const env = { ...process.env };
	if (args[0] === "systemctl") env.XDG_RUNTIME_DIR ??= `/run/user/${process.getuid?.()}`;
	return Bun.spawnSync(args, { env, stdout: "ignore", stderr: "ignore" }).exitCode === 0;
}

function removeUnits() {
	for (const file of [pathUnit, unit]) {
		if (!existsSync(file)) continue;
		run("systemctl", "--user", "disable", "--now", path.basename(file));
		rmSync(file, { force: true });
	}
	run("systemctl", "--user", "daemon-reload");
}

function installUnits(line: string, entry: string, bundle?: string) {
	if (!run("systemctl", "--user", "show-environment")) return false;
	const files = new Set([bundle ?? entry]);
	if (statSync(entry).isFile()) files.add(entry);
	const paths = [...files].map(file => `PathChanged=${file.replaceAll("%", "%%")}`).join("\n");
	// Stop the previous resident watcher before changing its service type.
	removeUnits();
	write(pathUnit, `[Unit]
Description=Watch OMP installation for updates
[Path]
${paths}
[Install]
WantedBy=default.target
`);
	// Keep detached native builds and cleanup alive until the last worker exits.
	// Enabling the service also catches upgrades made while logged out.
	write(unit, `[Unit]
Description=Apply OMP Chinese patch
[Service]
Type=exec
ExitType=cgroup
ExecStart=:${line} --once
[Install]
WantedBy=default.target
`);
	if (run("systemctl", "--user", "daemon-reload") &&
		run("systemctl", "--user", "enable", `${name}.path`, `${name}.service`) &&
		run("systemctl", "--user", "start", `${name}.path`)) return true;
	removeUnits();
	return false;
}

export function disableWatch() {
	if (!existsSync(config)) return;
	rmSync(config);
	if (windows) rmSync(startup, { force: true });
	else if (mac) {
		run("launchctl", "bootout", domain, plist);
		rmSync(plist, { force: true });
	} else {
		removeUnits();
		rmSync(desktop, { force: true });
	}
}

export function enableWatch(work: string, cli: string, native: boolean) {
	const pkg = process.env.OMP_PKG && path.resolve(process.env.OMP_PKG);
	const entry = pkg || Bun.which("omp") || cli;
	const bundle = native ? undefined : path.resolve(cli);
	const args = [process.execPath, path.join(work, "tools/watch.ts")];
	const env = {
		PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH,
		OMP_PKG: pkg, OMP_ZH_KEEP_SIDECARS: process.env.OMP_ZH_KEEP_SIDECARS,
		OMP_ZH_NO_NATIVE: process.env.OMP_ZH_NO_NATIVE, OMP_ZH_BACKUP: process.env.OMP_ZH_BACKUP,
	};
	const data = JSON.stringify({ work, entry, cli: bundle, env, generation: crypto.randomUUID() });
	write(config, data);
	if (windows) {
		const line = args.map(arg => `""${arg}""`).join(" ");
		mkdirSync(path.dirname(startup), { recursive: true });
		writeFileSync(startup, `\uFEFFCreateObject("WScript.Shell").Run "${line}", 0, False\r\n`, "utf16le");
	} else if (mac) {
		const strings = args.map(arg => `<string>${arg.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</string>`);
		write(plist, `<plist version="1.0"><dict><key>Label</key><string>org.omp-zh.watch</string><key>ProgramArguments</key><array>${strings.join("")}</array><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict></dict></plist>`);
		run("launchctl", "bootout", domain, plist);
		if (run("launchctl", "bootstrap", domain, plist)) return;
	} else {
		const line = args.map(arg => JSON.stringify(arg.replaceAll("%", "%%"))).join(" ");
		if (installUnits(line, entry, bundle)) {
			rmSync(desktop, { force: true });
			return;
		}
		write(desktop, `[Desktop Entry]\nType=Application\nName=OMP Chinese patch watcher\nExec=${line}\nTerminal=false\n`);
	}
	const child = spawn(args[0], args.slice(1), { detached: true, windowsHide: true, stdio: "ignore" });
	child.on("error", console.warn);
	child.unref();
}

function listen(once: boolean) {
	const data = readFileSync(config, "utf8");
	const { work, entry, cli, env } = JSON.parse(data);
	const current = () => {
		try { return readFileSync(config, "utf8") === data; }
		catch { return false; }
	};
	let active: ReturnType<typeof spawn> | undefined;
	const watchers: FSWatcher[] = [];
	let timer: ReturnType<typeof setTimeout>;
	let running = false;
	let last = "";
	let failures = 0;
	// Official omp binaries can land before the matching npm package by up to
	// many minutes. Retry with backoff instead of giving up after 12s (older
	// behavior left the UI English until the next unrelated omp file change).
	const RETRY_MS = [5000, 15000, 30000, 60000, 120000, 300000, 600000];
	function schedule(delay = 1200) {
		clearTimeout(timer);
		timer = setTimeout(check, delay);
	}
	// Watch parent directories as package managers replace files and entire trees by rename.
	function bind() {
		for (const watcher of watchers.splice(0)) watcher.close();
		const files = new Set<string>([entry]);
		if (cli) files.add(cli);
		for (const file of files) {
			if (existsSync(file)) files.add(realpathSync(file));
		}
		const signature = [...files].map(file => {
			const stat = statSync(file, { throwIfNoEntry: false });
			return `${file}:${stat?.ino}:${stat?.size}:${stat?.mtimeMs}`;
		}).join("|");
		if (once) return signature;
		const parents = new Map<string, Set<string>>();
		for (let file of files) {
			while (path.dirname(file) !== file && file !== home) {
				const dir = path.dirname(file);
				if (!parents.has(dir)) parents.set(dir, new Set());
				parents.get(dir)!.add(path.basename(file).toLowerCase());
				file = dir;
			}
		}
		for (const [dir, names] of parents) {
			if (!existsSync(dir)) continue;
			try {
				const watcher = watch(dir, (_, file) => {
					if (!file || names.has(file.toLowerCase())) schedule();
				});
				watcher.on("error", () => schedule());
				watchers.push(watcher);
			} catch (error) {
				if (dir === path.dirname(entry)) throw error;
			}
		}
		return signature;
	}
	async function check() {
		if (!current()) process.exit(0);
		if (running) return;
		running = true;
		try {
			const before = bind();
			if (before === last || !existsSync(entry)) return;
			const output = openSync(log, "w");
			const proc = spawn(process.execPath, [path.join(work, "patch.ts"), "setup"], {
				cwd: work, env: { ...process.env, ...env, OMP_ZH_WATCH: "0" },
				stdio: ["ignore", output, output], windowsHide: true,
			});
			active = proc;
			closeSync(output);
			const status = await new Promise((resolve, reject) => {
				proc.once("error", reject);
				proc.once("exit", resolve);
			});
			if (status !== 0) throw new Error(`setup exit ${status}`);
			last = before;
			failures = 0;
			const after = bind();
			if (after === before) return;
			// A successful in-place patch replaces cli.js itself. Only absorb that
			// event if the installed bytes still match the verified manifest.
			if (cli && existsSync(cli) && existsSync(entry)) {
				const manifest = await Bun.file(path.join(work, "manifest.json")).json();
				const hash = new Bun.CryptoHasher("sha256").update(await Bun.file(cli).bytes()).digest("hex");
				const target = realpathSync(entry);
				if ((target === entry || target === realpathSync(cli)) && hash === manifest.bundleAfter.sha256) last = after;
			}
			if (last !== after) schedule();
		} catch (error) {
			appendFileSync(log, `\n${new Date().toISOString()} ${error}\n`);
			failures++;
			let output = "";
			try { output = readFileSync(log, "utf8"); } catch { /* log not readable */ }
			// Only retry errors that a later npm publish / network recovery can
			// fix. Permanent failures (verification, parse, code) must not turn
			// the watcher into a polling loop: stay event-driven and wait for the
			// next omp file change.
			const transient = /No version matching|failed to fetch|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EACCES|Failed to connect|proxy/i.test(output);
			if (transient && failures <= RETRY_MS.length) {
				const retry = RETRY_MS[failures - 1];
				appendFileSync(log, `\n${new Date().toISOString()} retry ${failures}/${RETRY_MS.length} in ${retry / 1000}s\n`);
				schedule(retry);
			} else {
				appendFileSync(log, `\n${new Date().toISOString()} ${transient ? "retry limit reached" : "non-transient failure"}; waiting for next omp change\n`);
				failures = 0;
				if (once) process.exitCode = 1;
			}
		} finally {
			active = undefined;
			running = false;
		}
	}
	if (once) {
		schedule();
		return;
	}
	watch(root, (_, file) => {
		if ((!file || file === "config.json") && !current()) {
			active?.kill();
			process.exit(0);
		}
	});
	bind();
	schedule();
}

if (import.meta.main) listen(process.argv[2] === "--once");
