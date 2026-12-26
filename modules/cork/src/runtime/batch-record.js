/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * batch-record - a batch asked of a translator, and its answer, as numbers in the workspace both
 * threads hold: the message is the batch's number, and more only where something is no number
 * (`Beside`). A batch of three regions made nine kilobytes of objects on the two threads for
 * its messages alone.
 *
 * One batch owns the workspace. Its request is read before the first table is taken, its answer
 * written after the last closes and read before publication can dispatch again.
 */

import { bufferReaching } from '@bottlify/cellar';
import { atWorkspaceEnd } from '../emit/workspace.js';
import { hexOf, hexWord } from '../hash.js';
import { whole } from '../whole.js';
import { bufferNow } from './buffer-now.js';
import { digestHigh, digestLow, digestText } from './cache.js';
import { SIDES } from './emitters.js';
import { exportNameOf, exportNumber } from './record-words.js';
import { KeptView, bytesAt } from './kept-view.js';
import { KeptList, ListsByLength } from '../kept-list.js';

/**
 * @typedef {Parameters<typeof import('./emit-built.js').relinkBatch>[0]} Request
 * @typedef {import('./emit-jobs.js').BuiltBatch} Batch
 * @typedef {{memory: WebAssembly.Memory, at: number, bytes: number}} Workspace
 * @typedef {import('./state.js').FirstAsk['request']} First
 */
/**
 * A batch as the engine's thread asks it. `ownRam`, `ownAround`: whether the program's pages, and
 * the runtime's marks, lie in the run's memory, which the translator holds; told by the memory,
 * whose buffer is another once it grows. `room`: ranges of it lent; `ahead`: exports to compile
 * once it is made; `storeVersion` where its store keeps what is packed, `frames` framed too.
 * @typedef {{ id: number, relink: Request, options?: { checkReads?: boolean, flat?: boolean,
 *     looseStacks?: boolean }, first?: First, room?: Uint8Array[] | null, keeps?: boolean,
 *     ahead?: string[], storeVersion?: number, frames?: boolean,
 *     ownRam?: boolean, ownAround?: boolean }} Asked
 */
/**
 * What a translator answers past its batch.
 * @typedef {{ id: number, batch: Batch, large?: string[],
 *     firstCalls?: import('./compiled-ahead.js').FirstCalls, busyMs?: number, packMs?: number,
 *     formed?: { rows: import('./first-rows.js').FirstRows,
 *         stops: import('./first-batch.js').Formed['stops'] },
 *     emitters?: import('./emitters.js').EmittersTold,
 *     made?: { needed: number, own: number, short: boolean } }} Answer
 */
/** What a message has where its number does not say all: the numbers past the workspace, texts,
 * bytes and memories of their own. @typedef {{ batch: number } & Record<string, any>} Beside */
/** @typedef {number | Beside} Sent */

/** The words of a workspace, one for each thread that holds it. Without shared memory a message
 * carries all its numbers. @param {Workspace | null} space */
export const batchWords = space=>new RecordWords(space && typeof SharedArrayBuffer === 'function'
    && space.memory.buffer instanceof SharedArrayBuffer
    ? new Float64Array(bufferReaching(space.memory, space.at + space.bytes),
        space.at, space.bytes / 8) : null);

/**
 * Full numbers keep signed sentinels and high addresses. Past the workspace,
 * or without shared memory, the same offsets continue in a flat message tail.
 */
export class RecordWords {
    /** @type {number[]} */
    tail = [];
    at = 0;

    /** @param {Float64Array | null} words */
    constructor(words){
        this.words = words;
        this.limit = words?.length ?? 0;
        /** The same words, two in each. */
        this.halves = words && new Uint32Array(words.buffer, words.byteOffset, 2 * words.length);
    }

    /** From the first word on. @param {number[]} [tail]  the message's, read; written, one a
     *     message may keep */
    begin(tail = undefined){
        this.at = 0;
        if (tail !== undefined || this.tail.length > 0)
        {
            this.tail = tail ?? [];
        }
    }

