// The conformance report: compiles every component of a corpus (yazi's web/src, pinned in corpus/yazi) the way the
// loaders do and counts what still does not reach GPUI. `--json` writes the whole report, `--baseline` compares the
// headline numbers with a saved run, `--summary` appends that comparison as Markdown (CI hands it $GITHUB_STEP_SUMMARY),
// `--write-baseline` saves this run's headline numbers as the new baseline, and `--check` fails unless the numbers match the
// baseline for the same corpus commit: one that went up is a regression, and one that went down is a gain to lock in with
// `--write-baseline`.

import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parse, type AST } from 'svelte/compiler';
import { UNIVERSAL_PROPS } from '@gpuix/native/host';
import { compile_selector, compile_source, is_root } from '../src/compile-core.ts';
import { parse_media_query } from '../src/media.ts';
import { lands } from '../src/style.ts';
import { GPUI_TAGS } from '../src/tags.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

const { values } = parseArgs({
	options: {
		corpus: { type: 'string', default: join(root, 'corpus/yazi/web/src') },
		json: { type: 'string' },
		baseline: { type: 'string', default: join(root, 'corpus/compat-baseline.json') },
		summary: { type: 'string' },
		'write-baseline': { type: 'boolean', default: false },
		check: { type: 'boolean', default: false }
	}
});

const corpus = values.corpus!;
if (!existsSync(corpus)) {
	console.error(`[compat] ${corpus} does not exist: run \`git submodule update --init corpus/yazi\` first`);
	process.exit(1);
}

/** Occurrences and the files they are in, per key. */
class Tally {
	readonly counts = new Map<string, { n: number; files: Set<string> }>();

	add(key: string, file: string, n = 1) {
		const entry = this.counts.get(key) ?? { n: 0, files: new Set() };
		entry.n += n;
		entry.files.add(file);
		this.counts.set(key, entry);
	}

	get total() {
		let n = 0;
		for (const entry of this.counts.values()) n += entry.n;
		return n;
	}

	get files() {
		const all = new Set<string>();
		for (const entry of this.counts.values()) for (const file of entry.files) all.add(file);
		return all.size;
	}

	toJSON() {
		return Object.fromEntries(
			[...this.counts].sort((a, b) => b[1].n - a[1].n || a[0].localeCompare(b[0])).map(([key, { n, files }]) => [key, { n, files: files.size }])
		);
	}
}

const files = readdirSync(corpus, { recursive: true })
	.map(String)
	.filter((file) => /\.(svelte|css|ts)$/.test(file) && !file.endsWith('.d.ts') && !file.split(/[\\/]/).includes('node_modules'))
	.sort();

const compile_errors = new Tally();
const compile_warnings = new Tally();
const selectors_accepted = new Tally();
const selectors_refused = new Tally();
const at_rules_refused = new Tally();
const declarations = new Tally();
const declarations_dropped = new Tally();
const tags_unmapped = new Tally();
const aria_dropped = new Tally();
const dom_api = new Tally();
const per_file: Array<{ file: string; error: string | null; warnings: string[] }> = [];

const PSEUDOS = new Set(['hover', 'active', 'focus-visible']);

/** The first part of a refused selector that `compile_selector` has no answer for, so each refusal counts once. */
function refusal(complex: AST.CSS.ComplexSelector): string {
	if (complex.children.length !== 1 || complex.children[0].combinator) return 'combinator';
	let tag = false;
	let pseudo = false;
	for (const s of complex.children[0].selectors) {
		if (s.type === 'ClassSelector') continue;
		if (s.type === 'TypeSelector' && !tag) tag = true;
		else if (s.type === 'PseudoClassSelector' && s.args === null && !pseudo && PSEUDOS.has(s.name)) pseudo = true;
		else if (s.type === 'PseudoClassSelector') return `pseudo-class:${s.name}`;
		else if (s.type === 'PseudoElementSelector') return `pseudo-element:${s.name}`;
		else if (s.type === 'AttributeSelector') return 'attribute-selector';
		else if (s.type === 'IdSelector') return 'id-selector';
		else return s.type === 'TypeSelector' ? 'second-tag' : s.type;
	}
	return 'no-class-or-tag';
}

