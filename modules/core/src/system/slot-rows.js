/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createTableMemory, openTable, tableBytes } from '@bottlify/cellar';

/** @typedef {import('@bottlify/cellar').Table} Table */
/** @typedef {{ rows: SlotRows, table: Table }} Page */
/** @typedef {Pick<import('@bottlify/cellar').MemoryHandle, 'memory' | 'place' | 'give'>} Run */

/**
 * Local columns in the run's memory. The owner returns the placement at
 * `table.memory.at` when the last row is gone. Standalone callers have no run.
 * @param {Run | undefined} run
 * @param {{ columns: string[], rows: number, slots?: boolean }} shape
 * @param {number} [extra]  Space for fractional columns.
 * @param {number} [at]  its placement, where the caller made it
 */
export function localTable(run, shape, extra = 0, at = run?.place(tableBytes(shape) + extra)){
    try
    {
        return openTable(createTableMemory({ ...shape, local: true, memory: run?.memory, at }));
    }
    catch (e){
        if (at !== undefined)
        {
            run?.give(at);
        }
        throw e;
    }
}

/**
 * Private rows for records owned by one machine thread. An opening of
 * another machine, even in the same run, is never handed these tables.
 * Growing adds a page without relocating a record. Cellar claims and
 * releases individual rows and verifies the generation at release.
 */
export class SlotRows {
    /**
     * @param {Run | undefined} run @param {string[]} columns @param {number} rows
     * @param {number} [fractions]  Host times keep their fractional milliseconds
     *     beside the integer table, in the same placement and under the same lease.
     */
    constructor(run, columns, rows, fractions = 0){
        this.fractions = fractions;
        this.run = run;
        this.shape = { slots: true, local: true, columns, rows };
        /** @type {Page[]} */
        this.pages = [];
        /** @type {Page | undefined} */
        this.available = undefined;
    }

    /** @returns {Page} */
    room(){
        if (this.available && this.available.table.used() < this.shape.rows)
        {
            return this.available;
        }
        for (const page of this.pages)
        {
            if (page.table.used() < this.shape.rows)
            {
                this.available = page;
                return page;
            }
        }
        this.available = this.#add();
        return this.available;
    }

    /**
     * Has room for `least` more records before they are asked for: a record is often the
     * last thing a call makes, and refused there it is refused half way. Not waited for: no
     * room for it is nobody's failure yet, and it is asked for again the next time.
     *
     * @param {number} least  under a page's rows
     */
    ahead(least){
        const { rows } = this.shape;
        if (this.available && this.available.table.used() + least <= rows)
        {
            return;
        }
        let left = 0;
        for (const page of this.pages)
        {
            left += rows - page.table.used();
        }
        if (left < least)
        {
            const at = this.run?.place(tableBytes(this.shape) + this.#extra(), { wait: false });
            if (at !== -1)
            {
                this.#add(at);
            }
        }
    }

    #extra(){
        return 8 * this.fractions * this.shape.rows;
    }

    /** @param {number} [at]  its placement, where it is made already @returns {Page} */
    #add(at){
        const table = localTable(this.run, this.shape, this.#extra(), at);
        const page = { rows: this, table };
        this.pages.push(page);
        return page;
    }

    /** @param {Page} page */
    freed(page){
        // Keep the first page for repeated opens. Give back empty overflow
        // pages even when the process lives much longer than its peak.
        if (page.table.used() === 0 && this.pages[0] !== page)
        {
            const index = this.pages.indexOf(page);
            this.pages[index] = this.pages[this.pages.length - 1];
            this.pages.pop();
            if (this.available === page)
            {
                this.available = undefined;
            }
            this.run?.give(page.table.memory.at ?? 0);
            return;
        }
        this.available = page;
    }

    dispose(){
        if (this.pages.some(page=>page.table.used() !== 0))
        {
            throw new Error('Rows still in use');
        }
        for (const page of this.pages)
        {
            this.run?.give(page.table.memory.at ?? 0);
        }
        this.available = undefined;
        this.pages.length = 0;
    }
}

/**
 * The object carries host references. Numeric fields belong to the lease.
 * Row identity and memory are private so neither enumeration nor posting a
 * record can pass a table to another thread.
 */
export class SlotRecord {
    /** @type {Page | null} */
    #page;
    #lease;
    /** @type {Float64Array | null} */
    #fractions = null;

