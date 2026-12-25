/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * workspace - a translation's working tables, typed views of one range of the run's
 * memory each translating thread takes, valid inside a scope (`openTables`): forming
 * and emitting leave no JS garbage for what they only work with (a phone's tab dies of
 * the collector's peaks). No buffer of its own: translating with none placed is an
 * error. A translation past its range goes on in a larger one (`grow`), the first
 * given back when the outermost scope closes.
 */

import { bufferReaching } from '@bottlify/cellar';

/** Where a table may start: coarse, so another region's tables fall on places whose views
 * are kept. On 8 bytes they met one so seldom that views were three times the garbage. */
const ALIGN = 128;

/** The views from each place a table may start at to the range's end, met by the place alone:
 * none is made once a thread has been at each. @type {(Int32Array | undefined)[]} */
const openWords = [];
/** @type {(Uint16Array | undefined)[]} */
const openHalves = [];
/** @type {(Uint8Array | undefined)[]} */
const openBytes = [];
/** @type {(Float64Array | undefined)[]} */
const openDoubles = [];

// A view can serve the same span again after its scope closes. Bound the number of headers
// independently of the range size and drop them with it: a batch meets under a thousand spans,
// and a place for four times as many leaves few that push each other out.
const VIEWS = 4096;
/** @type {(Int32Array | undefined)[]} */
const words = new Array(VIEWS);
/** @type {(Uint8Array | undefined)[]} */
const bytes8 = new Array(VIEWS / 4);
/** @type {(Float64Array | undefined)[]} */
const doubles = new Array(VIEWS / 4);

/**
 * @typedef {{ buffer: ArrayBufferLike, offset: number, bytes: number }} Range
 * @typedef {(bytesNeeded: number) => Range} Grow
 * @typedef {(offset: number) => void} Give
 * @typedef {{ memory: WebAssembly.Memory,
 *     place: (bytes: number, options?: { wait?: boolean }) => number, give: (at: number) => void,
 *     pages: Pick<import('@bottlify/cellar').Pages,
 *         'free' | 'takeRun' | 'give' | 'demand' | 'run'>,
 *     identity?: { fenced: ()=>boolean } }} WorkspaceRun
 */

/** @type {ArrayBufferLike | null} */
let buffer = null;
let base = 0;
let size = 0;
let used = 0;
/** Where the lasting tables begin (`lastingI32Table`): they are taken from the range's end down. */
let top = 0;
/** @type {Grow | null} */
let growRange = null;
/** @type {Give | null} */
let giveRange = null;
/** Ranges a translation outgrew, given back at the next one's start. @type {number[]} */
const outgrown = [];
/**
 * The run `placeWorkspaceIn` placed it in, whose ranges this thread's workers are given.
 * @type {WorkspaceRun | null}
 */
let placedIn = null;
/** The bytes `placeWorkspaceIn` takes at the first translation. */
let placedBytes = 0;
/**
 * The runs with a runtime on this thread, and how many each has: the workspace goes with a
 * run's last, or the thread would hold the memory of a run that is over.
 * @type {Map<WorkspaceRun, number>}
 */
const runsHere = new Map();
/** The most one translation took, for what `grow` asks; this one's most so far, and
 * what it took in ranges it outgrew. */
let most = 0;
let high = 0;
let spent = 0;
let fixed = false;
let limit = Infinity;
const FULL = Symbol('optional tables full');

/** @returns {string} */
function threadName(){
    const named = /** @type {{ name?: unknown }} */ (globalThis).name;
    if (typeof named === 'string' && named !== '')
    {
        return `thread '${named}'`;
    }
    // Node names a worker's thread where the page's scope has `name`.
    const threads = /** @type {any} */ (globalThis).process?.getBuiltinModule?.('node:worker_threads');
    return threads?.isMainThread === false
        ? `thread '${threads.threadName ?? ''}' (${threads.threadId})` : 'the main thread';
}

/**
 * This thread's workspace: `bytes` at `offset` of `buffer` (a range of the run's
 * memory the runtime took for it). `grow(bytesNeeded)` takes a range of at least
 * that many and answers it; `give(offset)` takes back one `grow` or this call
 * handed. Placing again gives the old range back first.
 *
 * @param {ArrayBufferLike} at @param {number} offset @param {number} bytes
 * @param {Grow} grow @param {Give} give
 */
export function placeWorkspace(at, offset, bytes, grow, give){
    if (at === buffer && offset === base && bytes === size && outgrown.length === 0)
    {
        return;
    }
    // An f64 table lies on its eight bytes wherever a table may start.
    if (offset % 8 !== 0 || bytes <= 0 || offset + bytes > at.byteLength)
    {
        throw new RangeError(`workspace: ${bytes} bytes at ${offset} do not lie in the memory`);
    }
    const run = placedIn;
    giveRangesBack();
    placedIn = run;
    buffer = at;
    base = offset;
    size = bytes;
    used = 0;
    top = wholeOf(bytes);
    growRange = grow;
    giveRange = give;
}

/** Gives every range this thread holds back; translating after it is an error. */
export function releaseWorkspace(){
    runsHere.clear();
    giveRangesBack();
}

/** @type {(() => void)[]} */
const letGo = [];

/**
 * Has `forget` called as this thread's workspace leaves a memory: what a module keeps between
 * translations is not to hold a table of it, and the memory by that.
 *
 * @param {() => void} forget
 */
export function atWorkspaceEnd(forget){
    letGo.push(forget);
}

function giveRangesBack(){
    placedIn = null;
    fixed = false;
    const give = giveRange;
    const held = buffer === null ? -1 : base;
    dropViews();
    for (const forget of letGo)
    {
        forget();
    }
    buffer = null;
    growRange = null;
    giveRange = null;
    if (give === null)
    {
        return;
    }
    for (const offset of outgrown.splice(0))
    {
        give(offset);
    }
    give(held);
}

/**
 * Whether this thread has a workspace.
 * @returns {boolean}
 */
export function workspacePlaced(){
    return buffer !== null || placedIn !== null;
}

/** How deep the scopes open now are, and by scope the bytes and the range's epoch it began at. */
let depth = 0;
const SCOPES = new Int32Array(2 * 64);
/** Counts the ranges a translation went on in (`take`): a scope begun in an earlier one
 * keeps what was taken after it, until the outermost closes. */
let epoch = 0;
/** Counts the outermost scopes opened: a lasting table is valid within the one it was taken in. */
let translation = 0;

/**
 * Opens a scope of tables: every table taken inside is invalid once it closes
 * (`closeTables`, in a `finally`). Scopes nest - an analysis inside a region's
 * emitting - and the outermost one's close starts the workspace over and gives back
 * a range a translation outgrew. A table taken outside every scope is an error: an
 * entry point that translates opens one.
 */
export function openTables(){
    if (buffer === null && placedIn !== null)
    {
        takeFromRun();
    }
    if (buffer === null)
    {
        throw new Error(`cork: no translation workspace was placed on ${threadName()}`
            + ' (placeWorkspace): its tables lie in the run\'s memory, and there is none here');
    }
    if (depth === SCOPES.length / 2)
    {
        throw new Error(`cork: ${depth} scopes of tables open at once`);
    }
    SCOPES[2 * depth] = used;
    SCOPES[2 * depth + 1] = epoch;
    if (depth === 0)
    {
        translation++;
    }
    depth++;
}

/**
 * Which translation (outermost scope) is open: what holds lasting tables (`lastingI32Table`)
 * takes new ones when it changes.
 * @returns {number}
 */
export function workspaceTranslation(){
    return translation;
}

/** Closes the scope `openTables` opened last. */
export function closeTables(){
    depth--;
    if (depth > 0)
    {
        // Taken back only within the range it began in.
        if (SCOPES[2 * depth + 1] === epoch)
        {
            used = SCOPES[2 * depth];
        }
        return;
    }
    most = Math.max(most, high);
    high = 0;
    spent = 0;
    used = 0;
    top = wholeOf(size);
    if (outgrown.length)
    {
        for (const offset of outgrown.splice(0))
        {
            /** @type {Give} */ (giveRange)(offset);
        }
    }
}

/**
 * The most bytes one outermost scope took, the ranges before a growth included:
 * what a worker's range is sized from.
 * @returns {number}
 */
export function workspaceMost(){
    return Math.max(most, high);
}

/**
 * The bytes of this thread's workspace where it cannot grow, a worker's at most: what a
 * table that may stop short is bounded by, whatever else the workspace holds by then.
 * @returns {number}
 */
export function workspaceBound(){
    return fixed ? Math.min(WORKER_WORKSPACE_BYTES, size) : WORKER_WORKSPACE_BYTES;
}

/**
 * Leave half a worker range for emission. If a speculative analysis runs
 * out, discard both ends of its allocation and use the ordinary checks.
 * What it is given goes on to it: a closure of each region's is garbage each leaves.
 * @template T, A, B, C
 * @param {(a: A, b: B, c: C) => T} build @param {A} [a] @param {B} [b] @param {C} [c]
 * @returns {T | null}
 */
export function optionalTables(build, a, b, c){
    const bottom = used;
    const end = top;
    const range = epoch;
    const previous = limit;
    const budget = Math.min(WORKER_WORKSPACE_BYTES, fixed ? top - used : Infinity) / 2;
    limit = Math.min(previous, spent + used + size - top + budget);
    try
    {
        return build(/** @type {A} */ (a), /** @type {B} */ (b), /** @type {C} */ (c));
    }
    catch (e){
        if (e !== FULL)
        {
            throw e;
        }
        used = range === epoch ? bottom : 0;
        top = range === epoch ? end : wholeOf(size);
        return null;
    }
    finally
    {
        limit = previous;
    }
}

/**
 * `bytes` more of the workspace, at their offset in `buffer`: from the bottom, given back
 * when its scope closes, or `lasting` from the top, given back when the translation ends.
 * @param {number} bytes @param {boolean} [lasting]
 * @returns {number}
 */
function take(bytes, lasting = false){
    if (depth === 0)
    {
        throw new Error('cork: a table taken outside a scope of tables (openTables)');
    }
    const whole = bytes + (ALIGN - 1) & ~(ALIGN - 1);
    if (spent + used + size - top + whole > limit)
    {
        throw FULL;
    }
    if (used + whole <= top)
    {
        if (lasting)
        {
            top -= whole;
        }
        else
        {
            used += whole;
        }
        high = Math.max(high, spent + used + size - top);
        return base + (lasting ? top : used - whole);
    }
    // The rest of this translation in a range twice the most one took: the
    // tables before stay where they lie until the next translation starts.
    const wanted = Math.max(2 * Math.max(most, size), whole);
    const range = /** @type {Grow} */ (growRange)(wanted);
    outgrown.push(base);
    spent += used + size - top;
    high = Math.max(high, spent + whole);
    epoch++;
    dropViews();
    buffer = range.buffer;
    base = range.offset;
    size = range.bytes;
    used = lasting ? 0 : whole;
    top = wholeOf(size) - (lasting ? whole : 0);
    return base + (lasting ? top : 0);
}

/** The bytes of a range tables are taken from: a lasting one starts where any may (`ALIGN`).
 * @param {number} bytes */
const wholeOf = bytes=>bytes & ~(ALIGN - 1);

/** The views of a range this thread has left. */
function dropViews(){
    words.fill(undefined);
    bytes8.fill(undefined);
    doubles.fill(undefined);
    openWords.length = openHalves.length = openBytes.length = openDoubles.length = 0;
}

/** The words from `at` to the range's end. @param {number} at */
function wordsFrom(at){
    return openWords[(at - base) / ALIGN] ??= new Int32Array(
        /** @type {ArrayBufferLike} */ (buffer), at, size - (at - base) >>> 2);
}

/** @param {number} at */
function halvesFrom(at){
    return openHalves[(at - base) / ALIGN] ??= new Uint16Array(
        /** @type {ArrayBufferLike} */ (buffer), at, size - (at - base) >>> 1);
}

/** @param {number} at */
function bytesFrom(at){
    return openBytes[(at - base) / ALIGN] ??= new Uint8Array(
        /** @type {ArrayBufferLike} */ (buffer), at, size - (at - base));
}

/** @param {number} at */
function doublesFrom(at){
    return openDoubles[(at - base) / ALIGN] ??= new Float64Array(
        /** @type {ArrayBufferLike} */ (buffer), at, size - (at - base) >>> 3);
}

/** Where a kept view of `length` elements at `at` lies among `kept` (a power of two): mixed, as
 * by a sum two tables of near lengths took turns at one place, whatever the number kept.
 * @param {number} at @param {number} length @param {number} kept */
const slotOf = (at, length, kept)=>Math.imul((at - base) / ALIGN << 14 ^ length, 0x9e3779b1)
    >>> Math.clz32(kept - 1);

/** @type {Int32Array} */
const NO_CHUNK = new Int32Array(0);

/** @param {number} at @param {number} length */
function wordsAt(at, length){
    const slot = slotOf(at, length, words.length);
    let view = words[slot];
    if (view === undefined || view.byteOffset !== at || view.length !== length)
    {
        view = new Int32Array(/** @type {ArrayBufferLike} */ (buffer), at, length);
        words[slot] = view;
    }
    return view;
}

/** @type {((view: Words, length: number) => Words) | null} */
let guard = null;

/**
 * Has each table of `Words` handed out through `watch`, for a test that nothing reads or
 * writes past the words asked for: past them the view goes on into another table's. Null ends it.
 * @param {((view: Words, length: number) => Words) | null} watch
 */
export function guardTables(watch){
    guard = watch;
}

/** A table read and written by number, and asked nothing else: what it is told by (`length`,
 * `fill`) is not its own. @typedef {{ [at: number]: number }} Words */

/** A table as it is handed out.
 * @param {Words} view @param {number} length @returns {Words} */
const handed = (view, length)=>guard === null ? view : guard(view, length);

/**
 * A table whose view runs on past its end: one view serves whatever length starts there.
 * Lengths are a region's counts, and in SQLite 974 of them made a view anew at every other
 * table, the most of what emitting left the collector.
 * @param {number} length @param {number} [value]  what each word begins as
 * @returns {Words}
 */
export function wordTable(length, value = 0){
    return handed(wordsFrom(take(length * 4)).fill(value, 0, length), length);
}

/** `wordTable` of doubles. @param {number} length @returns {Words} */
export function doubleTable(length){
    return handed(doublesFrom(take(length * 8)).fill(0, 0, length), length);
}

/** Where a zeroed table of `length` words lies that is read both as words and as doubles
 * (`wordsThere`, `doublesThere`): in its scope, or `lasting` (`lastingI32Table`).
 * @param {number} length @param {boolean} [lasting] */
export function tablePlace(length, lasting = false){
    const at = take(length * 4, lasting);
    wordsFrom(at).fill(0, 0, length);
    return at;
}

/** @param {number} at @param {number} length  of words @returns {Words} */
export const wordsThere = (at, length)=>handed(wordsFrom(at), length);

/** @param {number} at @param {number} length  of doubles @returns {Words} */
export const doublesThere = (at, length)=>handed(doublesFrom(at), length);

/** A table's first `count` words as a list. @param {Words} table @param {number} count */
export const listOf = (table, count)=>Array.from({ length: count }, (_, at)=>table[at]);

/** The words of a table from `from` to `to`, all `value`.
 * @param {Words} table @param {number} value @param {number} from @param {number} to */
export function fillWords(table, value, from, to){
    if (guard !== null)
    {
        for (let at = from; at < to; at++)
        {
            table[at] = value;
        }
        return;
    }
    /** @type {Int32Array} */ (table).fill(value, from, to);
}

/** @param {number} length @returns {Int32Array} */
export function i32Table(length){
    return i32Room(length).fill(0);
}

/**
 * A table holding what the last one there left, for what is written before it is read: one
 * sized for the longest region is zeroed whole for each short one otherwise.
 * @param {number} length @returns {Int32Array}
 */
export function i32Room(length){
    return wordsAt(take(length * 4), length);
}

/**
 * A table valid until the translation ends rather than its scope: what a region's emitting
 * keeps across the analyses inside it that open scopes of their own (`LocalSet`'s rows).
 * Not zeroed. @param {number} length @returns {Int32Array}
 */
export function lastingI32Table(length){
    return wordsAt(take(length * 4, true), length);
}

/** The words of a chunk of `LastingWords`. */
const CHUNK = 256;

/**
 * Words that grow until the translation ends, a chunk at a time: a table that doubled left
 * each one it outgrew in the workspace, more than the last held.
 */
export class LastingWords {
    /** By chunk, the range it lies in and where in it: a view of its own for each would be made
     * anew wherever the tables around it end elsewhere. @type {Int32Array[]} */
    chunks = [];
    /** @type {number[]} */
    starts = [];
    /** The words there is room for. */
    room = 0;

    /** Of nothing again, for another translation: of the run's memory it keeps no view. */
    clear(){
        this.chunks.fill(NO_CHUNK);
        this.room = 0;
    }

    /** Room for the words before `end`, what is added not zeroed. @param {number} end */
    reserve(end){
        while (this.room < end)
        {
            const at = take(CHUNK * 4, true);
            this.chunks[this.room >>> 8] = wordsFrom(base);
            this.starts[this.room >>> 8] = (at - base) / 4;
            this.room += CHUNK;
        }
    }

    /** @param {number} at @returns {number} */
    get(at){
        return this.chunks[at >>> 8][this.starts[at >>> 8] + (at & CHUNK - 1)];
    }

    /** @param {number} at @param {number} value */
    set(at, value){
        this.chunks[at >>> 8][this.starts[at >>> 8] + (at & CHUNK - 1)] = value;
    }
}

/**
 * Records valid until the translation ends, as a lasting table is: the next one's are the same,
 * written over. What they hold of the run's memory goes with the workspace.
 * @template T
 */
export class LastingRecords {
    /** @type {T[]} */
    items = [];
    handed = 0;
    translation = -1;

    /** @param {() => T} make  one more, of nothing yet */
    constructor(make){
        this.make = make;
        letGo.push(()=>{
            this.items = [];
            this.handed = 0;
        });
    }

    /** One nobody holds in this translation, as it was left. @returns {T} */
    take(){
        if (this.translation !== translation)
        {
            this.translation = translation;
            this.handed = 0;
        }
        return this.items[this.handed++] ??= this.make();
    }
}

/** `wordTable` of half words. @param {number} length @returns {Words} */
export function u16Table(length){
    return handed(halvesFrom(take(length * 2)).fill(0, 0, length), length);
}

/** @param {number} at @param {number} length */
function bytesAt(at, length){
    const slot = slotOf(at, length, bytes8.length);
    let view = bytes8[slot];
    if (view === undefined || view.byteOffset !== at || view.byteLength !== length)
    {
        view = new Uint8Array(/** @type {ArrayBufferLike} */ (buffer), at, length);
        bytes8[slot] = view;
    }
    return view;
}

/** @param {number} length @returns {Uint8Array} */
export function u8Table(length){
    return bytesAt(take(length), length).fill(0);
}

/** `wordTable` of bytes. @param {number} length
 * @param {number} [value]  what each byte begins as @returns {Words} */
export function byteTable(length, value = 0){
    return handed(bytesFrom(take(length)).fill(value, 0, length), length);
}

/** @param {number} at @param {number} length */
function doublesAt(at, length){
    const slot = slotOf(at, length, doubles.length);
    let view = doubles[slot];
    if (view === undefined || view.byteOffset !== at || view.length !== length)
    {
        view = new Float64Array(/** @type {ArrayBufferLike} */ (buffer), at, length);
        doubles[slot] = view;
    }
    return view;
}

/** @param {number} length @returns {Float64Array} */
export function f64Table(length){
    return f64Room(length).fill(0);
}

/** `i32Room` of doubles. @param {number} length @returns {Float64Array} */
export function f64Room(length){
    return doublesAt(take(length * 8), length);
}

/**
 * The bytes a thread's workspace starts with: the most one translation took on the
 * stand's workloads and their relinks was 43 KB (`emit-bytes.mjs`, 32-bit, 2026-12-19);
 * a thread with its run's handle grows past it (`grow`).
 */
export const WORKSPACE_BYTES = 128 << 10;

/**
 * Places this thread's workspace in a run's memory through its handle (Cellar's
 * `place` and `give`), where the thread has none: a thread's runtimes share one, as
 * a translation's tables live only while it runs.
 *
 * @param {WorkspaceRun} run
 * @param {number} [bytes]
 */
export function placeWorkspaceIn(run, bytes = WORKSPACE_BYTES){
    runsHere.set(run, (runsHere.get(run) ?? 0) + 1);
    if (buffer !== null || placedIn !== null)
    {
        return;
    }
    // Taken at the thread's first translation: a run made small for what it holds
    // translates nothing, and a runtime made in it must not fail for a range.
    placedIn = run;
    placedBytes = bytes;
}

/**
 * A runtime `placeWorkspaceIn` was called for is over. With the run's last the workspace
 * leaves the run's memory, for another run's on this thread where there is one.
 *
 * @param {WorkspaceRun} run
 */
export function leaveWorkspace(run){
    const left = (runsHere.get(run) ?? 0) - 1;
    if (left > 0)
    {
        runsHere.set(run, left);
        return;
    }
    runsHere.delete(run);
    if (placedIn === run)
    {
        giveRangesBack();
        placedIn = runsHere.keys().next().value ?? null;
    }
}

/** `placeWorkspaceIn`'s range, taken now. */
function takeFromRun(){
    const run = /** @type {WorkspaceRun} */ (placedIn);
    const offset = run.place(placedBytes);
    placeWorkspace(bufferReaching(run.memory, offset + placedBytes), offset, placedBytes,
        wanted=>{
            const at = run.place(wanted);
            return { offset: at, buffer: bufferReaching(run.memory, at + wanted), bytes: wanted };
        },
        at=>run.give(at));
    placedIn = run;
}

/**
 * The run this thread's workspace lies in, which places its translation workers'
 * ranges: null where it was placed by hand or not at all.
 * @returns {WorkspaceRun | null}
 */
export function workspaceRun(){
    return placedIn;
}

/**
 * A worker cannot grow its range. The cap tests include the predicted
 * callees and regions where individual checks need extra ways out.
 */
export const WORKER_WORKSPACE_BYTES = 512 * 1024;

/**
 * A translation worker's workspace, a range its runtime's thread took for it: the
 * worker opens nothing of the run's (a thread ended mid-take would hold the run's
 * locks), so a translation past it fails, naming the range, rather than grows.
 *
 * @param {WebAssembly.Memory} memory @param {number} offset @param {number} bytes
 */
export function placeWorkerWorkspace(memory, offset, bytes){
    // One buffer for the memory however it grows: by its buffer of the moment the same range was
    // another's after each growth, and all a translator keeps between batches was made anew.
    placeWorkspace(bufferReaching(memory, offset + bytes), offset, bytes, wanted=>{
        throw new Error(`cork: a translation wanted ${wanted} bytes of tables past the`
            + ` ${bytes} its worker was given`);
    }, ()=>{});
    fixed = true;
}
