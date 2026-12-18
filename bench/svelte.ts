/**
 * The gpuix-svelte side of the benchmark: renders bench/.out/Bench.svelte in a real window and drives it
 * through the same steps, in the same order, as bench/reference/src/main.rs. Prints one `BENCH` line of
 * JSON, then `MEMORY <pid>`, and exits once stdin closes or reads `quit`.
 *
 *   node bin/gpuix-svelte.js bench/svelte.ts [bench/.out]
 *
 * Draw times are the GPUI fork's own (`Window::draw`, as its debug frame overlay records them), sampled
 * once per drawn frame, which is what the reference reads too.
 */

// Before anything else loads: what the process spent starting the runtime and loading the app.
const loaded_at = performance.now();

import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GpuixRenderer } from '@gpuix/native';
import { render } from '../src/render.ts';
import { reset_style_counters, style_counters } from '../src/renderer.ts';
import { get_index, sheet_stats } from '../src/cascade.ts';
import { CELLS, KINDS } from './fixture.ts';

const out = resolve(process.argv[2] ?? join(import.meta.dirname, '.out'));
const { default: Bench } = (await import(pathToFileURL(join(out, 'Bench.svelte')).href)) as { default: import('svelte').Component };

// The plan bench/reference/src/main.rs follows too.
const SCROLL_STEPS = 120;
const HOVER_STEPS = 120;
const TOGGLES = 30;
const FRAME_TIMEOUT = 250;

/** Frames drawn, the draw time of each as the overlay recorded it, and what waits for the next one. */
let frames = 0;
const draw_ms: number[] = [];
let batches = 0;
let ticks = 0;
const waiting: Array<{ after: number; resolve: (at: number | null) => void; timer: ReturnType<typeof setTimeout> }> = [];

const proto = GpuixRenderer.prototype as unknown as { tick(): boolean; applyBatch(json: string): number[] };
const tick = proto.tick;
const apply_batch = proto.applyBatch;
proto.applyBatch = function (this: GpuixRenderer, json: string) {
	batches++;
	return apply_batch.call(this, json);
};
proto.tick = function (this: GpuixRenderer) {
	const open = tick.call(this);
	ticks++;
	const stats = this.getDebugFrameOverlayStats();
	if (stats.frames !== frames) {
		const at = performance.now();
		if (stats.frames === frames + 1 && stats.currentMs != null) draw_ms.push(stats.currentMs);
		frames = stats.frames;
		for (let i = waiting.length - 1; i >= 0; i--) {
			const w = waiting[i];
			if (frames > w.after) {
				clearTimeout(w.timer);
				waiting.splice(i, 1);
				w.resolve(at);
			}
		}
	}
	return open;
};

/** When the frame after the `after`th finished, or null when none came in time. */
function frame_after(after: number, timeout = FRAME_TIMEOUT): Promise<number | null> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			const at = waiting.findIndex((w) => w.timer === timer);
			if (at !== -1) waiting.splice(at, 1);
			resolve(null);
		}, timeout);
		waiting.push({ after, resolve, timer });
	});
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const take_draws = () => draw_ms.splice(0);

/** What JS did: commits of the shadow tree, elements restyled, batches shipped to native. */
function js_work() {
	const { commits, restyles } = style_counters();
	return { commits, restyles, batches };
}
function reset_js_work() {
	reset_style_counters();
	batches = 0;
}

// --- first paint --------------------------------------------------------------------------
// stdin: `quit` ends the process (so does stdin closing), any other line answers a wait below.
const input = createInterface({ input: process.stdin });
const answers: Array<() => void> = [];
input.on('line', (line) => {
	if (line.trim() === 'quit') process.exit(0);
	answers.shift()?.();
});
input.on('close', () => process.exit(0));

// With GPUIX_BENCH_BASELINE set, bench/run.ts probes the process's memory before any window exists, so
// it can tell what drawing the tree added from what the JS runtime itself holds.
let waited = 0;
if (process.env.GPUIX_BENCH_BASELINE) {
	const from = performance.now();
	console.log(`BASELINE ${process.pid}`);
	await new Promise<void>((resolve) => answers.push(resolve));
	waited = performance.now() - from;
}

