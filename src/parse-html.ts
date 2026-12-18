/**
 * `{@html}` for GPUI: markup that may come from anywhere (a model's reply, a file) parsed into plain nodes the
 * preprocessor's snippet renders with elements of its own. Sanitising here is by allowlist, and for GPUI rather than
 * a browser: a GPUI element does more than lay out text (`input`, `markdown`, `anchored`, `code`, a `portal` prop), so
 * only HTML's text tags come through, with the few attributes they need, and an `<svg>` only as inert markup for
 * `<svg source>`. Size and depth are capped, so no input can make the render overflow the stack or the parse take long.
 */

export interface HtmlNode {
	/** null for a text run. */
	tag: string | null;
	text: string;
	attrs: Record<string, string>;
	children: HtmlNode[];
	void: boolean;
}

/** Elements nested deeper than this are unwrapped: their content stays, in the deepest element kept. */
export const MAX_DEPTH = 64;
/** Characters read; the rest is cut. */
export const MAX_LENGTH = 1_000_000;
/** Elements and text runs made; the rest of the markup is dropped. */
export const MAX_NODES = 20_000;

/** HTML's text and layout tags (G3's set), which the renderer maps onto GPUI's nodes. */
const ELEMENTS = new Set([
	'a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'blockquote', 'br', 'caption', 'cite', 'col', 'colgroup',
	'dd', 'del', 'details', 'dfn', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5',
	'h6', 'header', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'main', 'mark', 'nav', 'ol', 'p', 'pre', 'q', 's', 'samp',
	'section', 'small', 'span', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'time',
	'tr', 'u', 'ul', 'var', 'wbr'
]);

/** HTML tags that share a name with a GPUI element: `code` is GPUI's editor, so HTML's inline code becomes `samp`, which reads the same. */
const RENAMED: Record<string, string> = { code: 'samp', tt: 'samp' };

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'keygen', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

/** Dropped with everything inside them, which is never parsed as markup. */
const SKIPPED = new Set([
	'script', 'style', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'template', 'object', 'applet',
	'frameset', 'frame', 'head', 'select', 'datalist', 'math', 'canvas', 'audio', 'video', 'picture', 'dialog', 'portal'
]);

/** Content that a browser shows as text, never as markup; the element itself is dropped. */
const TEXT_ONLY = new Set(['textarea', 'plaintext', 'listing']);

const ENTITIES = new Map<string, string>([
	['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"], ['nbsp', '\u00a0'], ['copy', '©'], ['reg', '®'],
	['trade', '™'], ['hellip', '…'], ['mdash', '—'], ['ndash', '–'], ['lsquo', '‘'], ['rsquo', '’'], ['ldquo', '“'],
	['rdquo', '”'], ['laquo', '«'], ['raquo', '»'], ['middot', '·'], ['bull', '•'], ['times', '×'], ['divide', '÷'],
	['deg', '°'], ['larr', '←'], ['rarr', '→'], ['uarr', '↑'], ['darr', '↓'], ['colon', ':'], ['tab', '\t'], ['newline', '\n']
]);

export function decode(text: string): string {
	if (!text.includes('&')) return text;
	return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, entity: string) => {
		if (entity[0] === '#') {
			const code = entity[1] === 'x' || entity[1] === 'X' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
			return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : '\ufffd';
		}
		return ENTITIES.get(entity.toLowerCase()) ?? match;
	});
}

/** Controls and whitespace, which a URL parser skips, so `java&#9;script:` is still a scheme. */
// eslint-disable-next-line no-control-regex -- the controls are what it removes
const URL_NOISE = /[\u0000-\u0020\u007f-\u00a0\u1680\u2000-\u200f\u2028\u2029\u202f\u205f\u3000\ufeff]/g;

/**
 * A link or image address that is safe to hand on, or null: http and https, plus mailto and a relative path for a link,
 * the way yazi's `safeHref` decides. Anything else with a scheme (`javascript:`, `file:`, `data:`, an app's own) is refused.
 */
