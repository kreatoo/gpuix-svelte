/**
 * The runtime half of `preprocess.ts`: the compiler imports these into components that use `bind:`,
 * `<svelte:window>` or `{@html}`, which `customRenderer` has no code for.
 */

import { untrack } from 'svelte';
import renderer, { on_window_key } from './renderer.ts';
import { window_size } from './window.ts';
import type { GpuixEvent, ShadowNode } from './types.ts';

export { window_size };

/**
 * `bind:this` as an attachment: the node while it is mounted, then null unless something else took its place. The null
 * waits for a microtask, as it did in Svelte's own until 5.x moved it into the parent's teardown: when rows of a keyed
 * `{#each}` swap places, every row takes its new slot before any lets go of its old one, so none clears another's.
 */
export function bind_this<T>(node: T, set: (value: T | null) => void, get: () => unknown): () => void {
	untrack(() => set(node));
	return () => {
		queueMicrotask(() => {
			if (untrack(get) === node) set(null);
		});
	};
}

/** What `bind:value` on a number or range input holds: a number, or null for an empty field or one that is no number yet (`-`, `1e`). */
export function to_number(value: string | undefined): number | null {
	if (value === undefined || value.trim() === '') return null;
	const number = +value;
	return Number.isFinite(number) ? number : null;
}

/** A number input's edit: the field keeps showing what was typed, and the binding gets its number. */
export function number_edit(event: GpuixEvent): number | null {
	event.currentTarget.attrs.value = event.value ?? '';
	return to_number(event.value);
}

/**
 * A number input's `value`, from its binding: the field is only rewritten when it shows another number, so `-`, `1.`
 * and `1e` stay while they are typed, as Svelte leaves them in a browser.
 */
export function number_value(node: ShadowNode, get: () => number | null | undefined): void {
	const value = get() ?? null;
	const shown = node.attrs.value;
	if (typeof shown === 'string' && to_number(shown) === value) return;
	untrack(() => renderer.setAttribute(node, 'value', value === null ? '' : String(value)));
}

/** What a field held at its last edit, until `commit` hands it to the component's `onchange`. */
const edits = new WeakMap<object, string>();

/** A `bind:value` field's edit, which its own `onchange` hears about when the field is committed. */
export function edited(event: GpuixEvent): void {
	edits.set(event.currentTarget, event.value ?? '');
}

/**
 * A browser's `change`: on blur, or Enter in an `<input>`, and only after an edit. GPUI's `change` comes with every
 * keystroke, which is a browser's `input`.
 */
export function commit(event: GpuixEvent, handler: ((event: GpuixEvent) => unknown) | null | undefined): void {
	const target = event.currentTarget;
	if (!edits.has(target)) return;
	const value = edits.get(target);
	edits.delete(target);
	handler?.({ ...event, type: 'change', value });
}

export interface WindowHandlers {
	keydown?: (event: GpuixEvent) => void;
	keyup?: (event: GpuixEvent) => void;
}

/** GPUI's key names where the DOM's `KeyboardEvent.key` differs; a letter or digit is the same, an F key is `f2` against `F2`. */
const DOM_KEYS: Record<string, string> = {
	enter: 'Enter',
	escape: 'Escape',
	tab: 'Tab',
	backspace: 'Backspace',
	delete: 'Delete',
	insert: 'Insert',
	space: ' ',
	up: 'ArrowUp',
	down: 'ArrowDown',
	left: 'ArrowLeft',
	right: 'ArrowRight',
	home: 'Home',
	end: 'End',
	pageup: 'PageUp',
	pagedown: 'PageDown',
	shift: 'Shift',
	control: 'Control',
	alt: 'Alt',
	cmd: 'Meta',
	platform: 'Meta',
	function: 'Fn',
	capslock: 'CapsLock',
	menu: 'ContextMenu'
};

/** A GPUI key name as a browser's `KeyboardEvent.key` spells it, so a handler written for the browser compares the same. */
export function dom_key(key: string | undefined, key_char?: string): string {
	if (key === undefined) return 'Unidentified';
	if (Object.hasOwn(DOM_KEYS, key)) return DOM_KEYS[key];
	if (/^f\d{1,2}$/.test(key)) return key.toUpperCase();
	// With Shift held, a browser reports the character the key made: `A`, `!`.
	return key_char && key_char.length === 1 && key.length === 1 ? key_char : key;
}

/** The event a browser's window key handler expects, with the DOM's key names. */
const dom_key_event = (event: GpuixEvent): GpuixEvent => ({ ...event, key: dom_key(event.key, event.keyChar) });

/** `<svelte:window>`'s key handlers for as long as the calling effect runs. */
export function window_events(handlers: WindowHandlers): () => void {
	const stops: Array<() => void> = [];
	const { keydown, keyup } = handlers;
	if (keydown) stops.push(on_window_key('keydown', (event) => keydown(dom_key_event(event))));
	if (keyup) stops.push(on_window_key('keyup', (event) => keyup(dom_key_event(event))));
	return () => {
		for (const stop of stops) stop();
	};
}

/** For an effect: reads the window's size, and calls `handler` from the second run on, when the size changed. */
export function on_resize(handler: (event: { type: 'resize'; width: number; height: number }) => void): () => void {
	let first = true;
	return () => {
		const event = { type: 'resize' as const, width: window_size.width, height: window_size.height };
		if (first) first = false;
		else untrack(() => handler(event));
	};
}

export { parse_html, svg_source, type HtmlNode } from './parse-html.ts';

/** An attribute value from a component, for the opening tag `svg_source` gets. */
export const attr = (value: unknown) =>
	String(value ?? '')
		.replace(/&/g, '&amp;')
		.replace(/"/g, '&quot;')
		.replace(/</g, '&lt;');
