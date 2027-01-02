/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { openWorker } from '../system/open-worker.js';
import { ROOM_BYTES } from '../system/inflate.js';
import { DESK_BYTES, LINES, LineAt, NOT_MADE, SLOTS, openDesk } from './unpacker-desk.js';

/** @param {Uint8Array} bytes */
const isShared = bytes=>typeof SharedArrayBuffer === 'function'
    && bytes.buffer instanceof SharedArrayBuffer;

/** How long with nothing to unpack before the worker is closed. */
const IDLE_MS = 10_000;
/** How many workers may be lost before the blocks are left to the engine's thread. */
const LOSSES = 3;

/**
 * A block to unpack: `from`, its packed bytes, and `into`, its room, both in the run's memory;
 * a stored block's the same; `crc`: what the packed bytes' checksum is to be, null for one not
 * checked; `isWanted`: whether a read waits for it, asked at each turn: one fetched ahead may be
 * wanted by then, and behind the rest of its request it held a read for tens of milliseconds.
 *
 * @typedef {{ codec: number, from: Uint8Array, into: Uint8Array, crc: number | null,
 *     isWanted: () => boolean }} Packed
 */

/**
 * A range the worker is asked for, `line` its own until it is over: `places`, each a view's
 * place and length in the run's memory, or a count of bytes passed over.
 *
 * @typedef {{ line: number, url: string, offset: number,
 *     places: ([number, number] | number)[] }} Asked
 */

/**
 * Checks and unpacks a bundle's blocks on a thread of their own, and brings a server's there:
 * opened with the first of them and closed once idle. A checksum or an inflate on the engine's
 * thread held it for milliseconds a block, with every executor that waited for an answer.
 *
 * @param {{ memory: any,
 *     place: (bytes: number, options?: { name?: string }) => number, give: (at: number) => void,
 *     open?: typeof openWorker, idleMs?: number }} deps  `memory`: the run's; `place`: zeroed
 *     bytes of it for the words blocks are handed over by, while a worker is open
 */
