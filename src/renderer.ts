/**
 * A JS shadow tree projected onto GPUI: it holds the fragments and comments GPUI has
 * no representation for, and allocates native ids lazily, because Svelte renders
 * offscreen constantly and eager creation would leak a Rust node per abandoned render.
 */

import type { EventPayload } from '@gpuix/native';
import { BUILT_IN_TYPES, UNIVERSAL_PROPS } from '@gpuix/native/host';
import type {
	AnchoredProps,
	CodeProps,
	DiffProps,
	ImgProps,
	MarkdownProps,
	SvgProps,
	TextareaProps,
	VirtualListProps
} from '@gpuix/native/host';
import { createRenderer } from 'svelte/renderer';
import { observeWindowSize, type WindowSizeHost } from '@gpuix/native/host';
import { build_style, declare_vars, define_css_vars, define_sheet_vars, flush_var_warnings, set_of, used_css_vars } from './style.ts';
import { media_active, media_changed, type Viewport } from './media.ts';
import { to_gpui_event, WINDOW_KEY_EVENTS } from './events.ts';
import { place_layer } from './layers.ts';
import { define_sheet, get_index, match_rules, NO_MATCH, sheets_version, take_changed_keys, type Entry, type Matched } from './cascade.ts';
import type { MatchEnv, MatchNode } from './selector.ts';
import { GPUI_TAGS } from './tags.ts';
import type {
	ClassRule,
	DismissLayer,
	EventHandler,
	GpuiStyle,
	GpuixEvent,
	Mutation,
	Native,
	NativeSink,
	NodeKind,
	RootRule,
	ShadowNode,
	SheetRule,
	StyleRule,
	WindowKeyType,
	WindowNative
} from './types.ts';

/** Every element's props as native types them (`TextareaProps` holds `InputProps` and `HostProps`). */
type NativeProps = TextareaProps | CodeProps | DiffProps | MarkdownProps | ImgProps | SvgProps | AnchoredProps | VirtualListProps;
type Value<T, K extends keyof T> = Exclude<T[K], undefined>;
/** The props of any element whose every value is a `V`; `itemCount?: never` is no prop of either kind. */
type PropsOf<V, T = NativeProps> = T extends unknown
	? { [K in keyof T]-?: [Value<T, K>] extends [never] ? never : [Value<T, K>] extends [V] ? K : never }[keyof T]
	: never;

/** A static attribute reaches the renderer as text (a bare one as `''`), and native ignores a prop whose JSON type is wrong. */
const BOOLEAN_PROPS = set_of<PropsOf<boolean>>()([
	'autoFocus',
	'aria-expanded',
	'aria-selected',
	'readOnly',
	'showLineNumbers',
	'wordDiff',
	'scroll',
	'deferred',
	'occlude',
	'followTail'
]);
const NUMBER_PROPS = set_of<PropsOf<number>>()([
	'tabIndex',
	'aria-level',
	'minRows',
	'maxRows',
	'maxLines',
	'gap',
	'snapMargin',
	'priority',
	'overdraw',
	'estimatedItemHeight',
	'itemCount',
	'windowStart'
]);

/** Attributes that feed `setStyle`; `class` does so through the component's `<style>` rules. */
const STYLE_ATTRS = new Set(['style', 'hover', 'active', 'focus-visible', 'class']);

/** Attributes the renderer consumes itself; never forwarded as props. */
const RENDERER_ATTRS = new Set(['hitbox', 'portal']);

// Focusability decides `hitbox="self"` shielding, so a change must restyle.
const FOCUS_ATTRS = new Set(['tabIndex', 'tabindex', 'autoFocus', 'autofocus']);

/** Native types that take input of their own, so `hitbox="self"` leaves their hitbox alone. */
const INTERACTIVE_TAGS = new Set(['input', 'textarea', 'code', 'diff', 'markdown', 'virtual-list', 'anchored']);

/** Reports that need no pointer, so listening for one leaves a decorative element shielded. */
const PASSIVE_EVENTS = new Set(['layout', 'scrollChange', 'motionComplete', 'highlight']);

/** Always listen for focus/blur on these, so window key handlers can tell typing from a shortcut. */
const TEXT_INPUTS = new Set(['input', 'textarea']);

/** HTML spells these lowercase (`readonly`, `tabindex`); GPUI wants them camelCased. */
const PROP_ALIASES = new Map([...BOOLEAN_PROPS, ...NUMBER_PROPS, 'testId'].map((name) => [name.toLowerCase(), name]));

const warned_props = new Set<string>();

/** The live GpuixRenderer (or TestGpuixRenderer). */
let native: NativeSink | null = null;

/** Queued mutation tuples, flushed as one `applyBatch` call. */
let queue: Mutation[] = [];

/** nativeId -> shadow node, for event dispatch and destroy bookkeeping. */
let by_id = new Map<number, ShadowNode>();

let pending_destroy = new Set<ShadowNode>();

/** `<svg>`s painting their nearest ancestor's `color`, restyled when that ancestor is. */
let inheriting_svgs = new Set<ShadowNode>();

/** Live nodes with a rule under `@media`, restyled when the window's size changes. */
let media_nodes = new Set<ShadowNode>();

/** Whether `matched` met an `@media` rule since `apply_style` last reset it. */
let media_read = false;

type ViewportObserver = (callback: (size: Viewport) => void) => () => void;

/**
 * Reports the window's size now and on every change, until stopped. Native's own poll by default, since a
 * test through `gpuix-svelte/test` alone never loads window.ts; window.ts replaces it with the poll
 * `window_size` shares, guarded against a Windows file dialog.
 */
let observe_viewport: ViewportObserver = (callback) => observeWindowSize(native as unknown as WindowSizeHost | null, callback);
let stop_viewport: (() => void) | null = null;
let viewport: Viewport | null = null;

/** What `window_size` reads before any window exists. */
const NO_WINDOW: Viewport = { width: 800, height: 600 };

/** The text field with focus, if any — what `editing` on a window key event reports. */
let focused_input: ShadowNode | null = null;

/** The node `create_root` made, where `portal` elements go natively. */
let root_node: ShadowNode | null = null;

/**
 * `portal` nodes stay where Svelte put them in the shadow tree but hang off the root
 * natively, so paint order (document order in GPUI) puts them on top; an ancestor's
 * destroy never reaches them, so `commit` retires them itself.
 */
let portals = new Set<ShadowNode>();

/** Portals met while materialising a subtree, appended once that subtree is attached. */
let pending_portals: ShadowNode[] = [];

/** Native calls on a node whose `createElement` is still queued, run once the batch has shipped. */
let after_commit: Array<() => void> = [];

const is_portal = (n: ShadowNode) => {
	const flag = n.attrs.portal;
	return flag != null && flag !== false && flag !== 'false';
};

/**
 * Monotonic across remounts on purpose: `render_hot` builds a fresh tree while the old
 * GPUI nodes may still exist, and reused ids would collide with them.
 */
let next_id = 0;
let dirty = false;
let auto_commit = false;
let commit_scheduled = false;

const warned_tags = new Set<string>();

/**
 * Svelte deep-proxies a plain object put in `$state`, so a node a component holds would stop being itself; one with its
 * own prototype is left alone, as a DOM node is. Being an `EventTarget` to `instanceof` also has `$state.snapshot`
 * return the node as it is, where it would otherwise clone the whole shadow tree under it.
 */
const SHADOW_NODE: object = Object.freeze(Object.create(EventTarget.prototype));

/**
 * Window-level key and selection events arrive on whatever id `setWindowKeyEvents` and
 * `setWindowSelectionChange` were given, so
 * one pseudo node, never materialised, holds their listeners under that id.
 */
const window_node = node('window' as NodeKind, 'window', '');

/** Tab moves focus after every handler had its say, as `@gpuix/react` and `@gpuix/solid` do. */
let tab_navigation = true;

const KEY_EVENTS = new Set(['keyDown', 'keyUp', 'windowKeyDown', 'windowKeyUp']);

type KeystrokeFlags = { id: number | undefined; prevented: boolean; stopped: boolean };

// Native emits one keystroke's element events and then its window event back to back,
// so only the latest keystroke needs flags.
let keystroke: KeystrokeFlags = { id: undefined, prevented: false, stopped: false };

/** Open overlays, the top one last. */
let layers: DismissLayer[] = [];

/**
 * GPUI's X11 client reports a held key's repeats as fresh presses, with no release in between. So on Linux an
 * Escape with none since the last one is a repeat; only for this long, in case the release went to another window.
 */
