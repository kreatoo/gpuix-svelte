/**
 * The cascade: every stylesheet the app loaded, indexed by each rule's rightmost compound, and what an element's
 * matching rules are, in the order CSS applies them. The renderer owns the tree and calls in; nothing here emits.
 */

import { collect_deps, matches, type Complex, type MatchEnv, type MatchNode } from './selector.ts';
import type { ClassRule, SheetRule, StyleRule } from './types.ts';

/** A rule as the index holds it: where it sits in the cascade, past its specificity. */
export interface Entry {
	rule: SheetRule;
	/** Global sheets in the order they first loaded, then components' sheets, then the rule's place in its sheet. */
	order: number;
}

interface Sheet {
	seq: number;
	global: boolean;
	rules: SheetRule[];
}

/** What matched an element, each list weakest first. */
export interface Matched {
	rules: StyleRule[];
	important: StyleRule[];
	before: Entry[];
	after: Entry[];
}

export const NO_MATCH: Matched = Object.freeze({ rules: [], important: [], before: [], after: [] }) as unknown as Matched;

/** A dependency's rule keys, by the path from the element that changed to the ones it can restyle. */
export type DepPaths = Map<string, Set<string>>;

export interface Index {
	ids: Map<string, Entry[]>;
	classes: Map<string, Entry[]>;
	tags: Map<string, Entry[]>;
	any: Entry[];
	/** What `:root` and `html` rules style: the window's root element, under its own rules. */
	html: Entry[];
	/** dependency key -> path -> the index keys of the rules that depend on it there. */
	deps: Map<string, DepPaths>;
	/** Some rule tests focus. */
	focus: boolean;
	/** Some rule styles a pseudo-element. */
	pseudo_elements: boolean;
}

const sheets = new Map<string, Sheet>();
let next_seq = 0;
let index: Index | null = null;

/** Bumped whenever a sheet is defined, so the renderer knows to restyle what is live. */
let version = 0;
export const sheets_version = () => version;

const SHIFT = 2 ** 20;

/** A rule written the way components compiled before selectors: classes and at most one tag. */
function from_class_rule(rule: ClassRule | SheetRule): SheetRule {
	if ('sel' in rule && rule.sel) return rule;
	const { classes, tag, ...rest } = rule as ClassRule;
	const sel: Complex = { s: [{ ...(tag !== null && { t: tag }), ...(classes.length > 0 && { c: classes }) }], j: [] };
	return {
		...rest,
		sel,
		spec: classes.length * 1e3 + (tag === null ? 0 : 1),
		key: classes.length > 0 ? `.${classes.find((c) => !c.startsWith('svelte-')) ?? classes[0]}` : (tag ?? '*')
	} as SheetRule;
}

/** The index keys of the rules sheets added or dropped since the renderer last asked: what it has to restyle. */
let changed_keys = new Set<string>();

/** What `sheets_version()` moving past the renderer's covers, emptied for the next change. */
export function take_changed_keys(): ReadonlySet<string> {
	const keys = changed_keys;
	changed_keys = new Set();
	return keys;
}

/** A sheet keeps its place in the cascade when it is defined again, as a hot reload does. */
export function define_sheet(id: string, rules: Array<ClassRule | SheetRule>, global: boolean) {
	const existing = sheets.get(id);
	const compiled = rules.map(from_class_rule);
	// A sheet defined again (a reload) restyles what its old rules matched and what its new ones do, and nothing else.
	for (const rule of existing?.rules ?? []) changed_keys.add(rule.key);
	for (const rule of compiled) changed_keys.add(rule.key);
	sheets.set(id, { seq: existing?.seq ?? next_seq++, global, rules: compiled });
	index = null;
	version++;
}

export function forget_sheet(id: string) {
	const existing = sheets.get(id);
	if (!existing) return;
	for (const rule of existing.rules) changed_keys.add(rule.key);
	sheets.delete(id);
	index = null;
	version++;
}