type CssNode = AST.CSS.Rule | AST.CSS.Atrule | AST.CSS.Declaration;

function scan_css(children: CssNode[], file: string, counted: boolean) {
	for (const node of children) {
		if (node.type === 'Declaration') {
			if (node.property.startsWith('--')) continue;
			declarations.add('all', file);
			if (!lands(node.property)) declarations_dropped.add(node.property.toLowerCase(), file);
			continue;
		}
		if (node.type === 'Atrule') {
			const prelude = node.prelude.trim();
			const list = node.name === 'media' ? parse_media_query(prelude) : null;
			if (counted) {
				if (node.name !== 'media') at_rules_refused.add(`@${node.name}`, file);
				else if (list === null) at_rules_refused.add(`@media ${prelude}`, file);
			}
			// Keyframe selectors are offsets, not selectors.
			if (node.block) scan_css(node.block.children as CssNode[], file, counted && !node.name.endsWith('keyframes'));
			continue;
		}
		const properties = node.block.children.some((child) => child.type === 'Declaration' && !child.property.startsWith('--'));
		for (const complex of node.prelude.children) {
			if (!counted) continue;
			if (is_root(complex)) {
				if (properties) selectors_refused.add('pseudo-class:root', file);
				else selectors_accepted.add('root', file);
			} else if (compile_selector(complex) === null) selectors_refused.add(refusal(complex), file);
			else selectors_accepted.add('rule', file);
		}
		for (const child of node.block.children) {
			if (child.type === 'Rule' && counted) selectors_refused.add('nested', file);
		}
		scan_css(node.block.children as CssNode[], file, false);
	}
}

