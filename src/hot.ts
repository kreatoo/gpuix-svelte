/**
 * Split out of `render.ts` so a browser bundle of the package never resolves
 * `node:fs` — hot reload is the only thing here that needs it.
 */

import { watch } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { render } from './render.ts';
import { set_remounting } from './renderer.ts';
import type { AnyComponent, RenderOptions } from './types.ts';

// Set by `plugin.ts`, since Bun keys ES modules by path alone and the `?v=N` below reaches nothing there.
const INVALIDATE = Symbol.for('gpuix-svelte.invalidate');
const INVALIDATE_CSS = Symbol.for('gpuix-svelte.invalidate-css');

/**
 * Evaluates a `.css` file again: its sheet is defined anew in the place it had in the cascade, and the next commit
 * restyles the live tree against it, with nothing remounted and no component state lost.
 */
export async function reload_stylesheet(file: string, version: number): Promise<void> {
	(globalThis as Record<symbol, ((path: string) => void) | undefined>)[INVALIDATE_CSS]?.(file);
	await import(`${pathToFileURL(file).href}?v=${version}`);
}

/** The newest `url` and the components under it, for the caller to mount next; `.svelte.ts` modules keep their single instance. */
export async function import_fresh(url: URL, version: number): Promise<Record<string, unknown>> {
	(globalThis as Record<symbol, (() => void) | undefined>)[INVALIDATE]?.();
	set_remounting(true);
	try {
		return (await import(`${url.href}?v=${version}`)) as Record<string, unknown>;
	} catch (error) {
		set_remounting(false);
		throw error;
	}
}

/** What a change under the entry's directory calls for; `compile.ts` never busts a package's specifiers, so a remount there would load the same code. */
export function on_change(file: string): 'remount' | 'restart' | 'restyle' | null {
	if (/(^|[\\/])node_modules[\\/]/.test(file)) return null;
	if (/\.[jt]s$/.test(file)) return 'restart';
	if (file.endsWith('.css')) return 'restyle';
	return file.endsWith('.svelte') ? 'remount' : null;
}

/**
 * An in-process watch keeps one Svelte runtime for the life of the process, so the
 * old tree unmounts properly; `bun --hot` would re-evaluate that runtime.
 *
 * `entry` is the root `.svelte` component, as a path or a `file:` URL.
 */
export async function render_hot(entry: string | URL, options: RenderOptions = {}): Promise<void> {
	// A bare Windows path is not a valid import specifier ("D:" parses as a URL
	// scheme), so the cache-buster goes on a file:// URL.
	const url = entry instanceof URL ? entry : pathToFileURL(entry);
	const path = fileURLToPath(url);

	let version = 0;
	const load = async () => (await import_fresh(url, ++version)).default as AnyComponent;

	render(await load(), options);

	let timer: ReturnType<typeof setTimeout> | undefined;
	const stale = new Set<string>();
	watch(dirname(path), { recursive: true }, (_event, file) => {
		if (!file) return;

		// Modules (`.svelte.ts` state included) load once per process, which is what
		// lets their state outlive a remount — so an edit there needs a restart.
		const change = on_change(file);
		if (change === 'restart') {
			if (!stale.has(file)) {
				stale.add(file);
				console.warn(`[gpuix-svelte] ${file} changed — modules load once per process, restart to pick it up`);
			}
			return;
		}
		if (change === 'restyle') {
			// Only the sheet: the tree stays mounted, and the next commit restyles it.
			reload_stylesheet(join(dirname(path), file), ++version).catch((err) => console.error('[gpuix-svelte] reload failed:', (err as Error).message));
			return;
		}
		if (change !== 'remount') return;

		// Editors write in bursts; coalesce them.
		clearTimeout(timer);
		timer = setTimeout(async () => {
			try {
				render(await load(), options);
			} catch (err) {
				console.error('[gpuix-svelte] reload failed:', (err as Error).message);
			}
		}, 60);
	});
}