const REPEAT_MS = 1000;
let escape_down = -Infinity;
const untold_repeats = () => globalThis.process?.platform === 'linux';

const NO_RULES: readonly StyleRule[] = [];

/** `<html>`, which a window has none of: what `:root` and `html` rules match, and the parent of the root element. */
const HTML_NODE: MatchNode = { kind: 'element', name: 'html', attrs: {}, parent: null, prev: null, next: null, first: null };

/** A node's classes, parsed again only when its `class` changed. */
function classes_of(el: MatchNode): ReadonlySet<string> {
	const n = el as ShadowNode;
	const value = n.attrs.class;
	if (n.class_src !== value) {
		n.class_src = value;
		n.class_set = typeof value === 'string' && value !== '' ? new Set(value.split(/[ \t\n\f\r]+/).filter(Boolean)) : NO_CLASSES;
	}
	return n.class_set ?? NO_CLASSES;
}
const NO_CLASSES: ReadonlySet<string> = new Set();

/** What selectors match against: the focused element, the root element (`body`) and `<html>` above it. */
const env: MatchEnv = { focused: null, root: null, html: HTML_NODE, classes: classes_of };

/** The style `create_root` gave the root element, under whatever `html`, `:root` and `body` rules add. */
let root_base: GpuiStyle | null = null;

/** The sheets as the live tree was last styled against, so a new or reloaded sheet restyles it once. */
let styled_version = -1;

/** For tests and the benchmark: elements styled, and how many of those an invalidation asked for. */
const counters = { restyles: 0, invalidated: 0, commits: 0 };
export const style_counters = () => ({ ...counters });
/** For tests: every element's last style, as shipped, once `inspect_styles(true)` has run. */
let style_log: WeakMap<ShadowNode, GpuiStyle> | null = null;
export function inspect_styles(on: boolean) {
	style_log = on ? new WeakMap() : null;
}
export const style_of = (n: ShadowNode): GpuiStyle | null => style_log?.get(n) ?? null;

export function reset_style_counters() {
	counters.restyles = 0;
	counters.invalidated = 0;
	counters.commits = 0;
}

/**
 * file -> its `:root` rules, files in the order they first evaluated, which is where a browser's cascade keeps a sheet.
 * `mount` is the mount a hot file declared them for, null for a file that evaluates once.
 */
const root_sheets = new Map<string, { rules: RootRule[]; mount: number | null }>();
let mounts = 0;

/** A `:root` rule under `@media` keeps the window observed while no element depends on its size. */
let root_media = false;

/** A variable changed, and the next commit restyles what reads one. */
let vars_moved = false;

/** Elements whose style read a variable from an ancestor that has since changed, restyled once by the next commit however many variables did. */
let stale = new Set<ShadowNode>();

/** A reload evaluates the files it changed before it remounts, and a commit in between would restyle the outgoing tree against their `:root` rules, reporting each variable the edit removed. */
let remounting = false;

let on_dirty: (() => void) | null = null;

/** How the frame loop hears of a mutation made between its ticks (a timer, a fetch), which a display-link wake never reports. */
export function set_on_dirty(callback: (() => void) | null) {
	on_dirty = callback;
}

/** Removals queue no op of their own, so they have to raise the flag themselves. */
function mark_dirty() {
	if (!dirty) on_dirty?.();
	dirty = true;

	if (!auto_commit || commit_scheduled) return;
	commit_scheduled = true;
	// A microtask, so Svelte's effects finish emitting and the batch ships whole.
	queueMicrotask(() => {
		commit_scheduled = false;
		try {
			if (dirty) commit();
		} catch (error) {
			// Nothing else wraps this one, and an escaped throw here is an
			// uncaughtException that takes the whole process down.
			console.error('[gpuix-svelte] commit failed:', error);
		}
	});
}

function emit(op: Mutation) {
	queue.push(op);
	mark_dirty();
}

function node(kind: NodeKind, name: string, data: string): ShadowNode {
	return Object.assign(Object.create(SHADOW_NODE) as ShadowNode, {
		kind,
		name,
		data,
		attrs: {},
		listeners: new Map(),
		nativeId: null,
		textId: null,
		boxless: false,
		vars: null,
		uses_vars: false,
		uses_media: false,
		class_src: undefined,
		class_set: null,
		own_color: undefined,
		live: false,
		attached: false,
		parent: null,
		first: null,
		last: null,
		prev: null,
		next: null
	});
}

function link(parent: ShadowNode, child: ShadowNode, anchor: ShadowNode | null) {
	child.parent = parent;

	if (anchor == null) {
		child.prev = parent.last;
		child.next = null;
		if (parent.last) parent.last.next = child;
		else parent.first = child;
		parent.last = child;
	} else {
		child.prev = anchor.prev;
		child.next = anchor;
		if (anchor.prev) anchor.prev.next = child;
		else parent.first = child;
		anchor.prev = child;
	}
}

function unlink(child: ShadowNode) {
	const parent = child.parent;
	if (!parent) return;

	if (child.prev) child.prev.next = child.next;
	else parent.first = child.next;

	if (child.next) child.next.prev = child.prev;
	else parent.last = child.prev;

	child.parent = null;
	child.prev = null;
	child.next = null;
}

const is_blank = (s: string | null | undefined) => s == null || s.trim() === '';

/**
 * What Svelte names the element it puts around a component given style props (`<Card --accent="red" />`): `<g>` where it takes
 * the markup for SVG, which is inside a `<text>` or an `<svg>` and in a fragment whose own elements are all one or the other.
 */
const STYLE_PROPS = new Set(['svelte-css-wrapper', 'g']);

/** That element declares variables and has no box (`display: contents` in a browser), so it never gets a native node and its children are natively its parent's. */
const is_boxless = (n: ShadowNode) => n.boxless;

/**
 * Fragments are never children (every insert splats them), so a fragment parent
 * means "not attached to anything native yet".
 */
function native_parent_of(parent: ShadowNode | null) {
	while (parent && is_boxless(parent)) parent = parent.parent;
	return parent && parent.kind === 'element' ? parent : null;
}

/** A boxless node is the one virtual node with children, which stand in its place. A portal is not in this parent's native list. */
function first_native_from(cursor: ShadowNode | null): ShadowNode | null {
	for (let n = cursor; n !== null; n = n.next) {
		if (is_boxless(n)) {
			const inside = first_native_from(n.first);
			if (inside) return inside;
		} else if (n.nativeId !== null && n.attached && !is_portal(n)) return n;
	}
	return null;
}

/** Past the last child of a boxless parent, the next native node is whatever follows that parent. */
function first_native_after(n: ShadowNode) {
	for (let at: ShadowNode | null = n; at; at = at.parent && is_boxless(at.parent) ? at.parent : null) {
		const found = first_native_from(at.next);
		if (found) return found;
	}
	return null;
}

const BUTTON_ATTRS = new Set(['role', 'tabindex', 'tabIndex', 'disabled']);

const is_disabled = (el: ShadowNode) => el.attrs.disabled != null && el.attrs.disabled !== false && el.attrs.disabled !== 'false';

/** `<button>` is a div with what a browser's has for free: the role, a tab stop, and Enter or Space as a click. */
function button_defaults(el: ShadowNode) {
	if (el.name !== 'button' || el.nativeId === null) return;
	if (!('role' in el.attrs)) emit(['setCustomProp', el.nativeId, 'role', 'button']);
	if (!('tabindex' in el.attrs) && !('tabIndex' in el.attrs)) emit(['setCustomProp', el.nativeId, 'tabIndex', is_disabled(el) ? null : 0]);
}

function map_tag(name: string) {
	if (GPUI_TAGS.has(name)) return name;
	if (name === 'button') return 'div';
	if (!warned_tags.has(name)) {
		warned_tags.add(name);
		console.warn(`[gpuix-svelte] <${name}> has no GPUI equivalent — rendering it as <div>.`);
	}
	return 'div';
}

const media_ok = (media: string[]) => {
	// Whether or not it holds now, the element depends on the window's size from here on.
	media_read = true;
	return media_active(media, current_viewport());
};

/** The rules that match `el`, in cascade order; the root element takes the `html` and `:root` rules under its own. */
function matched(el: ShadowNode): Matched {
	if (sheets_version() === 0 && el !== root_node) return NO_MATCH;
	return match_rules(el, env, media_ok, el === root_node);
}

/** The size the first `@media` rule starts observing; the observer's first report is synchronous. */
function current_viewport(): Viewport {
	if (viewport === null && stop_viewport === null && native !== null) {
		stop_viewport = observe_viewport(on_viewport);
	}
	return viewport ?? NO_WINDOW;
}

