/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a device's guest routines read and write without crossing into the
 * host, and the host's side of it.
 *
 * A program of this era sets render states, transforms and textures hundreds
 * of times a frame, draws between them, and locks and unlocks a buffer around
 * every draw; every one was a crossing into the host -- a trap, a dispatch and
 * a return. So the setters and the draws are guest code (`commandCode`) that
 * writes the call into a command ring of the device's, and the host makes the
 * calls, in order, through the device's own methods, on its way into any
 * method of its own. The order is what a block of latest values cannot keep
 * and a draw that waits needs. Space in the ring is taken with `lock
 * cmpxchg`, and a record counts once its length, written last, is there, so
 * two threads may share one device's ring.
 *
 * The getters that run in the guest -- GetRenderState, and Direct3D 9's
 * GetTransform and GetTextureStageState -- answer from the device's block.
 * The command routines of their setters write the value there as they record
 * the call, and the host writes what it changes on its own -- at creation,
 * after a reset, after a state block is applied, after MultiplyTransform --
 * so that the block holds what the device holds.
 *
 * A buffer's storage is guest memory already, so a lock in the guest is an
 * address handed back and a range remembered, and an unlock is the buffer's
 * block appended to a ring in the device's block. The host replays each
 * remembered lock and unlock against the real buffer when it next looks,
 * before it makes the calls the command ring holds, so a draw there meets the
 * bytes the program wrote. A lock the guest holds across a crossing is
 * mirrored as a lock the host holds, so a second lock, through either path,
 * is refused the way the real interface refuses it; and while the ring holds
 * a draw, a lock that may overwrite what the draw reads is the host's, which
 * makes the draw first.
 *
 * A texture's level is one surface however often it is asked for, so its
 * pointer sits in the texture's own block and GetSurfaceLevel in the guest
 * reads it there. What such a call owes is a reference, and a reference
 * cannot be taken without the host -- so the guest counts them and the host
 * charges the count before any reference of that texture is read or given
 * back.
 *
 * Nothing is taken on the guest's word. A record the routines could not have
 * written is refused, a call the device refuses was answered D3D_OK in the
 * guest and is reported as a divergence, and while a state block records --
 * when every call has to reach the host as it is made -- the host raises a
 * flag every routine checks first, and leaves to the trap.
 */

import { openTape } from '@bottlify/cellar/advanced';
import { LateAnswer } from '../../../system/late-answer.js';
import { NumberList } from '../internal/number-list.js';
import { GuestSpan } from '../internal/guest-span.js';
import { D3DPOOL, D3DUSAGE, FORMAT_INFO, surfacePitch } from '../d3d8/constants.js';
import {
    BOUND, BUFFER, COMMAND, COMMAND_RING_BYTES, COMMAND_SLACK, COUNT_STATE, D3DDMAPSAMPLER,
    D3DFMT_D24S8, D3DLOCK_DISCARD,
    D3DLOCK_NOOVERWRITE, D3DLOCK_READONLY, D3DUSAGE_DYNAMIC, D3DUSAGE_RENDERTARGET,
    DEVICE_RING_BYTES, DRAW, FLAG_DRAW_STALE, FLAG_SLOW_PATH, FLAG_STALE, HELD_HOST, HELD_WAIT_MS,
    LEVEL, LOCK_IN_PLACE, PAGE, PAGES, QUERY, SHADOW, SURFACE, TEXTURE, VERTEX_BUFFER7, WORLD_SLOT,
    WORLD_TYPE, replayedFlags, transformSlot, transformType,
} from './block.js';
import { D3DCREATE_MIXED_VERTEXPROCESSING, RECT_BYTES, usagesOf } from './routines/command.js';
import { indexedBytes } from '../d3d8/commands.js';
import { APART } from './apart.js';
import { bufferRules } from './buffer-rules.js';
import { ringTally } from './ring-tally.js';
import { createRingHand, ringReads } from '../remote/ring-reads.js';
import { TEB64_GL_CONTEXT, TEB_GL_CONTEXT } from './routines/assemble.js';
import { ANSWERED_TRANSFORMS } from './routines/getters.js';
import { transformInto } from './structs.js';

/** @typedef {import('../../../system/port.js').Port} GuestPort */
/** @typedef {import('../internal/guest-span.js').ByteSource} ByteSource */
/** @typedef {NonNullable<ReturnType<typeof openTape>>} Tape */

/** @param {GuestPort} guest @param {number} block @param {number} value */
function spareIndex(guest, block, value){
    const base = block + BUFFER.SPARES;
    for (let i = 0; i < BUFFER.SPARE_COUNT; i++)
    {
        if (guest.u32(base + i * 4) === value)
        {
            return i;
        }
    }
    return -1;
}

/**
 * Writes an empty command ring into a block: `ring` is pages of its own,
 * zeroed so that a length is only ever a finished record's.
 *
 * @param {number} block @param {number} ring @param {GuestPort} guest
 * @param {number} [bytes]  its size
 */
export function placeCommandRing(block, ring, guest, bytes = COMMAND_RING_BYTES){
    guest.fill(ring, 0, bytes);
    guest.set32s(block + SHADOW.COMMANDS, [ring, bytes]);
}

/**
 * Points a thread's routines at the block of the OpenGL context current on it, 0 for none: the
 * one writer of that word. They ask nothing of the block but that it is there
 * (`threadPrologue`), so one with no ring, or that wants the host's way, is not shown: its calls
 * stay the host's.
 *
 * @param {GuestPort} guest @param {number} teb @param {number} block
 * @returns {boolean} whether the block is one a routine may write
 */
export function pointThread(guest, teb, block){
    const ready = block === 0 || (guest.u32(block + SHADOW.COMMANDS) !== 0
        && guest.u32(block + SHADOW.COMMAND_BYTES) !== 0
        && (guest.u32(block + SHADOW.FLAGS) & FLAG_SLOW_PATH) === 0);
    const at = teb + (guest.pointerSize === 8 ? TEB64_GL_CONTEXT : TEB_GL_CONTEXT);
    guest.set32(at, ready ? block : 0);
    return ready;
}

const nothing = ()=>{};

/**
 * A device's lock (`SHADOW.HELD`) as the host takes it: once, however deep
 * its calls into one another go, the host being one thread; a routine on
 * another executor may hold it for some instructions, and one held past
 * `HELD_WAIT_MS` (a thread put off inside it: the program's memory is read before
 * it is taken) is taken from it, said.
 * Let go with an atomic store, as a routine's own is: what the host wrote
 * under it is there for the routine that takes it next; a routine that found
 * it taken wrote its mark over the host's, so the word is cleared whatever
 * it holds.
 *
 * @param {GuestPort} guest
 * @param {() => number} heldAt  the lock's word, 0 while the device has no block
 * @param {(detail: string) => void} refuse
 * @param {() => number} [pumpMemory]  page requests served or -1 at shutdown
 * @param {import('../remote/read-back.js').Outside} [outside]  what a wait is made by: between two
 *     looks at the word any frame may go, as the routine may wait for one
 */
export function deviceLock(guest, heldAt, refuse, pumpMemory, outside = wait=>wait()){
    /** Takes that found a routine holding it, the time they waited, and those that broke it. */
    const waits = { count: 0, ms: 0, broken: 0 };
    let holds = 0;
    let waiting = false;
    const hold = ()=>{
        if (waiting)
        {
            throw new Error('device lock: re-entered while waiting for the guest');
        }
        const at = heldAt();
        if (holds !== 0 || at === 0 || guest.compareExchange32(at, 0, HELD_HOST) === 0)
        {
            holds++;
            return;
        }
        const from = performance.now();
        let pumpAt = from;
        let deadline = from + HELD_WAIT_MS;
        let granted = false;
        waiting = true;
        try
        {
            while (guest.compareExchange32(at, 0, HELD_HOST) !== 0)
            {
                const now = performance.now();
                if (pumpMemory && now >= pumpAt)
                {
                    // A guest waiting for us to release a page cannot finish
                    // its routine. Never serve a trap or step the scheduler.
                    const served = pumpMemory();
                    outside(nothing);
                    if (served < 0 || heldAt() !== at)
                    {
                        throw new Error('device lock: wait cancelled');
                    }
                    pumpAt = performance.now() + 0.25;
                    if (served > 0 && !granted)
                    {
                        // Allow the resumed guest to finish, but traffic on
                        // unrelated executors cannot extend a stale lock forever.
                        granted = true;
                        deadline = pumpAt + HELD_WAIT_MS;
                        continue;
                    }
                }
                if (now > deadline)
                {
                    // A guest that faulted out of a routine may never return.
                    // Do not write over a release during the last service.
                    const held = guest.load32(at);
                    if (held === 0 || guest.compareExchange32(at, held, HELD_HOST) !== held)
                    {
                        continue;
                    }
                    waits.broken++;
                    refuse(`a routine held the device past ${HELD_WAIT_MS} ms`
                        + ' -- a thread that faulted inside one: taken from it');
                    break;
                }
            }
            holds++;
        }
        finally
        {
            waiting = false;
            waits.count++;
            waits.ms += performance.now() - from;
        }
    };
    const letGo = ()=>{
        const at = heldAt();
        if (--holds !== 0 || at === 0)
        {
            return;
        }
        for (let was = guest.u32(at); ;)
        {
            const seen = guest.compareExchange32(at, was, 0);
            if (seen === was)
            {
                break;
            }
            was = seen;
        }
    };
    return {
        hold,
        letGo,
        /**
         * `work` with the lock held.
         *
         * @template T @param {() => T} work @returns {T}
         */
        holding: work=>{
            hold();
            try
            {
                return work();
            }
            finally
            {
                letGo();
            }
        },
        /**
         * `work` with the lock held where it is free now, else nothing: for work no call
         * waits on, which a later look does as well. A routine holding the lock may be
         * stopped on a held page its executor asks this thread about, and a wait here
         * answers nothing until the hold is broken. Answers whether `work` ran.
         *
         * @param {() => void} work @returns {boolean}
         */
        whenFree: work=>{
            if (waiting)
            {
                return false;
            }
            const at = heldAt();
            if (holds === 0 && at !== 0 && guest.compareExchange32(at, 0, HELD_HOST) !== 0)
            {
                return false;
            }
            holds++;
            try
            {
                work();
            }
            finally
            {
                letGo();
            }
            return true;
        },
        waits,
    };
}

/** The word of a record its length is in. */
const LENGTH_WORD = COMMAND.BYTES >>> 2;

/** The bytes read of a command ring that are cleared together. */
const CLEARED_AT_ONCE = 64 * 1024;

/** @typedef {{ shared?: () => Uint8Array | null,
 *     placedRun?: (address: number, length: number) => number,
 *     unpinRun?: (address: number, length: number) => void }} PlacedMemory */

/**
 * The RAM's words, and which of them is the first of a span that lies there whole and stays,
 * for a reader to read by place. Null where it is to be read through the memory: no RAM is
 * shared, or the span lies apart, could not be held, or nothing tells where it lies.
 *
 * @param {PlacedMemory} memory @param {number} address @param {number} length
 * @returns {{ words: Int32Array, at: number } | null}
 */
export function wordsInPlace(memory, address, length){
    // Where it lies first: finding a frame may show more of the RAM.
    const at = memory.placedRun?.(address, length) ?? -1;
    if (at < 0)
    {
        return null;
    }
    const ram = memory.shared?.() ?? null;
    if (ram === null || (at & 3) !== 0 || (ram.byteOffset & 3) !== 0
        || ram.byteLength < at + length)
    {
        memory.unpinRun?.(address, length);
        return null;
    }
    return { words: new Int32Array(ram.buffer, ram.byteOffset, ram.byteLength >>> 2),
        at: at / 4 };
}

/**
 * The host's end of a command ring (`commandCode`): what the guest wrote into
 * it since the host last read it, handed to `take` in order -- every record
 * whose length is there, up to the first one a routine has taken the space
 * for and not yet finished. The host zeroes what it read as soon as it is made,
 * so that a length is only ever a finished record's, and starts the ring over
 * once it has read everything up to a head near the end: a ring zeroed there,
 * whole, held the program's thread a megabyte at a time. The head is the guest's.
 *
 * @param {Object} deps
 * @param {number} deps.block @param {number} deps.ring
 * @param {GuestPort} deps.guest
 * @param {(records: ByteSource) => number} deps.take  makes the calls, says how many
 * @param {(detail: string) => void} deps.refuse
 * @param {number} [deps.bytes]  the ring's size, `COMMAND_RING_BYTES` unless given
 * @param {number} [deps.slack]  more than its longest record, `COMMAND_SLACK` unless given
 * @param {() => Uint8Array | null} [deps.shared]  the RAM over shared memory, byte 0 at
 *     address 0 (the memory layer's `shared`): the block and the ring read where they
 *     lie, the records handed on as the RAM's own bytes
 * @param {(address: number, length: number) => number} [deps.placedRun]  where a span lies
 *     whole until `unpinRun`, or -1 for a split range or one that cannot be held
 * @param {(address: number, length: number) => void} [deps.unpinRun]
 * @param {() => WebAssembly.Memory | null} [deps.ringMemory]  the memory the RAM is a part of: Rust
 *     finds the whole records then and clears what was read, and any thread may ask how far it is
 * @param {number} [deps.marks]  where the block has the reader's words for that
 * @param {(wait: () => boolean) => boolean} [deps.outside]  how a wait for it is made
 * @param {boolean} [deps.farRead]  the graphics worker reads the ring too, behind this
 * @param {number} [deps.plays]  a word of the block that counts the plays with draws in them
 *     (`SHADOW.PLAYS`): other APIs' blocks have words of their own there
 */
