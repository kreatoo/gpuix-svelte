/**
 * Runs the gpuix-svelte fixture and its Rust reference side by side and prints one table. Exits 1 when a
 * limit in the table is crossed (the PR 2 performance bar), unless `--report-only`.
 *
 *   node bench/run.ts [--rounds 3] [--report-only] [--no-build] [--json out.json]
 *
 * Builds the fixture (bench/fixture.ts) and the reference (`cargo build --release` in bench/reference),
 * then alternates the two, `--rounds` times each, and takes each figure's median across rounds. Memory is
 * read with macOS's `vmmap`, so it is reported on macOS only.
 */

import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { CELLS, MARK, ROWS } from './fixture.ts';

const root = join(import.meta.dirname, '..');
const out = join(import.meta.dirname, '.out');
const { values } = parseArgs({
	options: {
		rounds: { type: 'string', default: '3' },
		'report-only': { type: 'boolean', default: false },
		'no-build': { type: 'boolean', default: false },
		json: { type: 'string' }
	}
});
const rounds = Number(values.rounds);
const FRAME = 1000 / 60;

function run(command: string, args: string[], cwd = root) {
	const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
	if (result.status !== 0) {
		console.error(`[bench] ${command} ${args.join(' ')} failed`);
		process.exit(1);
	}
}

run(process.execPath, ['bin/gpuix-svelte.js', 'bench/fixture.ts', out]);
const reference_dir = join(root, 'bench/reference');
if (!values['no-build']) run('cargo', ['build', '--release', '--locked'], reference_dir);
const reference_bin = join(reference_dir, 'target/release/gpuix-bench-reference');

interface Memory {
	/** The svelte side's malloc bytes before it opened a window, which run.ts takes off its GPUI-side figure. */
	baseline?: number;
	footprint?: number;
	malloc?: number;
	gpu?: number;
}

/** `vmmap --summary`: bytes allocated in malloc zones, and the dirty IOAccelerator and IOSurface regions (GPU buffers). */
function vmmap(pid: number): Memory {
	if (process.platform !== 'darwin') return {};
	const result = spawnSync('vmmap', ['--summary', String(pid)], { encoding: 'utf8' });
	const text = result.stdout ?? '';
	const size = (token: string) => {
		const m = /^([\d.]+)([KMG]?)$/.exec(token);
		if (!m) return NaN;
		return Number(m[1]) * ({ '': 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 } as Record<string, number>)[m[2]];
	};
	const memory: Memory = {};
	const footprint = /Physical footprint:\s+([\d.]+[KMG]?)/.exec(text);
	if (footprint) memory.footprint = size(footprint[1]);
	let gpu = 0;
	let in_malloc = false;
	for (const line of text.split('\n')) {
		if (/^MALLOC ZONE/.test(line)) in_malloc = true;
		const region = /^(IOAccelerator|IOSurface)\b.*?\s([\d.]+[KMG]?)\s+([\d.]+[KMG]?)\s+([\d.]+[KMG]?)/.exec(line);
		if (region && !in_malloc) gpu += size(region[4]);
		if (in_malloc && /^TOTAL\b/.test(line)) {
			// TOTAL  virtual  resident  dirty  swapped  count  bytes-allocated  ...
			const tokens = line.trim().split(/\s+/);
			memory.malloc = size(tokens[6]);
		}
	}
	memory.gpu = gpu;
	return memory;
}

/** What each side prints on its `BENCH` line (the reference leaves the JS counters at 0 and has no `index`). */
interface Phase {
	draw_ms: number[];
	missed: number;
	frames: number;
	commits: number;
	restyles: number;
	batches: number;
}
interface Result {
	first_paint_ms: number;
	/** The svelte side: from render() to its return, the window open and the tree mounted. */
	mount_ms: number;
	startup_ms: number;
	idle: Phase;
	scroll: Phase;
	hover: Phase;
	restyle: Record<'root' | 'leaf' | 'sibling', { change_to_paint_ms: number[]; restyles: number[] }>;
	js_memory: { heap_used: number; external: number };
	index: { rules: number; entries: number; dep_entries: number };
}

