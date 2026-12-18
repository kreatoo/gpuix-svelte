/**
 * `customRenderer` refuses `bind:` on elements, `<svelte:window>` and `{@html}`; the preprocessor rewrites them so a
 * component written for the browser compiles for GPUI too. This runs on a stub native, so it covers Linux as well.
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { flushSync, mount, unmount } from 'svelte';
import renderer, { create_root, set_native } from '../src/renderer.ts';
import { handle_event } from '../src/render.ts';
import { compile_source } from '../src/compile-core.ts';
import { compat_module, gpuix_preprocess, preprocess } from '../src/preprocess.ts';
import { dom_key, parse_html, to_number } from '../src/compat.ts';
import { MAX_DEPTH, safe_url, sanitize_svg } from '../src/parse-html.ts';
import { check, finish } from 'gpuix-svelte/test';
import type { ShadowNode } from '../src/types.ts';

/** Runs pending effects, then the microtasks they queued (a `bind:this` letting go of its node waits for one). */
async function settle(): Promise<void> {
	flushSync();
	await new Promise((resolve) => setTimeout(resolve, 0));
	flushSync();
}

const source = `<script lang="ts">
	let value = $state('');
	let el = $state(null);
</script>

<svelte:window
	onkeydown={() => {}}
	onfocus={() => {}}
/>
<input
	bind:value
	bind:this={el}
/>
<p>{@html value}</p>
<input type="checkbox" bind:checked={value} />
`;

const out = preprocess(source, 'gpuix-svelte/renderer');
check('every rewrite keeps the line count, so the compiler points at the right lines', out.code.split('\n').length, source.split('\n').length);
check('nothing the compiler refuses is left', [/bind:(value|this|checked)/.test(out.code), out.code.includes('<svelte:window'), out.code.includes('{@html')], [false, false, false]);
check(
	'what behaves differently from a browser is named, with its line',
	out.warnings,
	['line 8: `onfocus` on <svelte:window> has no GPUI equivalent and is dropped.', 'line 15: `bind:checked` passes the value down only; GPUI reports no checked state back yet.']
);
check('a component with none of these is returned as it was', preprocess('<div>{x}</div>', 'r').code, '<div>{x}</div>');

const warnings: string[] = [];
compile_source(source, 'Fixture.svelte', 'gpuix-svelte/renderer', (message) => void warnings.push(message));
check('the rewritten component compiles, and the warnings reach the loader', warnings.filter((w) => w.includes('Fixture.svelte: line')).length, 2);

let refused = '';
try {
	compile_source('<script>let g = $state([]);</script><input type="checkbox" bind:group={g} />', 'Group.svelte', 'gpuix-svelte/renderer', () => {});
} catch (error) {
	refused = (error as Error).message;
}
check('a binding with no rewrite still fails with the compiler’s own message', refused.includes('not compatible with `customRenderer`'), true);

check('helpers come from beside the renderer the loader was given', [compat_module('gpuix-svelte/renderer'), compat_module('/abs/src/renderer.ts'), compat_module('custom-renderer-pkg')], [
	'gpuix-svelte/compat',
	'/abs/src/compat.ts',
	'gpuix-svelte/compat'
]);

check('a number input holds a number, and null when empty or not a number yet', [to_number('42'), to_number(' '), to_number('1.5'), to_number('-'), to_number('1e')], [42, null, 1.5, null, null]);
check('window handlers get the DOM’s key names', ['escape', 'enter', 'down', 'f2', 'space', 'k', 'pageup'].map((key) => dom_key(key)), ['Escape', 'Enter', 'ArrowDown', 'F2', ' ', 'k', 'PageUp']);