export function createCommandReader(deps){
    const { block, ring, guest, take, refuse, plays, marks = -1,
        bytes = COMMAND_RING_BYTES, slack = COMMAND_SLACK } = deps;
    /**
     * Where the block and the ring lie in shared memory, each whole and held there, or both are
     * read through the memory: a window of the memory per word read was the largest share of the
     * engine's garbage in a menu of Doom 3. A shared buffer is never taken back, and one the
     * memory grew into holds every byte it held.
     *
     * @type {{ words: Int32Array, at: number } | null}
     */
    let blockIn = null;
    /** @type {Int32Array | null} */
    let ramWords = null;
    let blockWords = 0;
    let ringWords = 0;
    /** How long the worker is waited for as a ring ends, in ms. */
    const FAR_MS = 10_000;
    /** The ring as Rust reads it, null where this does (`openTape`). @type {Tape | null} */
    let tape = null;
    /** Where the worker reads it too. @type {import('../remote/ring-reads.js').RingHand | null} */
    let hand = null;
    /** The ring's bytes there, one view for every take. @type {Uint8Array | null} */
    let ringBytes = null;
    /**
     * Looks for them where they are not held yet: as the reader is made, and again each time the
     * ring starts over, since frames that lay apart or found no room may do by then.
     */
    const place = ()=>{
        const [ofBlock, ofRing] = [wordsInPlace(deps, block, SHADOW.SIZE),
            wordsInPlace(deps, ring, bytes)];
        if (ofBlock && ofRing)
        {
            blockIn = ofBlock;
            blockWords = ofBlock.at;
            ringWords = ofRing.at;
            ramWords = ofRing.words;
            ringBytes = new Uint8Array(ramWords.buffer, ramWords.byteOffset + ringWords * 4, bytes);
            const memory = marks < 0 ? null : deps.ringMemory?.() ?? null;
            const words = ofBlock.words.byteOffset + blockWords * 4;
            tape = memory && openTape({ memory, at: ringBytes.byteOffset, bytes, slack,
                head: words + SHADOW.COMMAND_HEAD, marks: words + marks,
                limit: words + SHADOW.COMMAND_BYTES });
            hand = tape && memory && deps.farRead
                ? createRingHand(memory, tape, ringBytes.byteOffset, words + marks) : null;
            deps.outside && hand?.waitsBy(deps.outside);
            return;
        }
        if (ofBlock)
        {
            deps.unpinRun?.(block, SHADOW.SIZE);
        }
        if (ofRing)
        {
            deps.unpinRun?.(ring, bytes);
        }
    };
    place();
    /**
     * A word of the block, and one of the ring, by its byte there: by
     * its place in the RAM, since an address past 2^30 is a number made at each read.
     *
     * @param {number} at
     */
    const blockWord = at=>(ramWords !== null
        ? Atomics.load(ramWords, blockWords + (at >>> 2)) >>> 0 : guest.u32(block + at));
    /** @param {number} at */
    const ringWord = at=>(ramWords !== null
        ? Atomics.load(ramWords, ringWords + (at >>> 2)) >>> 0 : guest.u32(ring + at));
    let tail = 0;
    /**
     * How far the ring is zero again. A record not written yet has no length, so what was read
     * is cleared before the ring starts over: in pieces, not whole in one frame, and not at
     * each take, whose addresses are numbers made anew on the way to the memory.
     */
    let cleared = 0;
    let taken = 0;
    /** The first value `SHADOW.DRAWS_PENDING` was lowered from since `raised` was asked. */
    let raised = 0;
    /**
     * The records being taken, named by their place: the ring is one, and what reads them
     * keeps none of them past `take`. One of its own for a take made inside another.
     */
    const span = new GuestSpan(guest, ring, 0);
    /** Where the unread records' words lie, the ring read through the memory, and if they do. */
    /** @type {{ words: Int32Array, at: number }} */
    const unread = { words: new Int32Array(0), at: 0 };
    let together = false;
    /** Before `lengthAt` of `count` unread words. @param {number} count */
    const findUnread = count=>{
        if (ramWords !== null)
        {
            unread.words = ramWords;
            unread.at = ringWords + (tail >>> 2);
        }
        together = ramWords !== null || guest.placedWords(ring + tail, count, unread);
    };
    /**
     * The length in words of the record `at` words into the unread ones, read in order as the
     * routines publish it with `xchg`: the record's words and what the program wrote before
     * the call are seen after it.
     *
     * @param {number} at
     */
    const lengthAt = at=>(together ? Atomics.load(unread.words, unread.at + at + LENGTH_WORD)
        : guest.load32(ring + tail + (at + LENGTH_WORD) * 4)) >>> 2;
    /**
     * How many of the `available` unread words whole records are. Each record's length first, each
     * an atomic read of the routine's `xchg`, and its words after: on a host that reorders stores
     * (arm64) a plain read could find a length whose record, or the vertices the program wrote
     * before the call, were not there yet.
     *
     * @param {number} available
     */
    const wholeByWords = available=>{
        let whole = 0;
        findUnread(available);
        while (whole < available)
        {
            const length = lengthAt(whole);
            if (length === 0)
            {
                break;
            }
            if (length < (COMMAND.ARGS >>> 2) || whole + length > available)
            {
                refuse('a command record the routines could not have written');
                return available;
            }
            whole += length;
        }
        return whole;
    };
    /** How many of the unread words whole records are, by Rust. @param {Tape} of
     * @param {number} available */
    const wholeByTape = (of, available)=>{
        const end = of.whole(tail);
        if ((end & 1) === 0)
        {
            return (end - tail) >>> 2;
        }
        refuse('a command record the routines could not have written');
        return available;
    };
    /** Whether the longest record had no room after the last take, the worker a round behind. */
    let full = false;
    /**
     * All before `tail` is read, or handed on. With no room for the longest record after it the
     * program's calls are the host's: it waits for no worker, and each of them looks again.
     *
     * @param {Tape} of
     */
    const goOn = of=>{
        const next = hand === null ? of.done(tail) : of.turn(tail);
        full = (next & 1) !== 0;
        // Asked that every call come to the host: none finds room.
        bufferRules.on && hand !== null && guest.set32(block + SHADOW.COMMAND_BYTES, 0);
        ringReads.full += next & 1;
        tail = next & ~1;
        hand?.look();
    };
    let reading = false;
    let closed = false;
    /** @param {number} length */
    const takeSpan = length=>{
        if (reading)
        {
            return take(new GuestSpan(guest, ring + tail, length, ringBytes, tail));
        }
        reading = true;
        try
        {
            span.address = ring + tail;
            span.place = tail;
            span.within = ringBytes;
            span.length = length;
            span.hand = hand;
            hand?.begins(tail, tail + length);
            const made = take(span);
            // Not where one threw: those records are taken again.
            hand?.ends();
            return made;
        }
        catch (e){
            if (hand?.isSent() && tape !== null)
            {
                // But the worker was given them, and makes them zeros.
                hand.ends();
                tail += length;
                goOn(tape);
            }
            throw e;
        }
        finally
        {
            reading = false;
        }
    };
    return {
        /**
         * @param {() => void} [before]  run once the ring is found to hold calls,
         *     before they are made
         */
        take(before){
            const pending = blockWord(SHADOW.DRAWS_PENDING);
            if (pending !== 0)
            {
                raised ||= pending;
                // Lowered before the head is read: a draw written after this
                // raises it again, and one before it is read now.
                guest.set32(block + SHADOW.DRAWS_PENDING, 0);
                if (plays !== undefined)
                {
                    guest.set32(block + plays, blockWord(plays) + 1);
                }
            }
            const head = blockWord(SHADOW.COMMAND_HEAD);
            if (head === tail)
            {
                // Full when last looked at, it may have room since: the worker read on.
                full && tape !== null && goOn(tape);
                hand?.look();
                return;
            }
            // Raised on another thread since: by a record this take may read.
            raised ||= blockWord(SHADOW.DRAWS_PENDING);
            if (head < tail || head > bytes)
            {
                refuse('the command ring\'s head went back');
                tail = head;
                cleared = Math.min(cleared, tail);
                return;
            }
            const available = (head - tail) >>> 2;
            const whole = tape === null ? wholeByWords(available) : wholeByTape(tape, available);
            // And by those found whole since.
            raised ||= blockWord(SHADOW.DRAWS_PENDING);
            if (whole > 0)
            {
                before?.();
                // The whole batch, for state reconciliation. Calls may re-enter memory, so its
                // address is passed, and its place where that is kept (`wordsInPlace`).
                taken += takeSpan(whole * 4);
            }
            tail += whole * 4;
            if (tape !== null)
            {
                goOn(tape);
                return;
            }
            const over = tail === head && head > bytes - slack;
            if (over || tail - cleared >= CLEARED_AT_ONCE)
            {
                guest.fill(ring + cleared, 0, tail - cleared);
                cleared = tail;
            }
            if (over)
            {
                // A routine between reading the head and taking its space finds
                // the head moved and takes it again, from the start. One on
                // another executor may have taken space since the head was read
                // here: the head goes back only from where it was read, as one
                // compare-and-swap, and otherwise the next take starts it over.
                if (guest.compareExchange32(block + SHADOW.COMMAND_HEAD, head, 0) === head)
                {
                    tail = 0;
                    cleared = 0;
                    if (ramWords === null && !closed)
                    {
                        place();
                    }
                }
            }
        },
        /** `then` once no draw the worker has to make reads the storage at `base`.
         * @param {number} base @param {() => void} then */
        whenRead: (base, then)=>(hand === null ? then() : hand.whenRead(base, then)),
        /** Whether something was raised that `raised` has not been asked of. */
        doubted: ()=>raised !== 0,
        /** The same with what the records not taken yet have raised. */
        pending: ()=>raised !== 0 || blockWord(SHADOW.DRAWS_PENDING) !== 0,
        /** What the routines raised before the takes since this was last asked, 0 for nothing. */
        raised(){
            const was = raised;
            raised = 0;
            return was;
        },
        /** How many calls the ring has carried. */
        taken: ()=>taken,
        /** The RAM's words and the first of the block's, null while it is read by its address. */
        blockInPlace: ()=>blockIn,
        /**
         * The ring is over: its memory may move and be given back, which its owner does next -
         * but where this is false: the worker writes there still.
         *
         * @param {(wait: () => boolean) => boolean} [outside]  how a wait for it is made
         */
        close(outside = wait=>wait()){
            closed = true;
            if (hand !== null && !hand.over(FAR_MS, outside))
            {
                refuse('the graphics worker reads the ring still: its memory is not given back');
                return false;
            }
            hand = null;
            if (ramWords !== null)
            {
                deps.unpinRun?.(block, SHADOW.SIZE);
                deps.unpinRun?.(ring, bytes);
                blockIn = ramWords = ringBytes = span.within = tape = null;
            }
            return true;
        },
        /** The bytes of records written and not taken yet. */
        waiting(){
            const head = blockWord(SHADOW.COMMAND_HEAD);
            return head > tail && head <= bytes ? head - tail : 0;
        },
        /**
         * Whether a word of the records waiting passes `test`: an object's
         * pointer among them, which a record that binds it holds.
         *
         * @param {(word: number) => boolean} test
         */
        holds(test){
            const head = blockWord(SHADOW.COMMAND_HEAD);
            if (head <= tail || head > bytes)
            {
                return false;
            }
            const count = (head - tail) >>> 2;
            for (let at = 0; at < count; at++)
            {
                if (test(ringWord(tail + at * 4)))
                {
                    return true;
                }
            }
            return false;
        },
        /**
         * How many finished records wait in the ring for the host's next
         * entry: a program that writes a ring's worth and ends without one
         * leaves them there.
         */
        queued(){
            const head = blockWord(SHADOW.COMMAND_HEAD);
            if (head <= tail || head > bytes)
            {
                return 0;
            }
            const count = (head - tail) >>> 2;
            let records = 0;
            findUnread(count);
            for (let at = 0; at < count;)
            {
                const length = lengthAt(at);
                if (length < (COMMAND.ARGS >>> 2))
                {
                    break;
                }
                records++;
                at += length;
            }
            return records;
        },
    };
}

/**
 * @typedef {Object} ShadowBuffer
 * @property {number} base        Where its bytes are in guest memory.
 * @property {number} length
 * @property {number} type        D3DRTYPE, which says which interface it is published as.
 * @property {number} refCount
 * @property {boolean} [destroyed]  whether nothing keeps it, the device's binding included
 * @property {number} [usage]     D3DUSAGE, of which DYNAMIC says it may be held locked while drawn.
 * @property {() => number} release
 * @property {(offset: number, size: number, out: null, flags?: number) => number
 *     } Lock
 * @property {() => number} Unlock
 * @property {number[]} [storages]  a dynamic one's, the first the one it was made with
 * @property {() => number} [AddStorage]  one more of its length (`d3d8/storages.js`)
 * @property {(read: boolean) => void} [readInPlace]  told whether a draw the graphics worker has
 *     to make reads the storage it is on
 * @property {(address: number) => number} [Rename]
 * @property {(address: number) => boolean} [DropStorage]  one of them given back
 * @property {(left: number) => void} [renamed]  told by the device that it moved off a
 *     storage, the ring's `Buffer.Rename` made
 */

/**
 * Whether nobody can read a resource any more: the program's last reference went, and the device
 * binds it nowhere. A bound one lives on with a count of zero, its locks answered and drawn from.
 *
 * @param {{ refCount: number, destroyed?: boolean }} resource
 */
const isGone = resource=>resource.refCount <= 0 && resource.destroyed !== false;

/** No display mode written (`SHADOW.MODE`). */
const NO_MODE = Object.freeze([0, 0, 0, 0]);
/** What plays a ring where the caller names nothing. */
const UNNAMED = 'another host call';

/**
 * What an answer still to come is met with, kept for the next: a frame's present is one, and a
 * closure made for each was most of what it left.
 *
 * @typedef {{ shadow: { settled: () => void } | null | undefined, args: number[] | undefined,
 *     report: ((value: any, args: number[]) => void) | undefined, met: (value: any) => any
 *     }} Meeting
 */
/** @type {Meeting[]} */
const meetings = [];
/** @returns {Meeting} */
const newMeeting = ()=>{
    /** @type {Meeting} */
    const one = { shadow: null, args: undefined, report: undefined, met(value){
        const { shadow, args, report } = one;
        one.shadow = null;
        one.args = undefined;
        one.report = undefined;
        meetings.push(one);
        shadow?.settled();
        if (report && args)
        {
            report(value, args);
        }
        return value;
    } };
    return one;
};

/**
 * `settledAfter` for an answer still to come. Apart from it, as the function that waits
 * holds its caller's arguments on the heap, and a call answered at once made them too.
 *
 * @param {Promise<any>} answer
 * @param {{ settled: () => void } | null | undefined} shadow
 * @param {number[]} [args] @param {(value: any, args: number[]) => void} [report]
 */
const settledLater = (answer, shadow, args, report)=>{
    const one = meetings.pop() ?? newMeeting();
    one.shadow = shadow;
    one.args = args;
    one.report = report;
    return answer instanceof LateAnswer ? answer.ahead(one.met) : answer.then(one.met);
};

/**
 * Plays the guest's commands, then the host call; its answer refreshes the mirror first.
 * @template T
 * @param {{ sync: (why?: string) => void, settled: () => void } | null | undefined} shadow
 * @param {(...args: any[]) => T} call
 * @param {any} [device] @param {number[]} [args]  a device method and its arguments
 * @param {(value: any, args: number[]) => void} [report]  the answer, after the mirror is current
 * @param {string} [why]  the call's name, for the tally of what plays the ring
 * @returns {T}
 */
export function settledAfter(shadow, call, device, args, report, why){
    shadow?.sync(why);
    const answer = args ? call(device, args) : call();
    if (!shadow && !report)
    {
        return answer;
    }
    if (answer instanceof Promise)
    {
        return /** @type {T} */ (/** @type {unknown} */ (settledLater(answer, shadow, args,
            report)));
    }
    shadow?.settled();
    if (report && args)
    {
        report(answer, args);
    }
    return answer;
}

/**
 * A host entry first plays what the guest recorded. Its getters and draws
 * can then rely on the same state as the guest's. One of a method nothing recorded has to do
 * with (`apart.js`) is made as it is, and the ring goes on.
 *
 * @param {Record<string, (device: any, args: number[]) => any>} methods
 * @param {(device: any) => { sync: (why?: string) => void,
 *     settled: () => void } | null | undefined} shadowOf
 * @param {(name: string, value: any, args: number[]) => void} refused
 */
export function syncedMethods(methods, shadowOf, refused){
    return Object.fromEntries(Object.entries(methods).map(([name, method])=>{
        /** @param {any} value @param {number[]} args */
        const report = (value, args)=>refused(name, value, args);
        if (APART.has(name))
        {
            /** @param {any} device @param {number[]} args */
            const apart = (device, args)=>settledAfter(null, method, device, args, report);
            return [name, apart]; // cold: as the method tables are made
        }
        /** @param {any} device @param {number[]} args */
        const call = (device, args)=>settledAfter(shadowOf(device), method, device, args, report,
            name);
        return [name, call];
    }));
}

/**
 * The publisher already owns the live devices. A pointer stops naming
 * a ring on Release. Reissuing it puts the new device last.
 *
 * @param {(pointer: number) => { drain: (least: number) => boolean } | null} ringAt
 */
export function createDeviceRings(ringAt){
    /** @type {number[]} */
    const pointers = [];
    return {
        /** @param {number} pointer */
        add(pointer){
            const old = pointers.indexOf(pointer);
            if (old >= 0)
            {
                pointers.splice(old, 1);
            }
            pointers.push(pointer);
        },
        /** @param {number} least  bytes a ring must hold to be played */
        drain(least){
            let played = 0;
            for (let index = 0; index < pointers.length; index++)
            {
                const ring = ringAt(pointers[index]);
                if (ring)
                {
                    played += ring.drain(least) ? 1 : 0;
                }
                else
                {
                    pointers.splice(index, 1);
                    index--;
                }
            }
            return played;
        },
    };
}

/**
 * @typedef {Object} ShadowTexture
 * @property {number} levels
 * @property {boolean} [cube]
 *
 * @typedef {Object} ShadowLevel  A level the guest locks (`attachLevel`).
 * @property {{ refCount: number, destroyed?: boolean }} level  the surface or volume
 * @property {object} family  the texture it is a level of, or the surface itself: a device
 *     context held on one of them is every level's lock
 * @property {(box: { left: number, top: number, right: number, bottom: number,
 *     front: number, back: number } | null, flags: number) => number} lock
 *     the host's lock of it, with the box the guest's named or none
 * @property {() => number} unlock
 * @property {boolean} hostLocked
 * @property {number} base  where its bytes are
 * @property {boolean} slow  the guest never locks it: compressed, or a target
 *
 * @typedef {Object} ShadowDevice
 * @property {(state: number, out: { value?: number }) => number} GetRenderState
 * @property {(type: number, out: { matrix?: ArrayLike<number> }) => number} GetTransform
 * @property {(stage: number, type: number, out: { value?: number }) => number
 *     } GetTextureStageState
 * @property {(out: { viewport?: any }) => number} [GetViewport]
 * @property {(out: { rect?: ScissorRect }) => number} [GetScissorRect]
 * @property {(out: { parameters?: any }) => number} [GetCreationParameters]
 * @property {(sampler: number, type: number, out: { value?: number }) => number
 *     } [GetSamplerState]
 * @property {(write: RingWriter) => void} [ringState]
 *
 * @typedef {{ left: number, top: number, right: number, bottom: number }} ScissorRect
 * @typedef {(visit: (token: number, draws: boolean) => void) => void} VisitBlocks
 *
 * @typedef {Object} RingWriter  What the guest checks a command against.
 * @property {(drawable: number, width: number, height: number, planes: number,
 *     cooperative: number, elsewhere: number) => void} draw
 * @property {(table: number, value: number, takes?: (value: number) => boolean) => void} validate
 *     a value the device took for its value alone, and which of the others it still takes
 * @property {(pairs: readonly [number, number][]) => void} strides
 * @property {(visit: VisitBlocks) => void} blocks
 * @property {(vertex: number, pixel: number) => void} shaders
 * @property {(target: any, depth: any) => void} targets
 * @property {(rect: ScissorRect) => void} scissor
 * @property {(on: boolean) => void} software
 * @property {(moves: number) => boolean} rebound  whether the bindings are to be said again, as
 *     the count of how often they moved is not the one they were last said at
 * @property {(place: number, object: any) => void} bound  what is bound at a place (`BOUND`)
 * @property {(stream: number, offset: number, stride: number) => void} streamPlace
 * @property {(base: number) => void} baseVertex
 * @property {(fvf: number) => void} vertexFormat
 */

/**
 * @typedef {Object} ShadowCommands
 * @property {(records: ByteSource) => number} take  makes the calls a run of
 *     whole records holds, in order, and says how many it made
 */

/**
 * @typedef {Object} ShadowDeps
 * @property {(bytes: number) => number} allocate     Guest memory.
 * @property {(address: number) => void} [free]  where it goes back (`close`)
 * @property {GuestPort} guest  the guest's memory: the block's words read in
 *     place, nothing kept past the call that read it
 * @property {(address: number, length: number) => number} [placedRun]  where a span
 *     lies whole in the shared RAM until `unpinRun`, or -1 (the frame table's place)
 * @property {(address: number, length: number) => void} [unpinRun]
 * @property {() => WebAssembly.Memory | null} [ringMemory]  the memory the RAM is a part of
 * @property {() => Uint8Array | null} [shared]  the RAM over shared memory, byte 0 at
 *     address 0: the command ring read where it lies (`createCommandReader`)
 * @property {() => number} [pumpMemory]  answer page requests of a lock holder
 * @property {import('../remote/read-back.js').Outside} [outsideFrames]  the memory layer's
 * @property {ShadowDevice} device
 * @property {(place: number, object: any) => number} [boundPointer]  the pointer the program
 *     holds the object bound at a place (`BOUND`) by, zero for one it was never handed
 * @property {(surface: any) => number} [surfacePointer]  zero until handed to the program
 * @property {(surface: any) => number} [countCell]  zero for a count held by the host
 * @property {(api: string, detail: string, severity?: 'loss') => void} [divergence]
 * @property {string} [name]  The device interface a refusal names.
 * @property {ShadowCommands} [commands]  The methods the device's command
 *     ring carries (`commandCode`), and how the host makes one: a device
 *     without them gets no ring.
 * @property {ShadowPhases} [phases]  Where `sync`'s time is accounted.
 * @property {number} [ringBytes]  The command ring's size, `DEVICE_RING_BYTES` unless
 *     given: a gate that fills it many times over gives a smaller one.
 */