const render_at = performance.now();
const api = render(Bench, { title: 'bench', width: 900, height: 700, titlebar: false }) as unknown as {
	toggle_dark(): void;
	toggle_leaf(): void;
	toggle_mark(): void;
};
// render() opens the window and mounts the tree before it returns; the first frame comes after.
const rendered_at = performance.now();
const first = (frames > 0 ? rendered_at : await frame_after(0, 10_000)) ?? NaN;
const native = (await import('../src/renderer.ts')).get_native() as unknown as GpuixRenderer;
await sleep(500);
take_draws();

// --- idle ---------------------------------------------------------------------------------
reset_js_work();
const idle_from = frames;
const idle_ticks = ticks;
await sleep(1000);
const idle = { frames: frames - idle_from, ticks: ticks - idle_ticks, ...js_work() };
take_draws();

// --- scroll -------------------------------------------------------------------------------
reset_js_work();
let scroll_missed = 0;
for (let step = 0; step < SCROLL_STEPS; step++) {
	const after = frames;
	native.simulateScrollWheel(450, 350, 0, step < SCROLL_STEPS / 2 ? -20 : 20);
	if ((await frame_after(after)) === null) scroll_missed++;
}
const scroll = { draw_ms: take_draws(), missed: scroll_missed, ...js_work() };

// --- hover --------------------------------------------------------------------------------
const points: Array<[number, number]> = [];
for (let i = 0; i < 30; i++) {
	for (let j = 0; j < CELLS; j++) if (((i * CELLS + j) % KINDS) % 5 === 0) points.push([8 + j * 44 + 20, i * 20 + 10]);
}
reset_js_work();
let hover_missed = 0;
for (let step = 0; step < HOVER_STEPS; step++) {
	const after = frames;
	const [x, y] = points[step % points.length];
	native.simulateMouseMove(x, y);
	if ((await frame_after(after)) === null) hover_missed++;
}
const hover = { draw_ms: take_draws(), missed: hover_missed, ...js_work() };
native.simulateMouseMove(899, 699);
await sleep(100);
take_draws();

// --- restyles -----------------------------------------------------------------------------
const restyle: Record<string, unknown> = {};
for (const [name, toggle] of [
	['root', () => api.toggle_dark()],
	['leaf', () => api.toggle_leaf()],
	['sibling', () => api.toggle_mark()]
] as const) {
	const ms: number[] = [];
	const restyles: number[] = [];
	for (let n = 0; n < TOGGLES; n++) {
		reset_js_work();
		const after = frames;
		const t0 = performance.now();
		toggle();
		const t1 = await frame_after(after);
		if (t1 !== null) ms.push(t1 - t0);
		restyles.push(style_counters().restyles);
		await sleep(20);
	}
	restyle[name] = { change_to_paint_ms: ms, draw_ms: take_draws(), restyles };
}

// --- memory and the index -----------------------------------------------------------------
const index = get_index();
let index_entries = index.any.length + index.html.length;
for (const list of index.ids.values()) index_entries += list.length;
for (const list of index.classes.values()) index_entries += list.length;
for (const list of index.tags.values()) index_entries += list.length;
let dep_entries = 0;
for (const paths of index.deps.values()) for (const keys of paths.values()) dep_entries += keys.size;
const memory = process.memoryUsage();

const result = {
	side: 'gpuix-svelte',
	runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`,
	startup_ms: render_at - waited,
	module_load_ms: render_at - waited - loaded_at,
	first_paint_ms: first - render_at,
	mount_ms: rendered_at - render_at,
	idle,
	scroll,
	hover,
	restyle,
	js_memory: { heap_used: memory.heapUsed, external: memory.external, array_buffers: memory.arrayBuffers, rss: memory.rss },
	index: { rules: sheet_stats().rules, entries: index_entries, dep_entries }
};
console.log(`BENCH ${JSON.stringify(result)}`);
console.log(`MEMORY ${process.pid}`);
