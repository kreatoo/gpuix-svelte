/**
 * Rewrites the markup `customRenderer` refuses — `bind:` on elements, `<svelte:window>` and `{@html}` — into
 * attributes, attachments and effects it accepts, so the same component compiles for the browser and for GPUI.
 * Every rewrite keeps the line count, so the compiler's own messages still point at the right line, and the
 * source map it returns points every column back at the component as written.
 */

import MagicString, { type SourceMap } from 'magic-string';
import { parse, type AST } from 'svelte/compiler';

interface Node {
	type?: string;
	start: number;
	end: number;
	[key: string]: unknown;
}

type Expression = Node;

/** A rewrite of `source.slice(start, end)` to a string `length` long. */
export interface Edit {
	start: number;
	end: number;
	length: number;
}

export interface Preprocessed {
	code: string;
	/** From `code` back to the source; null when nothing was rewritten. */
	map: SourceMap | null;
	/** One line per thing that compiles but behaves differently than in a browser, with its line number. */
	warnings: string[];
	/** Where each rewrite went, in source order, for `original_offset`. */
	edits: Edit[];
}

const QUICK = /\bbind:|<svelte:window\b|\{@html\b/;

/** Events a window delivers through `on_window_key`; the capture variants fire at the same point. */
const WINDOW_KEYS: Record<string, 'keydown' | 'keyup'> = {
	onkeydown: 'keydown',
	onkeyup: 'keyup',
	onkeydowncapture: 'keydown',
	onkeyupcapture: 'keyup'
};

const WINDOW_SIZES: Record<string, 'width' | 'height'> = {
	innerWidth: 'width',
	innerHeight: 'height',
	outerWidth: 'width',
	outerHeight: 'height'
};

const LAYOUT_SIZES: Record<string, 'width' | 'height'> = {
	clientWidth: 'width',
	clientHeight: 'height',
	offsetWidth: 'width',
	offsetHeight: 'height'
};

/** Window pointer events, which menus close on: GPUI has no window-level pointer event to give them. */
const WINDOW_POINTER = /^on(?:pointer|mouse)(?:down|up)(?:capture)?$|^onclick(?:capture)?$/;

const HTML_SNIPPET =
	'{#snippet __gpuix_html(__gpuix_nodes)}{#each __gpuix_nodes as __gpuix_node}{#if __gpuix_node.tag === null}{__gpuix_node.text}' +
	'{:else if __gpuix_node.void}<svelte:element this={__gpuix_node.tag} {...__gpuix_node.attrs} />' +
	'{:else}<svelte:element this={__gpuix_node.tag} {...__gpuix_node.attrs}>{@render __gpuix_html(__gpuix_node.children)}</svelte:element>' +
	'{/if}{/each}{/snippet}';

/** The specifier of `src/compat.ts` beside a renderer specifier, so a local renderer path gets the local helpers. */
export function compat_module(renderer_module: string): string {
	const sibling = renderer_module.replace(/renderer(\.[cm]?[jt]s)?$/, (_, ext: string | undefined) => `compat${ext ?? ''}`);
	return sibling === renderer_module ? 'gpuix-svelte/compat' : sibling;
}

/** The same rewrite as a Svelte preprocessor, for a GPUI build's `svelte.config.js` or bundler plugin; never the browser build's. */
export function gpuix_preprocess(renderer_module = 'gpuix-svelte/renderer') {
	return {
		name: 'gpuix-svelte',
		markup: ({ content, filename }: { content: string; filename?: string }) => {
			const { code, map } = preprocess(content, renderer_module, filename);
			return map ? { code, map } : { code };
		}
	};
}

/** Takes an offset in rewritten code back to the source; one inside a rewrite goes to where that rewrite starts. */
export function original_offset(edits: readonly Edit[], offset: number): number {
	let shift = 0;
	for (const edit of edits) {
		const at = edit.start + shift;
		if (offset < at) break;
		if (offset < at + edit.length) return edit.start;
		shift += edit.length - (edit.end - edit.start);
	}
	return offset - shift;
}

/** Edits in source order, with the ones that touch merged, so `original_offset` can walk them once. */
export function sorted_edits(edits: Edit[]): Edit[] {
	const merged: Edit[] = [];
	for (const edit of [...edits].sort((a, b) => a.start - b.start || b.end - a.end)) {
		const last = merged.at(-1);
		if (last && (edit.start < last.end || (edit.start === last.start && last.start === last.end))) {
			last.end = Math.max(last.end, edit.end);
			last.length += edit.length;
		} else {
			merged.push({ ...edit });
		}
	}
	return merged;
}

/** Template literal text that stands for itself. */
const literal = (text: string) => text.replace(/[\\`]/g, '\\$&').replace(/\$\{/g, '\\${');

/** Names an `{#each}` pattern binds: `item`, `{ id, name }`, `[a, ...rest]`. */
function pattern_names(pattern: unknown, into: Set<string>) {
	if (pattern === null || typeof pattern !== 'object') return;
	const node = pattern as Node;
	if (node.type === 'Identifier') into.add(node.name as string);
	else if (node.type === 'ObjectPattern') for (const p of node.properties as Node[]) pattern_names(p.type === 'RestElement' ? p.argument : p.value, into);
	else if (node.type === 'ArrayPattern') for (const p of node.elements as Node[]) pattern_names(p, into);
	else if (node.type === 'RestElement') pattern_names(node.argument, into);
	else if (node.type === 'AssignmentPattern') pattern_names(node.left, into);
}

/** Identifiers an expression reads, leaving out property names (`a.b`'s `b`, `{ b: 1 }`'s `b`). */
function read_names(value: unknown, into: Set<string>) {
	if (Array.isArray(value)) {
		for (const item of value) read_names(item, into);
		return;
	}
	if (value === null || typeof value !== 'object') return;
	const node = value as Node;
	if (node.type === 'Identifier') {
		into.add(node.name as string);
		return;
	}
	for (const key in node) {
		if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'leadingComments' || key === 'trailingComments') continue;
		if (key === 'property' && node.type === 'MemberExpression' && !node.computed) continue;
		if (key === 'key' && node.type === 'Property' && !node.computed) continue;
		read_names(node[key], into);
	}
}

export function preprocess(source: string, renderer_module: string, filename?: string): Preprocessed {
	if (!QUICK.test(source)) return { code: source, map: null, warnings: [], edits: [] };

	let ast: AST.Root;
	try {
		ast = parse(source, { modern: true });
	} catch {
		// The compiler reports the same syntax error with its own location.
		return { code: source, map: null, warnings: [], edits: [] };
	}

	const ranges: Array<{ start: number; end: number; text: string }> = [];
	const inserts: Array<{ at: number; text: string }> = [];
	const warnings: string[] = [];
	const helpers = new Set<string>();
	const effects: string[] = [];
	/** Names an enclosing `{#each}` binds, innermost last. */
	const each_scopes: Array<Set<string>> = [];
	/** `{@html}` tags already rewritten into the `<svg>` around them. */
	const handled = new Set<Node>();
	let html = false;
	let window_keys: Node | null = null;

	const line_of = (offset: number) => source.slice(0, offset).split('\n').length;
	const warn = (offset: number, message: string) => warnings.push(`line ${line_of(offset)}: ${message}`);
	const text = (node: Node) => source.slice(node.start, node.end);
	// The removed text's newlines go after the replacement, which keeps every later line where it was.
	const replace = (start: number, end: number, replacement: string) =>
		ranges.push({ start, end, text: replacement + '\n'.repeat(source.slice(start, end).split('\n').length - 1) });
	const insert = (at: number, value: string) => inserts.push({ at, text: value });
	const helper = (name: string) => {
		helpers.add(name);
		return `__gpuix_${name}`;
	};

	/** A getter and an assignment for a binding's expression, including the `{get, set}` form. */
	function accessors(expression: Expression): { get: string; set: (value: string) => string } {
		if (expression.type === 'SequenceExpression') {
			const [get, set] = (expression.expressions as Expression[]).map(text);
			return { get: `(${get})()`, set: (value) => `(${set})(${value})` };
		}
		const target = text(expression);
		return { get: `(${target})`, set: (value) => `${target} = ${value}` };
	}

	/** The handler expression of an `on…` attribute, or null for a string one, which only a browser runs and is warned about. */
	function handler_of(attribute: Node): string | null {
		const value = attribute.value as Node | Node[] | true;
		if (value === true || Array.isArray(value)) {
			warn(attribute.start, `\`${attribute.name as string}\` is a string, which only a browser runs as script; it is dropped.`);
			return null;
		}
		return text(value.expression as Expression);
	}

	/**
	 * `bind:this` as an attachment. Inside an `{#each}`, the block's own names the expression reads are passed in as
	 * arguments, so the attachment runs again when they change and lets go of the slot it held: Svelte's `get_parts`.
	 */
	function bind_this(expression: Expression): string {
		const { get, set } = accessors(expression);
		const call = `${helper('bind_this')}(__gpuix_target, (__gpuix_value) => { ${set('__gpuix_value')}; }, () => ${get})`;
		const read = new Set<string>();
		if (expression.type !== 'Identifier' && expression.type !== 'SequenceExpression') read_names(expression, read);
		const parts = [...read].filter((name) => each_scopes.some((scope) => scope.has(name)));
		if (parts.length === 0) return `{@attach (__gpuix_target) => ${call}}`;
		return `{@attach (__gpuix_target) => ((${parts.join(', ')}) => ${call})(${parts.join(', ')})}`;
	}

	function element(node: Node) {
		const attributes = node.attributes as Node[];
		const tag = node.type === 'RegularElement' ? (node.name as string) : null;
		/** Statements to run per event, in attribute order, and the handlers already on the element. */
		const handlers = new Map<string, string[]>();
		const existing = new Map<string, Node>();
		const spreads = attributes.filter((a) => a.type === 'SpreadAttribute');
		const added: string[] = [];
		let first_bind = -1;
		let value_bound = false;

		const on = (event: string, statement: string) => {
			const list = handlers.get(event) ?? [];
			list.push(statement);
			handlers.set(event, list);
		};

		/** What the component itself handles an event with: its attribute, or a spread after it, which takes its place in a browser. */
		const own_handler = (event: string): string | null => {
			const attribute = existing.get(event);
			const chain = spreads
				.filter((spread) => !attribute || spread.start > attribute.start)
				.reverse()
				.map((spread) => `(${text(spread.expression as Expression)})?.on${event}`);
			const value = attribute ? handler_of(attribute) : null;
			if (value !== null) chain.push(`(${value})`);
			return chain.length > 0 ? chain.join(' ?? ') : null;
		};

		const type = attributes.find((a) => a.type === 'Attribute' && a.name === 'type');
		const static_type = type && Array.isArray(type.value) && type.value.length === 1 ? String((type.value[0] as { data?: string }).data) : null;

		for (const attribute of attributes) {
			if (attribute.type === 'Attribute' && typeof attribute.name === 'string' && attribute.name.startsWith('on')) {
				existing.set(attribute.name.slice(2), attribute);
				continue;
			}
			if (attribute.type !== 'BindDirective') continue;
			const name = attribute.name as string;
			const { get, set } = accessors(attribute.expression as Expression);

			if (name === 'this') {
				added.push(bind_this(attribute.expression as Expression));
			} else if (name === 'value') {
				value_bound = true;
				if (static_type === 'number' || static_type === 'range') {
					added.push(`{@attach (__gpuix_target) => ${helper('number_value')}(__gpuix_target, () => ${get})}`);
					on('change', `${set(`${helper('number_edit')}(__gpuix_event)`)};`);
				} else {
					added.push(`value={${get}}`);
					on('change', `${set('__gpuix_event.value')};`);
				}
			} else if (name === 'checked' || name === 'open') {
				added.push(`${name}={${get}}`);
				warn(attribute.start, `\`bind:${name}\` passes the value down only; GPUI reports no ${name} state back yet.`);
			} else if (name in LAYOUT_SIZES) {
				on('layout', `${set(`__gpuix_event.${LAYOUT_SIZES[name]}`)};`);
				if (name.startsWith('client')) warn(attribute.start, `\`bind:${name}\` reports the border box, padding and border included.`);
			} else {
				// Left for the compiler, which names the binding in its error.
				continue;
			}
			if (first_bind === -1) first_bind = attribute.start;
			replace(attribute.start, attribute.end, '');
		}
		if (first_bind === -1) return;

		const statements = (event: string) => handlers.get(event) ?? [];
		if (value_bound) {
			// GPUI's `change` comes with every edit, which is a browser's `input`; a browser's `change` waits until the field is committed.
			const input = own_handler('input');
			const change = own_handler('change');
			const per_edit = statements('change');
			if (input !== null) per_edit.push(`(${input})?.(__gpuix_event);`);
			if (change !== null) {
				per_edit.push(`${helper('edited')}(__gpuix_event);`);
				on('blur', `${helper('commit')}(__gpuix_event, ${change});`);
				if (tag === 'input') on('submit', `${helper('commit')}(__gpuix_event, ${change});`);
			}
			for (const event of ['input', 'change']) {
				const attribute = existing.get(event);
				if (attribute) replace(attribute.start, attribute.end, '');
				existing.delete(event);
			}
		}

		for (const [event, list] of handlers) {
			const own = event === 'change' && value_bound ? null : own_handler(event);
			const old = existing.get(event);
			if (old) replace(old.start, old.end, '');
			added.push(`on${event}={(__gpuix_event) => { ${list.join(' ')}${own !== null ? ` (${own})?.(__gpuix_event);` : ''} }}`);
		}

		// After every spread, so a spread's `onchange` or `value` doesn't take the binding's place.
		const last_spread = spreads.filter((spread) => spread.start > first_bind).at(-1);
		if (last_spread) insert(last_spread.end, ' ' + added.join(' '));
		else insert(first_bind, added.join(' ') + ' ');
	}

	/** `<svg …>{@html icon}</svg>`: GPUI draws an `<svg>` from markup, so the content goes into its `source`. */
	function svg_with_html(node: Node) {
		const fragment = node.fragment as { nodes: Node[] };
		const content = fragment.nodes.filter((child) => child.type !== 'Comment' && !(child.type === 'Text' && !(child.data as string).trim()));
		if (content.length !== 1 || content[0].type !== 'HtmlTag') return;
		const attributes = node.attributes as Node[];
		if (attributes.some((a) => a.type === 'Attribute' && a.name === 'source')) return;

		let open = '<svg';
		for (const attribute of attributes) {
			if (attribute.type !== 'Attribute') continue;
			const name = attribute.name as string;
			if (name === 'class' || name === 'style' || name.startsWith('on') || name.startsWith('aria-') || name.startsWith('data-')) continue;
			const value = attribute.value as Node | Node[] | true;
			if (value === true) {
				open += ` ${name}`;
				continue;
			}
			open += ` ${name}="`;
			for (const part of Array.isArray(value) ? value : [value]) {
				open +=
					part.type === 'Text'
						? literal((part.data as string).replace(/&/g, '&amp;').replace(/"/g, '&quot;'))
						: `\${${helper('attr')}(${text(part.expression as Expression)})}`;
			}
			open += '"';
		}
		const html_tag = content[0];
		handled.add(html_tag);
		replace(html_tag.start, html_tag.end, '');
		const at = attributes.length > 0 ? Math.max(...attributes.map((a) => a.end)) : node.start + '<svg'.length;
		insert(at, ` source={${helper('svg_source')}(\`${open}>\`, ${text(html_tag.expression as Expression)})}`);
	}

	function svelte_window(node: Node) {
		const handlers: string[] = [];
		for (const attribute of node.attributes as Node[]) {
			const name = attribute.name as string;
			if (attribute.type === 'Attribute' && name in WINDOW_KEYS) {
				const value = handler_of(attribute);
				if (value === null) continue;
				handlers.push(`${WINDOW_KEYS[name]}: (__gpuix_event) => (${value})?.(__gpuix_event)`);
				window_keys ??= attribute;
				if (name.endsWith('capture')) warn(attribute.start, `\`${name}\` on <svelte:window> runs after the focused element's own handlers, not before them.`);
			} else if (attribute.type === 'Attribute' && name === 'onresize') {
				const value = handler_of(attribute);
				if (value === null) continue;
				effects.push(`const __gpuix_resize = ${helper('on_resize')}((__gpuix_event) => (${value})?.(__gpuix_event)); $effect(() => __gpuix_resize());`);
			} else if (attribute.type === 'BindDirective' && name in WINDOW_SIZES) {
				const { set } = accessors(attribute.expression as Expression);
				effects.push(`$effect(() => { ${set(`${helper('window_size')}.${WINDOW_SIZES[name]}`)}; });`);
			} else if (attribute.type === 'Attribute' && WINDOW_POINTER.test(name)) {
				warn(
					attribute.start,
					`\`${name}\` on <svelte:window> is dropped: GPUI has no window-level pointer event, so a click outside an overlay never reaches it. ` +
						'To close an overlay on one, give its element `onmousedownoutside`.'
				);
			} else {
				warn(attribute.start, `\`${text(attribute).split('=')[0]}\` on <svelte:window> has no GPUI equivalent and is dropped.`);
			}
		}
		if (handlers.length > 0) effects.push(`$effect(() => ${helper('window_events')}({ ${handlers.join(', ')} }));`);
		replace(node.start, node.end, '<!-- svelte:window -->');
	}

	function walk(value: unknown) {
		if (Array.isArray(value)) {
			for (const item of value) walk(item);
			return;
		}
		if (value === null || typeof value !== 'object') return;
		const node = value as Node;
		if (node.type === 'EachBlock') {
			walk(node.expression);
			const scope = new Set<string>();
			pattern_names(node.context, scope);
			if (typeof node.index === 'string') scope.add(node.index);
			each_scopes.push(scope);
			walk(node.key);
			walk(node.body);
			each_scopes.pop();
			walk(node.fallback);
			return;
		}
		if (node.type === 'RegularElement' || node.type === 'SvelteElement') {
			if (node.type === 'RegularElement' && node.name === 'svg') svg_with_html(node);
			element(node);
		} else if (node.type === 'SvelteWindow') {
			svelte_window(node);
		} else if (node.type === 'HtmlTag') {
			if (handled.has(node)) return;
			html = true;
			replace(node.start, node.end, `{@render __gpuix_html(${helper('parse_html')}(${text(node.expression as Expression)}))}`);
			return;
		}
		for (const key in node) {
			if (key !== 'type' && key !== 'start' && key !== 'end' && key !== 'loc') walk(node[key]);
		}
	}

	walk(ast.fragment);
	if (ranges.length === 0 && inserts.length === 0) return { code: source, map: null, warnings, edits: [] };

	if (window_keys && ast.instance && /\binstanceof\s+(?:HTML\w*Element|Element|Node)\b/.test(text(ast.instance as unknown as Node))) {
		warn(
			(window_keys as Node).start,
			"a <svelte:window> key handler's `event.target` is a GPUI node, not a DOM element: `instanceof HTMLElement` throws where there is no DOM."
		);
	}

	if (html) insert(source.length, HTML_SNIPPET);

	if (helpers.size > 0 || effects.length > 0) {
		const names = [...helpers].sort().map((name) => `${name} as __gpuix_${name}`);
		const imports = names.length > 0 ? `import { ${names.join(', ')} } from ${JSON.stringify(compat_module(renderer_module))}; ` : '';
		const injected = imports + effects.join(' ');
		const instance = ast.instance as (AST.Script & { content: Node }) | null;
		if (instance) insert(instance.content.start, injected);
		else insert(0, `<script lang="ts">${injected}</script>`);
	}

	// Rewrites first and insertions after, so an insertion beside a removed attribute is never removed with it.
	const s = new MagicString(source);
	for (const range of ranges) {
		if (range.text === '') s.remove(range.start, range.end);
		else s.overwrite(range.start, range.end, range.text);
	}
	for (const { at, text: value } of inserts) s.appendLeft(at, value);

	const edits = sorted_edits([
		...ranges.map((range) => ({ start: range.start, end: range.end, length: range.text.length })),
		...inserts.map((item) => ({ start: item.at, end: item.at, length: item.text.length }))
	]);
	return { code: s.toString(), map: s.generateMap({ hires: true, includeContent: true, source: filename }), warnings, edits };
}
