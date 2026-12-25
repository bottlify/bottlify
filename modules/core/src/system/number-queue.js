/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { KeyedRows } from './keyed-rows.js';

const BEFORE = 1;
const AFTER = 2;
/** No neighbour: a number whose key is none (`KeyedRows`). */
const NONE = 0;

/**
 * Whole numbers from 1 on, of 31 bits, in the order they came, any of them taken out: a Set
 * whose table is not made anew as numbers come and go, which in JavaScriptCore is garbage at
 * every few of them. A number's neighbours are told by themselves, as its row moves.
 */
export class NumberQueue {
    /** @param {import('./keyed-rows.js').Run | undefined} run */
    constructor(run){
        this.rows = new KeyedRows(run, ['before', 'after']);
        this.first = NONE;
        this.last = NONE;
    }

    get size(){
        return this.rows.size;
    }

    /**
     * At the end, but where it is there already.
     *
     * @param {number} number @returns {boolean} false where the run has no room for it now:
     *     not waited for
     */
    add(number){
        const { rows, last } = this;
        if (rows.find(number) >= 0)
        {
            return true;
        }
        if (!rows.ahead(1))
        {
            return false;
        }
        const row = rows.add(number);
        rows.set(row, BEFORE, last);
        rows.set(row, AFTER, NONE);
        if (last === NONE)
        {
            this.first = number;
        }
        else
        {
            rows.set(rows.find(last), AFTER, number);
        }
        this.last = number;
        return true;
    }

    /** @param {number} number @returns {boolean} whether it was there */
    delete(number){
        const { rows } = this;
        const row = rows.find(number);
        if (row < 0)
        {
            return false;
        }
        const before = rows.get(row, BEFORE);
        const after = rows.get(row, AFTER);
        if (before === NONE)
        {
            this.first = after;
        }
        else
        {
            rows.set(rows.find(before), AFTER, after);
        }
        if (after === NONE)
        {
            this.last = before;
        }
        else
        {
            rows.set(rows.find(after), BEFORE, before);
        }
        rows.remove(number);
        return true;
    }

    /** The one that came first, taken out. @returns {number} 0 with none */
    shift(){
        const { first } = this;
        this.delete(first);
        return first;
    }
}
