/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { tableBytes } from '@bottlify/cellar';
import { localTable } from './slot-rows.js';

/** @typedef {import('./slot-rows.js').Run} Run */

/** Odd, 2^32 over the golden ratio: keys a constant step apart land apart. */
const SPREAD = 0x9e3779b1;
/** The column of the key, and what a row nobody has holds there. */
const KEY = 0;
const KEY_FREE = 0;

/**
 * Records found by a number, on one thread: the numbers are rows of a Cellar
 * table in the run's memory, and what is no number - the host's own object -
 * lies at its row's place in `objects`. A key is any whole number but zero.
 *
 * Open addressed. A removal closes the gap behind it, so a row is a record's
 * only until the next `add` or `remove`. Only an `add` asks for room.
 */
export class KeyedRows {
    /** None while there is nothing to keep. @type {import('./slot-rows.js').Table | null} */
    #table = null;
    #shift = 0;

    /**
     * @param {Run | undefined} run
     * @param {string[]} columns  after the key's, from column 1
     * @param {number} [fewest]  rows the table starts with, a power of two
     */
    constructor(run, columns, fewest = 16){
        this.run = run;
        this.columns = ['key', ...columns];
        this.fewest = fewest;
        this.size = 0;
        /** @type {any[]} */
        this.objects = [];
    }

    /** How many rows there is room for now. */
    get rows(){
        return this.objects.length;
    }

    /** @param {number} key */
    #home(key){
        return Math.imul(key, SPREAD) >>> this.#shift;
    }

    /** @param {number} row @param {number} column */
    get(row, column){
        return /** @type {import('./slot-rows.js').Table} */ (this.#table).get(row, column);
    }

    /** @param {number} row @param {number} column @param {number} value */
    set(row, column, value){
        /** @type {import('./slot-rows.js').Table} */ (this.#table).set(row, column, value);
    }

    /** The row of a key's record, or -1. @param {number} key */
    find(key){
        if (this.size === 0)
        {
            return -1;
        }
        const last = this.rows - 1;
        for (let row = this.#home(key); ; row = row + 1 & last)
        {
            const here = this.get(row, KEY);
            if (here === KEY_FREE)
            {
                return -1;
            }
            if (here === key)
            {
                return row;
            }
        }
    }

    /** Whether `least` more go in with no more room. @param {number} least */
    #fits(least){
        return this.size + least <= this.rows * 3 / 4;
    }

    #more(){
        return this.rows * 2 || this.fewest;
    }

    /** Room for one more, or the refusal. */
    room(){
        if (!this.#fits(1))
        {
            this.#resize(this.#more());
        }
    }

    /**
     * Has room for `least` more before they are asked for: a record is often the last thing a
     * call makes, and refused there it is refused half way. Not waited for: no room for it is
     * nobody's failure yet, and it is asked for again the next time.
     *
     * @param {number} least  at most half of `fewest`
     * @returns {boolean} whether there is room for them now
     */
    ahead(least){
        if (!this.#fits(least))
        {
            const rows = this.#more();
            const at = this.run?.place(tableBytes({ columns: this.columns, rows }),
                { wait: false, name: 'rows' });
            if (at !== -1)
            {
                this.#resize(rows, at);
            }
        }
        return this.#fits(least);
    }

    /**
     * A row for a key no record has; its other columns are the caller's to
     * set. Where there is no room it throws and nothing has changed.
     *
     * @param {number} key @param {any} [object]
     */
    add(key, object){
        const { rows } = this;
        if (!this.#fits(1))
        {
            this.#resize(this.#more());
        }
        else if (rows > this.fewest && this.size < rows / 8)
        {
            try
            {
                this.#resize(rows / 2);
            }
            catch {
                // No room to take less in: the table here serves.
            }
        }
        this.size++;
        return this.#put(key, object);
    }

    /** @param {number} key @param {any} object */
    #put(key, object){
        let row = this.#home(key);
        while (this.get(row, KEY) !== KEY_FREE)
        {
            row = row + 1 & this.rows - 1;
        }
        this.set(row, KEY, key);
        this.objects[row] = object;
        return row;
    }

    /** @param {number} rows @param {number} [at]  the table's placement, where it is made */
    #resize(rows, at){
        const table = localTable(this.run, { columns: this.columns, rows }, 0, at);
        const old = this.#table;
        const { objects } = this;
        this.#table = table;
        this.#shift = Math.clz32(rows) + 1;
        this.objects = new Array(rows).fill(undefined);
        for (let from = 0; from < objects.length; from++)
        {
            const key = old ? old.get(from, KEY) : KEY_FREE;
            if (key !== KEY_FREE)
            {
                const row = this.#put(key, objects[from]);
                for (let column = 1; column < this.columns.length; column++)
                {
                    table.set(row, column, /** @type {any} */ (old).get(from, column));
                }
            }
        }
        this.#give(old);
    }

    /** @param {import('./slot-rows.js').Table | null} table */
    #give(table){
        if (table)
        {
            this.run?.give(table.memory.at ?? 0);
        }
    }

    /** @param {number} key  @returns {any} the object its record had */
    remove(key){
        const { objects } = this;
        const last = this.rows - 1;
        let gap = this.find(key);
        if (gap < 0)
        {
            return undefined;
        }
        const object = objects[gap];
        // A record past the gap that could not lie at its own place moves
        // into it, or a look for it would stop at the gap.
        for (let row = gap + 1 & last; ; row = row + 1 & last)
        {
            const here = this.get(row, KEY);
            if (here === KEY_FREE)
            {
                break;
            }
            if ((row - this.#home(here) & last) >= (row - gap & last))
            {
                for (let column = 0; column < this.columns.length; column++)
                {
                    this.set(gap, column, this.get(row, column));
                }
                objects[gap] = objects[row];
                gap = row;
            }
        }
        this.set(gap, KEY, KEY_FREE);
        objects[gap] = undefined;
        this.size--;
        return object;
    }

    /** Each record's row, in no order; `each` changes nothing. @param {(row: number) => void} each */
    forEach(each){
        for (let row = 0; this.size > 0 && row < this.rows; row++)
        {
            if (this.get(row, KEY) !== KEY_FREE)
            {
                each(row);
            }
        }
    }

    /** Nothing kept, and the table back with the run. */
    dispose(){
        this.#give(this.#table);
        this.#table = null;
        this.objects = [];
        this.size = 0;
    }
}
