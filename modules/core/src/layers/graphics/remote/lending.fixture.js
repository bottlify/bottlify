/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run's memory for a test of lending (Cellar's `createMemory`): a RAM of
 * `ramBytes` placed in it, and a lending placed beside it, as a process in a
 * space has both (`lending.js`); room for `more` lendings more. `borrowing` is a second
 * thread's opening of it, the borrower's.
 */

import { createMemory, openMemory } from '@bottlify/cellar';
import { STASH_BYTES, createBorrower, placeLending, placeOf } from './lending.js';
import { createPageHolds } from '../../memory/internal/page-holds.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { createPort, observed } from '../../../system/port.js';
import { createWriteStamps } from './write-stamps.js';
import { placeRings } from './ring.js';

/** A ring a test's calls played where they are made go through (`playedAtOnce`): a batch a call. */
const AT_ONCE_BYTES = 256 << 10;

/**
 * The ring of calls played where they are made (`playedAtOnce`), in the run: a root's ring
 * of calls, whose room bell its writer waits on as it plays them itself.
 *
 * @param {{ memory: WebAssembly.Memory,
 *     place: (bytes: number, options?: { name?: string }) => number,
 *     give: (at: number) => void }} run
 */
const atOnceRing = run=>placeRings(run, { calls: AT_ONCE_BYTES, replies: 64 }).calls;

/**
 * @param {number} [ramBytes]
 * @param {number} [tableAt]  where in the RAM a frame table lies, -1 for none
 * @param {number} [more]  the lendings it has room for beside its own
 * @param {number} [cacheBytes]  room beside them for a cache opened in the run, as a run's is
 * @param {number} [reserve]  address room past the RAM, which a place reaching grows into
 * @param {number} [stash]  the lending's
 */
export async function lendingOver(ramBytes = 1 << 16, tableAt = -1, more = 1, cacheBytes = 0,
    reserve = 0, stash = STASH_BYTES)
{
    const run = await createMemory({ memory: { hot: ramBytes + (1 + more) * STASH_BYTES
        + (1 + more) * (AT_ONCE_BYTES + 4096) + (8 << 20) + cacheBytes, reserve } });
    const at = run.place(ramBytes);
    const lending = placeLending(run, stash);
    const ram = new Uint8Array(run.memory.buffer, at, ramBytes);
    const frames = tableAt < 0 ? -1 : at + tableAt;
    /** Where the lender put a span, for the borrower. @param {number} address @param {number} length */
    const placed = (address, length)=>{
        const where = placeOf(ram, frames, 0, address, length);
        return where < 0 ? -1 : at + where;
    };
    // The played side's own part of the run, as a graphics thread joined to it has.
    return { run, ram, lending, frames, placed, borrowing: openMemory(run.memory) };
}

/**
 * A program's memory as a test's recording and played root share it, as a process
 * in a space and its graphics thread do: the RAM in a run's memory (`lendingOver`),
 * the memory layer's holds over it with no processor behind them, a port whose
 * writes wait on the holds first, as the program's and the host's do, what a
 * sender lends through (`createSender({ lending })`), the played side's borrower,
 * `writing` for a test that stores into the RAM itself, the engine's write watch
 * over every store made either way (`watchWrites`), and `another` root's lending.
 *
 * @param {Object} [options]
 * @param {number} [options.ramBytes]
 * @param {number} [options.base]  the guest address of the RAM's first byte
 * @param {4 | 8} [options.pointerSize]
 * @param {number} [options.more]  lendings it has room for beside its own
 * @param {number} [options.cacheBytes]  room for a cache in the run (`lendingOver`)
 * @param {number} [options.reserve]  address room past the RAM (`lendingOver`)
 * @param {(detail: string) => void} [options.lost]  a store that waited for a read that
 *     did not end in time; absent, the test fails
 * @param {boolean} [options.putOut]  every frame is out by the time a call is played but those a
 *     lend holds, as a full bottle puts them out: the played side finds nothing else
 * @param {(detail: string) => void} [options.unread]  told what the played side found nowhere
 */
