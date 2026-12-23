/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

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
    /**
     * @param {Run | undefined} run
     * @param {string[]} columns  after the key's, from column 1
     * @param {number} [rows]  the fewest the table has, a power of two
     */
    constructor(run, columns, rows = 16){
        this.run = run;
        this.columns = ['key', ...columns];
        this.fewest = rows;
        this.size = 0;
        /** @type {any[]} */
        this.objects = [];
        this.shift = 0;
        this.table = this.#empty(rows);
    }

    /** An empty table, for the one here. @param {number} rows */
    #empty(rows){
        const table = localTable(this.run, { columns: this.columns, rows });
        this.shift = Math.clz32(rows) + 1;
        this.objects = new Array(rows).fill(undefined);
        return table;
    }

    /** @param {number} key */
    #home(key){
        return Math.imul(key, SPREAD) >>> this.shift;
    }

    /** @param {number} row @param {number} column */
    get(row, column){
        return this.table.get(row, column);
    }

    /** @param {number} row @param {number} column @param {number} value */
    set(row, column, value){
        this.table.set(row, column, value);
    }

    /** The row of a key's record, or -1. @param {number} key */
    find(key){
        const { table } = this;
        for (let row = this.#home(key); ; row = row + 1 & table.rows - 1)
        {
            const here = table.get(row, KEY);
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

    /**
     * A row for a key no record has; its other columns are the caller's to
     * set. Where there is no room it throws and nothing has changed.
     *
     * @param {number} key @param {any} [object]
     */
    add(key, object){
        const { rows } = this.table;
        if (this.size + 1 > rows * 3 / 4)
        {
            this.#resize(rows * 2);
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
        const { table } = this;
        let row = this.#home(key);
        while (table.get(row, KEY) !== KEY_FREE)
        {
            row = row + 1 & table.rows - 1;
        }
        table.set(row, KEY, key);
        this.objects[row] = object;
        return row;
    }

    /** @param {number} rows */
    #resize(rows){
        const { table: old, objects } = this;
        this.table = this.#empty(rows);
        for (let from = 0; from < old.rows; from++)
        {
            const key = old.get(from, KEY);
            if (key !== KEY_FREE)
            {
                const row = this.#put(key, objects[from]);
                for (let column = 1; column < this.columns.length; column++)
                {
                    this.table.set(row, column, old.get(from, column));
                }
            }
        }
        this.run?.give(old.memory.at ?? 0);
    }

    /** @param {number} key  @returns {any} the object its record had */
    remove(key){
        const { table, objects } = this;
        const last = table.rows - 1;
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
            const here = table.get(row, KEY);
            if (here === KEY_FREE)
            {
                break;
            }
            if ((row - this.#home(here) & last) >= (row - gap & last))
            {
                for (let column = 0; column < this.columns.length; column++)
                {
                    table.set(gap, column, table.get(row, column));
                }
                objects[gap] = objects[row];
                gap = row;
            }
        }
        table.set(gap, KEY, KEY_FREE);
        objects[gap] = undefined;
        this.size--;
        return object;
    }

    /** Each record's row, in no order; `each` changes nothing. @param {(row: number) => void} each */
    forEach(each){
        for (let row = 0; row < this.table.rows; row++)
        {
            if (this.table.get(row, KEY) !== KEY_FREE)
            {
                each(row);
            }
        }
    }

    /** The table goes back to the run; nothing is asked of it after. */
    dispose(){
        if (this.objects.length > 0)
        {
            this.objects = [];
            this.size = 0;
            this.run?.give(this.table.memory.at ?? 0);
        }
    }
}
