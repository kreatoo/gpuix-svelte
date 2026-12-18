/** Apart from the renderer, `scripts/compat.ts` reads this, so it stays free of anything that needs a native. */

import type { ElementType } from '@gpuix/native/host';
import { set_of } from './style.ts';

/** Anything not listed here degrades to `div`; that includes `canvas`, which native 0.11 lacks and would paint nothing for. */
export const GPUI_TAGS = set_of<Exclude<ElementType, 'canvas'>>()([
	'div',
	'text',
	'img',
	'svg',
	'input',
	'textarea',
	'anchored',
	'code',
	'diff',
	'markdown',
	'virtual-list'
]);
