/**
 * CSS selectors for the renderer: `compile_complex` turns one of Svelte's selector ASTs into the plain data a sheet
 * ships (JSON, so it rides in the compiled component), and `matches` checks it against the shadow tree at runtime,
 * right to left, as a browser does. It imports nothing at runtime, so the docs' playground, the Bun loader, the Node
 * loader and a later Vite plugin share it.
 *
 * What it takes: any complex selector (descendant, `>`, `+`, `~`) of compounds holding a tag or `*`, classes, an id,
 * attribute tests (`[a]`, `=`, `~=`, `|=`, `^=`, `$=`, `*=`, with `i`), and the pseudo-classes in `PSEUDO_CLASSES`,
 * `:not()`, `:is()`, `:where()` and `:has()` with one compound behind a combinator. `:hover`, `:active` and
 * `:focus-visible` stay GPUI's own pseudo styles, so they are taken only in the rightmost compound, where the
 * matched declarations become that state's nested style; anywhere else the state would have to come from native,
 * which reports none, and the selector is refused. `::before` and `::after` close the rightmost
 * compound; every other pseudo-element is refused.
 */

import type { AST } from 'svelte/compiler';
import type { Pseudo } from './types.ts';

export type Combinator = ' ' | '>' | '+' | '~';

export type AttrOp = '=' | '~=' | '|=' | '^=' | '$=' | '*=';

/** `[n]`, or `[n op v]`; `i` compares ASCII case-insensitively. */
export interface AttrTest {
	n: string;
	op?: AttrOp;
	v?: string;
	i?: true;
}

export type Structural = 'first-child' | 'last-child' | 'only-child' | 'first-of-type' | 'last-of-type' | 'only-of-type';
export type Nth = 'nth-child' | 'nth-last-child' | 'nth-of-type' | 'nth-last-of-type';

export type PseudoTest =
	| { k: 'disabled' | 'enabled' | 'checked' | 'read-write' | 'read-only' | 'focus' | 'focus-within' | 'empty' | 'root' | Structural }
	| { k: Nth; a: number; b: number }
	| { k: 'not' | 'is'; s: Complex[] }
	| { k: 'has'; r: Combinator; c: Compound };

/** One compound selector; every field is optional, so `*` is `{}`. */
export interface Compound {
	/** Lowercased. */
	t?: string;
	id?: string;
	c?: string[];
	a?: AttrTest[];
	p?: PseudoTest[];
}

/** `s[0]` is the subject, the element the rule styles; `j[i]` joins `s[i]` to `s[i + 1]`, the compound on its left. */
export interface Complex {
	s: Compound[];
	j: Combinator[];
}

export type PseudoElement = 'before' | 'after';

/**
 * What a rule's matching depends on, as `[key, path]`: the key is something about one element (`c:name` a class,
 * `i:name` an id, `a:name` an attribute, `t:tag`, `*` any element, `focus`,
 * `empty` its children, `first`/`last`/`nth` its position, `adj` which element comes right before it, `adjn` which
 * comes right after), and the path the steps from that element to the ones whose match can change with it: `d` its
 * descendants, `c` its children, `x` its next element sibling, `n` its following siblings, `y` its previous element
 * sibling, `b` its preceding siblings, `p` its parent, `a` its ancestors, `s` itself and its ancestors. An empty path
 * is the element itself.
 */
export type Dep = [key: string, path: string];

export interface CompiledSelector {
	sel: Complex;
	/** `ids * 1e6 + (classes, attributes and pseudo-classes) * 1e3 + (tags and pseudo-elements)`, each capped at 999. */
	spec: number;
	/** What the renderer indexes the rule by: `#id`, `.class`, a tag, or `*`. */
	key: string;
	state: Pseudo;
	el: PseudoElement | null;
	deps: Dep[];
}

export type SelectorResult = ({ ok: true } & CompiledSelector) | { ok: false; feature: string; reason: string };

/** Ancestry or a sibling's state, which a GPUI element's own pseudo style can't say. */
const NATIVE_STATES = new Map<string, Exclude<Pseudo, null>>([
	['hover', 'hover'],
	['active', 'active'],
	['focus-visible', 'focusVisible']
]);

const STATE_NAMES: Record<Exclude<Pseudo, null>, string> = { hover: 'hover', active: 'active', focusVisible: 'focus-visible' };

const SIMPLE_PSEUDOS = new Set(['disabled', 'enabled', 'checked', 'read-write', 'read-only', 'focus', 'focus-within', 'empty', 'root', 'first-child', 'last-child', 'only-child', 'first-of-type', 'last-of-type', 'only-of-type']);
const NTH = new Set(['nth-child', 'nth-last-child', 'nth-of-type', 'nth-last-of-type']);

