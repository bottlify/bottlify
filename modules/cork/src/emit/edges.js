/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { blockIndex, callsOut } from '../region.js';
import { i32Table, u8Table } from './workspace.js';

// A call jumps to a formed callee, but flags are observable at every call.
// A trap or a switch can enter a block without carrying its memory checks.
export const JUMP = 1;
export const FLAGS = 2;
export const WINDOW = 4;
export const RESET = 8;
export const CARRY = 16;
export const TEST = 32;
export const HINT = 64;

/** @typedef {{ first: Int32Array, to: Int32Array }} Paths */

/**
 * Edges stay in the original order. Only the two permutations change when
 * the loop planner chooses the order of the emitted blocks.
 */
export class BlockEdges {
    /**
     * @param {import('../region.js').Block[]} blocks
     * @param {Map<number, number[]>} returns
     * @param {boolean} callReturn
     */
    constructor(blocks, returns, callReturn){
        const count = blocks.length;
        /** @type {Paths | null} */
        this.incoming = null;
        /** Named as the map it answers like: `comesBackTo` and `comesBackAt` take one.
         * @type {Map<number, number>} */
        this.original = /** @type {any} */ (blockIndex(blocks));
        this.placed = i32Table(count);
        this.order = i32Table(count);
        this.first = i32Table(count + 1);
        this.exposed = u8Table(count);
        let bound = 0;
        for (let i = 0; i < count; i++)
        {
            const { start, exit } = blocks[i];
            bound += exit.targets.length + 1 + (exit.table?.entries.length ?? 0)
                + (returns.get(start)?.length ?? 0);
        }
        this.to = i32Table(bound);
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
            const away = callReturn && callsOut(block, this.original);
            const jumps = direct || kind === 'call' || away
                || kind === 'indirect' && (table !== undefined || predicted);
            this.exposed[i] = direct ? 0 : 1;
            for (let k = 0; k < targets.length; k++)
            {
                let use = TEST | CARRY;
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
            if (falls || kind === 'call' || kind === 'trap' || away)
            {
                use |= CARRY;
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
                        ? WINDOW | JUMP | TEST | CARRY : WINDOW);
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
    }

    /** @param {number} from @param {number} end @param {number} target @param {number} use */
    add(from, end, target, use){
        const at = this.original.get(target);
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

    /** @param {number} start */
    get(start){
        const at = this.original.get(start);
        return at === undefined ? undefined : this.placed[at];
    }

    /** @param {number} start */
    has(start){
        return this.original.has(start);
    }

    /** A hint depends on predecessor order. Only the flag record itself varies by function. */
    hints(){
        return this.incoming ??= this.lists(HINT, true);
    }

    /** @param {number} mask @param {boolean} [reverse] */
    lists(mask, reverse = false){
        const count = this.order.length;
        const first = i32Table(count + 1);
        const to = i32Table(this.first[count]);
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
        const seen = i32Table(count);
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
        return { first, to };
    }
}