/**
 * The phases `sync` opens, inside the host call it runs at the start of
 * (`bridge`'s `innerPhase`): `begin` answers 0 when the call is not one being
 * timed, and `end` takes what `begin` answered.
 *
 * @typedef {Object} ShadowPhases
 * @property {(name: string) => number} begin
 * @property {(name: string, weight: number) => void} end
 */

/** A storage no DISCARD needed through so many frames goes back (`giveBackIdle`). */
const SPARE_FRAMES = 120;

/**
 * The host's side of one device's block.
 *
 * @param {ShadowDeps} deps
 */
export function createShadow(deps){
    // Twice as long where the worker plays it in place, which is some frames behind.
    const ringBytes = deps.ringBytes ?? DEVICE_RING_BYTES * (ringReads.place ? 2 : 1);
    const { device } = deps;
    // Nothing timed in a production bundle, and no phase looked for.
    const phases = import.meta.BOTTLIFY_DIAGNOSTICS !== false ? deps.phases ?? null : null;
    const name = deps.name ?? 'IDirect3DDevice8';
    let address = 0;
    let refused = 0;
    let slow = false;
    let hostDraws = 0;
    /** The guest's lock and unlock counts, as the last entry that settled a buffer read them. */
    let lockCalls = 0;
    let unlockCalls = 0;
    /**
     * The buffers with a block, by block address, with whether the host
     * holds a lock on the buffer to mirror one the guest holds.
     *
     * `free`: whether nothing but the program held it at its last AddRef or Release (`syncFor`).
     *
     * @type {Map<number, { buffer: ShadowBuffer, hostLocked: boolean, free: boolean,
     *     read?: boolean, spares: number[] | null,
     *     idle: number }>}
     */
    const blocks = new Map();
    /** @type {WeakMap<object, number>} */
    const blockOf = new WeakMap();
    /**
     * The blocks of buffers the guest has locked and unlocked itself: the ones
     * that can be held locked in the guest across a host entry.
     *
     * @type {Set<number>}
     */
    const lockedInGuest = new Set();
    /** Locks the host took and let go of in a block (`noteLocked`), beside the routines' counts. */
    let hostTaken = 0;
    let hostReleased = 0;
    /**
     * The host's buffer locks by what sent them past the routine: the buffer
     * already locked, a lock for reading, a lock but NOOVERWRITE alone under
     * a draw the ring held (`pending`) or, with none, while the host holds
     * a lock of it (`lent`, the block's word), and any other case (the device's lock
     * busy, a bad range, no block).
     */
    const hostLocks = { locked: 0, readonly: 0, pending: 0, lent: 0, other: 0 };
    /**
     * The guest's moves of a buffer onto another storage the device has made
     * (`leftBehind`), the storages the host gave buffers for them, and the
     * buffers whose replay waited for the ring's move (`renamedPending`).
     */
    const moved = { host: 0, back: 0, made: 0, storages: 0, deferred: 0 };
    /**
     * Locks the guest held across a host entry with a draw in the ring: those
     * replayed, and a dynamic buffer's left to its draws (`flushHeld`).
     */
    const heldReplays = { replayed: 0, left: 0 };
    /**
     * The host's level locks, as `hostLocks` the buffers': a level with no
     * block yet (the first two of each, and a cube's face), one the guest
     * never locks (`slow`), one a device context is held on (`busy`), one
     * locked already (`held`), one a draw the ring held may sample
     * (`pending`), and any other case. By kind too
     * (`hostLevelKinds`: width x height, format, usage, pool), for the most
     * frequent few.
     */
    const hostLevelLocks = { unplaced: 0, slow: 0, busy: 0, held: 0, pending: 0, other: 0 };
    /** @type {Map<string, number>} */
    const hostLevelKinds = new Map();
    /** The textures with a block. @type {WeakMap<object, { block: number }>} */
    const textureBlocks = new WeakMap();
    /**
     * The levels the guest locks, by their blocks (`attachLevel`), until their texture goes.
     *
     * @type {Map<number, ShadowLevel>}
     */
    const levels = new Map();
    /** @type {WeakMap<object, number>} */
    const levelBlocks = new WeakMap();
    /**
     * The textures, or surfaces of their own, a device context is held on:
     * their levels' locks are the host's, which refuses them while it is.
     *
     * How many of these keep each so.
     *
     * @type {WeakMap<object, number>}
     */
    const busyFamilies = new WeakMap();
    /** The surfaces with a block. @type {WeakMap<object, number>} */
    const surfaceBlocks = new WeakMap();
    /** @type {WeakMap<object, number>} */
    const queryBlocks = new WeakMap();
    /** The textures surfaces are levels of, numbered (`SURFACE.CONTAINER`). @type {WeakMap<object, number>} */
    const containerNumbers = new WeakMap();
    let containersNumbered = 0;
    /** Resource blocks are carved from pages of their own, for the same reason as the device's. */
    const pool = { at: 0, left: 0 };
    /** Those of resources that went, by their size, for the next of it. @type {Map<number, number[]>} */
    const spare = new Map();
    /**
     * What a texture, a surface or a query has here, for `forget`: each block of its own or of
     * its levels, with the object it is kept by and its size.
     *
     * @type {WeakMap<object, { block: number, size: number, of: object }[]>}
     */
    const blocksOf = new WeakMap();
    /** Resources let go of by a record of the ring being taken, forgotten once it is. @type {any[]} */
    const leaving = [];
    /** The command ring's bytes in guest memory, 0 for none, and how far the host has read it. */
    let commands = 0;
    /** Whether the ring is being taken: a mirror written from inside does not take it again. */
    let taking = false;

    const { guest } = deps;
    /** The heap's blocks the device's memory lies in, as the heap gave them (`close`). */
    /** @type {number[]} */
    const spans = [];
    /** The blocks of `adoptBuffer`, whose memory is not this device's. @type {Set<number>} */
    const adopted = new Set();
    /** Whether the device is over: nothing is placed for it again. */
    let closed = false;
    /** @param {number} bytes @returns {number} a page-aligned span, or 0 */
    const allocatePage = bytes=>{
        // Two pages, so that a whole page is ours whichever boundary the
        // allocation straddles.
        const span = deps.allocate(bytes + PAGE);
        if (span !== 0)
        {
            spans.push(span);
        }
        // Unsigned: a block above 2 GB is a key of the host's maps, and the
        // guest hands it back as the unsigned word it reads.
        return span === 0 ? 0 : ((span + PAGE - 1) & ~(PAGE - 1)) >>> 0;
    };
    /** @param {number} bytes @returns {number} a span out of the resource pages, or 0 */
    const carve = bytes=>{
        if (closed)
        {
            return 0;
        }
        const again = spare.get(bytes)?.pop();
        if (again !== undefined)
        {
            guest.fill(again, 0, bytes);
            return again;
        }
        if (pool.left < bytes)
        {
            pool.at = allocatePage(PAGE);
            pool.left = pool.at === 0 ? 0 : PAGE;
            if (pool.at === 0)
            {
                return 0;
            }
        }
        const block = pool.at;
        pool.at += bytes;
        pool.left -= bytes;
        return block;
    };
    /** @param {number} block @param {number} size */
    const giveBlock = (block, size)=>{
        const kept = spare.get(size);
        if (kept === undefined)
        {
            spare.set(size, [block]);
            return;
        }
        kept.push(block);
    };
    /** `block`, carved for `of`, is a resource's until that goes. @param {object} resource
     * @param {number} block @param {number} size @param {object} [of] */
    const keepFor = (resource, block, size, of = resource)=>{
        const own = blocksOf.get(resource);
        const one = { block, size, of };
        if (own === undefined)
        {
            blocksOf.set(resource, [one]);
            return;
        }
        own.push(one);
    };
    /**
     * A resource whose last reference went, the ring played: nothing names it any more, neither
     * the program nor a record, and its blocks are the next one's.
     *
     * @param {any} resource  a buffer, a texture, a surface of its own or a query
     */
    const forgetNow = resource=>{
        const buffer = blockOf.get(resource);
        if (buffer !== undefined)
        {
            blockOf.delete(resource);
            blocks.delete(buffer);
            lockedInGuest.delete(buffer);
            renamedPending.delete(buffer);
            if (!adopted.delete(buffer))
            {
                giveBlock(buffer, BUFFER.SIZE);
            }
            return;
        }
        for (const { block, size, of } of blocksOf.get(resource) ?? [])
        {
            levels.delete(block);
            levelBlocks.delete(of);
            surfaceBlocks.delete(of);
            giveBlock(block, size);
        }
        blocksOf.delete(resource);
        textureBlocks.delete(resource);
        queryBlocks.delete(resource);
    };
    /** @param {string} api @param {string} detail */
    const refuse = (api, detail)=>{
        refused++;
        deps.divergence?.(api, detail);
    };

    const lock = deviceLock(guest, ()=>(address === 0 ? 0 : address + SHADOW.HELD),
        detail=>refuse(`${name}::lock`, detail), deps.pumpMemory, deps.outsideFrames);
    const { holding } = lock;
    const heldWaits = lock.waits;

    // The host writes what the getters in the guest read: what the device
    // holds, so that the block agrees with the device before the guest reads
    // it, and again whenever the host changed state on its own.

    /** @param {number} state @param {{ value?: number }} [out] */
    const renderStateOf = (state, out = {})=>{
        out.value = 0;
        return device.GetRenderState(state, out) === 0 ? out.value >>> 0 : null;
    };

    const mirrorRenderStates = ()=>{
        const out = {};
        let valid = 0;
        for (let state = 0; state < SHADOW.RENDER_STATE_COUNT; state++)
        {
            const answered = renderStateOf(state, out);
            guest.set32(address + SHADOW.RENDER_STATES + state * 4, answered ?? 0);
            if (answered !== null)
            {
                valid |= 1 << (state & 31);
            }
            if ((state & 31) === 31)
            {
                guest.set32(address + SHADOW.RENDER_STATE_VALID + (state >>> 5) * 4, valid);
                valid = 0;
            }
        }
    };

    const mirrorTransforms = ()=>{
        for (let slot = 0; slot < SHADOW.TRANSFORM_SLOTS; slot++)
        {
            transformInto(guest, address + SHADOW.TRANSFORMS + slot * 64, device,
                transformType(slot), true);
        }
    };

    /** @param {number} stage @param {number} type @param {{ value?: number }} [out] */
    const stageStateOf = (stage, type, out = {})=>{
        out.value = 0;
        return device.GetTextureStageState(stage, type, out) === 0 ? out.value >>> 0 : 0;
    };

    const mirrorStageStates = ()=>{
        const out = {};
        let at = address + SHADOW.STAGE_STATES;
        for (let stage = 0; stage < SHADOW.STAGE_COUNT; stage++)
        {
            for (let type = 0; type < SHADOW.STAGE_STATE_STRIDE; type++, at += 4)
            {
                guest.set32(at, stageStateOf(stage, type, out));
            }
        }
    };

    /** @param {number} type */
    const refreshTransform = type=>{
        const slot = transformSlot(type);
        if (address === 0 || slot < 0)
        {
            return;
        }
        transformInto(guest, address + SHADOW.TRANSFORMS + slot * 64, device, type);
    };

    const mirrorViewport = ()=>{
        /** @type {{ viewport?: { X: number, Y: number, Width: number, Height: number,
         *     MinZ: number, MaxZ: number }, depthWords?: [number, number] }} */
        const out = {};
        if (typeof device.GetViewport !== 'function' || device.GetViewport(out) !== 0
            || !out.viewport)
        {
            return;
        }
        const { X, Y, Width, Height, MinZ, MaxZ } = out.viewport;
        const at = address + SHADOW.VIEWPORT;
        guest.set32(at, X);
        guest.set32(at + 4, Y);
        guest.set32(at + 8, Width);
        guest.set32(at + 12, Height);
        if (out.depthWords)
        {
            // Preserve a signalling NaN without passing it through a number.
            guest.set32(at + 16, out.depthWords[0]);
            guest.set32(at + 20, out.depthWords[1]);
        }
        else
        {
            guest.setF32(at + 16, MinZ);
            guest.setF32(at + 20, MaxZ);
        }
    };

    /** @param {number} sampler @param {number} type @param {{ value?: number }} [out] */
    const samplerStateOf = (sampler, type, out = {})=>{
        out.value = 0;
        return device.GetSamplerState?.(sampler, type, out) === 0 ? out.value >>> 0 : 0;
    };

    const mirrorSamplerStates = ()=>{
        if (typeof device.GetSamplerState !== 'function')
        {
            return;
        }
        const out = {};
        let at = address + SHADOW.SAMPLER_STATES;
        for (let sampler = 0; sampler < SHADOW.SAMPLER_COUNT; sampler++)
        {
            for (let type = 0; type < SHADOW.SAMPLER_STATE_STRIDE; type++, at += 4)
            {
                guest.set32(at, samplerStateOf(sampler, type, out));
            }
        }
    };

    /**
     * The guest's table is the list, oldest first. Evict on insertion
     * before removing values no longer taken, such as a deleted shader.
     * @param {number} at @param {number} taken
     * @param {(value: number) => boolean} [takes]
     */
    const validate = (at, taken, takes)=>{
        const slots = SHADOW.VALIDATED_SLOTS;
        let size = 0;
        let seen = false;
        while (size < slots)
        {
            const value = guest.u32(at + size * 4);
            if (!value)
            {
                break;
            }
            seen ||= value === taken;
            size++;
        }
        if (taken && !seen)
        {
            if (size === slots)
            {
                size--;
                guest.copy(at, at + 4, size * 4);
            }
            guest.set32(at + size * 4, taken);
            size++;
        }
        if (takes)
        {
            let kept = 0;
            for (let index = 0; index < size; index++)
            {
                const value = guest.u32(at + index * 4);
                if (takes(value))
                {
                    if (index !== kept)
                    {
                        guest.set32(at + kept * 4, value);
                    }
                    kept++;
                }
            }
            if (kept !== size)
            {
                guest.fill(at + kept * 4, 0, (size - kept) * 4);
            }
        }
    };

    /** @param {number} token @param {boolean} draws */
    const noteBlock = (token, draws)=>{
        if (token >= 0 && token < SHADOW.STATE_BLOCK_TOKENS)
        {
            const bit = 1 << (token & 7);
            const at = token >>> 3;
            const held = address + SHADOW.STATE_BLOCKS + at;
            guest.set8(held, guest.u8(held) | bit);
            if (draws)
            {
                const changes = address + SHADOW.STATE_BLOCK_DRAWS + at;
                guest.set8(changes, guest.u8(changes) | bit);
            }
        }
    };

    /**
     * A surface the guest can hand out needs both its pointer and the word
     * holding its count. No depth surface is itself an answer the guest gives.
     * @param {number} at @param {any} surface
     */
    const writeTarget = (at, surface)=>{
        const pointer = surface ? deps.surfacePointer?.(surface) ?? 0 : 0;
        const cell = pointer ? deps.countCell?.(surface) ?? 0 : 0;
        guest.set32(at, cell ? pointer : 0);
        guest.set32(at + 4, cell);
        return cell !== 0;
    };

    /**
     * What the host last wrote of the bindings: the objects and their pointers by place, how often
     * the bindings had moved then, and whether one of them had no pointer to write.
     */
    const boundObjects = /** @type {any[]} */ (new Array(BOUND.COUNT).fill(null));
    const boundPointers = new Int32Array(BOUND.COUNT);
    /** The block's words of what is bound, from `SHADOW.BOUND` to the last byte of
     * `BOUND_VALID`, as `rebound` read them: in one read, where each by its address was most of
     * what a program with its memory past 1 GiB left for the collector at a draw. */
    const boundWords = new Int32Array(SHADOW.BOUND_VALID + BOUND.COUNT - SHADOW.BOUND + 3 >> 2);
    let boundMoves = -1;
    let boundMissing = false;

    /** @type {RingWriter} */
    const write = {
        draw(drawable, width, height, planes, cooperative, elsewhere){
            guest.set32(address + SHADOW.DRAWABLE, drawable);
            guest.set32(address + SHADOW.TARGET_WIDTH, width);
            guest.set32(address + SHADOW.TARGET_HEIGHT, height);
            guest.set32(address + SHADOW.CLIP_PLANES, planes);
            guest.set32(address + SHADOW.COOPERATIVE, cooperative);
            guest.set32(address + SHADOW.ELSEWHERE, elsewhere);
        },
        validate(table, value, takes){
            validate(address + SHADOW.VALIDATED + table * SHADOW.VALIDATED_SLOTS * 4,
                value >>> 0, takes);
        },
        strides(pairs){
            const length = Math.min(SHADOW.FVF_STRIDE_PAIRS, pairs.length);
            let at = address + SHADOW.FVF_STRIDES;
            for (let index = 0; index < length; index++, at += 8)
            {
                guest.set32(at, pairs[index][0]);
                guest.set32(at + 4, pairs[index][1]);
            }
            if (length < SHADOW.FVF_STRIDE_PAIRS)
            {
                guest.fill(at, 0, (SHADOW.FVF_STRIDE_PAIRS - length) * 8);
            }
        },
        blocks(visit){
            guest.fill(address + SHADOW.STATE_BLOCKS, 0, SHADOW.STATE_BLOCK_TOKENS / 4);
            visit(noteBlock);
        },
        shaders(vertex, pixel){
            guest.set32(address + SHADOW.SHADERS, vertex);
            guest.set32(address + SHADOW.SHADERS + 4, pixel);
            guest.set32(address + SHADOW.SHADERS + 8, 1);
        },
        targets(target, depth){
            if (deps.surfacePointer)
            {
                const at = address + SHADOW.TARGETS;
                const color = writeTarget(at, target);
                const z = writeTarget(at + 8, depth);
                guest.set32(at + 16, (color ? 1 : 0) | (z || !depth ? 2 : 0));
            }
        },
        software(on){
            guest.set32(address + SHADOW.SOFTWARE, on ? 1 : 0);
        },
        rebound(moves){
            if (deps.boundPointer === undefined || (moves === boundMoves && !boundMissing))
            {
                return false;
            }
            boundMoves = moves;
            boundMissing = false;
            guest.i32s(address + SHADOW.BOUND, boundWords.length, boundWords);
            return true;
        },
        bound(place, object){
            const byte = SHADOW.BOUND_VALID - SHADOW.BOUND + place;
            // The guest's own setters wrote most of them. An object with no pointer yet is looked
            // at again: its zero is not the one that says nothing is bound.
            if (object === boundObjects[place]
                && (boundWords[byte >> 2] >>> 8 * (byte & 3) & 255) === 1
                && boundWords[place] === boundPointers[place]
                && (object === null || boundPointers[place] !== 0))
            {
                return;
            }
            const pointer = object ? deps.boundPointer?.(place, object) ?? 0 : 0;
            const known = !object || pointer !== 0;
            boundMissing ||= !known;
            boundObjects[place] = object;
            boundPointers[place] = pointer;
            guest.set32(address + SHADOW.BOUND + 4 * place, pointer);
            guest.set8(address + SHADOW.BOUND + byte, known ? 1 : 0);
        },
        streamPlace(stream, offset, stride){
            const word = (SHADOW.STREAM_PLACES - SHADOW.BOUND >> 2) + 2 * stream;
            if (boundWords[word] !== (offset | 0) || boundWords[word + 1] !== (stride | 0))
            {
                const at = address + SHADOW.STREAM_PLACES + 8 * stream;
                guest.set32(at, offset);
                guest.set32(at + 4, stride);
            }
        },
        baseVertex(base){
            guest.set32(address + SHADOW.BASE_VERTEX, base);
        },
        vertexFormat(fvf){
            guest.set32(address + SHADOW.VERTEX_FORMAT, fvf);
            guest.set8(address + SHADOW.BOUND_VALID + BOUND.FORMAT, 1);
        },
        scissor(rect){
            guest.set32(address + SHADOW.SCISSOR, rect.left);
            guest.set32(address + SHADOW.SCISSOR + 4, rect.top);
            guest.set32(address + SHADOW.SCISSOR + 8, rect.right);
            guest.set32(address + SHADOW.SCISSOR + 12, rect.bottom);
        },
    };

    const mirrorCommandState = ()=>device.ringState?.(write);

    /**
     * What the device answers its scissor rectangle in, kept: it is asked every frame.
     * @type {{ rect?: { left: number, top: number, right: number, bottom: number } }}
     */
    const scissor = { rect: undefined };
    /** Direct3D 9's scissor rectangle, as GetScissorRect answers it. */
    const mirrorScissor = ()=>{
        scissor.rect = undefined;
        if (typeof device.GetScissorRect !== 'function' || device.GetScissorRect(scissor) !== 0
            || !scissor.rect)
        {
            return;
        }
        write.scissor(scissor.rect);
    };

    /** What GetCreationParameters answers in the guest, once: it never changes. */
    const mirrorCreation = ()=>{
        /** @type {{ parameters?: any }} */
        const held = {};
        if (typeof device.GetCreationParameters !== 'function'
            || device.GetCreationParameters(held) !== 0 || !held.parameters)
        {
            return;
        }
        const { AdapterOrdinal, DeviceType, hFocusWindow, BehaviorFlags } = held.parameters;
        guest.set32s(address + SHADOW.CREATION, [AdapterOrdinal >>> 0,
            DeviceType >>> 0, hFocusWindow >>> 0, BehaviorFlags >>> 0]);
    };

    const mirror = ()=>{
        mirrorRenderStates();
        mirrorTransforms();
        mirrorStageStates();
        mirrorViewport();
        mirrorSamplerStates();
        mirrorCommandState();
    };

    /**
     * Whether the host holds a lock of the buffer the guest may let go of:
     * the host's unlock reads the bytes only when it next looks, so until
     * then a lock that may write over them -- a DISCARD or one with neither
     * flag, in place -- comes to the host, which lets its own go first, or
     * moves the buffer off them. Said in the block's `LENT` word, which the
     * routine treats so.
     *
     * @param {number} block @param {boolean} held
     */
    const noteHostHolds = (block, held)=>{
        // So too while a draw the graphics worker has to make reads it where it lies.
        guest.set32(block + BUFFER.LENT, held || blocks.get(block)?.read ? 1 : 0);
    };

    /**
     * Whether a level's locks are the host's: a level the guest cannot lock,
     * and one a device context is held on.
     *
     * @param {ShadowLevel} entry
     */
    const levelFlags = entry=>(entry.slow || busyFamilies.has(entry.family)
        ? FLAG_SLOW_PATH : 0);

    /**
     * Replays what the guest did to a level, as `settle` a buffer's: the lock
     * it took, with its box and flags, and the unlock if it has let go since.
     *
     * @param {number} block @param {ShadowLevel} entry
     */
    const settleLevel = (block, entry)=>{
        if (isGone(entry.level))
        {
            levels.delete(block);
            return;
        }
        const locked = guest.u32(block + LEVEL.LOCKED) !== 0;
        if (guest.u32(block + LEVEL.TAKEN) !== 0)
        {
            const at = block + LEVEL.BOX;
            const box = guest.u32(block + LEVEL.BOXED) === 0 ? null : {
                left: guest.u32(at), top: guest.u32(at + 4),
                right: guest.u32(at + 8), bottom: guest.u32(at + 12),
                front: guest.u32(at + 16), back: guest.u32(at + 20),
            };
            const flags = guest.u32(block + LEVEL.LOCK_FLAGS);
            if (entry.hostLocked)
            {
                // The host's own lock, let go of in the guest before this one.
                entry.unlock();
                entry.hostLocked = false;
            }
            entry.hostLocked = entry.lock(box, flags) === 0;
            if (!entry.hostLocked)
            {
                refuse('LockRect', 'a lock of a level taken in the guest was accepted;'
                    + ' the level refuses it');
            }
            guest.set32(block + LEVEL.TAKEN, 0);
        }
        if (entry.hostLocked && !locked)
        {
            entry.unlock();
            entry.hostLocked = false;
        }
    };

    /**
     * The device made a move the guest wrote into the ring (`lockCode`): the
     * storage left sits in the spare's place in the block, and the guest may
     * move onto it again -- every draw before the move has been made, its
     * bytes sent, and the recording has claimed what was lent of it.
     *
     * @param {number} block @param {number} left
     */
    const leftBehind = (block, left)=>{
        moved.made++;
        const mine = blocks.get(block);
        const free = ()=>{
            // The block may be another buffer's by then.
            const slot = mine && blocks.get(block) === mine ? spareIndex(guest, block, left) : -1;
            if (slot >= 0)
            {
                guest.set32(block + BUFFER.SPARE_FREE + slot * 4, 1);
            }
            else if (mine && blocks.get(block) === mine)
            {
                (mine.spares ??= []).push(left);
                spared = true;
            }
        };
        commandReader === null ? free() : commandReader.whenRead(left, free);
    };

    /** A dynamic buffer's spares into its block, and its moves told of. @param {number} block
     * @param {ShadowBuffer} buffer */
    const dynamicPlaced = (block, buffer)=>{
        (buffer.storages ?? []).filter(storage=>storage !== buffer.base)
            .slice(0, BUFFER.SPARE_COUNT).forEach((storage, slot)=>{
                guest.set32(block + BUFFER.SPARES + slot * 4, storage);
                guest.set32(block + BUFFER.SPARE_FREE + slot * 4, 1);
            });
        buffer.renamed = left=>leftBehind(block, left);
        buffer.readInPlace = read=>{
            const entry = blocks.get(block);
            if (entry?.buffer === buffer)
            {
                entry.read = read;
                noteHostHolds(block, entry.hostLocked);
            }
        };
        lockedInGuest.add(block);
    };

    /**
     * A DISCARD of a dynamic buffer came to the host under draws the ring
     * held, or over lent bytes: the buffer gets another storage, which the
     * guest's next such lock moves it onto instead (`d3d8/storages.js`).
     * Memory only for a buffer a program discards that way.
     *
     * @param {number} block @param {ShadowBuffer} buffer
     */
    const addSpare = (block, buffer)=>{
        if (typeof buffer.AddStorage !== 'function'
            || ((buffer.usage ?? 0) & D3DUSAGE_DYNAMIC) === 0)
        {
            return;
        }
        const slot = spareIndex(guest, block, 0);
        if (slot < 0)
        {
            return;
        }
        const storage = buffer.AddStorage();
        if (storage === 0)
        {
            return;
        }
        moved.storages++;
        holding(()=>{
            guest.set32(block + BUFFER.SPARES + slot * 4, storage);
            guest.set32(block + BUFFER.SPARE_FREE + slot * 4, 1);
        });
    };

    /**
     * A DISCARD the host makes of a storage a draw the graphics worker has to make still reads: the
     * buffer goes onto one nobody reads, as the guest's routine has it, and waits for no one. One
     * more is made where there is none, `STORAGES` of a buffer at the most.
     *
     * @param {number} block @param {NonNullable<ReturnType<typeof blocks.get>>} entry
     * @param {number} offset @param {number} size  what is locked, which the program writes anew
     */
    const moveOff = (block, entry, offset, size)=>{
        const { buffer } = entry;
        const left = buffer.base;
        const slot = guest.u32(block + BUFFER.SPARE_FREE) !== 0 ? 0
            : guest.u32(block + BUFFER.SPARE_FREE + 4) !== 0 ? 1 : -1;
        const to = slot >= 0 ? guest.u32(block + BUFFER.SPARES + slot * 4)
            : entry.spares?.shift() ?? buffer.AddStorage?.() ?? 0;
        entry.idle = Math.min(entry.idle, entry.spares?.length ?? 0);
        if (to === 0)
        {
            return;
        }
        // What it held outside the lock comes along, as with a move in the guest.
        const end = size === 0 ? buffer.length : offset + size;
        offset > 0 && guest.copy(to, left, offset);
        end < buffer.length && guest.copy(to + end, left + end, buffer.length - end);
        if (slot >= 0)
        {
            guest.set32(block + BUFFER.SPARES + slot * 4, left);
            guest.set32(block + BUFFER.SPARE_FREE + slot * 4, 0);
        }
        guest.set32(block + BUFFER.BASE, to);
        entry.read = false;
        buffer.Rename?.(to);
        noteHostHolds(block, entry.hostLocked);
        moved.host++;
        ringReads.moves++;
        ringReads.movedBytes += offset + Math.max(0, buffer.length - end);
    };
    /** Whether a buffer has storages to move to beside the two its block names. */
    let spared = false;
    let frames = 0;
    /**
     * What no DISCARD needed all through the last frames goes back to the heap: `idle` is the least
     * an entry had to spare in them.
     *
     * @param {NonNullable<ReturnType<typeof blocks.get>>} entry
     */
    const giveBackIdle = entry=>{
        const { buffer, spares } = entry;
        if (spares === null || spares.length === 0)
        {
            return;
        }
        for (let at = spares.length - 1; at >= 0 && entry.idle > 0; at--)
        {
            if (buffer.DropStorage?.(spares[at]))
            {
                spares.splice(at, 1);
                entry.idle--;
                moved.back++;
                ringReads.back++;
            }
        }
        entry.idle = spares.length;
        spared ||= spares.length > 0;
    };
    /** `moveOff`, the device's lock held. @type {typeof moveOff} */
    const movedOff = (block, entry, offset, size)=>{
        // cold: a DISCARD the guest found no storage for.
        holding(()=>moveOff(block, entry, offset, size));
    };

    /**
     * Buffers the guest moved onto another storage whose move the ring has
     * not had made yet: what the block says the guest locked is the new
     * not had made yet: what the block says the guest locked is the new
     * storage's, which the device does not hold until the move, so it is
     * replayed after the ring's run (`settleMoved`); the draws in the run
     * have sent what they read of either storage (`drawsFrom`).
     *
     * @type {Set<number>}
     */
    const renamedPending = new Set();
    /** @param {number} block @param {{ buffer: ShadowBuffer }} entry */
    const movedAhead = (block, entry)=>guest.u32(block + BUFFER.BASE) !== entry.buffer.base;
    /** @param {number} block */
    const settleRenamed = block=>{
        const entry = blocks.get(block);
        if (entry && movedAhead(block, entry))
        {
            return;
        }
        renamedPending.delete(block);
        if (guest.u32(block + BUFFER.LOCKED) !== 0)
        {
            flushHeld(block);
        }
        else
        {
            settle(block);
        }
    };
    /** After a run of the ring: the replays the moves held back. */
    const settleMoved = ()=>renamedPending.forEach(settleRenamed);

    /** Ranges the guest unlocked, as `settle` met them: sent, or why not. */
    const settled = { sent: 0, unknown: 0, released: 0, unread: 0,
        unattached: 0 };
    /** Whether the guest unlocked a range the host has not taken. @param {number} block */
    const rangeWaits = block=>
        guest.u32(block + BUFFER.TO) > guest.u32(block + BUFFER.FROM);
    /**
     * A range the guest unlocked that reaches no buffer of the device: said
     * as a loss, since a draw from it reads bytes never sent.
     *
     * @param {number} block @param {'unknown' | 'released'} why
     */
    const unsent = (block, why)=>{
        if (!rangeWaits(block))
        {
            return;
        }
        settled[why]++;
        deps.divergence?.('IDirect3DVertexBuffer::Unlock', why === 'unknown'
            ? 'a range unlocked in the guest is of a block this device does not know'
            : 'a range unlocked in the guest is of a buffer that is gone', 'loss');
    };
    /**
     * A buffer gone before its unlocked range was taken. No loss where its last Release found
     * nothing that could read it, no binding, record or state block (`syncFor`).
     *
     * @param {number} block @param {{ free: boolean }} entry
     */
    const lostWith = (block, entry)=>{
        if (!entry.free)
        {
            unsent(block, 'released');
        }
        else if (rangeWaits(block))
        {
            settled.unread++;
        }
    };

    /**
     * Replays what the guest did to one buffer against the real one. The
     * block says whether a lock is held and what range was locked since the
     * host last looked; the host's own lock mirrors the guest's, so that the
     * real buffer refuses a second lock the way the guest's block does.
     *
     * @param {number} block
     */
    const settle = block=>{
        const entry = blocks.get(block);
        if (!entry)
        {
            unsent(block, 'unknown');
            return;
        }
        if (isGone(entry.buffer))
        {
            lostWith(block, entry);
            blocks.delete(block);
            return;
        }
        if (movedAhead(block, entry))
        {
            // A lock of the host's the guest let go of before it moved: its
            // bytes are the storage the device still holds.
            if (entry.hostLocked)
            {
                entry.buffer.Unlock();
                entry.hostLocked = false;
                noteHostHolds(block, false);
            }
            moved.deferred++;
            renamedPending.add(block);
            return;
        }
        const locked = guest.u32(block + BUFFER.LOCKED) !== 0;
        const from = guest.u32(block + BUFFER.FROM);
        const to = guest.u32(block + BUFFER.TO);
        if (to > from)
        {
            if (entry.hostLocked)
            {
                entry.buffer.Unlock();
                entry.hostLocked = false;
            }
            if (entry.buffer.Lock(from, to - from, null,
                replayedFlags(guest.u32(block + BUFFER.LOCK_FLAGS))) === 0)
            {
                entry.hostLocked = true;
                if (locked)
                {
                    // Still being written in the guest -- another thread came
                    // in, or the program's own call between its lock and its
                    // unlock. What it unlocked before reaches the device now,
                    // for the draws in the ring that read it; what it is
                    // writing comes at its unlock, under a lock taken again
                    // that keeps what the buffer holds.
                    entry.buffer.Unlock();
                    entry.hostLocked = entry.buffer.Lock(from, to - from, null,
                        D3DLOCK_NOOVERWRITE) === 0;
                }
            }
            else
            {
                refuse('IDirect3DVertexBuffer8::Lock',
                    `a lock of ${from}..${to} taken in the guest was accepted;`
                    + ' the buffer refuses it');
            }
            guest.fill(block + BUFFER.FROM, 0, 12);
            settled.sent++;
            ringReads.on && ringReads.locked(entry.buffer, to - from);
        }
        if (entry.hostLocked && !locked)
        {
            entry.buffer.Unlock();
            entry.hostLocked = false;
        }
        noteHostHolds(block, entry.hostLocked);
    };


    /**
     * What the guest has written into buffers it still holds locked reaches
     * the device before the ring's calls are made: a draw in the ring may
     * read it. A buffer is settled at its unlock, and a host entry while it
     * was still locked -- another call between two quads of one lock -- made
     * the ring's draws of it before what they read was there.
     * Dynamic buffers, those the guest has unlocked once, and those its lock
     * routine named since the last look are looked at.
     */
    const settleHeld = ()=>{
        // Every lock taken and every one let go of is counted -- by the
        // routines that made it, or by `noteLocked` for the host's -- so the
        // difference is what is held. None, and the usual entry costs two
        // words instead of a look at every buffer the guest ever let go of.
        const locks = guest.u32(address + SHADOW.LOCK_CALLS);
        if (locks + hostTaken === guest.u32(address + SHADOW.UNLOCK_CALLS) + hostReleased)
        {
            heldLocks.clear();
            heldSince = locks;
            return;
        }
        // What may be held: what was at the last look, and what the routine
        // has locked since, which its ring names -- unless it has gone round.
        const taken = (locks - heldSince) >>> 0;
        if (taken > SHADOW.LOCK_RING_CAPACITY)
        {
            heldLocks.clear();
            lockedInGuest.forEach(pushHeld);
        }
        else if (taken > 0)
        {
            // A buffer locked for the first time and drawn from before its
            // unlock reads what is written so far, as one locked again does
            // (Wine's d3d9 test_draw_mapped_buffer): from here on it is one
            // the guest locks itself.
            const ring = address + SHADOW.LOCK_RING;
            for (let n = heldSince; n !== locks; n = (n + 1) >>> 0)
            {
                const block = guest.u32(ring + (n & (SHADOW.LOCK_RING_CAPACITY - 1)) * 4);
                noteHeld(block);
                if (blocks.has(block))
                {
                    lockedInGuest.add(block);
                }
            }
        }
        heldSince = locks;
        let left = 0;
        for (let at = 0; at < heldLocks.length; at++)
        {
            const block = heldLocks.at(at);
            if (!live(block) || !lockedInGuest.has(block))
            {
                lockedInGuest.delete(block);
            }
            else if (flushHeld(block))
            {
                heldLocks.set(left++, block);
            }
        }
        heldLocks.length = left;
    };
    /**
     * A block's entry while its buffer lives; one gone is forgotten here, so the host never
     * locks it again: the played device has let it go.
     *
     * @param {number} block
     */
    const live = block=>{
        const entry = blocks.get(block);
        if (entry && isGone(entry.buffer))
        {
            blocks.delete(block);
            lockedInGuest.delete(block);
            return undefined;
        }
        return entry;
    };
    /**
     * The blocks that may be held locked in the guest, as `settleHeld` last found them, each
     * once: few, and a set made a node of its own for each lock of a frame.
     */
    const heldLocks = new NumberList();
    /** @param {number} block */
    const pushHeld = block=>heldLocks.push(block);
    /** @param {number} block */
    const noteHeld = block=>{
        if (!heldLocks.includes(block))
        {
            heldLocks.push(block);
        }
    };
    /** The lock routine's count at that look. */
    let heldSince = 0;

    /**
     * What the guest has written so far into a buffer it holds locked, sent
     * through a lock and unlock on the host; the range stays in the block for
     * the unlock to send again with what is written after, less its DISCARD,
     * which this has done. The host keeps no lock of its own: a draw it made
     * of a locked buffer reads the locked range as guest memory holds it at
     * the draw, and a draw from the ring is made after the program wrote on.
     *
     * @param {number} block
     * @returns {boolean}  whether the guest holds it locked
     */
    const flushHeld = block=>{
        const entry = live(block);
        if (!entry || guest.u32(block + BUFFER.LOCKED) === 0)
        {
            return false;
        }
        if (entry.hostLocked)
        {
            return true;
        }
        const flags = guest.u32(block + BUFFER.LOCK_FLAGS);
        if (((entry.buffer.usage ?? 0) & D3DUSAGE_DYNAMIC) !== 0
            && (flags & (D3DLOCK_DISCARD | LOCK_IN_PLACE)) === 0)
        {
            // A dynamic buffer's draws read what they reach out of guest
            // memory at the draw, so what is written under NOOVERWRITE needs
            // no replay until the unlock; only a lock in place, whose rename
            // has to come before the draws after it, is replayed here. Call
            // of Duty 4 holds a 4.5 MB skinning buffer all frame: replayed at
            // each of a frame's calls into the host, each replay over draws
            // not yet submitted renamed and carried all of it.
            heldReplays.left++;
            return true;
        }
        if (movedAhead(block, entry))
        {
            moved.deferred++;
            renamedPending.add(block);
            return true;
        }
        const from = guest.u32(block + BUFFER.FROM);
        const to = guest.u32(block + BUFFER.TO);
        if (guest.u32(block + BUFFER.LOCKED) === 0 || to <= from)
        {
            return true;
        }
        heldReplays.replayed++;
        if (entry.buffer.Lock(from, to - from, null, replayedFlags(flags)) === 0)
        {
            entry.buffer.Unlock();
        }
        // Replayed before the run, as the lock in place has to be.
        if ((flags & (D3DLOCK_DISCARD | LOCK_IN_PLACE)) !== 0)
        {
            guest.set32(block + BUFFER.LOCK_FLAGS, flags & ~(D3DLOCK_DISCARD | LOCK_IN_PLACE));
        }
        return true;
    };

    /** The command ring's reader, once the block has one. @type {ReturnType<typeof createCommandReader> | null} */
    let commandReader = null;

    /**
     * Replays the locks and unlocks of buffers the guest let go of since the
     * host last looked. HELD keeps the guest from changing the ring until
     * it is empty. The guest already has the pointer the lock hands out.
     *
     * @param {number} heads  how many the ring holds
     */
    const settleUnlocked = heads=>{
        const count = Math.min(heads, SHADOW.RING_CAPACITY);
        // Read both counts before replay can change them.
        guest.assertRange?.(address + SHADOW.LOCK_CALLS,
            SHADOW.RING + count * 4 - SHADOW.LOCK_CALLS, 'read');
        lockCalls = guest.u32(address + SHADOW.LOCK_CALLS);
        unlockCalls = guest.u32(address + SHADOW.UNLOCK_CALLS);
        for (let at = 0; at < count; at++)
        {
            const buffer = guest.u32(address + SHADOW.RING + at * 4);
            guest.set32(buffer + BUFFER.QUEUED, 0);
            const level = levels.get(buffer);
            if (level)
            {
                settleLevel(buffer, level);
                continue;
            }
            lockedInGuest.add(buffer);
            settle(buffer);
        }
        guest.set32(address + SHADOW.RING_HEAD, 0);
    };

    /**
     * `sync` with its parts as phases of their own, in a host call being
     * timed: the buffers let go of, and the ring's calls with the held
     * buffers settled before them.
     */
    const timedSync = ()=>{
        const held = /** @type {ShadowPhases} */ (phases);
        const unlocked = guest.u32(address + SHADOW.RING_HEAD);
        if (unlocked !== 0)
        {
            const weight = held.begin('ring-unlocked');
            try
            {
                settleUnlocked(unlocked);
            }
            finally
            {
                held.end('ring-unlocked', weight);
            }
        }
        if (commands !== 0 && commandReader !== null)
        {
            const weight = held.begin('ring-take');
            try
            {
                taking = true;
                commandReader.take(()=>{
                    const inner = held.begin('ring-held');
                    try
                    {
                        settleHeld();
                    }
                    finally
                    {
                        held.end('ring-held', inner);
                    }
                });
                if (renamedPending.size > 0)
                {
                    settleMoved();
                }
            }
            finally
            {
                taking = false;
                held.end('ring-take', weight);
            }
        }
    };

    /** `sync`'s work: the buffers the guest let go of, then the ring. */
    const syncNow = ()=>{
        // The work every host call starts with, outside the method it was
        // asked for: unaccounted, it was read as the call's own time, and
        // a share of the thread that a profile found only here.
        const weight = phases === null ? 0 : phases.begin('ring-sync');
        if (weight !== 0)
        {
            try
            {
                timedSync();
            }
            finally
            {
                /** @type {ShadowPhases} */ (phases).end('ring-sync', weight);
            }
            return;
        }
        const unlocked = guest.u32(address + SHADOW.RING_HEAD);
        if (unlocked !== 0)
        {
            settleUnlocked(unlocked);
        }
        if (commands !== 0)
        {
            // Held buffers only when the ring has calls that may read
            // them: settling at every entry read every held range again
            // at each of thousands of host calls a frame.
            taking = true;
            try
            {
                commandReader?.take(settleHeld);
                if (renamedPending.size > 0)
                {
                    settleMoved();
                }
            }
            finally
            {
                taking = false;
            }
        }
    };

    /** Whether every buffer's locks, and every call the ring takes, come to the host as they are
     * made (`buffer-rules.js`). */
    let slowed = false;
    /** One locked in the guest now keeps its way until a later sync. */
    const slowBuffers = ()=>{
        const { on } = bufferRules;
        // The ring full, which a routine on another thread looks at as it takes its place there.
        // One the worker reads too has its limit moved by it, from the next take on.
        (on || !ringReads.on)
            && guest.set32(address + SHADOW.COMMAND_BYTES, on ? 0 : ringBytes);
        let left = false;
        // cold: as a debugging switch is turned.
        for (const block of blocks.keys())
        {
            const held = guest.u32(block + BUFFER.LOCKED) !== 0;
            left ||= held;
            held || guest.set32(block + BUFFER.FLAGS, on ? FLAG_SLOW_PATH : 0);
        }
        slowed = left ? slowed : on;
    };

    /** `sync`'s work, once the block is made. */
    const syncAll = ()=>{
        if (address === 0)
        {
            return;
        }
        const why = asking;
        asking = UNNAMED;
        if (bufferRules.on !== slowed)
        {
            slowBuffers();
        }
        if (ringTally.on && !taking)
        {
            ringTally.crossed(why);
        }
        if (ringTally.on && commandReader !== null && !taking && commandReader.waiting() > 0)
        {
            ringTally.played(why, syncNow, commandReader.taken);
        }
        else
        {
            syncNow();
        }
        if (!taking)
        {
            // Forgetting one lets go of none.
            leaving.forEach(forgetNow);
            leaving.length = 0;
        }
        if (closed && !taking)
        {
            giveBack();
        }
    };
    /** The device's memory back to the heap: nobody reads it once the ring is played to its end,
     * whose records go to the graphics worker as copies. */
    const giveBack = ()=>{
        // A Direct3D 7 buffer outlives its device: free for another's block to take.
        adopted.forEach(block=>guest.set32(block + BUFFER.DEVICE, 0));
        adopted.clear();
        blocks.clear();
        spare.clear();
        address = 0;
        commands = 0;
        const mine = commandReader?.close(deps.outsideFrames) !== false;
        commandReader = null;
        const given = spans.splice(0);
        mine && given.forEach(span=>deps.free?.(span));
    };
    /** What asks for the next play of the ring, for the tally. */
    let asking = UNNAMED;
    /** UpdateTexture of Direct3D 9: those the ring carried, those the host was asked for, and how
     * many of the ring's had it played early for a texture let go of, or for one's lock. */
    const updates = { ring: 0, host: 0, letGo: 0, locked: 0 };
    /** The families a level of got its block before the texture did. @type {WeakSet<object>} */
    const unnamed = new WeakSet();
    /**
     * Before the host writes a mirror from what the device holds: the calls
     * other threads' routines recorded meanwhile made first, so the mirror is
     * not put back behind them -- unless this is the ring being made.
     */
    const caughtUp = ()=>{
        if (!taking)
        {
            syncAll();
        }
    };

    const settleCommands = ()=>{
        caughtUp();
        mirrorCommandState();
    };

    /** The block, made and mirrored on first use. */
    const place = ()=>{
        if (address === 0 && !closed)
        {
            address = allocatePage(PAGES * PAGE);
            if (address !== 0)
            {
                guest.fill(address, 0, SHADOW.SIZE);
                if (hostDraws)
                {
                    guest.set32(address + SHADOW.FLAGS, FLAG_DRAW_STALE);
                }
                mirrorCreation();
                mirror();
                // Pages of its own, as the block's are: the routines write it
                // on every command.
                commands = deps.commands ? allocatePage(ringBytes) : 0;
                if (commands !== 0)
                {
                    placeCommandRing(address, commands, guest, ringBytes);
                    commandReader = createCommandReader({ block: address, ring: commands,
                        plays: SHADOW.PLAYS,
                        guest, shared: deps.shared, placedRun: deps.placedRun,
                        unpinRun: deps.unpinRun, ringMemory: deps.ringMemory,
                        marks: SHADOW.READER, farRead: ringReads.on,
                        outside: deps.outsideFrames,
                        take: /** @type {ShadowCommands} */ (deps.commands).take,
                        refuse: detail=>refuse(`${name}::commands`, detail),
                        bytes: ringBytes });
                }
            }
        }
        return address;
    };


    /**
     * `noteLocked`'s work, the device's lock held.
     *
     * @param {number} block @param {{ hostLocked: boolean }} entry @param {boolean} locked
     */
    const noteLockedNow = (block, entry, locked)=>{
        entry.hostLocked = locked;
        // The routines count only the locks and unlocks they make; one
        // the host makes is counted here, so that what is held can be
        // told from the four numbers (`settleHeld`).
        const was = guest.u32(block + BUFFER.LOCKED) !== 0;
        if (was !== locked)
        {
            if (locked)
            {
                hostTaken++;
            }
            else
            {
                hostReleased++;
            }
        }
        guest.set32(block + BUFFER.LOCKED, locked ? 1 : 0);
        noteHostHolds(block, locked);
    };

    /**
     * The block brought to what the device holds: the states named, or all
     * of it (`remirror`).
     *
     * @param {{ renderStates?: Iterable<number>, transforms?: Iterable<number>,
     *     stageStates?: true | Iterable<number>, viewport?: boolean, scissor?: boolean,
     *     samplerStates?: Iterable<number> }} [touched]
     */
    const remirrorNow = touched=>{
        if (!touched)
        {
            mirror();
            return;
        }
        for (const state of touched.renderStates ?? [])
        {
            if (state >= 0 && state < SHADOW.RENDER_STATE_COUNT)
            {
                guest.set32(address + SHADOW.RENDER_STATES + state * 4,
                    renderStateOf(state) ?? 0);
            }
        }
        for (const type of touched.transforms ?? [])
        {
            refreshTransform(type);
        }
        if (touched.viewport)
        {
            mirrorViewport();
        }
        if (touched.scissor)
        {
            mirrorScissor();
        }
        for (const key of touched.samplerStates ?? [])
        {
            const sampler = key >>> 8;
            const type = key & 0xff;
            if (sampler < SHADOW.SAMPLER_COUNT && type < SHADOW.SAMPLER_STATE_STRIDE)
            {
                guest.set32(address + SHADOW.SAMPLER_STATES
                    + (sampler * SHADOW.SAMPLER_STATE_STRIDE + type) * 4,
                samplerStateOf(sampler, type));
            }
        }
        if (touched.stageStates === true)
        {
            mirrorStageStates();
            return;
        }
        for (const key of touched.stageStates ?? [])
        {
            const stage = key >>> 8;
            const type = key & 0xff;
            if (stage < SHADOW.STAGE_COUNT && type < SHADOW.STAGE_STATE_STRIDE)
            {
                const slot = stage * SHADOW.STAGE_STATE_STRIDE + type;
                guest.set32(address + SHADOW.STAGE_STATES + slot * 4,
                    stageStateOf(stage, type));
            }
        }
    };

    return {
        address: place,

        /**
         * Whether the fast path is to stand aside. Raised while a state block
         * records, so every call reaches the host as it is made.
         *
         * @param {boolean} on
         */
        slowPath(on){
            slow = on;
            if (address !== 0)
            {
                holding(()=>{
                    const flags = guest.u32(address + SHADOW.FLAGS) & ~FLAG_SLOW_PATH;
                    guest.set32(address + SHADOW.FLAGS,
                        flags | (on ? FLAG_SLOW_PATH : 0));
                });
            }
        },

        /**
         * Whether a state block applied in the ring may have left what the
         * block mirrors behind the device (`FLAG_STALE`).
         */
        stale: ()=>address !== 0 && (guest.u32(address + SHADOW.FLAGS) & FLAG_STALE) !== 0,

        // Some draws have a synchronous HRESULT which cannot be predicted
        // from the ordinary declaration and stream mirrors. Keep setters
        // and getters on their fast paths; only fresh draws go to the host.
        /** @param {boolean} add */
        guardDraws(add){
            hostDraws += add ? 1 : -1;
            if (address !== 0)
            {
                holding(()=>{
                    const flags = guest.u32(address + SHADOW.FLAGS);
                    if (hostDraws)
                    {
                        guest.set32(address + SHADOW.FLAGS, flags | FLAG_DRAW_STALE);
                    }
                    else if (!(flags & FLAG_STALE))
                    {
                        guest.set32(address + SHADOW.FLAGS, flags & ~FLAG_DRAW_STALE);
                    }
                });
            }
        },
        /** What the block mirrors is the device's again. */
        fresh(){
            if (address !== 0)
            {
                holding(()=>guest.set32(address + SHADOW.FLAGS,
                    guest.u32(address + SHADOW.FLAGS) & ~(FLAG_STALE
                        | (hostDraws ? 0 : FLAG_DRAW_STALE))));
            }
        },

        /**
         * After the host changed state on its own -- a state block applied, a
         * reset -- the block is brought to what the device now holds: the
         * states named, or all of it. A small state block applied between
         * draws is common, and reading back every state the block holds cost
         * each Apply hundreds of calls into the device.
         *
         * @param {{ renderStates?: Iterable<number>, transforms?: Iterable<number>,
         *     stageStates?: true | Iterable<number>, viewport?: boolean, scissor?: boolean,
         *     samplerStates?: Iterable<number> }} [touched]  stage states by
         *     (stage << 8) | type, or every one of them (true); sampler states
         *     by (sampler << 8) | type
         */
        remirror(touched){
            if (address !== 0)
            {
                holding(()=>{
                    caughtUp();
                    remirrorNow(touched);
                });
            }
        },

        /**
         * The same for a transform the host changed itself -- one multiplied
         * by MultiplyTransform, which works on what the device holds.
         *
         * @param {number} type
         */
        refreshTransform: type=>holding(()=>{
            caughtUp();
            refreshTransform(type);
        }),

        /**
         * After the host made a call of the device's itself: what the command
         * routines check a call against is the device's again.
         */
        settled(){
            if (address !== 0)
            {
                holding(settleCommands);
            }
        },

        /**
         * Makes what the guest did since the last entry reach the device: the
         * buffers it let go of first, then the calls in the command ring that
         * may read them.
         */
        sync(why = UNNAMED){
            if (address !== 0)
            {
                asking = why;
                holding(syncAll);
            }
        },

        /** What GetDisplayMode answers in the guest; null, the host is asked.
         * @param {readonly number[] | null} words */
        mode(words){
            if (address !== 0)
            {
                guest.set32s(address + SHADOW.MODE, words ?? NO_MODE);
            }
        },

        /**
         * The device's last reference went, and with it every resource with a block here: the ring
         * is played to its end and the memory goes back, under the device's lock, so a routine of
         * another thread is out of it. Inside a take, once that is over.
         */
        close(){
            closed = true;
            if (address !== 0 && !taking)
            {
                asking = 'the device let go of';
                holding(syncAll);
            }
        },

        /**
         * The ring played once it holds `least` bytes of records, at no call of
         * the program's: between the engine's turns, so the graphics worker plays
         * a frame while the program builds it, rather than all of it at the
         * frame's first call that reaches the host. What the guest observes is
         * what any host entry leaves. Only where no routine holds the device
         * (`whenFree`): the next turn looks again. Answers whether it played the ring.
         *
         * @param {number} least
         */
        drain(least){
            if (address === 0 || commandReader === null || commandReader.waiting() < least)
            {
                return false;
            }
            asking = 'the drain between turns';
            const played = lock.whenFree(syncAll);
            asking = UNNAMED;
            return played;
        },

        /**
         * `sync` before an object's count is read or lowered on the host, when
         * what waits in the ring can bind or unbind it: it is bound now (a
         * record may let it go), a record names one of its pointers, a state
         * block applied in the ring may hold it, or it shares a container's
         * count, which a record names by the container. Otherwise the ring
         * waits for the next entry: a texture let go of mid-frame played a
         * frame's records for nothing.
         *
         * @param {{ container?: any, counter?: { held?: number } }} object
         * @param {Set<number>} [pointers]  where it was published
         */
        syncFor(object, pointers){
            if (address === 0)
            {
                return;
            }
            const free = pointers !== undefined && pointers.size > 0
                && object.container === undefined && object.counter?.held === 0
                && (guest.u32(address + SHADOW.FLAGS) & FLAG_STALE) === 0
                && !(commandReader?.holds(word=>pointers.has(word)) ?? false);
            const entry = blocks.get(blockOf.get(/** @type {any} */ (object)) ?? 0);
            if (entry)
            {
                entry.free = free;
            }
            if (!free)
            {
                updates.letGo += this.updatesHeld();
                asking = 'a reference given back';
                holding(syncAll);
            }
        },

        /**
         * A buffer's block, made on first use: where its bytes are, and the
         * device's block for the counters and the ring.
         *
         * @param {ShadowBuffer} buffer
         * @param {(at: number) => void} [describe]  writes its description at the address given;
         *     with none the host describes it
         * @returns {number} the block, or 0 when there is no memory for one
         */
        attachBuffer(buffer, describe){
            const existing = blockOf.get(buffer);
            if (existing !== undefined)
            {
                return existing;
            }
            const owner = place();
            if (owner === 0)
            {
                return 0;
            }
            const block = carve(BUFFER.SIZE);
            if (block === 0)
            {
                return 0;
            }
            guest.fill(block, 0, BUFFER.SIZE);
            guest.set32(block + BUFFER.BASE, buffer.base);
            guest.set32(block + BUFFER.LENGTH, buffer.length);
            guest.set32(block + BUFFER.DEVICE, owner);
            bufferRules.on && guest.set32(block + BUFFER.FLAGS, FLAG_SLOW_PATH);
            describe?.(block + BUFFER.DESC);
            blocks.set(block, { buffer, hostLocked: false, free: false, spares: null, idle: 0 });
            // The kind that moves between storages, and that a program holds locked while it
            // draws from it, from its very first lock.
            if (((buffer.usage ?? 0) & D3DUSAGE_DYNAMIC) !== 0)
            {
                dynamicPlaced(block, buffer);
            }
            blockOf.set(buffer, block);
            return block;
        },

        /**
         * A Direct3D 7 vertex buffer's block, made beside its interface when
         * the buffer was (`VERTEX_BUFFER7`), taken by this device's block:
         * its storage and this block written into it, so the guest's Lock and
         * Unlock keep it from here on and the host replays what they did, as
         * `attachBuffer`'s. A buffer another device's block took stays that
         * one's.
         *
         * @param {ShadowBuffer} buffer @param {number} block
         * @returns {boolean} whether this device's block holds it
         */
        adoptBuffer(buffer, block){
            const existing = blockOf.get(buffer);
            if (existing !== undefined)
            {
                return existing === block;
            }
            const owner = place();
            if (owner === 0 || block === 0 || guest.u32(block + BUFFER.DEVICE) !== 0)
            {
                return false;
            }
            holding(()=>{
                guest.set32s(block + BUFFER.BASE, [buffer.base, buffer.length]);
                guest.set32(block + BUFFER.DEVICE, owner);
            });
            blocks.set(block, { buffer, hostLocked: guest.u32(block + BUFFER.LOCKED) !== 0,
                free: false, spares: null, idle: 0 });
            blockOf.set(buffer, block);
            adopted.add(block);
            return true;
        },

        /**
         * A resource let go of for good, by the program and by the device: a record that names it
         * is made first, while its pointer still resolves, and then its blocks go back. One the
         * device unbinds while the ring is taken goes once that is over.
         *
         * @param {any} resource
         */
        forget(resource){
            if (closed)
            {
                return;
            }
            // A texture's last reference may be its level's.
            const whole = resource.container ?? resource;
            if (address === 0)
            {
                // No block of the device's, so no ring: a query's may be all there is.
                forgetNow(whole);
                return;
            }
            leaving.push(whole);
            if (!taking)
            {
                asking = 'a resource let go of';
                holding(syncAll);
            }
        },

        /** How many UpdateTexture the ring still holds (`SHADOW.UPDATES`), and so many fewer. */
        updatesHeld: ()=>(address === 0 ? 0 : guest.u32(address + SHADOW.UPDATES)),
        /** @param {number} made */
        updatesMade(made){
            updates.ring += made;
            address !== 0 && guest.set32(address + SHADOW.UPDATES,
                guest.u32(address + SHADOW.UPDATES) - made);
        },

        /** The host is asked for one itself. */
        noteHostUpdate(){
            updates.host++;
        },
        /** A level's lock is the host's, which plays the ring first. */
        noteLockOverUpdates(){
            updates.locked += this.updatesHeld();
        },

        /** Whether the device is over (`close`). */
        over: ()=>closed,

        /**
         * A texture's block, made on first use: how many levels it has, where
         * its count is kept, and a table of their pointers the host fills in
         * as it publishes them.
         *
         * @param {ShadowTexture} texture
         * @param {number} [count]  the word its count is kept in, 0 for none
         * @param {number[]} [extent]  its top level's width, height and depth, which
         *     a dirty rectangle or box in the guest may not leave
         * @param {{ format: number, pool: number }} [sends]  of a flat one whose updates the
         *     guest may answer for
         * @returns {number} the block, or 0 when there is no memory for one
         */
        attachTexture(texture, count = 0, extent = [0, 0, 0], sends = undefined){
            const existing = textureBlocks.get(texture);
            if (existing)
            {
                return existing.block;
            }
            const owner = place();
            const bytes = texture.cube ? TEXTURE.CUBE_SIZE : TEXTURE.SIZE;
            const block = carve(bytes);
            if (block === 0)
            {
                return 0;
            }
            guest.fill(block, 0, bytes);
            guest.set32(block + TEXTURE.LEVEL_COUNT, texture.levels ?? 1);
            guest.set32(block + TEXTURE.COUNT, count);
            // No extent, no dirty region in the guest: an empty one refuses them all.
            guest.set32(block + TEXTURE.DEVICE, owner);
            guest.set32s(block + TEXTURE.DEVICE + 4, extent);
            guest.set32(block + TEXTURE.SENT_AT, -1);
            // A level whose block came first does not say whose it is, so its lock waits for none.
            if (sends && !unnamed.has(texture) && (texture.levels ?? 1) <= TEXTURE.LEVEL_SLOTS)
            {
                guest.set32(block + TEXTURE.FORMAT, sends.format);
                guest.set32(block + TEXTURE.POOL, sends.pool);
            }
            textureBlocks.set(texture, { block });
            keepFor(texture, block, bytes);
            return block;
        },

        /**
         * A surface's block, made on first use, with its description, which
         * `describe` writes at the address it is given.
         *
         * @param {object} surface @param {(at: number) => void} describe
         * @returns {number} the block, or 0 when there is no memory for one
         */
        attachSurface(surface, describe){
            const existing = surfaceBlocks.get(surface);
            if (existing !== undefined)
            {
                return existing;
            }
            const block = carve(SURFACE.SIZE);
            if (block === 0)
            {
                return 0;
            }
            guest.fill(block, 0, SURFACE.SIZE);
            describe(block + SURFACE.DESC);
            guest.set32(block + SURFACE.LEVEL, levelBlocks.get(surface) ?? 0);
            guest.set32(block + SURFACE.OWNER, address);
            const container = /** @type {{ container?: object }} */ (surface).container;
            if (container)
            {
                let number = containerNumbers.get(container);
                if (number === undefined)
                {
                    number = ++containersNumbered;
                    containerNumbers.set(container, number);
                }
                guest.set32(block + SURFACE.CONTAINER, number);
            }
            surfaceBlocks.set(surface, block);
            keepFor(container ?? surface, block, SURFACE.SIZE, surface);
            return block;
        },

        /**
         * Whether the program was handed a surface of a texture, whose block has to hear of
         * the texture's own locks.
         *
         * @param {object} texture @returns {boolean}
         */
        surfaced: texture=>containerNumbers.has(texture),

        /**
         * A query's block, made on first use: its type, for the guest's
         * methods of an event query.
         *
         * @param {{ type: number }} query
         * @returns {number} the block, or 0 when there is no memory for one
         */
        attachQuery(query){
            const existing = queryBlocks.get(query);
            if (existing !== undefined)
            {
                return existing;
            }
            // One given back goes on numbering its measurements: a count the played side writes
            // late for the query before lands on none of this one's (`QUERY.STATE`).
            const last = spare.get(QUERY.SIZE)?.at(-1);
            const measured = last === undefined ? 0
                : guest.u32(last + QUERY.STATE) & ~COUNT_STATE.MASK;
            const block = carve(QUERY.SIZE);
            if (block === 0)
            {
                return 0;
            }
            guest.set32s(block, [0, query.type, measured, 0, 0]);
            queryBlocks.set(query, block);
            keepFor(query, block, QUERY.SIZE);
            return block;
        },

        /**
         * A level's block (`LEVEL`), made the first time the guest is to lock
         * it -- the second the host locked it, so that a level written once
         * as it loads gets none -- and written where the guest finds it: the
         * texture's table, at `index` of its `face` if it is a cube, and the surface's own block.
         *
         * @param {ShadowLevel['level']} level
         * @param {{ family: object, lock: ShadowLevel['lock'], unlock: ShadowLevel['unlock'],
         *     locked: boolean, slow: boolean, base: number,
         *     rowPitch: number, slicePitch: number, width: number, height: number,
         *     depth: number, texelBytes: number, sampled: boolean,
         *     texture?: ShadowTexture, index?: number, face?: number }} info
         * @returns {number} the block, or 0 when there is no memory for one
         */
        attachLevel(level, info){
            let block = levelBlocks.get(level);
            if (block === undefined)
            {
                const owner = place();
                block = owner === 0 ? 0 : carve(LEVEL.SIZE);
                if (block === 0)
                {
                    return 0;
                }
                /** @type {ShadowLevel} */
                const entry = { level, family: info.family, lock: info.lock, unlock: info.unlock,
                    hostLocked: info.locked, slow: info.slow, base: info.base };
                // A carved page can be recycled. Clear also the words the
                // lock routine will populate later.
                guest.fill(block, 0, LEVEL.SIZE);
                guest.set32(block + LEVEL.FLAGS, levelFlags(entry));
                guest.set32(block + LEVEL.BASE, info.base);
                guest.set32(block + LEVEL.LOCKED, info.locked ? 1 : 0);
                guest.set32(block + LEVEL.ROW_PITCH, info.rowPitch);
                guest.set32(block + LEVEL.DEVICE, owner);
                guest.set32(block + LEVEL.SLICE_PITCH, info.slicePitch);
                guest.set32(block + LEVEL.WIDTH, info.width);
                guest.set32(block + LEVEL.HEIGHT, info.height);
                guest.set32(block + LEVEL.DEPTH, info.depth);
                guest.set32(block + LEVEL.TEXEL_BYTES, info.texelBytes);
                guest.set32(block + LEVEL.SAMPLED, info.sampled ? 1 : 0);
                levels.set(block, entry);
                levelBlocks.set(level, block);
                keepFor(info.family, block, LEVEL.SIZE, level);
                const surface = surfaceBlocks.get(level);
                if (surface !== undefined)
                {
                    guest.set32(surface + SURFACE.LEVEL, block);
                }
            }
            const textured = textureBlocks.get(/** @type {ShadowTexture} */ (info.family));
            guest.set32(block + LEVEL.TEXTURE, textured?.block ?? 0);
            textured ?? unnamed.add(info.family);
            const table = info.texture ? textureBlocks.get(info.texture) : undefined;
            const index = info.index ?? TEXTURE.LEVEL_SLOTS;
            if (table && index < TEXTURE.LEVEL_SLOTS)
            {
                guest.set32(table.block + 4 * index + (info.face === undefined ? TEXTURE.LOCKS
                    : TEXTURE.FACES + 4 * TEXTURE.LEVEL_SLOTS * info.face), block);
            }
            return block;
        },

        /**
         * After the host locked or unlocked a level itself, what the guest did
         * to it replayed first (`sync`): the block says so, and the guest's
         * routines refuse a second lock the way the host would.
         *
         * @param {object} level @param {boolean} locked
         */
        noteLevelLocked(level, locked){
            const block = levelBlocks.get(level);
            const entry = block === undefined ? undefined : levels.get(block);
            if (block === undefined || !entry)
            {
                return;
            }
            holding(()=>{
                entry.hostLocked = locked;
                guest.set32(block + LEVEL.LOCKED, locked ? 1 : 0);
                guest.set32(block + LEVEL.FLAGS, levelFlags(entry));
            });
        },

        /**
         * A device context taken or given back on a texture's level, or on a
         * surface of its own, or pixels on their way into one and come: until
         * each that began has ended, every level's lock is the host's, which
         * refuses it or waits.
         *
         * @param {object} family @param {boolean} busy
         */
        familyBusy(family, busy){
            const reasons = (busyFamilies.get(family) ?? 0) + (busy ? 1 : -1);
            if (reasons > 0)
            {
                busyFamilies.set(family, reasons);
            }
            else
            {
                busyFamilies.delete(family);
            }
            holding(()=>{
                for (const [block, entry] of levels)
                {
                    if (entry.family === family)
                    {
                        guest.set32(block + LEVEL.FLAGS, levelFlags(entry));
                    }
                }
            });
        },

        /**
         * The host published a level's surface: the guest may hand that
         * pointer out itself from now on.
         *
         * @param {ShadowTexture} texture @param {number} level @param {number} pointer
         */
        noteLevel(texture, level, pointer){
            const entry = textureBlocks.get(texture);
            if (!entry || level >= TEXTURE.LEVEL_SLOTS || pointer === 0)
            {
                return;
            }
            guest.set32(entry.block + TEXTURE.LEVELS + level * 4, pointer);
        },

        /**
         * Before the host locks or unlocks a buffer itself: what the guest
         * did to it is replayed first, so the host's call meets the state the
         * program left.
         *
         * @param {ShadowBuffer} buffer
         */
        settleBuffer(buffer){
            const block = blockOf.get(buffer);
            if (block !== undefined)
            {
                holding(()=>settle(block));
            }
            else
            {
                settled.unattached++;
            }
        },

        /**
         * After the host locked or unlocked a buffer itself: the block says
         * so, and the guest routine refuses a second lock or a stray unlock
         * the way the host would.
         *
         * @param {ShadowBuffer} buffer @param {boolean} locked
         */
        noteLocked(buffer, locked){
            const block = blockOf.get(buffer);
            const entry = block === undefined ? undefined : blocks.get(block);
            if (block === undefined || !entry)
            {
                return;
            }
            holding(()=>noteLockedNow(block, entry, locked));
        },

        /**
         * A buffer's Lock reached the host: which of the routine's reasons
         * sent it here (`hostLocks`), read from the words the routine read,
         * before the ring is played and clears them.
         *
         * @param {ShadowBuffer} buffer @param {number} flags
         */
        noteHostLock(buffer, flags){
            const block = blockOf.get(buffer);
            const why = block === undefined || address === 0 ? 'other'
                : guest.u32(block + BUFFER.LOCKED) !== 0 ? 'locked'
                    : (flags & D3DLOCK_READONLY) !== 0 ? 'readonly'
                        : (flags & (D3DLOCK_NOOVERWRITE | D3DLOCK_DISCARD)) === D3DLOCK_NOOVERWRITE
                            ? 'other'
                            : guest.u32(address + SHADOW.DRAWS_PENDING) !== 0 ? 'pending'
                                : guest.u32(block + BUFFER.LENT) !== 0 ? 'lent' : 'other';
            hostLocks[why]++;
            if ((why === 'pending' || why === 'lent') && block !== undefined
                && (flags & (D3DLOCK_NOOVERWRITE | D3DLOCK_DISCARD)) === D3DLOCK_DISCARD)
            {
                addSpare(block, buffer);
            }
        },

        /** A frame of the device's was presented. */
        presented(){
            if (spared && ++frames % SPARE_FRAMES === 0)
            {
                spared = false;
                blocks.forEach(giveBackIdle);
            }
        },

        /**
         * A buffer's Lock the host is about to make, the ring played.
         *
         * @param {ShadowBuffer} buffer @param {number} offset @param {number} size
         * @param {number} flags
         */
        beforeLock(buffer, offset, size, flags){
            const block = blockOf.get(buffer);
            const entry = block === undefined ? undefined : blocks.get(block);
            if (block !== undefined && entry?.read && !entry.hostLocked
                && (flags & (D3DLOCK_NOOVERWRITE | D3DLOCK_DISCARD | D3DLOCK_READONLY))
                    === D3DLOCK_DISCARD && offset + size <= buffer.length
                && guest.u32(block + BUFFER.LOCKED) === 0)
            {
                movedOff(block, entry, offset, size);
            }
        },

        /**
         * A level's LockRect or LockBox reached the host: counted as
         * `noteHostLock` counts a buffer's, before the ring is played.
         *
         * @param {object | null} level  null for one with no block to look at
         * @param {string} kind
         */
        noteHostLevelLock(level, kind){
            const block = level === null ? undefined : levelBlocks.get(level);
            const entry = block === undefined ? undefined : levels.get(block);
            const placed = block !== undefined && entry !== undefined && address !== 0;
            const pending = placed && guest.u32(block + LEVEL.SAMPLED) !== 0
                && guest.u32(address + SHADOW.DRAWS_PENDING) !== 0;
            const held = placed
                && (guest.u32(block + LEVEL.LOCKED) !== 0 || guest.u32(block + LEVEL.TAKEN) !== 0);
            const why = !placed ? 'unplaced'
                : entry.slow ? 'slow'
                    : busyFamilies.has(entry.family) ? 'busy'
                        : held ? 'held'
                            : pending ? 'pending' : 'other';
            hostLevelLocks[why]++;
            if (hostLevelKinds.size < 64 || hostLevelKinds.has(kind))
            {
                hostLevelKinds.set(kind, (hostLevelKinds.get(kind) ?? 0) + 1);
            }
        },

        diagnostics: ()=>({
            // Numbers rather than booleans: a report keeps a flat structure of
            // numbers and drops anything else.
            placed: address !== 0 ? 1 : 0,
            // Where its block lies: past 1 GiB each address in it is an object in Chrome.
            at: address,
            slowPath: slow ? 1 : 0,
            // Buffer locks and unlocks that never crossed into the host, as of
            // the last entry that settled a buffer the guest let go of.
            lockCalls,
            unlockCalls,
            buffers: blocks.size,
            unsettled: lockedInGuest.size,
            levels: levels.size,
            refused,
            // The host's takes of the device's lock that waited for a routine,
            // how long in all, and how many it broke at HELD_WAIT_MS.
            heldWaits: heldWaits.count,
            heldWaitMs: Math.round(heldWaits.ms),
            heldBroken: heldWaits.broken,
            hostLocks: { ...hostLocks },
            // Ranges unlocked in the guest: sent to the device, or lost and why.
            settled: { ...settled },
            // And the bytes those moves copied in the guest (`moveCopyCode`).
            moved: { ...moved, copied: address === 0 ? 0
                : guest.u32(address + SHADOW.MOVE_COPIED)
                    + guest.u32(address + SHADOW.MOVE_COPIED + 4) * 2 ** 32 },
            held: { ...heldReplays },
            updates: { ...updates },
            hostLevelLocks: { ...hostLevelLocks },
            hostLevelKinds: Object.fromEntries([...hostLevelKinds].sort((a, b)=>b[1] - a[1])
                .slice(0, 12)),
            // Calls the command ring carried past the bridge, and those it holds yet.
            commandCalls: commandReader?.taken() ?? 0,
            commandsQueued: commandReader?.queued() ?? 0,
            // Why routines left for the host, as they counted (`LEFT_HELD`...).
            left: address === 0 ? { held: 0, host: 0, waited: 0, full: 0, checks: 0 } : {
                held: guest.u32(address + SHADOW.LEFT_HELD),
                host: guest.u32(address + SHADOW.LEFT_HOST),
                // No leaving: a lock another routine held, had by a short wait.
                waited: guest.u32(address + SHADOW.HELD_WAITED),
                full: guest.u32(address + SHADOW.LEFT_FULL),
                checks: guest.u32(address + SHADOW.LEFT_CHECKS),
            },
        }),
    };
}

