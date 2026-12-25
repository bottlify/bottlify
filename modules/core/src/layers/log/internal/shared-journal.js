/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The journal's storage: records one writer fills and any number of readers
 * on any thread decode, with neither ever waiting for the other.
 *
 * The engine writes a record and moves on. Whoever reads it -- a log worker,
 * the page, a sink on the same thread -- finds it in memory and formats it
 * there, so the thread being measured does no string work for a record nobody
 * reads and never answers a request for its log. When the memory is shared
 * the readers are on other threads; when it is not, they are on this one, and
 * nothing about the contract changes.
 *
 * Two parts, handed over as one object:
 *
 *  - the records, a Cellar journal (`@bottlify/cellar`): one writer, readers by
 *    sequence, the oldest written over and a reader lapped mid-read told so;
 *  - a Cellar dictionary of strings written once each -- templates, categories,
 *    and any name a table wants to refer to by number -- so that a record
 *    carries words (from 1) and the reader looks them up in place.
 *
 * A record is its time, level, argument count, topic and template word, then
 * the template inline when the dictionary had no room for it, then its
 * arguments, each a number or a string.
 *
 * Both parts lie in the run's memory (`run.place`), under its one budget and
 * report; what crosses to a reader is their places.
 */

import { bufferNow } from '../../../system/buffer-now.js';
import { createDictionaryMemory, createJournalMemory as createRecords,
    dictionaryBytes, journalBytes, openDictionary, openJournal } from '@bottlify/cellar';

/** The dictionary's entries for its bytes: a name takes some 32 bytes on average. */
const BYTES_AN_ENTRY = 32;

/** A template the dictionary had no room for travels inline instead. */
export const INLINE_TEMPLATE = 0xffffffff;

const TAG_NUMBER = 0;
const TAG_STRING = 1;

/** Code units a string argument keeps; the rest is cut, which the reader can tell. */
const STRING_UNITS = 1024;
/** Time (8), level, argument count, topic (4), template (4). */
const RECORD_HEADER = 16;

/**
 * What a journal's memory is handed over as: its records and its dictionary,
 * each a place of the run's memory (the dictionary's by the run's memory itself,
 * which a thread opens as far as it reaches).
 *
 * @typedef {{ records: import('@bottlify/cellar').JournalMemory,
 *     dictionary: { memory: WebAssembly.Memory | SharedArrayBuffer, at: number } }}
 *     JournalBuffers
 */

/**
 * @typedef {Object} JournalViews
 * @property {JournalBuffers} buffer  what is handed to a reader
 * @property {import('@bottlify/cellar').Journal} journal
 * @property {ReturnType<typeof openDictionary>} names  the dictionary, opened to read
 * @property {number} records
 * @property {number} ringBytes
 * @property {number} sequenceBase
 */

/**
 * The dictionary's memory as Cellar opens it: the run's memory as this thread sees it now.
 *
 * @param {JournalBuffers['dictionary']} place
 */
const dictionaryMemory = ({ memory, at })=>({ at, buffer: bufferNow(memory) });

/**
 * @typedef {Object} DecodedRecord
 * @property {number} sequence
 * @property {number} time
 * @property {number} level
 * @property {number} topic      Dictionary id of the category.
 * @property {number} template   Dictionary id, or `INLINE_TEMPLATE`.
 * @property {string} inline     The template text when it travelled inline.
 * @property {(number | string)[]} args
 */

/**
 * @param {JournalBuffers} buffer
 * @returns {JournalViews}
 */
export function openJournalMemory(buffer){
    const journal = openJournal(buffer.records);
    return {
        buffer,
        journal,
        names: openDictionary(dictionaryMemory(buffer.dictionary)),
        records: journal.records,
        ringBytes: journal.maxRecord + 8,
        sequenceBase: journal.first(),
    };
}

/**
 * A journal placed in the run's memory. Its maker never gives it back: the
 * journal is the run's (every process of the run writes into the first one's),
 * so its places go with the thread's hold on the run.
 *
 * @param {{ memory: WebAssembly.Memory | SharedArrayBuffer,
 *     place: (bytes: number, options?: { name?: string }) => number }} run
 * @param {Object} [options]
 * @param {number} [options.records]      Records the index remembers.
 * @param {number} [options.bytes]        Bytes of records, a power of two.
 * @param {number} [options.dictionary]   Bytes of the string dictionary.
 * @param {number} [options.sequenceBase]
 *        The sequence the first record gets. A machine rebuilt on a child's
 *        image starts a fresh block, and a reader holding a cursor from the one
 *        it replaced resumes here rather than at zero.
 * @returns {JournalViews}
 */
