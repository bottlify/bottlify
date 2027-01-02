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
import { PLAYED_APIS, RUST_APIS, drawnInRust, whyDrawn } from './apis.js';
import { placedHere } from './at-once.js';
import { recordedOpengl } from './opengl.js';

/** What plays a context's calls: in Rust, or in JavaScript where a program has what Rust leaves. */
const players = createParts('OpenGL on the program\'s thread',
    { rust: RUST_APIS.opengl, script: PLAYED_APIS.opengl });

/** Loads the Rust before the program calls the library, which waits for nothing then. */
export const bringPlayer = ()=>players.load('rust');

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
    const { run, device, pointerSize, holdPages, rust } = process;
    // cold: once a process.
    const here = placedHere(process, detail=>services.divergence?.(detail, 'loss'),
        services.guest);
    /** @type {import('./apis.js').GlslSeen} */
    const glsl = { shaders: false, left: null };
    /** Made at the first call that waits or draws: until then the program may show GLSL.
     * @type {any} */
    let player = null;
    const inRust = ()=>drawnInRust(rust, 'opengl', glsl);
    const made = ()=>player ??= players.get(inRust() ? 'rust' : 'script').PLAY.opengl({
        // cold: once a process.
        ...services, pointerSize, run, gpuDevice: device, borrower: here.borrower,
        writeBack: here.writeBack });
    /** Whether it is not known yet who plays. */
    const unsettled = ()=>player === null;
    const transport = here.carrier({
        read: (buffer, each, length, start)=>made().read(buffer, each, length, start),
        play: call=>made().play(call),
        spent: (buffer, give)=>made().spent(buffer, give),
    }, unsettled);
    // cold: once a process.
    const root = recordedOpengl(factory, { ...services,
        keepsVertices: ()=>{
            // Who plays is settled by the first draw, which hangs on it.
            made();
            return services.keepsVertices?.(glsl) ?? true;
        },
        shadersAsked: ()=>{
            if (glsl.shaders || player)
            {
                return null;
            }
            glsl.shaders = true;
            // A link waits for nothing: the JavaScript is here before one Rust leaves undrawn.
            return drawnInRust(rust, 'opengl', { shaders: true, left: 'any' }) ? null
                : players.load('script');
        },
        leftUndrawn: what=>{
            if (!player)
            {
                glsl.left ??= what;
            }
            return !inRust();
        } }, transport, holdPages);
    const { close } = root;
    /** Who draws here and why, for a report. */
    root.drawnBy = ()=>(player === null ? 'nothing drew yet'
        : `opengl in ${inRust() ? 'Rust' : 'JavaScript'}${whyDrawn(rust, glsl)}`);
    root.close = ()=>{
        close?.call(root);
        player?.root.close?.();
        here.close();
    };
    return root;
}
