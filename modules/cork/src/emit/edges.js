/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { blockIndex, callsOut } from '../region.js';
import { u8Table, wordTable } from './workspace.js';

/** @typedef {import('./workspace.js').Words} Words */

/** @type {Words} */
const NO_WORDS = new Int32Array(0);
const NO_BYTES = new Uint8Array(0);

// A call jumps to a formed callee, but flags are observable at every call.
// A trap or a switch can enter a block without carrying its memory checks.
export const JUMP = 1;
export const FLAGS = 2;
export const WINDOW = 4;
export const RESET = 8;
export const TEST = 16;
export const HINT = 32;

/** By block, the first of its ways in `to`; `first[count]` past the last's.
 * @typedef {{ count: number, first: Words, to: Words }} Paths */

/**
 * Edges stay in the original order. Only the two permutations change when
 * the loop planner chooses the order of the emitted blocks.
 */
export class BlockEdges {
    count = 0;
    /** @type {Paths | null} */
    incoming = null;
    /** @type {import('../region.js').BlockIndex | null} */
    original = null;
    /** @type {Words} */
    placed = NO_WORDS;
    /** @type {Words} */
    order = NO_WORDS;
    /** @type {Words} */
    first = NO_WORDS;
    /** @type {Uint8Array} */
    exposed = NO_BYTES;
    /** @type {Words} */
    to = NO_WORDS;
    /** @type {Uint8Array} */
    use = NO_BYTES;
    /** What `lists` answered, `listed` of them this region's. @type {Paths[]} */
    paths = [];
    listed = 0;

    /**
     * The edges of a region, over those of the one before.
     * @param {import('../region.js').Block[]} blocks
     * @param {import('../region.js').ReturnsBy} returns
     * @param {boolean} callReturn
     */
    over(blocks, returns, callReturn){
        const count = this.count = blocks.length;
        this.incoming = null;
        this.listed = 0;
        const original = this.original = blockIndex(blocks);
        this.placed = wordTable(count);
        this.order = wordTable(count);
        this.first = wordTable(count + 1);
        this.exposed = u8Table(count);
        let bound = 0;
        for (let i = 0; i < count; i++)
        {
            const { start, exit } = blocks[i];
            bound += exit.targets.length + 1 + (exit.table?.entries.length ?? 0)
                + (returns.get(start)?.length ?? 0);
        }
        this.to = wordTable(bound);
        this.use = u8Table(bound);
        let end = 0;
        for (let i = 0; i < count; i++)
        {
            const block = blocks[i];
            const { kind, targets, next, table, predicted } = block.exit;
            this.order[i] = this.placed[i] = i;
            const branch = kind === 'jcc' || kind === 'loop';
            const falls = branch || kind === 'fallthrough';
            const direct = falls || kind === 'jump';
            const away = callReturn && callsOut(block, original);
            const jumps = direct || kind === 'call' || away
                || kind === 'indirect' && (table !== undefined || predicted);
            this.exposed[i] = direct ? 0 : 1;
            for (let k = 0; k < targets.length; k++)
            {
                let use = TEST;
                if (jumps)
                {
                    use |= JUMP;
                }
                if (direct)
                {
                    use |= FLAGS;
                    if (falls || k === 0)
                    {
                        use |= HINT;
                    }
                }
                if (k === 0 && (direct || kind === 'call') || k === 1 && branch)
                {
                    use |= WINDOW;
                }
                end = this.add(i, end, targets[k], use);
            }
            let use = TEST;
            if (branch || away || kind === 'trap')
            {
                use |= JUMP;
            }
            if (falls)
            {
                use |= FLAGS | HINT;
            }
            if (branch && targets[1] === undefined)
            {
                use |= WINDOW;
            }
            end = this.add(i, end, next, kind === 'trap' ? use | RESET : use);
            const back = returns.get(block.start);
            if (back !== undefined)
            {
                for (let k = 0; k < back.length; k++)
                {
                    end = this.add(i, end, back[k], kind === 'ret'
                        ? WINDOW | JUMP | TEST : WINDOW);
                }
            }
            if (table !== undefined)
            {
                for (let k = 0; k < table.entries.length; k++)
                {
                    end = this.add(i, end, table.entries[k], RESET);
                }
            }
            this.first[i + 1] = end;
        }
        return this;
    }

    /** Done with: nothing of the region's is held, nor a table, a view of the run's memory. */
    clear(){
        this.incoming = this.original = null;
        this.placed = this.order = this.first = this.to = NO_WORDS;
        this.exposed = this.use = NO_BYTES;
        for (let k = 0; k < this.listed; k++)
        {
            this.paths[k].first = this.paths[k].to = NO_WORDS;
        }
        this.listed = 0;
    }

    /** @param {number} from @param {number} end @param {number} target @param {number} use */
    add(from, end, target, use){
        const at = this.indexOf(target);
        if (at === undefined)
        {
            if (use & FLAGS)
            {
                this.exposed[from] = 1;
            }
            return end;
        }
        this.to[end] = at;
        this.use[end] = use;
        return end + 1;
    }

    /** A block's place among those the region was formed with. @param {number} start */
    indexOf(start){
        return /** @type {import('../region.js').BlockIndex} */ (this.original).get(start);
    }

    /** @param {number} start */
    get(start){
        const at = this.indexOf(start);
        return at === undefined ? undefined : this.placed[at];
    }

    /** @param {number} start */
    has(start){
        return this.indexOf(start) !== undefined;
    }

    /** A hint depends on predecessor order. Only the flag record itself varies by function. */
    hints(){
        return this.incoming ??= this.lists(HINT, true);
    }

    /** @param {number} mask @param {boolean} [reverse] */
    lists(mask, reverse = false){
        const { count } = this;
        const first = wordTable(count + 1);
        const to = wordTable(this.first[count]);
        let end = 0;
        // Predecessors must stay in emitting order. Count them first, then
        // fill each row backwards so its cursor becomes its start again.
        for (let pass = reverse ? 1 : 0; pass >= 0; pass--)
        {
            for (let k = 0; k < count; k++)
            {
                const i = reverse && !pass ? count - k - 1 : k;
                const from = this.order[i];
                for (let e = this.first[from]; e < this.first[from + 1]; e++)
                {
                    if (!(this.use[e] & mask))
                    {
                        continue;
                    }
                    const target = this.placed[this.to[e]];
                    if (pass)
                    {
                        first[target]++;
                    }
                    else if (reverse)
                    {
                        to[--first[target]] = i;
                    }
                    else
                    {
                        to[end++] = target;
                    }
                }
                if (!reverse)
                {
                    first[i + 1] = end;
                }
            }
            if (pass)
            {
                for (let i = 1; i <= count; i++)
                {
                    first[i] += first[i - 1];
                }
            }
        }
        // A branch and its fallthrough can name the same block.
        end = 0;
        const seen = wordTable(count);
        for (let i = 0; i < count; i++)
        {
            let at = first[i];
            first[i] = end;
            for (; at < first[i + 1]; at++)
            {
                const value = to[at];
                if (seen[value] !== i + 1)
                {
                    seen[value] = i + 1;
                    to[end++] = value;
                }
            }
        }
        first[count] = end;
        const paths = this.paths[this.listed] ??= { count, first, to };
        this.listed++;
        paths.count = count;
        paths.first = first;
        paths.to = to;
        return paths;
    }
}
