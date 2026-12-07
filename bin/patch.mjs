#!/usr/bin/env node
/**
 * deepai-code-ja-patch — unofficial Japanese UI patch for DeepAI Code desktop.
 *
 * Commands:
 *   patch.mjs apply    Detect install -> check version -> build patched archive
 *                      from YOUR installed server.asar -> boot-probe it -> back up
 *                      -> swap. Refuses to touch a running app.
 *   patch.mjs restore  Restore the newest backup for the current install.
 *   patch.mjs build    Build a patched archive to --out without applying.
 *   patch.mjs status   Show install path / version / patch state.
 *
 * Reads the installed app read-only until the final (verified) swap.
 * Nothing is redistributed; the patch is built from the user's own install.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const BLOCK = 4_194_304;
const args = process.argv.slice(2);
const command = args[0] ?? 'status';
const flag = (name) => {
	const i = args.indexOf(name);
	if (i === -1) return undefined;
	const v = args[i + 1];
	return v && !v.startsWith('--') ? v : true;
};
const log = (o) => console.log(typeof o === 'string' ? o : JSON.stringify(o, null, 2));
const die = (msg) => { console.error('ERROR: ' + msg); process.exit(1); };

// ---------------------------------------------------------------- install detection
function findResources() {
	const override = flag('--resources');
	if (override) return path.resolve(override);
	const home = os.homedir();
	const candidates = process.platform === 'win32' ? [
		path.join(home, 'AppData', 'Local', 'Programs', 'deepai-code-desktop', 'resources'),
		path.join('C:', 'Program Files', 'DeepAI Code', 'resources'),
	] : process.platform === 'linux' ? [
		'/opt/DeepAI Code/resources',
		'/opt/deepai-code/resources',
		'/opt/DeepAICode/resources',
		'/usr/lib/deepai-code/resources',
	] : [
		'/Applications/DeepAI Code.app/Contents/Resources',
		path.join(home, 'Applications', 'DeepAI Code.app', 'Contents', 'Resources'),
	];
	for (const c of candidates) if (fs.existsSync(path.join(c, 'server.asar')) || fs.existsSync(path.join(c, 'app.asar'))) return c;
	die(`DeepAI Code install not found. Pass --resources "C:\\...\\resources" to point at it manually.`);
}

function readHeader(asarPath) {
	const fd = fs.openSync(asarPath, 'r');
	const pre = Buffer.alloc(16);
	fs.readSync(fd, pre, 0, 16, 0);
	const headerSize = pre.readUInt32LE(4);
	const jsonSize = pre.readUInt32LE(12);
	if (jsonSize <= 0 || jsonSize > 20_000_000) die(`Invalid asar header: ${asarPath}`);
	const json = Buffer.alloc(jsonSize);
	fs.readSync(fd, json, 0, jsonSize, 16);
	return { fd, headerSize, dataStart: 8 + headerSize, header: JSON.parse(json.toString('utf8')) };
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const fileIntegrity = (buf) => {
	const blocks = [];
	for (let o = 0; o < buf.length; o += BLOCK) blocks.push(sha256(buf.subarray(o, o + BLOCK)));
	return { algorithm: 'SHA256', hash: sha256(buf), blockSize: BLOCK, blocks };
};

/**
 * Detect whether the installed archive is already patched by this tool:
 * the keybinding code patch injects a `var KB_JA=` marker into one client
 * bundle. Scans client entries for that marker.
 */
function detectPatched(serverAsar) {
	const MARKER = 'var KB_JA=';
	const { fd, dataStart, header } = readHeader(serverAsar);
	let found = false;
	const walk = (tree, base = '') => {
		for (const [name, e] of Object.entries(tree.files ?? {})) {
			if (found) return;
			const p = base ? `${base}/${name}` : name;
			if (e.files) { walk(e, p); continue; }
			if (!p.startsWith('apps/server/dist/client/') || e.unpacked || e.link || !p.endsWith('.js')) continue;
			let at = dataStart + Number(e.offset);
			let remaining = Number(e.size);
			let tail = Buffer.alloc(0);
			const buf = Buffer.alloc(8 << 20);
			while (remaining > 0) {
				const n = fs.readSync(fd, buf, 0, Math.min(buf.length, remaining), at);
				if (n === 0) break;
				const data = Buffer.concat([tail, buf.subarray(0, n)]);
				if (data.includes(MARKER)) { found = true; return; }
				tail = data.subarray(data.length - 16);
				at += n;
				remaining -= n;
			}
		}
	};
	walk(header);
	fs.closeSync(fd);
	return found;
}

