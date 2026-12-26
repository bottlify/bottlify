/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One batch owns the workspace. Its request is read before the first table is
 * taken, its answer written after the last closes and read before publication
 * can dispatch again. Each row starts at its indexed offset, lists carry counts.
 */

import { bufferReaching } from '@bottlify/cellar';
import { whole } from '../whole.js';
import { bytesHere, bytesSent, placeHere, placeSent } from './sent-places.js';

/**
 * @typedef {Parameters<typeof import('./emit-built.js').relinkBatch>[0]} Request
 * @typedef {import('./emit-jobs.js').BuiltBatch} Batch
 * @typedef {{memory: WebAssembly.Memory, at: number, bytes: number}} Workspace
 */

/** @param {Workspace | null} space */
export function batchWords(space){
    return space && typeof SharedArrayBuffer === 'function'
        && space.memory.buffer instanceof SharedArrayBuffer
        ? new Float64Array(bufferReaching(space.memory, space.at + space.bytes),
            space.at, space.bytes / 8) : null;
}

/**
 * Full numbers keep signed sentinels and high addresses. Past the workspace,
 * or without shared memory, the same offsets continue in a flat message tail.
 */
class RecordWords {
    /** @param {Float64Array | null} words @param {number[]} [tail] */
    constructor(words, tail = []){
        this.words = words;
        this.limit = words?.length ?? 0;
        this.tail = tail;
        this.at = 0;
    }

    /** @param {number} at @param {number} value */
    set(at, value){
        if (this.words && at < this.limit)
        {
            this.words[at] = value;
        }
        else
        {
            this.tail[at - this.limit] = value;
        }
    }

    /** @param {number} at */
    get(at){
        return whole(this.words && at < this.limit ? this.words[at] : this.tail[at - this.limit]);
    }

    /** @param {number} value */
    put(value){
        this.set(this.at++, value);
    }

    take(){
        return this.get(this.at++);
    }

    /** @param {ArrayLike<number> | undefined} list */
    numbers(list){
        this.put(list?.length ?? -1);
        if (list)
        {
            for (let i = 0; i < list.length; i++)
            {
                this.put(list[i]);
            }
        }
    }

    readNumbers(){
        const count = this.take();
        if (count < 0)
        {
            return undefined;
        }
        if (count === 0)
        {
            return empty;
        }
        const list = new Array(count);
        for (let i = 0; i < count; i++)
        {
            list[i] = this.take();
        }
        return list;
    }

    /** @param {[number, number][] | [string, number][] | undefined} pairs
     * @param {string[]} [text] */
    pairs(pairs, text){
        this.put(pairs?.length ?? -1);
        if (pairs)
        {
            for (let i = 0; i < pairs.length; i++)
            {
                const pair = pairs[i];
                const key = pair[0];
                this.put(typeof key === 'number' ? key
                    : /** @type {string[]} */ (text).push(key) - 1);
                this.put(pair[1]);
            }
        }
    }

    /** @param {string[]} [text] @returns {[any, number][] | undefined} */
    readPairs(text){
        const count = this.take();
        if (count < 0)
        {
            return undefined;
        }
        if (count === 0)
        {
            return empty;
        }
        const pairs = new Array(count);
        for (let i = 0; i < count; i++)
        {
            const key = this.take();
            pairs[i] = [text ? text[key] : key, this.take()];
        }
        return pairs;
    }
}

/** Empty lists are read only at both ends. @type {never[]} */
const empty = [];
Object.freeze(empty);

/** @type {Request['jobs'][number]['precision'][]} */
const precisions = [undefined, 'wide', 'narrow', 'mixed'];

/** @param {Float64Array | null} words @param {Request} request
 * @param {boolean} [ownRam]  the program's pages lie in the run's memory */
export function writeRequest(words, { jobs, from, pages, ram, formable }, ownRam = false){
    const row = new RecordWords(words);
    const text = [];
    row.at = jobs.length;
    for (let i = 0; i < jobs.length; i++)
    {
        const job = jobs[i];
        row.set(i, row.at);
        row.put(job.entry);
        row.put(job.entryTop);
        row.put(text.push(job.hash) - 1);
        row.put((job.checked ? 1 : 0) | (job.copies ? 2 : 0) | (job.floats ? 4 : 0)
            | (job.ownWindows ? 8 : 0) | precisions.indexOf(job.precision) << 4);
        row.put(job.frameFallback ?? 0);
        const at = from?.[i];
        row.put(at === undefined ? -1 : text.push(at.record, at.key, at.module) - 3);
        row.numbers(job.formable);
        row.numbers(job.stops);
        row.pairs(job.bases);
        row.put(job.targets?.length ?? -1);
        if (job.targets)
        {
            for (const [site, targets] of job.targets)
            {
                row.put(site);
                row.numbers(targets);
            }
        }
    }
    const end = row.at;
    row.numbers(formable);
    row.numbers(ram?.pages);
    const copies = [];
    if (pages)
    {
        for (const [page, bytes] of pages)
        {
            row.put(page);
            copies.push(bytes);
        }
    }
    return { count: jobs.length, end, text, tail: row.tail, copies,
        ram: ram && { ...placeSent(ram, ownRam), pages: undefined } };
}

