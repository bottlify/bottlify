/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createTableMemory, openTable, tableBytes } from '@bottlify/cellar';
import { plainRows } from './plain-rows.js';

/** @typedef {import('@bottlify/cellar').Table} Table */
/** Rows together: their cells, which of them are taken, and how many. @typedef {{ rows: SlotRows,
 *     cells: Float64Array, taken: Uint8Array, used: number }} Page */
/** What a record has of its row. @typedef {{ readonly fractions: Float64Array | null,
 *     read: (column: number) => number, write: (column: number, value: number) => void,
 *     releaseRow: () => void }} RowOfRecord */
/** @typedef {Pick<import('@bottlify/cellar').MemoryHandle, 'memory' | 'place' | 'give'>} Run */

/**
 * Columns in the run's memory, one thread's alone unless `shape` says `local: false`.
 * The owner returns the placement at
 * `table.memory.at` when the last row is gone. Standalone callers have no run.
 * @param {Run | undefined} run
 * @param {{ columns: string[], rows: number, slots?: boolean, local?: boolean }} shape
 * @param {number} [extra]  Space for fractional columns.
 * @param {number} [at]  its placement, where the caller made it
 */
export function localTable(run, shape, extra = 0,
    at = run?.place(tableBytes(shape) + extra, { name: 'rows' }))
{
    try
    {
        return openTable(createTableMemory({ local: true, ...shape, memory: run?.memory, at }));
    }
    catch (e){
        if (at !== undefined)
        {
            run?.give(at);
        }
        throw e;
    }
}

/** A row's first columns: what has it, and the owner's id. */
const TYPE = 0;
const OWNER = 1;

/**
 * Private rows for records owned by one machine thread. An opening of another machine, even in the
 * same run, is never handed these. Growing adds a page without relocating a record.
 */
export class SlotRows {
    /**
     * @param {Run | undefined} run @param {string[]} columns @param {number} rows  of a page
     * @param {number} [fractions]  columns past them that keep their fractions (`fractions` of a
     *     record), in the same row
     */
    constructor(run, columns, rows, fractions = 0){
        this.fractions = fractions;
        this.run = run;
        this.rows = rows;
        this.numbers = columns.length + 2;
        this.width = this.numbers + fractions;
        /** @type {Page[]} */
        this.pages = [];
        /** @type {Page | undefined} */
        this.available = undefined;
    }

    /** @returns {Page} */
    room(){
        if (this.available && this.available.used < this.rows)
        {
            return this.available;
        }
        for (const page of this.pages)
        {
            if (page.used < this.rows)
            {
                this.available = page;
                return page;
            }
        }
        const page = { rows: this, cells: plainRows(this.run, this.rows, this.width),
            taken: new Uint8Array(this.rows), used: 0 };
        this.pages.push(page);
        this.available = page;
        return page;
    }

    /** A row for a record. @param {number} type @param {number} owner @returns {RowOfRecord} */
    claim(type, owner){
        return new SlotRecord(this, type, owner);
    }

    /** @param {Page} page */
    freed(page){
        // Keep the first page for repeated opens. Give back empty overflow
        // pages even when the process lives much longer than its peak.
        if (page.used === 0 && this.pages[0] !== page)
        {
            const index = this.pages.indexOf(page);
            this.pages[index] = this.pages[this.pages.length - 1];
            this.pages.pop();
            if (this.available === page)
            {
                this.available = undefined;
            }
            this.run?.give(page.cells.byteOffset);
            return;
        }
        this.available = page;
    }

    dispose(){
        if (this.pages.some(page=>page.used !== 0))
        {
            throw new Error('Rows still in use');
        }
        for (const page of this.pages)
        {
            this.run?.give(page.cells.byteOffset);
        }
        this.available = undefined;
        this.pages.length = 0;
    }
}

/** What a record that gave its row back reads and writes: no cell. */
const GONE = new Float64Array(0);