/** A size change restyles the dependent nodes only when some query answers differently for it. */
function on_viewport(size: Viewport) {
	if (viewport !== null && viewport.width === size.width && viewport.height === size.height) return;
	const before = viewport;
	viewport = { width: size.width, height: size.height };
	if (before === null || !media_changed(before, viewport)) return;
	if (root_media) cascade_root_vars();
	for (const n of media_nodes) {
		if (n.nativeId !== null) apply_style(n);
	}
}

function vars_changed() {
	vars_moved = true;
	mark_dirty();
}

function cascade_root_vars() {
	const vars = new Map<string, string>();
	const important = new Map<string, string>();
	root_media = false;
	for (const sheet of root_sheets.values()) {
		for (const rule of sheet.rules) {
			if (rule.media) {
				root_media = true;
				if (!media_active(rule.media, current_viewport())) continue;
			}
			for (const [name, value] of Object.entries(rule.vars)) vars.set(name, value);
			for (const [name, value] of Object.entries(rule.important ?? {})) important.set(name, value);
		}
	}
	if (define_sheet_vars(vars, important)) vars_changed();
}

function stop_viewport_observer() {
	stop_viewport?.();
	stop_viewport = null;
	viewport = null;
}

function track_media(el: ShadowNode) {
	el.uses_media = media_read;
	if (media_read) media_nodes.add(el);
	else media_nodes.delete(el);
}

function hitbox_root(el: ShadowNode) {
	for (let p = el.parent; p; p = p.parent) {
		if (p.kind === 'element' && p.attrs.hitbox === 'self') return p;
	}
	return null;
}

function descends(n: ShadowNode, ancestor: ShadowNode) {
	for (let p = n.parent; p; p = p.parent) if (p === ancestor) return true;
	return false;
}

/**
 * Under a `hitbox="self"` ancestor, anything that neither listens, takes input nor
 * scrolls must not occlude it — a painted badge or thumbnail would swallow the click.
 */
function shielded(el: ShadowNode, style: GpuiStyle) {
	if (INTERACTIVE_TAGS.has(el.name) || el.name === 'button') return false;
	for (const event of el.listeners.keys()) if (!PASSIVE_EVENTS.has(event)) return false;
	if ('tabIndex' in el.attrs || 'tabindex' in el.attrs || 'autoFocus' in el.attrs || 'autofocus' in el.attrs) return false;
	if (style.overflow === 'scroll' || style.overflowY === 'scroll' || style.overflowX === 'scroll') return false;
	return hitbox_root(el) !== null;
}

/** `<svg>` takes no `color` from its parent natively, so the nearest ancestor's is copied in. */
function inherit_color(el: ShadowNode, style: GpuiStyle) {
	for (let p = el.parent; p; p = p.parent) {
		if (p.kind !== 'element') continue;
		const m = matched(p);
		const color = build_style(p.attrs, p === root_node ? [{ pseudo: null, style: root_base ?? {} }, ...m.rules] : m.rules, p, m.important).color;
		if (used_css_vars()) el.uses_vars = true;
		if (color !== undefined) {
			style.color = color;
			return;
		}
	}
}

/** What GPUI can focus: a text field, a button, anything with a tab stop. */
const focusable = (n: ShadowNode) => TEXT_INPUTS.has(n.name) || n.name === 'button' || 'tabindex' in n.attrs || 'tabIndex' in n.attrs;

/** Some rule reads `:focus` or `:focus-within`, so what GPUI can focus reports focus and blur. */
const focus_tracked = () => get_index().focus;

/** Asks every live focusable for focus and blur, once a rule that reads them loads after the tree is up. */
function track_focus() {
	if (!focus_tracked()) return;
	for (const n of by_id.values()) {
		if (n.kind !== 'element' || !focusable(n) || TEXT_INPUTS.has(n.name)) continue;
		for (const type of ['focus', 'blur']) if (!n.listeners.has(type)) emit(['setEventListener', n.nativeId!, type, true]);
	}
}

/** GPUI moved focus: `:focus` on the two elements and `:focus-within` on their ancestors read it. */
function focus_moved(target: ShadowNode, gained: boolean) {
	const before = env.focused as ShadowNode | null;
	if (gained) env.focused = target;
	else if (env.focused === target) env.focused = null;
	if (env.focused === before) return;
	if (before) invalidate(before, ['focus'], true);
	if (env.focused) invalidate(env.focused as ShadowNode, ['focus'], true);
}

/** Restyles the element at the next commit, once however many changes asked for it. */
function restyle_later(n: ShadowNode) {
	if (n.nativeId === null || !n.live || n.kind !== 'element') return;
	if (!stale.has(n)) counters.invalidated++;
	stale.add(n);
	mark_dirty();
}

/** Index keys (`*`, `html`, `.class`, `#id`, a tag), sorted by kind so an element is checked against them by its own few names. */
interface KeySet {
	any: boolean;
	html: boolean;
	classes: Set<string>;
	ids: Set<string>;
	tags: Set<string>;
}

function key_set(keys: Iterable<string>): KeySet {
	const set: KeySet = { any: false, html: false, classes: new Set(), ids: new Set(), tags: new Set() };
	for (const key of keys) {
		if (key === '*') set.any = true;
		else if (key === 'html') set.html = true;
		else if (key[0] === '.') set.classes.add(key.slice(1));
		else if (key[0] === '#') set.ids.add(key.slice(1));
		else set.tags.add(key);
	}
	return set;
}

/** Whether `n` is in a bucket one of these index keys names, which every rule that can match it sits in. */
function has_any_key(n: ShadowNode, keys: KeySet): boolean {
	if (keys.any) return true;
	if (n === root_node && keys.html) return true;
	if (keys.tags.size > 0 && keys.tags.has(n === root_node ? 'body' : n.name.toLowerCase())) return true;
	if (keys.ids.size > 0 && typeof n.attrs.id === 'string' && keys.ids.has(n.attrs.id)) return true;
	if (keys.classes.size > 0) for (const c of classes_of(n)) if (keys.classes.has(c)) return true;
	return false;
}

const element_parent = (n: ShadowNode) => (n.parent !== null && n.parent.kind === 'element' ? n.parent : null);

function prev_sibling_element(n: ShadowNode) {
	for (let s = n.prev; s; s = s.prev) if (s.kind === 'element') return s;
	return null;
}

function next_sibling_element(n: ShadowNode) {
	for (let s = n.next; s; s = s.next) if (s.kind === 'element') return s;
	return null;
}

function each_child_element(n: ShadowNode, visit: (c: ShadowNode) => void) {
	for (let c = n.first; c; c = c.next) if (c.kind === 'element') visit(c);
}

function each_descendant(n: ShadowNode, visit: (c: ShadowNode) => void) {
	for (let c = n.first; c; c = c.next) {
		if (c.kind !== 'element') continue;
		visit(c);
		each_descendant(c, visit);
	}
}

/** Visits what `path` (steps as `selector.ts` names them) reaches from `n`, the subjects of the rules that depend on `n` there. */
function walk(n: ShadowNode, path: string, at: number, visit: (n: ShadowNode) => void) {
	if (at === path.length) {
		visit(n);
		return;
	}
	const next = (m: ShadowNode) => walk(m, path, at + 1, visit);
	switch (path[at]) {
		case 'd':
			each_descendant(n, next);
			break;
		case 'c':
			each_child_element(n, next);
			break;
		case 'x': {
			const s = next_sibling_element(n);
			if (s) next(s);
			break;
		}
		case 'n':
			for (let s = next_sibling_element(n); s; s = next_sibling_element(s)) next(s);
			break;
		case 'y': {
			const s = prev_sibling_element(n);
			if (s) next(s);
			break;
		}
		case 'b':
			for (let s = prev_sibling_element(n); s; s = prev_sibling_element(s)) next(s);
			break;
		case 'p': {
			const parent = element_parent(n);
			if (parent) next(parent);
			break;
		}
		case 's':
			next(n);
		// falls through
		case 'a':
			for (let a = element_parent(n); a; a = element_parent(a)) next(a);
			break;
	}
}

/**
 * Something about `el` that selectors read changed (`keys`, as `selector.ts` names them): restyles each element that
 * a rule depending on it there can now match differently, and nothing else. `changed` says `el` itself is what changed
 * (an attribute), so a rule on it restyles it whatever it is keyed by, its keys being what moved.
 */
