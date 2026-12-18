/**
 * Editor-only config: the language server compiles `.svelte` files itself, without
 * the `experimental.customRenderer` that `src/compile.ts` passes — so it reports DOM
 * a11y advice (keyboard handlers beside clicks, roles on static elements) the examples were
 * not written against, though `role` and `aria-*` do reach GPUI's accessibility tree.
 * Nothing at runtime reads this file. The preprocessor is the loaders' own, so `bind:` and the rest type-check as they compile.
 * The DOM components (`svelte-check --tsconfig ./tsconfig.dom.json`) run in a browser, so they get no GPUI rewrite.
 */
import { gpuix_preprocess } from './src/preprocess.ts';

const dom = process.argv.some((arg) => /(^|[\\/])tsconfig\.dom\.json$/.test(arg));

export default {
	preprocess: dom ? [] : [gpuix_preprocess()],
	compilerOptions: {
		experimental: { customRenderer: 'gpuix-svelte/renderer' },
		warningFilter: (warning) => !warning.code.startsWith('a11y_')
	}
};
