/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * here - OpenGL played by the graphics thread's own player on the thread that runs the program,
 * where there is no graphics thread: the same recording, each call played as it is made
 * (`playedAtOnce`), so that a renderer is written for one side alone.
 */

import { openMemory } from '@bottlify/cellar';
import { createParts } from '../../../system/parts.js';
import { RUST_APIS } from './apis.js';
import { playedAtOnce } from './direct3d.js';
import { createBorrower, placeLending, placeOf } from './lending.js';
import { recordedOpengl } from './opengl.js';
import { placeRings } from './ring.js';

/** Of copies of what the program writes before it is read: here it is read at once. */
const STASH_BYTES = 64 << 10;

/** What plays a context's calls. */
const players = createParts('OpenGL on the program\'s thread', { opengl: RUST_APIS.opengl });

/** Loads it before the program calls the library, which waits for nothing then. */
export const bringPlayer = ()=>players.load('opengl');

/**
 * What of the process a root here reads: the run's memory, the program's in it and that one's
 * frame table, as a lending is told it (`connect.js`); and the GPU's device.
 *
 * @typedef {{ run: any, device: any, ram: Uint8Array, pointerSize: 4 | 8,
 *     table: { frames: number, frameCount: number, base: number, entryBytes: number },
 *     holdPages: import('./fence.js').PageHold['hold'] }} Process
 */

/**
 * The root a process's contexts are made by.
 *
 * @param {(services: any) => any} factory  `createOpenglRoot`
 * @param {import('../opengl/root.js').OpenglRootServices} services  the root's own
 * @param {Process} process
 * @returns {any}
 */
export function openglHere(factory, services, { run, device, ram, table, pointerSize, holdPages }){
    const { frames, frameCount, base, entryBytes } = table;
    const lending = placeLending(run, STASH_BYTES);
    const { places, calls } = placeRings(run, {});
    const reading = openMemory(run.memory);
    const lost = (/** @type {string} */ detail)=>services.divergence?.(detail, 'loss');
    // cold: once a process.
    const borrower = createBorrower(lending, (address, length)=>placeOf(ram, frames, 0, address,
        length, entryBytes, frameCount), reading, lost, base);
    const player = players.get('opengl').PLAY.opengl({
        // cold: once a process.
        ...services, pointerSize, run, gpuDevice: device, borrower,
        writeBack: (/** @type {number} */ address, /** @type {Uint8Array} */ bytes)=>
            services.guest?.setBytes(address, bytes) });
    const transport = playedAtOnce({
        read: (buffer, each, length, start)=>player.read(buffer, each, length, start),
        play: call=>player.play(call),
        spent: (buffer, give)=>player.spent(buffer, give),
    }, { lent: { lending, identity: run.identity, ramAt: ram.byteOffset, base, frames, entryBytes,
        // cold: once a process.
        frameCount }, calls });
    // cold: once a process.
    const root = recordedOpengl(factory, services, transport, holdPages);
    const { close } = root;
    /** Who draws here, for a report. */
    root.drawnBy = ()=>'opengl in Rust';
    root.close = ()=>{
        close?.call(root);
        player.root.close?.();
        transport.lender?.close();
        borrower.close();
        // cold: as a process ends.
        places.forEach((/** @type {number} */ at)=>run.give(at));
    };
    return root;
}
