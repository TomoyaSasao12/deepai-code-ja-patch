#!/usr/bin/env node
/**
 * check-tag-collisions — find dictionary keys that collide with internal Effect tags.
 *
 * The app serializes Effect values as {_tag:"..."}; those tag strings appear in the
 * client bundle as backtick literals (e.g. `None`, `Some`, `Loading`). Translating such
 * keys breaks client/server RPC schema validation (observed: "Could not scan the
 * server environment" caused by `None` -> `なし` in 0.3.56).
 *
 * Usage:  node tools/check-tag-collisions.mjs [--assets <dir>]
 * Exits non-zero if any dictionary key collides.
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = (name) => {
	const i = args.indexOf(name);
	return i === -1 ? undefined : args[i + 1];
};
const assets = path.resolve(flag('--assets') ?? path.join(ROOT, '..', 'ui-extract', 'client', 'assets'));

const tagUses = new Set();
for (const f of fs.readdirSync(assets).filter((x) => x.endsWith('.js'))) {
	const t = fs.readFileSync(path.join(assets, f), 'utf8');
	for (const m of t.matchAll(/_tag[=:]?[`'"]([\w]+)/g)) tagUses.add(m[1]);
	for (const m of t.matchAll(/U\(\)\(`([\w]+)`/g)) tagUses.add(m[1]);
}

// Literals that look like UI words but are SDK/library-internal values.
// Translating these breaks code that compares or assigns them (all observed):
// - Error     : Sentry exception type name and `e.type !== `Error`` check
//               (0.3.59: renderer crash loop after opening the browser pane)
// - Group/Terminal/Time/Remove/Default: regex parser node types (type === `Group`)
// - Text      : legacy clipboard MIME `setData(`Text`, ...)`
// - Delete    : keyboard key comparison `e.key === `Delete``
// - Settled   : internal action name `PM({action:`Settled`})`
// - Process   : mermaid `semanticName:`Process``
// - Component : React displayName fallback identifier
const KNOWN_INTERNAL_LITERALS = new Set([
	'Error', 'Group', 'Terminal', 'Time', 'Remove', 'Default', 'Text',
	'Delete', 'Settled', 'Process', 'Component',
]);
for (const k of KNOWN_INTERNAL_LITERALS) tagUses.add(k);

const dictDir = path.join(ROOT, 'dictionaries');
const dict = {};
for (const f of fs.readdirSync(dictDir).filter((x) => x.endsWith('.json') && !x.startsWith('_'))) {
	Object.assign(dict, JSON.parse(fs.readFileSync(path.join(dictDir, f), 'utf8')));
}
delete dict.__meta;

const hits = [...tagUses].filter((t) => dict[t]);
if (hits.length === 0) {
	console.log('OK: no dictionary keys collide with internal tags.');
} else {
	console.error('DANGEROUS KEYS (remove from dictionaries):');
	for (const h of hits) console.error(`  ${h} -> ${dict[h]}`);
	process.exitCode = 1;
}