/** Every pseudo-class the matcher answers, for the docs and the refusal text. */
export const PSEUDO_CLASSES = [...NATIVE_STATES.keys(), ...SIMPLE_PSEUDOS, ...NTH, 'not', 'is', 'where', 'has'];

const PSEUDO_ELEMENTS = new Set<string>(['before', 'after']);
/** CSS2 spelled these with one colon, and Svelte's parser reads them as pseudo-classes. */
const LEGACY_ELEMENTS = new Set(['before', 'after', 'first-line', 'first-letter']);

/** A combinator as a step from the left compound's element to the right one's: descendants, children, the next sibling, every following sibling. */
const STEP: Record<Combinator, string> = { ' ': 'd', '>': 'c', '+': 'x', '~': 'n' };
/** `:has()`'s relative selector as a step from the matched element back to the one with `:has()`: ancestors, the parent, the previous sibling, every preceding sibling. */
const HAS_STEP: Record<Combinator, string> = { ' ': 'a', '>': 'p', '+': 'y', '~': 'b' };

/** Why a pseudo-element other than `::before` and `::after` draws nothing here. */
function pseudo_element_reason(name: string) {
	if (name === 'placeholder') return 'GPUI paints an input\'s placeholder in a fixed grey and takes no colour for it; set the input\'s `placeholder` text and leave its colour';
	return 'only `::before` and `::after` are drawn';
}

class Refused extends Error {
	readonly feature: string;
	readonly reason: string;
	constructor(feature: string, reason: string) {
		super(reason);
		this.feature = feature;
		this.reason = reason;
	}
}

const refuse = (feature: string, reason: string): never => {
	throw new Refused(feature, reason);
};

interface Spec {
	a: number;
	b: number;
	c: number;
}

const pack = (s: Spec) => Math.min(s.a, 999) * 1e6 + Math.min(s.b, 999) * 1e3 + Math.min(s.c, 999);
const unpack = (n: number): Spec => ({ a: Math.floor(n / 1e6), b: Math.floor(n / 1e3) % 1e3, c: n % 1e3 });
const add = (into: Spec, n: number) => {
	const s = unpack(n);
	into.a += s.a;
	into.b += s.b;
	into.c += s.c;
};

/** The parent rule's selectors, for a nested rule's `&`: each compiled, with its specificity. */
export interface Nesting {
	list: Array<{ sel: Complex; spec: number }>;
}

/** Parses `an+b` as `:nth-child()` takes it; null for anything else, `of S` included. */
export function parse_nth(text: string): { a: number; b: number } | null {
	const value = text.trim().toLowerCase().replace(/\s+/g, '');
	if (value === 'odd') return { a: 2, b: 1 };
	if (value === 'even') return { a: 2, b: 0 };
	if (/^[+-]?\d+$/.test(value)) return { a: 0, b: parseInt(value, 10) };
	const match = /^([+-]?\d*)n([+-]\d+)?$/.exec(value);
	if (!match) return null;
	const a = match[1] === '' || match[1] === '+' ? 1 : match[1] === '-' ? -1 : parseInt(match[1], 10);
	return { a, b: match[2] ? parseInt(match[2], 10) : 0 };
}

interface Ctx {
	/** In the top-level selector, not inside a pseudo-class's argument. */
	top: boolean;
	nesting: Nesting | null;
}

interface CompoundOut {
	c: Compound;
	spec: Spec;
	state: Pseudo;
	el: PseudoElement | null;
	/** A `&` that stood for a parent complex selector with combinators, spliced in by the caller. */
	splice: { sel: Complex; spec: number } | null;
}

const text_of = (s: AST.CSS.SimpleSelector) => {
	switch (s.type) {
		case 'PseudoClassSelector':
			return `:${s.name}${s.args ? '()' : ''}`;
		case 'PseudoElementSelector':
			return `::${s.name}`;
		default:
			return s.type;
	}
};

function merge_compound(into: Compound, from: Compound): boolean {
	if (from.t !== undefined && into.t !== undefined && from.t !== into.t) return false;
	if (from.id !== undefined && into.id !== undefined && from.id !== into.id) return false;
	if (from.t !== undefined) into.t = from.t;
	if (from.id !== undefined) into.id = from.id;
	if (from.c) (into.c ??= []).push(...from.c.filter((name) => !into.c!.includes(name)));
	if (from.a) (into.a ??= []).push(...from.a);
	if (from.p) (into.p ??= []).push(...from.p);
	return true;
}

