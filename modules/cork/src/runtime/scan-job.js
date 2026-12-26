/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * scan-job - an image scanned for its map (`code-map.js`) on a translator, behind its batches:
 * a few milliseconds a turn of the event loop, so what the program waits for goes first. It
 * asks the engine's thread for room (`scan-room.js`) and for blocks of the file that are not in
 * memory, and hands the map over in the room it was lent.
 */

import { createReader } from '@bottlify/cellar';
import { createScanRoom } from '../scan-room.js';
import { codeMapSteps } from './code-map-made.js';
import { fileIn } from './code-maps.js';

/** The most a batch that came meanwhile waits, a step of the scan apart. */
const TURN_MS = 3;
/** A scan's guard: no turn of it runs, one does, or what it was lent was taken back. */
export const SCAN_IDLE = 0, SCAN_GONE = 2;
const AT_IT = 1;

/**
 * What the engine's thread says of a scan, by its number: an image to scan, its file at `place`
 * of the cache `shared`; room lent, the first with the scan's `guard`; blocks brought back
 * (`go`); or that it is to end.
 * @typedef {{ scan: number, place?: import('./code-maps.js').BodiesPlace,
 *     shared?: import('@bottlify/cellar').SharedIndex, lent?: Uint8Array, guard?: Int32Array,
 *     go?: boolean, stop?: boolean }} ScanAsk
 */
/**
 * What it is answered: room wanted, blocks wanted by their keys, or the end - the map, null for
 * no code, or why there is none, and how long it worked. After it nothing is written into the
 * room lent.
 * @typedef {{ scan: number, room?: number, missing?: string[],
 *     end?: { map: Uint8Array | null } | { why: string }, ms?: number }} ScanAnswer
 */

/** @typedef {{ steps: ReturnType<typeof codeMapSteps>, missing: Set<string>, ms: number,
 *     guard?: Int32Array, room: ReturnType<typeof createScanRoom> }} Job */

/**
 * @param {(answer: ScanAnswer) => void} send
 * @param {() => boolean} live  whether what was lent is still this thread's to write
 * @returns {(ask: ScanAsk) => void}
 */
export function createScanJobs(send, live){
    /** @type {Map<number, Job>} */
    const jobs = new Map();
    /** @param {number} scan @param {NonNullable<ScanAnswer['end']>} end */
    const ended = (scan, end)=>{
        const { ms, guard } = /** @type {Job} */ (jobs.get(scan));
        jobs.delete(scan);
        // Before it is said: what was lent, the guard in it, is another's from then on.
        guard && Atomics.store(guard, 0, SCAN_IDLE);
        send({ scan, end, ms });
    };
    /** @param {number} scan */
    const turn = scan=>{
        const job = jobs.get(scan);
        if (job === undefined)
        {
            return;
        }
        const { guard } = job;
        if (!live() || guard !== undefined
            && Atomics.compareExchange(guard, 0, SCAN_IDLE, AT_IT) !== SCAN_IDLE)
        {
            jobs.delete(scan);
            return;
        }
        const more = steps(scan, job);
        if (jobs.has(scan))
        {
            job.guard && Atomics.store(job.guard, 0, SCAN_IDLE);
            more && setTimeout(turn, 0, scan);
        }
    };
    /** Goes on with a scan for a turn: whether another is wanted at once. @param {number} scan @param {Job} job */
    const steps = (scan, job)=>{
        const began = performance.now();
        const before = job.ms;
        const until = began + TURN_MS;
        try
        {
            for (;;)
            {
                const { done, value } = job.steps.next();
                job.ms = before + performance.now() - began;
                if (done)
                {
                    ended(scan, { map: value });
                    return false;
                }
                if (value === 'room')
                {
                    send({ scan, room: job.room.wanted });
                    return false;
                }
                if (value === 'later')
                {
                    send({ scan, missing: [...job.missing] });
                    job.missing.clear();
                    return false;
                }
                if (performance.now() >= until)
                {
                    break;
                }
            }
        }
        catch (e){
            ended(scan, { why: String(e).slice(0, 160) });
            return false;
        }
        return true;
    };
    return ({ scan, place, shared, lent, guard, stop })=>{
        if (place !== undefined && shared !== undefined)
        {
            const reader = createReader({ shared, keeper: { ownThread: false,
                reserve: ()=>false, raise: ()=>false, raiseLater(){}, drop(){} } });
            const missing = /** @type {Set<string>} */ (new Set());
            const room = createScanRoom();
            jobs.set(scan, { missing, room, ms: 0, steps: codeMapSteps(
                fileIn(reader, place, key=>missing.add(key)), room) });
        }
        if (stop && jobs.has(scan))
        {
            ended(scan, { why: 'stopped' });
        }
        if (lent !== undefined)
        {
            const job = jobs.get(scan);
            job?.room.lend(lent);
            job && guard && (job.guard = guard);
        }
        turn(scan);
    };
}
