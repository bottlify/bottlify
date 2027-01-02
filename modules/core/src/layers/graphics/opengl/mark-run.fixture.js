/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The walk over a run of OpenGL's ring before it is played, in JavaScript: the reference of the
 * core's one pass (`play_ring`, ring_words.rs), and what a context in JavaScript is given to stand
 * for the core in a test (`markRun`).
 */

import { lastingSpanWords } from '../internal/span-words.js';
import { commandWord, placedRecords } from '../d3d8/commands.js';
import { COMMAND } from '../seam/block.js';
import { GL_COMMANDS, KEPT_RECORD_WORDS, RING_WALK } from './commands.js';
import { GL } from './constants.js';
import { indicesAsTheyLie } from './gpu-layout.js';
import { RING_HANDED, RING_KEPT, indexKind } from './kept-ranges.js';

const HEADER = COMMAND.ARGS >>> 2;
const WALKED = lastingSpanWords();
const PLACED = { words: new Int32Array(0), at: 0 };
/** What may be written into of what is bound: a run not looked at writes into all. */
const ALL = 3;

/**
 * @param {import('../internal/guest-span.js').ByteSource} records  whole records
 * @param {number} since @param {import('./kept-ranges.js').Keep | null | undefined} keep
 * @param {import('../internal/guest-span.js').RunMarks} marks  filled
 * @param {{ kept: number, handed: number, written: number }} named  counted into
 * @returns {number}  the kinds the run writes into
 */
export function markRun(records, since, keep, marks, named){
    marks.count = 0;
    if (!keep)
    {
        return ALL;
    }
    /** @type {number[]} */
    const pairs = [];
    let writes = 0;
    const near = placedRecords(records, records.byteLength, PLACED) ? null
        : WALKED.of(/** @type {import('../internal/guest-span.js').GuestSpan} */ (records));
    const all = near ?? PLACED.words;
    const base = near ? 0 : PLACED.at;
    const words = records.byteLength >>> 2;
    for (let at = 0; at < words;)
    {
        const slot = commandWord(all, base + at);
        const length = commandWord(all, base + at + 1) >>> 2;
        if (length === 0 || at + length > words)
        {
            break;
        }
        writes |= RING_WALK[slot] & ALL;
        const entry = GL_COMMANDS.COMMANDS[GL_COMMANDS.commandName(slot)];
        const elements = length < KEPT_RECORD_WORDS ? undefined : entry?.elements;
        if (entry && elements)
        {
            const args = base + at + HEADER;
            const count = commandWord(all, args + elements.count) | 0;
            const type = commandWord(all, args + elements.type) >>> 0;
            const address = commandWord(all, args + elements.indices) >>> 0;
            const bytes = count > 0 ? count * (type === GL.UNSIGNED_INT ? 4 : 2) : 0;
            const how = indicesAsTheyLie(commandWord(all, args) >>> 0, type, address, false,
                false, null) && bytes > 0 && (length - HEADER - entry.args) * 4 >= bytes
                ? keep.stillAt(indexKind(type), address, bytes, since) : null;
            if (how !== null)
            {
                named[how]++;
            }
            if (how === 'kept' || how === 'handed')
            {
                pairs.push(at, how === 'kept' ? RING_KEPT : RING_HANDED);
            }
        }
        at += length;
    }
    marks.words = Uint32Array.from(pairs);
    marks.at = 0;
    marks.count = pairs.length / 2;
    return writes;
}
