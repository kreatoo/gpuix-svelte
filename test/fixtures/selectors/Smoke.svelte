<div class="a" data-t="a">
	<span class="b" data-t="b">x</span>
	<p data-t="p">y</p>
</div>
<style>
	.a .b { background-color: #010101; }
	.a > p { background-color: #020202 !important; padding-top: 4px; }
	p { background-color: #030303; }
	:global(body) { background-color: #040404; }
</style>