/** Per family, the patterns that count one use each; a window has none of these without a shim. */
const DOM_API: Record<string, RegExp> = {
	'document.*': /\bdocument\.\w+/g,
	'window.*': /\bwindow\.(?:innerWidth|innerHeight|addEventListener|removeEventListener|open|location|getSelection|scrollTo|visualViewport|devicePixelRatio|getComputedStyle|setTimeout|clearTimeout)\b/g,
	'.focus()/.blur()': /\.(?:focus|blur)\(\s*(?:\{[^)]*\})?\s*\)/g,
	'localStorage/sessionStorage': /\b(?:localStorage|sessionStorage)\b/g,
	matchMedia: /\bmatchMedia\(/g,
	observers: /\bnew\s+(?:Resize|Intersection|Mutation)Observer\b/g,
	'getBoundingClientRect': /\.getBoundingClientRect\(/g,
	'client/offset/scroll size': /\.(?:clientWidth|clientHeight|offsetWidth|offsetHeight|offsetTop|offsetLeft|scrollTop|scrollLeft|scrollHeight|scrollWidth)\b/g,
	scrollIntoView: /\.scrollIntoView\(/g,
	'selection and caret': /\.(?:setSelectionRange|selectionStart|selectionEnd|select)\b(?=\s*[(=;,)])/g,
	execCommand: /\bexecCommand\(/g,
	clipboard: /\bnavigator\.clipboard\b/g,
	'requestAnimationFrame': /\b(?:requestAnimationFrame|cancelAnimationFrame)\(/g,
	'closest/contains/querySelector': /\.(?:closest|contains|querySelector|querySelectorAll|getElementsByClassName)\(/g,
	dataset: /\.dataset\b/g
};

function scan_dom(text: string, file: string) {
	for (const [family, pattern] of Object.entries(DOM_API)) {
		const n = text.match(pattern)?.length ?? 0;
		if (n > 0) dom_api.add(family, file, n);
	}
}

type TemplateNode = { type?: string; name?: string; attributes?: TemplateNode[]; [key: string]: unknown };

/**
 * Whether a tag written for the browser reaches GPUI as the element it names. `code` and `text` are GPUI element types,
 * but an HTML `<code>` span becomes GPUI's code block and an SVG `<text>` is no text element, so neither counts.
 */
function mapped(tag: string, in_svg: boolean): boolean {
	if (tag === 'button') return true;
	if (tag === 'code' || (in_svg && tag === 'text')) return false;
	return GPUI_TAGS.has(tag);
}

function scan_template(value: unknown, file: string, in_svg = false) {
	if (Array.isArray(value)) {
		for (const item of value) scan_template(item, file, in_svg);
		return;
	}
	if (value === null || typeof value !== 'object') return;
	const node = value as TemplateNode;
	if (node.type === 'RegularElement' && node.name && !mapped(node.name, in_svg)) tags_unmapped.add(node.name, file);
	// A component that spreads `aria-*` onto its root drops them there just the same.
	if ((node.type === 'RegularElement' || node.type === 'Component') && node.name) {
		for (const attribute of node.attributes ?? []) {
			if (attribute.type === 'Attribute' && attribute.name?.startsWith('aria-') && !UNIVERSAL_PROPS.has(attribute.name)) aria_dropped.add(attribute.name, file);
		}
	}
	const svg = in_svg || (node.type === 'RegularElement' && node.name === 'svg');
	for (const key in node) {
		if (key !== 'type' && key !== 'name') scan_template(node[key], file, svg);
	}
}

for (const file of files) {
	const source = readFileSync(join(corpus, file), 'utf8');

	if (file.endsWith('.ts')) {
		scan_dom(source, file);
		continue;
	}

	if (file.endsWith('.css')) {
		try {
			const sheet = parse(`<style>${source}</style>`, { modern: true }).css;
			if (sheet) scan_css(sheet.children as CssNode[], file, true);
		} catch (error) {
			at_rules_refused.add(`unparsed stylesheet: ${(error as Error).message.split('\n')[0]}`, file);
		}
		continue;
	}

	const warnings: string[] = [];
	let error: string | null = null;
	const console_warn = console.warn;
	// Style values the compiler drops are already tallied as declarations, so their console lines are noise here.
	console.warn = () => {};
	try {
		compile_source(source, file, 'gpuix-svelte/renderer', (message) => void warnings.push(message));
	} catch (e) {
		error = (e as Error).message.split('\n')[0];
		compile_errors.add(error, file);
	} finally {
		console.warn = console_warn;
	}
	for (const warning of warnings) compile_warnings.add(warning.includes('has no GPUI equivalent') ? 'refused CSS' : 'other', file);
	per_file.push({ file, error, warnings });

	const ast = parse(source, { modern: true });
	if (ast.css) scan_css(ast.css.children as CssNode[], file, true);
	scan_template(ast.fragment, file);
	// Cut the style block where the parser found it: a regex would start at a `<style>` mentioned in a script comment.
	scan_dom(ast.css ? source.slice(0, ast.css.start) + source.slice(ast.css.end) : source, file);
}

let commit: string | null = null;
try {
	commit = execFileSync('git', ['-C', corpus, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
} catch {
	// A corpus outside a checkout has no commit to name.
}

const components = per_file.length;
const headline = {
	components,
	compile_errors: compile_errors.total,
	selectors_refused: selectors_refused.total,
	at_rules_refused: at_rules_refused.total,
	declarations_dropped: declarations_dropped.total,
	tags_unmapped: tags_unmapped.total,
	aria_dropped: aria_dropped.total,
	dom_api: dom_api.total
};

const report = {
	corpus: relative(root, corpus) || corpus,
	commit,
	headline,
	selectors_accepted: selectors_accepted.total,
	declarations: declarations.total,
	compile_errors: compile_errors.toJSON(),
	compile_warnings: compile_warnings.toJSON(),
	selectors_refused: selectors_refused.toJSON(),
	at_rules_refused: at_rules_refused.toJSON(),
	declarations_dropped: declarations_dropped.toJSON(),
	tags_unmapped: tags_unmapped.toJSON(),
	aria_dropped: aria_dropped.toJSON(),
	dom_api: dom_api.toJSON(),
	files: per_file
};

const LABELS: Record<keyof typeof headline, string> = {
	components: 'Components',
	compile_errors: 'Components that do not compile',
	selectors_refused: 'Refused selectors',
	at_rules_refused: 'Refused at-rules',
	declarations_dropped: 'Declarations with no GPUI key',
	tags_unmapped: 'Tags rendered as a warned `div`',
	aria_dropped: '`aria-*` attributes dropped',
	dom_api: 'DOM API uses'
};

const baseline: { commit: string | null; headline: Partial<typeof headline> } | null = existsSync(values.baseline!)
	? JSON.parse(readFileSync(values.baseline!, 'utf8'))
	: null;

const rows = (Object.keys(headline) as Array<keyof typeof headline>).map((key) => {
	const before = baseline?.headline[key];
	const delta = before === undefined ? '' : headline[key] - before;
	return { label: LABELS[key], before: before ?? '', now: headline[key], delta: delta === 0 ? '0' : delta === '' ? '' : `${delta > 0 ? '+' : ''}${delta}` };
});

const top = (tally: Tally, n = 8) =>
	Object.entries(tally.toJSON())
		.slice(0, n)
		.map(([key, { n: count, files: in_files }]) => `\`${key}\` ${count} (${in_files})`)
		.join(', ');

const markdown = [
	`## gpuix-compat: ${report.corpus}${commit ? ` @ \`${commit.slice(0, 8)}\`` : ''}`,
	'',
	`| | Baseline${baseline?.commit ? ` (\`${baseline.commit.slice(0, 8)}\`)` : ''} | Now | Change |`,
	'|---|---:|---:|---:|',
	...rows.map((row) => `| ${row.label} | ${row.before} | ${row.now} | ${row.delta} |`),
	'',
	`- **Compile errors:** ${top(compile_errors) || 'none'}`,
	`- **Refused selectors:** ${top(selectors_refused)}`,
	`- **Dropped declarations:** ${top(declarations_dropped)}`,
	`- **Unmapped tags:** ${top(tags_unmapped)}`,
	`- **DOM APIs:** ${top(dom_api)}`,
	''
].join('\n');

console.log(markdown);

if (values.json) writeFileSync(values.json, JSON.stringify(report, null, '\t') + '\n');
if (values.summary) appendFileSync(values.summary, markdown + '\n');
if (values['write-baseline']) writeFileSync(values.baseline!, JSON.stringify({ commit, headline }, null, '\t') + '\n');

if (values.check) {
	const rerun = 'run `node scripts/compat.ts --write-baseline` and commit corpus/compat-baseline.json';
	if (!baseline) {
		console.error(`[compat] --check needs a baseline, and ${values.baseline} does not exist: ${rerun}`);
		process.exit(1);
	}
	if (baseline.commit !== commit) {
		console.error(`[compat] the baseline is for corpus commit ${baseline.commit ?? '(none)'}, and this run is for ${commit ?? '(none)'}: ${rerun}`);
		process.exit(1);
	}
	const keys = Object.keys(headline) as Array<keyof typeof headline>;
	const changed = keys.filter((key) => baseline.headline[key] !== headline[key]);
	for (const key of changed) {
		const before = baseline.headline[key];
		if (before === undefined) console.error(`[compat] the baseline has no number for ${LABELS[key]}: ${rerun}`);
		else if (key === 'components' || headline[key] > before) console.error(`[compat] ${LABELS[key]} went from ${before} to ${headline[key]}`);
		else console.error(`[compat] ${LABELS[key]} went down from ${before} to ${headline[key]}; lock the gain in: ${rerun}`);
	}
	if (changed.length > 0) process.exit(1);
}