/**
 * A mirror as the host keeps it (`HOST_MIRRORS`): the x86 one's work on the
 * block, from the call's arguments (`this` not among them); false where the
 * x86 one goes to the host, 'same' where it answers with no record (`storeState`).
 *
 * @typedef {(memory: GuestPort, block: number, args: number[]) => boolean | 'same'} HostMirror
 */

/**
 * `storeState` as the host keeps it.
 *
 * @param {GuestPort} m @param {number} block @param {number} at @param {number} value
 * @returns {true | 'same'}
 */
const storeStateWord = (m, block, at, value)=>{
    if ((m.u32(block + SHADOW.FLAGS) & FLAG_STALE) === 0 && m.u32(at) === value)
    {
        return 'same';
    }
    m.set32(at, value);
    return true;
};

/**
 * Whether bit `index` of the bit string at `at` is set, as `bt` reads one.
 *
 * @param {GuestPort} m @param {number} at @param {number} index
 */
const bitAt = (m, at, index)=>((m.u32(at + 4 * (index >>> 5)) >>> (index & 31)) & 1) === 1;

/**
 * The DRAWABLE word changed: `clear` bits off, then `set` on.
 *
 * @param {GuestPort} m @param {number} block @param {number} clear @param {number} set
 */
const drawable = (m, block, clear, set)=>m.set32(block + SHADOW.DRAWABLE,
    ((m.u32(block + SHADOW.DRAWABLE) & ~clear) | set) >>> 0);