    /** The place of so many 32-bit words from here on, which are passed; null past the workspace.
     * @param {number} length */
    words32(length){
        const { at, halves } = this;
        const next = at + Math.ceil(length / 2);
        if (halves === null || next > this.limit)
        {
            return null;
        }
        this.at = next;
        return halves.subarray(2 * at, 2 * at + length);
    }

    /** The next so many 32-bit words, of their own; null past the workspace.
     * @param {number} length */
    copy32(length){
        const { at, halves } = this;
        const next = at + Math.ceil(length / 2);
        if (halves === null || next > this.limit)
        {
            return null;
        }
        this.at = next;
        return halves.slice(2 * at, 2 * at + length);
    }

    /** Writes a run of 32-bit words, two in each of the workspace's; false where it is not that
     * long. @param {Uint32Array} words @param {number} length */
    putHalves(words, length){
        const { at, halves } = this;
        const next = at + Math.ceil(length / 2);
        if (halves === null || next > this.limit)
        {
            return false;
        }
        this.at = next;
        for (let i = 0; i < length; i++)
        {
            halves[2 * at + i] = words[i];
        }
        return true;
    }

    /** The next so many numbers. @param {number} count @param {number[]} [list]  as long
     * @returns {number[]} */
    list(count, list = new Array(count)){
        for (let i = 0; i < count; i++)
        {
            list[i] = this.take();
        }
        return list;
    }

