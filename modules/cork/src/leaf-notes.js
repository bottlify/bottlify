/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * leaf-notes - what forming learns of callees over bytes that stay as they are for several
 * regions, a batch's or a relink's: each callee's leaf test is made once for all of them.
 *
 * Its answer is kept with what the test read and where it asked `translatable`: a region that
 * takes the answer read and asked the same, so a worker forms it again from the same bytes. All
 * in one column of numbers, emptied for the next batch: a callee's answer is a row of it.
 */

/** A column of numbers that keeps its room when it is emptied. */
export class Numbers {
    values = new Float64Array(64);
    length = 0;

    /** @param {number} value */
    push(value){
        this.reserve(1);
        this.values[this.length++] = value;
    }

    /** @param {number} count  more there is to be room for */
    reserve(count){
        if (this.length + count > this.values.length)
        {
            const { values } = this;
            this.values = new Float64Array(2 * Math.max(values.length, count));
            this.values.set(values);
        }
    }

    /** @param {number} index */
    at(index){
        return this.values[index];
    }

    clear(){
        this.length = 0;
    }
}

/** A row's words: whose it is, why it is no leaf (0: it is one), and from COUNTS on how many
 * blocks, far branches' ends, ends of spans read and addresses asked about follow them. */
const KEY = 0, REASON = 1, COUNTS = 2, HEAD = 6;
/** The reasons, by number less one. @type {string[]} */
const REASONS = [];

export class LeafNotes {
    /** @type {Numbers} */
    rows = new Numbers();
    /** Rows by key, open: where each begins and one, 0 for none. */
    places = new Int32Array(256);
    size = 0;

    /** Emptied, for bytes that may be others. */
    clear(){
        this.size > 0 && this.places.fill(0);
        this.size = 0;
        this.rows.clear();
    }

    /** Where a key's row begins, -1 for none. @param {number} key */
    find(key){
        return this.places[this.placeOf(key)] - 1;
    }

    /** @param {number} key */
    placeOf(key){
        const { places, rows } = this;
        const mask = places.length - 1;
        let at = Math.imul(key % 4294967296 ^ key / 4294967296, 0x9e3779b1) >>> 7 & mask;
        while (places[at] !== 0 && rows.at(places[at] - 1 + KEY) !== key)
        {
            at = at + 1 & mask;
        }
        return at;
    }

    /**
     * Keeps a test's answer: the blocks of a leaf, or why it is none.
     * @param {number} key @param {string | Counted} leaf @param {Counted} far
     * @param {Counted} reads @param {Counted} asked
     */
    keep(key, leaf, far, reads, asked){
        const { rows } = this;
        const at = rows.length;
        const blocks = typeof leaf === 'string' ? 0 : leaf.length;
        rows.reserve(HEAD + blocks + far.length + reads.length + asked.length);
        rows.push(key);
        rows.push(typeof leaf === 'string' ? reasonOf(leaf) : 0);
        rows.push(blocks);
        rows.push(far.length);
        rows.push(reads.length);
        rows.push(asked.length);
        typeof leaf === 'string' || append(rows, leaf);
        append(rows, far);
        append(rows, reads);
        append(rows, asked);
        this.places[this.placeOf(key)] = at + 1;
        if (++this.size * 2 > this.places.length)
        {
            const { places } = this;
            this.places = new Int32Array(2 * places.length);
            for (const place of places)
            {
                if (place !== 0)
                {
                    this.places[this.placeOf(rows.at(place - 1 + KEY))] = place;
                }
            }
        }
    }

    /** Why the callee of a row is no leaf, or null. @param {number} row */
    reasonAt(row){
        const reason = this.rows.at(row + REASON);
        return reason === 0 ? null : REASONS[reason - 1];
    }

    /** Where a row's lists begin, each to where the next does: its blocks' starts, its far
     * branches and their targets, the spans read, the addresses asked about; and its end.
     * @param {number} row @param {0 | 1 | 2 | 3 | 4} list */
    from(row, list){
        let at = row + HEAD;
        for (let k = 0; k < list; k++)
        {
            at += this.rows.at(row + COUNTS + k);
        }
        return at;
    }
}

/** @typedef {{ readonly length: number, at(index: number): number | undefined }} Counted */

/** @param {Numbers} rows @param {Counted} list */
function append(rows, list){
    for (let k = 0; k < list.length; k++)
    {
        rows.push(/** @type {number} */ (list.at(k)));
    }
}

/** @param {string} reason */
function reasonOf(reason){
    const at = REASONS.indexOf(reason);
    return at < 0 ? REASONS.push(reason) : at + 1;
}
