/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * batch-rows - what a batch's translation gave, a row a job, in one run of words, read by the
 * row's number from the emitter to publishing and the store: no object is made of a region.
 *
 * First two words a row: where its region's words begin (`record-words.js`), 0 for one the
 * emitter failed on; and where what its emitter counted lies, 0 for nothing, or of a failed one
 * its message in `text`. Counted: the status-word reads, then for each kind how many pairs of a
 * text and a count follow.
 */

import { CLOSED, CUT, ENTRY_TOP, EXPORT, HEADER, INSTRUCTIONS, LABELS, PRIVATE, STOPS, WordPage,
    placeOf } from './record-words.js';

/** The kinds a row counts by text, in their order: what the emitter does not translate, why it
 * refused, and by opcode the reads of a flag an instruction before them left undefined. */
export const UNSUPPORTED = 0, REFUSALS = 1, RELAXED_READS = 2;

/** @typedef {{ words: Uint32Array, text: string[], count: number }} BatchRows */

/** @param {BatchRows} rows @param {number} row */
export const rowOk = (rows, row)=>rows.words[2 * row] !== 0;

/** Where a row's region begins in `rows.words`. @param {BatchRows} rows @param {number} row */
export const rowAt = (rows, row)=>rows.words[2 * row];

/** Why a row has no region. @param {BatchRows} rows @param {number} row */
export const rowMessage = (rows, row)=>rows.text[rows.words[2 * row + 1]];

/** A row put in the place of one before it that is not asked for again. @param {BatchRows} rows
 * @param {number} from @param {number} to */
export function moveRow({ words }, from, to){
    words[2 * to] = words[2 * from];
    words[2 * to + 1] = words[2 * from + 1];
}

/** How many rows have a region. @param {BatchRows} rows */
export function okCount(rows){
    let count = 0;
    for (let row = 0; row < rows.count; row++)
    {
        count += rowOk(rows, row) ? 1 : 0;
    }
    return count;
}

/** @param {BatchRows} rows */
export const anyOk = rows=>okCount(rows) > 0;

/** @param {BatchRows} rows */
export const allOk = rows=>okCount(rows) === rows.count;

/** The x87 status-word reads of a row that may see what a module that is not `precise` does not
 * keep. @param {BatchRows} rows @param {number} row */
export const relaxedX87Reads = (rows, row)=>(rows.words[2 * row + 1] === 0 ? 0
    : rows.words[rows.words[2 * row + 1]]);

/** Adds what a row counted of a kind to a map by text. @param {BatchRows} rows
 * @param {number} row @param {number} kind @param {Record<string, number>} counted */
export function addCounted({ words, text }, row, kind, counted){
    let at = words[2 * row + 1];
    if (at === 0)
    {
        return;
    }
    at++;
    for (let before = 0; before < kind; before++)
    {
        at += 1 + 2 * words[at];
    }
    for (let pair = at + 1; pair < at + 1 + 2 * words[at]; pair += 2)
    {
        counted[text[words[pair]]] = (counted[text[words[pair]]] ?? 0) + words[pair + 1];
    }
}

/** Rows being written: one batch at a time, its buffer the next one's. An emitter tells it of a
 * region itself (`Told`, emit/region.js), once `at` says which row that is. */
export class RowWriter {
    page = new WordPage();
    /** @type {string[]} */
    text = [];
    count = 0;
    functionIndex = -1;
    copiesIndex = -1;
    /** The row being told, and where its region's words begin. */
    row = 0;
    region = 0;
    /** The pairs of the kind being counted. */
    pairs = 0;

    /** @param {number} count  its rows */
    begin(count){
        this.page.next = 0;
        this.page.blank(2 * count);
        this.count = count;
        this.text = [];
    }

    /** The words of a region begun: its header. @param {number} row @param {number} entryTop
     * @param {number} instructions */
    #head(row, entryTop, instructions){
        const { page } = this;
        const at = page.blank(HEADER);
        page.words[at + ENTRY_TOP] = entryTop;
        page.words[at + INSTRUCTIONS] = instructions;
        page.words[at + EXPORT] = row + 1;
        return at;
    }

    /** The row an emitter is to tell of. @param {number} row */
    at(row){
        this.row = row;
        return this;
    }

    /** @param {number} functionIndex
     * @param {{ copiesIndex: number, entryTop: number, instructions: number }} by */
    emitted(functionIndex, { copiesIndex, entryTop, instructions }){
        this.functionIndex = functionIndex;
        this.copiesIndex = copiesIndex;
        this.region = this.#head(this.row, entryTop, instructions);
    }

    /** @param {number} start @param {number} label */
    entry(start, label){
        const { page } = this;
        page.words[this.region + LABELS]++;
        page.put(start);
        page.put(label);
    }

    /** @param {number} label */
    cutAt(label){
        this.page.words[this.region + CUT]++;
        this.page.put(label);
    }

    /** @param {number} start */
    closedAt(start){
        this.page.words[this.region + CLOSED]++;
        this.page.put(start);
    }

    /** @param {number} label @param {number} start */
    copied(label, start){
        const { page } = this;
        const at = this.region + PRIVATE;
        page.words[at] = Math.max(page.words[at], 1) + 1;
        page.put(label);
        page.put(start);
    }

    /** @param {number} x87RelaxedReads @param {Map<string, number>} unsupported
     * @param {Map<string, number>} refusals @param {Map<string, number>} relaxedReads */
    counted(x87RelaxedReads, unsupported, refusals, relaxedReads){
        const { page, row } = this;
        page.words[2 * row] = this.region;
        if (x87RelaxedReads === 0
            && unsupported.size + refusals.size + relaxedReads.size === 0)
        {
            return;
        }
        page.words[2 * row + 1] = page.next;
        page.put(x87RelaxedReads);
        this.#pairs(unsupported);
        this.#pairs(refusals);
        this.#pairs(relaxedReads);
    }

    /** @param {Map<string, number>} counted */
    #pairs(counted){
        this.pairs = this.page.blank(1);
        // Not by `for`-`of`, which makes an iterator and a list a pair.
        counted.size > 0 && counted.forEach(this.#pair, this);
    }

    /** @this {RowWriter} @param {number} count @param {string} key */
    #pair(count, key){
        const { page, text } = this;
        page.words[this.pairs]++;
        page.put(text.push(key) - 1);
        page.put(count);
    }

    /** A region taken as its record says it, which was counted as it was emitted.
     * @param {number} row @param {Uint32Array} words  the record's */
    taken(row, words){
        const { page } = this;
        const at = this.#head(row, words[ENTRY_TOP], words[INSTRUCTIONS]);
        for (let list = LABELS; list <= PRIVATE; list++)
        {
            page.words[at + list] = words[list];
        }
        page.copy(words, HEADER, placeOf(words, 0, STOPS));
        page.words[2 * row] = at;
    }

    /** @param {number} row @param {string} message */
    failed(row, message){
        this.page.words[2 * row] = 0;
        this.page.words[2 * row + 1] = this.text.push(message) - 1;
    }

    /** The rows whole, in words of their own. @returns {BatchRows} */
    end(){
        const { page, text, count } = this;
        this.text = [];
        return { words: page.words.slice(0, page.next), text, count };
    }
}
