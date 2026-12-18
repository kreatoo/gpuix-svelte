/**
 * A change restyles what a rule that reads it can match differently, and nothing else: the restyle counter and the
 * `setStyle` ops a change ships say which elements those were. Runs on a fake native, so on Linux too.
 */

import { check, finish } from 'gpuix-svelte/test';
import { reset_style_counters, style_counters } from '../src/renderer.ts';
import { mount_fake, type FakeNode } from './fake-native.ts';

const Invalidation = (await import('./fixtures/selectors/Invalidation.svelte')).default;
const { native, component, restyled_by } = await mount_fake(Invalidation);
const api = component as unknown as {
	toggle_dark(): void;
	insert_at(at: number, name: string): void;
	remove(name: string): void;
	set_note(value: string | null): void;
	set_leaf(value: string): void;
	swap_cells(): void;
	to_front(name: string): void;
};

const by_test_id = (id: string): FakeNode | undefined => [...native.nodes.values()].find((n) => n.props.testId === id);
const names = (ids: number[]) => [...new Set(ids)].map((id) => native.nodes.get(id)?.props.testId ?? id).sort();
const color = (test_id: string) => by_test_id(test_id)?.style.color ?? null;

function counted(change: () => void) {
	reset_style_counters();
	const ids = restyled_by(change);
	return { ids, restyles: style_counters().restyles };
}

check('the first paint styles each element from its own rules', [color('label0'), by_test_id('cell3')?.style.padding, by_test_id('li-b')?.style.marginTop, by_test_id('li-a')?.style.marginTop ?? null], [null, 2, 1, null]);

// An ancestor's class: only the elements whose rules name it in an ancestor compound.
let run = counted(() => api.toggle_dark());
check('an ancestor\'s class restyles only what a rule names it above, and not the ancestor itself', [names(run.ids), run.restyles], [['label0', 'label1', 'label2', 'label3'], 4]);
check('which now matches', [color('label0'), color('label3'), color('cell0')], ['#ffffff', '#ffffff', null]);
run = counted(() => api.toggle_dark());
check('and toggled back, the same four', [names(run.ids), color('label2')], [['label0', 'label1', 'label2', 'label3'], null]);

// A sibling arriving: the one after it, for `text + text`, and nothing before it.
run = counted(() => api.insert_at(2, 'z'));
check('a sibling arriving restyles itself and the one after it, for `+`', [names(run.ids), run.restyles], [['li-c', 'li-z'], 2]);
check('which reads its new neighbour', [by_test_id('li-z')?.style.marginTop, by_test_id('li-c')?.style.marginTop], [1, 1]);

// A sibling that a `~` rule reads arriving: every sibling after it.
run = counted(() => api.insert_at(1, 'm1'));
check('one that a `~` rule reads restyles every sibling after it, and none before', names(run.ids), ['li-b', 'li-c', 'li-d', 'li-e', 'li-f', 'li-m1', 'li-z']);
check('which now matches', [color('li-a'), color('li-m1'), color('li-b'), color('li-f')], [null, null, '#ff0000', '#ff0000']);

// And leaving.
run = counted(() => api.remove('m1'));
check('and leaving, the same siblings after it', names(run.ids), ['li-b', 'li-c', 'li-d', 'li-e', 'li-f', 'li-z']);
check('which no longer match', [color('li-b'), color('li-f'), by_test_id('li-b')?.style.marginTop], [null, null, 1]);
run = counted(() => api.remove('z'));
check('a plain sibling leaving restyles only the one after it', [names(run.ids), by_test_id('li-c')?.style.marginTop], [['li-c'], 1]);

// An attribute no rule reads.
run = counted(() => api.set_note('x'));
check('an attribute no rule reads restyles nothing', [run.ids, run.restyles], [[], 0]);

// One leaf's class.
run = counted(() => api.set_leaf('leaf on'));
check('one leaf\'s class restyles that leaf, and no neighbour no rule ties to it', [names(run.ids), color('leaf')], [['leaf'], '#00ff00']);
run = counted(() => api.set_leaf('leaf'));
check('and back', [names(run.ids), color('leaf')], [['leaf'], null]);

// Moves within one parent, as a keyed {#each} reorders.
run = counted(() => api.swap_cells());
check('a reorder no rule reads the order of restyles nothing', [run.ids, run.restyles], [[], 0]);
run = counted(() => api.to_front('b'));
check('one a `+` rule reads restyles both elements whose neighbour changed, for their new neighbours', [['li-a', 'li-b'].every((id) => names(run.ids).includes(id)), by_test_id('li-b')?.style.marginTop ?? null, by_test_id('li-a')?.style.marginTop], [true, null, 1]);

finish('invalidation', 16);