function invalidate(el: ShadowNode, keys: Iterable<string>, changed = false) {
	if (root_node === null) return;
	const deps = get_index().deps;
	if (deps.size === 0) return;
	// path -> the index keys of the rules there, so each path is walked once however many keys reach it.
	const paths = new Map<string, Set<string>>();
	for (const key of keys) {
		const found = deps.get(key);
		if (!found) continue;
		for (const [path, rule_keys] of found) {
			const into = paths.get(path);
			if (into) for (const k of rule_keys) into.add(k);
			else paths.set(path, new Set(rule_keys));
		}
	}
	for (const [path, rule_keys] of paths) {
		if (path === '' && changed) {
			restyle_later(el);
			continue;
		}
		const keys = key_set(rule_keys);
		walk(el, path, 0, (n) => {
			if (!stale.has(n) && has_any_key(n, keys)) restyle_later(n);
		});
	}
}

/** The keys an attribute change touches: the attribute, and for `class` and `id` what each one named before and after. */
function attr_keys(name: string, before: unknown, after: unknown): string[] {
	const attr = name.toLowerCase();
	const keys = [`a:${attr}`];
	if (attr === 'class') {
		const split = (v: unknown) => new Set(typeof v === 'string' ? v.split(/[ \t\n\f\r]+/).filter(Boolean) : []);
		const was = split(before);
		const now = split(after);
		for (const c of was) if (!now.has(c)) keys.push(`c:${c}`);
		for (const c of now) if (!was.has(c)) keys.push(`c:${c}`);
	} else if (attr === 'id') {
		if (typeof before === 'string') keys.push(`i:${before}`);
		if (typeof after === 'string') keys.push(`i:${after}`);
	}
	return keys;
}

/** The keys an element is matched by, for what its arrival or departure changes around it. */
function element_keys(el: ShadowNode): string[] {
	const keys = ['*', `t:${el === root_node ? 'body' : el.name.toLowerCase()}`];
	for (const c of classes_of(el)) keys.push(`c:${c}`);
	for (const name in el.attrs) keys.push(`a:${name.toLowerCase()}`);
	if (typeof el.attrs.id === 'string') keys.push(`i:${el.attrs.id}`);
	return keys;
}

/** Only the steps that leave `n`'s own subtree: what it holds is styled by its own materialize, or by the move that carries it. */
function invalidate_outward(el: ShadowNode, keys: Iterable<string>) {
	const deps = get_index().deps;
	const outward = new Map<string, Set<string>>();
	for (const key of keys) {
		const found = deps.get(key);
		if (!found) continue;
		for (const [path, rule_keys] of found) {
			if (path === '' || path[0] === 'd' || path[0] === 'c') continue;
			const into = outward.get(path);
			if (into) for (const k of rule_keys) into.add(k);
			else outward.set(path, new Set(rule_keys));
		}
	}
	for (const [path, rule_keys] of outward) {
		const keys = key_set(rule_keys);
		walk(el, path, 0, (n) => {
			if (n !== el && !stale.has(n) && has_any_key(n, keys)) restyle_later(n);
		});
	}
}

/**
 * `n` arrived under its parent, or is about to leave it: what reads `n` from beside or above it, which element comes
 * first, last or right before another there, and whether the parent is empty may all change. Called before `n`
 * leaves and after it arrives, so the siblings it had and the ones it has are both seen.
 */
function invalidate_around(n: ShadowNode) {
	if (root_node === null || n.kind === 'comment' || n.kind === 'fragment') return;
	const parent = n.parent;
	if (n.kind === 'text') {
		if (parent && parent.kind === 'element') invalidate(parent, ['empty']);
		return;
	}
	if (get_index().deps.size === 0) return;
	invalidate_outward(n, element_keys(n));
	const before = prev_sibling_element(n);
	const after = next_sibling_element(n);
	// The element after `n` has a different one right before it, and the one before has a different one after it.
	if (after) invalidate(after, before === null ? ['adj', 'first', 'nth'] : ['adj', 'nth']);
	if (before) invalidate(before, after === null ? ['adjn', 'last', 'nth'] : ['adjn', 'nth']);
	// An `:nth-child()` counts every sibling, and one arriving or leaving moves the count of each after it, and the `-last-` count of each before.
	if (get_index().deps.has('nth')) {
		for (let s = after && next_sibling_element(after); s; s = next_sibling_element(s)) invalidate(s, ['nth']);
		for (let s = before && prev_sibling_element(before); s; s = prev_sibling_element(s)) invalidate(s, ['nth']);
	}
	if (parent && parent.kind === 'element') invalidate(parent, ['empty']);
}

/** A subtree moved under another parent: whatever its elements match through their ancestors may differ now. */
function restyle_tree(n: ShadowNode) {
	if (n.kind !== 'element') return;
	restyle_later(n);
	each_descendant(n, restyle_later);
}

/**
 * Only an element whose style read a variable can come out different, and a declaring element may hold most of the app.
 * Left to the commit, because Svelte writes a style prop or a `style:` directive one variable at a time.
 */
function restyle_readers(n: ShadowNode) {
	if (n.uses_vars && n.nativeId !== null) {
		stale.add(n);
		mark_dirty();
	}
	for (let c = n.first; c; c = c.next) restyle_readers(c);
}

function apply_style(el: ShadowNode) {
	if (is_boxless(el)) {
		if (declare_vars(el, NO_RULES)) restyle_readers(el);
		return;
	}
	if (el.nativeId === null) return;
	stale.delete(el);
	counters.restyles++;
	media_read = false;
	const m = matched(el);
	const rules = el === root_node ? [{ pseudo: null, style: root_base ?? {} } as StyleRule, ...m.rules] : m.rules;
	if (declare_vars(el, rules)) for (let c = el.first; c; c = c.next) restyle_readers(c);
	const style = build_style(el.attrs, rules, el, m.important);
	el.uses_vars = used_css_vars();

	if (style.pointerEvents === undefined && shielded(el, style)) style.pointerEvents = 'none';

	if (el.name === 'svg') {
		if (style.color === undefined) {
			// The ancestor whose colour it takes is tracked itself, and its restyle sweeps the <svg>.
			const own = media_read;
			inherit_color(el, style);
			media_read = own;
			inheriting_svgs.add(el);
		} else {
			inheriting_svgs.delete(el);
		}
	}
	// Before the `<svg>` sweep below, whose nested calls reset the flag.
	track_media(el);

	if (el.name !== 'svg' && style.color !== el.own_color) {
		// Only a new colour changes what an `<svg>` below inherits, and a drag restyles its panel every frame.
		el.own_color = style.color;
		if (el.first) {
			for (const svg of inheriting_svgs) {
				if (svg.nativeId !== null && descends(svg, el)) apply_style(svg);
			}
		}
	}

	style_log?.set(el, style);
	emit(['setStyle', el.nativeId, style]);

	if (m.before.length > 0 || m.after.length > 0 || generated.has(el)) {
		draw_generated(el, 'before', m.before);
		draw_generated(el, 'after', m.after);
	}
}

/** A `::before` or `::after` drawn as a native node of its element's: text, or a bare box for `content: ""`. */
interface Generated {
	/** The element's native id it was made under, so one destroyed with its element is never reused. */
	owner: number;
	id: number;
	box: boolean;
	text: string;
}
const generated = new WeakMap<ShadowNode, { before?: Generated; after?: Generated }>();
/** What draws its own content, and so has no `::before` or `::after`, as in a browser. */
const NO_GENERATED = new Set(['input', 'textarea', 'img', 'svg', 'code', 'diff', 'markdown', 'virtual-list']);

function generated_of(el: ShadowNode, which: 'before' | 'after'): Generated | undefined {
	const g = generated.get(el)?.[which];
	return g && g.owner === el.nativeId ? g : undefined;
}

const attr_text = (value: unknown) => (value == null || value === false ? '' : value === true ? '' : String(value));

/** For tests: the native id of an element's `::before` or `::after`, if it draws one. */
export const generated_id = (el: ShadowNode, which: 'before' | 'after') => generated_of(el, which)?.id ?? null;

