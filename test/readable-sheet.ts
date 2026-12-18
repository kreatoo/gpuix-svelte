/**
 * A compiled component's sheets as text a test can search: each rule on its own line, its selector written back out
 * without Svelte's scope class, then its fields in a fixed order, so `"sel":".grid","pseudo":null,"style":{…}` reads as
 * the rule `.grid { … }`.
 */

import type { Complex, Compound, PseudoTest } from '../src/selector.ts';
import type { SheetRule } from '../src/types.ts';

const own = (name: string) => !name.startsWith('svelte-');

function pseudo(test: PseudoTest): string {
	switch (test.k) {
		case 'not':
		case 'is':
			return `:${test.k}(${test.s.map(selector).join(', ')})`;
		case 'has':
			return `:has(${test.r === ' ' ? '' : `${test.r} `}${compound(test.c)})`;
		case 'nth-child':
		case 'nth-last-child':
		case 'nth-of-type':
		case 'nth-last-of-type':
			return `:${test.k}(${test.a}n+${test.b})`;
		default:
			return `:${test.k}`;
	}
}

function compound(c: Compound): string {
	let out = c.t ?? '';
	if (c.id !== undefined) out += `#${c.id}`;
	for (const name of c.c ?? []) if (own(name)) out += `.${name}`;
	for (const a of c.a ?? []) out += `[${a.n}${a.op ? `${a.op}"${a.v}"` : ''}${a.i ? ' i' : ''}]`;
	for (const p of c.p ?? []) out += pseudo(p);
	return out || '*';
}

export function selector(sel: Complex): string {
	let out = compound(sel.s[0]);
	for (let i = 1; i < sel.s.length; i++) {
		const join = sel.j[i - 1];
		out = `${compound(sel.s[i])}${join === ' ' ? ' ' : ` ${join} `}${out}`;
	}
	return out;
}

export function readable_rule(rule: SheetRule): string {
	const { sel, pseudo: state, style, css, vars, media, el, content, important } = rule;
	const fields: Record<string, unknown> = { sel: selector(sel), pseudo: state };
	if (style !== undefined) fields.style = style;
	if (css !== undefined) fields.css = css;
	if (vars !== undefined) fields.vars = vars;
	if (media !== undefined) fields.media = media;
	if (el !== undefined) fields.el = el;
	if (content !== undefined) fields.content = content;
	if (important) fields.important = true;
	return JSON.stringify(fields);
}

/** Every `define_styles` call in compiled code, each rule as `readable_rule` writes it, one per line. */
export function readable(code: string): string {
	const lines: string[] = [];
	for (const match of code.matchAll(/\$define_styles\("[^"]*", (\[.*\])\);$/gm)) {
		for (const rule of JSON.parse(match[1]) as SheetRule[]) lines.push(readable_rule(rule));
	}
	return lines.join('\n');
}