export async function sharedGuest({ ramBytes = 16 << 20, base = 0, pointerSize = 4, more = 1,
    cacheBytes = 0, reserve = 0, lost = detail=>{
        throw new Error(detail);
    }, putOut = false, unread = undefined } = {})
{
    const over = await lendingOver(ramBytes, -1, more, cacheBytes, reserve);
    const { ram, run, lending } = over;
    /** The pages held, and how often each frame is kept: what stays where every other is out. */
    const closedPages = new Set();
    /** @type {Map<number, number>} */
    const keptFrames = new Map();
    /** @param {number} address @param {number} length @param {number} size
     * @param {(number: number) => void} each */
    const eachOf = (address, length, size, each)=>{
        for (let at = Math.floor(address / size); at * size < address + length; at++)
        {
            each(at);
        }
    };
    /** @param {number} address @param {number} length @param {number} by */
    const countKept = (address, length, by)=>eachOf(address, length, 0x10000, frame=>
        void keptFrames.set(frame, (keptFrames.get(frame) ?? 0) + by));
    const holds = createPageHolds({ lost,
        close: (address, length)=>{
            eachOf(address, length, 4096, page=>void closedPages.add(page));
            return true;
        },
        open: (address, length)=>eachOf(address, length, 4096,
            page=>void closedPages.delete(page)),
        pin: (address, length)=>{
            countKept(address, length, 1);
            return true;
        },
        unpin: (address, length)=>countKept(address, length, -1) });
    /** Whether a span is there with every frame out that may go.
     * @param {number} address @param {number} length */
    const stays = (address, length)=>{
        let there = true;
        eachOf(address, length, 4096, page=>{
            there &&= closedPages.has(page) || (keptFrames.get(page >> 4) ?? 0) > 0;
        });
        return there;
    };
    // The RAM is the run's memory from `ram`'s start, as a space's is (`cork-host.js`): a
    // read into the run's memory, a ring's, copies within it, and makes no view.
    /** @type {WeakSet<ArrayBufferLike>} */
    const seen = new WeakSet([ram.buffer]);
    let whole = new Uint8Array(run.memory.buffer);
    // Each buffer the memory had as a place was made in it, a ring's view among them: the
    // engine's RAM took a view at each size too.
    const place = /** @type {(...args: any[]) => number} */ (run.place.bind(run));
    run.place = (/** @type {any[]} */ ...args)=>{
        const at = place(...args);
        seen.add(run.memory.buffer);
        return at;
    };
    /** @param {number} address @param {number} length @param {Uint8Array} into @param {number} at */
    const readInto = (address, length, into, at = 0)=>{
        if (whole.buffer !== run.memory.buffer)
        {
            whole = new Uint8Array(run.memory.buffer);
            seen.add(whole.buffer);
        }
        const from = ram.byteOffset + address - base;
        if (seen.has(into.buffer))
        {
            whole.copyWithin(into.byteOffset + at, from, from + length);
        }
        else
        {
            into.set(whole.subarray(from, from + length), at);
        }
        return length;
    };
    /** As the memory layer's: where words lie together, the RAM one run here. @param {number} address @param {number} count @param {{ words: Int32Array, at: number }} into */
    const placedWords = (address, count, into)=>{
        const at = address - base;
        if (ramWords.buffer !== ram.buffer)
        {
            ramWords = new Int32Array(ram.buffer, ram.byteOffset, ram.length >>> 2);
        }
        into.words = ramWords;
        into.at = at / 4;
        return at >= 0 && at % 4 === 0 && at + count * 4 <= ram.length;
    };
    let ramWords = new Int32Array(ram.buffer, ram.byteOffset, ram.length >>> 2);
    const raw = portOver(ram, { readInto, placedWords }, pointerSize, base);
    const stamps = createWriteStamps(run);
    /** The number of each page's last store. @type {Map<number, number>} */
    const storedAt = new Map();
    let stores = 0;
    /** A store: after the holds over it, and seen by the watch. @param {number} address @param {number} length */
    const writing = (address, length)=>{
        holds.writing(address, length);
        stamps.mark(address, length);
        stores++;
        for (let page = Math.floor(address / 4096); page * 4096 < address + length; page++)
        {
            storedAt.set(page, stores);
        }
    };
    return {
        ...over,
        holds,
        raw,
        /** The program's memory: a write waits on the holds over it first. */
        guest: createPort(observed(raw, { writing }), pointerSize),
        /** The engine's write watch (`watchWrites`): the pages stored to, by either way. */
        watchWrites: stamps.watch,
        /** And its number of a range's last store (`lastWrite`). @param {number} address @param {number} length */
        lastWrite(address, length){
            let last = 0;
            for (let page = Math.floor(address / 4096); page * 4096 < address + length; page++)
            {
                last = Math.max(last, storedAt.get(page) ?? 0);
            }
            return last;
        },
        /** The memory layer's hold (`holdPages`). @type {import('./fence.js').PageHold['hold']} */
        holdPages: (address, length, reader, anyway, short)=>holds.hold(address, length, reader,
            anyway, short),
        /** The sender's lending (`createSender({ lending })`). */
        lent: { lending, identity: run.identity, ramAt: ram.byteOffset, ramBytes: ram.length,
            base, keepRead: /** @type {import('./lending.js').KeepRead} */ (holds.keep) },
        /** The ring of calls played where they are made (`playedAtOnce`), in the run. */
        calls: atOnceRing(run),
        borrower: createBorrower(lending, (address, length)=>(putOut
            && !stays(address, length) ? -1 : ram.byteOffset + address - base),
        over.borrowing, unread, 0, ()=>putOut),
        /**
         * Another root's lending in the same run, as each root has its own (`connect.js`):
         * what its sender lends through and its played side's borrower. One of the run's
         * `more` lendings.
         */
        another(){
            const placed = placeLending(run, STASH_BYTES);
            return { lent: { lending: placed, identity: run.identity, ramAt: ram.byteOffset,
                ramBytes: ram.length, base }, calls: atOnceRing(run), run,
            borrower: createBorrower(placed, address=>ram.byteOffset + address - base,
                over.borrowing) };
        },
        /** A store of the test's own into the RAM, after the holds over it. */
        writing,
    };
}

/**
 * What a test's root lends through where the program's process lies in a space over a
 * run's memory (cork's `space`, `run`): a lending placed in that run, the frame table at
 * `frames` saying where an address lies, no holds (a test that plays each call where it
 * is made has no store between a lend and its read), and `write` for what the played
 * side writes back. The shape `loopbackDirect3D` takes.
 *
 * @param {Awaited<ReturnType<typeof createMemory>>} run
 * @param {number} frames  the frame table's place in the run's memory
 * @param {(address: number, bytes: Uint8Array) => void} write
 */
export function spaceLending(run, frames, write){
    const lending = placeLending(run, STASH_BYTES);
    const whole = new Uint8Array(run.memory.buffer);
    return {
        lent: { lending, identity: run.identity, frames },
        calls: atOnceRing(run),
        run,
        borrower: createBorrower(lending, (address, length)=>placeOf(whole, frames, 0,
            address, length), openMemory(run.memory)),
        /** @type {import('./fence.js').PageHold['hold']} */
        holdPages: ()=>({ lend: -1 }),
        raw: { setBytes: write },
    };
}