export function placeJournalMemory(run, options = {}){
    const shape = {
        records: Math.max(1, Math.floor(options.records ?? 4096)),
        bytes: Math.max(4096, options.bytes ?? 1024 * 1024),
        first: (options.sequenceBase ?? 0) >>> 0,
    };
    const records = createRecords({ ...shape, memory: run.memory,
        at: run.place(journalBytes(shape), { name: 'log' }) });
    const bytes = Math.max(256, Math.floor(options.dictionary ?? 512 * 1024));
    const names = { entries: Math.ceil(bytes / BYTES_AN_ENTRY), bytes };
    const at = createDictionaryMemory({ ...names, memory: run.memory,
        at: run.place(dictionaryBytes(names), { name: 'log' }) }).at;
    return openJournalMemory({ records, dictionary: { memory: run.memory, at } });
}

/** @param {number} value @param {number} to */
const align = (value, to)=>Math.ceil(value / to) * to;

/**
 * The single writer of the records: two would race for the journal's head. Its
 * names go into the dictionary under its thread's identity, which any thread may
 * share.
 *
 * @param {JournalViews} views
 * @param {import('@bottlify/cellar').Identity} identity  the writing thread's
 */
export function createJournalWriter(views, identity){
    const { journal } = views;
    const names = openDictionary(dictionaryMemory(views.buffer.dictionary), { identity });
    /** Records too big for the journal, which cannot be written at all. */
    let oversized = 0;

    /**
     * @param {DataView} into
     * @param {number} at
     * @param {string} text
     * @param {number} limit
     * @returns {number} bytes used, a multiple of four
     */
    const packText = (into, at, text, limit)=>{
        const units = Math.min(text.length, limit);
        into.setUint32(at, units, true);
        let cursor = at + 4;
        for (let i = 0; i < units; i++)
        {
            into.setUint16(cursor, text.charCodeAt(i), true);
            cursor += 2;
        }
        return align(4 + units * 2, 4);
    };

    /** @param {string} text @returns {number} the bytes it takes, before it is written */
    const stringBytes = text=>align(4 + Math.min(text.length, STRING_UNITS) * 2, 4);

    const writer = {
        /**
         * The word of a string in the dictionary, added the first time it is
         * seen. For words that recur -- a template, a category, a thread's
         * name -- not for values. A dictionary with no room left refuses
         * (counted there), and the caller sends the text inline instead.
         *
         * @param {string} text
         * @returns {number} the word, from 1, or -1 when refused
         */
        intern(text){
            try
            {
                return names.intern(text);
            }
            catch (e){
                if (e instanceof RangeError)
                {
                    return -1;
                }
                throw e;
            }
        },

        /**
         * @param {number} time
         * @param {number} level
         * @param {number} topic       A dictionary id.
         * @param {string} message     The template.
         * @param {number} argc
         * @param {unknown} a @param {unknown} b @param {unknown} c @param {unknown} d
         * @returns {number} the record's sequence
         */
        write(time, level, topic, message, argc, a, b, c, d){
            const template = writer.intern(message);
            let length = RECORD_HEADER;
            if (template < 0)
            {
                length += stringBytes(message);
            }
            // Sized before it is drafted: a record is whole in the journal.
            // Anything that is not a number travels as the string it prints
            // as, which is what the reader would have made of it anyway.
            const arg0 = argc > 0 ? asValue(a) : 0;
            const arg1 = argc > 1 ? asValue(b) : 0;
            const arg2 = argc > 2 ? asValue(c) : 0;
            const arg3 = argc > 3 ? asValue(d) : 0;
            length += argc > 0 ? valueBytes(arg0) : 0;
            length += argc > 1 ? valueBytes(arg1) : 0;
            length += argc > 2 ? valueBytes(arg2) : 0;
            length += argc > 3 ? valueBytes(arg3) : 0;
            if (length > journal.maxRecord)
            {
                oversized++;
                return -1;
            }
            const view = journal.draft(length);
            view.setFloat64(0, time, true);
            view.setUint8(8, level);
            view.setUint8(9, argc);
            view.setUint16(10, Math.min(topic, 0xffff), true);
            view.setUint32(12, template < 0 ? INLINE_TEMPLATE : template, true);
            let at = RECORD_HEADER;
            if (template < 0)
            {
                at += packText(view, at, message, STRING_UNITS);
            }
            if (argc > 0)
            {
                at += putValue(view, at, arg0);
            }
            if (argc > 1)
            {
                at += putValue(view, at, arg1);
            }
            if (argc > 2)
            {
                at += putValue(view, at, arg2);
            }
            if (argc > 3)
            {
                putValue(view, at, arg3);
            }
            return journal.commit();
        },

        written: ()=>journal.written(),
        oversized: ()=>oversized,
        refused: ()=>names.figures().refused,
    };

    /**
     * @param {DataView} view @param {number} at @param {number | string} value
     * @returns {number} bytes
     */
    function putValue(view, at, value){
        if (typeof value === 'number')
        {
            view.setUint32(at, TAG_NUMBER, true);
            view.setFloat64(at + 4, value, true);
            return 12;
        }
        view.setUint32(at, TAG_STRING, true);
        return 4 + packText(view, at + 4, value, STRING_UNITS);
    }

    /** @param {number | string} value */
    function valueBytes(value){
        return typeof value === 'number' ? 12 : 4 + stringBytes(value);
    }

    return writer;
}