/**
 * `forgiving` is `:is()` and `:where()`'s list, where a browser drops a selector it can not parse and keeps the rest; a
 * pseudo-element is one, as CSS allows none inside a pseudo-class.
 */
function compile_list(list: AST.CSS.SelectorList, ctx: Ctx, forgiving = false): Array<{ sel: Complex; spec: number; state: Pseudo }> {
	const out: Array<{ sel: Complex; spec: number; state: Pseudo }> = [];
	for (const complex of list.children) {
		const elements = complex.children.some((relative) => relative.selectors.some((s) => s.type === 'PseudoElementSelector' || (s.type === 'PseudoClassSelector' && LEGACY_ELEMENTS.has(s.name) && s.args === null)));
		if (elements) {
			if (forgiving) continue;
			refuse('pseudo-element', 'CSS allows no pseudo-element inside `:not()` or `:has()`');
		}
		const compiled = compile_inner(complex, ctx);
		out.push({ sel: compiled.sel, spec: compiled.spec, state: compiled.state });
	}
	return out;
}

function compile_compound(selectors: AST.CSS.SimpleSelector[], ctx: Ctx, subject: boolean): CompoundOut {
	const c: Compound = {};
	const spec: Spec = { a: 0, b: 0, c: 0 };
	let state: Pseudo = null;
	let el: PseudoElement | null = null;
	let splice: CompoundOut['splice'] = null;

	const take_state = (name: string, s: Exclude<Pseudo, null>) => {
		if (!ctx.top) refuse(`pseudo-class:${name}`, `\`:${name}\` inside \`:is()\`, \`:not()\` or \`:has()\` needs that state from GPUI, which keeps it to itself`);
		if (!subject) refuse(`ancestor-state:${name}`, `\`:${name}\` on an ancestor or a sibling needs that element's state from GPUI, which only styles the element it is on`);
		if (state !== null && state !== s) refuse('state-combination', 'GPUI styles one of `:hover`, `:active` and `:focus-visible` at a time, not two together');
		state = s;
	};

	for (const s of selectors) {
		if (el !== null) refuse(`pseudo-element:${el}`, `nothing can follow \`::${el}\``);
		switch (s.type) {
			case 'TypeSelector': {
				if (s.namespace !== undefined && s.namespace !== '*' && s.namespace !== '') refuse('namespace', 'namespaced type selectors have no meaning in a window');
				if (s.name !== '*') {
					const tag = s.name.toLowerCase();
					if (c.t !== undefined && c.t !== tag) c.p = [...(c.p ?? []), { k: 'is', s: [] }];
					c.t = tag;
					spec.c++;
				}
				break;
			}
			case 'IdSelector':
				if (c.id !== undefined && c.id !== s.name) c.p = [...(c.p ?? []), { k: 'is', s: [] }];
				c.id = s.name;
				spec.a++;
				break;
			case 'ClassSelector':
				if (!c.c?.includes(s.name)) (c.c ??= []).push(s.name);
				spec.b++;
				break;
			case 'AttributeSelector': {
				const test: AttrTest = { n: s.name.toLowerCase() };
				if (s.matcher) {
					if (!['=', '~=', '|=', '^=', '$=', '*='].includes(s.matcher)) refuse('attribute-selector', `the attribute operator \`${s.matcher}\` is not one CSS defines`);
					test.op = s.matcher as AttrOp;
					test.v = s.value ?? '';
				}
				if (s.flags) {
					const flag = s.flags.toLowerCase();
					if (flag === 'i') test.i = true;
					else if (flag !== 's') refuse('attribute-selector', `the attribute flag \`${s.flags}\` is not one CSS defines`);
				}
				(c.a ??= []).push(test);
				spec.b++;
				break;
			}
			case 'PseudoElementSelector': {
				if (!PSEUDO_ELEMENTS.has(s.name)) refuse(`pseudo-element:${s.name}`, pseudo_element_reason(s.name));
				if (!ctx.top || !subject) refuse(`pseudo-element:${s.name}`, `\`::${s.name}\` can only close a selector`);
				el = s.name as PseudoElement;
				spec.c++;
				break;
			}
			case 'NestingSelector': {
				if (!ctx.nesting) refuse('nesting', '`&` outside a nested rule has nothing to stand for');
				const list = ctx.nesting!.list;
				const single = list.length === 1 ? list[0] : null;
				if (single && single.sel.s.length === 1) {
					// `.btn { &:hover {} }` is `.btn:hover`: the compound joins this one, with its specificity.
					if (!merge_compound(c, structuredClone(single.sel.s[0]))) c.p = [...(c.p ?? []), { k: 'is', s: [] }];
					add(spec, single.spec);
				} else if (single && subject && ctx.top && splice === null) {
					splice = single;
				} else {
					c.p = [...(c.p ?? []), { k: 'is', s: list.map((entry) => entry.sel) }];
					add(spec, Math.max(...list.map((entry) => entry.spec)));
				}
				break;
			}
			case 'PseudoClassSelector': {
				const name = s.name.toLowerCase();
				if (LEGACY_ELEMENTS.has(name) && s.args === null) {
					if (!PSEUDO_ELEMENTS.has(name)) refuse(`pseudo-element:${name}`, pseudo_element_reason(name));
					if (!ctx.top || !subject) refuse(`pseudo-element:${name}`, `\`:${name}\` can only close a selector`);
					el = name as PseudoElement;
					spec.c++;
					break;
				}
				const native = NATIVE_STATES.get(name);
				if (native && s.args === null) {
					take_state(name, native);
					spec.b++;
					break;
				}
				if (SIMPLE_PSEUDOS.has(name) && s.args === null) {
					(c.p ??= []).push({ k: name as 'disabled' });
					spec.b++;
					break;
				}
				if (NTH.has(name) && s.args) {
					const first = s.args.children[0]?.children[0]?.selectors;
					const nth = first?.length === 1 && first[0].type === 'Nth' && s.args.children.length === 1 ? parse_nth(first[0].value) : null;
					if (nth === null) refuse(`pseudo-class:${name}`, `\`:${name}()\` takes \`an+b\` here; \`of S\` is not matched`);
					(c.p ??= []).push({ k: name as Nth, ...nth! });
					spec.b++;
					break;
				}
				if ((name === 'is' || name === 'where' || name === 'matches' || name === 'any') && s.args) {
					const inner = compile_list(s.args, { ...ctx, top: ctx.top && subject }, true);
					const max = name === 'where' ? 0 : Math.max(0, ...inner.map((entry) => entry.spec));
					// Nothing left of the list: it matches nothing, as in a browser.
					if (inner.length === 0) {
						c.p = [...(c.p ?? []), { k: 'is', s: [] }];
						break;
					}
					const only = inner.length === 1 && inner[0].sel.s.length === 1 ? inner[0] : null;
					// One compound folds into this one, which keeps it indexable and lets a state inside it stay native.
					if (only && merge_compound(c, only.sel.s[0])) {
						if (only.state) take_state(STATE_NAMES[only.state], only.state);
					} else {
						if (inner.some((entry) => entry.state)) refuse('pseudo-class:is', 'a GPUI state inside a list in `:is()` would have to come from GPUI');
						(c.p ??= []).push({ k: 'is', s: inner.map((entry) => entry.sel) });
					}
					add(spec, max);
					break;
				}
				if (name === 'not' && s.args) {
					const inner = compile_list(s.args, { ...ctx, top: false });
					(c.p ??= []).push({ k: 'not', s: inner.map((entry) => entry.sel) });
					add(spec, Math.max(0, ...inner.map((entry) => entry.spec)));
					break;
				}
				if (name === 'has' && s.args) {
					if (!ctx.top) refuse('pseudo-class:has', '`:has()` inside `:is()`, `:not()` or another `:has()` is not matched');
					const tests: PseudoTest[] = [];
					let most = 0;
					for (const complex of s.args.children) {
						if (complex.children.length !== 1) refuse('pseudo-class:has', '`:has()` takes one compound behind a combinator here, like `:has(> .x)` or `:has(.x)`');
						const relative = complex.children[0];
						const inner = compile_compound(relative.selectors, { ...ctx, top: false }, false);
						if (inner.state) refuse('pseudo-class:has', 'a GPUI state inside `:has()` would have to come from GPUI');
						const r = (relative.combinator?.name.trim() || ' ') as Combinator;
						if (!(r in HAS_STEP)) refuse('pseudo-class:has', `the combinator \`${r}\` is not one CSS defines`);
						tests.push({ k: 'has', r, c: inner.c });
						most = Math.max(most, pack(inner.spec));
					}
					if (tests.length === 1) (c.p ??= []).push(tests[0]);
					else (c.p ??= []).push({ k: 'is', s: tests.map((test) => ({ s: [{ p: [test] }], j: [] })) });
					add(spec, most);
					break;
				}
				if (name === 'global') refuse('pseudo-class:global', '`:global` is Svelte\'s, and its compiled CSS never has one');
				if (name === 'root') {
					(c.p ??= []).push({ k: 'root' });
					spec.b++;
					break;
				}
				refuse(`pseudo-class:${name}`, `the pseudo-classes matched are ${PSEUDO_CLASSES.map((p) => `:${p}`).join(', ')}`);
				break;
			}
			default:
				refuse(s.type, `\`${text_of(s)}\` is not a selector here`);
		}
	}

	return { c, spec, state, el, splice };
}

