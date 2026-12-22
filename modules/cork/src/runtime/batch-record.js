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

/**
 * @typedef {Parameters<typeof import('./emit-built.js').relinkBatch>[0]} Request
 * @typedef {import('./emit-built.js').BuiltBatch} Batch
 * @typedef {{name: string, bytes: Uint8Array}} Handed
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
        return this.words && at < this.limit ? this.words[at] : this.tail[at - this.limit];
    }

    /** @param {number} value */
    put(value){
        this.set(this.at++, value);
    }

    take(){
        return this.get(this.at++);
    }

    /** @param {number[] | undefined} list */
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

/** @param {Float64Array | null} words @param {Request} request */
export function writeRequest(words, { jobs, kept, pages, ram, formable }){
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
        const name = kept?.[i];
        row.put(name === undefined ? -1 : text.push(name) - 1);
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
        ram: ram && { ...ram, pages: undefined } };
}

/** @param {Float64Array | null} words @param {ReturnType<typeof writeRequest>} record
 * @param {Request['form']} form @returns {Request} */
export function readRequest(words, { count, end, tail, text, copies, ram }, form){
    const row = new RecordWords(words, tail);
    /** @type {Request['jobs']} */
    const jobs = new Array(count);
    /** @type {Request['kept']} */
    let kept;
    for (let i = 0; i < count; i++)
    {
        row.at = row.get(i);
        const entry = row.take(), entryTop = row.take(), hash = text[row.take()];
        const flags = row.take(), frameFallback = row.take(), name = row.take();
        if (name >= 0)
        {
            (kept ??= new Array(count))[i] = text[name];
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
    return { jobs, kept, form, formable, ram: ram && { ...ram, pages: numbers ?? [] },
        pages: ram ? undefined : copies.map(bytes=>[row.take(), bytes]) };
}

/** @param {Float64Array | null} words @param {Batch} batch @param {Handed[]} handed */
export function writeAnswer(words, batch, handed){
    const row = new RecordWords(words);
    const count = batch.results.length;
    // Each result has three strings, including a failure. Diagnostics follow
    // them and the kept names stay at the end for readAnswer.
    /** @type {string[]} */
    const text = new Array(3 * count);
    row.at = count;
    for (let i = 0; i < count; i++)
    {
        row.set(i, row.at);
        const result = batch.results[i];
        const at = i * 3;
        text[at] = batch.keptAs[i];
        text[at + 1] = batch.keptHow[i];
        row.put(at);
        if (!result.ok)
        {
            text[at + 2] = result.message;
            row.put(-at - 3);
            continue;
        }
        const r = result.region;
        text[at + 2] = r.exportName;
        row.put(at + 2);
        row.put(r.entryTop);
        row.put(r.instructions);
        row.put(r.x87RelaxedReads);
        row.pairs(r.labels);
        row.numbers(r.cut);
        row.numbers(r.closed);
        row.pairs(r.unsupported, text);
        row.pairs(r.refusals, text);
        row.pairs(r.relaxedReads, text);
        if (r.privateLabels)
        {
            row.pairs(r.privateLabels);
        }
    }
    /** @type {Uint8Array[]} */
    const bodies = new Array(handed.length);
    for (let i = 0; i < handed.length; i++)
    {
        text.push(handed[i].name);
        bodies[i] = handed[i].bytes;
    }
    const { module, packed, framed, digest, emitMs, encodeMs } = batch;
    return { module, packed, framed, digest, emitMs, encodeMs, count, text, tail: row.tail, bodies,
        end: row.at };
}

/** @param {Float64Array | null} words @param {ReturnType<typeof writeAnswer>} record
 * @returns {{batch: Batch, kept: Handed[]}} */
export function readAnswer(words, { count, end, text, tail, bodies, module, packed, framed, digest,
    emitMs, encodeMs })
{
    const row = new RecordWords(words, tail);
    /** @type {Batch['results']} */
    const results = new Array(count);
    const keptAs = new Array(count), keptHow = new Array(count);
    for (let i = 0; i < count; i++)
    {
        row.at = row.get(i);
        const at = row.take(), name = row.take();
        const limit = i + 1 < count ? row.get(i + 1) : end;
        keptAs[i] = text[at];
        keptHow[i] = text[at + 1];
        results[i] = name < 0 ? { ok: false, message: text[-name - 1] }
            : { ok: true, region: { exportName: text[name], entryTop: row.take(),
                instructions: row.take(), x87RelaxedReads: row.take(),
                labels: row.readPairs() ?? empty,
                cut: row.readNumbers() ?? empty, closed: row.readNumbers() ?? empty,
                unsupported: row.readPairs(text) ?? empty,
                refusals: row.readPairs(text) ?? empty,
                relaxedReads: row.readPairs(text) ?? empty,
                ...row.at < limit ? { privateLabels: row.readPairs() } : {} } };
    }
    const kept = bodies.map((bytes, i)=>({ name: text[text.length - bodies.length + i], bytes }));
    return { batch: { results, keptAs, keptHow, module, packed, framed, digest,
        emitMs, encodeMs }, kept };
}

/**
 * The buffers an answer hands over, each once: a batch's record lies in its
 * module's buffer (`packRegion` in place), and a buffer named twice makes
 * `postMessage` throw - the answer never went.
 *
 * @param {{ module: Uint8Array, packed?: Uint8Array, framed?: Uint8Array }} batch
 * @param {{ bytes: Uint8Array }[]} handed
 * @returns {ArrayBuffer[]}
 */
export function transferOf(batch, handed){
    const { module, packed = module, framed = module } = batch;
    const buffers = new Set([module.buffer, packed.buffer, framed.buffer,
        ...handed.map(({ bytes })=>bytes.buffer)]);
    return [...buffers].filter(buffer=>buffer instanceof ArrayBuffer);
}
