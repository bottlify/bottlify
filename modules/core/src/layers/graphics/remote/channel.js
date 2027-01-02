/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The recorded calls carried to the played side and its answers back: the
 * sender on the side the program runs on, the receiver where the played
 * device draws, a root's two rings between them (`ring.js`).
 *
 * Calls go in batches, every call made in a turn of the sender's thread
 * built in place in the ring as it is made. A call the caller waits for goes
 * at once, and its answer comes back as a promise; so does a present, which
 * is answered at once unless the played side has more than `framesAhead`
 * presents still to finish, and then when it has caught up -- the bound on
 * how far behind the program the pictures are. A promise parks the program's
 * thread, never the sender's; only a ring with no room holds the sender's
 * thread, reading what comes back meanwhile, until the played side frees some.
 *
 * Sender to receiver:  a batch, as `wire.js` writes it (`KIND.BATCH`), with
 *                      the time it was sent on the clock both threads read;
 *                      the guest's memory grown (`KIND.GREW`, `grew`): where it
 *                      lies in the run's and its length, for every batch after;
 *                      and the two marks that keep the roots of a process in
 *                      order (`order.js`)
 * Receiver to sender: a guest address and read-back bytes (`KIND.WRITE_BACK`),
 *                     a played frame (`KIND.PRESENT`), its clocks and optional device figures,
 *                     or a value (`KIND.VALUE`):
 *                      { type: 'answer', serial, answer, outs, counts? }
 *                      { type: 'fenced', serial }      every record before a FENCE played
 *                      { type: 'blockCompression', took }  what the played device took of
 *                                                      DXT blocks (`blockTexturesOn`), once
 *                      { type: 'counts', counts }      occlusion counts the GPU has just
 *                                                      given, sent unasked
 *                      { type: 'diagnostics', diagnostics, phases?, latency? }
 *                                                      what a device said of itself when asked,
 *                                                      where the receiving thread's time
 *                                                      went (`WorkerPhases`), and how far the
 *                                                      GPU ran behind its presents
 *                                                      (`FrameLatencyState`)
 *                      { type: 'place', request, address, length, worker }
 *                                                      asks for a synchronous RAM store
 *                      { type: 'written' }            the store ended
 *                      { type: 'wrote', writes }       guest memory the played side wrote later:
 *                                                      the bytes, or where it wrote shared memory
 *                      { type: 'divergence', api, detail, severity? }
 *                      { type: 'failed', message }     a call could not be played
 */

import { NoRoom, bufferReaching, deadlineOf, viewReaching } from '@bottlify/cellar';
import { readThrough, timerAt } from '@bottlify/cellar/advanced';
import { LateAnswer } from '../../../system/late-answer.js';
import { OP, WAIT, createReader, createSite, readWriteBack } from './wire.js';
import { createLender } from './lending.js';
import { grantWrites, requestWrites } from './read-back.js';
import { FRAME, GATHER_LOOK_MS, GATHER_ROOM_MS, KIND, LAST_FRAME_COLUMNS, SAMPLE_WORDS, openRingIn,
    openRingOut } from './ring.js';
import { refusedRoom } from '../internal/lost-rooms.js';
import { RING, createRingCheck } from './ring-reads.js';

/** @import { createOrder, createPassed } from './order.js' */

/** What a value said back is written with: nothing in it is a device's object. */
const NO_REF = ()=>undefined;

/**
 * The strings the played side's ring back numbers, its keys and the names it
 * repeats; past them a string goes where it stands. What it says may say
 * something new every time -- a failure, a divergence -- and a table of every
 * such text, both sides, would grow for the run.
 */
export const SAID_STRINGS = 1024;

/**
 * A root's two rings (`ring.js`): its calls to the played side, and what that
 * side says back.
 *
 * @typedef {import('./ring.js').RootRings} RootRings
 * @typedef {{ fences: number, ms: number, mostMs: number, bytes: number, kind: string }} FencedFor
 *     the calls that waited for one reason; `bytes` and `kind`, the longest wait's
 */

/** How many calls go between two readings of the clock for a batch the turn has kept too long. */
const CHECKED_EVERY = 64;
/** The milliseconds an occlusion count's wait is sorted under, the last catching the rest. */
export const OCCLUSION_BOUNDS = Object.freeze([1, 2, 4, 8, 16, 32, 64, 128, Infinity]);
/** How many occlusion measurements' events are kept, the latest. */
const OCCLUSION_TRACED = 64;

/** The least time between batches sent early for what they lend. */
const LENT_GAP_MS = 0.25;

/** How long a fence waits for the played side: a claim's limit (`openLender`). */
const FENCE_MS = 10_000;
/** How long a process that ends waits for its last frames to be drawn. */
const LEAVE_MS = 2000;

/**
 * Where the played side's thread spent its time, cumulative since it started:
 * every batch read and played (`batch-read`, whose `selfMs` leaves out the
 * look below), and the look at the objects at a count of zero a batch makes
 * once a frame (`batch-sweep`). The worker has no phase profiler of its own;
 * these are timed per batch, a few hundred a second, at two clock readings
 * each, and are absent from a production bundle.
 *
 * @typedef {{ 'batch-read': { count: number, ms: number, selfMs: number },
 *     'batch-sweep': { count: number, ms: number } }} WorkerPhases
 */

/**
 * The bound on the frames the played side's GPU may still be drawing
 * (`latency.js`), as it stood: a present that queued one past it waited for
 * the GPU (`held`, `heldMs`), which is the only account of a GPU too slow for
 * the frames it is handed -- the played side's thread is idle meanwhile, and
 * the program's waits on its presents look the same whichever of the two
 * held them.
 *
 * @typedef {ReturnType<ReturnType<typeof import('../webgpu/internal/latency.js')
 *     .createFrameLatency>['diagnostics']>} FrameLatencyState
 */

/**
 * A value for immediate posting, without device objects or functions.
 * The writer consumes byte views synchronously, including any suffix queued
 * when the ring fills. Only the receiver that outlives a record needs to
 * take ownership of its contents.
 *
 * @param {any} value @param {number} [depth]
 * @returns {any}
 */
function crossable(value, depth = 0){
    if (value === null || value === undefined || typeof value !== 'object')
    {
        return typeof value === 'function' ? undefined : value;
    }
    if (ArrayBuffer.isView(value))
    {
        return value;
    }
    if (value instanceof Promise || depth > 8)
    {
        return undefined;
    }
    if (Array.isArray(value))
    {
        return value.map(one=>crossable(one, depth + 1));
    }
    if (value instanceof Map)
    {
        return new Map([...value].map(([key, one])=>[key, crossable(one, depth + 1)]));
    }
    if (value instanceof Set)
    {
        return new Set([...value].map(one=>crossable(one, depth + 1)));
    }
    if (Object.values(value).some(one=>typeof one === 'function'))
    {
        return undefined;
    }
    /** @type {Record<string, any>} */
    const out = {};
    for (const key of Object.keys(value))
    {
        out[key] = crossable(value[key], depth + 1);
    }
    return out;
}

/**
 * Copies, in place of the views they hold, every array of bytes in a call's
 * arguments, their arrays and their structures: what a call answered later
 * fills or reads once the batch it came in is written over.
 *
 * @param {any[] | Record<string, any>} value
 */
function ownViews(value){
    // Argument lists and arrays arrive dense, in index order.
    const keys = Array.isArray(value) ? null : Object.keys(value);
    const count = keys ? keys.length : value.length;
    for (let index = 0; index < count; index++)
    {
        const key = keys ? keys[index] : index;
        const member = /** @type {any} */ (value)[key];
        if (ArrayBuffer.isView(member))
        {
            /** @type {any} */ (value)[key] = /** @type {any} */ (member).slice();
        }
        else if (member !== null && typeof member === 'object' && (Array.isArray(member)
            || Object.getPrototypeOf(member) === Object.prototype))
        {
            ownViews(member);
        }
    }
}

/**
 * @typedef {Object} SenderEvents
 * @property {import('./read-back.js').OpenWrite} [openWrite]
 * @property {(bytes: number) => void} [shared]  bytes committed directly in a write loan
 * @property {() => void} [lockGiven]  a target's lock was given, its pixels not asked for
 * @property {() => void} [lockTouched]  and were then, as it was touched
 * @property {() => void} [placeAsked]  a place for them was asked for, none given before fitting
 * @property {() => void} [placeUnused]  a place given with a call was not written by its answer:
 *     other bytes than it was for, or the program wrote there first
 * @property {(address: number, bytes: Uint8Array) => void} [wrote]
 *     write read-back pixels before returning: the view belongs to the reply ring
 * @property {(address: number, length: number) => void} [adopted]
 *     the same, written by the played side into shared guest memory itself
 * @property {(api: string, detail: string, severity?: 'loss') => void} [divergence]
 * @property {() => void} [lost]
 * @property {(message: string) => void} [failed]
 * @property {(count: number) => void} [presented]  the played side played this many presents
 */