function compile_inner(complex: AST.CSS.ComplexSelector, ctx: Ctx): { sel: Complex; spec: number; state: Pseudo; el: PseudoElement | null } {
	const relatives = complex.children;
	const compounds: Compound[] = [];
	const joins: Combinator[] = [];
	const spec: Spec = { a: 0, b: 0, c: 0 };
	let state: Pseudo = null;
	let el: PseudoElement | null = null;

	// Right to left, so the subject is first.
	for (let i = relatives.length - 1; i >= 0; i--) {
		const relative = relatives[i];
		const subject = i === relatives.length - 1;
		const out = compile_compound(relative.selectors, ctx, subject);
		spec.a += out.spec.a;
		spec.b += out.spec.b;
		spec.c += out.spec.c;
		if (subject) {
			state = out.state;
			el = out.el;
		}
		if (out.splice) {
			// `.a .b { &:hover .c {} }`: the parent's subject merges into this compound, and its ancestors follow it.
			const parent = structuredClone(out.splice.sel);
			if (!merge_compound(out.c, parent.s[0])) out.c.p = [...(out.c.p ?? []), { k: 'is', s: [] }];
			compounds.push(out.c, ...parent.s.slice(1));
			joins.push(...parent.j);
			add(spec, out.splice.spec);
		} else {
			compounds.push(out.c);
		}
		if (i > 0) {
			const combinator = relative.combinator?.name.trim() || ' ';
			if (!(combinator in STEP)) refuse('combinator', `the combinator \`${combinator}\` is not one CSS defines`);
			joins.push(combinator as Combinator);
		}
		// A relative selector at the top (`> .x` in a nested rule) is relative to `&`.
		if (i === 0 && relative.combinator && relative.combinator.name.trim() !== '') {
			if (!ctx.nesting) refuse('combinator', `a selector cannot start with \`${relative.combinator.name}\` outside a nested rule`);
		}
	}

	// A nested rule with no `&` sits inside its parent, as if it started with `& `; `> .x` starts with `& >`.
	const lead = relatives[0]?.combinator?.name.trim();
	const has_nesting = relatives.some((relative) => relative.selectors.some((s) => s.type === 'NestingSelector'));
	if (ctx.nesting && ctx.top && !has_nesting) {
		const list = ctx.nesting.list;
		joins.push(((lead || ' ') as Combinator) in STEP ? ((lead || ' ') as Combinator) : ' ');
		if (list.length === 1) {
			const parent = structuredClone(list[0].sel);
			compounds.push(...parent.s);
			joins.push(...parent.j);
			add(spec, list[0].spec);
		} else {
			compounds.push({ p: [{ k: 'is', s: list.map((entry) => entry.sel) }] });
			add(spec, Math.max(...list.map((entry) => entry.spec)));
		}
	}

	return { sel: { s: compounds, j: joins }, spec: pack(spec), state, el };
}