function installedVersion(appAsar) {
	const { fd, dataStart, header } = readHeader(appAsar);
	const entry = header.files?.['package.json'];
	if (!entry) die('package.json not found in app.asar');
	const buf = Buffer.alloc(entry.size);
	fs.readSync(fd, buf, 0, entry.size, dataStart + Number(entry.offset));
	fs.closeSync(fd);
	return JSON.parse(buf.toString('utf8')).version ?? 'unknown';
}

// ---------------------------------------------------------------- dictionary loading
function loadDictionaries() {
	const dir = path.join(ROOT, 'dictionaries');
	const dict = {};
	const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort();
	for (const f of files) Object.assign(dict, JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
	delete dict.__meta;
	const rules = Object.entries(dict).map(([en, ja]) => {
		if (typeof en !== 'string' || /[\\`]/.test(en)) throw new Error(`Unsafe key: ${en}`);
		if (typeof ja !== 'string' || /`|\$\{/.test(ja)) throw new Error(`Unsafe value for: ${en}`);
		const escaped = en.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		return { en, ja, regex: new RegExp('`' + escaped + '`', 'g'), hits: 0 };
	});
	return { rules, files };
}

function loadCodePatches() {
	const p = path.join(ROOT, 'code-patches.json');
	if (!fs.existsSync(p)) return [];
	return JSON.parse(fs.readFileSync(p, 'utf8'));
}

// ---------------------------------------------------------------- build
function buildPatchedArchive(srcAsar, outPath, { quiet = false } = {}) {
	const { rules } = loadDictionaries();
	const CLIENT_PREFIX = 'apps/server/dist/client/';

	// 1. read client assets from the source archive, apply the dictionary
	const { fd: srcFd, dataStart, header } = readHeader(srcAsar);
	const patched = new Map(); // archive path -> Buffer
	let filesScanned = 0, filesChanged = 0;
	const walkClient = (tree, base = '') => {
		for (const [name, entry] of Object.entries(tree.files ?? {})) {
			const p = base ? `${base}/${name}` : name;
			if (entry.files) { walkClient(entry, p); continue; }
			if (!p.startsWith(CLIENT_PREFIX) || entry.unpacked || entry.link) continue;
			if (!/\.(js|html)$/.test(name)) continue;
			filesScanned++;
			const buf = Buffer.alloc(entry.size);
			fs.readSync(srcFd, buf, 0, entry.size, dataStart + Number(entry.offset));
			let text = buf.toString('utf8');
			const original = text;
			for (const rule of rules) text = text.replace(rule.regex, () => { rule.hits++; return '`' + rule.ja + '`'; });
			if (text !== original) filesChanged++;
			patched.set(p, Buffer.from(text, 'utf8'));
		}
	};
	walkClient(header);

	// 2. code patches (surgical, version-pinned)
	const codePatches = loadCodePatches();
	const patchLog = [];
	if (codePatches.length > 0) {
		const kbPath = path.join(ROOT, 'dictionaries', '_keybinding-titles.json');
		const kbJson = JSON.stringify(JSON.parse(fs.readFileSync(kbPath, 'utf8')));
		for (const cp of codePatches) {
			const buf = patched.get(cp.file);
			if (!buf) die(`code patch target not found: ${cp.file}`);
			const text = buf.toString('utf8');
			const occurrences = text.split(cp.find).length - 1;
			if (occurrences === 0) die(`code patch find-text not found in ${cp.file} — the installed app version likely changed. Update dictionaries/code patches for the new version.`);
			const replacement = cp.replace.replaceAll('{{KB_JA}}', kbJson);
			patchLog.push({ file: path.basename(cp.file), occurrences });
			patched.set(cp.file, Buffer.from(text.replaceAll(cp.find, replacement), 'utf8'));
		}
	}

	// 3. repack: assign offsets in original tree order, stream-copy untouched payloads
	const tasks = [];
	let cursor = 0;
	const plan = (tree, base = '') => {
		for (const [name, entry] of Object.entries(tree.files ?? {})) {
			const p = base ? `${base}/${name}` : name;
			if (entry.files) { plan(entry, p); continue; }
			if (entry.unpacked || entry.link) { tasks.push({ entry, unpacked: true }); continue; }
			const oldSize = Number(entry.size);
			const oldOffset = dataStart + Number(entry.offset);
			const isPatched = patched.has(p);
			const size = isPatched ? patched.get(p).length : oldSize;
			entry.offset = String(cursor);
			entry.size = size;
			entry.integrity = isPatched ? fileIntegrity(patched.get(p)) : entry.integrity;
			tasks.push({ entry, unpacked: false, size, write: isPatched ? { kind: 'buffer', buf: patched.get(p) } : { kind: 'copy', from: oldOffset, length: oldSize }, archivePath: p });
			cursor += size;
		}
	};
	plan(header);

	fs.mkdirSync(path.dirname(outPath), { recursive: true });
	const out = fs.openSync(outPath, 'w');
	const newHeaderJson = Buffer.from(JSON.stringify(header), 'utf8');
	const pad = (4 - ((16 + newHeaderJson.length) % 4)) % 4;
	const picklePayloadSize = 4 + newHeaderJson.length + pad;
	const headerSize = 4 + picklePayloadSize;
	const pre = Buffer.alloc(16);
	pre.writeUInt32LE(4, 0);
	pre.writeUInt32LE(headerSize, 4);
	pre.writeUInt32LE(picklePayloadSize, 8);
	pre.writeUInt32LE(newHeaderJson.length, 12);
	fs.writeSync(out, pre);
	fs.writeSync(out, newHeaderJson);
	if (pad) fs.writeSync(out, Buffer.alloc(pad));
	const chunk = Buffer.alloc(8 << 20);
	let written = 0;
	for (const task of tasks) {
		if (task.unpacked) continue;
		if (task.write.kind === 'buffer') {
			fs.writeSync(out, task.write.buf);
			written += task.write.buf.length;
		} else {
			let remaining = task.write.length, at = task.write.from;
			while (remaining > 0) {
				const n = fs.readSync(srcFd, chunk, 0, Math.min(chunk.length, remaining), at);
				if (n === 0) throw new Error(`unexpected EOF copying ${task.archivePath}`);
				fs.writeSync(out, chunk, 0, n);
				at += n; remaining -= n; written += n;
			}
		}
	}
	fs.closeSync(out);
	fs.closeSync(srcFd);
	if (written !== cursor) die(`payload size mismatch: wrote ${written}, planned ${cursor}`);

	// 4. verify: re-read every stored entry and hash it
	const v = readHeader(outPath);
	let verified = 0, hashFailures = 0;
	const verify = (tree, base = '') => {
		for (const [name, entry] of Object.entries(tree.files ?? {})) {
			const p = base ? `${base}/${name}` : name;
			if (entry.files) { verify(entry, p); continue; }
			if (entry.unpacked || entry.link) continue;
			const size = Number(entry.size);
			const buf = Buffer.alloc(size);
			fs.readSync(v.fd, buf, 0, size, v.dataStart + Number(entry.offset));
			if (sha256(buf) !== entry.integrity.hash) hashFailures++;
			verified++;
		}
	};
	verify(v.header);
	fs.closeSync(v.fd);
	if (hashFailures > 0) die(`verification failed: ${hashFailures} entries hash-mismatch`);
	const unmatched = rules.filter((r) => r.hits === 0).map((r) => r.en);
	const summary = {
		rules: rules.length,
		matchedRules: rules.length - unmatched.length,
		replacementsApplied: rules.reduce((n, r) => n + r.hits, 0),
		filesScanned, filesChanged,
		codePatches: patchLog,
		verifiedEntries: verified,
		outPath,
		unmatchedKeys: unmatched,
	};
	if (!quiet) log(summary);
	return summary;
}

// ---------------------------------------------------------------- boot probe
const BENIGN = [/PrimaryEnvironmentRequestError/i, /HTTP 5\d\d/, /net::ERR/, /Failed to fetch/i];
async function bootProbe(asarPath, { timeoutMs = 20_000 } = {}) {
	// find a browser
	const candidates = process.platform === 'win32' ? [
		'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
		'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
		'C:/Program Files/Google/Chrome/Application/chrome.exe',
		'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
	] : [
		'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
		'/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
		'/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium',
		'/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/snap/bin/chromium',
	];
	const browser = candidates.find((p) => fs.existsSync(p));
	if (!browser) return { skipped: true, reason: 'no Edge/Chrome found for the boot probe; install one or pass --skip-probe' };

	// fast archive index
	const { fd, dataStart, header } = readHeader(asarPath);
	const index = new Map();
	const walk = (tree, base = '') => {
		for (const [name, e] of Object.entries(tree.files ?? {})) {
			const p = base ? `${base}/${name}` : name;
			if (e.files) { walk(e, p); continue; }
			if (e.unpacked || e.link) continue;
			index.set(p, { offset: dataStart + Number(e.offset), size: Number(e.size) });
		}
	};
	walk(header);

	const MIME = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.webmanifest': 'application/manifest+json' };
	const server = http.createServer((req, res) => {
		let p = decodeURIComponent((req.url ?? '/').split('?')[0]);
		if (p.endsWith('/')) p += 'index.html';
		const rel = 'apps/server/dist/client/' + p.replace(/^\//, '');
		const hit = index.get(rel) ?? index.get('apps/server/dist/client/index.html');
		const servedName = hit === index.get(rel) ? rel : 'apps/server/dist/client/index.html';
		const buf = Buffer.alloc(hit.size);
		fs.readSync(fd, buf, 0, hit.size, hit.offset);
		res.writeHead(200, { 'content-type': MIME[path.extname(servedName).toLowerCase()] ?? 'application/octet-stream' });
		res.end(buf);
	});
	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	const url = `http://127.0.0.1:${server.address().port}/chat`;

	const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ja-patch-profile-'));
	// Edge/Chrome 158+ no longer prints "DevTools listening on" to stderr; pick a
	// free port ourselves and poll the CDP HTTP endpoint (stderr fallback kept).
	const cdpPort = await new Promise((resolve) => {
		const srv = net.createServer();
		srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
	});
	const proc = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profileDir}`, url], { stdio: ['ignore', 'pipe', 'pipe'] });
	let wsUrl = null;
	proc.stderr.on('data', (d) => { const m = String(d).match(/DevTools listening on (ws:\/\/\S+)/); if (m) wsUrl = m[1]; });
	for (let i = 0; i < 150 && !wsUrl; i++) {
		await new Promise((r) => setTimeout(r, 100));
		try { const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`); if (r.ok) wsUrl = `ws://127.0.0.1:${cdpPort}`; } catch {}
	}
	if (!wsUrl) { proc.kill(); server.close(); return { skipped: true, reason: 'browser DevTools endpoint did not open' }; }
	const httpBase = wsUrl.replace('ws://', 'http://').split('/devtools')[0];
	const page = (await (await fetch(httpBase + '/json/list')).json()).find((t) => t.type === 'page');
	const ws = new WebSocket(page.webSocketDebuggerUrl);
	const events = [];
	ws.onmessage = (ev) => {
		const msg = JSON.parse(ev.data);
		if (msg.method === 'Runtime.exceptionThrown') events.push({ kind: 'exception', text: String(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text).slice(0, 300) });
		else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') events.push({ kind: 'console', text: msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 300) });
	};
	await new Promise((r) => { ws.onopen = r; });
	let mid = 0;
	const send = (method, params = {}) => new Promise((resolve) => { const i = ++mid; const h = (e) => { const m = JSON.parse(e.data); if (m.id === i) { ws.removeEventListener('message', h); resolve(m); } }; ws.addEventListener('message', h); ws.send(JSON.stringify({ id: i, method, params })); });
	await send('Runtime.enable');
	await send('Page.enable');
	// 複数ルートを順に読み込んで例外を検査する (/chat 以外のルートでのみ壊れるパッチがあった)
	let rootChildren = -1;
	const settingsUrl = new URL(url).origin + '/settings/keybindings';
	for (const route of [url, settingsUrl]) {
		await send('Page.navigate', { url: route });
		await new Promise((r) => setTimeout(r, timeoutMs));
		const n = (await send('Runtime.evaluate', { expression: "document.getElementById('root')?.children.length ?? -1" }))?.result?.result?.value;
		if (rootChildren === -1) rootChildren = n;
	}
	ws.close(); proc.kill(); server.close(); fs.closeSync(fd);
	rmRf(profileDir);
	const real = events.filter((e) => !BENIGN.some((re) => re.test(e.text)));
	return { skipped: false, rootChildren, exceptionCount: real.length, exceptions: real.slice(0, 10), benignCount: events.length - real.length };
}
function rmRf(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }

