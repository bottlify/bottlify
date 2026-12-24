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
import { codeMapSteps } from './code-map.js';
import { fileIn } from './code-maps.js';

/** The most a batch that came meanwhile waits, a step of the scan apart. */
const TURN_MS = 3;

/**
 * What the engine's thread says of a scan, by its number: an image to scan, its file at `place`
 * of the cache `shared`; room lent; blocks brought back (`go`); or that it is to end.
 * @typedef {{ scan: number, place?: import('./code-maps.js').BodiesPlace,
 *     shared?: import('@bottlify/cellar').SharedIndex, lent?: Uint8Array, go?: boolean,
 *     stop?: boolean }} ScanAsk
 */
/**
 * What it is answered: room wanted, blocks wanted by their keys, or the end - the map, null for
 * no code, or why there is none, and how long it worked. After it nothing is written into the
 * room lent.
 * @typedef {{ scan: number, room?: number, missing?: string[],
 *     end?: { map: Uint8Array | null } | { why: string }, ms?: number }} ScanAnswer
 */

/**
 * @param {(answer: ScanAnswer) => void} send
 * @param {() => boolean} live  whether what was lent is still this thread's to write
 * @returns {(ask: ScanAsk) => void}
 */
export function createScanJobs(send, live){
    /** @type {Map<number, { steps: ReturnType<typeof codeMapSteps>, missing: Set<string>,
     *     ms: number, room: ReturnType<typeof createScanRoom> }>} */
    const jobs = new Map();
    /** @param {number} scan @param {NonNullable<ScanAnswer['end']>} end */
    const ended = (scan, end)=>{
        const ms = jobs.get(scan)?.ms;
        jobs.delete(scan);
        send({ scan, end, ms });
    };
    /** @param {number} scan */
    const turn = scan=>{
        const job = jobs.get(scan);
        if (job === undefined)
        {
            return;
        }
        if (!live())
        {
            jobs.delete(scan);
            return;
        }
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
                    return;
                }
                if (value === 'room')
                {
                    send({ scan, room: job.room.wanted });
                    return;
                }
                if (value === 'later')
                {
                    send({ scan, missing: [...job.missing] });
                    job.missing.clear();
                    return;
                }
                if (performance.now() >= until)
                {
                    break;
                }
            }
        }
        catch (e){
            ended(scan, { why: String(e).slice(0, 160) });
            return;
        }
        setTimeout(turn, 0, scan);
    };
    return ({ scan, place, shared, lent, stop })=>{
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
            jobs.get(scan)?.room.lend(lent);
        }
        turn(scan);
    };
}