function draw_generated(el: ShadowNode, which: 'before' | 'after', entries: Entry[]) {
	const owner = el.nativeId!;
	let existing = generated_of(el, which);
	const normal: StyleRule[] = [];
	const important: StyleRule[] = [];
	let content: SheetRule['content'] = undefined;
	if (!NO_GENERATED.has(el.name)) {
		for (const { rule } of entries) {
			(rule.important ? important : normal).push(rule);
			if (!rule.important && rule.content !== undefined) content = rule.content;
		}
	}
	if (content == null) {
		if (existing) {
			emit(['destroyElement', existing.id]);
			delete generated.get(el)![which];
		}
		return;
	}
	const text = content.map((part) => (typeof part === 'string' ? part : attr_text(el.attrs[part.attr]))).join('');
	const box = text === '';
	if (existing && existing.box !== box) {
		emit(['destroyElement', existing.id]);
		existing = undefined;
	}
	if (!existing) {
		existing = { owner, id: ++next_id, box, text: '' };
		emit(['createElement', existing.id, box ? 'div' : 'text']);
		const first = which === 'before' ? first_native_from(el.first) : null;
		const after = which === 'before' ? (generated_of(el, 'after') ?? null) : null;
		const anchor = first?.nativeId ?? after?.id ?? null;
		emit(anchor === null ? ['appendChild', owner, existing.id] : ['insertBefore', owner, existing.id, anchor]);
		let slots = generated.get(el);
		if (!slots || Object.values(slots).every((g) => g.owner !== owner)) generated.set(el, (slots = {}));
		slots[which] = existing;
	}
	if (!box && existing.text !== text) {
		emit(['setText', existing.id, text]);
		existing.text = text;
	}
	emit(['setStyle', existing.id, build_style({}, normal, el, important)]);
}

function unbox(el: ShadowNode) {
	if (el.boxless) return el;
	el.boxless = true;
	const id = el.nativeId;
	// Svelte keeps a template out of the tree until what it awaits has settled, so this is only for a wrapper that went up as a `<div>` first.
	if (id !== null) {
		by_id.delete(id);
		el.nativeId = null;
		el.attached = false;
		attach(el);
		emit(['destroyElement', id]);
	}
	apply_style(el);
	return el;
}

function restyle_subtree(el: ShadowNode) {
	for (let c = el.first; c; c = c.next) {
		if (c.kind === 'element' && c.nativeId !== null) apply_style(c);
		restyle_subtree(c);
	}
}

/** `portal` toggled on a live node: GPUI reparents on the next appendChild/insertBefore. */
function reparent(el: ShadowNode) {
	if (!is_portal(el)) portals.delete(el);
	if (el.nativeId === null || !el.attached || !el.live) return;
	attach(el);
	attach_portals();
	rewrap_beside(el.prev, el.next);
}

const prop_name = (key: string) => PROP_ALIASES.get(key.toLowerCase()) ?? key;

/** As HTML reads a boolean attribute, `readonly`, `readonly=""` and `readonly="readonly"` are all true; `"false"` is not. */
function normalize_prop(name: string, value: unknown) {
	if (BOOLEAN_PROPS.has(name)) return typeof value === 'string' ? value !== 'false' : Boolean(value);
	if (!NUMBER_PROPS.has(name)) return value;
	const blank = typeof value === 'string' && value.trim() === '';
	// A bare `tabindex` has always meant a tab stop here, and a `<button>` that carries one skips its default 0.
	if (blank && name === 'tabIndex') return 0;
	const number = blank ? NaN : Number(value);
	if (Number.isFinite(number)) return number;
	if (!warned_props.has(name)) {
		warned_props.add(name);
		console.warn(`[gpuix-svelte] ${name}="${String(value)}" is not a number, so it is left unset`);
	}
	return null;
}

function apply_prop(el: ShadowNode, key: string, value: unknown) {
	const name = prop_name(key);
	if (BUILT_IN_TYPES.has(map_tag(el.name)) && !UNIVERSAL_PROPS.has(name)) return;
	if (el.nativeId === null) return;
	emit(['setCustomProp', el.nativeId, name, value === null ? null : normalize_prop(name, value)]);
}

function real_sibling(from: ShadowNode | null, dir: 'prev' | 'next') {
	for (let s = from; s; s = s[dir]) {
		if (s.kind === 'comment' || (s.kind === 'text' && is_blank(s.data)) || is_portal(s)) continue;
		return s;
	}
	return null;
}

// Native searches, selects and copies adjacent text leaves as one run, which a wrapper would split, so text beside text stays bare and unlabelled.
const wants_wrapper = (n: ShadowNode) =>
	native_parent_of(n.parent)?.name !== 'text' && real_sibling(n.prev, 'prev')?.kind !== 'text' && real_sibling(n.next, 'next')?.kind !== 'text';

/** Rebuilds a live text node whose neighbours changed, so its wrapper matches `wants_wrapper` again. */
function rewrap(n: ShadowNode | null) {
	if (n === null || n.kind !== 'text' || n.nativeId === null || !n.attached || !n.live) return;
	if ((n.textId !== null) === wants_wrapper(n)) return;
	emit(['destroyElement', n.nativeId]);
	by_id.delete(n.nativeId);
	n.nativeId = null;
	n.textId = null;
	n.attached = false;
	materialize(n);
	attach(n);
}

const rewrap_beside = (prev: ShadowNode | null, next: ShadowNode | null) => {
	rewrap(real_sibling(prev, 'prev'));
	rewrap(real_sibling(next, 'next'));
};

/** An element with no attributes still takes a rule keyed by its tag or by none, as a global sheet's are. */
function bare_rules(n: ShadowNode) {
	const idx = get_index();
	return n === root_node || idx.any.length > 0 || idx.tags.has(n.name.toLowerCase());
}

/** Idempotent. */
function materialize(n: ShadowNode) {
	if (n.kind === 'comment' || n.kind === 'fragment') return;

	if (n.nativeId === null && !is_boxless(n)) {
		if (n.kind === 'text') {
			// Blank text is only an anchor, so it stays virtual and
			// doesn't occupy a slot in GPUI's flex layout.
			if (is_blank(n.data)) return;

			n.nativeId = ++next_id;
			by_id.set(n.nativeId, n);
			emit(['createElement', n.nativeId, 'text']);
			if (!wants_wrapper(n)) {
				emit(['setText', n.nativeId, n.data]);
				return;
			}
			// Native labels only a `text` holding no string of its own, so text outside a `<text>` gets one around it or screen readers never hear it.
			n.textId = ++next_id;
			emit(['createElement', n.textId, 'text']);
			emit(['setText', n.textId, n.data]);
			emit(['appendChild', n.nativeId, n.textId]);
			return;
		}

		n.nativeId = ++next_id;
		by_id.set(n.nativeId, n);
		emit(['createElement', n.nativeId, map_tag(n.name)]);

		if (Object.keys(n.attrs).length > 0 || hitbox_root(n) !== null || bare_rules(n)) apply_style(n);
		for (const key of Object.keys(n.attrs)) {
			if (STYLE_ATTRS.has(key) || RENDERER_ATTRS.has(key)) continue;
			apply_prop(n, key, n.attrs[key]);
		}

		for (const type of n.listeners.keys()) {
			emit(['setEventListener', n.nativeId, type, true]);
		}
		if (TEXT_INPUTS.has(n.name) || (focus_tracked() && focusable(n))) {
			for (const type of ['focus', 'blur']) {
				if (!n.listeners.has(type)) emit(['setEventListener', n.nativeId, type, true]);
			}
		}
		if (n.name === 'button') {
			button_defaults(n);
			if (!n.listeners.has('keyDown')) emit(['setEventListener', n.nativeId, 'keyDown', true]);
		}
	}

	for (let c = n.first; c; c = c.next) {
		materialize(c);
		if (c.nativeId !== null && !c.attached) attach(c);
	}
}

function attach(n: ShadowNode) {
	if (is_boxless(n)) {
		// Last first, so each child finds the one after it already in its new place.
		for (let c = n.last; c; c = c.prev) attach(c);
		return;
	}
	if (n.nativeId === null) return;

	if (is_portal(n)) {
		pending_portals.push(n);
		return;
	}

	const np = native_parent_of(n.parent);
	if (np === null || np.nativeId === null) return;

	const before = first_native_after(n)?.nativeId ?? generated_of(np, 'after')?.id ?? null;
	emit(before !== null ? ['insertBefore', np.nativeId, n.nativeId, before] : ['appendChild', np.nativeId, n.nativeId]);
	n.attached = true;
}

/**
 * After the subtree they sit in is attached — an app root materialising would
 * otherwise append its portals before itself. Always appended, so later ones paint on top.
 */
function attach_portals() {
	for (const n of pending_portals) {
		if (n.nativeId === null || root_node === null || root_node.nativeId === null) continue;
		emit(['appendChild', root_node.nativeId, n.nativeId]);
		n.attached = true;
		portals.add(n);
	}
	pending_portals = [];
}

function set_live(n: ShadowNode, value: boolean) {
	if (n.live === value) return;
	n.live = value;
	for (let c = n.first; c; c = c.next) set_live(c, value);
}