    /** Reads a list into one that is kept; false, and it empty, for none.
     * @param {number[]} kept */
    into(kept){
        const count = this.take();
        if (kept.length !== Math.max(0, count))
        {
            kept.length = Math.max(0, count);
        }
        for (let i = 0; i < count; i++)
        {
            kept[i] = this.take();
        }
        return count >= 0;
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

    /** @param {ListsByLength<number>} [lists]  to read it into one of */
    readNumbers(lists = undefined){
        const count = this.take();
        if (count < 0)
        {
            return undefined;
        }
        return count === 0 ? empty : this.list(count, lists?.sized(count));
    }

    /** @param {[number, number][] | undefined} pairs */
    pairs(pairs){
        this.put(pairs?.length ?? -1);
        for (let i = 0; i < (pairs?.length ?? 0); i++)
        {
            const pair = /** @type {[number, number][]} */ (pairs)[i];
            this.put(pair[0]);
            this.put(pair[1]);
        }
    }

    /** @returns {[number, number][] | undefined} */
    readPairs(){
        const count = this.take();
        if (count <= 0)
        {
            return count < 0 ? undefined : empty;
        }
        const pairs = new Array(count);
        for (let i = 0; i < count; i++)
        {
            pairs[i] = [this.take(), this.take()];
        }
        return pairs;
    }
}

/** Empty lists are read only at both ends. @type {never[]} */
const empty = [];
Object.freeze(empty);

/** @type {Request['jobs'][number]['precision'][]} */
const precisions = [undefined, 'wide', 'narrow', 'mixed'];
/** What a request says in its first word. */
const CHECK_READS = 1, FLAT = 2, LOOSE = 4, KEEPS = 8, FRAMES = 16, FIRST = 32, RAM = 64,
    ROOM = 128, FROM = 256;
/** What stands for a list or a number that is not there. */
const NONE = -1;

/** The number of a message, whatever it has beside. @param {Sent} sent */
export const batchOf = sent=>(typeof sent === 'number' ? sent : sent.batch);
/** Whether a message is a batch or its answer. @param {any} data */
export const isBatch = data=>typeof data === 'number' || typeof data?.batch === 'number';

/** Exports of regions, by their numbers. @param {RecordWords} row
 * @param {string[] | undefined} names */
function putExports(row, names){
    row.put(names?.length ?? 0);
    for (let i = 0; i < (names?.length ?? 0); i++)
    {
        row.put(exportNumber(/** @type {string[]} */ (names)[i]));
    }
}

/** @param {RecordWords} row @returns {string[]} */
function takeExports(row){
    const count = row.take();
    if (count === 0)
    {
        return empty;
    }
    const names = new Array(count);
    for (let i = 0; i < count; i++)
    {
        names[i] = exportNameOf(row.take());
    }
    return names;
}

/** @param {RecordWords} row @param {import('./emit-jobs.js').RelinkPages} ram */
function putRam(row, { tables, mmu, pageFlags, entryBytes, ramBase, codeBase }){
    row.put(tables);
    row.put(mmu ?? NONE);
    row.put(pageFlags ?? NONE);
    row.put(entryBytes ?? NONE);
    row.put(ramBase);
    row.put(codeBase);
}

/** A number that may not be there. @param {RecordWords} row */
function takeSome(row){
    const value = row.take();
    return value === NONE ? undefined : value;
}

/** @param {RecordWords} row @param {any} into */
function takeRam(row, into){
    into.tables = row.take();
    into.mmu = takeSome(row);
    into.pageFlags = takeSome(row);
    into.entryBytes = takeSome(row);
    into.ramBase = row.take();
    into.codeBase = row.take();
}

/** @param {RecordWords} row @param {Request['jobs'][number]} job */
function putJob(row, job){
    row.put(job.entry);
    row.put(job.entryTop);
    row.put(hexWord(job.hash, 0) >>> 0);
    row.put(hexWord(job.hash, 8) >>> 0);
    row.put((job.checked ? 1 : 0) | (job.copies ? 2 : 0) | (job.floats ? 4 : 0)
        | (job.ownWindows ? 8 : 0) | precisions.indexOf(job.precision) << 4);
    row.put(job.frameFallback ?? 0);
    row.numbers(job.formable);
    row.numbers(job.stops);
    row.pairs(job.bases);
    row.put(job.targets?.length ?? NONE);
    for (let i = 0; i < (job.targets?.length ?? 0); i++)
    {
        const site = /** @type {[number, number[]][]} */ (job.targets)[i];
        row.put(site[0]);
        row.numbers(site[1]);
    }
}

/** A job read, with room for its lists. @typedef {Request['jobs'][number] & { high: number,
 *     low: number, room: { formable: ListsByLength<number>, stops: ListsByLength<number> }
 *     }} JobHere */
/** @returns {JobHere} */
const newJob = ()=>({ entry: 0, entryTop: 0, high: 0, low: 0,
    get hash(){ return hexOf(this.high, this.low); }, checked: false, copies: false, floats: false,
    ownWindows: false, precision: undefined, frameFallback: 0, formable: undefined,
    stops: undefined, bases: undefined, targets: undefined,
    room: { formable: new ListsByLength(), stops: new ListsByLength() } });

/** @param {RecordWords} row @param {JobHere} job @returns {JobHere} */
function takeJob(row, job){
    job.entry = row.take();
    job.entryTop = row.take();
    job.high = row.take() | 0;
    job.low = row.take() | 0;
    const flags = row.take();
    job.checked = (flags & 1) !== 0;
    job.copies = (flags & 2) !== 0;
    job.floats = (flags & 4) !== 0;
    job.ownWindows = (flags & 8) !== 0;
    job.precision = precisions[flags >> 4];
    job.frameFallback = row.take();
    job.formable = row.readNumbers(job.room.formable);
    job.stops = row.readNumbers(job.room.stops);
    job.bases = row.readPairs();
    job.targets = undefined;
    const sites = row.take();
    if (sites >= 0)
    {
        const targets = job.targets = new Array(sites);
        for (let i = 0; i < sites; i++)
        {
            targets[i] = [row.take(), row.readNumbers()];
        }
    }
    return job;
}

/** @param {RecordWords} row @param {First} first */
function putFirst(row, { jobs, count, ram, around }){
    const { held, seen, stacks, stubs, claimed, fresh, switchOnce, most } = around;
    row.put(count);
    row.numbers(jobs);
    putRam(row, ram);
    row.put(switchOnce ? 1 : 0);
    row.put(most);
    row.put((fresh.checked ? 1 : 0) | (fresh.floats ? 2 : 0) | (fresh.ownWindows ? 4 : 0)
        | precisions.indexOf(fresh.precision) << 3);
    row.put(fresh.frameFallback ?? NONE);
    row.numbers(stubs);
    row.put(seen === null ? NONE : seen.at);
    row.put(seen === null ? 0 : seen.mask);
    row.put(stacks !== null && 'at' in stacks ? stacks.at : NONE);
    row.numbers(stacks !== null && 'runs' in stacks ? stacks.runs : undefined);
    row.put(claimed === null ? NONE : claimed.at);
    if (claimed !== null)
    {
        row.put(claimed.length);
        row.put(claimed.ticket);
        row.numbers(claimed.before);
    }
    row.put(held === null ? NONE : held.keyMask);
    if (held !== null)
    {
        row.numbers(held.keys);
        row.numbers(held.rows);
        row.numbers(held.facts);
    }
}

/**
 * What a translator was asked to form, read into the same objects batch after batch: a thread
 * forms one at a time.
 */
class FirstHere {
    /** @type {any} */
    ram = { buffer: null, tables: 0, mmu: undefined, pageFlags: undefined, entryBytes: undefined,
        ramBase: 0, codeBase: 0, pages: empty };
    /** @type {any} */
    held = { buffer: null, keyMask: 0, keys: [], rows: [], facts: [] };
    /** @type {any} */
    claimed = { buffer: null, at: 0, length: 0, ticket: 0, before: [] };
    seen = { at: 0, mask: 0 };
    stacksAt = { at: 0 };
    /** @type {{ runs: number[] }} */
    stackRuns = { runs: [] };
    /** @type {any} */
    fresh = { checked: false, floats: undefined, ownWindows: undefined, precision: undefined,
        frameFallback: undefined };
    /** @type {any} */
    around = { buffer: null, held: null, switchOnce: false, seen: null, stacks: null, stubs: [],
        claimed: null, fresh: this.fresh, most: 0 };
    jobs = new Uint32Array(256);
    /** @type {First} */
    request = { jobs: this.jobs, count: 0, ram: this.ram, around: this.around };

