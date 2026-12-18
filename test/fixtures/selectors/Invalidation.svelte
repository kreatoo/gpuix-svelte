<script lang="ts">
	let dark = $state(false);
	let items = $state(['a', 'b', 'c', 'd', 'e', 'f']);
	let note = $state<string | null>(null);
	let leaf = $state('leaf');
	let cells = $state([...Array(12).keys()]);

	export function toggle_dark() {
		dark = !dark;
	}
	export function insert_at(at: number, name: string) {
		items.splice(at, 0, name);
	}
	export function remove(name: string) {
		items.splice(items.indexOf(name), 1);
	}
	export function set_note(value: string | null) {
		note = value;
	}
	export function set_leaf(value: string) {
		leaf = value;
	}
	export function swap_cells() {
		cells = [cells[1], cells[0], ...cells.slice(2)];
	}
	export function to_front(name: string) {
		items = [name, ...items.filter((item) => item !== name)];
	}
</script>

<div class="app" class:dark testId="app">
	{#each cells as i (i)}<div class="cell" testId="cell{i}">{i}</div>{/each}
	{#each Array(4).keys() as i (i)}<div class="cell label" testId="label{i}">{i}</div>{/each}
	<div class="list" testId="list">
		{#each items as item (item)}<text class:mark={item.startsWith('m')} testId="li-{item}">{item}</text>{/each}
	</div>
	<div class={leaf} data-note={note} testId="leaf">leaf</div>
	<div class="after" testId="after">after</div>
</div>

<style>
	.dark .label {
		color: #ffffff;
	}
	.cell {
		padding: 2px;
	}
	text + text {
		margin-top: 1px;
	}
	.mark ~ text {
		color: #ff0000;
	}
	.on {
		color: #00ff00;
	}
	.after {
		color: #000000;
	}
</style>