type Nodes = { fragment: ShadowNode; element: ShadowNode; text: ShadowNode; comment: ShadowNode };
type GpuixSvelteRenderer = ReturnType<typeof createRenderer<Nodes>>;

const renderer: GpuixSvelteRenderer = createRenderer<Nodes>({
	createFragment: () => node('fragment', '', ''),
	createElement: (name) => node('element', name, ''),
	createText: (data) => node('text', '', data),
	createComment: (data) => node('comment', '', data),

	getNodeType: (n) => n.kind,

	// Load-bearing for comments too: `first_child` skips a leading comment
	// only when this returns '', and `set_text` seeds its diff cache from it.
	getText: (n) => n.data,

	getAttribute(el, name) {
		const value = el.attrs[name];
		if (value == null) return null;
		return typeof value === 'string' ? value : String(value);
	},

	setAttribute(el, key, value) {
		if (value == null) {
			renderer.removeAttribute(el, key);
			return;
		}
		// Svelte sets the whole `class` and `style` again whenever the effect around them runs, and a restyle ships a native `setStyle`.
		if (STYLE_ATTRS.has(key) && typeof value === 'string' && el.attrs[key] === value) return;

		// Keep the raw string: Svelte reads `style` back (a style prop's wrapper
		// builds on it), so it must round-trip byte for byte.
		const before = el.attrs[key];
		el.attrs[key] = value;
		if (el.live && key !== 'style') invalidate(el, attr_keys(key, before, value), true);

		// A live element's class change restyles through the rules that name the class, at the next commit.
		if (STYLE_ATTRS.has(key) && !(key === 'class' && el.live && root_node !== null)) apply_style(el);
		else if (key === 'portal') reparent(el);
		else if (RENDERER_ATTRS.has(key)) restyle_subtree(el);
		else {
			apply_prop(el, key, value);
			if (BUTTON_ATTRS.has(key)) button_defaults(el);
			if (FOCUS_ATTRS.has(key) && hitbox_root(el) !== null) apply_style(el);
		}
	},

	removeAttribute(el, name) {
		if (!(name in el.attrs)) return;
		const before = el.attrs[name];
		delete el.attrs[name];
		if (el.live && name !== 'style') invalidate(el, attr_keys(name, before, undefined), true);

		if (STYLE_ATTRS.has(name) && !(name === 'class' && el.live && root_node !== null)) apply_style(el);
		else if (name === 'portal') reparent(el);
		else if (RENDERER_ATTRS.has(name)) restyle_subtree(el);
		else {
			apply_prop(el, name, null);
			if (BUTTON_ATTRS.has(name)) button_defaults(el);
			if (FOCUS_ATTRS.has(name) && hitbox_root(el) !== null) apply_style(el);
		}
	},

	hasAttribute: (el, name) => name in el.attrs,

	// Svelte hands this only text nodes, but `renderer` is public and one type covers every kind, so an element keeps its native node.
	setText(n, text) {
		if (n.live && n.kind === 'text' && (n.data === '') !== (text === '') && n.parent?.kind === 'element') invalidate(n.parent, ['empty']);
		n.data = text;

		if (n.nativeId !== null) {
			// Going blank has to give the id back, or the node keeps its slot in
			// GPUI's flex layout — the same reason blank text never gets one.
			if (n.kind === 'text' && is_blank(text)) {
				emit(['destroyElement', n.nativeId]);
				by_id.delete(n.nativeId);
				n.nativeId = null;
				n.textId = null;
				n.attached = false;
				rewrap_beside(n.prev, n.next);
				return;
			}

			emit(['setText', n.textId ?? n.nativeId, text]);
			return;
		}

		if (n.kind !== 'text' || is_blank(text) || !n.live) return;
		materialize(n);
		attach(n);
		rewrap_beside(n.prev, n.next);
	},

	getFirstChild: (n) => n.first,
	// The compiler reaches the anchor inside its style-prop wrapper this way, the one element it asks for a last child, so the call also tells that wrapper from an element the app gave the same name.
	getLastChild: (n) => (n.kind === 'element' && STYLE_PROPS.has(n.name) ? unbox(n) : n).last,
	getNextSibling: (n) => n.next,
	getParent: (n) => n.parent,

	insert(parent, n, anchor) {
		// Fragments are never nested, so this recurses at most one level.
		if (n.kind === 'fragment') {
			for (let c = n.first, next: ShadowNode | null; c; c = next) {
				next = c.next;
				renderer.insert(parent, c, anchor);
			}
			return;
		}

		const [left, right, was_live, from] = [n.prev, n.next, n.live, n.parent];
		if (was_live) invalidate_around(n);
		if (n.parent) unlink(n); // insert doubles as move
		link(parent, n, anchor);

		set_live(n, parent.live === true);

		if (n.live) {
			invalidate_around(n);
			pending_destroy.delete(n); // resurrected before the next commit
			// Before `materialize`: the native nodes it kept have styles resolved against the variables of the ancestors it had, and the ones made now read the new.
			if (from !== parent && (n.nativeId !== null || is_boxless(n))) {
				restyle_readers(n);
				restyle_tree(n);
			} else if (n.nativeId !== null) {
				// A move within its parent changes only what `n` and what it holds read of its place among siblings.
				invalidate(n, ['adj', 'adjn', 'first', 'last', 'nth']);
			}
			materialize(n);
			attach(n); // GPUI reparents on insertBefore/appendChild
			attach_portals();
			rewrap(n);
			rewrap_beside(n.prev, n.next);
		} else if ((n.nativeId !== null && n.attached) || is_boxless(n)) {
			// Native has no detach op (removeChild is gone in 0.6), so commit()
			// destroys the subtree; it re-materializes if it becomes live again.
			pending_destroy.add(n);
			mark_dirty();
		}

		// Only once `n` is in its new native place, because rebuilding a neighbour's wrapper anchors on the shadow order.
		if (was_live) rewrap_beside(left, right);
	},

	remove(n) {
		if (n.parent === null) return;

		const [left, right, was_live] = [n.prev, n.next, n.live];
		if (was_live) invalidate_around(n);
		unlink(n);
		// Never destroy here: Svelte removes and re-inserts the same node in
		// consecutive statements (see `each.js`'s controlled-anchor reset).
		set_live(n, false);
		pending_destroy.add(n);
		mark_dirty();
		if (was_live) rewrap_beside(left, right);
	},

	addEventListener(target, type, handler: EventHandler) {
		const event = to_gpui_event(type);
		if (event === null) return;

		let handlers = target.listeners.get(event);
		if (!handlers) {
			handlers = [];
			target.listeners.set(event, handlers);
		}
		handlers.push(handler);

		// GPUI stores a bare "has listener" flag, so only the 0->1 edge matters.
		if (handlers.length === 1 && target.nativeId !== null) {
			emit(['setEventListener', target.nativeId, event, true]);
			// A listener earns the element its hitbox back under a `hitbox="self"` ancestor.
			if (hitbox_root(target) !== null) apply_style(target);
		}
	},

	removeEventListener(target, type, handler: EventHandler) {
		const event = to_gpui_event(type);
		if (event === null) return;

		const handlers = target.listeners.get(event);
		if (!handlers) return;

		const index = handlers.indexOf(handler);
		if (index !== -1) handlers.splice(index, 1);

		if (handlers.length === 0) {
			target.listeners.delete(event);
			// A text field keeps reporting focus and blur: `focused_input` depends on it.
			const tracked =
				((TEXT_INPUTS.has(target.name) || (focus_tracked() && focusable(target))) && (event === 'focus' || event === 'blur')) ||
				(target.name === 'button' && event === 'keyDown');
			if (target.nativeId !== null) {
				if (!tracked) emit(['setEventListener', target.nativeId, event, false]);
				if (hitbox_root(target) !== null) apply_style(target);
			}
		}
	}
});

export default renderer;

/** Runs at import time, from the call compile.ts appends to every component with a `<style>`. */
export function define_styles(scope: string, rules: Array<ClassRule | SheetRule>) {
	define_sheet(scope, rules, false);
	sheets_changed();
}

/**
 * Runs at import time too, from a `.css` module: a global sheet, which applies to the whole tree and comes before
 * every component's in the cascade, in the order the sheets first loaded. A reload defines it again in its place.
 */
export function define_global_styles(file: string, rules: SheetRule[]) {
	define_sheet(file, rules, true);
	sheets_changed();
}

/**
 * Sets an attribute (`class` too) on the `<html>` a window has none of, so `html[data-theme='dark'] .x`,
 * `:root.dark { --surface: ... }` and the like match as they do once an app sets one on `document.documentElement`.
 * `null` removes it. What a rule reads it for restyles at the next commit.
 */