    /** @param {RecordWords} row @param {ArrayBufferLike} ramBuffer
     * @param {ArrayBufferLike} aroundBuffer @param {ArrayBufferLike} buffer  the run's */
    take(row, ramBuffer, aroundBuffer, buffer){
        const { ram, held, claimed, seen, stacksAt, stackRuns, fresh, around, request } = this;
        request.count = row.take();
        const words = row.take();
        if (words > this.jobs.length)
        {
            this.jobs = new Uint32Array(2 * words);
        }
        for (let i = 0; i < words; i++)
        {
            this.jobs[i] = row.take();
        }
        request.jobs = this.jobs;
        ram.buffer = ramBuffer;
        takeRam(row, ram);
        around.buffer = aroundBuffer;
        around.switchOnce = row.take() === 1;
        around.most = row.take();
        const as = row.take();
        fresh.checked = (as & 1) !== 0;
        fresh.floats = (as & 2) !== 0 || undefined;
        fresh.ownWindows = (as & 4) !== 0 || undefined;
        fresh.precision = precisions[as >> 3];
        fresh.frameFallback = takeSome(row);
        row.into(around.stubs);
        seen.at = row.take();
        seen.mask = row.take();
        around.seen = seen.at === NONE ? null : seen;
        stacksAt.at = row.take();
        const runs = row.into(stackRuns.runs);
        around.stacks = stacksAt.at !== NONE ? stacksAt : runs ? stackRuns : null;
        claimed.at = row.take();
        around.claimed = claimed.at === NONE ? null : claimed;
        if (claimed.at !== NONE)
        {
            claimed.buffer = buffer;
            claimed.length = row.take();
            claimed.ticket = row.take();
            row.into(claimed.before);
        }
        held.keyMask = row.take();
        around.held = held.keyMask === NONE ? null : held;
        if (held.keyMask !== NONE)
        {
            held.buffer = buffer;
            row.into(held.keys);
            row.into(held.rows);
            row.into(held.facts);
        }
        return request;
    }