/** @param {unknown} value @returns {number | string} */
function asValue(value){
    return typeof value === 'number' ? value
        : typeof value === 'string' ? value
            : String(value);
}

/**
 * @param {DataView} view @param {number} at @param {number} limit
 * @returns {string | null}  null where the length is past the limit (bytes not a string)
 */
const unpackText = (view, at, limit)=>{
    const units = view.getUint32(at, true);
    if (units > limit)
    {
        return null;
    }
    let text = '';
    let cursor = at + 4;
    for (let i = 0; i < units; i++)
    {
        text += String.fromCharCode(view.getUint16(cursor, true));
        cursor += 2;
    }
    return text;
};

/**
 * A record from the copy the journal hands a reader, whole by then; null
 * where its bytes do not say a record (a string longer than any written).
 *
 * @param {DataView} view @param {number} length
 * @returns {DecodedRecord | null}
 */
function decode(view, length){
    if (length < RECORD_HEADER)
    {
        return null;
    }
    const record = {
        sequence: 0,
        time: view.getFloat64(0, true),
        level: view.getUint8(8),
        topic: view.getUint16(10, true),
        template: view.getUint32(12, true),
        inline: '',
        /** @type {(number | string)[]} */
        args: [],
    };
    const argc = view.getUint8(9);
    let at = RECORD_HEADER;
    if (record.template === INLINE_TEMPLATE)
    {
        const text = unpackText(view, at, STRING_UNITS);
        if (text === null)
        {
            return null;
        }
        record.inline = text;
        at += align(4 + text.length * 2, 4);
    }
    for (let i = 0; i < argc && at + 4 <= length; i++)
    {
        const tag = view.getUint32(at, true);
        if (tag === TAG_NUMBER)
        {
            record.args.push(view.getFloat64(at + 4, true));
            at += 12;
        }
        else
        {
            const text = unpackText(view, at + 4, STRING_UNITS);
            if (text === null)
            {
                return null;
            }
            record.args.push(text);
            at += 4 + align(4 + text.length * 2, 4);
        }
    }
    return record;
}

/**
 * A reader's view of the journal: the dictionary and the records by
 * sequence, both read where they lie. Stateless, so any number of these can
 * read one journal; what each has and has not seen is its caller's cursor.
 *
 * @param {JournalViews} memory
 */
export function createJournalCursor(memory){
    const { journal, names } = memory;

    return {
        /** @param {number} word  a dictionary word; one not published reads as `#word` */
        word: (/** @type {number} */ word)=>names.text(word) ?? `#${word}`,

        /** The sequence this journal starts from; 0 unless it took over from one. */
        base: ()=>journal.first(),

        /** Records ever written; the sequence the next one gets. */
        written: ()=>journal.written(),

        /**
         * Settles once record `sequence` is committed (true), or after `timeoutMs`
         * (false): Cellar's wait on the journal's doorbell, on the event loop.
         *
         * @param {number} sequence @param {number} timeoutMs @returns {Promise<boolean>}
         */
        arrival: (sequence, timeoutMs)=>journal.waitForAsync(sequence, timeoutMs),

        /** The oldest sequence the journal still holds. */
        oldest: ()=>journal.oldest(),

        /**
         * One record by sequence, or null if it has been written over --
         * before this read, or during it.
         *
         * @param {number} sequence
         * @returns {DecodedRecord | null}
         */
        read(sequence){
            const record = journal.read(sequence, decode);
            if (!record)
            {
                return null;
            }
            record.sequence = sequence >>> 0;
            return record;
        },
    };
}