export function set_html_attribute(name: string, value: string | null) {
	const attrs = HTML_NODE.attrs;
	const before = attrs[name];
	if (value === null) {
		if (!(name in attrs)) return;
		delete attrs[name];
	} else {
		if (before === value) return;
		attrs[name] = value;
	}
	if (root_node === null) return;
	const deps = get_index().deps;
	const root = root_node;
	for (const key of attr_keys(name, before, value ?? undefined)) {
		for (const [path, rule_keys] of deps.get(key) ?? []) {
			const keys = key_set(rule_keys);
			const visit = (n: ShadowNode) => {
				if (!stale.has(n) && has_any_key(n, keys)) restyle_later(n);
			};
			// `<html>` holds the root element and nothing else: its rules style that element, and a step down lands on it.
			if (path === '') visit(root);
			else if (path[0] === 'c') walk(root, path, 1, visit);
			else if (path[0] === 'd') {
				walk(root, path, 1, visit);
				walk(root, path, 0, visit);
			}
		}
	}
}

/** A sheet that arrives once the tree is up (a lazy import, a reload) restyles what is live at the next commit. */
function sheets_changed() {
	if (root_node !== null) mark_dirty();
	track_focus();
}

/** At import time too, as a browser has a sheet's variables once the sheet loads; `hot` is a file `render_hot` evaluates again on every reload. */
export function define_root_vars(file: string, rules: RootRule[], hot = false) {
	root_sheets.set(file, { rules, mount: hot ? mounts : null });
	cascade_root_vars();
}

/** For whoever loads a reload's files to set before it does; `set_native` ends it, and so does that loader when the load fails. */
export function set_remounting(pending: boolean) {
	remounting = pending;
	if (!pending && vars_moved) mark_dirty();
}

/**
 * How the renderer learns the window's size for `@media` rules: window.ts installs the poll behind
 * `window_size`, started by the first such rule and stopped once none is live.
 */
export function set_viewport_observer(observe: ViewportObserver) {
	observe_viewport = observe;
}

/**
 * A theme is one call: every live element whose style read a `var()` is restyled,
 * and the whole sweep ships in the next batch like any other frame. A palette identical
 * to the one in force — a theme effect re-running — is a no-op.
 *
 * `vars` is `{ surface: '#fff' }` for `var(--surface)`; a value outranks a `:root` rule's, and `null` gives that one back.
 */
export function set_css_vars(vars: Record<string, string | number | null>) {
	if (define_css_vars(vars)) vars_changed();
}

// Host wiring for `render.ts` and the test harness.

let on_native: (() => void) | null = null;

/** Called at the end of `set_native()` so window-level queues (fonts registered before mount) flush ahead of the first batch. */
export function set_on_native(cb: () => void) {
	on_native = cb;
}

export function set_native(instance: NativeSink) {
	native = instance;
	queue = [];
	by_id = new Map();
	pending_destroy = new Set();
	inheriting_svgs = new Set();
	media_nodes = new Set();
	stop_viewport_observer();
	// A reload evaluates every hot file it still imports before it remounts, so the rules one did not declare again have left the app.
	for (const [file, sheet] of root_sheets) {
		if (sheet.mount !== null && sheet.mount !== mounts) root_sheets.delete(file);
	}
	mounts++;
	cascade_root_vars();
	vars_moved = false;
	remounting = false;
	stale = new Set();
	focused_input = null;
	root_node = null;
	root_base = null;
	env.root = null;
	env.focused = null;
	styled_version = -1;
	portals = new Set();
	pending_portals = [];
	after_commit = [];
	layers = [];
	escape_down = -Infinity;
	dirty = false;
	commit_scheduled = false;

	// The id map is new, so the window listeners need a fresh registration.
	window_node.nativeId = null;
	if (window_node.listeners.size > 0 || tab_navigation) sync_window_events();
	on_native?.();
}

/** `render`'s `tabNavigation`: false leaves Tab to the app, as before native 0.11. */
export function set_tab_navigation(enabled: boolean) {
	if (enabled === tab_navigation) return;
	tab_navigation = enabled;
	if (native) sync_window_events();
}

/** Native 0.11's 40% dim of every other focusable while one has keyboard focus. */
export function set_keyboard_focus_dim(enabled: boolean) {
	emit(['setKeyboardFocusDim', enabled]);
}

function sync_window_events() {
	if (window_node.nativeId === null) window_node.nativeId = ++next_id;
	by_id.set(window_node.nativeId, window_node);
	native?.setWindowKeyEvents?.(
		tab_navigation || layers.length > 0 || window_node.listeners.has('windowKeyDown'),
		(layers.length > 0 && untold_repeats()) || window_node.listeners.has('windowKeyUp'),
		window_node.nativeId
	);
	native?.setWindowSelectionChange?.(window_node.listeners.has('selectionChange'), window_node.nativeId);
}

function on_window_event(event: string, handler: (event: GpuixEvent) => void): () => void {
	let handlers = window_node.listeners.get(event);
	if (!handlers) {
		handlers = [];
		window_node.listeners.set(event, handlers);
	}
	handlers.push(handler);
	sync_window_events();

	let subscribed = true;
	return () => {
		// Once its emptied array is dropped, a repeat call would delete a later subscription's.
		if (!subscribed) return;
		subscribed = false;
		const index = handlers.indexOf(handler);
		if (index !== -1) handlers.splice(index, 1);
		if (handlers.length === 0) window_node.listeners.delete(event);
		sync_window_events();
	};
}

/**
 * A key handler that fires whatever has focus — the ⌘K kind — without a focused
 * root `div` to hold on to; `event.editing` says a text field is getting the same key.
 * Returns the unsubscribe.
 */
export function on_window_key(type: WindowKeyType, handler: (event: GpuixEvent) => void): () => void {
	const event = WINDOW_KEY_EVENTS[type.toLowerCase()];
	if (!event) throw new Error(`[gpuix-svelte] on_window_key: unknown type "${type}" (keydown or keyup)`);
	return on_window_event(event, handler);
}

/** Fires once per change of the window's text selection, a clear included; `event.value` is the selected text. */
export const on_selection_change = (handler: (event: GpuixEvent) => void) => on_window_event('selectionChange', handler);

/**
 * Puts an open overlay on top of the window's stack until the returned function runs. An Escape that
 * no key handler prevented reaches the top layer's `onEscape` alone, so a tip in a popover closes first.
 */
export function dismiss_layer(layer: DismissLayer): () => void {
	const entry = { ...layer };
	place_layer(layers, entry);
	if (layers.length === 1) sync_window_events();
	return () => {
		const index = layers.indexOf(entry);
		if (index === -1) return;
		layers.splice(index, 1);
		if (layers.length > 0) return;
		// The release that would clear it is no longer listened for.
		escape_down = -Infinity;
		sync_window_events();
	};
}

/** For components that need GPUI's answers back, e.g. scroll offsets and painted bounds. */
export const get_native = (): Native | null => native as Native | null;

export const node_of = (id: number | null | undefined): ShadowNode | null => (id == null ? null : (by_id.get(id) ?? null));

/** A tree read from native, with each wrapper `materialize` put around plain text folded back into that text, as the app wrote it. */
export function unwrap_text<T extends { id: number; children?: T[] }>(node: T): T {
	const inner = by_id.get(node.id)?.kind === 'text' && node.children?.length === 1 ? node.children[0] : null;
	if (inner) return { ...inner, id: node.id };
	return node.children ? { ...node, children: node.children.map(unwrap_text) } : node;
}

export function unwrap_text_json(json: string) {
	const tree = json ? (JSON.parse(json) as { id: number } | null) : null;
	return tree ? JSON.stringify(unwrap_text(tree)) : json;
}

/** `position: relative`, so a portal's `inset: 0` means the window; a `null` dim leaves native's flag as it is. */
export function create_root(
	style: GpuiStyle = { display: 'flex', width: '100%', height: '100%', position: 'relative' },
	keyboard_focus_dim: boolean | null = false
): ShadowNode {
	const root = node('element', 'div', '');
	root.nativeId = ++next_id;
	root.live = true;
	root.attached = true;
	by_id.set(root.nativeId, root);
	root_node = root;
	root_base = style;
	env.root = root;
	styled_version = sheets_version();
	take_changed_keys();

	emit(['createElement', root.nativeId, 'div']);
	// `html`, `:root` and `body` rules style the root element, over the style it starts with.
	apply_style(root);
	emit(['setRoot', root.nativeId]);
	if (keyboard_focus_dim !== null) set_keyboard_focus_dim(keyboard_focus_dim);

	return root;
}

