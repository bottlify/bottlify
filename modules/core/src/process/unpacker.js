/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { openWorker } from '../system/open-worker.js';
import { DESK_BYTES, NOT_MADE, SLOTS, openDesk } from './unpacker-desk.js';

/** How long with nothing to unpack before the worker is closed. */
const IDLE_MS = 10_000;
/** How many workers may be lost before the blocks are left to the engine's thread. */
const LOSSES = 3;

/**
 * A block to unpack: `from`, its packed bytes, and `into`, its room, both in the run's memory;
 * a stored block's the same; `crc`: what the packed bytes' checksum is to be, null for one not
 * checked; `wanted`: whether a read waits for it.
 *
 * @typedef {{ codec: number, from: Uint8Array, into: Uint8Array, crc: number | null,
 *     wanted: boolean }} Packed
 */

/**
 * Checks and unpacks a bundle's blocks on a thread of their own, opened with the first of them
 * and closed once idle: a checksum or a browser's inflate on the engine's thread held it for
 * milliseconds a block, and with it every executor that waited for an answer.
 *
 * @param {{ memory: any,
 *     place: (bytes: number, options?: { name?: string }) => number, give: (at: number) => void,
 *     open?: typeof openWorker, idleMs?: number }} deps  `memory`: the run's; `place`: zeroed
 *     bytes of it for the words blocks are handed over by, while a worker is open
 */
export function createUnpacker({ memory, place, give, open = openWorker, idleMs = IDLE_MS }){
    const counts = { blocks: 0, bytes: 0, opened: 0, lost: 0 };
    /** @typedef {Packed & { done: (length: number | null) => void, fail: (e: Error) => void }} Job */
    /** @type {Job[]} */
    const queue = [];
    /** What the worker has, by its slot. @type {Map<number, Job>} */
    const out = new Map();
    /**
     * @typedef {{ at: number, desk: ReturnType<typeof openDesk>,
     *     raw: Awaited<ReturnType<typeof openWorker>> | null, heard: Promise<void> }} Opened
     * @type {Opened | null}
     */
    let worker = null;
    /** @type {any} */
    let idle = null;
    let closed = false;
    /** Whether a worker's words are not given back yet: no other is opened over them. */
    let ending = false;
    /** Told as the worker has nothing in hand (`close`). @type {(() => void) | null} */
    let emptied = null;

    const hand = ()=>{
        for (let slot = 0; slot < SLOTS && worker?.desk.ready() && queue.length > 0; slot++)
        {
            if (!out.has(slot))
            {
                const at = Math.max(0, queue.findIndex(job=>job.wanted));
                const [job] = queue.splice(at, 1);
                out.set(slot, job);
                worker.desk.give(slot, { codec: job.codec, from: job.from.byteOffset,
                    packed: job.from.length, to: job.into.byteOffset, length: job.into.length,
                    crc: job.crc });
            }
        }
        clearTimeout(idle);
        if (worker !== null && out.size === 0 && queue.length === 0)
        {
            idle = setTimeout(end, idleMs);
            // A run's timer is not what keeps a host's process alive.
            idle.unref?.();
        }
    };
    /** What the worker answers, heard while it is the one open. @param {Opened} one */
    const hear = async one=>{
        const { desk } = one;
        const stands = ()=>worker === one;
        while (stands())
        {
            const seen = desk.answered();
            for (const [slot, job] of [...out])
            {
                const made = desk.taken(slot);
                if (made !== null)
                {
                    out.delete(slot);
                    counts.blocks++;
                    counts.bytes += Math.max(0, made);
                    job.done(made === NOT_MADE ? null : made);
                }
            }
            hand();
            if (out.size === 0)
            {
                emptied?.();
            }
            await desk.answer(seen);
        }
    };
    /** The worker ended, `over` what else must be before its words are given back. */
    const end = async(/** @type {(() => Promise<any>) | undefined} */ over = undefined)=>{
        clearTimeout(idle);
        const gone = worker;
        worker = null;
        if (gone === null)
        {
            return;
        }
        ending = true;
        gone.desk.leave();
        await gone.raw?.terminate();
        await over?.();
        await gone.heard;
        give(gone.at);
        ending = false;
    };
    /** The worker failed: what it had may be done anew once it writes no more. */
    const lose = async()=>{
        counts.lost++;
        const raw = worker?.raw;
        const had = [...out.values()];
        out.clear();
        queue.splice(0).forEach(job=>job.done(null));
        await end(()=>(raw ? raw.lastTurn() : Promise.resolve()));
        had.forEach(job=>job.done(null));
        emptied?.();
    };
    const begin = async()=>{
        counts.opened++;
        /** @type {Opened | null} */
        let one = null;
        const lost = ()=>{
            if (one !== null && worker === one)
            {
                lose();
            }
        };
        try
        {
            const at = place(DESK_BYTES);
            one = { at, desk: openDesk(memory, at), raw: null, heard: Promise.resolve() };
            worker = one;
            one.heard = hear(one);
            const raw = await open(new URL('./unpacker.worker.js', import.meta.url),
                'bundle unpacker');
            one.raw = raw;
            if (worker !== one)
            {
                raw.terminate();
                return;
            }
            raw.onLost(lost);
            raw.post({ memory, at });
        }
        catch {
            // No room for the words, or no worker: the blocks are the engine's thread's.
            if (one !== null)
            {
                lost();
                return;
            }
            counts.lost++;
            queue.splice(0).forEach(job=>job.done(null));
        }
    };

    const opens = ()=>!closed && !ending && counts.lost < LOSSES;
    /** Whether a block is the worker's to unpack: a read is not left waiting for one to start.
     * @param {boolean} wanted */
    const takes = wanted=>opens() && (!wanted || worker?.desk.ready() === true);

    return {
        takes,
        /**
         * The length `packed` unpacked to in its room, `DAMAGED` where its bytes are not what
         * they should be, or null where it was not looked at, or has to be anew: by the caller
         * then (`takes`).
         *
         * @param {Packed} packed @returns {Promise<number | null>}
         */
        unpack(packed){
            const shared = typeof SharedArrayBuffer === 'function'
                && packed.from.buffer instanceof SharedArrayBuffer
                && packed.into.buffer instanceof SharedArrayBuffer;
            if (opens() && worker === null)
            {
                begin();
            }
            // `begin` may have found no room for its words.
            if (!shared || worker === null || !takes(packed.wanted))
            {
                return Promise.resolve(null);
            }
            return new Promise((done, fail)=>{
                queue.push({ ...packed, done, fail });
                hand();
            });
        },
        /** `opened`: workers started; `lost`: those that ended by themselves. */
        counts: ()=>({ ...counts }),
        /** Settles once no thread writes into the run's memory; what was not begun is not done. */
        async close(){
            closed = true;
            queue.splice(0).forEach(job=>job.fail(new Error('the bundle was closed')));
            if (out.size > 0)
            {
                await /** @type {Promise<void>} */ (new Promise(resolve=>{
                    emptied = resolve;
                }));
            }
            await end();
        },
    };
}