/** The key a rule is indexed by: its subject's id, else a class (not Svelte's scope class when another is there), else its tag, else `*`. */
function index_key(subject: Compound, scope: string | null): string {
	if (subject.id !== undefined) return `#${subject.id}`;
	const classes = subject.c ?? [];
	const own = classes.find((name) => name !== scope && !name.startsWith('svelte-'));
	if (own !== undefined) return `.${own}`;
	if (subject.p?.some((test) => test.k === 'root')) return 'html';
	if (subject.t !== undefined) return subject.t;
	// Svelte's scope class is on every element of the component, which is still fewer than every element.
	if (classes.length > 0) return `.${classes[0]}`;
	return '*';
}

/** `dd` reaches no element `d` does not, and so on; `cc`, `pp`, `xx` and `yy` each reach further than one step. */
function collapse(path: string) {
	return path.replace(/([dnbas])\1+/g, '$1');
}

/** What every compound of `sel` tests, and the path from the element it tests to the subject. */
export function collect_deps(sel: Complex, base: string, out: Dep[]) {
	for (let i = 0; i < sel.s.length; i++) {
		let path = '';
		for (let k = i - 1; k >= 0; k--) path += STEP[sel.j[k]];
		path = collapse(path + base);
		compound_deps(sel.s[i], path, out);
		// The element on the right of a `+` depends on which element comes right before it, whatever that one is.
		if (i > 0 && sel.j[i - 1] === '+') out.push(['adj', collapse(path.slice(1))]);
	}
	return out;
}

