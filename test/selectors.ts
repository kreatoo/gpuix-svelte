/**
 * One element per selector feature (test/fixtures/html/Selectors.svelte), each carrying the colour CSS gives it. The
 * GPUI half mounts it on a fake native and reads what the renderer shipped; the browser half, wherever a Chrome is
 * installed, renders the same component on the server, loads it in headless Chrome and reads its computed styles.
 * Both are held to the fixture's expectations, so the two agree with each other and with CSS.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { compile } from 'svelte/compiler';
import { check, finish } from 'gpuix-svelte/test';
import renderer, { dispatch, generated_id, inspect_styles, style_of } from '../src/renderer.ts';
import type { ShadowNode } from '../src/types.ts';
import { mount_fake } from './fake-native.ts';

const FIXTURE = fileURLToPath(new URL('./fixtures/html/Selectors.svelte', import.meta.url));

interface Expected {
	color: string | null;
	before: [string, string | null] | null;
	after: [string, string | null] | null;
}

const generated = (value: string | undefined): [string, string | null] | null => {
	if (value === undefined) return null;
	const [text, color] = value.split('|');
	return [text, color === 'none' ? null : color];
};

// --- GPUI ------------------------------------------------------------------------
const warnings: string[] = [];
const warn = console.warn;
console.warn = (message) => warnings.push(String(message));
inspect_styles(true);
// Through a URL, so type checking stays out of a fixture written in HTML's attributes (test/fixtures/html/README.md).
const Selectors = (await import(new URL('./fixtures/html/Selectors.svelte', import.meta.url).href)).default;
const { native, root, settle } = await mount_fake(Selectors);
console.warn = warn;
check('every selector in the fixture compiles', warnings.filter((w) => w.includes('has no GPUI equivalent')), []);

const cases = new Map<string, { node: ShadowNode; expected: Expected }>();
const focus: ShadowNode[] = [];
(function collect(n: ShadowNode) {
	for (let c = n.first; c; c = c.next) {
		if (c.kind !== 'element') continue;
		const name = c.attrs['data-case'];
		if (typeof name === 'string') {
			const expect = String(c.attrs['data-expect']);
			cases.set(name, {
				node: c,
				expected: { color: expect === 'none' ? null : expect, before: generated(c.attrs['data-before'] as string | undefined), after: generated(c.attrs['data-after'] as string | undefined) }
			});
		}
		if (c.attrs['data-focus'] != null) focus.push(c);
		collect(c);
	}
})(root);
for (const n of focus) dispatch({ elementId: n.nativeId!, eventType: 'focus' });
settle();

function gpui_generated(n: ShadowNode, which: 'before' | 'after'): [string, string | null] | null {
	const id = generated_id(n, which);
	if (id === null) return null;
	const box = native.nodes.get(id)!;
	return [box.text ?? '', (box.style.color as string | undefined)?.toLowerCase() ?? null];
}

for (const [name, { node, expected }] of cases) {
	const got: Expected = {
		color: (style_of(node)?.color as string | undefined)?.toLowerCase() ?? null,
		before: gpui_generated(node, 'before'),
		after: gpui_generated(node, 'after')
	};
	check(`GPUI: ${name}`, got, expected);
}

// A generated box keeps its place as its element's children change, and follows the attribute `attr()` reads.
const gen = cases.get('::before and ::after')!.node;
const order = () => native.nodes.get(gen.nativeId!)!.children.map((c) => (c.id === generated_id(gen, 'before') ? 'before' : c.id === generated_id(gen, 'after') ? 'after' : c.type));
check('a ::before is its element\'s first native child and an ::after its last', order()[0] === 'before' && order().at(-1) === 'after', true);
renderer.insert(gen, renderer.createElement('div'), null);
settle();
check('and a child appended later lands between them', order().slice(-2), ['div', 'after']);
const with_attr = cases.get('::after with attr()')!.node;
renderer.setAttribute(with_attr, 'data-n', '8');
settle();
check('attr() follows the attribute', gpui_generated(with_attr, 'after'), ['#8', null]);

// --- a browser --------------------------------------------------------------------
const CHROMES = [
	process.env.CHROME_PATH,
	'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
	'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
	'/usr/bin/google-chrome',
	'/usr/bin/google-chrome-stable',
	'/usr/bin/chromium',
	'/usr/bin/chromium-browser'
];
const chrome = CHROMES.find((path) => path && existsSync(path));
let browser_checks = 0;

if (chrome === undefined) {
	console.log('skip the browser half: no Chrome here (set CHROME_PATH to one)');
} else {
	const dir = new URL('./.selectors-tmp/', import.meta.url);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	const server = compile(readFileSync(FIXTURE, 'utf8'), { filename: FIXTURE, generate: 'server', css: 'injected' }).js.code;
	const module = new URL('Selectors.server.js', dir);
	writeFileSync(module, server);
	const { render } = await import('svelte/server');
	const page = render((await import(module.href)).default);
	const html = new URL('index.html', dir);
	writeFileSync(
		html,
		`<!doctype html><html><head><meta charset="utf-8">${page.head}</head><body>${page.body}<pre id="out"></pre><script>
const text = (el, value) => {
	if (value === 'none' || value === 'normal') return null;
	let out = '';
	for (const m of value.matchAll(/"((?:[^"\\\\]|\\\\.)*)"|attr\\(([^)]+)\\)/g)) out += m[1] !== undefined ? m[1].replace(/\\\\(.)/g, '$1') : el.getAttribute(m[2].trim()) ?? '';
	return out;
};
for (const el of document.querySelectorAll('[data-focus]')) el.focus();
const out = {};
for (const el of document.querySelectorAll('[data-case]')) {
	const pick = (pseudo) => { const s = getComputedStyle(el, pseudo); return [text(el, s.content), s.color]; };
	out[el.dataset.case] = { color: getComputedStyle(el).color, before: pick('::before'), after: pick('::after') };
}
document.getElementById('out').textContent = JSON.stringify(out);
</script></body></html>`
	);
	const dumped = execFileSync(chrome, ['--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--dump-dom', html.href], { encoding: 'utf8', timeout: 60_000 });
	const json = /<pre id="out">([\s\S]*?)<\/pre>/.exec(dumped)?.[1] ?? '{}';
	const seen = JSON.parse(json.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')) as Record<string, { color: string; before: [string | null, string]; after: [string | null, string] }>;
	rmSync(dir, { recursive: true, force: true });

	const rgb = (hex: string) => `rgb(${[1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)).join(', ')})`;
	const INHERITED = '#999999';
	for (const [name, { expected }] of cases) {
		const own = expected.color ?? INHERITED;
		const box = (g: [string, string | null] | null) => (g === null ? [null] : [g[0], rgb(g[1] ?? own)]);
		const got = seen[name];
		browser_checks++;
		check(
			`browser: ${name}`,
			got && { color: got.color, before: got.before[0] === null ? [null] : got.before, after: got.after[0] === null ? [null] : got.after },
			{ color: rgb(own), before: box(expected.before), after: box(expected.after) }
		);
	}
}

finish('selectors', 4 + cases.size + browser_checks);