    /** The memory it was read of, which would live as long as the thread. */
    release(){
        this.ram.buffer = this.held.buffer = this.claimed.buffer = this.around.buffer = null;
    }
}
const FIRST_HERE = new FirstHere();
atWorkspaceEnd(()=>FIRST_HERE.release());

/** A message's rest, made where there is any. */
class Rest {
    /** @type {Beside | null} */
    of = null;

    /** @param {number} id @param {string} name @param {any} value */
    put(id, name, value){
        (this.of ??= { batch: id })[name] = value;
    }

    /** @param {number} id @param {RecordWords} row @returns {Sent} */
    end(id, row){
        row.tail.length > 0 && this.put(id, 'tail', row.tail);
        const sent = this.of ?? id;
        this.of = null;
        return sent;
    }
}
const REST = new Rest();

/** Writes a batch where its translator reads it, and answers the message that says so.
 * @param {RecordWords} row @param {Asked} asked @returns {Sent} */
export function writeRequest(row, asked){
    const { id, relink, options, first, room, keeps, ahead, storeVersion, frames } = asked;
    const { ownRam, ownAround } = asked;
    const { jobs, from, pages, ram, formable } = relink;
    row.begin();
    row.put((options?.checkReads ? CHECK_READS : 0) | (options?.flat ? FLAT : 0)
        | (options?.looseStacks ? LOOSE : 0) | (keeps ? KEEPS : 0) | (frames ? FRAMES : 0)
        | (first === undefined ? 0 : FIRST) | (ram === undefined ? 0 : RAM)
        | (room ? ROOM : 0) | (from === undefined ? 0 : FROM));
    row.put(storeVersion ?? NONE);
    row.put(jobs.length);
    for (let i = 0; i < jobs.length; i++)
    {
        putJob(row, jobs[i]);
    }
    row.numbers(formable);
    if (ram !== undefined)
    {
        putRam(row, ram);
        row.numbers(ram.pages);
        ownRam || REST.put(id, 'ram', ram.buffer);
    }
    if (first !== undefined)
    {
        putFirst(row, first);
        ownRam || REST.put(id, 'ram', first.ram.buffer);
        ownAround || REST.put(id, 'around', first.around.buffer);
    }
    if (room)
    {
        row.put(room.length);
        for (let i = 0; i < room.length; i++)
        {
            row.put(room[i].byteOffset);
            row.put(room[i].length);
        }
    }
    putExports(row, ahead);
    // Names of records, and pages of a memory the translator does not hold.
    from === undefined || REST.put(id, 'from', from);
    pages && REST.put(id, 'pages', pages);
    return REST.end(id, row);
}

/** What a batch asks, read into the same objects batch after batch, as `FirstHere`. */
class RequestHere {
    /** @type {JobHere[]} */
    jobs = [];
    /** @type {KeptList<JobHere>} */
    read = new KeptList();
    /** @type {ListsByLength<JobHere>} */
    lists = new ListsByLength();
    /** Those of its own lists. */
    formable = /** @type {ListsByLength<number>} */ (new ListsByLength());
    pages = /** @type {ListsByLength<number>} */ (new ListsByLength());
    /** @type {any} */
    ram = { buffer: null, tables: 0, mmu: undefined, pageFlags: undefined, entryBytes: undefined,
        ramBase: 0, codeBase: 0, pages: empty };
    /** @type {any} */
    relink = { jobs: empty, form: null, formable: undefined, from: undefined, ram: undefined,
        pages: undefined };
    options = { checkReads: false, flat: false, looseStacks: false };
    /** The ranges lent, by their order: the same few are lent again and again.
     * @type {KeptView<Uint8Array>[]} */
    views = [];
    /** @type {ListsByLength<Uint8Array>} */
    rooms = new ListsByLength();
    /** @type {any} */
    asked = { id: 0, relink: this.relink, options: this.options, first: undefined, room: null,
        keeps: false, ahead: empty, storeVersion: undefined, frames: false };

