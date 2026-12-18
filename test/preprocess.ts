/**
 * `customRenderer` refuses `bind:` on elements, `<svelte:window>` and `{@html}`; the preprocessor rewrites them so a
 * component written for the browser compiles for GPUI too. This runs on a stub native, so it covers Linux as well.
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { flushSync, mount, unmount } from 'svelte';
import renderer, { create_root, set_native } from '../src/renderer.ts';
import { handle_event } from '../src/render.ts';
import { compile_source } from '../src/compile-core.ts';
import { compat_module, preprocess } from '../src/preprocess.ts';
import { parse_html, to_number } from '../src/compat.ts';
import { check, finish } from 'gpuix-svelte/test';
import type { ShadowNode } from '../src/types.ts';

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

check('a number input holds a number, and null when empty', [to_number('42'), to_number(' '), to_number('1.5')], [42, null, 1.5]);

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
check('scripts, styles, comments, handlers and script URLs are dropped', JSON.stringify(unsafe), JSON.stringify([
	{ tag: 'a', text: '', attrs: { title: 't' }, children: [{ tag: null, text: 'go', attrs: {}, children: [], void: false }], void: false },
	{ tag: 'img', text: '', attrs: { src: 'x' }, children: [], void: true }
]));
check('svg children close themselves', parse_html('<path d="M0 0"/><circle r="2"></circle>').map((n) => [n.tag, n.void, n.attrs]), [
	['path', true, { d: 'M0 0' }],
	['circle', false, { r: '2' }]
]);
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
	let { show = true }: { show?: boolean } = $props();
	let text = $state('start');
	let amount = $state<number | null>(1);
	let width = $state(0);
	let height = $state(0);
	let box: unknown = $state(null);
	let changes = $state(0);
	let keys = $state<string[]>([]);
	let sized = $state(0);

	const onchange = () => changes++;
	const onkey = (event: { key?: string }) => keys.push(event.key ?? '?');
	const onresize = () => sized++;

	export const snapshot = () => ({ text, amount, width, height, box, changes, keys: [...keys], sized });
</script>

<svelte:window onkeydown={onkey} onresize={onresize} onpointerdown={() => {}} />

<input data-testid="text" bind:value={text} {onchange} />
<input data-testid="amount" type="number" bind:value={amount} />
<div data-testid="measured" bind:clientWidth={width} bind:offsetHeight={height}>measured</div>
{#if show}
	<div data-testid="held" bind:this={box}>held</div>
{/if}
`);
writeFileSync(new URL('Html.svelte', dir), `<script lang="ts">
	let { html }: { html: string } = $props();
</script>

<div data-testid="host">{@html html}</div>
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
const bind = mount(Bind, { renderer, target, props: { show: true } }) as unknown as { snapshot(): Record<string, unknown> };
flushSync();

const text = by_test_id('text')!;
check('bind:value passes the value down', text.attrs.value, 'start');
handle_event({ elementId: text.nativeId!, eventType: 'change', value: 'typed' });
check('and an edit comes back up, with the element’s own onchange still called', [bind.snapshot().text, bind.snapshot().changes, text.attrs.value], ['typed', 1, 'typed']);

const amount = by_test_id('amount')!;
handle_event({ elementId: amount.nativeId!, eventType: 'change', value: '7.5' });
check('a number input binds a number', bind.snapshot().amount, 7.5);
handle_event({ elementId: amount.nativeId!, eventType: 'change', value: '' });
check('and null once cleared', bind.snapshot().amount, null);

const measured = by_test_id('measured')!;
handle_event({ elementId: measured.nativeId!, eventType: 'layout', width: 120, height: 34 });
check('size bindings follow layout', [bind.snapshot().width, bind.snapshot().height], [120, 34]);

check('bind:this holds the node itself while it is mounted', bind.snapshot().box === by_test_id('held'), true);

check('svelte:window keydown subscribes to the window’s keys', window_id !== null, true);
handle_event({ elementId: window_id!, eventType: 'windowKeyDown', key: 'k' });
check('and gets them', bind.snapshot().keys, ['k']);
check('resize does not fire on mount', bind.snapshot().sized, 0);

const Html = (await import(new URL('Html.svelte', dir).href)).default;
const html = mount(Html, { renderer, target, props: { html: 'Hello <b>there</b><script>boom()</script>' } });
flushSync();
const host = by_test_id('host')!;
check('{@html} renders its markup as nodes', [text_of(host), [...walk(host)].some((n) => n.name === 'script')], ['Hello there', false]);
await unmount(html);

await unmount(bind);
flushSync();
handle_event({ elementId: window_id!, eventType: 'windowKeyDown', key: 'x' });
check('unmounting unsubscribes from the window', bind.snapshot().keys, ['k']);
check('and lets go of the node bind:this held', bind.snapshot().box, null);
rmSync(dir, { recursive: true, force: true });

finish('preprocess', 26);