function compound_deps(c: Compound, path: string, out: Dep[]) {
	const keys: string[] = [];
	if (c.t !== undefined) keys.push(`t:${c.t}`);
	if (c.id !== undefined) keys.push(`i:${c.id}`);
	for (const test of c.a ?? []) keys.push(`a:${test.n}`);
	// Svelte's scope class is on every element of the component and never comes or goes, so it tells nothing apart while
	// the compound names anything else, and keying on it would tie the rule to every element there.
	const classes = c.c ?? [];
	const own = classes.filter((name) => !name.startsWith('svelte-'));
	for (const name of keys.length > 0 || own.length > 0 ? own : classes) keys.push(`c:${name}`);
	if (keys.length === 0) keys.push('*');
	for (const key of keys) out.push([key, path]);
	for (const test of c.p ?? []) {
		switch (test.k) {
			case 'disabled':
			case 'enabled':
				out.push(['a:disabled', path]);
				break;
			case 'checked':
				out.push(['a:checked', path], ['a:selected', path]);
				break;
			case 'read-write':
			case 'read-only':
				out.push(['a:readonly', path], ['a:disabled', path], ['a:contenteditable', path], ['a:type', path]);
				break;
			case 'focus':
				out.push(['focus', path]);
				break;
			case 'focus-within':
				out.push(['focus', collapse('s' + path)]);
				break;
			case 'empty':
				out.push(['empty', path]);
				break;
			case 'root':
				break;
			case 'not':
			case 'is':
				for (const inner of test.s) collect_deps(inner, path, out);
				break;
			case 'has':
				compound_deps(test.c, collapse(HAS_STEP[test.r] + path), out);
				if (test.r === '+') out.push(['adjn', path]);
				break;
			case 'first-child':
				out.push(['first', path]);
				break;
			case 'last-child':
				out.push(['last', path]);
				break;
			case 'only-child':
				out.push(['first', path], ['last', path]);
				break;
			default:
				out.push(['nth', path]);
		}
	}
}

/**
 * Compiles one complex selector from Svelte's CSS AST. `scope` is the component's scope class, which the index
 * passes over when the subject has a class of its own; `nesting` is the parent rule's selectors for a nested rule.
 */
export function compile_complex(complex: AST.CSS.ComplexSelector, scope: string | null = null, nesting: Nesting | null = null): SelectorResult {
	try {
		const { sel, spec, state, el } = compile_inner(complex, { top: true, nesting });
		if (state !== null && el !== null) {
			refuse(`state-pseudo-element:${state}`, `GPUI's \`:${state}\` would follow the box drawn for the \`::${el}\`, not its element; style the element's \`:${state}\` and the \`::${el}\` apart`);
		}
		for (const c of sel.s) {
			const html = c.t === 'html' || c.p?.some((test) => test.k === 'root');
			if (html && (c.c || c.a || c.id !== undefined)) {
				refuse('pseudo-class:root', 'a window has no `<html>` to carry a class or an attribute, so this never matches; set_css_vars() switches variables at runtime');
			}
		}
		const deps = collect_deps(sel, '', []);
		const unique = [...new Map(deps.map((dep) => [dep.join('\u0000'), dep])).values()];
		return { ok: true, sel, spec, key: index_key(sel.s[0], scope), state, el, deps: unique };
	} catch (error) {
		if (error instanceof Refused) return { ok: false, feature: error.feature, reason: error.reason };
		throw error;
	}
}

// --- matching ------------------------------------------------------------------------------------------------

/** As much of a shadow node as matching reads. */
export interface MatchNode {
	kind: string;
	name: string;
	attrs: Record<string, unknown>;
	parent: MatchNode | null;
	prev: MatchNode | null;
	next: MatchNode | null;
	first: MatchNode | null;
	data?: string;
}

/**
 * What matching needs beyond the tree: the focused element, and the window's root element, which is `body` to a
 * selector and has a virtual `html` above it for `:root` and `html` rules.
 */
export interface MatchEnv {
	focused: MatchNode | null;
	root: MatchNode | null;
	html: MatchNode | null;
	classes(el: MatchNode): ReadonlySet<string>;
}