// ---------------------------------------------------------------- commands
async function cmdApply() {
	const resources = findResources();
	const asarName = pickMainAsar(resources);
	const serverAsar = path.join(resources, asarName);
	const appAsar = path.join(resources, 'app.asar');
	const version = fs.existsSync(appAsar) ? installedVersion(appAsar) : 'unknown';
	const versions = JSON.parse(fs.readFileSync(path.join(ROOT, 'versions.json'), 'utf8'));
	if (!versions.supported[version] && flag('--force') === undefined) {
		die(`Installed version ${version} is not in the supported list (${Object.keys(versions.supported).join(', ')}). The dictionary may not match. Use --force to proceed anyway.`);
	}
	await assertNotRunning();

	// Re-apply handoff: if the installed archive is already patched, restore
	// the newest backup first so `apply` is idempotent (no manual restore).
	if (detectPatched(serverAsar)) {
		const backupDir = path.join(resources, 'ja-patch-backups');
		const all = fs.existsSync(backupDir) ? fs.readdirSync(backupDir).filter((f) => f.endsWith('.asar')).sort() : [];
		const sameVersion = all.filter((f) => f.startsWith(`server-${version}-`));
		const pick = sameVersion.length > 0 ? sameVersion[sameVersion.length - 1] : all[all.length - 1];
		if (!pick) die('The installed server.asar is already patched, but no backup exists under ja-patch-backups. Restore from your own backup (the one you saved before first applying), or reinstall the app, then re-run apply.');
		log(`[i/5] installed archive is already patched — auto-restoring newest backup ${pick} ...`);
		fs.copyFileSync(path.join(backupDir, pick), serverAsar);
	}

	const fuse = checkAsarIntegrityFuse(resources);
	if (fuse.checked && fuse.sentinelFound && fuse.asarIntegrityEnabled) {
		if (process.platform === 'linux') log({ warning: 'asar integrity fuse is ENABLED in this build. Linux ignores it today, but verify the app starts after applying (patch.mjs restore if not).' });
		else die('This build enforces asar integrity validation — a patched server.asar would refuse to load. Patching is not supported for this build.');
	}

	const outPath = path.join(os.tmpdir(), `ja-patch-${version}-${Date.now()}.asar`);
	log(`[1/5] building patched archive from ${serverAsar} ...`);
	const summary = buildPatchedArchive(serverAsar, outPath);
	log(`[2/5] boot-probe (headless browser smoke test) ...`);
	if (flag('--skip-probe') === undefined) {
		const probe = await bootProbe(outPath);
		if (probe.skipped) { log({ probe: 'skipped', reason: probe.reason }); if (flag('--force') === undefined) die('Boot probe unavailable. Re-run with --skip-probe to apply without it.'); }
		else if (probe.rootChildren !== 1 || probe.exceptionCount > 0) {
			log({ probe: 'FAILED', ...probe });
			die('Boot probe detected startup errors. NOTHING was changed. Report the output above at the project repository.');
		} else log({ probe: 'OK', rootChildren: probe.rootChildren, benignErrors: probe.benignCount });
	} else log({ probe: 'skipped by --skip-probe' });

	const backupDir = path.join(resources, 'ja-patch-backups');
	fs.mkdirSync(backupDir, { recursive: true });
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const backupPath = path.join(backupDir, `server-${version}-${stamp}.asar`);
	log(`[3/5] backing up to ${backupPath} ...`);
	fs.copyFileSync(serverAsar, backupPath);

	log(`[4/5] swapping in the patched archive ...`);
	fs.copyFileSync(outPath, serverAsar);
	const actual = sha256(fs.readFileSync(serverAsar));
	const expected = sha256(fs.readFileSync(outPath));
	if (actual !== expected) {
		fs.copyFileSync(backupPath, serverAsar);
		die('hash mismatch after swap — restored the backup. Try again.');
	}
	fs.rmSync(outPath, { force: true });
	log(`[5/5] done. Launch DeepAI Code and enjoy the Japanese UI.`);
	log({ installedVersion: version, replacements: summary.replacementsApplied, backup: backupPath, restoreHint: 'patch.mjs restore' });
	if (summary.unmatchedKeys.length > 0) log(`NOTE: ${summary.unmatchedKeys.length} dictionary keys did not match this build's text (listed above). The rest was applied.`);
}