/**
 * The program's side: the transport a recording writes to.
 *
 * @param {Object} options
 * @param {RootRings} options.rings
 * @param {boolean} [options.serve]  what comes back is read as it comes; false leaves it to
 *     `take`, for a caller that drives both sides itself
 * @param {number} [options.framesAhead]  presents the played side may still owe before one waits
 * @param {(flush: () => void) => void} [options.later]  how a batch waits for the end of the turn
 * @param {SenderEvents} [options.on]
 * @param {() => number} [options.now]  the clock the waits are timed by
 * @param {number} [options.gapMs]  at least this long between batches no call waits for,
 *     with a timer sending one the turns leave behind; zero sends one every turn
 * @param {(send: () => void, ms: number) => unknown} [options.timer]
 * @param {Omit<Parameters<typeof createLender>[0], 'lost'> | null} [options.lending]
 *     where the played side reads guest memory in place: the lender's options
 *     (`lending.js`), its losses said as the sender's
 * @param {() => void} [options.whileFull]  what this thread serves while the ring of calls
 *     has no room, or a fence waits, in a test driving both sides in one thread
 * @param {import('./ring.js').GatherRun | null} [options.run]  the run's memory, where what
 *     comes back in parts is gathered
 * @param {import('./read-back.js').Outside} [options.outside]  how every wait of this thread for
 *     the played side is made
 * @param {import('./read-back.js').KeepFrames} [options.keepFrames]
 * @param {number} [options.leaveMs]  how long `finish` waits for the played side
 * @param {ReturnType<typeof createOrder> | null} [options.order]  of the process's roots
 */