/** Attributes HTML reads by presence: Svelte's DOM build removes them when false. */
export const BOOLEAN_ATTRS = new Set([
	'disabled',
	'checked',
	'selected',
	'readonly',
	'required',
	'hidden',
	'multiple',
	'autofocus',
	'open',
	'inert',
	'novalidate',
	'formnovalidate',
	'autoplay',
	'controls',
	'loop',
	'muted',
	'reversed',
	'default',
	'ismap',
	'nomodule',
	'playsinline',
	'async',
	'defer'
]);

/** Elements `:disabled` and `:enabled` apply to. */
const FORM_CONTROLS = new Set(['button', 'input', 'select', 'textarea', 'optgroup', 'option', 'fieldset']);

/** An attribute as the DOM would show it: null when absent. */
export function attr_value(el: MatchNode, name: string): string | null {
	let value = el.attrs[name];
	if (value === undefined) {
		// Svelte hands the renderer the names as written, and HTML's are case-insensitive.
		for (const key in el.attrs) {
			if (key.toLowerCase() === name) {
				value = el.attrs[key];
				break;
			}
		}
	}
	if (value == null) return null;
	if (value === false) return BOOLEAN_ATTRS.has(name) ? null : 'false';
	if (value === true) return BOOLEAN_ATTRS.has(name) ? '' : 'true';
	return typeof value === 'string' ? value : String(value);
}

const is_element = (n: MatchNode | null): n is MatchNode => n !== null && n.kind === 'element';

export function parent_element(el: MatchNode, env: MatchEnv): MatchNode | null {
	if (el === env.root) return env.html;
	const parent = el.parent;
	return is_element(parent) ? parent : null;
}

export function prev_element(el: MatchNode): MatchNode | null {
	for (let s = el.prev; s; s = s.prev) if (s.kind === 'element') return s;
	return null;
}

export function next_element(el: MatchNode): MatchNode | null {
	for (let s = el.next; s; s = s.next) if (s.kind === 'element') return s;
	return null;
}

const name_of = (el: MatchNode, env: MatchEnv) => (el === env.root ? 'body' : el.name.toLowerCase());

const lower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

function attr_matches(test: AttrTest, el: MatchNode): boolean {
	const raw = attr_value(el, test.n);
	if (raw === null) return false;
	if (test.op === undefined) return true;
	const value = test.i ? lower(raw) : raw;
	const v = test.i ? lower(test.v ?? '') : (test.v ?? '');
	switch (test.op) {
		case '=':
			return value === v;
		case '~=':
			return v !== '' && !/\s/.test(v) && value.split(/[ \t\n\f\r]+/).includes(v);
		case '|=':
			return value === v || value.startsWith(`${v}-`);
		case '^=':
			return v !== '' && value.startsWith(v);
		case '$=':
			return v !== '' && value.endsWith(v);
		case '*=':
			return v !== '' && value.includes(v);
	}
}

function is_disabled(el: MatchNode) {
	const value = el.attrs.disabled;
	return value != null && value !== false && value !== 'false';
}

function is_checked(el: MatchNode) {
	const attr = el.name === 'option' ? 'selected' : 'checked';
	const value = el.attrs[attr];
	return value != null && value !== false && value !== 'false';
}

/** Inputs that take no text: a browser counts them read-only. */
const NOT_TEXT = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'hidden', 'range', 'color']);

/** What `:read-write` matches: a text field that is neither read-only nor disabled, or anything `contenteditable`. */
function is_editable(el: MatchNode) {
	const editable = attr_value(el, 'contenteditable');
	if (editable !== null && editable !== 'false') return true;
	if (el.name !== 'input' && el.name !== 'textarea') return false;
	if (el.name === 'input' && NOT_TEXT.has((attr_value(el, 'type') ?? 'text').toLowerCase())) return false;
	return attr_value(el, 'readonly') === null && !is_disabled(el);
}

function position(el: MatchNode, from_end: boolean, of_type: boolean): number {
	let index = 1;
	const step = (n: MatchNode) => (from_end ? n.next : n.prev);
	for (let s = step(el); s; s = step(s)) {
		if (s.kind !== 'element') continue;
		if (!of_type || s.name === el.name) index++;
	}
	return index;
}

function nth(index: number, a: number, b: number) {
	if (a === 0) return index === b;
	const n = (index - b) / a;
	return Number.isInteger(n) && n >= 0;
}

function is_empty(el: MatchNode) {
	for (let c = el.first; c; c = c.next) {
		if (c.kind === 'element') return false;
		if (c.kind === 'text' && (c.data ?? '') !== '') return false;
	}
	return true;
}