/** STREAM as stream zero alone has it, as the routine of that name. @param {GuestPort} m
 * @param {number} block */
const streamByItself = (m, block)=>
    ((m.u32(block + SHADOW.DRAWABLE) & DRAW.STREAM_ZERO) !== 0 ? DRAW.STREAM : 0);

/**
 * `rectWithin` as the host checks it: no rectangle, or one within the
 * surface whose block is `owner` and not empty, its words unsigned.
 *
 * @param {GuestPort} m @param {number} rect @param {number} owner
 */
const hostRectWithin = (m, rect, owner)=>{
    if (rect === 0)
    {
        return true;
    }
    const right = m.u32(rect + 8);
    const bottom = m.u32(rect + 12);
    return m.u32(rect) < right && m.u32(rect + 4) < bottom
        && right <= m.u32(owner + SURFACE.DESC + 24)
        && bottom <= m.u32(owner + SURFACE.DESC + 28);
};

/**
 * A pointer at its place of what is bound, as `boundPointer` keeps it.
 * @param {GuestPort} m @param {number} block @param {number} place @param {number} pointer
 */
const boundWord = (m, block, place, pointer)=>{
    m.set32(block + SHADOW.BOUND + 4 * place, pointer);
    m.set8(block + SHADOW.BOUND_VALID + place, 1);
    return true;
};
/**
 * A texture at its place, the one there said to be let go of (`textureLetGo`).
 *
 * @param {GuestPort} m @param {number} block @param {number} place @param {number} pointer
 */