export function createSender({ rings, serve = true, framesAhead: ahead = 2, later = queueMicrotask,
    on = {}, now = ()=>performance.now(), gapMs = 0, timer = (send, ms)=>setTimeout(send, ms),
    lending = null, whileFull = undefined, run = null, leaveMs = LEAVE_MS, order = null,
    outside: outsideOf = wait=>wait(), keepFrames = ()=>null })
{
    // No wait is for a played side that was not told of this root.
    /** @type {import('./read-back.js').Outside} */
    const outside = wait=>{
        return outsideOf(wait);
    };
    const grants = rings.write && on.openWrite
        ? grantWrites(rings.write, on.openWrite, n=>on.shared?.(n), run?.identity,
            outside) : null;
    const out = openRingOut(rings.calls, { identity: run?.identity, whileFull, outside });
    const { writer } = out;
    // A claim that would wait for a lend with no room sends the batch first, where no
    // record is open; inside one it waits for no lend not sent (`writing`).
    const lender = lending && createLender({ ...lending, outside, run,
        lost: detail=>on.divergence?.('graphics', detail, 'loss'),
        beforeWait: ()=>{
            if (open === 0)
            {
                flush();
            }
        },
        clock: shared,
        recordOpen: ()=>open > 0 });
    lender?.keepRoom();
    /**
     * The calls the program's thread waited on the played side for, by name:
     * how many, and the milliseconds from the call to its answer -- what turns
     * two threads drawing side by side into one waiting on the other.
     *
     * @type {Map<string, { count: number, ms: number, maxMs: number, queuedMs: number,
     *     heldMs: number, backMs: number }>}
     */
    const waits = new Map();
    /**
     * @param {string} name @param {number} since
     * @param {{ queued?: number, held?: number, back?: number }} [parts]  where an
     *     answer's time went: its batch on the way there, the played side holding
     *     it, and on the way back
     */
    const waited = (name, since, parts)=>{
        const ms = now() - since;
        const held = waits.get(name) ?? { count: 0, ms: 0, maxMs: 0, queuedMs: 0, heldMs: 0,
            backMs: 0 };
        held.count++;
        held.ms += ms;
        held.maxMs = Math.max(held.maxMs, ms);
        held.queuedMs += parts?.queued ?? 0;
        held.heldMs += parts?.held ?? 0;
        held.backMs += parts?.back ?? 0;
        waits.set(name, held);
    };
    let pending = false;
    /** Records begun and not ended yet (`writing`), and the memory's growth not sent yet. */
    let open = 0;
    let grownAt = 0;
    let grownTo = 0;
    /** A record ended (`called`). */
    const recordEnded = ()=>{
        open = Math.max(0, open - 1);
        if (open === 0)
        {
            lender?.recordEnded();
        }
    };
    let serial = 0;
    /** The call whose answer's bytes were given their place before (`grants.offer`). */
    let offeredFor = -1;
    /** The fences sent, and the last the played side reached. */
    let fences = 0;
    let fenced = 0;
    /**
     * The calls waiting for an answer, by serial: settled by it, or failed
     * with the played side when it stops.
     *
     * @type {Map<number, { settle: (reply: any, parts?: { queued?: number, held?: number,
     *     back?: number }) => void, fail: (error: Error) => void }>}
     */
    const waiting = new Map();
    let presents = 0;
    let framesAhead = ahead;
    /** Closed by this side (`close`): nothing it is told is handed on after. */
    let ended = false;
    /** Looks again whether `finish` waits any longer. @type {(() => void) | null} */
    let leaving = null;
    let presented = 0;
    /**
     * A present waiting for the played side, and the one after it: linked rather than listed,
     * since a list emptied every frame is made again every frame.
     *
     * @typedef {{ count: number, name: string, said: string, since: number,
     *     answer: LateAnswer, next: Held | null }} Held
     */
    /** The first and the last waiting. @type {Held | null} */
    let first = null;
    /** @type {Held | null} */
    let last = null;
    /** Let go of, to be filled again. @type {Held | null} */
    let passed = null;
    /**
     * `result`, given once `count` presents are done.
     *
     * @param {number} count @param {string} name @param {any} result
     */
    const hold = (count, name, result)=>{
        const one = passed ?? { count, name: '', said: '', since: 0,
            answer: new LateAnswer(), next: null };
        passed = one.next;
        if (one.name !== name)
        {
            one.name = name;
            one.said = `${name} (held)`;
        }
        one.count = count;
        one.since = now();
        one.answer.begin(result);
        one.next = null;
        if (last)
        {
            last.next = one;
        }
        else
        {
            first = one;
        }
        last = one;
        return one.answer;
    };
    /** Those held for no more than `done` presents go on. @param {number} done */
    const letPass = done=>{
        while (first !== null && first.count <= done)
        {
            const one = first;
            first = one.next;
            if (first === null)
            {
                last = null;
            }
            waited(one.said, one.since);
            if (one.answer.give())
            {
                one.next = passed;
                passed = one;
            }
        }
    };
    /** What the played side's diagnostics said last. @type {any} */
    let diagnostics = null;
    /** How far its GPU ran behind, as it said last. @type {FrameLatencyState | null} */
    let latency = null;
    /** @type {{ runs: number, bytes: number, others: number, first: string } | null} */
    let ringCheck = null;
    /** What the worker's device held, as it said last (`ledger.js`). @type {any} */
    let gpuMemory = null;
    /** What the worker's device took of DXT blocks (`blockTexturesOn`), as it said. @type {any} */
    let blockCompression = null;
    // The worker can give its rings back before this thread hears they closed.
    // Only the sender reads and writes this row, so its place goes with it.
    // If the run is full the frame must still release its caller.
    const sampleAt = run?.place(8 * SAMPLE_WORDS, { wait: false,
        name: 'calls' }) ?? -1;
    const sample = !run ? new Float64Array(SAMPLE_WORDS)
        : sampleAt < 0 ? null : new Float64Array(bufferReaching(run.memory,
            sampleAt + 8 * SAMPLE_WORDS), sampleAt, SAMPLE_WORDS);
    if (sample)
    {
        sample.fill(0);
        sample[FRAME.BATCHES] = sample[FRAME.FRAMES] = sample[FRAME.DRAWS]
            = sample[FRAME.BYTES_AT] = -1;
    }
    /** What the worker's device holds, as this side heard it. @param {number} buffers
     * @param {number} textures */
    const heldThere = (buffers, textures)=>{
        if (sample)
        {
            sample[FRAME.BUFFER_BYTES] = buffers;
            sample[FRAME.TEXTURE_BYTES] = textures;
            sample[FRAME.BYTES_AT] = performance.now();
        }
    };
    let failure = /** @type {string | null} */ (null);
    /** The diagnostics asked for, and those the played side has answered. */
    let asked = 0;
    let told = 0;
    /** Who waits for an answer to every ask made before they came. */
    /** @type {{ until: number, resolve: () => void,
     *     timer: ReturnType<typeof timerAt> | null }[]} */
    const listening = [];
    /** @param {number} at */
    const heard = at=>{
        const entry = listening[at];
        listening.splice(at, 1);
        entry.timer?.clear();
        entry.resolve();
    };
    const hear = ()=>{
        for (let at = listening.length - 1; at >= 0; at--)
        {
            if (ended || failure || told >= listening[at].until)
            {
                heard(at);
            }
        }
    };

    // A turn of the engine's loop ends in a microtask checkpoint, and a
    // program whose threads hand a lock back and forth takes thousands of
    // turns a second: a batch a turn was a message a turn, each a post on
    // this thread and a wake of the other. The played side needs the
    // calls before it is asked for an answer or a frame -- those send at once
    // -- and otherwise only soon enough to stay busy.
    // In a list of doubles: one kept by a closure is an object made at each send.
    const sentAt = Float64Array.of(-Infinity);
    let timed = false;
    /** Calls since the clock was last read. */
    let unchecked = 0;
    /** The batches sent, their bytes, and what publishing them cost this thread. */
    /** `fences` and `fenceMs`: the calls that waited for the played side (`fence`), and how long;
     * `unlent`: the bytes they waited for. */
    /** `openFlushes`: batches sent while a call's record was open, which cuts it - none. */
    const sent = { batches: 0, bytes: 0, ms: 0, fences: 0, fenceMs: 0, unlent: 0,
        openFlushes: 0 };
    /**
     * The fences by why a range was not lent, their time, and the longest of each with the
     * bytes it waited for and what they were.
     *
     * @type {Record<string, FencedFor>}
     */
    const fencedFor = {};
    /** What the next fence waits for. */
    const fencing = { why: '', kind: '', bytes: 0 };
    /** @param {number} ms  how long it waited */
    const fencedOver = ms=>{
        sent.fenceMs += ms;
        const one = fencedFor[fencing.why || 'asked by a call'] ??= { fences: 0, ms: 0, mostMs: 0,
            bytes: 0, kind: '' };
        one.fences++;
        one.ms += ms;
        if (ms >= one.mostMs)
        {
            one.mostMs = ms;
            one.bytes = fencing.bytes;
            one.kind = fencing.kind;
        }
        fencing.why = fencing.kind = '';
        fencing.bytes = 0;
    };
    /** What the receiver said back, by type. */
    /** @type {Record<string, number>} */
    const received = {};
    /** The guest bytes the recordings lent, by what they were lent for. @type {Record<string, number>} */
    const lentBy = {};
    /** The draw checks of the recordings over this channel (`checkDraws`). @type {(() => import('./draw-check.js').DrawCheckFigures)[]} */
    const drawChecks = [];
    /** Textures sent before a draw asked for them (`sendQuiet`). */
    let sentQuiet = { textures: 0, bytes: 0 };
    /**
     * The occlusion counts the program was told, with how long after its END
     * each took, the polls and asks it made meanwhile, those that came beside
     * another's answer, and how many fell under each bound of OCCLUSION_BOUNDS.
     */
    const occlusion = { counted: 0, ms: 0, maxMs: 0, polls: 0, asks: 0, beside: 0,
        sentAfterMs: 0, tripMs: 0, under: OCCLUSION_BOUNDS.map(()=>0) };
    /**
     * The counts the program gave up on -- issued again before they were
     * told -- how long each was waited for, its polls and asks, the last
     * OCCLUSION_TRACED with their events.
     */
    const abandoned = { count: 0, ms: 0, maxMs: 0, polls: 0, asks: 0,
        /** @type {import('./replay.js').OcclusionEvent[][]} */ trace: [] };
    /** @type {((counts: import('./replay.js').OcclusionCount[]) => void)[]} */
    const countListeners = [];
    /** The last OCCLUSION_TRACED measurements' events, oldest first. */
    /** @type {import('./replay.js').OcclusionEvent[][]} */
    const occlusionTrace = [];
    /** The calls the batches are made of, by method: how many, and their bytes. */
    /** @type {Map<string, { count: number, bytes: number }>} */
    const byMethod = new Map();
    const flush = ()=>{
        pending = false;
        if (ended || writer.empty())
        {
            return;
        }
        sentAt[0] = now();
        sent.batches++;
        if (open > 0 && sent.openFlushes++ === 0)
        {
            on.divergence?.('graphics', 'a batch was sent inside a call\'s record: the played'
                + ' side reads it cut', 'loss');
        }
        sent.bytes += out.publish(KIND.BATCH, shared);
        lender?.sent();
        // What publishing the batch cost the program's thread.
        sent.ms += now() - sentAt[0];
    };
    /** @param {number} gap  How long a batch or a pending lend may wait. */
    const elapsed = gap=>now() - sentAt[0] >= gap;
    const due = ()=>{
        if (!pending)
        {
            pending = false;
            return;
        }
        if (gapMs <= 0 || elapsed(gapMs))
        {
            flush();
            return;
        }
        if (!timed)
        {
            timed = true;
            timer(gapOver, gapMs);
        }
    };
    const gapOver = ()=>{
        timed = false;
        if (pending)
        {
            flush();
        }
    };
    const soon = ()=>{
        if (!pending)
        {
            pending = true;
            later(due);
        }
    };

    /** @type {(() => void) | null} */
    let unkept = null;
    /** @param {any} message  what the receiver said */
    const receive = message=>{
        // Closed here, the root has ended and its process with it: what the
        // played side said meanwhile is no one's (a frame played after its
        // machine's CPU went counted against none).
        if (ended)
        {
            return;
        }
        const type = String(message?.type);
        received[type] = (received[type] ?? 0) + 1;
        switch (message?.type)
        {
            case 'answer':
            {
                const call = waiting.get(message.serial);
                waiting.delete(message.serial);
                if (message.serial === offeredFor)
                {
                    offeredFor = -1;
                    if (!grants?.written())
                    {
                        on.placeUnused?.();
                    }
                    grants?.finish();
                }
                call?.settle({ answer: message.answer, outs: message.outs ?? [],
                    counts: message.counts }, {
                    queued: message.queued, held: message.held,
                    back: typeof message.at === 'number' ? shared() - message.at : undefined });
                break;
            }
            case 'fenced':
                fenced = Math.max(fenced, message.serial);
                leaving?.();
                break;
            // Said once, as the played side is made.
            case 'blockCompression':
                blockCompression = message.took ?? null;
                break;
            case 'diagnostics':
                diagnostics = message.diagnostics;
                if (sample && !message.phases)
                {
                    sample[FRAME.BATCHES] = -1;
                }
                if (sample && message.phases)
                {
                    const read = message.phases['batch-read'];
                    sample[FRAME.BATCHES] = read.count;
                    const sweep = message.phases['batch-sweep'];
                    sample[FRAME.READ] = read.ms;
                    sample[FRAME.SELF] = read.selfMs;
                    sample[FRAME.SWEEPS] = sweep.count;
                    sample[FRAME.SWEEP] = sweep.ms;
                }
                latency = message.latency ?? null;
                ringCheck = message.ringCheck ?? null;
                gpuMemory = message.gpuMemory ?? null;
                if (gpuMemory)
                {
                    heldThere(gpuMemory.buffers.bytes, gpuMemory.textures.bytes);
                }
                told++;
                hear();
                break;
            case 'counts':
                for (const listener of countListeners)
                {
                    listener(message.counts);
                }
                break;
            case 'place':
                on.placeAsked?.();
                if (!failure)
                {
                    grants?.grant(message.request, message.address, message.length);
                }
                break;
            case 'written':
                grants?.finish();
                break;
            case 'wrote':
                for (const { address, bytes, length } of message.writes)
                {
                    if (bytes)
                    {
                        on.wrote?.(address, bytes);
                    }
                    else
                    {
                        on.adopted?.(address, length);
                    }
                }
                break;
            case 'divergence':
                on.divergence?.(message.api, message.detail, message.severity);
                break;
            case 'unkept':
                unkept?.();
                break;
            case 'lost':
                on.lost?.();
                break;
            case 'failed':
                stop(String(message.message));
                break;
            default:
                break;
        }
    };
    /**
     * The played side has stopped, or what it says can no longer be read: said
     * once, and every call waiting for it fails with it rather than waiting
     * for an answer that will not come.
     *
     * @param {string} message
     */
    const stop = message=>{
        if (!ended)
        {
            grants?.finish();
        }
        failure ??= message;
        leaving?.();
        hear();
        on.failed?.(failure);
        const error = new Error(`remote: the played device stopped: ${failure}`);
        for (const call of waiting.values())
        {
            call.fail(error);
        }
        waiting.clear();
        letPass(Infinity);
    };
    /** What the played side says back reads into values of their own: they outlive the record. */
    const replies = createReader({ ref: NO_REF, service: NO_REF, owned: true });
    const back = openRingIn(rings.replies, (kind, buffer, start, length, _number, _time, words)=>{
        if (kind === KIND.PRESENT)
        {
            const at = start - words.byteOffset;
            if (length < 8)
            {
                throw new RangeError('remote: a short present');
            }
            const flags = words.getUint32(at + 4, true);
            const clocks = 8 + (flags & 1 ? 40 : 0) + (flags & 2 ? 24 : 0);
            const bytes = clocks + (flags & 4 ? 16 : 0);
            if (flags > 7 || (flags & 3) === 2 || length < bytes)
            {
                throw new RangeError('remote: a short frame clock');
            }
            // Reject the whole record before changing any part of the last good sample.
            if (length > bytes && length !== bytes + 24
                && length !== bytes + 24 + LAST_FRAME_COLUMNS.length * 8)
            {
                throw new RangeError('remote: wrong size of device figures');
            }
            if (sample && (flags & 1))
            {
                sample[FRAME.BATCHES] = words.getFloat64(at + 8, true);
                sample[FRAME.READ] = words.getFloat64(at + 16, true);
                sample[FRAME.SELF] = words.getFloat64(at + 24, true);
                sample[FRAME.SWEEPS] = words.getFloat64(at + 32, true);
                sample[FRAME.SWEEP] = words.getFloat64(at + 40, true);
            }
            if (sample && (flags & 2))
            {
                sample[FRAME.FRAMES] = words.getFloat64(at + 48, true);
                sample[FRAME.QUEUE] = words.getFloat64(at + 56, true);
                sample[FRAME.GPU] = words.getFloat64(at + 64, true);
                sample[FRAME.REPLAY] = sample[FRAME.READ];
            }
            if (flags & 4)
            {
                heldThere(words.getFloat64(at + clocks, true),
                    words.getFloat64(at + clocks + 8, true));
            }
            if (sample && length > bytes)
            {
                const end = at + bytes;
                sample[FRAME.DRAWS] = words.getFloat64(end, true);
                sample[FRAME.GPU_FRAMES] = words.getFloat64(end + 8, true);
                sample[FRAME.DEVICE] = words.getFloat64(end + 16, true);
                sample[FRAME.HAS_LAST] = length > bytes + 24 ? 1 : 0;
                if (sample[FRAME.HAS_LAST])
                {
                    for (let i = 0; i < LAST_FRAME_COLUMNS.length; i++)
                    {
                        sample[FRAME.LAST + i] = words.getFloat64(end + 24 + i * 8, true);
                    }
                }
            }
            const number = words.getUint32(at, true);
            back.letGo();
            received.presented = (received.presented ?? 0) + 1;
            presented = number;
            lender?.played();
            letPass(number);
            on.presented?.(number);
        }
        else if (kind === KIND.VALUE)
        {
            const said = replies.value(buffer, length, start);
            // What is done of it may wait for what comes after it.
            back.letGo();
            receive(said);
        }
        else if (kind === KIND.WRITE_BACK && !ended)
        {
            received.wrote = (received.wrote ?? 0) + 1;
            if (on.wrote)
            {
                readWriteBack(buffer, start, length, on.wrote);
            }
        }
    }, run);
    const unreadable = (/** @type {any} */ e)=>stop(
        `what it said back could not be read: ${e?.message ?? e}`);
    /** Settled once this side waits on the replies no more. @type {Promise<void> | null} */
    let serving = null;
    if (serve)
    {
        serving = back.serve().then(()=>{
            if (!ended && !failure)
            {
                stop(back.otherGone() ? 'the graphics worker\'s thread is gone: it ended, or was'
                    + ' ended' : 'the graphics worker closed its reply ring');
            }
        }, unreadable);
    }
    /** Asks the played side to say once it has played everything so far. */
    const askFence = ()=>{
        const number = ++fences;
        writer.u8(OP.FENCE);
        writer.u32(number);
        flush();
        return number;
    };

    /** What `heardBy` waits past and how long, which makes no closure of a wait. */
    let seenSaid = 0;
    let waitMs = 0;
    const saidWaiting = ()=>back.wait(seenSaid, waitMs);
    /**
     * Sleeps until the played side says something more, `ms` at the most.
     *
     * @param {number} seen  what it had said (`back.seen`) @param {number} ms
     */
    const heardBy = (seen, ms)=>{
        seenSaid = seen;
        waitMs = ms;
        return outside(saidWaiting);
    };
    /** Kept for the played side to read until it has (`unlent`). @type {(() => void)[]} */
    const keptFrames = [];
    const letGoKept = ()=>{
        while (keptFrames.length > 0)
        {
            /** @type {() => void} */ (keptFrames.pop())();
        }
    };

    /**
     * Waits until a block let go of that the played side still reads
     * is read and given back, and answers whether one was: the heap has no
     * room, or too much waits (`leavingMost`). Inside an open record nothing can be sent, so
     * only a block whose lends are all sent is waited for. A lend not sent is not claimed
     * either: one made ahead is found by its address, stashed or not.
     */
    const takeBack = ()=>{
        const before = lender?.leaving() ?? 0;
        if (before === 0)
        {
            return false;
        }
        if (open === 0)
        {
            flush();
        }
        // Heard from inside what is heard, the played side says nothing more.
        if (!lender?.leavingSent() || back.taking())
        {
            return false;
        }
        const deadline = now() + FENCE_MS;
        for (;;)
        {
            whileFull?.();
            const seen = back.seen();
            back.drain();
            lender.giveRead();
            if (lender.leaving() < before)
            {
                return true;
            }
            // A lend read rings no bell: looked at again each millisecond.
            if (now() >= deadline || ended || failure || heardBy(seen, 1) === 'closed')
            {
                return false;
            }
        }
    };

    /**
     * Sleeps on this thread till what the played side says makes `done` so: false where it
     * stopped, or said nothing for `FENCE_MS`.
     *
     * @param {() => boolean} done
     */
    const hearUntil = done=>{
        flush();
        for (let deadline = now() + FENCE_MS; ;)
        {
            whileFull?.();
            const seen = back.seen();
            back.drain();
            if (done())
            {
                return true;
            }
            const left = deadline - now();
            if (failure || ended || left <= 0 || heardBy(seen, left) === 'closed')
            {
                return false;
            }
        }
    };

    /**
     * Waits on this thread for the played side to reach fence `number`, a loss said past
     * `FENCE_MS`.
     *
     * @param {number} number
     */
    const waitFenced = number=>{
        const started = now();
        const deadline = started + FENCE_MS;
        sent.fences++;
        for (;;)
        {
            whileFull?.();
            const seen = back.seen();
            back.drain();
            if (fenced >= number || failure || ended)
            {
                fencedOver(now() - started);
                return;
            }
            const left = deadline - now();
            if (left <= 0 || heardBy(seen, left) === 'closed')
            {
                fencedOver(now() - started);
                on.divergence?.('graphics', 'a call waited for the graphics worker to read'
                    + ' what it could not lend, and it did not: the program goes on over'
                    + ' bytes it may not have read', 'loss');
                return;
            }
        }
    };

    /** At a record's end: no more waits for the played side than the stash would have held. */
    const brake = ()=>{
        if (open > 0)
        {
            return;
        }
        while (lender?.leavingMost() && takeBack())
        {
            // Each turn one block or more is back.
        }
    };

    // Each promise is made apart from `called`: a closure there has every call, waited for or
    // not, make a context for it.
    /**
     * The answer to the call of `number`.
     *
     * @param {number} number @param {string} name
     * @param {((reply: any) => void) | undefined} arrived
     */
    const answerTo = (number, name, arrived)=>{
        const since = now();
        // Not once the lender ended: its place is the run's again.
        const watch = lender && !lender.reader.closed() ? lender.watch : null;
        const wait = watch?.began() ?? 0;
        const began = watch ? shared() : 0;
        return new Promise((resolve, reject)=>waiting.set(number, {
            settle: (reply, parts)=>{
                waited(name, since, parts);
                if (watch && !lender?.reader.closed())
                {
                    watch.ended(wait, began, `the answer to ${name}`, 0, {});
                }
                arrived?.(reply);
                resolve(reply);
            },
            fail: reject,
        }));
    };

    const sender = {
        writer,
        lender,
        get sample(){
            return ended || failure ? null : sample;
        },

        /**
         * @param {number} wait @param {string} name
         * @param {any} [result]  what a paced call answers once it is let on
         * @param {(reply: any) => void} [arrived]  given a waited call's answer as it is read,
         *     before anything the played side said after it
         * @param {import('./replay.js').Filled | null} [into]  where that answer's bytes go
         * @returns {any}
         */
        called(wait, name, result, arrived, into){
            if (failure)
            {
                throw new Error(`remote: the played device stopped: ${failure}`);
            }
            // What the played side says of itself comes back when it has
            // played the asking; the caller -- a diagnostic, which may not
            // wait -- is answered with what it said the time before.
            if (wait === WAIT.ANSWER && name === 'diagnostics')
            {
                writer.u8(WAIT.NONE);
                recordEnded();
                asked++;
                soon();
                return { answer: diagnostics, outs: [] };
            }
            writer.u8(wait);
            if (wait === WAIT.ANSWER)
            {
                const number = ++serial;
                writer.u32(number);
                recordEnded();
                flush();
                // Once it is sent: the pages are closed while the worker plays what comes before.
                if (into && !failure && grants?.offer(into.address, into.length))
                {
                    offeredFor = number;
                }
                return answerTo(number, name, arrived);
            }
            recordEnded();
            brake();
            if (wait === WAIT.PACED)
            {
                presents++;
                flush();
                const owed = presents - framesAhead;
                if (presented >= owed)
                {
                    return undefined;
                }
                return hold(owed, name, result);
            }
            // Lent bytes are claimed when the program locks them again, often
            // the next frame: the batch goes at once, so the played side has
            // read them by then rather than the claim copying them.
            if (lender?.unsent() && elapsed(LENT_GAP_MS))
            {
                flush();
                return undefined;
            }
            // A turn may be long -- a program drawing a frame without giving
            // the thread back -- and the played side idle until it ends: a
            // call that finds the gap past sends the batch itself, at the end
            // of a record. The clock is read only every so many calls.
            if (gapMs > 0 && ++unchecked >= CHECKED_EVERY)
            {
                unchecked = 0;
                if (elapsed(gapMs))
                {
                    flush();
                    return undefined;
                }
            }
            soon();
            return undefined;
        },

        recorded: soon,

        /** @param {string} detail */
        lost: detail=>on.divergence?.('graphics', detail, 'loss'),

        /**
         * A range the call being recorded reads and could not lend: read where it lies, its
         * frames kept there until the fence that waits for it. Said in the open record, whose
         * end may wait already.
         *
         * @param {number} address @param {number} length
         * @param {string} [kind] @param {string} [why]  not lent, in a report's words
         */
        unlent(address, length, kind = '', why = ''){
            sent.unlent += length;
            fencing.why ||= why;
            fencing.kind ||= kind;
            fencing.bytes += length;
            const kept = keepFrames(address, length);
            if (kept === null)
            {
                return;
            }
            keptFrames.push(kept.letGo);
            if (kept.missing > 0)
            {
                on.divergence?.('graphics', `${kept.missing} frames of ${length} bytes at 0x${
                    address.toString(16)} a call hands over could not be brought back from the`
                    + ' disk for the graphics worker, nor lent: they are read as zeros', 'loss');
            }
        },

        hear: hearUntil,
        /** The program runs one frame ahead of the played side at the most from now on. */
        near(){
            framesAhead = Math.min(framesAhead, 1);
        },
        lockGiven: ()=>on.lockGiven?.(),
        lockTouched: ()=>on.lockTouched?.(),

        /**
         * Returns once the played side has played everything recorded so far, so
         * what a call could not lend it has read: the batch sent, its answer waited
         * for on this thread, a loss said past `FENCE_MS`. Never inside a record.
         */
        fence(){
            try
            {
                if (back.taking())
                {
                    // The word it would wait for lies behind the one being heard.
                    on.divergence?.('graphics', 'a call made as the graphics worker is heard'
                        + ' hands over what could not be lent: the program goes on over bytes it'
                        + ' may not have read', 'loss');
                    return;
                }
                waitFenced(askFence());
            }
            finally
            {
                letGoKept();
            }
        },

        takeBack,

        /** Takes what the played side has said by now, for a poll that finds nothing yet. */
        heard(){
            if (!ended && !failure)
            {
                back.drain();
            }
        },

        /** @param {(counts: import('./replay.js').OcclusionCount[]) => void} listener */
        hearCounts(listener){
            countListeners.push(listener);
        },

        /**
         * Settles once the played side has answered every diagnostics ask
         * made so far, or has stopped: a reader that asked once and waits
         * for this reads what the device said of that moment rather than
         * of the ask before -- the first of which has nothing to say.
         *
         * @param {number} [deadline]  The report's absolute Cellar deadline.
         * @returns {Promise<void>}
         */
        answered(deadline = Infinity){
            const until = asked;
            if (ended || failure || told >= until)
            {
                return Promise.resolve();
            }
            flush();
            // The ring can deliver an answer while flush waits for room.
            if (ended || failure || told >= until)
            {
                return Promise.resolve();
            }
            return new Promise(resolve=>{
                /** @type {typeof listening[number]} */
                const entry = { until, resolve, timer: null };
                if (deadline !== Infinity)
                {
                    entry.timer = timerAt(deadline, ()=>{
                        const at = listening.indexOf(entry);
                        if (at >= 0)
                        {
                            heard(at);
                        }
                    });
                }
                listening.push(entry);
            });
        },

        /** Sends what the turn has made so far. */
        flush,

        /**
         * The guest's memory grew: `length` bytes at `at` of the run's memory, which every call
         * begun after this is read in (`KIND.GREW`). Kept until one is: a growth is met in the
         * middle of an access to that memory, where nothing may wait for room in the ring.
         *
         * @param {number} at @param {number} length
         */
        grew(at, length){
            grownAt = at;
            grownTo = length;
        },

        /** A call's record is begun, after the growth said before it. */
        writing(){
            if (open === 0)
            {
                order?.next(sender);
            }
            if (open === 0 && grownTo > 0)
            {
                const length = grownTo;
                grownTo = 0;
                flush();
                out.grew(grownAt, length);
            }
            if (open === 0 && lender?.mustSend())
            {
                flush();
            }
            if (open === 0 && lender && lender.leaving() > 0)
            {
                if (lender.unsent())
                {
                    flush();
                }
                lender.giveHeard();
            }
            open++;
        },

        /**
         * The program goes to another root of its (`order.js`): what that one is told is played
         * after all this one was.
         *
         * @param {number} number
         * @returns {boolean} false where nothing can wait for this one
         */
        passes(number){
            if (open > 0 || ended || failure || out.closed())
            {
                return false;
            }
            flush();
            out.mark(number, KIND.PASSED);
            return true;
        },

        /** What this root is told from now on is played after `number`. @param {number} number */
        follows(number){
            flush();
            out.mark(number, KIND.FOLLOWS);
        },

        /** Takes what the played side has said and not been read yet. */
        take: ()=>back.drain(),

        /** The same by a turn of the run loop, which an answer that cannot be read does not end:
         * it stops this side, as it does where the answers are served. */
        listen(){
            if (ended || failure)
            {
                return 0;
            }
            try
            {
                return back.drain();
            }
            catch (e){
                unreadable(e);
                return 0;
            }
        },

        /**
         * Ends both rings once the played side has played everything recorded: what it plays
         * with - this process's cache, its memory - has to outlive that. One that does not in
         * `leaveMs` is left, and said.
         *
         * @returns {Promise<void>}
         */
        async finish(){
            if (serve && !ended && !failure)
            {
                const number = askFence();
                const late = await new Promise(resolve=>{
                    const limit = timerAt(deadlineOf(leaveMs), ()=>resolve(true));
                    leaving = ()=>{
                        if (fenced >= number || failure || ended)
                        {
                            limit.clear();
                            resolve(false);
                        }
                    };
                    leaving();
                });
                leaving = null;
                if (late)
                {
                    on.divergence?.('graphics', 'the graphics worker did not finish what the'
                        + ' process drew before it ended: its last frames may be lost', 'loss');
                }
            }
            this.close();
            await serving;
        },

        /** Whether it was closed here: nothing recorded from then on is played. */
        ended: ()=>ended,
        /** What the played side's diagnostics said last. */
        reported: ()=>diagnostics,
        /** Why the played side stopped before its end, or null. */
        stopped: ()=>failure,

        /**
         * Ends both rings: the played side ends the root, and nothing more comes back. The
         * ring of calls once this side's wait on the other is over: the played side gives
         * their places back as it finds that one closed, and a wait counted off in the next
         * root's bell there left it asleep at an answer.
         */
        close(){
            if (ended)
            {
                return;
            }
            // Before the rings: the played side gives its places back once they close.
            grants?.finish();
            ended = true;
            order?.left(sender);
            letPass(Infinity);
            if (sampleAt >= 0)
            {
                run?.give(sampleAt);
            }
            hear();
            lender?.close();
            letGoKept();
            back.close();
            leaving?.();
            if (serving)
            {
                serving.then(()=>out.close());
                return;
            }
            out.close();
        },

        /** Whether it was closed here, or both rings by the other side. */
        closed: ()=>ended || (out.closed() && back.closed()),
        /** @param {() => void} whom  told that the played side lacks a client range it was named */
        onUnkept(whom){
            unkept = whom;
        },

        /** How many presents the played side still owes. */
        behind: ()=>presents - presented,

        /**
         * The batches sent so far, their bytes, what publishing them cost
         * this thread, and the ring's records, parts and waits for room (`openRingOut`).
         */
        sent: ()=>({ ...sent, aheadTextures: sentQuiet.textures, aheadBytes: sentQuiet.bytes,
            ...out.figures() }),
        /** What the recording sends of its own before a draw asks. @param {typeof sentQuiet} figures */
        quietly(figures){
            sentQuiet = figures;
        },
        /** The fences by why (`FencedFor`). */
        fencedFor: ()=>fencedFor,

        /** What the played side said back so far, by type. */
        received: ()=>({ ...received }),

        /**
         * A recording lent guest bytes where they lie (`lending.js`): what the
         * calls read for, or what the call handed over (`unlocked`, `dynamic`, `writes`).
         *
         * @param {string} of @param {number} bytes
         */
        lent(of, bytes){
            lentBy[of] = (lentBy[of] ?? 0) + bytes;
        },

        /** The bytes lent, by what they were lent for. */
        lentBy: ()=>({ ...lentBy }),

        /**
         * A recording's draw check (`checkDraws`), read for a report.
         *
         * @param {() => import('./draw-check.js').DrawCheckFigures} figures
         */
        checking(figures){
            drawChecks.push(figures);
        },

        /** What the draw checks of the recordings over this channel found. */
        drawChecks: ()=>drawChecks.map(figures=>figures()),

        /**
         * The program was told an occlusion count.
         *
         * @param {number} ms @param {number} polls @param {number} asks @param {boolean} beside
         * @param {number} sentAfter @param {number} trip
         * @param {import('./replay.js').OcclusionEvent[]} [events]
         */
        counted(ms, polls, asks, beside, sentAfter, trip, events){
            if (events)
            {
                occlusionTrace.push(events);
                if (occlusionTrace.length > OCCLUSION_TRACED)
                {
                    occlusionTrace.shift();
                }
            }
            occlusion.sentAfterMs += sentAfter;
            occlusion.tripMs += trip;
            occlusion.counted++;
            occlusion.ms += ms;
            occlusion.maxMs = Math.max(occlusion.maxMs, ms);
            occlusion.polls += polls;
            occlusion.asks += asks;
            occlusion.beside += beside ? 1 : 0;
            const bound = OCCLUSION_BOUNDS.findIndex(limit=>ms < limit);
            occlusion.under[bound < 0 ? OCCLUSION_BOUNDS.length - 1 : bound]++;
        },

        /**
         * A count the program issued again before it was told.
         *
         * @param {number} ms @param {number} polls @param {number} asks
         * @param {import('./replay.js').OcclusionEvent[]} events
         */
        abandoned(ms, polls, asks, events){
            abandoned.count++;
            abandoned.ms += ms;
            abandoned.maxMs = Math.max(abandoned.maxMs, ms);
            abandoned.polls += polls;
            abandoned.asks += asks;
            abandoned.trace.push(events);
            if (abandoned.trace.length > OCCLUSION_TRACED)
            {
                abandoned.trace.shift();
            }
        },

        /** The occlusion counts told so far; see `occlusion` above. */
        occlusion: ()=>({ ...occlusion, ms: Math.round(occlusion.ms),
            abandoned: { ...abandoned, ms: Math.round(abandoned.ms),
                maxMs: Math.round(abandoned.maxMs), trace: abandoned.trace.slice() },
            maxMs: Math.round(occlusion.maxMs), sentAfterMs: Math.round(occlusion.sentAfterMs),
            tripMs: Math.round(occlusion.tripMs), under: occlusion.under.slice(),
            trace: occlusionTrace.slice() }),

        /** @param {string} name @param {number} bytes */
        recordedCall(name, bytes){
            const entry = byMethod.get(name);
            if (entry)
            {
                entry.count++;
                entry.bytes += bytes;
            }
            else
            {
                byMethod.set(name, { count: 1, bytes });
            }
        },

        /** The calls recorded so far by method, the most bytes first. */
        methodBytes: ()=>[...byMethod].map(([name, { count, bytes }])=>({ name, count, bytes }))
            .sort((a, b)=>b.bytes - a.bytes),

        /**
         * The diagnostics asked of the played side and those it answered, as
         * "told/asked": a device table that stops changing while frames go on
         * is told here whether its answers stopped coming back.
         */
        answers: ()=>`${told}/${asked}`,

        /** An owned snapshot for diagnostics only. */
        phases: ()=>ended || failure || !sample || sample[FRAME.BATCHES] < 0 ? null : {
            'batch-read': { count: sample[FRAME.BATCHES], ms: sample[FRAME.READ],
                selfMs: sample[FRAME.SELF] },
            'batch-sweep': { count: sample[FRAME.SWEEPS], ms: sample[FRAME.SWEEP] },
        },

        /**
         * How far the played side's GPU ran behind its presents, as it said
         * with its last diagnostics; null before, and where nothing bounds it.
         */
        latency: ()=>latency,
        /** What the played side compared with the rings where they lie, as it said last. */
        ringCheck: ()=>ringCheck,

        /**
         * The bytes the worker's device holds, said with every frame it presents, and when it was
         * heard: null before the first.
         */
        deviceBytes: ()=>(sample === null || sample[FRAME.BYTES_AT] < 0 ? null : {
            buffers: { bytes: sample[FRAME.BUFFER_BYTES] },
            textures: { bytes: sample[FRAME.TEXTURE_BYTES] }, at: sample[FRAME.BYTES_AT] }),

        /** What the worker's device held with its last diagnostics, or null. */
        gpuMemory: ()=>gpuMemory,

        /** What the worker's device took of DXT blocks, or null before it said. */
        blockCompression: ()=>blockCompression,

        /**
         * The graphics worker's buffers of a megabyte or more as its last
         * diagnostics listed them (`system/buffers.js`), or null where it
         * lists none.
         */
        buffers: ()=>diagnostics?.buffers ?? null,

        /** The calls waited on, by name, with the milliseconds they took. */
        waits: ()=>Object.fromEntries([...waits].map(([name, sum])=>[name, {
            count: sum.count, ms: Math.round(sum.ms), maxMs: Math.round(sum.maxMs),
            queuedMs: Math.round(sum.queuedMs), heldMs: Math.round(sum.heldMs),
            backMs: Math.round(sum.backMs),
        }])),
    };
    return sender;
}