export const is_dirty = () => dirty;

/** Lets a remount retire the previous root inside the new tree's batch. */
export function queue_destroy(nativeId: number) {
	emit(['destroyElement', nativeId]);
}

/** Where no frame loop polls `is_dirty()`, mutations have to drain themselves. */
export function set_auto_commit(enabled: boolean) {
	auto_commit = enabled;
}

/** A boxless node's children hang off its native parent, which outlives it; a portal among them is `commit`'s to destroy. */
function retire(n: ShadowNode) {
	if (n.nativeId !== null) emit(['destroyElement', n.nativeId]);
	else if (is_boxless(n)) for (let c = n.first; c; c = c.next) if (!portals.has(c)) retire(c);
}

/** Ships the whole frame's mutations as one call across the FFI boundary. */
export function commit() {
	counters.commits++;
	if (styled_version !== sheets_version() && !remounting && root_node !== null) {
		styled_version = sheets_version();
		track_focus();
		// A sheet loaded or reloaded: what its rules match, before or after, can be anywhere in the tree, and nothing else changed.
		const keys = key_set(take_changed_keys());
		for (const n of by_id.values()) {
			if (n.kind !== 'element' || !n.live) continue;
			if (has_any_key(n, keys)) apply_style(n);
		}
	}
	if (vars_moved && !remounting) {
		vars_moved = false;
		// Not what left the tree, which is destroyed below: after a hot reload that is the old tree, and it would be reported for every variable the edit removed.
		for (const n of by_id.values()) {
			if (n.uses_vars && n.live) apply_style(n);
		}
	}
	for (const n of stale) {
		if (n.live && n.nativeId !== null) apply_style(n);
	}
	stale.clear();

	// Above the empty-queue return below: a frame that only restyled still has to report.
	flush_var_warnings();

	for (const n of pending_destroy) {
		// Anything that left the live tree and was not rescued into it goes away —
		// including nodes parked in offscreen fragments, which native would
		// otherwise keep painting in their old spot.
		if (!n.live) retire(n);
	}
	// Not under their shadow ancestors natively, so that ancestor's destroy misses them.
	for (const p of portals) {
		if (!p.live && p.nativeId !== null && !pending_destroy.has(p)) emit(['destroyElement', p.nativeId]);
	}
	pending_destroy.clear();

	if (queue.length === 0) {
		dirty = false;
		run_after_commit();
		return;
	}

	const ops = queue;
	queue = [];
	dirty = false;

	// Rust destroys whole subtrees, so the returned ids are how we learn which
	// descendants to purge from the id map.
	const destroyed = ship(ops);
	for (const id of destroyed) {
		const n = by_id.get(id);
		if (n) {
			n.nativeId = null;
			n.textId = null;
			n.attached = false;
			// Its attributes are not looked at while it has no native node, and may all be gone by the time it has one again.
			n.vars = null;
			if (n.name === 'svg') inheriting_svgs.delete(n);
			if (n.uses_media) media_nodes.delete(n);
			if (n === focused_input) focused_input = null;
			portals.delete(n);
		}
		by_id.delete(id);
	}
	if (media_nodes.size === 0 && !root_media) stop_viewport_observer();

	run_after_commit();
}

/** How native reports a batch it decoded and applied none of; it can also apply one and then fail to wake a closed window. */
const REFUSED = /^(?:Failed to parse batch|Batch op \d)/;

/** The wasm build throws plain strings. */
const error_text = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Whatever a value's `toJSON` threw, nothing reached native. */
class Unserializable extends Error {}

/** Costs one op rather than the frame; anything else may have come after the batch applied. */
const costs_one_op = (error: unknown) => error instanceof Unserializable || REFUSED.test(error_text(error));

/** JSON.stringify escapes a lone surrogate, an emoji cut by `.slice()` say, and native refuses the escape. */
function to_json(ops: Mutation[]): string {
	try {
		const json = JSON.stringify(ops);
		return json.includes('\\ud') ? JSON.stringify(ops, (_key, value) => (typeof value === 'string' ? value.toWellFormed() : value)) : json;
	} catch (error) {
		throw new Unserializable(error_text(error));
	}
}

/**
 * Native decodes a whole batch before applying any of it, so one op it refuses would lose the
 * frame while the shadow tree goes on believing those ids exist; sent singly, only that op is lost.
 */
function ship(ops: Mutation[]): number[] {
	try {
		return native!.applyBatch(to_json(ops));
	} catch (error) {
		if (!costs_one_op(error)) throw error;
	}

	const destroyed: number[] = [];
	for (const op of ops) {
		try {
			destroyed.push(...native!.applyBatch(to_json([op])));
		} catch (error) {
			// The window went away, and every op after this one would say so too.
			if (!costs_one_op(error)) throw error;
			console.error(`[gpuix-svelte] native refused ${op[0]}: ${error_text(error)}`);
		}
	}
	return destroyed;
}

function run_after_commit() {
	const calls = after_commit;
	after_commit = [];
	for (const call of calls) call();
}

/** Runs `call` with the node's id once native has the element, which is now unless mutations are queued. */
export function with_native_id(node: { nativeId?: number | null } | null | undefined, call: (id: number) => void) {
	const run = () => {
		if (node?.nativeId != null) call(node.nativeId);
	};
	if (dirty) after_commit.push(run);
	else run();
}

export function dispatch(payload: EventPayload) {
	const target = by_id.get(payload.elementId);
	if (!target) return;

	if (payload.eventType === 'focus' || payload.eventType === 'blur') focus_moved(target, payload.eventType === 'focus');

	if (TEXT_INPUTS.has(target.name)) {
		if (payload.eventType === 'focus') focused_input = target;
		else if (payload.eventType === 'blur' && focused_input === target) focused_input = null;
	}

	const button = target.name === 'button';
	if (button && payload.eventType === 'click' && is_disabled(target)) return;

	const flags = KEY_EVENTS.has(payload.eventType) ? flags_for(payload) : null;
	// Window handlers sit beside the overlays' old window listeners, where their stopPropagation never reached them.
	const element_stopped = flags?.stopped ?? false;
	const handlers = target.listeners.get(payload.eventType);
	if (handlers && handlers.length > 0 && !flags?.stopped) {
		let immediate = false;
		const event: GpuixEvent = {
			...payload,
			type: payload.eventType,
			target,
			currentTarget: target,
			editing: focused_input !== null,
			defaultPrevented: flags?.prevented ?? false,
			cancelBubble: false,
			preventDefault() {
				event.defaultPrevented = true;
				if (flags) flags.prevented = true;
			},
			stopPropagation() {
				event.cancelBubble = true;
				if (flags) flags.stopped = true;
			},
			stopImmediatePropagation() {
				event.stopPropagation();
				immediate = true;
			},
			composedPath: () => []
		};

		for (const handler of handlers.slice()) {
			handler.call(target, event);
			if (immediate) break;
		}
	}

	if (button && payload.eventType === 'keyDown' && !payload.isHeld && !flags?.prevented && (payload.key === 'enter' || payload.key === 'space')) {
		dispatch({ ...payload, eventType: 'click' });
	}
	if (payload.eventType === 'windowKeyDown' && !flags?.prevented) key_default(payload, element_stopped);
	if (payload.eventType === 'windowKeyUp' && payload.key === 'escape') escape_down = -Infinity;
}

/** A key event without an id is synthetic and never shares flags with another. */
function flags_for(payload: EventPayload): KeystrokeFlags {
	if (payload.keystrokeId == null) return { id: undefined, prevented: false, stopped: false };
	if (keystroke.id !== payload.keystrokeId) keystroke = { id: payload.keystrokeId, prevented: false, stopped: false };
	return keystroke;
}

/** Runs on the window event, which native sends after every element's, so any handler could have prevented it. */
function key_default(payload: EventPayload, stopped: boolean) {
	const modifiers = payload.modifiers;
	if (modifiers?.ctrl || modifiers?.alt || modifiers?.cmd) return;
	if (payload.key === 'escape') {
		// A handler that stopped Escape has used it, and a held key would close one layer per repeat.
		if (layers.length === 0) return;
		const now = performance.now();
		const held = payload.isHeld || (untold_repeats() && now - escape_down < REPEAT_MS);
		escape_down = now;
		if (!stopped && !held) layers.at(-1)?.onEscape();
		return;
	}
	if (!tab_navigation || payload.key !== 'tab') return;
	const host = native as WindowNative | null;
	if (modifiers?.shift) host?.focusPrevious?.();
	else host?.focusNext?.();
}
