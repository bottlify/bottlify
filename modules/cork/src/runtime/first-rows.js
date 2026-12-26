/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * first-rows - a batch of addresses to form regions at first (`first-batch.js`), and what came of
 * each, as rows of words one after another: an object of either was made again by the thread
 * that received it, part by part. An address is two words, the high one 0 as a rule; a list is
 * its count and what is in it, a list that can be absent its count plus one.
 */

import { hexOf } from '../hash.js';
import { KeptList, ListsByLength } from '../kept-list.js';
import { WordPage } from './record-words.js';
import { wordsIn } from './summary-words.js';

/** @typedef {import('./first-batch.js').FirstJob} FirstJob */
/** @typedef {import('./first-batch.js').First} First */

const CHECKED = 1, COPIES = 2, FLOATS = 4, OWN_WINDOWS = 8, AGAIN = 16, WORTH = 32, FALLBACK = 64;
const PRECISION_SHIFT = 8;
/** @type {FirstJob['precision'][]} */
const PRECISIONS = [undefined, 'wide', 'narrow', 'mixed'];

/** What came of a job: a region, or why there is none. */
const NONE = /** @type {const} */ (['', 'covered', 'nothing', 'unformed',
    'room']);

const page = new WordPage();

/** @param {number[] | undefined} list */
function putAddresses(list){
    page.put(list === undefined ? 0 : list.length + 1);
    for (let i = 0; i < (list?.length ?? 0); i++)
    {
        page.putAddress(/** @type {number[]} */ (list)[i]);
    }
}

/** @param {[number, number][] | undefined} bases  by register, or by the switch's address */
function putBases(bases){
    page.put(bases === undefined ? 0 : bases.length + 1);
    for (let i = 0; i < (bases?.length ?? 0); i++)
    {
        page.putAddress(/** @type {[number, number][]} */ (bases)[i][0]);
        page.putAddress(/** @type {[number, number][]} */ (bases)[i][1]);
    }
}

/** @param {[number, number[]][] | undefined} sites */
function putSites(sites){
    page.put(sites === undefined ? 0 : sites.length + 1);
    for (let i = 0; i < (sites?.length ?? 0); i++)
    {
        page.putAddress(/** @type {[number, number[]][]} */ (sites)[i][0]);
        putAddresses(/** @type {[number, number[]][]} */ (sites)[i][1]);
    }
}

/** The words of a run of rows, read from the first on. */
class RowReader {
    /** @param {Uint32Array} words */
    constructor(words){
        this.words = words;
        this.at = 0;
    }

    take(){
        return this.words[this.at++];
    }

    address(){
        const low = this.words[this.at++];
        const high = this.words[this.at++];
        return high === 0 ? low : low + (high | 0) * 2 ** 32;
    }

    /** @returns {number[] | undefined} */
    addresses(){
        const count = this.take() - 1;
        if (count < 0)
        {
            return undefined;
        }
        const list = new Array(count);
        for (let i = 0; i < count; i++)
        {
            list[i] = this.address();
        }
        return list;
    }

    /** @returns {[number, number][] | undefined} */
    bases(){
        const count = this.take() - 1;
        if (count < 0)
        {
            return undefined;
        }
        /** @type {[number, number][]} */
        const list = new Array(count);
        for (let i = 0; i < count; i++)
        {
            list[i] = [this.address(), this.address()];
        }
        return list;
    }

    /** @returns {[number, number[]][] | undefined} */
    sites(){
        const count = this.take() - 1;
        if (count < 0)
        {
            return undefined;
        }
        /** @type {[number, number[]][]} */
        const list = new Array(count);
        for (let i = 0; i < count; i++)
        {
            list[i] = [this.address(), /** @type {number[]} */ (this.addresses())];
        }
        return list;
    }
}

/** Rows of jobs being written, on the engine's thread: `begin`, a `putJob` each, `endJobs`. */
export function beginJobs(){
    page.next = 0;
}

/**
 * @param {number} entry @param {number} entryTop @param {FirstJob['checked']} checked
 * @param {Pick<FirstJob, 'precision' | 'floats' | 'frameFallback' | 'ownWindows'>} as
 * @param {Pick<FirstJob, 'copies' | 'again' | 'registers'>} one
 * @param {number | undefined} seam
 */
