<!--
	One element per selector feature. `data-case` names the case and `data-expect` the colour CSS gives it, or `none`
	for no rule (it inherits the root's); `data-before`/`data-after` give a generated box's text and colour, `text|colour`.
	Inputs marked `data-focus` are focused first. test/selectors.ts holds GPUI's styles and a browser's computed styles to the same expectations.
-->
<script>
	// Bound, so the compiler keeps the case-sensitive rule it would otherwise drop as never matching.
	let mixed = $state('MiXeD');
</script>

<div class="root">
	<!-- combinators -->
	<div class="d1"><div><text data-case="descendant" data-expect="#010101">a</text></div></div>
	<text class="t-desc" data-case="descendant outside" data-expect="none">a</text>
	<div class="c1">
		<text class="t-child" data-case="child" data-expect="#020202">a</text>
		<div><text class="t-child" data-case="grandchild of a child rule" data-expect="none">a</text></div>
	</div>
	<div>
		<div class="s1"></div>
		<text class="t-adj" data-case="adjacent sibling" data-expect="#030303">a</text>
		<text class="t-adj" data-case="not adjacent" data-expect="none">a</text>
	</div>
	<div>
		<text class="t-gen" data-case="general sibling before" data-expect="none">a</text>
		<div class="s2"></div>
		<div></div>
		<text class="t-gen" data-case="general sibling" data-expect="#040404">a</text>
	</div>

	<!-- attribute operators -->
	<div class="attrs">
		<text data-a="" data-case="[attr]" data-expect="#050505">a</text>
		<text data-b="x" data-case="[attr=v]" data-expect="#060606">a</text>
		<text data-c="one two three" data-case="[attr~=v]" data-expect="#070707">a</text>
		<text data-d="en-US" data-case="[attr|=v]" data-expect="#080808">a</text>
		<text data-e="prefix-rest" data-case="[attr^=v]" data-expect="#090909">a</text>
		<text data-f="rest-suffix" data-case="[attr$=v]" data-expect="#0a0a0a">a</text>
		<text data-g="aamidaa" data-case="[attr*=v]" data-expect="#0b0b0b">a</text>
		<text data-h="MiXeD" data-case="[attr=v i]" data-expect="#0c0c0c">a</text>
		<text data-i={mixed} data-case="[attr=v] is case-sensitive" data-expect="none">a</text>
	</div>

	<!-- :not, :is, :where -->
	<div class="lists">
		<text class="n x" data-case=":not(list) excluded" data-expect="none">a</text>
		<text class="n z" data-case=":not(list) kept" data-expect="#0d0d0d">a</text>
		<div class="w"><text class="wt" data-case=":where() adds nothing, so a later class wins" data-expect="#0f0f0f">a</text></div>
		<div class="ia" id="ib"><text class="it" data-case=":is() takes its most specific argument" data-expect="#101010">a</text></div>
	</div>

	<!-- state and structure -->
	<div class="forms">
		<button disabled data-case=":disabled" data-expect="#111111">a</button>
		<button data-case=":enabled" data-expect="#121212">a</button>
		<input type="checkbox" checked />
		<text class="after-checked" data-case=":checked" data-expect="#222222">a</text>
		<div class="fw" data-case=":focus-within, once its input has focus" data-expect="#131313"><input data-focus="true" /></div>
	</div>
	<div class="kids">
		<text data-case=":first-child" data-expect="#141414">a</text>
		<text data-case=":nth-child(2n+1) is not the first" data-expect="none">a</text>
		<text data-case=":nth-child(2n+1)" data-expect="#151515">a</text>
		<text data-case=":last-child" data-expect="#161616">a</text>
	</div>
	<div class="empties">
		<div class="e" data-case=":empty" data-expect="#171717"></div>
		<div class="e" data-case=":empty with text" data-expect="none">a</div>
	</div>
	<div class="has" data-case=":has(> .x)" data-expect="#181818"><div class="x"></div></div>
	<div class="has" data-case=":has(> .x) on a grandchild" data-expect="none"><div><div class="x"></div></div></div>
	<div class="has-d" data-case=":has(.x) on a grandchild" data-expect="#232323"><div><div class="x"></div></div></div>
	<div>
		<div class="has-s" data-case=":has(+ .x)" data-expect="#242424">a</div>
		<div class="x"></div>
		<div class="has-s" data-case=":has(+ .x) with no such sibling" data-expect="none">a</div>
	</div>
	<div class="only"><text data-case=":only-child" data-expect="#252525">a</text></div>
	<div class="types">
		<div data-case=":nth-last-child(3)" data-expect="#272727">a</div>
		<text data-case=":first-of-type" data-expect="#262626">a</text>
		<text data-case=":first-of-type, the second of its type" data-expect="none">a</text>
	</div>
	<div>
		<input class="ro" readonly value="a" />
		<text class="after-ro" data-case=":read-only" data-expect="#282828">a</text>
	</div>

	<!-- :global -->
	<div class="gl"><text class="g1" data-case=":global(.x)" data-expect="#191919">a</text></div>
	<div class="gp"><text class="gq" data-case=".a :global(.b)" data-expect="#1a1a1a">a</text></div>

	<!-- the cascade -->
	<text class="tie1 tie2" data-case="a tie goes to the rule written later" data-expect="#1c1c1c">a</text>
	<text class="imp" id="imp" data-case="!important beats an id" data-expect="#1d1d1d">a</text>
	<text class="imp-inline" style="color: #1e1e1e" data-case="inline style beats a class" data-expect="#1e1e1e">a</text>

	<!-- pseudo-elements -->
	<div class="gen" data-case="::before and ::after" data-expect="none" data-before="→ |#1f1f1f" data-after="!|#202020">a</div>
	<div class="genattr" data-n="7" data-case="::after with attr()" data-expect="none" data-after="#7|none">a</div>
</div>

<style>
	.root {
		color: #999999;
	}
	.d1 text {
		color: #010101;
	}
	.c1 > .t-child {
		color: #020202;
	}
	.s1 + .t-adj {
		color: #030303;
	}
	.s2 ~ .t-gen {
		color: #040404;
	}
	.attrs [data-a] {
		color: #050505;
	}
	.attrs [data-b='x'] {
		color: #060606;
	}
	.attrs [data-c~='two'] {
		color: #070707;
	}
	.attrs [data-d|='en'] {
		color: #080808;
	}
	.attrs [data-e^='prefix'] {
		color: #090909;
	}
	.attrs [data-f$='suffix'] {
		color: #0a0a0a;
	}
	.attrs [data-g*='mid'] {
		color: #0b0b0b;
	}
	.attrs [data-h='mixed' i] {
		color: #0c0c0c;
	}
	.attrs [data-i='mixed'] {
		color: #ff0000;
	}
	.n:not(.x, .y) {
		color: #0d0d0d;
	}
	:where(.w) .wt {
		color: #0e0e0e;
	}
	.wt {
		color: #0f0f0f;
	}
	:is(.ia, #ib) .it {
		color: #101010;
	}
	.ia .it {
		color: #ff0000;
	}
	button:disabled {
		color: #111111;
	}
	button:enabled {
		color: #121212;
	}
	input:checked + .after-checked {
		color: #222222;
	}
	.fw:focus-within {
		color: #131313;
	}
	.kids text:first-child {
		color: #141414;
	}
	.kids text:nth-child(2n + 1):not(:first-child) {
		color: #151515;
	}
	.kids text:last-child {
		color: #161616;
	}
	.e:empty {
		color: #171717;
	}
	.has:has(> .x) {
		color: #181818;
	}
	.has-d:has(.x) {
		color: #232323;
	}
	.has-s:has(+ .x) {
		color: #242424;
	}
	.only text:only-child {
		color: #252525;
	}
	.types text:first-of-type {
		color: #262626;
	}
	.types :nth-last-child(3) {
		color: #272727;
	}
	.ro:read-only + .after-ro {
		color: #282828;
	}
	.gl :global(.g1) {
		color: #191919;
	}
	.gp :global(.gq) {
		color: #1a1a1a;
	}
	.tie2 {
		color: #1b1b1b;
	}
	.tie1 {
		color: #1c1c1c;
	}
	.imp {
		color: #1d1d1d !important;
	}
	#imp {
		color: #ff0000;
	}
	.imp-inline {
		color: #ff0000;
	}
	.gen::before {
		content: '→ ';
		color: #1f1f1f;
	}
	.gen::after {
		content: '!';
		color: #202020;
	}
	.genattr::after {
		content: '#' attr(data-n);
	}
</style>