export function safe_url(value: string, image = false): string | null {
	const bare = value.replace(URL_NOISE, '');
	if (bare === '') return null;
	// eslint-disable-next-line no-control-regex -- as above
	const kept = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
	if (/^https?:\/\//i.test(bare)) return kept;
	if (image) return null;
	if (/^mailto:/i.test(bare)) return kept;
	// Anything before the first `/`, `?` or `#` with a `:` in it would be read as a scheme.
	if (/^[^/?#]*:/.test(bare) || bare.startsWith('//')) return null;
	return kept;
}

const TEXT_ALIGN = /(?:^|;)\s*text-align\s*:\s*(left|right|center|justify|start|end)\s*(?:;|$)/i;

/** The attributes an element keeps: what a text tag means in HTML, and nothing that reaches a GPUI prop beyond that. */
function attributes(tag: string, raw: Array<[string, string]>): Record<string, string> | null {
	const attrs: Record<string, string> = {};
	for (const [raw_name, value] of raw) {
		const name = raw_name.toLowerCase();
		if (name === 'title' || name === 'lang' || name === 'class') attrs[name] = value;
		else if (name === 'dir' && /^(?:ltr|rtl|auto)$/i.test(value)) attrs.dir = value.toLowerCase();
		else if (name === 'href' && tag === 'a') {
			const href = safe_url(value);
			if (href !== null) attrs.href = href;
		} else if (name === 'src' && tag === 'img') {
			const src = safe_url(value, true);
			if (src !== null) attrs.src = src;
		} else if (name === 'alt' && tag === 'img') attrs.alt = value;
		else if ((name === 'colspan' || name === 'rowspan') && (tag === 'td' || tag === 'th') && /^\d{1,3}$/.test(value)) attrs[name] = value;
		else if (name === 'start' && tag === 'ol' && /^-?\d{1,6}$/.test(value)) attrs.start = value;
		else if (name === 'style') {
			const align = TEXT_ALIGN.exec(value);
			if (align) attrs.style = `text-align: ${align[1].toLowerCase()}`;
		}
	}
	// An image with no address it may load is nothing to show.
	if (tag === 'img' && attrs.src === undefined) return null;
	return attrs;
}

// Sticky, so a match never copies the rest of the input: a slice per tag would make parsing quadratic.
const OPEN = /<([a-zA-Z][\w:.-]*)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/y;
const CLOSE = /<\/([a-zA-Z][\w:.-]*)[^>]*>/y;
const ATTRIBUTE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

interface Handler {
	text(value: string): void;
	/** Returns where to go on reading, to skip what the element holds. */
	open(name: string, attrs: Array<[string, string]>, self_closing: boolean, start: number, end: number): number | void;
	close(name: string): void;
	/** False stops the scan. */
	more(): boolean;
}

function scan(source: string, handler: Handler) {
	let index = 0;
	while (index < source.length && handler.more()) {
		const lt = source.indexOf('<', index);
		if (lt === -1) {
			handler.text(source.slice(index));
			return;
		}
		if (lt > index) handler.text(source.slice(index, lt));

		if (source.startsWith('<!--', lt)) {
			const end = source.indexOf('-->', lt + 4);
			index = end === -1 ? source.length : end + 3;
			continue;
		}
		if (source[lt + 1] === '!' || source[lt + 1] === '?') {
			const end = source.indexOf('>', lt);
			index = end === -1 ? source.length : end + 1;
			continue;
		}

		CLOSE.lastIndex = lt;
		const close = CLOSE.exec(source);
		if (close) {
			handler.close(close[1]);
			index = CLOSE.lastIndex;
			continue;
		}

		OPEN.lastIndex = lt;
		const open = OPEN.exec(source);
		if (!open) {
			// A `<` that starts no tag is text, the way a browser reads it.
			handler.text('<');
			index = lt + 1;
			continue;
		}
		const end = OPEN.lastIndex;
		const attrs: Array<[string, string]> = [];
		for (const match of open[2].matchAll(ATTRIBUTE)) attrs.push([match[1], decode(match[2] ?? match[3] ?? match[4] ?? '')]);
		index = handler.open(open[1], attrs, open[3] === '/', lt, end) ?? end;
	}
}

const closers = new Map<string, RegExp>();

/** Where the close tag of `name` ends, from `from` on, or the input's end: one search, so skipping stays linear. */
function after_close(source: string, name: string, from: number): { start: number; end: number } {
	let pattern = closers.get(name);
	if (!pattern) {
		pattern = new RegExp(`</${name.replace(/[^\w:.-]/g, '')}(?=[\\s/>])[^>]*>`, 'gi');
		closers.set(name, pattern);
	}
	pattern.lastIndex = from;
	const match = pattern.exec(source);
	return match ? { start: match.index, end: pattern.lastIndex } : { start: source.length, end: source.length };
}

/**
 * An `<svg>` tag, or something to step over whole: a comment, a CDATA section or a style sheet, whose text can mention
 * `<svg` without opening one. `[^<>]` keeps a tag that never closes from making the search quadratic.
 */
const SVG_TAG = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<style(?=[\s/>])[^<>]*>[\s\S]*?(?:<\/style\s*>|$)|<(\/?)svg(?=[\s/>])[^<>]*?(\/?)>/gi;

/** Where the `<svg>` opened just before `from` ends, counting the ones nested in it. */
function svg_end(source: string, from: number): number {
	SVG_TAG.lastIndex = from;
	let depth = 1;
	for (let match = SVG_TAG.exec(source); match; match = SVG_TAG.exec(source)) {
		if (match[1] === undefined) continue;
		if (match[1] === '/') depth--;
		else if (match[2] !== '/') depth++;
		if (depth === 0) return SVG_TAG.lastIndex;
	}
	return source.length;
}

/** SVG's drawing elements, by their lowercase name; anything else is dropped with its content (`foreignObject`, `script`, `animate`, `image`). */
const SVG_ELEMENTS = new Map(
	[
		'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'defs', 'linearGradient', 'radialGradient',
		'stop', 'clipPath', 'mask', 'pattern', 'symbol', 'use', 'text', 'tspan', 'textPath', 'marker', 'title', 'desc', 'style'
	].map((name) => [name.toLowerCase(), name])
);

const escape_text = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escape_attribute = (value: string) => escape_text(value).replace(/"/g, '&quot;');

/** A reference inside the drawing (`url(#id)`, `#id`) only: nothing that loads a file or a page. */
const EXTERNAL_URL = /url\(\s*(?!['"]?#)[^)]*\)/gi;
const HAS_EXTERNAL_URL = /url\(\s*(?!['"]?#)[^)]*\)|(?:^|[^\w-])(?:-webkit-)?image-set\s*\(|(?:^|[^\w-])src\s*\(/i;

/** Functions that name a file with a bare string as well as with `url()`: `image-set("a.png" 1x)`, `src("a.png")`. */
const STRING_URL_FUNCTION = /(?<![\w-])(?:-webkit-)?image-set\s*\(|(?<![\w-])src\s*\(/gi;

/** `css` with each call to a function in STRING_URL_FUNCTION, through its matching `)`, replaced by `none`. */
function drop_string_urls(css: string): string {
	let out = '';
	let from = 0;
	STRING_URL_FUNCTION.lastIndex = 0;
	for (let match = STRING_URL_FUNCTION.exec(css); match; match = STRING_URL_FUNCTION.exec(css)) {
		let depth = 1;
		let quote = '';
		let i = STRING_URL_FUNCTION.lastIndex;
		for (; i < css.length && depth > 0; i++) {
			const c = css[i];
			if (quote) {
				if (c === '\\') i++;
				else if (c === quote) quote = '';
			} else if (c === '"' || c === "'") quote = c;
			else if (c === '(') depth++;
			else if (c === ')') depth--;
		}
		out += css.slice(from, match.index) + 'none';
		from = i;
		STRING_URL_FUNCTION.lastIndex = i;
	}
	return out + css.slice(from);
}

/**
 * CSS as its parser reads it, so a filter sees what will run: comments go (`@im/**\/port`), and escapes that spell a
 * letter, a digit or `@` (`@im\70 ort`, `u\72l(`) are written out. Other escapes stay, so a string keeps its quotes.
 */
function css_plain(css: string): string {
	return css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '').replace(/\\(?:([0-9a-fA-F]{1,6})[ \t\n\r\f]?|([^0-9a-fA-F\n\r\f]))/g, (match, hex: string | undefined, char: string | undefined) => {
		const value = hex === undefined ? char! : String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff) || 0xfffd);
		return /^[\w@-]$/.test(value) ? value : match;
	});
}

/** A style sheet or `style` attribute inside an SVG, kept because a diagram's look is in it, without anything that would fetch. */
function svg_css(css: string): string {
	return drop_string_urls(css_plain(css).replace(/@import[^;]*;?/gi, ''))
		.replace(EXTERNAL_URL, 'none')
		.replace(/expression\s*\(/gi, '');
}

export interface SvgMarkup {
	markup: string;
	/** The root's own `width` and `height`, when they are plain numbers or pixels. */
	width: number | null;
	height: number | null;
}

/**
 * An `<svg>…</svg>` string rebuilt from an allowlist, for GPUI's `<svg source>`: drawing elements and their attributes,
 * minus handlers, scripts, foreign content and any reference outside the drawing. GPUI draws it as a picture, so
 * nothing in it runs; this keeps it from reading a local file or a page as it draws.
 */
export function sanitize_svg(source: string): SvgMarkup {
	let out = '';
	let width: number | null = null;
	let height: number | null = null;
	const stack: string[] = [];
	let count = 0;

	scan(source.length > MAX_LENGTH ? source.slice(0, MAX_LENGTH) : source, {
		more: () => count < MAX_NODES,
		text(value) {
			if (stack.length > 0) out += escape_text(decode(value));
		},
		open(raw, attrs, self_closing, _start, end) {
			const name = SVG_ELEMENTS.get(raw.toLowerCase());
			const is_void = self_closing || VOID.has(raw.toLowerCase());
			if (name === undefined || (stack.length === 0 && name !== 'svg') || stack.length >= MAX_DEPTH) {
				return is_void ? end : after_close(source, raw.toLowerCase(), end).end;
			}
			count++;
			if (name === 'style') {
				const close = after_close(source, 'style', end);
				out += `<style>${escape_text(svg_css(source.slice(end, close.start)))}</style>`;
				return close.end;
			}
			let tag = `<${name}`;
			let xmlns = false;
			for (const [attr, value] of attrs) {
				const lower = attr.toLowerCase();
				if (!/^[a-zA-Z_:][\w:.-]*$/.test(attr) || lower.startsWith('on')) continue;
				// `xml:base` would turn every `#id` reference into one outside the drawing; only `xml:space` and `xml:lang` stay.
				if (lower.startsWith('xml:') && lower !== 'xml:space' && lower !== 'xml:lang') continue;
				if (lower === 'href' || lower === 'xlink:href') {
					if (!value.trim().startsWith('#')) continue;
				} else if (lower !== 'style' && HAS_EXTERNAL_URL.test(css_plain(value))) {
					continue;
				}
				if (lower === 'xmlns') xmlns = true;
				if (stack.length === 0 && (lower === 'width' || lower === 'height')) {
					const size = /^\s*(\d+(?:\.\d+)?)(?:px)?\s*$/.exec(value);
					if (size) {
						if (lower === 'width') width = +size[1];
						else height = +size[1];
					}
				}
				tag += ` ${attr}="${escape_attribute(lower === 'style' ? svg_css(value) : value)}"`;
			}
			if (stack.length === 0 && !xmlns) tag += ' xmlns="http://www.w3.org/2000/svg"';
			if (is_void) {
				out += `${tag}/>`;
				return;
			}
			out += `${tag}>`;
			stack.push(name);
		},
		close(raw) {
			const name = SVG_ELEMENTS.get(raw.toLowerCase());
			const at = name === undefined ? -1 : stack.lastIndexOf(name);
			if (at === -1) return;
			while (stack.length > at) out += `</${stack.pop()}>`;
		}
	});
	while (stack.length > 0) out += `</${stack.pop()}>`;
	return { markup: out, width, height };
}

/** The markup for an `<svg>` whose content came from `{@html}`: its own opening tag, as written in the component, and the content. */
export const svg_source = (open: string, content: unknown) => sanitize_svg(`${open}${content === null || content === undefined ? '' : String(content)}</svg>`).markup;

/**
 * An HTML string as a tree `{@html}` renders with elements of its own: HTML's text tags with a few of their attributes,
 * entities decoded, runs of whitespace collapsed outside `pre`, and an `<svg>` as markup for `<svg source>`. Everything
 * else is dropped, with its content for scripts, styles, frames and form controls, and unwrapped otherwise.
 */
export function parse_html(html: unknown): HtmlNode[] {
	let source = html === null || html === undefined ? '' : String(html);
	if (source.length > MAX_LENGTH) source = source.slice(0, MAX_LENGTH);

	const root: HtmlNode = { tag: '#root', text: '', attrs: {}, children: [], void: false };
	/** The elements open, and the names they were opened with, which their close tags use. */
	const stack: HtmlNode[] = [root];
	const names: string[] = ['#root'];
	/** How many of each name are open, so a close tag with none open costs nothing. */
	const open = new Map<string, number>();
	let pre = 0;
	let count = 0;

	const add = (node: HtmlNode) => {
		count++;
		stack[stack.length - 1].children.push(node);
	};
	const text = (value: string, raw = pre > 0) => {
		const decoded = raw ? decode(value) : decode(value.replace(/[ \t\n\r\f]+/g, ' '));
		if (!raw && decoded.trim() === '') return;
		add({ tag: null, text: decoded, attrs: {}, children: [], void: false });
	};

	scan(source, {
		more: () => count < MAX_NODES,
		text: (value) => text(value),
		open(raw, raw_attrs, self_closing, start, end) {
			const name = raw.toLowerCase();
			if (name === 'svg') {
				const after = self_closing ? end : svg_end(source, end);
				const svg = sanitize_svg(source.slice(start, after));
				const attrs: Record<string, string> = { source: svg.markup };
				const style = [svg.width !== null ? `width: ${svg.width}px` : '', svg.height !== null ? `height: ${svg.height}px` : ''].filter(Boolean);
				if (style.length > 0) attrs.style = style.join('; ');
				add({ tag: 'svg', text: '', attrs, children: [], void: true });
				return after;
			}
			if (SKIPPED.has(name)) return VOID.has(name) ? end : after_close(source, name, end).end;
			if (TEXT_ONLY.has(name)) {
				const close = after_close(source, name, end);
				text(source.slice(end, close.start), true);
				return close.end;
			}

			const tag = RENAMED[name] ?? (ELEMENTS.has(name) ? name : null);
			// Anything else, and anything nested past the cap, is unwrapped: what it holds goes on in the element around it.
			if (tag === null || (!VOID.has(name) && stack.length > MAX_DEPTH)) return;
			const attrs = attributes(name, raw_attrs);
			if (attrs === null) return;

			const node: HtmlNode = { tag, text: '', attrs, children: [], void: VOID.has(name) };
			add(node);
			if (node.void) return;
			stack.push(node);
			names.push(name);
			open.set(name, (open.get(name) ?? 0) + 1);
			if (name === 'pre') pre++;
		},
		close(raw) {
			const name = raw.toLowerCase();
			if (!open.get(name)) return;
			// Every element popped is open once less, so the close tags together pop each element at most once.
			for (;;) {
				const closed = names.pop()!;
				stack.pop();
				open.set(closed, open.get(closed)! - 1);
				if (closed === 'pre') pre--;
				if (closed === name) break;
			}
		}
	});

	return root.children;
}
