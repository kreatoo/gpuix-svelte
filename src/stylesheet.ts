/**
 * CSS text to the rules the renderer matches: a component's CSS as Svelte compiled it (scope classes stamped,
 * `:global` resolved, unused selectors gone) and a `.css` file imported from a component or a module go through the
 * same `compile_sheet`, so both cascade the same way. No `node:*` import and no file access: whoever loads the file
 * (the Bun loader, the Node hook, a later Vite plugin) resolves its `@import`s.
 */

import { parse, type AST } from 'svelte/compiler';
import { IMPORTANT, parse_css_text } from './style.ts';
import { MEDIA_FEATURES, media_constant, parse_media_query } from './media.ts';
import { compile_complex, type CompiledSelector, type Nesting } from './selector.ts';
import type { ContentPart, RootRule, SheetRule } from './types.ts';

type Warn = (message: string) => void;

/** What the compat report counts: a refused selector by feature, a refused at-rule by name, and accepted selectors. */
export type SheetEvent =
	| { kind: 'selector-refused'; feature: string; text: string }
	| { kind: 'selector-accepted'; text: string }
	| { kind: 'at-rule-refused'; name: string; text: string }
	| { kind: 'declaration'; property: string };

export interface SheetOptions {
	/** For warnings, and for a CSS module's generated class names. */
	path: string;
	warn?: Warn;
	/** A component's scope class, which the rule index passes over when a selector has a class of its own. */
	scope?: string | null;
	/** `*.module.css`: every class outside `:global()` is renamed, and `classes` maps the written name to the new one. */
	module?: boolean;
	on_event?: (event: SheetEvent) => void;
}

export interface CompiledSheet {
	rules: SheetRule[];
	root: RootRule[];
	/** `@import`s of local files, as written, for the loader to import ahead of this sheet. */
	imports: string[];
	/** A CSS module's class names, written name to generated name. */
	classes: Record<string, string> | null;
}

/** A file's key, hashed to keep the build machine's paths out of a shipped app; a CSS module's names end with it, so they survive a reload. */
export function file_key(path: string) {
	let hash = 5381;
	for (let i = 0; i < path.length; i++) hash = ((hash << 5) - hash + path.charCodeAt(i)) | 0;
	return (hash >>> 0).toString(36);
}

/** `@import "x.css"`, `@import 'x.css' screen`, `@import url(x.css)`: the URL and whatever follows it. */
function import_target(prelude: string): { url: string; rest: string } | null {
	const match = /^(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)|"([^"]*)"|'([^']*)')\s*(.*)$/is.exec(prelude.trim());
	if (!match) return null;
	return { url: match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? '', rest: match[6].trim() };
}

const is_remote = (url: string) => /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url);

/** Renames a CSS module's classes in place, leaving the ones inside `:global(...)` and unwrapping it. */
function localize(node: unknown, names: Map<string, string>, key: string) {
	if (Array.isArray(node)) {
		for (const item of node) localize(item, names, key);
		return;
	}
	if (node === null || typeof node !== 'object') return;
	const n = node as { type?: string; selectors?: AST.CSS.SimpleSelector[] };
	if (n.type === 'RelativeSelector' && n.selectors) {
		const out: AST.CSS.SimpleSelector[] = [];
		for (const s of n.selectors) {
			if (s.type === 'PseudoClassSelector' && s.name === 'global' && s.args?.children.length === 1 && s.args.children[0].children.length === 1) {
				// `:global(.x)` keeps `.x` as written; with a combinator inside it stays, and the compiler refuses it.
				out.push(...s.args.children[0].children[0].selectors);
				continue;
			}
			if (s.type === 'ClassSelector') {
				let name = names.get(s.name);
				if (name === undefined) names.set(s.name, (name = `${s.name}_${key}`));
				out.push({ ...s, name });
				continue;
			}
			localize(s, names, key);
			out.push(s);
		}
		n.selectors = out;
		return;
	}
	if (n.type === 'Declaration' || n.type === 'Atrule' && (node as AST.CSS.Atrule).name.endsWith('keyframes')) return;
	for (const k in n) if (k !== 'type') localize((n as Record<string, unknown>)[k], names, key);
}

/** A selector of nothing but `:root` or `html`: what declares the variables everything reads. */
function only_root(selector: CompiledSelector) {
	if (selector.sel.s.length !== 1 || selector.state !== null || selector.el !== null) return false;
	const c = selector.sel.s[0];
	if (c.id !== undefined || c.c || c.a) return false;
	if (c.t !== undefined && c.t !== 'html') return false;
	if (c.p && !c.p.every((test) => test.k === 'root')) return false;
	return c.t === 'html' || c.p !== undefined;
}

function root_rule(declared: Array<[string, string]>, media: string[]): RootRule {
	const vars: Record<string, string> = {};
	const important: Record<string, string> = {};
	for (const [name, value] of declared) {
		if (IMPORTANT.test(value)) important[name] = value.replace(IMPORTANT, '');
		else vars[name] = value;
	}
	return { vars, ...(Object.keys(important).length > 0 && { important }), ...(media.length > 0 && { media }) };
}

