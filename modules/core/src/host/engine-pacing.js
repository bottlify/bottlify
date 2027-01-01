/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How the engine's thread waits and goes to its event loop, over its link with the page: one
 * answer for the engine's worker (`serve.js`) and for the page the game runs are measured on
 * (`test/page/game`), so that a run measures the waits a player has.
 */

import { bufferReaching } from '@bottlify/cellar';
import { PAGE_YIELD_MS, pagePacing } from '../app.js';
import { hostNow } from '../system/host-clock.js';
import { createArrivals } from './arrivals.js';
import { ringPacing } from './ring-pacing.js';

/**
 * How long a worker's turns go on between trips to its event loop, where the page's requests, a
 * decoder's output and the frame just presented wait: a quarter of a frame at sixty. A trip a
 * turn, in a real title, was 1400 a second at over a hundred microseconds each.
 */
export const WORKER_YIELD_MS = 4;

/**
 * The same where what every other thread sends is met without one (`arrivals.js`): a frame at
 * sixty. Of the trips a clock of 4 ms made in Warcraft 3 and Doom 3, 99 of a hundred were for
 * nothing known to have come, and they took 3 to 4 % of the thread.
 */
export const RUNG_YIELD_MS = 16;

/** @typedef {import('../app-options.js').AppOptions} AppOptions */
/**
 * `link` is the engine's end of the page's, and `threaded` a worker, where no page is held up.
 * `networked`: a network's answers come to this thread's event loop, told of by nobody.
 *
 * @typedef {{ run: import('../system/run-link.js').PlacingRun, turn: () => Promise<void>,
 *     link: import('@bottlify/cellar').Link,
 *     concurrency?: number, threaded: boolean, hidden: () => boolean, now?: () => number,
 *     networked?: boolean,
 *     cork?: AppOptions['cork'] }} PacingDeps
 */

/**
 * The translation worker rings the page link's bell after each batch, and the machine sleeps on
 * that. What the page sent is taken between two turns.
 *
 * @param {PacingDeps} deps
 * @returns {Pick<AppOptions, 'pacing' | 'cork'>}  what the run is given
 */
export function enginePacing({ run, link, turn, concurrency = 1, threaded, hidden,
    now = hostNow, networked = false, cork })
{
    // Placed before the buffer is asked for, which the place may grow.
    const postedAt = run.place(4, { name: 'pace' });
    const posted = { buffer: /** @type {SharedArrayBuffer} */ (
        /** @type {unknown} */ (bufferReaching(run.memory, postedAt + 4))), index: postedAt / 4 };
    // The translation worker's batches ring the page link's bell.
    const doorbell = { posted, bell: link.bell.memory };
    // cold: once a run.
    const config = { ...cork?.config, doorbell };
    // cold: once a run.
    const rung = { ...cork, config };
    if (concurrency > 1)
    {
        return { cork: rung, pacing: ringPacing({ inbound: link, macrotask: turn, now,
            intervalMs: threaded ? WORKER_YIELD_MS : PAGE_YIELD_MS, posted }) };
    }
    const arrivals = createArrivals();
    const words = new Int32Array(posted.buffer);
    // cold: once a run.
    arrivals.posts(()=>Atomics.load(words, posted.index));
    const paced = pagePacing({ macrotask: ()=>{
        arrivals.taken();
        return turn();
    }, hidden, now, signalled: ()=>!link.closed() && link.pump() > 0 || arrivals.posted(),
    yieldMs: threaded ? RUNG_YIELD_MS : PAGE_YIELD_MS, soon: ()=>networked || arrivals.inRow(),
    soonMs: threaded ? WORKER_YIELD_MS : PAGE_YIELD_MS, inbound: link });
    // cold: once a run.
    const pacing = { ...paced, arrivals, yield: (/** @type {any} */ pending)=>{
        arrivals.hear();
        return paced.yield(pending);
    } };
    return { cork: rung, pacing };
}
