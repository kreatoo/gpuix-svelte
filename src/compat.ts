/**
 * The runtime half of `preprocess.ts`: the compiler imports these into components that use `bind:`,
 * `<svelte:window>` or `{@html}`, which `customRenderer` has no code for.
 */

import { untrack } from 'svelte';
import { on_window_key } from './renderer.ts';
import { window_size } from './window.ts';
import type { GpuixEvent } from './types.ts';

export { window_size };

/** `bind:this` as an attachment: the node while it is mounted, then null unless something else took its place. */
export function bind_this<T>(node: T, set: (value: T | null) => void, get: () => unknown): () => void {
	untrack(() => set(node));
	return () => {
		untrack(() => {
			if (get() === node) set(null);
		});
	};
}

/** What `bind:value` on a number or range input holds: a number, or null for an empty field. */
export const to_number = (value: string | undefined): number | null => (value === undefined || value.trim() === '' ? null : +value);

export interface WindowHandlers {
	keydown?: (event: GpuixEvent) => void;
	keyup?: (event: GpuixEvent) => void;
}

/** `<svelte:window>`'s key handlers for as long as the calling effect runs. */
export function window_events(handlers: WindowHandlers): () => void {
	const stops: Array<() => void> = [];
	if (handlers.keydown) stops.push(on_window_key('keydown', handlers.keydown));
	if (handlers.keyup) stops.push(on_window_key('keyup', handlers.keyup));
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

export interface HtmlNode {
	/** null for a text run. */
	tag: string | null;
	text: string;
	attrs: Record<string, string>;
	children: HtmlNode[];
	void: boolean;
}

/** Elements whose content is dropped along with them: script, styles, frames and form plumbing a window cannot run. */
const DROPPED = new Set(['script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'template', 'noscript', 'link', 'meta', 'base', 'title', 'head']);

const VOID = new Set(['area', 'br', 'col', 'hr', 'img', 'input', 'source', 'track', 'wbr']);

const RAW = new Set(['pre', 'textarea', 'code']);

const ENTITIES: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	nbsp: '\u00a0',
	copy: '©',
	reg: '®',
	trade: '™',
	hellip: '…',
	mdash: '—',
	ndash: '–',
	lsquo: '‘',
	rsquo: '’',
	ldquo: '“',
	rdquo: '”',
	laquo: '«',
	raquo: '»',
	middot: '·',
	bull: '•',
	times: '×',
	divide: '÷',
	deg: '°',
	larr: '←',
	rarr: '→',
	uarr: '↑',
	darr: '↓'
};

function decode(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, entity: string) => {
		if (entity[0] === '#') {
			const code = entity[1] === 'x' || entity[1] === 'X' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
		}
		return ENTITIES[entity.toLowerCase()] ?? match;
	});
}

const UNSAFE_URL = /^\s*(?:javascript|vbscript|data:text\/html)/i;

function safe_attribute(name: string, value: string): boolean {
	if (name.startsWith('on')) return false;
	if ((name === 'href' || name === 'src' || name === 'xlink:href' || name === 'action' || name === 'formaction') && UNSAFE_URL.test(value)) return false;
	return /^[a-z_:][a-z0-9_.:-]*$/i.test(name);
}

const ATTRIBUTE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/**
 * An HTML string as a tree `{@html}` can render with elements of its own: scripts, styles, frames, comments
 * and event handler attributes are dropped, entities decoded, and runs of whitespace collapsed outside `pre`.
 */
export function parse_html(html: unknown): HtmlNode[] {
	const source = html === null || html === undefined ? '' : String(html);
	const root: HtmlNode = { tag: '#root', text: '', attrs: {}, children: [], void: false };
	const stack: HtmlNode[] = [root];
	let raw = 0;
	let index = 0;

	const push_text = (value: string) => {
		const text = raw > 0 ? decode(value) : decode(value.replace(/\s+/g, ' '));
		if (raw === 0 && text.trim() === '') return;
		stack[stack.length - 1].children.push({ tag: null, text, attrs: {}, children: [], void: false });
	};

	while (index < source.length) {
		const lt = source.indexOf('<', index);
		if (lt === -1) {
			push_text(source.slice(index));
			break;
		}
		if (lt > index) push_text(source.slice(index, lt));

		if (source.startsWith('<!--', lt)) {
			const end = source.indexOf('-->', lt + 4);
			index = end === -1 ? source.length : end + 3;
			continue;
		}
		if (source[lt + 1] === '!' || source[lt + 1] === '?') {
			const end = source.indexOf('>', lt);
			index = end === -1 ? source.length : end + 1;
			continue;
		}

		const close = /^<\/([a-zA-Z][\w:-]*)\s*>/.exec(source.slice(lt));
		if (close) {
			const tag = close[1].toLowerCase();
			const at = stack.findLastIndex((node) => node.tag === tag);
			if (at > 0) {
				for (let i = stack.length - 1; i >= at; i--) if (RAW.has(stack[i].tag!)) raw--;
				stack.length = at;
			}
			index = lt + close[0].length;
			continue;
		}

		const open = /^<([a-zA-Z][\w:-]*)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/.exec(source.slice(lt));
		if (!open) {
			// A `<` that starts no tag is text, the way a browser reads it.
			push_text('<');
			index = lt + 1;
			continue;
		}
		index = lt + open[0].length;
		const tag = open[1].toLowerCase();

		if (DROPPED.has(tag)) {
			if (open[3] !== '/') {
				const end = source.toLowerCase().indexOf(`</${tag}`, index);
				const after = end === -1 ? -1 : source.indexOf('>', end);
				index = after === -1 ? source.length : after + 1;
			}
			continue;
		}

		const attrs: Record<string, string> = {};
		for (const match of open[2].matchAll(ATTRIBUTE)) {
			const name = match[1].toLowerCase();
			const value = decode(match[2] ?? match[3] ?? match[4] ?? '');
			if (safe_attribute(name, value)) attrs[name] = value;
		}

		const self_closing = open[3] === '/' || VOID.has(tag);
		const node: HtmlNode = { tag, text: '', attrs, children: [], void: self_closing };
		stack[stack.length - 1].children.push(node);
		if (!self_closing) {
			stack.push(node);
			if (RAW.has(tag)) raw++;
		}
	}

	return root.children;
}
