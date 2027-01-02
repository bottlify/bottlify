/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An endless program of the garbage gate at work (`checks/garbage-run.mjs`), the same in node
 * and in a page's worker: started on the fake GPU, told by a mark how far it is, and garbage made
 * beside it on purpose when asked. Who samples the heaps is the caller's.
 */

import { createApp } from '../../modules/core/src/app.js';
import { enginePacing } from '../../modules/core/src/host/engine-pacing.js';
import { openEngineEnd, placePageLink } from '../../modules/core/src/host/page-link.js';
import { createFakeDevice }
    from '../../modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js';

/**
 * What a step of a program is counted by, so many of them each: calls into the host, turns that
 * ran something, screens this thread composed, frames the graphics worker showed.
 *
 * @typedef {{ of: 'calls' | 'turns' | 'pictures' | 'frames', each?: number }} Step
 */

/** @type {Record<Step['of'], [layer: string, count: (metrics: any) => number]>} */
const COUNTS = {
    calls: ['bridge', metrics=>metrics.calls],
    turns: ['kernel', metrics=>metrics.turns],
    pictures: ['graphics', metrics=>metrics.presenter.presents],
    frames: ['graphics', metrics=>metrics.worker.received.presented],
};

const known = { last: /** @type {any} */ (null) };
/** @param {number} n */
function knownGarbage(n){
    known.last = { n, next: n + 1, twice: n * 2, thrice: n * 3 };
}

/** So many objects made on purpose, which the window has to find under their maker's name.
 * @param {number} count */
export function makeKnown(count){
    for (let n = 0; n < count; n++)
    {
        knownGarbage(n);
    }
}

/** The least address that is a number on Chrome's heap. */
const HIGH = 2 ** 30;
/** The translator of a player's package: the Rust's, on workers of its own. A run in node that
 * names none has the JavaScript's. */
const CORK = { config: { emitRust: 'alone', worker: true } };

/** @typedef {{ steps: number, waits: number, records: number, regions: number, at: number,
 *     ended: string, drawnBy?: string }} Mark  `records`: those of the calls' ring to the graphics
 *     worker, 0 where there is none; `regions`: what the translator made of the program so far */

/**
 * @param {{ executable: Uint8Array, step: Step, options?: any, openWorker?: any,
 *     listen?: (output: any) => Promise<any>, high?: boolean }} scene  `options`: createApp's
 *     beside the device; `high`: the device's block has to lie past 1 GiB, as a big game's may
 * @returns {Promise<() => Mark>}
 */
export async function startScene(scene){
    const { executable, step, options = {}, openWorker, listen, high = false } = scene;
    const gpu = createFakeDevice({ workDone: true, quiet: true, empty: true });
    setInterval(()=>gpu.finish(), 1);
    Object.assign(gpu.device, { queue: gpu.queue, features: new Set(),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    /** The waits of the engine's loop: how many a step has is the machine's, not the code's. */
    let waits = 0;
    const app = await createApp({ executable, imagePath: 'C:\\step.exe', cork: CORK, ...options,
        onRunMemory: (run, turn)=>{
            const paced = enginePacing({ run, turn, threaded: true, hidden: ()=>false,
                cork: options.cork ?? CORK,
                link: openEngineEnd(placePageLink(run).a, {}, undefined, run).link });
            const pacing = /** @type {any} */ (paced.pacing);
            const wait = pacing.wait;
            pacing.wait = (/** @type {any} */ until)=>{
                waits++;
                return wait(until);
            };
            return paced;
        },
        device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
            adapter: { vendor: 'fake', architecture: '', description: 'stand-in' },
            ...openWorker ? { openWorker } : {} } });
    await listen?.(app.soundOutput());
    /** Why the program is not running any more, if it is not. */
    let ended = '';
    app.run({ maxTurns: Infinity }).then((/** @type {number} */ code)=>{
        ended = `it exited ${code}`;
    }, (/** @type {Error} */ e)=>{
        ended = e.message;
    });
    const [layer, count] = COUNTS[step.of];
    return ()=>{
        const metricsOf = (/** @type {string} */ name)=>app.debug.tables().find(
            (/** @type {any} */ one)=>one.name === name)?.metrics;
        let why = ended;
        if (high && why === '')
        {
            // A scene of high addresses whose device lay at 64 MB read a third of what it is for.
            const graphics = metricsOf('graphics');
            const at = graphics?.shadow?.at || graphics?.seam?.openglBlockAt || 0;
            why = at >= HIGH ? '' : `its device's block lies at ${at}, not past 1 GiB`;
        }
        return { steps: count(metricsOf(layer)) / (step.each ?? 1), waits,
            records: metricsOf('graphics')?.worker?.sent.batches ?? 0,
            regions: metricsOf('cpu').cork.emitters.taken.regions,
            at: performance.now(), ended: why, drawnBy: metricsOf('graphics')?.drawnBy ?? '' };
    };
}