function cmdRestore() {
	const resources = findResources();
	const asarName = pickMainAsar(resources);
	const serverAsar = path.join(resources, asarName);
	const backupDir = path.join(resources, 'ja-patch-backups');
	if (!fs.existsSync(backupDir)) die('No backups directory found — nothing to restore.');
	const backups = fs.readdirSync(backupDir).filter((f) => f.endsWith('.asar')).sort();
	if (backups.length === 0) die('No backups found.');
	const latest = path.join(backupDir, backups[backups.length - 1]);
	fs.copyFileSync(latest, serverAsar);
	log(`Restored ${backups[backups.length - 1]} -> ${asarName}`);
}

async function cmdBuild() {
	const resources = findResources();
	const src = flag('--asar') ?? path.join(resources, pickMainAsar(resources));
	const out = flag('--out') ?? path.join(process.cwd(), `server-patched-${Date.now()}.asar`);
	const summary = buildPatchedArchive(path.resolve(src), path.resolve(out));
	if (flag('--skip-probe') === undefined) log(await bootProbe(path.resolve(out)));
	log(summary);
}

async function cmdProbe() {
	const src = flag('--asar');
	if (!src) die('probe requires --asar <path> to a built (patched) archive.');
	const result = await bootProbe(path.resolve(src));
	log(result);
	if (result.skipped) process.exitCode = 2;
	else if (result.rootChildren !== 1 || result.exceptionCount > 0) process.exitCode = 1;
}