    /** @param {SlotRows} rows @param {number} type @param {number} owner */
    constructor(rows, type, owner){
        this.#page = rows.room();
        this.#lease = this.#page.table.claim(type, owner);
        if (this.#lease < 0)
        {
            throw new Error('Private slot page filled during claim');
        }
        if (rows.fractions)
        {
            const { table } = this.#page;
            const row = table.slot(this.#lease);
            const at = (table.memory.at ?? 0) + tableBytes(rows.shape) + 8 * rows.fractions * row;
            this.#fractions = rows.run
                ? new Float64Array(table.memory.buffer, at, rows.fractions)
                : new Float64Array(rows.fractions);
        }
    }

    get fractions(){
        if (!this.#page)
        {
            throw new Error('Record already released');
        }
        return this.#fractions;
    }

    /** @param {number} column */
    read(column){
        const page = this.#page;
        if (!page)
        {
            throw new Error('Record already released');
        }
        return page.table.get(this.#lease % page.table.rows, column);
    }

    /** @param {number} column @param {number} value */
    write(column, value){
        const page = this.#page;
        if (!page)
        {
            throw new Error('Record already released');
        }
        page.table.set(this.#lease % page.table.rows, column, value);
    }

    releaseRow(){
        const page = this.#page;
        if (!page)
        {
            return;
        }
        if (!page.table.release(this.#lease))
        {
            throw new Error('Lost slot generation');
        }
        this.#fractions = null;
        this.#page = null;
        page.rows.freed(page);
    }
}

// Each record keeps its identity and the shape the application enumerates.
// The accessors are shared by all records of a layout, never one closure per
// row. Only the binding is hidden from enumeration and structured cloning.
const LEASE = Symbol('row');
const ABSENT = -(2 ** 53);

/** @typedef {'number' | 'boolean' | 'nullable' | 'optional' | string[]} Encoding */

/** @param {Encoding} encoding @param {any} value */
function encoded(encoding, value){
    if (Array.isArray(encoding))
    {
        const index = encoding.indexOf(value);
        if (index < 0)
        {
            throw new RangeError(`Unrecognised state ${value}`);
        }
        return index;
    }
    return value == null && (encoding === 'optional' || encoding === 'nullable')
        ? ABSENT : Number(value ?? 0);
}

/** @param {number} column @param {Encoding} encoding */
const field = (column, encoding)=>({
    enumerable: true,
    /** @this {any} */
    get(){
        const value = this[LEASE].read(column);
        if (encoding === 'number')
        {
            return value;
        }
        if (encoding === 'boolean')
        {
            return !!value;
        }
        if (Array.isArray(encoding))
        {
            return encoding[value];
        }
        return value === ABSENT ? encoding === 'optional' ? undefined : null : value;
    },
    /** @this {any} @param {any} value */
    set(value){
        this[LEASE].write(column, encoded(encoding, value));
    },
});

/**
 * Record layouts for integer fields and flags. The Cellar owner is the
 * record's id. Optional and nullable DWORD fields reserve -2^53 for absence.
 * @param {Record<string, Encoding>} fields
 * @param {string[]} [fractions]  Local double columns in slot order.
 */
export function slotLayout(fields, fractions = []){
    const columns = Object.keys(fields);
    /** @type {PropertyDescriptorMap} */
    const properties = { id: field(1, 'number') };
    for (let i = 0; i < columns.length; i++)
    {
        properties[columns[i]] = field(i + 2, fields[columns[i]]);
    }
    /** @type {Record<string, number>} */
    const index = {};
    for (let i = 0; i < fractions.length; i++)
    {
        index[fractions[i]] = i;
        properties[fractions[i]] = {
            enumerable: true,
            /** @this {any} */
            get(){ return this[LEASE].fractions[i]; },
            /** @this {any} @param {number} value */
            set(value){ this[LEASE].fractions[i] = value; },
        };
    }
    return {
        columns,
        index, fractions: fractions.length,
        /** @param {any} record @returns {Float64Array} */
        numbers: record=>record[LEASE].fractions,
        /** @param {SlotRows} rows @param {any} record */
        bind(rows, record){
            if (record[LEASE])
            {
                return;
            }
            const row = new SlotRecord(rows, 1, record.id);
            try
            {
                for (let i = 0; i < columns.length; i++)
                {
                    const key = columns[i];
                    row.write(i + 2, encoded(fields[key], record[key]));
                }
                if (row.fractions)
                {
                    for (let i = 0; i < fractions.length; i++)
                    {
                        row.fractions[i] = record[fractions[i]];
                    }
                }
                Object.defineProperty(record, LEASE, { value: row });
                Object.defineProperties(record, properties);
            }
            catch (e){
                row.releaseRow();
                throw e;
            }
        },
        /** @param {any} record */
        release: record=>record[LEASE]?.releaseRow(),
    };
}