/** A block's declarations as a rule body: CSS text when one reads a `var()`, which only resolves at runtime, and parsed otherwise. */
function body(declarations: string[]) {
	const css = declarations.join('; ');
	return css.includes('var(') ? { css } : { style: parse_css_text(css) };
}

/** Compiles one stylesheet's text. A parse error is reported through `warn` and yields an empty sheet. */
export function compile_sheet(css: string, options: SheetOptions): CompiledSheet {
	const { path, warn = console.warn, scope = null, on_event } = options;
	const out: CompiledSheet = { rules: [], root: [], imports: [], classes: null };
	const source = `<style>${css}</style>`;
	let sheet: AST.CSS.StyleSheet | null;
	try {
		sheet = parse(source, { modern: true }).css;
	} catch (error) {
		warn(`[gpuix-svelte] ${path}: the stylesheet does not parse, so none of it applies: ${(error as Error).message.split('\n')[0]}`);
		return out;
	}
	if (!sheet) return out;

	if (options.module) {
		const names = new Map<string, string>();
		localize(sheet.children, names, file_key(path));
		out.classes = Object.fromEntries(names);
	}

	// A warning quotes the selector as written, which a component's had no scope class in.
	const unscope = (written: string) => (scope ? written.replaceAll(`:where(.${scope})`, '').replaceAll(`.${scope}`, '') : written);
	const text = (node: { start: number; end: number }) => unscope(source.slice(node.start, node.end));
	const refuse = (what: string, reason: string) => warn(`[gpuix-svelte] ${path}: \`${what}\` has no GPUI equivalent — ${reason}`);
	const refuse_at = (node: AST.CSS.Atrule, reason: string) => {
		const what = `@${node.name} ${node.prelude.trim()}`.trim();
		on_event?.({ kind: 'at-rule-refused', name: node.name === 'media' ? `@media ${node.prelude.trim()}` : `@${node.name}`, text: what });
		refuse(what, reason);
	};

	type Child = AST.CSS.Declaration | AST.CSS.Rule | AST.CSS.Atrule;

	/** Turns one block's declarations into rules for every selector in `selectors`. */
	const emit = (selectors: Array<CompiledSelector & { text: string }>, declarations: AST.CSS.Declaration[], media: string[]) => {
		const normal: string[] = [];
		const important: string[] = [];
		const variables: Array<[string, string]> = [];
		let content: string | undefined;
		for (const declaration of declarations) {
			on_event?.({ kind: 'declaration', property: declaration.property });
			if (declaration.property.startsWith('--')) {
				variables.push([declaration.property.slice(2), declaration.value]);
				continue;
			}
			const property = declaration.property.toLowerCase();
			if (property === 'composes') {
				refuse(`composes: ${declaration.value}`, 'CSS modules here rename classes; list each class in the markup instead');
				continue;
			}
			if (property === 'content') {
				content = declaration.value.replace(IMPORTANT, '').trim();
				continue;
			}
			const declared = `${declaration.property}: ${declaration.value.replace(IMPORTANT, '')}`;
			(IMPORTANT.test(declaration.value) ? important : normal).push(declared);
		}
		const names = variables.map(([name]) => `--${name}`).join('; ');

		for (const selector of selectors) {
			if (only_root(selector)) {
				// The variables are the whole app's; anything else styles `<html>`, which here is the window's root element.
				if (variables.length > 0) out.root.push(root_rule(variables, media));
			}
			const scoped = variables.length > 0 && selector.state === null && selector.el === null && !only_root(selector);
			if (variables.length > 0 && !only_root(selector) && !scoped) {
				refuse(`${selector.text} { ${names} }`, selector.el ? 'a pseudo-element can not declare variables here' : 'an element can declare a variable, but not only while it is hovered, pressed or focused');
			}
			if (selector.el !== 'before' && selector.el !== 'after' && content !== undefined) {
				refuse(`${selector.text} { content: ${content} }`, '`content` only makes a `::before` or `::after`');
			}
			let parts: ContentPart[] | null | undefined;
			if ((selector.el === 'before' || selector.el === 'after') && content !== undefined) {
				parts = parse_content(content);
				if (parts === undefined) refuse(`${selector.text} { content: ${content} }`, 'a generated box draws strings and `attr()`; counters, quotes and images have no GPUI equivalent');
			}
			const head = {
				sel: selector.sel,
				spec: selector.spec,
				key: selector.key,
				pseudo: selector.state,
				...(selector.el !== null && { el: selector.el }),
				...(media.length > 0 && { media })
			};
			const vars = scoped ? Object.fromEntries(variables.map(([name, value]) => [name, value.replace(IMPORTANT, '')])) : undefined;
			const generated = selector.el === 'before' || selector.el === 'after';
			// A `::before` draws only once some rule gives it `content`, as in a browser, so a block without one still ships.
			if (normal.length > 0 || vars || (generated && parts !== undefined)) {
				out.rules.push({ ...head, ...body(normal), ...(vars && { vars }), ...(generated && parts !== undefined && { content: parts }) } as SheetRule);
			}
			if (important.length > 0) out.rules.push({ ...head, ...body(important), important: true } as SheetRule);
		}
	};

	const compile_list = (prelude: AST.CSS.SelectorList, nesting: Nesting | null) => {
		const accepted: Array<CompiledSelector & { text: string }> = [];
		for (const complex of prelude.children) {
			const written = text(complex);
			const result = compile_complex(complex, scope, nesting);
			if (!result.ok) {
				on_event?.({ kind: 'selector-refused', feature: result.feature, text: written });
				refuse(written, result.reason);
				continue;
			}
			on_event?.({ kind: 'selector-accepted', text: written });
			accepted.push({ ...result, text: written });
		}
		return accepted;
	};

	/** `parent` is the enclosing rule's selectors, for nested rules and for declarations inside a nested `@media`. */
	const walk = (children: Child[], media: string[], parent: Array<CompiledSelector & { text: string }> | null, top: boolean) => {
		const declarations: AST.CSS.Declaration[] = [];
		for (const node of children) {
			if (node.type === 'Declaration') {
				declarations.push(node);
				continue;
			}
			if (node.type === 'Atrule') {
				const prelude = node.prelude.trim();
				if (node.name === 'media') {
					const list = parse_media_query(prelude);
					if (!node.block || list === null) {
						refuse_at(node, `a window answers only for ${MEDIA_FEATURES}`);
						continue;
					}
					const constant = media_constant(list);
					if (constant !== false) walk(node.block.children as Child[], constant === true ? media : [...media, prelude], parent, top);
					continue;
				}
				if (node.name === 'import' && top && parent === null) {
					const target = import_target(prelude);
					if (target === null) refuse_at(node, 'it names no file');
					else if (is_remote(target.url)) refuse_at(node, 'only a local `.css` file is read; a URL is fetched by a browser, and a window fetches nothing');
					else if (target.rest !== '') refuse_at(node, 'an `@import` with a media query, a layer or `supports()` is not applied');
					else out.imports.push(target.url);
					continue;
				}
				const why: Record<string, string> = {
					'font-face': 'register fonts with `register_font()`',
					keyframes: 'animations are not drawn yet',
					supports: 'a window has no feature queries yet',
					container: 'container queries are not answered yet',
					layer: 'cascade layers are not ordered yet'
				};
				refuse_at(node, why[node.name.replace(/^-\w+-/, '')] ?? 'this at-rule is not applied');
				continue;
			}
			// A rule nested in another is `& ` plus itself unless it says where `&` goes.
			const nesting: Nesting | null = parent ? { list: parent.map((p) => ({ sel: p.sel, spec: p.spec })) } : null;
			if (parent && parent.length === 0) continue;
			if (parent && parent.some((p) => p.state !== null || p.el !== null)) {
				refuse(text(node.prelude), 'a rule nested in one with a GPUI state or a pseudo-element is not matched');
				continue;
			}
			const selectors = compile_list(node.prelude, nesting);
			walk(node.block.children as Child[], media, selectors, false);
		}
		if (parent && declarations.length > 0) emit(parent, declarations, media);
	};

	walk(sheet.children as Child[], [], null, true);
	return out;
}