/**
 * Milliseconds on a clock both threads read alike: each thread's own clock
 * starts when that thread did.
 */
const shared = ()=>(typeof performance === 'undefined' ? Date.now()
    : ORIGIN + performance.now());
/** When this thread's clock started: read once, each reading is a number on the heap. */
const ORIGIN = typeof performance === 'undefined' ? 0 : performance.timeOrigin;
export { shared as sharedNow };

/** @typedef {ReturnType<typeof import('./direct3d.js').playedDirect3D>} Played */

/**
 * The played side.
 *
 * @param {Object} options
 * @param {Pick<Played, 'read' | 'play' | 'spent'>
 *     & Partial<Pick<Played, 'figures' | 'counts'>>} options.played
 * @param {RootRings} options.rings
 * @param {boolean} [options.serve]  batches are played as they come; false leaves them to
 *     `take`, for a caller that drives both sides itself
 * @param {(buffer: ArrayBufferLike, start: number, length: number) => void} [options.seen]
 *     told of each batch before it is played, where it lies (a capture's)
 * @param {(at: number, length: number) => void} [options.grew]  told the guest's memory
 *     grew (the sender's `grew`), before any batch sent after it is played
 * @param {() => FrameLatencyState} [options.latency]  the bound the played device's
 *     presents wait on, where it has one
 * @param {() => any} [options.gpuMemory]  what the worker's device holds (`ledger.js`)
 * @param {() => Float64Array | null} [options.holding]  the bytes of the device's buffers and
 *     textures as they stand, said with every present (`ledger.js`)
 * @param {(write: (value: number) => void) => void} [options.times]
 *     writes frames, time to queue and GPU time, in order (`latency.js`)
 * @param {(() => void) | null} [options.whileFull]  what this thread serves while the ring
 *     back has no room: nothing on the graphics thread, whose sender reads it on its own; a
 *     test driving both sides in one thread reads it there
 * @param {import('./ring.js').GatherRun | null} [options.run]  the run's memory, where a
 *     batch that came in parts is gathered
 * @param {(name: string, kind?: string) => void} [options.did]  told of each call ended and of
 *     each batch come (`worker-watch.js`)
 * @param {{ name: string }} [options.doing]  where the call being played is named
 * @param {ReturnType<typeof createPassed> | null} [options.order]  of the process's roots
 * @param {() => Promise<void> | null} [options.room]  asked after each batch: what the next
 *     waits for, where the device has too much under way
 */
