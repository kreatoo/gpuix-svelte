/**
 * The compile step itself, with no `node:*` import and no `process`, so the docs' playground can
 * run it in a browser; `compile.ts` adds the file read and `render_hot`'s cache-buster.
 */

import { compile, parse } from 'svelte/compiler';
import { original_offset, preprocess, sorted_edits, type Edit } from './preprocess.ts';
import { compile_sheet, file_key, type SheetEvent } from './stylesheet.ts';

type Warn = (message: string) => void;

/** Elements whose text HTML keeps as written, or reads as something other than text. */
const PREFORMATTED = new Set(['pre', 'textarea', 'script', 'style']);

/** What the compiler takes out of a fragment before it decides which of a text's edges touch an expression. */
const UNSEEN = new Set(['Comment', 'ConstTag', 'DeclarationTag', 'DebugTag', 'SnippetBlock', 'SvelteHead', 'TitleElement', 'SvelteWindow', 'SvelteBody', 'SvelteDocument']);

type TemplateNode = { type?: string; name?: string; start: number; end: number; nodes?: TemplateNode[] };

/**
 * Collapses the whitespace inside the template's text the way an HTML parser does, since GPUI draws
 * a text node as written and a sentence wrapped in the markup would show its line break and
 * indentation. A run with a line break moves into a comment, which the compiler drops, so every
 * line keeps its number in errors and warnings. Strings from expressions are not touched, and
 * `<svelte:options preserveWhitespace />` turns it off for the component.
 */
export function collapse_whitespace(source: string): string {
	return collapse_whitespace_edits(source).code;
}

/** `collapse_whitespace`, with where each change went, to take a compile error's offset back to the source. */
export function collapse_whitespace_edits(source: string): { code: string; edits: Edit[] } {
	let fragment: unknown;
	try {
		const root = parse(source, { modern: true });
		if (root.options?.preserveWhitespace) return { code: source, edits: [] };
		fragment = root.fragment;
	} catch {
		// The compile reports it, against the source as written.
		return { code: source, edits: [] };
	}

	const edits: Array<[number, number, string]> = [];
	const visit = (value: unknown, preformatted: boolean) => {
		if (Array.isArray(value)) {
			for (const item of value) visit(item, preformatted);
			return;
		}
		if (value === null || typeof value !== 'object') return;
		const node = value as TemplateNode;
		if (node.type === 'Fragment' && !preformatted) {
			const nodes = (node.nodes ?? []).filter((child) => !UNSEEN.has(child.type ?? ''));
			nodes.forEach((child, i) => {
				if (child.type !== 'Text') return;
				const text = source.slice(child.start, child.end);
				// HTML's whitespace and the compiler's, not `\s`: a no-break space is content.
				for (const run of text.matchAll(/[ \t\r\n]+/g)) {
					// The compiler trims and collapses a text's edges itself, except against an expression.
					const leads = run.index === 0 && nodes[i - 1]?.type !== 'ExpressionTag';
					const trails = run.index + run[0].length === text.length && nodes[i + 1]?.type !== 'ExpressionTag';
					if (run[0] === ' ' || leads || trails) continue;
					const at = child.start + run.index;
					edits.push([at, at + run[0].length, /[\r\n]/.test(run[0]) ? `<!--${run[0]}--> ` : ' ']);
				}
			});
		}
		const inside = preformatted || (node.type === 'RegularElement' && PREFORMATTED.has(node.name ?? ''));
		for (const key in node) visit((node as unknown as Record<string, unknown>)[key], inside);
	};
	visit(fragment, false);

	let out = source;
	for (const [start, end, text] of edits.sort((a, b) => b[0] - a[0])) out = out.slice(0, start) + text + out.slice(end);
	return { code: out, edits: sorted_edits(edits.map(([start, end, text]) => ({ start, end, length: text.length }))) };
}

interface Located {
	position?: [number, number];
	start?: { line: number; column: number; character: number };
	end?: { line: number; column: number; character: number };
	frame?: string;
}

function locate(source: string, offset: number) {
	const before = source.slice(0, offset);
	return { line: before.split('\n').length, column: offset - before.lastIndexOf('\n') - 1, character: offset };
}

/** The compiler's code frame, against the source as written. */
function code_frame(source: string, line: number, column: number) {
	const lines = source.split('\n');
	const width = String(Math.min(line + 1, lines.length)).length;
	const out: string[] = [];
	for (let n = Math.max(1, line - 2); n <= Math.min(line + 1, lines.length); n++) {
		out.push(`${String(n).padStart(width)}: ${lines[n - 1].replace(/\t/g, '  ')}`);
		if (n === line) out.push(' '.repeat(width + 2 + lines[n - 1].slice(0, column).replace(/\t/g, '  ').length) + '^');
	}
	return out.join('\n');
}

/** Points a compile error's location, which is in the rewritten code, at the component as written. */
function relocate(error: Located, source: string, back: (offset: number) => number) {
	if (!error.position || !error.start) return;
	const start = back(error.position[0]);
	const end = Math.max(start, back(error.position[1]));
	error.position = [start, end];
	error.start = locate(source, start);
	error.end = locate(source, end);
	error.frame = code_frame(source, error.start.line, error.start.column);
}

/**
 * Compiles a component's source to client JS for the custom renderer imported from `renderer_module`.
 * `hot` says the module is evaluated again on every reload, so `:root` rules it stops declaring go away with one.
 */
export function compile_source(
	source: string,
	path: string,
	renderer_module: string,
	warn: Warn = console.warn,
	hot = false,
	on_css?: (event: SheetEvent) => void
): string {
	let scope = null as string | null;
	const written = source;
	const preprocessed = preprocess(source, renderer_module, path);
	for (const warning of preprocessed.warnings) warn(`[gpuix-svelte] ${path}: ${warning}`);
	const collapsed = collapse_whitespace_edits(preprocessed.code);
	source = collapsed.code;

	let compiled: ReturnType<typeof compile>;
	try {
		compiled = compile(source, {
			filename: path,
			generate: 'client',
			runes: true,
			modernAst: true,
			// The value returned here is the class the compiler stamps on every element a
			// selector matches, which is how the renderer finds the right sheet at runtime.
			cssHash: (args) => (scope = `svelte-${args.hash(args.css)}`),
			// Without async a component can't `await` in its script or markup.
			experimental: { customRenderer: renderer_module, async: true }
		});
	} catch (error) {
		relocate(error as Located, written, (offset) => original_offset(preprocessed.edits, original_offset(collapsed.edits, offset)));
		throw error;
	}
	const { js, warnings, css } = compiled;

	for (const warning of warnings) {
		warn(`[gpuix-svelte] ${path}: ${warning.message}`);
	}

	let code = js.code;
	// The CSS Svelte compiled, as a browser gets it: the scope class on every selector it applies to, `:global()`
	// resolved, and the selectors no element in the markup can match left out.
	if (scope !== null && css) {
		const { rules, root } = compile_sheet(css.code, { path, warn, scope, on_event: on_css });
		if (rules.length > 0) {
			code += `\nimport { define_styles as $define_styles } from ${JSON.stringify(renderer_module)};\n`;
			code += `$define_styles(${JSON.stringify(scope)}, ${JSON.stringify(rules)});\n`;
		}
		if (root.length > 0) {
			code += `\nimport { define_root_vars as $define_root_vars } from ${JSON.stringify(renderer_module)};\n`;
			code += `$define_root_vars(${JSON.stringify(file_key(path))}, ${JSON.stringify(root)}${hot ? ', true' : ''});\n`;
		}
	}

	return code;
}