export function putJob(entry, entryTop, checked, as, { copies, again, registers }, seam){
    page.putAddress(entry);
    page.put(entryTop);
    page.put((checked === true ? CHECKED : 0) | (copies === true ? COPIES : 0)
        | (as.floats === true ? FLOATS : 0) | (as.ownWindows === true ? OWN_WINDOWS : 0)
        | (again === undefined ? 0 : AGAIN) | (again?.worth === true ? WORTH : 0)
        | (as.frameFallback === undefined ? 0 : FALLBACK)
        | PRECISIONS.indexOf(as.precision) << PRECISION_SHIFT);
    page.put(as.frameFallback ?? 0);
    if (again !== undefined)
    {
        putSites(again.targets);
        putSites(again.added);
        putAddresses(again.stops);
        putBases(again.bases);
        return;
    }
    // One of an address no list can hold, a stop it is known to need.
    page.put(seam === undefined ? 0 : 1);
    page.putAddress(seam ?? 0);
    page.put(registers?.length ?? 0);
    for (let reg = 0; reg < (registers?.length ?? 0); reg++)
    {
        const value = /** @type {(number | null)[]} */ (registers)[reg];
        page.put(value === null ? 0 : 1);
        page.put(value ?? 0);
    }
}

/** The jobs' words, good until the next are begun. */
export const endJobs = ()=>page.words.subarray(0, page.next);

/** @returns {FirstJob} */
const newJob = ()=>({ entry: 0, entryTop: 0, checked: false, precision: undefined,
    floats: undefined, frameFallback: undefined, ownWindows: undefined, copies: undefined,
    again: undefined, seam: undefined, registers: undefined });
/** The last batch's jobs, the next one's too. @type {FirstJob[]} */
const JOBS = [];
/** Of each, room for its registers. @type {(number | null)[][]} */
const REGISTERS = [];
const JOB_ROWS = new RowReader(new Uint32Array(0));
/** @type {KeptList<FirstJob>} */
const READ = new KeptList();
/** @type {ListsByLength<FirstJob>} */
const LISTS = new ListsByLength();

/** The jobs as the thread that forms them has them, good until the next are read.
 * @param {Uint32Array} words @param {number} count @returns {FirstJob[]} */
export function readJobs(words, count){
    const row = JOB_ROWS;
    row.words = words;
    row.at = 0;
    READ.clear();
    for (let i = 0; i < count; i++)
    {
        READ.push(readJob(row, JOBS[i] ??= newJob(), i));
    }
    return LISTS.of(READ);
}

/** @param {RowReader} row @param {FirstJob} job @param {number} index */
function readJob(row, job, index){
    job.entry = row.address();
    job.entryTop = row.take();
    const flags = row.take(), fallback = row.take();
    job.checked = (flags & CHECKED) !== 0;
    job.precision = PRECISIONS[flags >>> PRECISION_SHIFT];
    job.floats = (flags & FLOATS) !== 0 || undefined;
    job.frameFallback = (flags & FALLBACK) === 0 ? undefined : fallback;
    job.ownWindows = (flags & OWN_WINDOWS) !== 0 || undefined;
    job.copies = job.again = job.seam = job.registers = undefined;
    if ((flags & AGAIN) !== 0)
    {
        job.copies = (flags & COPIES) !== 0;
        job.again = { targets: row.sites(), added: row.sites() ?? [],
            worth: (flags & WORTH) !== 0, stops: row.addresses(), bases: row.bases() };
        return job;
    }
    const known = row.take() !== 0;
    const seam = row.address();
    const registers = row.take();
    job.seam = known ? seam : undefined;
    if (registers > 0)
    {
        const room = job.registers = REGISTERS[index] ??= [];
        room.length = registers;
        for (let reg = 0; reg < registers; reg++)
        {
            const small = row.take() !== 0;
            const value = row.take();
            room[reg] = small ? value : null;
        }
    }
    return job;
}

/** @param {import('./first-batch.js').Missed | undefined} missed @param {string[]} text */
function putMissed(missed, text){
    page.put(missed?.length ?? 0);
    for (let i = 0; i < (missed?.length ?? 0); i++)
    {
        const one = /** @type {import('./first-batch.js').Missed} */ (missed)[i];
        page.putAddress(one[0]);
        putAddresses(one[1]);
        page.put(text.push(one[2]) - 1);
    }
}

