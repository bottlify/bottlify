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

import { createParts } from '../../../system/parts.js';
import { RUST_APIS } from './apis.js';
import { placedHere } from './at-once.js';
import { recordedOpengl } from './opengl.js';

/** What plays a context's calls. */
const players = createParts('OpenGL on the program\'s thread', { opengl: RUST_APIS.opengl });

/** Loads it before the program calls the library, which waits for nothing then. */
export const bringPlayer = ()=>players.load('opengl');

/** @typedef {import('./at-once.js').Process} Process */

/**
 * The root a process's contexts are made by.
 *
 * @param {(services: any) => any} factory  `createOpenglRoot`
 * @param {import('../opengl/root.js').OpenglRootServices} services  the root's own
 * @param {Process} process
 * @returns {any}
 */
export function openglHere(factory, services, process){
    const { run, device, pointerSize, holdPages } = process;
    // cold: once a process.
    const here = placedHere(process, detail=>services.divergence?.(detail, 'loss'),
        services.guest);
    const player = players.get('opengl').PLAY.opengl({
        // cold: once a process.
        ...services, pointerSize, run, gpuDevice: device, borrower: here.borrower,
        writeBack: here.writeBack });
    const transport = here.carrier(player);
    // cold: once a process.
    const root = recordedOpengl(factory, services, transport, holdPages);
    const { close } = root;
    /** Who draws here, for a report. */
    root.drawnBy = ()=>'opengl in Rust';
    root.close = ()=>{
        close?.call(root);
        player.root.close?.();
        here.close();
    };
    return root;
}
