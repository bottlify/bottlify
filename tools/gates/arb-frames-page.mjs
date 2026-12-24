/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The page of `arb-frames-gate.mjs`: createApp as the launcher calls it (the
 * engine in a worker of its own, every process in a worker, the drawing in a
 * graphics worker, the canvas this page's), with the program's bytes and
 * nothing else of a bundle. `window.__gate` is what the gate reads: the
 * frames the page has been shown (the frame clock, which every frame passes
 * on its way to the canvas) and how the run ended, if it did.
 */

import { createApp } from '/sandbox/src/index.js';
import { openFrameClock } from '/sandbox/src/host/frame-clock.js';

/** @type {{ state: string, frames: number, ended: string | null, errors: string[] }} */
const gate = { state: 'starting', frames: 0, ended: null, errors: [] };
/** @type {any} */ (window).__gate = gate;
window.addEventListener('error', event=>gate.errors.push(event.message));
window.addEventListener('unhandledrejection', event=>gate.errors.push(String(event.reason)));

try
{
    const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById('frame'));
    const executable = new Uint8Array(await (await fetch('/entry/entry.exe')).arrayBuffer());
    const app = await createApp({
        host: 'worker',
        canvas,
        executable,
        imagePath: String.raw`C:\App\game.exe`,
        // The launcher's own: every process in a worker where memory is shared.
        concurrency: 2,
    });
    gate.state = 'running';
    app.on('divergence', (/** @type {any} */ said)=>gate.errors.push(`divergence: ${
        said?.message ?? JSON.stringify(said)}`));
    const clock = openFrameClock(await app.frameClock());
    /** @type {number[]} */
    const times = [];
    setInterval(()=>{
        gate.frames = clock.read(gate.frames, times);
    }, 100);
    app.run({ maxTurns: Number.MAX_SAFE_INTEGER }).then(
        (/** @type {number} */ code)=>{
            gate.ended = `exited with ${code}`;
        },
        (/** @type {any} */ error)=>{
            gate.ended = `failed: ${error.reason ?? ''} ${error.message}`;
        });
} catch (e){
    gate.state = 'failed';
    gate.ended = `did not start: ${/** @type {any} */ (e).message}`;
}