/** Runs one side to its `BENCH` line, probes its memory at `MEMORY`, then ends it. */
function measure(command: string, args: string[]): Promise<{ result: Result; memory: Memory }> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { cwd: root, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, GPUIX_BENCH_BASELINE: '1' } });
		let result: Result | null = null;
		let baseline: number | undefined;
		const lines = createInterface({ input: child.stdout! });
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error(`${command} gave no result in 120 s`));
		}, 120_000);
		lines.on('line', (line) => {
			if (line.startsWith('BASELINE ')) {
				baseline = vmmap(Number(line.slice(9))).malloc;
				child.stdin!.write('go\n');
			} else if (line.startsWith('BENCH ')) result = { idle: {}, scroll: {}, hover: {}, ...JSON.parse(line.slice(6)) } as Result;
			else if (line.startsWith('MEMORY ')) {
				const memory = { ...vmmap(Number(line.slice(7))), baseline };
				child.stdin!.write('quit\n');
				child.stdin!.end();
				clearTimeout(timer);
				if (result) resolve({ result, memory });
				else reject(new Error(`${command} printed MEMORY before BENCH`));
			} else process.stdout.write(`  ${line}\n`);
		});
		child.on('exit', (code) => {
			clearTimeout(timer);
			if (!result) reject(new Error(`${command} exited with ${code} before its result`));
		});
	});
}

const percentile = (values: number[], p: number) => {
	if (values.length === 0) return NaN;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.floor(((sorted.length - 1) * p) / 100))];
};
const median = (values: number[]) => percentile(values.filter((v) => !Number.isNaN(v)), 50);

type Round = { result: Result; memory: Memory };
const reference: Round[] = [];
const svelte: Round[] = [];
for (let r = 0; r < rounds; r++) {
	console.log(`[bench] round ${r + 1} of ${rounds}: reference`);
	reference.push(await measure(reference_bin, [join(out, 'resolved.json')]));
	console.log(`[bench] round ${r + 1} of ${rounds}: gpuix-svelte`);
	svelte.push(await measure(process.execPath, ['bin/gpuix-svelte.js', 'bench/svelte.ts', out]));
}

/** A figure from each round of a side, as the median across rounds. */
const pick = (side: Round[], read: (round: Round) => number) => median(side.map(read));

interface Row {
	measure: string;
	reference: number;
	svelte: number;
	limit: number;
	unit: string;
	/** Not part of the pass/fail comparison. */
	info?: boolean;
}
const rows: Row[] = [];
const ms = (n: number) => (Number.isNaN(n) ? 'n/a' : `${n.toFixed(2)} ms`);
const mib = (n: number) => (Number.isNaN(n) ? 'n/a' : `${(n / 1024 / 1024).toFixed(1)} MiB`);