    /** @param {RecordWords} row @param {number} count */
    takeJobs(row, count){
        const { jobs, read } = this;
        read.clear();
        for (let i = 0; i < count; i++)
        {
            read.push(takeJob(row, jobs[i] ??= newJob()));
        }
        return this.lists.of(read);
    }

    /** @param {RecordWords} row @param {ArrayBufferLike} buffer */
    takeRoom(row, buffer){
        const count = row.take();
        const room = this.rooms.sized(count);
        for (let i = 0; i < count; i++)
        {
            const at = row.take(), length = row.take();
            room[i] = (this.views[i] ??= new KeptView(bytesAt)).of(buffer, at, length);
        }
        return room;
    }

    /** The memory it was read of, which would live as long as the thread. */
    release(){
        this.ram.buffer = null;
        this.rooms = new ListsByLength();
        this.asked.room = null;
    }
}
const REQUEST_HERE = new RequestHere();
atWorkspaceEnd(()=>REQUEST_HERE.release());

/** A batch as it was asked, good until the next is read.
 * @param {RecordWords} row @param {Sent} sent @param {Request['form']} form
 * @param {WebAssembly.Memory} [memory]  the run's @param {number} [pages]  how long it is
 * @returns {Asked & { options: NonNullable<Asked['options']> }} */
export function readRequest(row, sent, form, memory = undefined, pages = undefined){
    const beside = typeof sent === 'number' ? undefined : sent;
    const { asked, relink, options, ram } = REQUEST_HERE;
    row.begin(beside?.tail);
    const flags = row.take();
    asked.storeVersion = takeSome(row);
    relink.jobs = REQUEST_HERE.takeJobs(row, row.take());
    const buffer = memory === undefined ? undefined : bufferNow(memory, pages);
    relink.form = form;
    relink.formable = row.readNumbers(REQUEST_HERE.formable);
    relink.from = beside?.from;
    relink.pages = beside?.pages;
    relink.ram = (flags & RAM) === 0 ? undefined : ram;
    if ((flags & RAM) !== 0)
    {
        ram.buffer = beside?.ram ?? buffer;
        takeRam(row, ram);
        ram.pages = row.readNumbers(REQUEST_HERE.pages);
    }
    asked.first = (flags & FIRST) === 0 ? undefined
        : FIRST_HERE.take(row, beside?.ram ?? buffer, beside?.around ?? buffer,
            /** @type {ArrayBufferLike} */ (buffer));
    asked.room = (flags & ROOM) === 0 ? null
        : REQUEST_HERE.takeRoom(row, /** @type {ArrayBufferLike} */ (buffer));
    asked.ahead = takeExports(row);
    asked.id = batchOf(sent);
    options.checkReads = (flags & CHECK_READS) !== 0;
    options.flat = (flags & FLAT) !== 0;
    options.looseStacks = (flags & LOOSE) !== 0;
    asked.keeps = (flags & KEEPS) !== 0;
    asked.frames = (flags & FRAMES) !== 0;
    return asked;
}

/** Bytes in the run's memory by where they lie; an array of the sender's own goes beside.
 * @param {RecordWords} row @param {number} id @param {string} name
 * @param {Uint8Array | undefined} bytes */
function putBytes(row, id, name, bytes){
    const own = bytes !== undefined && !isShared(bytes.buffer);
    own && REST.put(id, name, bytes);
    row.put(bytes === undefined || own ? NONE : bytes.byteOffset);
    row.put(bytes?.length ?? 0);
}

/** @param {ArrayBufferLike} buffer */
const isShared = buffer=>typeof SharedArrayBuffer === 'function'
    && buffer instanceof SharedArrayBuffer;

/** @param {RecordWords} row @param {Uint8Array | undefined} own
 * @param {WebAssembly.Memory | undefined} memory */
function takeBytes(row, own, memory){
    const at = row.take(), length = row.take();
    return at === NONE ? own : new Uint8Array(bufferReaching(
        /** @type {WebAssembly.Memory} */ (memory), at + length), at, length);
}

/** The numbers an answer says of a batch before its rows. */
const TIMES = 1, FORMED = 2, COUNTS = 4, CALLS = 8, ROOMS = 16, DIGEST = 32;

/**
 * Writes an answer where the engine's thread reads it, and answers the message that says so.
 * @param {RecordWords} row @param {Answer} answer @returns {Sent}
 */
export function writeAnswer(row, answer){
    const { id, batch, large, firstCalls, busyMs, packMs = 0, formed, emitters, made } = answer;
    const { rows, how, module, packed, framed, digest, options, emitMs, encodeMs } = batch;
    row.begin();
    row.put((busyMs === undefined ? 0 : TIMES) | (formed === undefined ? 0 : FORMED)
        | (emitters === undefined ? 0 : COUNTS) | (firstCalls === undefined ? 0 : CALLS)
        | (made === undefined ? 0 : ROOMS) | (digest === undefined ? 0 : DIGEST));
    row.put(emitMs);
    row.put(encodeMs);
    row.put(hexWord(options, 0) >>> 0);
    row.put(hexWord(options, 8) >>> 0);
    putBytes(row, id, 'module', module);
    putBytes(row, id, 'packed', packed);
    putBytes(row, id, 'framed', framed);
    if (digest !== undefined)
    {
        row.put(digestHigh(digest));
        row.put(digestLow(digest));
    }
    if (busyMs !== undefined)
    {
        row.put(busyMs);
        row.put(packMs);
    }
    if (firstCalls !== undefined)
    {
        row.put(firstCalls.functions);
        row.put(firstCalls.bytes);
        row.put(firstCalls.largest);
    }
    if (made !== undefined)
    {
        row.put(made.needed);
        row.put(made.own);
        row.put(made.short ? 1 : 0);
    }
    if (emitters !== undefined)
    {
        for (let i = 0; i < 3 * SIDES.length; i++)
        {
            row.put(emitters.counts[i]);
        }
        emitters.why && REST.put(id, 'why', emitters.why);
        emitters.layers && REST.put(id, 'layers', emitters.layers);
    }
    putExports(row, large);
    row.put(rows.count);
    putWords(row, id, 'rows', rows);
    rows.text.length > 0 && REST.put(id, 'text', rows.text);
    if (formed !== undefined)
    {
        row.put(formed.stops.unrun);
        row.put(formed.stops.held);
        row.put(formed.rows.count);
        putWords(row, id, 'firsts', formed.rows);
        formed.rows.text.length > 0 && REST.put(id, 'said', formed.rows.text);
    }
    how && REST.put(id, 'how', how);
    return REST.end(id, row);
}

/** A run of 32-bit words, two in each of the workspace's; beside where it is not that long.
 * @param {RecordWords} row @param {number} id @param {string} name
 * @param {import('./batch-rows.js').BatchRows} rows */
function putWords(row, id, name, { words: list, length = list.length }){
    row.put(length);
    // Of its own beside: a view is sent with the whole of what it lies in.
    row.putHalves(list, length) || REST.put(id, name, list.slice(0, length));
}

/**
 * The answer a message says is there. Its rows are copied out once: they are published after the
 * workspace has the next batch's request. What came of the regions (`formed`), and all else but
 * the batch and its `made` and `large`, is read before, and is written over by the next answer.
 *
 * @param {RecordWords} row @param {Sent} sent @param {WebAssembly.Memory} [memory]
 * @returns {Answer}
 */
export function readAnswer(row, sent, memory = undefined){
    const beside = typeof sent === 'number' ? undefined : sent;
    row.begin(beside?.tail);
    const has = row.take();
    const emitMs = row.take(), encodeMs = row.take();
    const options = hexOf(row.take(), row.take());
    const module = /** @type {Uint8Array} */ (takeBytes(row, beside?.module, memory));
    const packed = takeBytes(row, beside?.packed, memory);
    const framed = takeBytes(row, beside?.framed, memory);
    const digest = (has & DIGEST) === 0 ? undefined
        : digestText(row.take(), row.take(), module.length);
    const timed = (has & TIMES) !== 0;
    const busyMs = timed ? row.take() : undefined, packMs = timed ? row.take() : undefined;
    if ((has & CALLS) !== 0)
    {
        CALLS_READ.functions = row.take();
        CALLS_READ.bytes = row.take();
        CALLS_READ.largest = row.take();
    }
    const made = (has & ROOMS) === 0 ? undefined
        : { needed: row.take(), own: row.take(), short: row.take() === 1 };
    if ((has & COUNTS) !== 0)
    {
        row.list(COUNTS_READ.counts.length, /** @type {number[]} */ (COUNTS_READ.counts));
        COUNTS_READ.why = beside?.why;
        COUNTS_READ.layers = beside?.layers;
    }
    const large = takeExports(row);
    const count = row.take(), length = row.take();
    const rows = { words: row.copy32(length) ?? beside?.rows,
        text: beside?.text ?? [], count };
    if ((has & FORMED) !== 0)
    {
        const { stops, rows: firsts } = FORMED_READ;
        stops.unrun = row.take();
        stops.held = row.take();
        firsts.count = row.take();
        firsts.words = row.words32(row.take()) ?? beside?.firsts;
        firsts.text = beside?.said ?? empty;
    }
    /** @type {Batch} */
    const batch = { module, packed, framed, digest, options, emitMs, encodeMs,
        rows };
    if (beside?.how)
    {
        batch.how = beside.how;
    }
    const answer = ANSWER_READ;
    answer.id = batchOf(sent);
    answer.batch = batch;
    answer.large = large;
    answer.busyMs = busyMs;
    answer.packMs = packMs;
    answer.made = made;
    answer.firstCalls = (has & CALLS) === 0 ? undefined : CALLS_READ;
    answer.emitters = (has & COUNTS) === 0 ? undefined : COUNTS_READ;
    answer.formed = (has & FORMED) === 0 ? undefined : FORMED_READ;
    return answer;
}
/** The answer read last, as no thread reads two at once. */
const CALLS_READ = { functions: 0, bytes: 0, largest: 0 };
/** @type {NonNullable<Answer['emitters']>} */
const COUNTS_READ = { counts: new Array(3 * SIDES.length).fill(0), why: undefined,
    layers: undefined };
/** @type {any} */
const FORMED_READ = { stops: { unrun: 0, held: 0 }, rows: { count: 0, words: undefined,
    text: empty } };
const ANSWER_READ = /** @type {Answer} */ (/** @type {any} */ ({ id: 0, batch: undefined,
    large: undefined, firstCalls: undefined, busyMs: undefined, packMs: undefined,
    formed: undefined, emitters: undefined, made: undefined }));
/** An answer is taken in: it names its batch no more. */
export const answerRead = ()=>{
    ANSWER_READ.batch = /** @type {any} */ (undefined);
    FORMED_READ.rows.words = undefined;
};

/**
 * The buffers an answer hands over, each once: a batch's record lies in its
 * module's buffer (`packRegion` in place), and a buffer named twice makes
 * `postMessage` throw - the answer never went.
 *
 * @param {{ module: Uint8Array, packed?: Uint8Array, framed?: Uint8Array }} batch
 * @returns {ArrayBuffer[]}
 */
export function transferOf({ module, packed = module, framed = module }){
    if (isShared(module.buffer) && isShared(packed.buffer) && isShared(framed.buffer))
    {
        return empty;
    }
    const buffers = /** @type {Set<any>} */ (new Set([module.buffer, packed.buffer,
        framed.buffer]));
    return [...buffers].filter(buffer=>buffer instanceof ArrayBuffer);
}