export function createUnpacker({ memory, place, give, open = openWorker, idleMs = IDLE_MS }){
    const counts = { blocks: 0, bytes: 0, requests: 0, opened: 0, lost: 0 };
    /** @typedef {Packed & { done: (length: number | null) => void }} Job */
    /** @type {Job[]} */
    const queue = [];
    /** What the worker has, by its slot. @type {Map<number, Job>} */
    const out = new Map();
    /**
     * The requests the worker makes, by their lines: how much of each was told on, and what
     * its watch threw, for which it is being stopped.
     *
     * @typedef {{ places: import('../bundle-fetch.js').Places,
     *     watch: import('../bundle-fetch.js').FetchWatch, arrived: number, filled: number,
     *     answered: boolean, failed: { by: unknown } | null, over: (e?: unknown) => void }} Line
     * @type {Map<number, Line>}
     */
    const lines = new Map();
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
                const wanted = queue.findIndex(job=>job.isWanted());
                if (wanted < 0 && out.size > 0)
                {
                    // One ahead at a time: a read that comes next waits for no more of them.
                    break;
                }
                const at = Math.max(0, wanted);
                const [job] = queue.splice(at, 1);
                out.set(slot, job);
                worker.desk.give(slot, { codec: job.codec, from: job.from.byteOffset,
                    packed: job.from.length, to: job.into.byteOffset, length: job.into.length,
                    crc: job.crc });
            }
        }
        clearTimeout(idle);
        if (worker !== null && out.size === 0 && queue.length === 0 && lines.size === 0)
        {
            idle = setTimeout(end, idleMs);
            // A run's timer is not what keeps a host's process alive.
            idle.unref?.();
        }
    };
    const restIfEmpty = ()=>{
        if (out.size === 0 && queue.length === 0 && lines.size === 0)
        {
            emptied?.();
        }
    };
    /**
     * Tells a request's watch `value` of what `how` says: what that throws ends the request.
     *
     * @param {number} at @param {Line} line @param {'version' | 'filled' | 'arrived'} how
     * @param {any} [value]
     */
    const toWatch = (at, line, how, value)=>{
        try
        {
            /** @type {((value: any) => void) | undefined} */ (line.watch[how])?.(value);
        }
        catch (e){
            line.failed ??= { by: e };
            worker?.raw?.post({ line: at, say: 'stop' });
        }
    };
    /** Tells on what more of a request came. @param {number} at @param {Line} line */
    const goOn = (at, line)=>{
        const { desk } = /** @type {Opened} */ (worker);
        // Read first: what came before it is all there by then.
        const now = desk.lineAt(at);
        if (now !== LineAt.ASKED && !line.answered)
        {
            line.answered = true;
            const version = desk.version(at);
            if (version !== undefined)
            {
                toWatch(at, line, 'version', version);
                line.failed ?? toWatch(at, line, 'arrived');
            }
        }
        const filled = desk.filled(at);
        const arrived = desk.arrived(at);
        while (line.filled < filled && !line.failed)
        {
            const next = line.filled++;
            if (typeof line.places[next] !== 'number')
            {
                toWatch(at, line, 'filled', next);
            }
        }
        if (arrived !== line.arrived && !line.failed)
        {
            const more = arrived - line.arrived;
            line.arrived = arrived;
            toWatch(at, line, 'arrived', more);
        }
        if (now === LineAt.DONE || now === LineAt.FAILED)
        {
            lines.delete(at);
            line.over(line.failed ? line.failed.by
                : now === LineAt.DONE ? undefined : new Error(desk.why(at)));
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
            for (const [at, line] of lines)
            {
                goOn(at, line);
            }
            hand();
            restIfEmpty();
            await desk.moved(seen);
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
        const fetched = [...lines.values()];
        lines.clear();
        out.clear();
        queue.splice(0).forEach(job=>job.done(null));
        await end(()=>(raw ? raw.lastTurn() : Promise.resolve()));
        had.forEach(job=>job.done(null));
        fetched.forEach(line=>line.over(new Error('the thread that fetched it is gone')));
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
            // And the room the worker unpacks by, which lies after it.
            const at = place(DESK_BYTES + ROOM_BYTES);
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

    /**
     * A range asked of the worker on line `at`, which is free.
     *
     * @param {number} at @param {string} url @param {number} offset
     * @param {import('../bundle-fetch.js').Places} places
     * @param {import('../bundle-fetch.js').FetchWatch} watch @returns {Promise<void>}
     */
    const ask = (at, url, offset, places, watch)=>{
        const { raw, desk } = /** @type {Opened} */ (worker);
        const { signal } = watch;
        const say = (/** @type {'stop' | 'hear'} */ what)=>raw?.post({ line: at, say: what });
        const stop = ()=>say('stop');
        counts.requests++;
        desk.clear(at);
        clearTimeout(idle);
        return new Promise((done, fail)=>{
            lines.set(at, { places, watch, arrived: 0, filled: 0, answered: false,
                failed: null, over(e){
                    signal?.removeEventListener('abort', stop);
                    e === undefined ? done() : fail(signal?.aborted ? signal.reason : e);
                } });
            watch.asks?.(()=>say('hear'));
            raw?.post({ line: at, url, offset, places: places.map(one=>(
                typeof one === 'number' ? one : [one.byteOffset, one.length])) });
            signal?.addEventListener('abort', stop);
            if (signal?.aborted)
            {
                stop();
            }
        });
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
            if (opens() && worker === null)
            {
                begin();
            }
            // `begin` may have found no room for its words.
            if (!isShared(packed.from) || !isShared(packed.into) || worker === null
                || !takes(packed.isWanted()))
            {
                return Promise.resolve(null);
            }
            return new Promise(done=>{
                queue.push({ ...packed, done });
                hand();
            });
        },
        /**
         * A range of the bundle at `url` brought on the worker, as `BundleFetch` is; null where
         * it is the caller's to fetch: no worker is there yet, or a place is not the run's.
         *
         * @param {string} url @param {number} offset
         * @param {import('../bundle-fetch.js').Places} places
         * @param {import('../bundle-fetch.js').FetchWatch} [watch]
         * @returns {Promise<void> | null}
         */
        bring(url, offset, places, watch = {}){
            if (opens() && worker === null)
            {
                begin();
            }
            let at = 0;
            while (lines.has(at))
            {
                at++;
            }
            if (!opens() || !worker?.raw || worker.desk.ready() !== true || at >= LINES
                || !places.every(one=>typeof one === 'number' || isShared(one)))
            {
                return null;
            }
            return ask(at, url, offset, places, watch);
        },
        /** `requests`: ranges brought; `opened`: workers started; `lost`: those that ended by themselves. */
        counts: ()=>({ ...counts }),
        /** Settles once no thread writes into the run's memory: the requests are let go of, and
         * what came already is checked and unpacked, or left to the caller. */
        async close(){
            closed = true;
            for (const at of lines.keys())
            {
                worker?.raw?.post({ line: at, say: 'stop' });
            }
            if (out.size > 0 || queue.length > 0 || lines.size > 0)
            {
                await /** @type {Promise<void>} */ (new Promise(resolve=>{
                    emptied = resolve;
                }));
            }
            await end();
        },
    };
}
