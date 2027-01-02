/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program's memory as the graphics thread reads it where it lies, its own holds on it: what the
 * draws of a ring read in place name (`roadmap/ring-read-in-place.md`). Rust holds and lets go by
 * `told` (Cellar's `Space`); a frame that is out on the disk is brought back here.
 */

import { TOLD_BYTES, openFrames } from '@bottlify/cellar';

const FRAME = 65536;
/** One wait for room, after which what this thread is to settle is looked at again. */
const ROOM_MS = 50;

/**
 * @typedef {Object} GuestSpace
 * @property {number} told  where Rust is told of it: a byte of the run's memory, for `Space::at`
 * @property {(address: number, length: number, withinMs?: number) => boolean} bring  every frame of
 *     the range held once more, those on the disk read back first, and let go of by `letGo` or by
 *     Rust; false, none held, where one cannot be had in the time or is no memory of the
 *     program's
 * @property {(address: number) => number} where  the byte of the run's memory a held one lies at
 * @property {(address: number, length: number) => boolean} letGo
 * @property {() => void} close  with nothing held: a space does not end under a hold
 */

/**
 * Opened by its place for as long as a root plays: a process lets go of its roots before its
 * memory, one that was killed too (`process/beside.js`), so the place is that space's till then.
 *
 * @param {Pick<import('@bottlify/cellar').MemoryHandle, 'pages' | 'place' | 'give'>} run
 * @param {number} place  `Frames.place` of the program's
 * @param {import('@bottlify/cellar').PageFile | null} pageFile  this thread's way to the run's
 * @returns {GuestSpace}
 */
export function openGuestSpace(run, place, pageFile){
    const frames = openFrames({ pages: run.pages, space: place, pageFile });
    let told = 0;
    try
    {
        told = run.place(TOLD_BYTES, { name: 'told' });
        frames.pinByCrate(told);
    }
    catch (e){
        told && run.give(told);
        frames.close();
        throw e;
    }
    return {
        told,
        bring(address, length, withinMs = 1000){
            const first = Math.floor(address / FRAME);
            const count = Math.ceil((address + length) / FRAME) - first;
            let answer = frames.pinFrames(first, count);
            for (const until = performance.now() + withinMs;
                answer === 'later' && performance.now() < until;)
            {
                frames.settle();
                answer = frames.pinFrames(first, count);
                answer === 'later' && frames.waitRoom(ROOM_MS);
            }
            return answer === 'ok';
        },
        where: address=>frames.where(address),
        letGo(address, length){
            const first = Math.floor(address / FRAME);
            return frames.releaseFrames(first, Math.ceil((address + length) / FRAME) - first);
        },
        close(){
            frames.close();
            run.give(told);
        },
    };
}