function cmdStatus() {
	const resources = findResources();
	const asarName = pickMainAsar(resources);
	const serverAsar = path.join(resources, asarName);
	const appAsar = path.join(resources, 'app.asar');
	const version = fs.existsSync(appAsar) ? installedVersion(appAsar) : 'unknown';
	const versions = JSON.parse(fs.readFileSync(path.join(ROOT, 'versions.json'), 'utf8'));
	log({
		resources,
		version,
		supported: Boolean(versions.supported[version]),
		patched: fs.existsSync(path.join(resources, 'ja-patch-backups')),
		serverAsarSize: fs.statSync(serverAsar).size,
	});
}

async function assertNotRunning() {
	try {
		const { execFileSync } = await import('node:child_process');
		if (process.platform === 'win32') {
			const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq DeepAI Code.exe'], { encoding: 'utf8' });
			if (out.includes('DeepAI Code.exe')) die('DeepAI Code is running. Close it completely (including the tray), then re-run.');
		} else {
			let out = '';
			try { out = execFileSync('pgrep', ['-f', 'DeepAI Code'], { encoding: 'utf8' }); } catch {}
			if (!out.trim()) { try { out = execFileSync('pgrep', ['-f', 'deepai-code'], { encoding: 'utf8' }); } catch {} }
			if (out.trim()) die('DeepAI Code is running. Close it completely, then re-run.');
		}
	} catch { /* process not found -> fine */ }
}