const boundTexture = (m, block, place, pointer)=>{
    const was = m.u32(block + SHADOW.BOUND + 4 * place);
    const texture = was === 0 ? 0 : m.u32(was + 4);
    if (texture !== 0)
    {
        m.set32(texture + TEXTURE.UNBOUND_AT, m.u32(block + SHADOW.PLAYS));
    }
    return boundWord(m, block, place, pointer);
};
/**
 * SetStreamSource's, as `BOUND_MIRRORS` keeps it: unbinding leaves the offset and the stride.
 *
 * @param {GuestPort} m @param {number} block @param {number} stream @param {number} buffer
 * @param {number | null} offset  none where the version has none @param {number} stride
 */
const boundStream = (m, block, stream, buffer, offset, stride)=>{
    if (stream >= BOUND.STREAM_COUNT)
    {
        return false;
    }
    if (buffer !== 0)
    {
        if (offset !== null)
        {
            m.set32(block + SHADOW.STREAM_PLACES + 8 * stream, offset);
        }
        m.set32(block + SHADOW.STREAM_PLACES + 8 * stream + 4, stride);
    }
    return boundWord(m, block, BOUND.STREAMS + stream, buffer);
};

/**
 * The mirrors of `RENDER_STATE_MIRROR` and its kin, in JavaScript: what the
 * host does in place of a command routine (`appendCommand`) keeps the block
 * as the routine would, which the gate holds them to, input by input.
 */