/**
 * `content` as a `::before`/`::after` draws it: strings and `attr()`, joined; `null` for `none` and `normal`, which
 * draw no box; `undefined` for anything else, which a window has nothing to draw with.
 */
export function parse_content(value: string): ContentPart[] | null | undefined {
	const v = value.trim();
	if (v === 'none' || v === 'normal') return null;
	const parts: ContentPart[] = [];
	let i = 0;
	while (i < v.length) {
		const ch = v[i];
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (ch === '"' || ch === "'") {
			let text = '';
			i++;
			while (i < v.length && v[i] !== ch) {
				if (v[i] === '\\') {
					const hex = /^[0-9a-fA-F]{1,6}/.exec(v.slice(i + 1));
					if (hex) {
						text += String.fromCodePoint(parseInt(hex[0], 16));
						i += 1 + hex[0].length;
						if (v[i] === ' ') i++;
					} else if (v[i + 1] === '\n') i += 2;
					else {
						text += v[i + 1] ?? '';
						i += 2;
					}
				} else text += v[i++];
			}
			if (v[i] !== ch) return undefined;
			i++;
			parts.push(text);
			continue;
		}
		const attr = /^attr\(\s*([A-Za-z_][\w-]*)\s*\)/.exec(v.slice(i));
		if (attr) {
			parts.push({ attr: attr[1] });
			i += attr[0].length;
			continue;
		}
		return undefined;
	}
	return parts;
}