export function createReceiver({ played, rings, serve = true, seen = ()=>{}, grew = ()=>{},
    latency, gpuMemory, holding = ()=>null, times, whileFull = null, run = null,
    did = ()=>{}, doing = { name: '' }, order = null, room = ()=>null })
{
    let presented = 0;
    /** Whether the reading stopped for what the call played last still reads. */
    let stopped = false;
    /** What this side says goes back through the root's ring, built in place. */
    const say = openRingOut(rings.replies, { identity: run?.identity, strings: SAID_STRINGS,
        replies: run, whileFull });
    let failed = false;
    /** @param {unknown} error */
    const fail = error=>{
        if (failed || say.closed())
        {
            return;
        }
        failed = true;
        owed.length = 0;
        // Only the played side has the stack of the failing call.
        say.fail({ type: 'failed', message: error instanceof Error
            ? `${error.message}\n${error.stack ?? ''}` : String(error) }, shared());
    };
    /**
     * What there was no memory of the run's to keep for a program that does not read, each written
     * again in its order. What the ring holds whole waits for the program alone; a longer one for
     * memory too, `since` when, and not for ever. `lose`: what it is, where the program can do
     * without it.
     *
     * @type {{ write: (given: any) => void, given: any, lose: string, since: number,
     *     why: unknown }[]}
     */
    const owed = [];
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let looking;
    /**
     * @param {typeof owed[number]} one
     * @returns {boolean}  whether it is over: written, lost, or the root failed by it
     */
    const wrote = one=>{
        try
        {
            one.write(one.given);
            return true;
        }
        catch (e){
            return refusedIt(one, e);
        }
    };
    /** @param {typeof owed[number]} one @param {unknown} e  what its writing threw */
    const refusedIt = (one, e)=>{
        if (!refusedRoom(e))
        {
            fail(e);
            return true;
        }
        if (!one.lose)
        {
            one.since = say.refusedLong() ? Math.min(one.since, shared()) : Infinity;
            one.why = e;
            return tooLate(one);
        }
        one.write = lossOf(`${one.lose} is lost: the bottle has no memory for it`);
        one.lose = '';
        return wrote(one);
    };
    /** The word of a loss, to be written in its answer's place. @param {string} detail */
    const lossOf = detail=>()=>{
        say.writer.value({ type: 'divergence', api: 'graphics', severity: 'loss', detail },
            NO_REF);
        say.publish(KIND.VALUE, shared);
    };
    /**
     * Whether the root fails, `one` having waited for memory too long.
     *
     * @param {typeof owed[number]} one
     */
    const tooLate = one=>{
        if (shared() - one.since < GATHER_ROOM_MS)
        {
            return false;
        }
        fail(one.why);
        return true;
    };
    const payOwed = ()=>{
        looking = undefined;
        while (owed.length > 0 && !say.closed())
        {
            const over = owed[0].since === Infinity || say.roomAgain() ? wrote(owed[0])
                : tooLate(owed[0]);
            if (!over)
            {
                looking = setTimeout(payOwed, GATHER_LOOK_MS);
                return;
            }
            owed.shift();
        }
        owed.length = 0;
    };
    /**
     * Writes one reply, or owes it. Nothing is made for one that goes.
     *
     * @param {(given: any) => void} write  may run again, its record given up whole
     * @param {any} given  what it is handed
     * @param {string} [lose]  what it is, where the program can do without it
     */
    const tell = (write, given, lose = '')=>{
        /** @type {unknown} */
        let refused = null;
        if (owed.length === 0)
        {
            try
            {
                write(given);
                return;
            }
            catch (e){
                refused = e;
            }
        }
        const one = { write, given, lose, since: Infinity, why: null };
        if (refused === null || !refusedIt(one, refused))
        {
            owed.push(one);
            looking ??= setTimeout(payOwed, GATHER_LOOK_MS);
        }
    };
    /**
     * Each kind of message's place on the wire: one with the keys it had the
     * time before goes as its shape's number and its values (`Site`).
     *
     * @type {Map<string, import('./wire.js').Site>}
     */
    const sites = new Map();
    /** @param {any} message */
    const writeMessage = message=>{
        const kind = String(message?.type);
        let site = sites.get(kind);
        if (!site)
        {
            site = createSite();
            sites.set(kind, site);
        }
        say.writer.value(message, NO_REF, 0, site);
        say.publish(KIND.VALUE, shared);
    };
    /** @param {any} message */
    const post = message=>{
        // The root ended: what it would say has no one to hear it.
        if (failed || say.closed())
        {
            return;
        }
        tell(writeMessage, message, message?.type === 'diagnostics'
            ? 'the graphics worker\'s part of a report' : '');
    };
    const direct = rings.write ? requestWrites(rings.write, (request, address, length)=>{
        post({ type: 'place', request, address, length });
        return !say.deferred();
    }, ()=>post({ type: 'written' }), undefined, run?.identity?.id) : null;
    /** @type {WorkerPhases} */
    const phases = { 'batch-read': { count: 0, ms: 0, selfMs: 0 },
        'batch-sweep': { count: 0, ms: 0 } };
    const measured = import.meta.BOTTLIFY_DIAGNOSTICS !== false;
    /** Presents finish in their order, whatever order their answers settle in.
     * @type {Promise<void> | null} */
    let presents = null;
    let outstanding = 0;
    let immediate = 0;

    /** @param {any} call @param {any} answered @param {number} queued @param {number} began */
    const reply = (call, answered, queued, began)=>{
        // Taken now: the call is the reader's, read into again by the next
        // record, and an answer may come later.
        const serial = call.serial;
        /** @param {import('./replay.js').PlayedAnswer} settled */
        const send = settled=>post({ type: 'answer', serial,
            answer: crossable(settled.answer), outs: crossable(settled.outs),
            counts: settled.counts, queued, held: shared() - began, at: shared() });
        if (answered instanceof Promise)
        {
            answered.then(send, fail);
        }
        else
        {
            send(answered);
        }
    };

    // Count and flags, then five phase words and three latency words where measured, and what
    // the device holds. It can append three totals and its last frame in the order of the log's
    // own columns.
    /** @param {number} number  the present's */
    const writePresent = number=>{
        const { writer } = say;
        writer.u32(number);
        const held = holding();
        writer.u32((measured ? times ? 3 : 1 : 0) | (held ? 4 : 0));
        if (measured)
        {
            const read = phases['batch-read'];
            const sweep = phases['batch-sweep'];
            writer.f64(read.count);
            writer.f64(read.ms);
            writer.f64(read.selfMs);
            writer.f64(sweep.count);
            writer.f64(sweep.ms);
            times?.(writer.f64);
        }
        if (held)
        {
            writer.f64(held[0]);
            writer.f64(held[1]);
        }
        const figures = played.figures?.();
        if (figures)
        {
            writer.f64(figures.draws);
            writer.f64(figures.gpuFrames);
            writer.f64(figures.gpuMs);
            if (figures.last)
            {
                for (let i = 0; i < LAST_FRAME_COLUMNS.length; i++)
                {
                    writer.f64(figures.last[LAST_FRAME_COLUMNS[i]]);
                }
            }
        }
        say.publish(KIND.PRESENT, shared);
    };
    const shown = ()=>{
        if (failed || say.closed())
        {
            return;
        }
        tell(writePresent, ++presented);
    };
    const complete = ()=>{
        if (--outstanding === 0)
        {
            presents = null;
        }
        shown();
    };
    /** @param {any} held  what the played present holds its caller on, if anything */
    const present = held=>{
        if (!presents && !(held instanceof Promise))
        {
            immediate++;
            return;
        }
        outstanding++;
        const done = presents ? presents.then(()=>held) : held;
        presents = done.then(complete, fail);
    };

    /**
     * The batch being played, one at a time: the reading waits for it where an answer still
     * views its bytes. `queued` and `began`, for what an answer says of its time; `taking`
     * until `playBatch` returns, and `given` once nothing played from it views its bytes.
     */
    const batch = { queued: 0, sentAt: 0, taking: false, given: false };
    /** The rings read where they lie too, once one is told of (`ring-reads.js`).
     * @type {{ check: ReturnType<typeof createRingCheck>, memory: () => Uint8Array } | null} */
    let ring = null;
    /** @param {any} call */
    const ringWord = call=>{
        const handle = /** @type {{ memory: WebAssembly.Memory }} */ (/** @type {unknown} */ (run)).memory;
        if (ring === null)
        {
            let bytes = new Uint8Array(0);
            ring = { check: createRingCheck(), // cold: once a root
                memory: ()=>(bytes = viewReaching(bytes, handle, reached)) };
        }
        const words = call.batch;
        const at = words.getUint32(call.lentAt, true) * 4;
        const from = words.getUint32(call.lentAt + 8, true);
        const to = words.getUint32(call.lentAt + 12, true);
        if (call.serial === RING.THROUGH)
        {
            readThrough(handle, at, words.getUint32(call.lentAt + 4, true) * 4, from, to);
            return;
        }
        reached = Math.max(reached, at + to);
        ring.check.lies(at, to);
    };
    let reached = 0;
    /** @param {any} call  the reader's, filled again by the next record */
    const playCall = call=>{
        if (call.op === OP.FENCE)
        {
            post({ type: 'fenced', serial: call.serial });
            return undefined;
        }
        if (call.op === OP.RING)
        {
            ringWord(call);
            return undefined;
        }
        if (ring !== null && call.m === 'commands')
        {
            const other = ring.check.run(ring.memory(), call.a[0], call.a[2] ?? 0,
                call.a[3] ?? call.a[0].byteLength);
            other !== null && post({ type: 'divergence', api: 'graphics', severity: 'loss',
                detail: `a ring read where it lies: ${other}` });
        }
        // A call the caller waits for may be answered later, filling
        // its arguments then: they must outlive the batch's bytes.
        if (call.wait !== WAIT.NONE && call.a)
        {
            ownViews(call.a);
        }
        const began = call.wait === WAIT.ANSWER ? shared() : 0;
        doing.name = call.m ?? 'a member';
        const answer = played.play(call);
        did(doing.name);
        if (call.m === 'diagnostics')
        {
            post({ type: 'diagnostics', diagnostics: crossable(answer),
                phases: measured ? phases : undefined, latency: latency?.(),
                gpuMemory: gpuMemory?.(), ringCheck: ring?.check.figures ?? null });
        }
        else if (call.wait === WAIT.ANSWER)
        {
            reply(call, answer, batch.queued, began);
        }
        else if (call.wait === WAIT.PACED)
        {
            present(answer);
        }
        return !failed;
    };
    const batchGiven = ()=>{
        batch.given = true;
        if (!batch.taking)
        {
            calls.resume();
        }
    };
    const batchSpent = ()=>{
        const full = room();
        if (full)
        {
            full.then(batchGiven);
            return;
        }
        batchGiven();
    };

    /**
     * Plays a batch: the `length` bytes at `start` of the buffer - the ring's, or a borrowed
     * gather range - sent at `sentAt`. Answers whether nothing played from it views its bytes
     * any longer; where something does, the reading goes on (`resume`) once it does not.
     *
     * @param {ArrayBufferLike} buffer @param {number} start @param {number} length
     * @param {number | undefined} sentAt
     * @returns {boolean}
     */
    const playBatch = (buffer, start, length, sentAt)=>{
        if (failed)
        {
            return true;
        }
        did(stopped ? doing.name : '', stopped ? 'no reading, bytes still read by '
            : 'nothing to read');
        const arrived = shared();
        batch.sentAt = sentAt ?? arrived;
        batch.queued = arrived - batch.sentAt;
        batch.given = false;
        batch.taking = true;
        try
        {
            const swept = played.read(buffer, playCall, length, start);
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
            {
                const ms = shared() - arrived;
                const read = phases['batch-read'];
                read.count++;
                read.ms += ms;
                read.selfMs += ms - (swept ?? 0);
                if (swept !== undefined)
                {
                    phases['batch-sweep'].count++;
                    phases['batch-sweep'].ms += swept;
                }
            }
        }
        catch (e){
            fail(e);
        }
        // The last call's timing includes this batch. Finish these before
        // letting a later batch into the reader.
        while (immediate > 0)
        {
            immediate--;
            shown();
        }
        played.spent(buffer, batchSpent);
        batch.taking = false;
        stopped = !batch.given;
        return batch.given;
    };

    /** The root's ring of calls, read as its records come. */
    const calls = openRingIn(rings.calls, (kind, buffer, start, length, number, sentAt, words)=>{
        if (kind === KIND.GREW)
        {
            const at = start - words.byteOffset;
            grew(words.getFloat64(at, true), words.getFloat64(at + 8, true));
            return true;
        }
        if (kind === KIND.PASSED)
        {
            order?.passed(number);
            return true;
        }
        if (kind === KIND.FOLLOWS)
        {
            return order?.follows(number, ()=>calls.resume()) ?? true;
        }
        if (kind !== KIND.BATCH)
        {
            return true;
        }
        seen(buffer, start, length);
        return playBatch(buffer, start, length, sentAt);
    }, run);
    // What stops the reading is said to the sender, not only its ring closed.
    // And it begins once whoever made this has it: what the ring holds already asks it when it
    // was sent (`sentAt`) and says by it what it has to (`post`).
    const serving = serve ? Promise.resolve().then(()=>calls.serve()).catch(e=>{
        fail(e);
        throw e;
    }) : Promise.resolve();

    let countsDue = false;
    return {
        /**
         * The GPU has given an occlusion count: what the played device now
         * holds goes to the sender, once for every count in the turn.
         */
        counted(){
            if (countsDue || failed || !played.counts)
            {
                return;
            }
            countsDue = true;
            queueMicrotask(()=>{
                countsDue = false;
                const counts = played.counts?.() ?? [];
                if (counts.length > 0)
                {
                    post({ type: 'counts', counts });
                }
            });
        },

        /**
         * Says something to the sender unasked, as the played device does
         * of what it wrote outside a call or where it parted from Windows.
         */
        post,

        /**
         * Send pixels before the reply releases the waiting program.
         * @param {number} address @param {Uint8Array} bytes
         */
        writeBack(address, bytes){
            if (failed || say.closed() || direct?.(address, bytes))
            {
                return;
            }
            try
            {
                if (owed.length > 0)
                {
                    throw new NoRoom('a read back', bytes.length, 'not-ready');
                }
                say.writer.writeBack(address, bytes);
                say.publish(KIND.WRITE_BACK, shared);
            }
            catch (e){
                if (!refusedRoom(e))
                {
                    throw e;
                }
                // Its bytes are the GPU's, mapped for this call alone.
                post({ type: 'divergence', api: 'graphics', severity: 'loss',
                    detail: `${bytes.length} bytes read back are lost: the bottle has no memory`
                        + ' to keep them until the program reads' });
            }
        },

        /** Takes what the sender has sent and not been read yet. */
        take: ()=>calls.drain(),

        /** Whether a batch sent is not played yet, or held by an answer still to come. */
        unread: ()=>calls.unread(),
        released: calls.released,

        /** Finish the batches published before the run paused, including deferred presents. */
        async playedThrough(){
            for (;;)
            {
                calls.drain();
                const pending = calls.released();
                if (!pending)
                {
                    return presents;
                }
                await pending;
            }
        },

        /**
         * When the calls being played were sent, on their thread's clock: a Present sends its
         * batch at once, so as it is played that is when the program presented.
         */
        sentAt: ()=>batch.sentAt,

        /** Settles once the root's ring of calls is closed and read to its end. */
        served: ()=>serving,

        /** Ends both rings. @param {() => void} [returned] */
        close(returned){
            clearTimeout(looking);
            owed.length = 0;
            let sides = 2;
            const released = ()=>{
                if (!--sides)
                {
                    returned?.();
                }
            };
            say.close(released);
            calls.close(released);
        },

        /** Whether the ring of calls is closed, by either side: nothing more comes. */
        closed: ()=>calls.closed(),
    };
}