export const HOST_MIRRORS = Object.freeze({
    /** @type {HostMirror} */
    software: (m, block, [on])=>{
        const at = block + SHADOW.SOFTWARE;
        const value = on === 0 ? 0 : 1;
        if (m.u32(block + SHADOW.CREATION + 4) === 0)
        {
            return false;
        }
        if (m.u32(at) === value)
        {
            return 'same';
        }
        if ((m.u32(block + SHADOW.CREATION + 12) & D3DCREATE_MIXED_VERTEXPROCESSING) === 0)
        {
            return false;
        }
        m.set32(at, value);
        return true;
    },
    /** @type {HostMirror} */
    renderState: (m, block, [state, value])=>{
        if (state >= SHADOW.RENDER_STATE_COUNT
            || !bitAt(m, block + SHADOW.RENDER_STATE_VALID, state))
        {
            return false;
        }
        return storeStateWord(m, block, block + SHADOW.RENDER_STATES + 4 * state, value);
    },
    /** @type {HostMirror} */
    transform: (m, block, [type, matrix])=>{
        let slot = type;
        if (type < WORLD_SLOT)
        {
            if (((ANSWERED_TRANSFORMS >>> type) & 1) === 0)
            {
                return false;
            }
        }
        else
        {
            slot = (type - (WORLD_TYPE - WORLD_SLOT)) >>> 0;
            if (slot < WORLD_SLOT || slot >= SHADOW.TRANSFORM_SLOTS)
            {
                return false;
            }
        }
        if (matrix === 0)
        {
            return false;
        }
        m.copy(block + SHADOW.TRANSFORMS + slot * 64, matrix, 64);
        return true;
    },
    /** @type {HostMirror} */
    viewport9: (m, block, [viewport])=>{
        if (viewport === 0 || (m.u32(viewport) | 0) < 0 || (m.u32(viewport + 4) | 0) < 0
            || m.u32(viewport + 8) === 0 || m.u32(viewport + 12) === 0)
        {
            return false;
        }
        m.copy(block + SHADOW.VIEWPORT, viewport, 24);
        return true;
    },
    /** @type {HostMirror} */
    renderTarget: (m, block, [index, surface])=>{
        if (index !== 0)
        {
            return true;
        }
        if (surface === 0)
        {
            return false;
        }
        const desc = m.u32(surface + 4) + SURFACE.DESC;
        const width = m.u32(desc + 24);
        const height = m.u32(desc + 28);
        m.set32(block + SHADOW.VIEWPORT + 8, width);
        m.set32(block + SHADOW.TARGET_WIDTH, width);
        m.set32(block + SHADOW.VIEWPORT + 12, height);
        m.set32(block + SHADOW.TARGET_HEIGHT, height);
        m.set32(block + SHADOW.VIEWPORT, 0);
        m.set32(block + SHADOW.VIEWPORT + 4, 0);
        m.set32(block + SHADOW.VIEWPORT + 16, 0);
        m.set32(block + SHADOW.VIEWPORT + 20, 0x3f800000);
        m.set32(block + SHADOW.SCISSOR, 0);
        m.set32(block + SHADOW.SCISSOR + 4, 0);
        m.set32(block + SHADOW.SCISSOR + 8, width);
        m.set32(block + SHADOW.SCISSOR + 12, height);
        m.set32(block + SHADOW.TARGETS_VALID, m.u32(block + SHADOW.TARGETS_VALID) & ~1);
        const cell = m.u32(surface + 8);
        if (cell !== 0)
        {
            m.set32(block + SHADOW.TARGETS + 4, cell);
            m.set32(block + SHADOW.TARGETS, surface);
            m.set32(block + SHADOW.TARGETS_VALID, m.u32(block + SHADOW.TARGETS_VALID) | 1);
        }
        return true;
    },
    /** @type {HostMirror} */
    scissor: (m, block, [rect])=>{
        if (rect === 0)
        {
            return false;
        }
        m.copy(block + SHADOW.SCISSOR, rect, 16);
        return true;
    },
    /** @type {HostMirror} */
    stretch: (m, block, [source, sourceRect, target, targetRect])=>{
        if (m.u32(block + SHADOW.ELSEWHERE) === 0 || source === 0 || target === 0)
        {
            return false;
        }
        const from = m.u32(source + 4);
        const to = m.u32(target + 4);
        if (from === 0 || to === 0 || from === to
            || m.u32(from + SURFACE.DESC + 12) !== 0 || m.u32(to + SURFACE.DESC + 12) !== 0
            || (m.u32(from + SURFACE.DESC + 8) & D3DUSAGE_RENDERTARGET) === 0
            || (m.u32(to + SURFACE.DESC + 8) & D3DUSAGE_RENDERTARGET) === 0)
        {
            return false;
        }
        const container = m.u32(from + SURFACE.CONTAINER);
        return (container === 0 || container !== m.u32(to + SURFACE.CONTAINER))
            && hostRectWithin(m, sourceRect, from) && hostRectWithin(m, targetRect, to);
    },
    /** @type {HostMirror} */
    depthStencil: (m, block, [surface])=>{
        const depth = surface === 0 ? 0
            : DRAW.DEPTH | (m.u32(m.u32(surface + 4) + SURFACE.DESC) === D3DFMT_D24S8
                ? DRAW.STENCIL : 0);
        drawable(m, block, DRAW.DEPTH | DRAW.STENCIL, depth);
        m.set32(block + SHADOW.TARGETS_VALID, m.u32(block + SHADOW.TARGETS_VALID) & ~2);
        const cell = surface === 0 ? 0 : m.u32(surface + 8);
        if (surface === 0 || cell !== 0)
        {
            m.set32(block + SHADOW.TARGETS + 12, cell);
            m.set32(block + SHADOW.TARGETS + 8, surface);
            m.set32(block + SHADOW.TARGETS_VALID, m.u32(block + SHADOW.TARGETS_VALID) | 2);
        }
        return true;
    },
    /** Direct3D 8's CopyRects, as `COPY_GUARD_8` takes it. @type {HostMirror} */
    copy8: (m, block, [source, rects, , target])=>{
        if (rects !== 0 || !HOST_MIRRORS.stretch(m, block, [source, 0, target, 0]))
        {
            return false;
        }
        const from = m.u32(source + 4) + SURFACE.DESC;
        const to = m.u32(target + 4) + SURFACE.DESC;
        return [0, 24, 28].every(offset=>m.u32(from + offset) === m.u32(to + offset));
    },
    /** Direct3D 8's SetRenderTarget: the target, then its depth surface or none. @type {HostMirror} */
    renderTarget8: (m, block, [target, depth])=>HOST_MIRRORS.renderTarget(m, block, [0, target])
        && HOST_MIRRORS.depthStencil(m, block, [depth]),
    /** @type {HostMirror} */
    samplerState: (m, block, [sampler, type, value])=>{
        if (sampler >= SHADOW.SAMPLER_COUNT || type >= SHADOW.SAMPLER_STATE_STRIDE)
        {
            return false;
        }
        return storeStateWord(m, block, block + SHADOW.SAMPLER_STATES + 4 * ((sampler << 4) + type),
            value);
    },
    /** @param {number} types @returns {HostMirror} */
    stageState: types=>(m, block, [stage, type, value])=>{
        if (type >= SHADOW.STAGE_STATE_STRIDE || ((types >>> type) & 1) === 0
            || stage >= SHADOW.STAGE_COUNT)
        {
            return false;
        }
        return storeStateWord(m, block, block + SHADOW.STAGE_STATES + 4 * ((stage << 5) + type),
            value);
    },
    /** @type {HostMirror} */
    beginScene: (m, block)=>{
        drawable(m, block, 0, DRAW.SCENE);
        return true;
    },
    /** @type {HostMirror} */
    endScene: (m, block)=>{
        drawable(m, block, DRAW.SCENE, 0);
        return true;
    },
    /** @type {HostMirror} */
    texture9: (m, block, [stage, texture])=>boundTexture(m, block,
        stage < BOUND.STAGE_COUNT ? stage : stage - D3DDMAPSAMPLER + BOUND.SAMPLERS, texture),
    /** @type {HostMirror} */
    texture8: (m, block, [stage, texture])=>boundTexture(m, block, stage, texture),
    /** @type {HostMirror} */
    vertexShader: (m, block, [shader])=>boundWord(m, block, BOUND.VERTEX_SHADER, shader),
    /** @type {HostMirror} */
    pixelShader: (m, block, [shader])=>boundWord(m, block, BOUND.PIXEL_SHADER, shader),
    /** @type {HostMirror} */
    fvf: (m, block, [fvf])=>{
        if (fvf !== 0)
        {
            m.set32(block + SHADOW.VERTEX_FORMAT, fvf);
            m.set8(block + SHADOW.BOUND_VALID + BOUND.FORMAT, 1);
            m.set8(block + SHADOW.BOUND_VALID + BOUND.DECLARATION, 0);
            drawable(m, block, DRAW.DECLARED | DRAW.STREAM,
                ((fvf & 0x0e) !== 0 ? DRAW.DECLARED : 0) | streamByItself(m, block));
        }
        return true;
    },
    /** @type {HostMirror} */
    declaration: (m, block, [declaration])=>{
        drawable(m, block, DRAW.DECLARED | DRAW.STREAM,
            (declaration !== 0 ? DRAW.DECLARED : 0) | streamByItself(m, block));
        m.set8(block + SHADOW.BOUND_VALID + BOUND.FORMAT, 0);
        return boundWord(m, block, BOUND.DECLARATION, declaration);
    },
    /** @type {HostMirror} */
    streamSource9: (m, block, [stream, buffer, offset, stride])=>{
        if (stream === 0)
        {
            drawable(m, block, DRAW.STREAM | DRAW.STREAM_ZERO, buffer !== 0 && stride !== 0
                && ((offset % stride) & 3) === 0 ? DRAW.STREAM | DRAW.STREAM_ZERO : 0);
        }
        return boundStream(m, block, stream, buffer, offset, stride);
    },
    /** @type {HostMirror} */
    streamSource8: (m, block, [stream, buffer, stride])=>{
        if (stream === 0)
        {
            drawable(m, block, DRAW.STREAM, buffer !== 0 ? DRAW.STREAM : 0);
        }
        return boundStream(m, block, stream, buffer, null, stride);
    },
    /** @type {HostMirror} */
    indices: (m, block, [indices])=>{
        drawable(m, block, DRAW.INDEXED, indices !== 0 ? DRAW.INDEXED : 0);
        return boundWord(m, block, BOUND.INDICES, indices);
    },
    /** Direct3D 8's, with the base vertex beside. @type {HostMirror} */
    indices8: (m, block, [indices, base])=>{
        m.set32(block + SHADOW.BASE_VERTEX, base);
        return HOST_MIRRORS.indices(m, block, [indices]);
    },
});

/**
 * A cube's level by its place among all the faces', each face's one after another, as its
 * surfaces are numbered (`ResourceTexture`); past the last for one it has none of.
 *
 * @param {{ levels?: number }} texture @param {number} face @param {number} level
 */
export const facePlace = ({ levels = 1 }, face, level)=>(
    face >>> 0 < TEXTURE.FACE_COUNT && level >>> 0 < levels ? face * levels + level
        : TEXTURE.FACE_COUNT * levels);

/**
 * Which level a LockRect or LockBox names, told by how many arguments the
 * method takes: a surface's or a volume's (out, rectangle or box, flags) is
 * its own, null; a texture's takes the level first; a cube's the face and the
 * level.
 *
 * @param {number[]} args @param {any} object
 * @returns {number | null}
 */