function contains_focus(el: MatchNode, env: MatchEnv) {
	for (let n: MatchNode | null = env.focused; n; n = parent_element(n, env)) if (n === el) return true;
	return false;
}

function some_descendant(el: MatchNode, c: Compound, env: MatchEnv): boolean {
	for (let child = el.first; child; child = child.next) {
		if (child.kind !== 'element') continue;
		if (compound_matches(c, child, env) || some_descendant(child, c, env)) return true;
	}
	return false;
}

function pseudo_matches(test: PseudoTest, el: MatchNode, env: MatchEnv): boolean {
	switch (test.k) {
		case 'disabled':
			return FORM_CONTROLS.has(el.name) && is_disabled(el);
		case 'enabled':
			return FORM_CONTROLS.has(el.name) && !is_disabled(el);
		case 'checked':
			return is_checked(el);
		case 'read-write':
			return is_editable(el);
		case 'read-only':
			return !is_editable(el);
		case 'focus':
			return env.focused === el;
		case 'focus-within':
			return contains_focus(el, env);
		case 'empty':
			return is_empty(el);
		case 'root':
			return el === env.html;
		case 'first-child':
			return el !== env.html && prev_element(el) === null;
		case 'last-child':
			return el !== env.html && next_element(el) === null;
		case 'only-child':
			return el !== env.html && prev_element(el) === null && next_element(el) === null;
		case 'first-of-type':
			return el !== env.html && position(el, false, true) === 1;
		case 'last-of-type':
			return el !== env.html && position(el, true, true) === 1;
		case 'only-of-type':
			return el !== env.html && position(el, false, true) === 1 && position(el, true, true) === 1;
		case 'nth-child':
			return el !== env.html && nth(position(el, false, false), test.a, test.b);
		case 'nth-last-child':
			return el !== env.html && nth(position(el, true, false), test.a, test.b);
		case 'nth-of-type':
			return el !== env.html && nth(position(el, false, true), test.a, test.b);
		case 'nth-last-of-type':
			return el !== env.html && nth(position(el, true, true), test.a, test.b);
		case 'is':
			return test.s.some((sel) => matches(sel, el, env));
		case 'not':
			return !test.s.some((sel) => matches(sel, el, env));
		case 'has':
			switch (test.r) {
				case '>':
					for (let child = el.first; child; child = child.next) if (child.kind === 'element' && compound_matches(test.c, child, env)) return true;
					return false;
				case ' ':
					return some_descendant(el, test.c, env);
				case '+': {
					const next = next_element(el);
					return next !== null && compound_matches(test.c, next, env);
				}
				case '~':
					for (let s = next_element(el); s; s = next_element(s)) if (compound_matches(test.c, s, env)) return true;
					return false;
			}
	}
	return false;
}

export function compound_matches(c: Compound, el: MatchNode, env: MatchEnv): boolean {
	if (c.t !== undefined && name_of(el, env) !== c.t) return false;
	if (c.id !== undefined && attr_value(el, 'id') !== c.id) return false;
	if (c.c) {
		const classes = env.classes(el);
		for (const name of c.c) if (!classes.has(name)) return false;
	}
	if (c.a) for (const test of c.a) if (!attr_matches(test, el)) return false;
	if (c.p) for (const test of c.p) if (!pseudo_matches(test, el, env)) return false;
	return true;
}

function match_from(sel: Complex, i: number, el: MatchNode, env: MatchEnv): boolean {
	if (!compound_matches(sel.s[i], el, env)) return false;
	if (i === sel.s.length - 1) return true;
	switch (sel.j[i]) {
		case '>': {
			const parent = parent_element(el, env);
			return parent !== null && match_from(sel, i + 1, parent, env);
		}
		case ' ':
			for (let p = parent_element(el, env); p; p = parent_element(p, env)) if (match_from(sel, i + 1, p, env)) return true;
			return false;
		case '+': {
			const prev = el === env.root ? null : prev_element(el);
			return prev !== null && match_from(sel, i + 1, prev, env);
		}
		case '~':
			if (el === env.root) return false;
			for (let s = prev_element(el); s; s = prev_element(s)) if (match_from(sel, i + 1, s, env)) return true;
			return false;
	}
}

/** Whether `sel` matches `el`, its subject compound first and then leftwards, as a browser does. */
export function matches(sel: Complex, el: MatchNode, env: MatchEnv): boolean {
	return sel.s.length > 0 && match_from(sel, 0, el, env);
}