/** @param {Float64Array | null} words @param {ReturnType<typeof writeRequest>} record
 * @param {Request['form']} form @param {WebAssembly.Memory} memory @returns {Request} */
export function readRequest(words, { count, end, tail, text, copies, ram }, form, memory){
    const row = new RecordWords(words, tail);
    /** @type {Request['jobs']} */
    const jobs = new Array(count);
    /** @type {Request['from']} */
    let from;
    for (let i = 0; i < count; i++)
    {
        row.at = row.get(i);
        const entry = row.take(), entryTop = row.take(), hash = text[row.take()];
        const flags = row.take(), frameFallback = row.take();
        const at = row.take();
        if (at >= 0)
        {
            (from ??= new Array(count).fill(undefined))[i] = { record: text[at], key: text[at + 1],
                module: text[at + 2] };
        }
        jobs[i] = { entry, entryTop, hash, checked: !!(flags & 1),
            copies: !!(flags & 2), floats: !!(flags & 4), ownWindows: !!(flags & 8),
            precision: precisions[flags >> 4], frameFallback, formable: row.readNumbers(),
            stops: row.readNumbers(), bases: row.readPairs() };
        const sites = row.take();
        if (sites >= 0)
        {
            const targets = jobs[i].targets = new Array(sites);
            for (let j = 0; j < sites; j++)
            {
                targets[j] = [row.take(), row.readNumbers()];
            }
        }
    }
    row.at = end;
    const formable = row.readNumbers(), numbers = row.readNumbers();
    return { jobs, ...from ? { from } : {}, form, formable,
        ram: ram && { ...placeHere(ram, memory), pages: numbers ?? [] },
        pages: ram ? undefined : copies.map(bytes=>[row.take(), bytes]) };
}

/**
 * An answer as it goes to the engine's thread: its rows' words in the workspace where they fit,
 * else in the message.
 *
 * @param {Float64Array | null} words @param {Batch} batch
 */
export function writeAnswer(words, batch){
    const { rows, how, module, packed, framed, digest, options, emitMs, encodeMs } = batch;
    const there = words !== null && rows.words.length <= 2 * words.length;
    if (there)
    {
        wordsOver(words).set(rows.words);
    }
    return { ...how ? { how } : {}, module: bytesSent(module), packed: bytesSent(packed),
        framed: bytesSent(framed), digest, options, emitMs, encodeMs,
        rows: { ...rows, words: there ? null : rows.words }, length: rows.words.length };
}

/** The workspace's words as an answer's lie there. @param {Float64Array} words */
const wordsOver = words=>new Uint32Array(words.buffer, words.byteOffset, 2 * words.length);

/**
 * The answer, its rows copied out once: they are published after the workspace has the next
 * batch's request.
 *
 * @param {Float64Array | null} words @param {ReturnType<typeof writeAnswer>} record
 * @param {WebAssembly.Memory} memory  the run's
 * @returns {Batch}
 */
export function readAnswer(words, { length, rows, module, packed, framed, ...rest }, memory){
    return { ...rest, module: bytesHere(module, memory), packed: bytesHere(packed, memory),
        framed: bytesHere(framed, memory), rows: { ...rows, words: rows.words
        ?? wordsOver(/** @type {Float64Array} */ (words)).slice(0, length) } };
}

/**
 * The buffers an answer hands over, each once: a batch's record lies in its
 * module's buffer (`packRegion` in place), and a buffer named twice makes
 * `postMessage` throw - the answer never went.
 *
 * @param {{ module: Uint8Array, packed?: Uint8Array, framed?: Uint8Array }} batch
 * @returns {ArrayBuffer[]}
 */
export function transferOf(batch){
    const { module, packed = module, framed = module } = batch;
    const buffers = new Set([module.buffer, packed.buffer, framed.buffer]);
    return [...buffers].filter(buffer=>buffer instanceof ArrayBuffer);
}
