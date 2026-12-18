/**
 * Global stylesheets and CSS modules: a component that imports a `.css` (with an `@import` and `:root` variables) and a
 * `*.module.css` beside its own `<style>` gets the styles a DOM build of it computes in a browser. The GPUI half runs on
 * a fake native everywhere; the DOM half builds the same component with Vite and reads it in headless Chrome, wherever
 * one is installed. Then a `.css` edit reloads its sheet and restyles the tree without remounting it.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { check, finish } from 'gpuix-svelte/test';
import { compile_css } from '../src/compile.ts';
import { reload_stylesheet } from '../src/hot.ts';
import { inspect_styles, reset_style_counters, set_html_attribute, style_counters, style_of } from '../src/renderer.ts';
import type { ShadowNode } from '../src/types.ts';
import { mount_fake } from './fake-native.ts';

const FIXTURE = fileURLToPath(new URL('./fixtures/html/stylesheets/', import.meta.url));

// --- the compiled module --------------------------------------------------------------
const module_code = compile_css(join(FIXTURE, 'card.module.css'));
const classes = JSON.parse(/export default (\{.*\});/.exec(module_code)?.[1] ?? '{}') as Record<string, string>;
check('a CSS module exports its classes renamed, and only those outside :global()', [Object.keys(classes), /^card_[a-z0-9]+$/.test(classes.card ?? '')], [['card'], true]);
check('a global sheet imports what it @imports first', compile_css(join(FIXTURE, 'base.css')).startsWith('import "./tokens.css";'), true);

// --- GPUI --------------------------------------------------------------------------
const warnings: string[] = [];
const warn = console.warn;
console.warn = (message) => warnings.push(String(message));
inspect_styles(true);
// Through a URL, so type checking stays out of a fixture written for a browser too (test/fixtures/html/README.md).
const App = (await import(new URL('./fixtures/html/stylesheets/App.svelte', import.meta.url).href)).default;
const { native, root, settle } = await mount_fake(App);
console.warn = warn;
check('nothing in the sheets is refused', warnings.filter((w) => w.includes('has no GPUI equivalent')), []);

const cases = new Map<string, { node: ShadowNode; expect: string | null }>();
(function collect(n: ShadowNode) {
	for (let c = n.first; c; c = c.next) {
		if (c.kind !== 'element') continue;
		const name = c.attrs['data-case'];
		if (typeof name === 'string') cases.set(name, { node: c, expect: c.attrs['data-expect'] === 'none' ? null : String(c.attrs['data-expect']) });
		collect(c);
	}
})(root);
const color = (n: ShadowNode) => (style_of(n)?.color as string | undefined)?.toLowerCase() ?? null;

check('GPUI: body is the window\'s root element', color(root), '#313131');
for (const [name, { node, expect }] of cases) check(`GPUI: ${name}`, color(node), expect);

// --- <html>'s attributes ---------------------------------------------------------------
const title = cases.get('a global class')!.node;
const accent = cases.get('a variable from an @imported :root')!.node;
reset_style_counters();
set_html_attribute('data-theme', 'dark');
settle();
check('an attribute on <html> restyles what a rule reads it for, and only that', [color(title), style_counters().restyles], ['#3a3a3a', 1]);
set_html_attribute('class', 'dark');
settle();
check('and a class on <html> switches a :root.dark palette', color(accent), '#3b3b3b');
set_html_attribute('data-theme', null);
set_html_attribute('class', null);
settle();
check('removing them gives both back', [color(title), color(accent)], ['#323232', '#303030']);

// --- a sheet loaded later, then edited -------------------------------------------------
const tmp = new URL('./.stylesheets-tmp/', import.meta.url);
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });
const hot = fileURLToPath(new URL('hot.css', tmp));
const hot_node = cases.get('a sheet loaded later')!.node;
writeFileSync(hot, '.hot-case { color: #383838; }\n');
await reload_stylesheet(hot, 1);
settle();
check('a sheet imported once the tree is up restyles it at the next commit', color(hot_node), '#383838');

native.keep_log = true;
native.log = [];
writeFileSync(hot, '.hot-case { color: #393939; }\n');
await reload_stylesheet(hot, 2);
settle();
native.keep_log = false;
check('an edited sheet restyles in place: nothing is created or destroyed, so nothing remounts', [color(hot_node), native.log.filter(([op]) => op === 'createElement' || op === 'destroyElement').length], ['#393939', 0]);
check('and only what its rules can match restyles', native.log.filter(([op]) => op === 'setStyle').length < cases.size, true);
rmSync(tmp, { recursive: true, force: true });

// --- the DOM build in a browser --------------------------------------------------------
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
let dom_checks = 0;

if (chrome === undefined || process.versions.bun) {
	console.log(`skip the DOM half: ${chrome === undefined ? 'no Chrome here (set CHROME_PATH to one)' : 'Vite builds it under Node'}`);
} else {
	const { build } = await import('vite');
	const { dom_plugins } = await import('../scripts/vite-dom.ts');
	const out = fileURLToPath(new URL('./.stylesheets-dom/', import.meta.url));
	await build({ root: FIXTURE, configFile: false, logLevel: 'error', base: './', plugins: dom_plugins(), build: { outDir: out, emptyOutDir: true } });
	const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
	const server = createServer((req, res) => {
		const file = join(out, req.url === '/' ? 'index.html' : decodeURIComponent(req.url!.split('?')[0]));
		if (!file.startsWith(out) || !existsSync(file)) return void res.writeHead(404).end();
		res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as { port: number };
	const { stdout } = await promisify(execFile)(chrome, ['--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--virtual-time-budget=5000', '--dump-dom', `http://127.0.0.1:${port}/`], { encoding: 'utf8', timeout: 60_000 });
	server.close();
	rmSync(out, { recursive: true, force: true });
	const json = /<pre id="out">([\s\S]*?)<\/pre>/.exec(stdout)?.[1] ?? '{}';
	const seen = JSON.parse(json.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')) as Record<string, string>;

	const rgb = (hex: string) => `rgb(${[1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)).join(', ')})`;
	dom_checks++;
	check('DOM: body', seen.body ?? null, rgb('#313131'));
	for (const [name, { expect }] of cases) {
		if (name === 'a sheet loaded later') continue;
		dom_checks++;
		check(`DOM: ${name}`, seen[name] ?? null, rgb(expect ?? '#313131'));
	}
}

finish('stylesheets', 10 + cases.size + dom_checks);