// The map takes the compiler's errors back to the column they were written at.
const misplaced = '<script>let v = $state(\'\'); let g = $state([]);</script>\n<input bind:value={v} /><input type="checkbox" bind:group={g} />';
let located: { start?: { line: number; column: number }; frame?: string } = {};
try {
	compile_source(misplaced, 'Columns.svelte', 'gpuix-svelte/renderer', () => {});
} catch (error) {
	located = error as typeof located;
}
check('an error after a rewrite points at the line and column as written', [located.start?.line, located.start?.column, located.frame?.includes('bind:value={v}')], [2, misplaced.split('\n')[1].indexOf('bind:group'), true]);
const mapped = gpuix_preprocess().markup({ content: '<input bind:value={v} />', filename: 'Mapped.svelte' });
const map = 'map' in mapped ? (mapped.map as { sources: string[]; mappings: string } | undefined) : undefined;
check('the preprocessor hands Svelte a source map', [map?.sources[0], (map?.mappings.length ?? 0) > 0], ['Mapped.svelte', true]);

const spread = preprocess('<input bind:value={v} {...rest} />', 'gpuix-svelte/renderer').code;
check('a spread after a binding goes first, so it can’t take the binding’s place', [spread.indexOf('{...rest}') < spread.indexOf('value={'), spread.includes('(rest)?.onchange')], [true, true]);
const warned = preprocess('<script>const f = (e) => e.target instanceof HTMLElement;</script><svelte:window onkeydown={f} /><input bind:value={v} onchange="go()" />', 'gpuix-svelte/renderer').warnings;
check('a string handler and a DOM-only `instanceof` in a window key handler are named', [warned.some((w) => w.includes('`onchange` is a string')), warned.some((w) => w.includes('instanceof HTMLElement'))], [true, true]);
const in_each = preprocess('<script>let rows = $state([]);</script>{#each items as item, i (item.id)}<div bind:this={rows[i]}></div>{/each}<div bind:this={rows[0]}></div>', 'r').code;
check('bind:this inside an {#each} follows the block’s own names, and outside it follows none', [in_each.includes('((i) =>'), in_each.match(/\(\(i\) =>/g)?.length], [true, 1]);
const icon = preprocess('<script>let { name, size } = $props();</script><svg width={size} class="x" viewBox="0 0 16 16" stroke="currentColor">{@html ICONS[name]}</svg>', 'gpuix-svelte/renderer').code;
check('{@html} inside an <svg> becomes its source, with its own opening tag', [icon.includes('source={__gpuix_svg_source(`<svg width="${__gpuix_attr(size)}" viewBox="0 0 16 16" stroke="currentColor">`, ICONS[name])}'), icon.includes('__gpuix_html')], [true, false]);
const commented = preprocess('<svg viewBox="0 0 16 16"><!-- icon -->{@html ICON}</svg>', 'gpuix-svelte/renderer').code;
check('a comment beside the {@html} doesn’t keep it out of the svg’s source', commented.includes('__gpuix_svg_source('), true);
check('a key named like an object property stays as GPUI names it', [dom_key('constructor'), dom_key('toString')], ['constructor', 'toString']);

// {@html}: a tree of plain nodes, with what a page could run taken out.
check(
	'markup becomes elements and text, entities decoded and whitespace collapsed',
	parse_html('<p class="a">Fish &amp;\n  chips<br>now</p>'),
	[
		{
			tag: 'p',
			text: '',
			attrs: { class: 'a' },
			children: [
				{ tag: null, text: 'Fish & chips', attrs: {}, children: [], void: false },
				{ tag: 'br', text: '', attrs: {}, children: [], void: true },
				{ tag: null, text: 'now', attrs: {}, children: [], void: false }
			],
			void: false
		}
	]
);
const unsafe = parse_html('<script>alert(1)</script><style>p{}</style><a href="javascript:alert(1)" onclick="x()" title=t>go</a><!-- c --><img src=x onerror=y />');
check('scripts, styles, comments, handlers and script URLs are dropped, and an image only loads from the web', JSON.stringify(unsafe), JSON.stringify([
	{ tag: 'a', text: '', attrs: { title: 't' }, children: [{ tag: null, text: 'go', attrs: {}, children: [], void: false }], void: false }
]));
const cover = parse_html('<div portal hitbox tabindex="0" style="position:absolute;top:0;width:100%;text-align:center">Session expired <input placeholder="API key"><markdown>**x**</markdown><anchored>y</anchored><code>z</code><textarea><b>t</b></textarea><title>gone</title></div>');
check('nothing reaches a GPUI element or prop beyond laying out text', JSON.stringify(cover), JSON.stringify([
	{
		tag: 'div',
		text: '',
		attrs: { style: 'text-align: center' },
		children: [
			{ tag: null, text: 'Session expired ', attrs: {}, children: [], void: false },
			{ tag: null, text: '**x**', attrs: {}, children: [], void: false },
			{ tag: null, text: 'y', attrs: {}, children: [], void: false },
			{ tag: 'samp', text: '', attrs: {}, children: [{ tag: null, text: 'z', attrs: {}, children: [], void: false }], void: false },
			{ tag: null, text: '<b>t</b>', attrs: {}, children: [], void: false }
		],
		void: false
	}
]));
const hrefs = ['java&#9;script:x', 'java&#10;script:x', '&#1;javascript:x', 'file:///etc/passwd', 'vscode://x', 'data: text/html,x', '//evil.test/x', 'https://ok.test/a b', 'mailto:a@b.test', '/docs', '#part', 'a:b/c'];
check(
	'a link keeps http, https, mailto and a relative path, whatever controls or entities hide a scheme in',
	hrefs.map((href) => parse_html(`<a href="${href}">x</a>`)[0].attrs.href ?? null),
	[null, null, null, null, null, null, null, 'https://ok.test/a b', 'mailto:a@b.test', '/docs', '#part', null]
);
check('an image loads over http or https only', [safe_url('https://x.test/a.png', true), safe_url('/local/path', true), safe_url('file:///a.png', true)], ['https://x.test/a.png', null, null]);
check('a name that is no entity stays as written', parse_html('&constructor; &amp;')[0].text, '&constructor; &');
check(
	'an <svg> becomes inert markup for <svg source>, its <style> kept and anything that runs or loads taken out',
	parse_html('<svg width="10" height="12px" onload="x()"><style>.a{fill:red;background:url(http://x.test/i)}@import "y.css";</style><script>x()</script><foreignObject><div>hi</div></foreignObject><use href="#a"/><use href="https://x.test/s.svg#a"/><path class="a" fill="url(#g)" d="M1 1"/></svg>'),
	[{ tag: 'svg', text: '', attrs: { source: '<svg width="10" height="12px" xmlns="http://www.w3.org/2000/svg"><style>.a{fill:red;background:none}</style><use href="#a"/><use/><path class="a" fill="url(#g)" d="M1 1"/></svg>', style: 'width: 10px; height: 12px' }, children: [], void: true }]
);
check(
	'an svg style sheet loses @import and external url() however they are spelled',
	sanitize_svg('<svg><style>@im/**/port "http://evil.test/a.css"; @im\\70 ort "http://evil.test/b.css"; .a{fill:u\\72l(http://evil.test/c)} .b{content:"\\""}</style><path style="fill:u\\72 l(http://evil.test/d);stroke:red"/></svg>').markup,
	'<svg xmlns="http://www.w3.org/2000/svg"><style>  .a{fill:none} .b{content:"\\""}</style><path style="fill:none;stroke:red"/></svg>'
);
check(
	'an svg style loses image-set() and src(), which name a file without url()',
	sanitize_svg('<svg><style>.a{fill:red;background:image-set("https://evil.test/a.png" 1x, url(https://evil.test/b.png) 2x)} .b{background:-webkit-image-set(\'https://evil.test/c.png\' 1x);stroke:blue} .c{mask:src("https://evil.test/d.svg")}</style><path style="fill:image-set(&quot;https://evil.test/e.png&quot; 1x)" /><rect fill="image-set(\'https://evil.test/f.png\' 1x)"/></svg>').markup,
	'<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:red;background:none} .b{background:none;stroke:blue} .c{mask:none}</style><path style="fill:none"/><rect/></svg>'
);
check('xml:base is dropped, so a #reference stays inside the drawing', sanitize_svg('<svg xml:base="file:///etc/passwd" xml:space="preserve"><use href="#a"/></svg>').markup, '<svg xml:space="preserve" xmlns="http://www.w3.org/2000/svg"><use href="#a"/></svg>');
check(
	'an <svg> ends at its own close tag, whatever its style sheet or comments mention',
	parse_html('<svg><style>a{content:"<svg>"}</style><!-- <svg> --></svg><p>after</p>').map((node) => node.tag),
	['svg', 'p']
);
check('svg element and attribute names keep their case', sanitize_svg('<svg viewBox="0 0 1 1"><linearGradient id="g"><stop/></linearGradient></svg>').markup, '<svg viewBox="0 0 1 1" xmlns="http://www.w3.org/2000/svg"><linearGradient id="g"><stop/></linearGradient></svg>');

let depth = 0;
for (let node = parse_html('<b>'.repeat(200) + 'deep')[0]; node; node = node.children[0]) if (node.tag !== null) depth++;
check('nesting stops at a fixed depth, and what is past it stays as text', [depth, JSON.stringify(parse_html('<b>'.repeat(200) + 'deep')).includes('deep')], [MAX_DEPTH, true]);
const timed = (html: string) => {
	const started = performance.now();
	parse_html(html);
	return performance.now() - started;
};
check(
	'parsing stays linear: thousands of open or skipped tags take well under a second',
	[timed('<p>'.repeat(40000) + '</q>'.repeat(40000)), timed('<style></style>'.repeat(40000)), timed('<p>'.repeat(40000) + '</p>'.repeat(40000))].map((ms) => ms < 1000),
	[true, true, true]
);
check('pre keeps its whitespace', parse_html('<pre>a\n  b</pre>')[0].children[0].text, 'a\n  b');
check('an unclosed tag ends with its parent, and a stray `<` is text', JSON.stringify(parse_html('<b>x < y<i>z</b>!')), JSON.stringify([
	{
		tag: 'b',
		text: '',
		attrs: {},
		children: [
			{ tag: null, text: 'x ', attrs: {}, children: [], void: false },
			{ tag: null, text: '<', attrs: {}, children: [], void: false },
			{ tag: null, text: ' y', attrs: {}, children: [], void: false },
			{ tag: 'i', text: '', attrs: {}, children: [{ tag: null, text: 'z', attrs: {}, children: [], void: false }], void: false }
		],
		void: false
	},
	{ tag: null, text: '!', attrs: {}, children: [], void: false }
]));
check('null and undefined render nothing', [parse_html(null), parse_html(undefined)], [[], []]);

// At runtime, on a stub native. The fixtures are written the browser's way, which the GPUI element types
// don't describe, so they are written out here rather than kept where svelte-check would read them.
const dir = new URL('./.compat-tmp/', import.meta.url);
mkdirSync(dir, { recursive: true });
writeFileSync(new URL('Bind.svelte', dir), `<script lang="ts">
	import Child from './Child.svelte';

	let text = $state('start');
	let amount = $state<number | null>(1);
	let width = $state(0);
	let height = $state(0);
	let show = $state(true);
	let box: unknown = $state(null);
	let inputs = $state(0);
	let changes = $state(0);
	let keys = $state<string[]>([]);
	let sized = $state(0);
	let spread_value = $state('');
	let spread_changes = $state(0);
	let items = $state(['a', 'b', 'c']);
	let rows = $state<unknown[]>([]);
	let child_value = $state('from parent');
	const rest = { onchange: () => spread_changes++ };

	const oninput = () => inputs++;
	const onchange = () => changes++;
	const onkey = (event: { key?: string }) => keys.push(event.key ?? '?');
	const onresize = () => sized++;

	export const snapshot = () => ({ text, amount, width, height, box, inputs, changes, keys: [...keys], sized, spread_value, spread_changes, child_value });
	export const held = () => $state.snapshot(box);
	export const row_ids = () => rows.map((row) => (row as { attrs?: Record<string, unknown> } | null)?.attrs?.['data-testid'] ?? null);
	export const set = (values: { text?: string; amount?: number | null; show?: boolean; items?: string[]; child_value?: string }) => {
		if (values.text !== undefined) text = values.text;
		if (values.amount !== undefined) amount = values.amount;
		if (values.show !== undefined) show = values.show;
		if (values.items !== undefined) items = values.items;
		if (values.child_value !== undefined) child_value = values.child_value;
	};
</script>

<svelte:window onkeydown={onkey} onresize={onresize} onpointerdown={() => {}} />

<input data-testid="text" bind:value={text} {oninput} {onchange} />
<input data-testid="amount" type="number" bind:value={amount} />
<input data-testid="spread" bind:value={spread_value} {...rest} />
<div data-testid="measured" bind:clientWidth={width} bind:offsetHeight={height}>measured</div>
{#if show}
	<div data-testid="held" bind:this={box}>held</div>
{/if}
{#each items as item, i (item)}
	<div data-testid={'row-' + item} bind:this={rows[i]}>{item}</div>
{/each}
<Child bind:value={child_value} />
`);
writeFileSync(new URL('Child.svelte', dir), `<script lang="ts">
	let { value = $bindable('') }: { value?: string } = $props();
</script>

<input data-testid="child" bind:value />
`);
writeFileSync(new URL('Html.svelte', dir), `<script lang="ts">
	let { html, icon }: { html: string; icon: string } = $props();
</script>

<div data-testid="host">{@html html}</div>
<svg data-testid="icon" viewBox="0 0 16 16">{@html icon}</svg>
`);

let window_id: number | null = null;
set_native({
	applyBatch: () => [],
	setWindowKeyEvents: (down, _up, id) => void (window_id = down ? id : window_id)
});
const target = create_root();

function* walk(node: ShadowNode): Generator<ShadowNode> {
	yield node;
	for (let child = node.first; child; child = child.next) yield* walk(child);
}
const by_test_id = (id: string) => [...walk(target)].find((node) => node.attrs.testId === id || node.attrs['data-testid'] === id);
const text_of = (node: ShadowNode | undefined): string => (node ? [...walk(node)].filter((n) => n.kind === 'text').map((n) => n.data).join('') : '');

const Bind = (await import(new URL('Bind.svelte', dir).href)).default;
const bind = mount(Bind, { renderer, target }) as unknown as {
	snapshot(): Record<string, unknown>;
	held(): unknown;
	row_ids(): unknown[];
	set(values: Record<string, unknown>): void;
};
flushSync();
const edit = (node: ShadowNode, value: string) => handle_event({ elementId: node.nativeId!, eventType: 'change', value });
const fire = (node: ShadowNode, eventType: string) => handle_event({ elementId: node.nativeId!, eventType });

const text = by_test_id('text')!;
check('bind:value passes the value down', text.attrs.value, 'start');
edit(text, 'typed');
check('an edit comes back up and calls the element’s own oninput, while its onchange waits', [bind.snapshot().text, bind.snapshot().inputs, bind.snapshot().changes, text.attrs.value], ['typed', 1, 0, 'typed']);
fire(text, 'blur');
fire(text, 'blur');
check('onchange fires once the field loses focus after an edit, as in a browser', bind.snapshot().changes, 1);
edit(text, 'typed more');
fire(text, 'submit');
check('and on Enter', bind.snapshot().changes, 2);
bind.set({ text: 'set in code' });
flushSync();
check('a value set in code reaches the field', text.attrs.value, 'set in code');

const amount = by_test_id('amount')!;
edit(amount, '7.5');
check('a number input binds a number', bind.snapshot().amount, 7.5);
edit(amount, '');
check('and null once cleared', bind.snapshot().amount, null);
edit(amount, '-');
flushSync();
check('a minus sign on its way to a number stays in the field, and the binding holds null meanwhile', [amount.attrs.value, bind.snapshot().amount], ['-', null]);
edit(amount, '-3');
flushSync();
edit(amount, '-3.');
flushSync();
check('a number’s own spelling is left as typed', [amount.attrs.value, bind.snapshot().amount], ['-3.', -3]);
bind.set({ amount: 12 });
flushSync();
check('and a number set in code replaces it', amount.attrs.value, '12');

const spread_input = by_test_id('spread')!;
edit(spread_input, 'via spread');
fire(spread_input, 'blur');
check('a spread’s onchange beside a binding keeps both working', [bind.snapshot().spread_value, bind.snapshot().spread_changes], ['via spread', 1]);

const measured = by_test_id('measured')!;
handle_event({ elementId: measured.nativeId!, eventType: 'layout', width: 120, height: 34 });
check('size bindings follow layout', [bind.snapshot().width, bind.snapshot().height], [120, 34]);

check('bind:this holds the node itself while it is mounted', bind.snapshot().box === by_test_id('held'), true);
check('and $state.snapshot gives the node back as it is, not a copy of its tree', bind.held() === by_test_id('held'), true);
bind.set({ show: false });
await settle();
check('and null once an {#if} takes it away', bind.snapshot().box, null);

check('bind:this in a keyed {#each} holds each row', bind.row_ids(), ['row-a', 'row-b', 'row-c']);
bind.set({ items: ['c', 'b', 'a'] });
await settle();
check('and follows the rows when they move', bind.row_ids(), ['row-c', 'row-b', 'row-a']);
bind.set({ items: ['c'] });
await settle();
check('and lets go of the rows taken away', bind.row_ids(), ['row-c', null, null]);

const child = by_test_id('child')!;
check('a component binding passes down', child.attrs.value, 'from parent');
edit(child, 'from child');
check('and comes back up through the component', bind.snapshot().child_value, 'from child');

check('svelte:window keydown subscribes to the window’s keys', window_id !== null, true);
handle_event({ elementId: window_id!, eventType: 'windowKeyDown', key: 'k' });
handle_event({ elementId: window_id!, eventType: 'windowKeyDown', key: 'escape' });
check('and gets them, by the DOM’s names', bind.snapshot().keys, ['k', 'Escape']);
check('resize does not fire on mount', bind.snapshot().sized, 0);

const Html = (await import(new URL('Html.svelte', dir).href)).default;
const html = mount(Html, { renderer, target, props: { html: 'Hello <b>there</b><script>boom()</script>', icon: '<path d="M0 0" onclick="x()"/>' } });
flushSync();
const host = by_test_id('host')!;
check('{@html} renders its markup as nodes', [text_of(host), [...walk(host)].some((n) => n.name === 'script')], ['Hello there', false]);
check('{@html} inside an <svg> draws through its source', by_test_id('icon')!.attrs.source, '<svg viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>');
await unmount(html);
const deep = mount(Html, { renderer, target, props: { html: '<b>'.repeat(200) + 'deep', icon: '' } });
flushSync();
check('markup nested far past the cap renders, without overflowing the stack', text_of(by_test_id('host')), 'deep');
await unmount(deep);

await unmount(bind);
await settle();
handle_event({ elementId: window_id!, eventType: 'windowKeyDown', key: 'x' });
check('unmounting unsubscribes from the window', bind.snapshot().keys, ['k', 'Escape']);
check('and lets go of every node bind:this held', bind.row_ids(), [null, null, null]);
rmSync(dir, { recursive: true, force: true });

finish('preprocess', 62);