export const levelIndex = (args, object)=>(args.length === 3 ? null
    : args.length === 4 ? args[0] >>> 0 : facePlace(object, args[0], args[1]));

/**
 * The host's side of the levels the guest locks, as both versions' seams
 * keep it: after each lock or unlock the host made itself, the level's block
 * is told (`noteLevelLocked`), and the second time the host locks a level it
 * gets one (`attachLevel`), described from the level -- its bytes, pitches
 * and extent, whether a draw may read it -- with the lock and unlock the host
 * replays the guest's through. A level of a texture is reached by its index,
 * once; a surface of its own is its own level.
 *
 * @param {{ shadowOf: (object: any) => (ReturnType<typeof createShadow> | null | undefined) }}
 *     seam
 */
export function createLevelLocks({ shadowOf }){
    /** Each texture's levels the host has reached, by index. @type {WeakMap<object, any[]>} */
    const reached = new WeakMap();
    /**
     * The levels the host has locked once, by what they are levels of: a bit a level, kept
     * so that a level locked only once is not made a surface for it.
     *
     * @type {WeakMap<object, number[]>}
     */
    const lockedOnce = new WeakMap();
    /** Whether the host locks it for the first time. @param {any} object @param {number | null} index */
    const firstLock = (object, index)=>{
        const inside = index === null && object.container && typeof object.place === 'number';
        const of = inside ? object.container : object;
        const place = inside ? object.place : index ?? 0;
        let words = lockedOnce.get(of);
        if (!words)
        {
            words = [];
            lockedOnce.set(of, words);
        }
        while (words.length <= place >> 5)
        {
            words.push(0);
        }
        const bit = 1 << (place & 31);
        const first = (words[place >> 5] & bit) === 0;
        words[place >> 5] |= bit;
        return first;
    };

    /**
     * A texture's level, taken and given back as GetSurfaceLevel and a
     * Release would, and kept.
     *
     * @param {any} texture @param {number} index
     */
    const levelOf = (texture, index)=>{
        let levels = reached.get(texture);
        if (!levels)
        {
            levels = [];
            reached.set(texture, levels);
        }
        if (!levels[index])
        {
            /** @type {{ surface?: any, volume?: any }} */
            const out = {};
            const hr = texture.cube
                ? texture.GetCubeMapSurface(Math.floor(index / texture.levels),
                    index % texture.levels, out)
                : typeof texture.GetVolumeLevel === 'function'
                    ? texture.GetVolumeLevel(index, out) : texture.GetSurfaceLevel(index, out);
            const level = out.volume ?? out.surface;
            if (hr !== 0 || !level)
            {
                return null;
            }
            level.release();
            levels[index] = level;
        }
        return levels[index];
    };

    /**
     * What the guest's routines need of a level: null for one it does not
     * lock at all.
     *
     * @param {any} level
     */
    const describe = level=>{
        /** @type {{ desc?: any }} */
        const held = {};
        if (typeof level.base !== 'number' || level.GetDesc(held) !== 0 || !held.desc)
        {
            return null;
        }
        const { Format, Usage, Pool, Width, Height, Depth = 1 } = held.desc;
        const format = FORMAT_INFO[Format];
        // A block of texels, or a pair of them sharing their colour, is not
        // addressed a texel at a time; a target or a depth surface reads back.
        const whole = format !== undefined && format.blockSize === undefined
            && format.held !== true;
        const rowPitch = surfacePitch(Format, Width);
        const sampled = Pool !== D3DPOOL.SYSTEMMEM && Pool !== D3DPOOL.SCRATCH;
        return {
            base: level.base, rowPitch, slicePitch: rowPitch * Height, width: Width,
            height: Height, depth: Depth, texelBytes: whole ? format.bytesPerPixel : 0, sampled,
            slow: !whole || (Usage & (D3DUSAGE.RENDERTARGET | D3DUSAGE.DEPTHSTENCIL)) !== 0,
        };
    };

    return {
        /**
         * A level's lock reached the host, before the ring is played: told to
         * the device's shadow with the level's kind. A level the host has not
         * reached yet is not reached here -- getting one is a call the
         * recording sends -- and has no block to look at anyway.
         *
         * @param {any} owner  the device
         * @param {any} object  the texture, or the surface or volume
         * @param {number | null} index  the texture's level, a cube's by its place
         *     (`facePlace`), null for a surface or a volume
         */
        hostLock(owner, object, index){
            const shadow = shadowOf(owner);
            if (!shadow)
            {
                return;
            }
            const level = index === null ? object : reached.get(object)?.[index] ?? null;
            /** @type {{ desc?: any }} */
            const held = {};
            const desc = level !== null && level.GetDesc(held) === 0 ? held.desc : undefined;
            shadow.noteHostLevelLock(level, desc
                ? `${desc.Width}x${desc.Height} ${desc.Format} u${desc.Usage} p${desc.Pool}`
                : 'unreached');
        },

        /**
         * After the host's own lock or unlock of a level that answered D3D_OK.
         *
         * @param {any} owner  the device
         * @param {any} object  the texture, or the surface
         * @param {number | null} index  the texture's level, a cube's by its place
         *     (`facePlace`), null for a surface
         * @param {boolean} locked
         */
        locked(owner, object, index, locked){
            const shadow = shadowOf(owner);
            if (!shadow || (locked && firstLock(object, index)))
            {
                return;
            }
            // No block to tell: neither the guest nor the program has this level.
            if (!locked && index !== null && !reached.get(object)?.[index]
                && !shadow.surfaced(object))
            {
                return;
            }
            const level = index === null ? object : levelOf(object, index);
            if (!level)
            {
                return;
            }
            const info = locked ? describe(level) : null;
            if (info)
            {
                const volume = typeof level.LockBox === 'function';
                const { cube = false, levels = 1 } = index === null ? {} : object;
                shadow.attachLevel(level, {
                    ...info, locked: true, family: level.container ?? level,
                    texture: index === null ? undefined : object,
                    index: index === null ? undefined : cube ? index % levels : index,
                    face: cube ? Math.floor(/** @type {number} */ (index) / levels) : undefined,
                    lock: volume
                        ? (box, flags)=>level.LockBox({}, box, flags)
                        : (box, flags)=>level.LockRect({}, box && { left: box.left,
                            top: box.top, right: box.right, bottom: box.bottom }, flags),
                    unlock: volume ? ()=>level.UnlockBox() : ()=>level.UnlockRect(),
                });
            }
            shadow.noteLevelLocked(level, locked);
        },
        /**
         * A copy back from the GPU was asked into a surface: while its pixels are coming
         * (`filling`, a recording's) every lock of its levels is the host's, which waits for
         * them. The guest answered from the third lock on with the bytes there were.
         *
         * @param {any} owner  the device
         * @param {any} surface
         */
        filling(owner, surface){
            const coming = surface?.filling;
            const shadow = coming ? shadowOf(owner) : null;
            if (!shadow)
            {
                return;
            }
            const family = surface.container ?? surface;
            shadow.familyBusy(family, true);
            coming.then(()=>shadow.familyBusy(family, false));
        },
    };
}

/**
 * A command routine's work done by the host (`commandCode`): for a call the
 * host makes to a device's method from driven steps, the record the routine
 * would write is written into the ring, the block's mirrors kept as the
 * routine keeps them, and the call answered D3D_OK -- with no entry into the
 * guest, and nothing made before the ring is played, as the routine's call
 * is made. Undefined where the routine would go to the host: the slow path,
 * a check that fails, a full ring; the call then goes into the guest as it
 * came. A function or a state block's method (`thread`, `self`) is not one
 * this takes.
 *
 * @param {GuestPort} m @param {import('./routines/command.js').CommandShape} shape
 * @param {HostMirror | undefined} mirror  the routine's mirror, as the host keeps it
 * @param {number[]} call  the interface pointer, then the arguments
 * @returns {number | undefined}
 */
export function appendCommand(m, shape, mirror, call){
    const { fresh = false } = shape;
    if (shape.thread || shape.self)
    {
        return undefined;
    }
    // The arguments as unsigned words, `this` before them: read in place, not copied.
    /** @type {number[]} */
    const a = ARGUMENTS;
    for (let i = 1; i < call.length; i++)
    {
        a[i - 1] = call[i] >>> 0;
    }
    const block = m.u32(call[0] + 4);
    if (block === 0 || (m.u32(block) & (fresh ? FLAG_SLOW_PATH | FLAG_DRAW_STALE
        : FLAG_SLOW_PATH)) !== 0 || m.u32(block + SHADOW.COMMANDS) === 0)
    {
        return undefined;
    }
    // The device's lock, where the routine takes it (`takeHeld`): held -- by a
    // routine on another executor, or the host's own reading of the block --
    // the call goes into the guest as it came, and the routine goes to the host.
    const held = block + SHADOW.HELD;
    if (m.compareExchange32(held, 0, HELD_HOST) !== 0)
    {
        return undefined;
    }
    m.set32(held, HELD_HOST);
    try
    {
        return recordCommand(m, shape, mirror, block, a);
    }
    finally
    {
        m.set32(held, 0);
    }
}

/**
 * `appendCommand`'s work past the device's lock: the routine's checks, its
 * mirror and its record.
 *
 * @param {GuestPort} m @param {import('./routines/command.js').CommandShape} shape
 * @param {HostMirror | undefined} mirror @param {number} block @param {number[]} a
 * @returns {number | undefined}
 */
function recordCommand(m, shape, mirror, block, a){
    const { slot, args, pointer = -1, bytes = 0, count, draws = false, stale = false,
        staleDraws = false } = shape;
    const able = m.u32(block + SHADOW.DRAWABLE);
    if ((shape.needs && (able & shape.needs) !== shape.needs)
        || (shape.refuses && (able & shape.refuses) !== 0))
    {
        return undefined;
    }
    for (const { arg, ranges } of shape.within ?? [])
    {
        if (!ranges.some(([low, high])=>((a[arg] - low) >>> 0) <= ((high - low) >>> 0)))
        {
            return undefined;
        }
    }
    const paired = shape.refusedWhen;
    if (paired && a[paired.arg] === paired.equals >>> 0 && (a[paired.flagsOf] & paired.mask) !== 0)
    {
        return undefined;
    }
    if (shape.span !== undefined && count)
    {
        const end = a[shape.span] + a[count.arg];
        if (end > 0xffffffff || end > count.most)
        {
            return undefined;
        }
    }
    if (shape.below && a[shape.below.arg] >= m.u32(block + shape.below.word))
    {
        return undefined;
    }
    const validated = shape.validated;
    if (validated && (a[validated.arg] & validated.when) !== 0)
    {
        const table = block + SHADOW.VALIDATED
            + (validated.table ?? 0) * SHADOW.VALIDATED_SLOTS * 4;
        let seen = false;
        for (let index = 0; index < SHADOW.VALIDATED_SLOTS && !seen; index++)
        {
            seen = m.u32(table + 4 * index) === a[validated.arg];
        }
        if (!seen)
        {
            return undefined;
        }
    }
    for (const [flag, bits] of shape.flagNeeds?.pairs ?? [])
    {
        if ((a[shape.flagNeeds?.arg ?? 0] & flag) !== 0 && (able & bits) !== bits)
        {
            return undefined;
        }
    }
    for (const usage of usagesOf(shape))
    {
        const surface = a[usage.arg];
        const owner = surface === 0 ? 0 : m.u32(surface + 4);
        if (surface === 0 ? !usage.nullable
            : owner === 0 || m.u32(owner + SURFACE.OWNER) !== block
                || (m.u32(owner + SURFACE.DESC + 8) & usage.mask) === 0)
        {
            return undefined;
        }
    }
    if (shape.depthCovers && a[shape.depthCovers.depth] !== 0)
    {
        const depth = m.u32(a[shape.depthCovers.depth] + 4);
        const target = m.u32(a[shape.depthCovers.target] + 4);
        if ([24, 28].some(side=>m.u32(depth + SURFACE.DESC + side)
            < m.u32(target + SURFACE.DESC + side)))
        {
            return undefined;
        }
    }
    const range = shape.vertexRange;
    if (shape.token !== undefined
        && !(a[shape.token] < SHADOW.STATE_BLOCK_TOKENS && tokenBit(m, block, a[shape.token])))
    {
        return undefined;
    }
    if (range)
    {
        const owner = a[range.buffer] === 0 ? 0 : m.u32(a[range.buffer] + 4);
        const end = a[range.start] + a[range.count];
        if (owner === 0 || m.u32(owner + VERTEX_BUFFER7.LOCKED) !== 0 || end > 0xffffffff
            || end > m.u32(owner + VERTEX_BUFFER7.VERTICES))
        {
            return undefined;
        }
    }
    const size = copiedBytes(shape, a, pointer, bytes);
    if (size === null)
    {
        return undefined;
    }
    const mirrored = mirror?.(m, block, a) ?? true;
    if (mirrored !== true)
    {
        // A call the mirror found changes nothing is answered with no record.
        return mirrored === 'same' ? 0 : undefined;
    }
    const header = COMMAND.ARGS + 4 * args;
    const length = count !== undefined && count.shift < 2 ? (size + header + 3) & ~3
        : size + header;
    const head = m.u32(block + SHADOW.COMMAND_HEAD);
    if (head + length > m.u32(block + SHADOW.COMMAND_BYTES))
    {
        return undefined;
    }
    m.set32(block + SHADOW.COMMAND_HEAD, head + length);
    const record = (m.u32(block + SHADOW.COMMANDS) + head) >>> 0;
    m.set32(record + COMMAND.SLOT, slot);
    const rects = shape.rects ?? [];
    const indexed = shape.indexedVertices;
    const copied = indexed ? indexedBytes(a[indexed.type], a[indexed.count], a[indexed.format],
        a[indexed.minIndex] + a[indexed.vertices], a[indexed.stride]) : null;
    for (let arg = 0; arg < args; arg++)
    {
        const rect = rects.indexOf(arg);
        const copy = rect >= 0 ? record + header + RECT_BYTES * rect : record + header;
        m.set32(record + COMMAND.ARGS + 4 * arg, indexed && copied && arg === indexed.indices
            ? record + header : indexed && copied && arg === indexed.data
                ? record + header + copied.at
                : arg === pointer || rect >= 0 ? (a[arg] === 0 ? 0 : copy) : a[arg]);
    }
    if (pointer >= 0 && size > 0)
    {
        m.copy(record + header, a[pointer], size);
    }
    if (indexed && copied)
    {
        m.copy(record + header, a[indexed.indices], copied.indices);
        m.copy(record + header + copied.at, a[indexed.data], copied.vertices);
    }
    rects.forEach((arg, rect)=>{
        if (a[arg] !== 0)
        {
            m.copy(record + header + RECT_BYTES * rect, a[arg], RECT_BYTES);
        }
    });
    m.set32(record + COMMAND.BYTES, length);
    if (draws)
    {
        m.set32(block + SHADOW.DRAWS_PENDING, 1);
    }
    if (stale)
    {
        const drawsToo = staleDraws || (shape.token !== undefined
            && tokenBit(m, block + SHADOW.STATE_BLOCK_DRAWS - SHADOW.STATE_BLOCKS, a[shape.token]));
        m.set32(block, m.u32(block) | (drawsToo ? FLAG_STALE | FLAG_DRAW_STALE : FLAG_STALE));
    }
    return 0;
}

/**
 * A token's bit in the block's map of state blocks (`SHADOW.STATE_BLOCKS`).
 *
 * @param {GuestPort} m @param {number} block @param {number} token  below the tokens kept
 */
const tokenBit = (m, block, token)=>
    ((m.u32(block + SHADOW.STATE_BLOCKS + 4 * (token >>> 5)) >>> (token & 31)) & 1) === 1;

/** The arguments of the call `appendCommand` is writing, one array for every call. */
const ARGUMENTS = /** @type {number[]} */ (new Array(16).fill(0));

/**
 * How many bytes a command routine copies of what the call points at, as it
 * works it out; null where it goes to the host.
 *
 * @param {import('./routines/command.js').CommandShape} shape @param {number[]} a @param {number} pointer @param {number} bytes
 * @returns {number | null}
 */
function copiedBytes(shape, a, pointer, bytes){
    const { count, choose, vertices, nullable = false } = shape;
    if (pointer >= 0 && a[pointer] === 0)
    {
        if (!nullable)
        {
            return null;
        }
        return nullable === 'empty' && count && a[count.arg] !== 0 ? null : 0;
    }
    if (choose)
    {
        return choose.cases.find(([value])=>value === a[choose.arg])?.[1] ?? choose.otherwise;
    }
    const indexed = shape.indexedVertices;
    if (indexed)
    {
        const { most } = indexed;
        const n = a[indexed.count];
        const type = a[indexed.type];
        const format = a[indexed.format];
        const stride = a[indexed.stride];
        const reach = a[indexed.minIndex] + a[indexed.vertices];
        if (a[indexed.indices] === 0 || a[indexed.data] === 0 || n === 0 || n > most
            || !(type >= 1 && type <= 6) || (format !== 101 && format !== 102)
            || (stride & 3) !== 0 || stride === 0 || stride > most
            || reach > 0xffffffff || reach === 0 || reach > most)
        {
            return null;
        }
        const copied = indexedBytes(type, n, format, reach, stride);
        return copied.vertices > most || copied.at + copied.vertices > most ? null
            : copied.at + copied.vertices;
    }
    if (vertices)
    {
        const n = a[vertices.count];
        if (n === 0 || n > vertices.most)
        {
            return null;
        }
        /** @type {Record<number, number>} */
        const spans = { 1: n, 2: n + n, 3: n + 1, 4: 3 * n, 5: n + 2, 6: n + 2 };
        const spanned = spans[a[vertices.type]];
        const stride = a[vertices.stride];
        if (spanned === undefined || (stride & 3) !== 0 || stride > vertices.most)
        {
            return null;
        }
        const total = Math.imul(spanned, stride) >>> 0;
        return total === 0 || total > vertices.most ? null : total;
    }
    if (count)
    {
        const n = a[count.arg];
        return n === 0 || n > count.most ? null : (n * (count.times ?? 1) << count.shift) >>> 0;
    }
    return pointer >= 0 ? bytes : RECT_BYTES * (shape.rects?.length ?? 0);
}

