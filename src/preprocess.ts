/**
 * Rewrites the markup `customRenderer` refuses — `bind:` on elements, `<svelte:window>` and `{@html}` — into
 * attributes, attachments and effects it accepts, so the same component compiles for the browser and for GPUI.
 * Every rewrite keeps the line count, so the compiler's own messages still point at the right line.
 */

import { parse, type AST } from 'svelte/compiler';

interface Edit {
	start: number;
	end: number;
	text: string;
}

interface Node {
	type?: string;
	start: number;
	end: number;
	[key: string]: unknown;
}

type Expression = Node;

export interface Preprocessed {
	code: string;
	/** One line per thing that compiles but behaves differently than in a browser, with its line number. */
	warnings: string[];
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

/** The same rewrite as a Svelte preprocessor, for `svelte.config.js` and bundler plugins that compile for GPUI. */
export function gpuix_preprocess(renderer_module = 'gpuix-svelte/renderer') {
	return {
		name: 'gpuix-svelte',
		markup: ({ content }: { content: string }) => ({ code: preprocess(content, renderer_module).code })
	};
}

export function preprocess(source: string, renderer_module: string): Preprocessed {
	if (!QUICK.test(source)) return { code: source, warnings: [] };

	let ast: AST.Root;
	try {
		ast = parse(source, { modern: true });
	} catch {
		// The compiler reports the same syntax error with its own location.
		return { code: source, warnings: [] };
	}

	const edits: Edit[] = [];
	const warnings: string[] = [];
	const helpers = new Set<string>();
	const effects: string[] = [];
	let html = false;

	const line_of = (offset: number) => source.slice(0, offset).split('\n').length;
	const warn = (offset: number, message: string) => warnings.push(`line ${line_of(offset)}: ${message}`);
	const text = (node: Node) => source.slice(node.start, node.end);
	// The removed text's newlines go after the replacement, which keeps every later line where it was.
	const replace = (start: number, end: number, replacement: string) =>
		edits.push({ start, end, text: replacement + '\n'.repeat(source.slice(start, end).split('\n').length - 1) });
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

	function element(node: Node) {
		const attributes = node.attributes as Node[];
		/** Statements to run per event, in attribute order, and the handlers already on the element. */
		const handlers = new Map<string, string[]>();
		const existing = new Map<string, Node>();
		const added: string[] = [];
		let insert_at = -1;

		const on = (event: string, statement: string) => {
			const list = handlers.get(event) ?? [];
			list.push(statement);
			handlers.set(event, list);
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
			if (insert_at === -1) insert_at = attribute.start;

			if (name === 'this') {
				const value = '__gpuix_value';
				added.push(`{@attach (__gpuix_target) => ${helper('bind_this')}(__gpuix_target, (${value}) => { ${set(value)}; }, () => ${get})}`);
			} else if (name === 'value') {
				const numeric = static_type === 'number' || static_type === 'range';
				const value = numeric ? `${helper('to_number')}(__gpuix_event.value)` : '__gpuix_event.value';
				added.push(numeric ? `value={String(${get} ?? '')}` : `value={${get}}`);
				on('change', `${set(value)};`);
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
			replace(attribute.start, attribute.end, '');
		}

		for (const [event, statements] of handlers) {
			const old = existing.get(event);
			let call = '';
			if (old) {
				const value = old.value as Node | Node[] | true;
				if (value !== true && !Array.isArray(value)) call = ` (${text(value.expression as Expression)})?.(__gpuix_event);`;
				replace(old.start, old.end, '');
			}
			added.push(`on${event}={(__gpuix_event) => { ${statements.join(' ')}${call} }}`);
		}

		if (added.length > 0) edits.push({ start: insert_at, end: insert_at, text: added.join(' ') + ' ' });
	}

	function svelte_window(node: Node) {
		const handlers: string[] = [];
		for (const attribute of node.attributes as Node[]) {
			const name = attribute.name as string;
			if (attribute.type === 'Attribute' && name in WINDOW_KEYS) {
				const value = attribute.value as Node | true | Node[];
				if (value === true || Array.isArray(value)) continue;
				handlers.push(`${WINDOW_KEYS[name]}: (__gpuix_event) => (${text(value.expression as Expression)})?.(__gpuix_event)`);
				if (name.endsWith('capture')) warn(attribute.start, `\`${name}\` on <svelte:window> runs after the focused element's own handlers, not before them.`);
			} else if (attribute.type === 'Attribute' && name === 'onresize') {
				const value = attribute.value as Node | true | Node[];
				if (value === true || Array.isArray(value)) continue;
				effects.push(
					`const __gpuix_resize = ${helper('on_resize')}((__gpuix_event) => (${text(value.expression as Expression)})?.(__gpuix_event)); $effect(() => __gpuix_resize());`
				);
			} else if (attribute.type === 'BindDirective' && name in WINDOW_SIZES) {
				const { set } = accessors(attribute.expression as Expression);
				effects.push(`$effect(() => { ${set(`${helper('window_size')}.${WINDOW_SIZES[name]}`)}; });`);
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
		if (node.type === 'RegularElement' || node.type === 'SvelteElement') element(node);
		else if (node.type === 'SvelteWindow') svelte_window(node);
		else if (node.type === 'HtmlTag') {
			html = true;
			replace(node.start, node.end, `{@render __gpuix_html(${helper('parse_html')}(${text(node.expression as Expression)}))}`);
			return;
		}
		for (const key in node) {
			if (key !== 'type' && key !== 'start' && key !== 'end' && key !== 'loc') walk(node[key]);
		}
	}

	walk(ast.fragment);
	if (edits.length === 0) return { code: source, warnings };

	if (html) edits.push({ start: source.length, end: source.length, text: HTML_SNIPPET });

	if (helpers.size > 0 || effects.length > 0) {
		const names = [...helpers].sort().map((name) => `${name} as __gpuix_${name}`);
		const imports = names.length > 0 ? `import { ${names.join(', ')} } from ${JSON.stringify(compat_module(renderer_module))}; ` : '';
		const injected = imports + effects.join(' ');
		const instance = ast.instance as (AST.Script & { content: Node }) | null;
		if (instance) edits.push({ start: instance.content.start, end: instance.content.start, text: injected });
		else edits.push({ start: 0, end: 0, text: `<script lang="ts">${injected}</script>` });
	}

	edits.sort((a, b) => b.start - a.start || b.end - a.end);
	let code = source;
	for (const edit of edits) code = code.slice(0, edit.start) + edit.text + code.slice(edit.end);
	return { code, warnings };
}
