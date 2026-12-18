<!--
	A global stylesheet (with an @import and :root variables), a CSS module and the component's own styles.
	`data-case` and `data-expect` as in Selectors.svelte; test/stylesheets.ts compares GPUI with a DOM build of this.
-->
<script>
	import './base.css';
	import styles from './card.module.css';
</script>

<div class="app">
	<text data-case="inherits body from a global sheet" data-expect="none">a</text>
	<text class="g-title" data-case="a global class" data-expect="#323232">a</text>
	<text class="g-accent" data-case="a variable from an @imported :root" data-expect="#303030">a</text>
	<div class="g-list">
		<text class="g-item" data-case="a global combinator" data-expect="#333333">a</text>
		<text class="g-item" data-case="a global combinator, not the first" data-expect="none">a</text>
	</div>
	<text class="tie tie-b" data-case="a tie between a global sheet and the component goes to the component" data-expect="#373737">a</text>
	<text class="g-important mine" data-case="!important in a global sheet beats the component" data-expect="#343434">a</text>
	<div class={styles.card} data-case="a CSS module class" data-expect="#353535">
		<text class="g-inside" data-case=":global() inside a CSS module" data-expect="#363636">a</text>
	</div>
	<text class="card" data-case="a CSS module's class leaves the written name alone" data-expect="none">a</text>
	<text class="hot-case" data-case="a sheet loaded later" data-expect="none">a</text>
</div>

<style>
	.tie {
		color: #373737;
	}
	.mine {
		color: #ff0000;
	}
</style>
