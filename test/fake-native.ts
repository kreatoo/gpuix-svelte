/**
 * A native layer that keeps the tree and the last style and props of every node and draws nothing, for what has to
 * run on Linux too, whose prebuild has no `TestGpuixRenderer`: what the renderer sends is what these tests check.
 */

import type { GpuiStyle, Mutation, NativeSink } from '../src/types.ts';

export interface FakeNode {
	id: number;
	type: string;
	text?: string;
	style: GpuiStyle;
	props: Record<string, unknown>;
	parent: FakeNode | null;
	children: FakeNode[];
}

export class FakeNative implements NativeSink {
	nodes = new Map<number, FakeNode>();
	root: FakeNode | null = null;
	batches = 0;
	ops = 0;
	/** Every op of every batch, for tests that count what was sent. */
	log: Mutation[] = [];
	keep_log = false;

	applyBatch(json: string): number[] {
		const ops = JSON.parse(json) as Mutation[];
		this.batches++;
		this.ops += ops.length;
		if (this.keep_log) this.log.push(...ops);
		const destroyed: number[] = [];
		for (const op of ops) {
			const [kind, ...args] = op as [string, ...unknown[]];
			switch (kind) {
				case 'createElement': {
					const [id, type] = args as [number, string];
					this.nodes.set(id, { id, type, style: {}, props: {}, parent: null, children: [] });
					break;
				}
				case 'setStyle':
					this.get(args[0]).style = args[1] as GpuiStyle;
					break;
				case 'setText':
					this.get(args[0]).text = args[1] as string;
					break;
				case 'setCustomProp':
					this.get(args[0]).props[args[1] as string] = args[2];
					break;
				case 'setRoot':
					this.root = this.get(args[0]);
					break;
				case 'appendChild':
					this.place(this.get(args[0]), this.get(args[1]), null);
					break;
				case 'insertBefore':
					this.place(this.get(args[0]), this.get(args[1]), this.get(args[2]));
					break;
				case 'destroyElement': {
					const node = this.nodes.get(args[0] as number);
					if (!node) break;
					this.detach(node);
					const visit = (n: FakeNode) => {
						destroyed.push(n.id);
						this.nodes.delete(n.id);
						for (const c of n.children) visit(c);
					};
					visit(node);
					break;
				}
				default:
					break;
			}
		}
		return destroyed;
	}

	private get(id: unknown): FakeNode {
		const node = this.nodes.get(id as number);
		if (!node) throw new Error(`Batch op ${String(id)}: no node`);
		return node;
	}

	private detach(node: FakeNode) {
		if (!node.parent) return;
		const siblings = node.parent.children;
		siblings.splice(siblings.indexOf(node), 1);
		node.parent = null;
	}

	private place(parent: FakeNode, child: FakeNode, before: FakeNode | null) {
		this.detach(child);
		child.parent = parent;
		const at = before ? parent.children.indexOf(before) : -1;
		if (at === -1) parent.children.push(child);
		else parent.children.splice(at, 0, child);
	}
}