for (const name of ['scroll', 'hover'] as const) {
	for (const p of [50, 95]) {
		const ref = pick(reference, (r) => percentile(r.result[name].draw_ms, p));
		rows.push({ measure: `${name}: frame draw p${p}`, reference: ref, svelte: pick(svelte, (r) => percentile(r.result[name].draw_ms, p)), limit: ref * 1.1, unit: 'ms' });
	}
}
for (const name of ['idle', 'scroll', 'hover'] as const) {
	const work = (r: Round) => r.result[name].commits + r.result[name].restyles + r.result[name].batches;
	rows.push({ measure: `${name}: JS commits + restyles + batches`, reference: 0, svelte: Math.max(...svelte.map(work)), limit: 0, unit: 'count' });
}
rows.push({ measure: 'idle: frames drawn', reference: pick(reference, (r) => r.result.idle.frames), svelte: pick(svelte, (r) => r.result.idle.frames), limit: NaN, unit: 'count', info: true });
for (const name of ['root', 'leaf', 'sibling'] as const) {
	const p50 = pick(reference, (r) => percentile(r.result.restyle[name].change_to_paint_ms, 50));
	const p95 = pick(reference, (r) => percentile(r.result.restyle[name].change_to_paint_ms, 95));
	rows.push({ measure: `restyle ${name}: change to paint p50`, reference: p50, svelte: pick(svelte, (r) => percentile(r.result.restyle[name].change_to_paint_ms, 50)), limit: p50 + FRAME, unit: 'ms' });
	rows.push({ measure: `restyle ${name}: change to paint p95`, reference: p95, svelte: pick(svelte, (r) => percentile(r.result.restyle[name].change_to_paint_ms, 95)), limit: Math.min(p95 + FRAME, p95 * 1.1 + 2), unit: 'ms' });
}
const restyled = (name: 'root' | 'leaf' | 'sibling') => Math.max(...svelte.map((r) => Math.max(...r.result.restyle[name].restyles)));
// What each toggle may restyle: the elements whose matching some rule ties to the change, and no others.
// The leaf: itself (no rule reads `.on` through a combinator). The `.mark` inserted at cell MARK.at: itself,
// the cell after it (`+`) and the later cells of its row (`~`). `.dark` on the root: it and every cell
// (`.dark .kN`).
rows.push({ measure: 'restyle leaf: elements restyled per toggle', reference: NaN, svelte: restyled('leaf'), limit: 1, unit: 'count' });
rows.push({ measure: 'restyle sibling: elements restyled per toggle', reference: NaN, svelte: restyled('sibling'), limit: 1 + (CELLS - MARK.at), unit: 'count' });
rows.push({ measure: 'restyle root: elements restyled per toggle', reference: NaN, svelte: restyled('root'), limit: 1 + ROWS * CELLS, unit: 'count' });
const first_ref = pick(reference, (r) => r.result.first_paint_ms);
rows.push({ measure: 'first paint (window open to painted)', reference: first_ref, svelte: pick(svelte, (r) => r.result.first_paint_ms), limit: first_ref * 1.1, unit: 'ms' });
rows.push({ measure: 'of which render() opening the window and mounting', reference: NaN, svelte: pick(svelte, (r) => r.result.mount_ms), limit: NaN, unit: 'ms', info: true });
rows.push({ measure: 'JS runtime start and module load (before render)', reference: NaN, svelte: pick(svelte, (r) => r.result.startup_ms), limit: NaN, unit: 'ms', info: true });
if (process.platform === 'darwin') {
	// The reference's whole malloc is GPUI's; the svelte side's less what the runtime held before the window.
	const gpui = (r: Round) => (r.memory.malloc ?? NaN) - (r.memory.baseline ?? 0) + (r.memory.gpu ?? NaN);
	const ref = pick(reference, gpui);
	rows.push({ measure: 'memory, GPUI side (malloc added by the window + GPU regions)', reference: ref, svelte: pick(svelte, gpui), limit: ref * 1.1, unit: 'bytes' });
	rows.push({ measure: 'memory, physical footprint', reference: pick(reference, (r) => r.memory.footprint ?? NaN), svelte: pick(svelte, (r) => r.memory.footprint ?? NaN), limit: NaN, unit: 'bytes', info: true });
}
rows.push({ measure: 'memory, JS heap used + external', reference: NaN, svelte: pick(svelte, (r) => r.result.js_memory.heap_used + r.result.js_memory.external), limit: NaN, unit: 'bytes', info: true });
// A step with no frame within 250 ms has no sample: either nothing visible changed or the frame came late.
const TOGGLES = 30;
const missed = (r: Round) => r.result.scroll.missed + r.result.hover.missed + (['root', 'leaf', 'sibling'] as const).reduce((sum, name) => sum + TOGGLES - r.result.restyle[name].change_to_paint_ms.length, 0);
rows.push({ measure: 'steps that drew no frame within 250 ms (scroll, hover, restyle)', reference: pick(reference, missed), svelte: pick(svelte, missed), limit: NaN, unit: 'count', info: true });
const index = svelte[0].result.index;
rows.push({ measure: `selector index entries (${index.rules} rules, 3,903 nodes)`, reference: NaN, svelte: index.entries + index.dep_entries, limit: NaN, unit: 'count', info: true });

const format = (row: Row, n: number) => (row.unit === 'ms' ? ms(n) : row.unit === 'bytes' ? mib(n) : Number.isNaN(n) ? 'n/a' : String(n));
let failed = 0;
const table = [
	'| Measure | Reference (Rust) | gpuix-svelte | Limit | |',
	'|---|---:|---:|---:|---|',
	...rows.map((row) => {
		const ok = row.info || Number.isNaN(row.limit) ? null : row.svelte <= row.limit;
		if (ok === false) failed++;
		return `| ${row.measure} | ${format(row, row.reference)} | ${format(row, row.svelte)} | ${row.info ? 'reported only' : format(row, row.limit)} | ${ok === null ? '' : ok ? 'ok' : '**over**'} |`;
	})
];
console.log(`\n## gpuix-svelte vs the Rust reference (${rounds} rounds, medians)\n`);
console.log(table.join('\n'));
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `## gpuix-svelte vs the Rust reference\n\n${table.join('\n')}\n`, { flag: 'a' });
if (values.json) writeFileSync(values.json, JSON.stringify({ rows, reference, svelte }, null, '\t'));
if (failed > 0 && !values['report-only']) {
	console.error(`\n[bench] ${failed} limit(s) crossed`);
	process.exit(1);
}