/** @param {[string, number][]} refused  by opcode, how often @param {string[]} text */
function putRefused(refused, text){
    page.put(refused.length);
    for (let i = 0; i < refused.length; i++)
    {
        page.put(text.push(refused[i][0]) - 1);
        page.put(refused[i][1]);
    }
}

/**
 * What came of a batch, for the engine's thread: good until the next is written.
 *
 * @param {First[]} firsts @returns {FirstRows}
 */
export function writeFirsts(firsts){
    page.next = 0;
    if (ROWS.text.length > 0)
    {
        ROWS.text = [];
    }
    const { text } = ROWS;
    for (let i = 0; i < firsts.length; i++)
    {
        const first = firsts[i];
        page.putAddress(first.entry);
        page.put(first.entryTop);
        page.put('none' in first ? NONE.indexOf(first.none) : 0);
        putMissed(first.missed, text);
        if ('none' in first)
        {
            continue;
        }
        page.put(first.high);
        page.put(first.low);
        page.put(first.x87 ? 1 : 0);
        putAddresses(first.stops);
        putBases(first.bases);
        putRefused(first.refused, text);
        const length = wordsIn(first.summary);
        page.put(length);
        page.copy(first.summary, 0, length);
    }
    ROWS.words = page.words;
    ROWS.length = page.next;
    ROWS.count = firsts.length;
    return ROWS;
}

/** @typedef {import('./batch-rows.js').BatchRows} FirstRows */
/** The last batch's. @type {FirstRows} */
const ROWS = { words: page.words, text: [], count: 0, length: 0 };

/** What came of a batch, a row at a time: `next` reads one, whose parts stand till the next. */
export class FirstReader {
    constructor(){
        this.row = new RowReader(NO_WORDS);
        /** @type {string[]} */
        this.text = NO_TEXT;
        this.entry = 0;
        this.entryTop = 0;
        /** Why there is no region, '' where there is one. @type {typeof NONE[number]} */
        this.none = '';
        /** @type {import('./first-batch.js').Missed} */
        this.missed = NO_MISSED;
        this.hash = '';
        this.x87 = false;
        /** @type {number[] | undefined} */
        this.stops = undefined;
        /** @type {[number, number][] | undefined} */
        this.bases = undefined;
        this.refusedAt = 0;
        /** Words of its own: a region published can keep them. */
        this.summary = NO_WORDS;
    }

    /** From the first of `rows` on. @param {FirstRows} rows */
    begin({ words, text }){
        this.row.words = words;
        this.row.at = 0;
        this.text = text;
    }

    /** Names none of them any more. */
    end(){
        this.row.words = this.summary = NO_WORDS;
        this.text = NO_TEXT;
        this.missed = NO_MISSED;
        this.stops = this.bases = undefined;
    }

    next(){
        const { row, text } = this;
        this.entry = row.address();
        this.entryTop = row.take();
        this.none = NONE[row.take()];
        const missed = row.take();
        this.missed = missed === 0 ? NO_MISSED : new Array(missed);
        for (let i = 0; i < missed; i++)
        {
            this.missed[i] = [row.address(), /** @type {number[]} */ (row.addresses()),
                text[row.take()]];
        }
        if (this.none !== '')
        {
            return;
        }
        this.hash = hexOf(row.take(), row.take());
        this.x87 = row.take() !== 0;
        this.stops = row.addresses();
        this.bases = row.bases();
        this.refusedAt = row.at;
        row.at += 1 + 2 * row.words[row.at];
        const length = row.take();
        this.summary = /** @type {import('./summary.js').RegionSummary} */ (
            row.words.slice(row.at, row.at += length));
    }

    /** Adds what forming the region left out to the run's. @param {Record<string, number>} counted */
    addRefused(counted){
        const { words } = this.row;
        for (let at = this.refusedAt + 1; at < this.refusedAt + 1 + 2 * words[this.refusedAt];
            at += 2)
        {
            const opcode = this.text[words[at]];
            counted[opcode] = (counted[opcode] ?? 0) + words[at + 1];
        }
    }
}

/** @type {import('./first-batch.js').Missed} */
const NO_MISSED = [];
/** @type {string[]} */
const NO_TEXT = [];
const NO_WORDS = /** @type {import('./summary.js').RegionSummary} */ (new Uint32Array(0));
