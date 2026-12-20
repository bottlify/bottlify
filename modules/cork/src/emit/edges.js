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

/** @type {never[]} */
const empty = [];
Object.freeze(empty);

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
        /** @type {number[][] | null} */
        this.incoming = null;
        this.original = blockIndex(blocks);
        this.placed = i32Table(count);
        this.order = Array.from({ length: count }, (_, i)=>i);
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
            this.placed[i] = i;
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
        /** @type {number[][]} */
        const lists = new Array(this.order.length).fill(empty);
        for (let i = 0; i < this.order.length; i++)
        {
            const from = this.order[i];
            for (let e = this.first[from]; e < this.first[from + 1]; e++)
            {
                if (this.use[e] & mask)
                {
                    const to = this.placed[this.to[e]];
                    const at = reverse ? to : i;
                    const list = lists[at];
                    const value = reverse ? i : to;
                    if (list === empty)
                    {
                        lists[at] = [value];
                    }
                    else if (reverse ? list[list.length - 1] !== i : !list.includes(value))
                    {
                        list.push(value);
                    }
                }
            }
        }
        return lists;
    }
}