/**
 * The object carries host references. Numeric fields belong to the row.
 * Row identity and memory are private so neither enumeration nor posting a
 * record can pass a row to another thread.
 */
export class SlotRecord {
    /** @type {Page | null} */
    #page;
    #row;
    /** The page's cells and where the row begins in them. */
    #cells;
    #at;
    /** @type {Float64Array | null} */
    #fractions = null;

    /** @param {SlotRows} rows @param {number} type @param {number} owner */
    constructor(rows, type, owner){
        const page = rows.room();
        this.#page = page;
        this.#row = page.taken.indexOf(0);
        this.#cells = page.cells;
        this.#at = this.#row * rows.width;
        page.taken[this.#row] = 1;
        page.used++;
        this.#cells.fill(0, this.#at, this.#at + rows.width);
        this.#cells[this.#at + TYPE] = type;
        this.#cells[this.#at + OWNER] = owner;
        if (rows.fractions)
        {
            const from = this.#at + rows.numbers;
            this.#fractions = this.#cells.subarray(from, from + rows.fractions); // cold: once.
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
        const value = this.#cells[this.#at + column];
        if (value === undefined)
        {
            throw new Error('Record already released');
        }
        return value;
    }

    /** @param {number} column @param {number} value */
    write(column, value){
        if (this.#page === null)
        {
            throw new Error('Record already released');
        }
        this.#cells[this.#at + column] = value;
    }

    releaseRow(){
        const page = this.#page;
        if (!page)
        {
            return;
        }
        page.taken[this.#row] = 0;
        page.used--;
        this.#fractions = null;
        this.#page = null;
        this.#cells = GONE;
        page.rows.freed(page);
    }
}

// Each record keeps its identity and the shape the application enumerates.
// The accessors are shared by all records of a layout, never one closure per
// row. Only the binding is hidden from enumeration and structured cloning.
const LEASE = Symbol('row');
const ABSENT = -(2 ** 53);

/** @type {readonly string[]} */
const NONE = Object.freeze([]);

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

/**
 * @param {number} column @param {Encoding} encoding
 * @param {((record: any, value: any) => void) | undefined} [told]  of each write, once made
 */
const field = (column, encoding, told)=>({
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
        told?.(this, value);
    },
});

/**
 * Record layouts for integer fields and flags. The Cellar owner is the
 * record's id. Optional and nullable DWORD fields reserve -2^53 for absence.
 * @param {Record<string, Encoding>} fields
 * @param {string[]} [fractions]  Local double columns in slot order.
 * @param {readonly string[]} [absent]  Those of them that may hold nothing, null as it is read.
 * @param {Record<string, (record: any, value: any) => void>} [told]  By field, who is told of
 *     each write to it, whoever writes.
 */
export function slotLayout(fields, fractions = [], told = {}, absent = NONE){
    const columns = Object.keys(fields);
    /** @type {PropertyDescriptorMap} */
    const properties = { id: field(1, 'number') };
    for (let i = 0; i < columns.length; i++)
    {
        properties[columns[i]] = field(i + 2, fields[columns[i]], told[columns[i]]);
    }
    /** @type {Record<string, number>} */
    const index = {};
    for (let i = 0; i < fractions.length; i++)
    {
        index[fractions[i]] = i;
        properties[fractions[i]] = absent.includes(fractions[i]) ? {
            enumerable: true,
            /** @this {any} */
            get(){
                const value = this[LEASE].fractions[i];
                return value === ABSENT ? null : value;
            },
            /** @this {any} @param {number | null | undefined} value */
            set(value){ this[LEASE].fractions[i] = value ?? ABSENT; },
        } : {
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
        /** @param {{ claim: (type: number, owner: number) => RowOfRecord }} rows
         * @param {any} record */
        bind(rows, record){
            if (record[LEASE])
            {
                return;
            }
            const row = rows.claim(1, record.id);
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
                        const value = record[fractions[i]];
                        row.fractions[i] = absent.includes(fractions[i]) ? value ?? ABSENT : value;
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