function push(map: Map<string, Entry[]>, key: string, entry: Entry) {
	const list = map.get(key);
	if (list) list.push(entry);
	else map.set(key, [entry]);
}

export function get_index(): Index {
	if (index) return index;
	const built: Index = { ids: new Map(), classes: new Map(), tags: new Map(), any: [], html: [], deps: new Map(), focus: false, pseudo_elements: false };
	for (const sheet of sheets.values()) {
		const base = (sheet.global ? 0 : 2 ** 30) + sheet.seq * SHIFT;
		sheet.rules.forEach((rule, i) => {
			const entry: Entry = { rule, order: base + i };
			const key = rule.key;
			if (key === 'html') built.html.push(entry);
			else if (key.startsWith('#')) push(built.ids, key.slice(1), entry);
			else if (key.startsWith('.')) push(built.classes, key.slice(1), entry);
			else if (key === '*') built.any.push(entry);
			else push(built.tags, key, entry);
			if (rule.el) built.pseudo_elements = true;
			const deps = collect_deps(rule.sel, '', []);
			// `attr()` in a `::before`'s content reads the element's attribute, as its selector would.
			for (const part of rule.content ?? []) if (typeof part !== 'string') deps.push([`a:${part.attr.toLowerCase()}`, '']);
			for (const [dep, path] of deps) {
				if (dep === 'focus') built.focus = true;
				let paths = built.deps.get(dep);
				if (!paths) built.deps.set(dep, (paths = new Map()));
				let keys = paths.get(path);
				if (!keys) paths.set(path, (keys = new Set()));
				keys.add(key);
			}
		});
	}
	return (index = built);
}

const by_cascade = (a: Entry, b: Entry) => a.rule.spec - b.rule.spec || a.order - b.order;

/**
 * Every rule that matches `el`, sorted as CSS applies them. `media_ok` answers a rule's `@media` queries, and is
 * called for every candidate that has some, whether or not the rest matched, so the renderer learns it depends on the
 * window's size. `html` says to take the `:root`/`html` rules too, which the window's root element applies under its own.
 */
export function match_rules(el: MatchNode, env: MatchEnv, media_ok: (media: string[]) => boolean, html: boolean): Matched {
	const idx = get_index();
	let found: Entry[] | null = null;
	const consider = (list: Entry[] | undefined, node: MatchNode) => {
		if (!list) return;
		for (const entry of list) {
			const rule = entry.rule;
			if (rule.media && !media_ok(rule.media)) continue;
			if (!matches(rule.sel, node, env)) continue;
			(found ??= []).push(entry);
		}
	};

	const id = el.attrs.id;
	if (typeof id === 'string' && id !== '' && idx.ids.size > 0) consider(idx.ids.get(id), el);
	if (idx.classes.size > 0) for (const name of env.classes(el)) consider(idx.classes.get(name), el);
	consider(idx.tags.get(el === env.root ? 'body' : el.name.toLowerCase()), el);
	consider(idx.any, el);

	let under: Entry[] | null = null;
	if (html && env.html && idx.html.length > 0) {
		const outer = found;
		found = null;
		consider(idx.html, env.html);
		under = found;
		found = outer;
	}

	if (found === null && under === null) return NO_MATCH;
	const all: Entry[] = found ?? [];
	if (all.length > 1) all.sort(by_cascade);
	if (under !== null) (under as Entry[]).sort(by_cascade);
	const out: Matched = { rules: [], important: [], before: [], after: [] };
	for (const entry of [...(under ?? []), ...all]) {
		const rule = entry.rule;
		if (rule.el) out[rule.el].push(entry);
		else if (rule.important) out.important.push(rule);
		else out.rules.push(rule);
	}
	return out;
}

/** For tests and the benchmark: how many sheets and rules are loaded. */
export function sheet_stats() {
	let rules = 0;
	for (const sheet of sheets.values()) rules += sheet.rules.length;
	return { sheets: sheets.size, rules };
}