/**
 * Check the Electron fuse wire in the main executable: if asar integrity
 * validation is ENABLED, a patched server.asar will refuse to load.
 * (Enforcement is macOS/Windows; Linux currently ignores it, so we only warn there.)
 */
function checkAsarIntegrityFuse(resources) {
	const root = path.dirname(resources);
	let exe = null;
	try {
		exe = fs.readdirSync(root)
			.map((f) => path.join(root, f))
			.filter((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } })
			.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0] ?? null;
	} catch { return { checked: false, reason: 'cannot list install root' };
	}
	if (!exe) return { checked: false, reason: 'no files in install root' };
	const buf = fs.readFileSync(exe);
	const at = buf.indexOf(Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZz'));
	if (at === -1) return { checked: true, sentinelFound: false, exe };
	const bytes = [...buf.subarray(at + 27, at + 27 + 8)];
	const asarIntegrityEnabled = bytes[4] === 1;
	return { checked: true, sentinelFound: true, asarIntegrityEnabled, exe };
}

// Windows/Mac は server.asar、Linux .deb は全コードが app.asar に収められている
function pickMainAsar(resources) {
	if (fs.existsSync(path.join(resources, 'server.asar'))) return 'server.asar';
	if (fs.existsSync(path.join(resources, 'app.asar'))) return 'app.asar';
	return 'server.asar';
}

const commands = { apply: cmdApply, restore: cmdRestore, build: cmdBuild, probe: cmdProbe, status: cmdStatus };
if (!commands[command]) die(`Unknown command "${command}". Use: ${Object.keys(commands).join(' | ')}`);
await commands[command]();
