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
import { ringPacing } from './ring-pacing.js';

/**
 * How long a worker's turns go on between trips to its event loop, where the page's requests, a
 * decoder's output and the frame just presented wait: a quarter of a frame at sixty. A trip a
 * turn, in a real title, was 1400 a second at over a hundred microseconds each.
 */
export const WORKER_YIELD_MS = 4;

/** @typedef {import('../app-options.js').AppOptions} AppOptions */
/**
 * `link` is the engine's end of the page's, and `threaded` a worker, where no page is held up.
 *
 * @typedef {{ run: import('../system/run-link.js').PlacingRun, turn: () => Promise<void>,
 *     link: import('@bottlify/cellar').Link, nap: import('../app-options.js').Nap,
 *     concurrency?: number, threaded: boolean, hidden: () => boolean, now?: () => number,
 *     cork?: AppOptions['cork'] }} PacingDeps
 */

/**
 * With concurrency the translation worker rings the page link's bell after each batch, and the
 * machine sleeps on that; otherwise on the link. What the page sent is taken between two turns.
 *
 * @param {PacingDeps} deps
 * @returns {{ options: Pick<AppOptions, 'pacing' | 'cork'>, wake?: () => void }}
 *     What the run is given, and what ends its sleep for an input.
 */
export function enginePacing({ run, link, turn, concurrency = 1, threaded, hidden,
    now = ()=>performance.now(), cork })
{
    const yieldMs = threaded ? WORKER_YIELD_MS : PAGE_YIELD_MS;
    if (concurrency <= 1)
    {
        return { options: { pacing: pagePacing({ macrotask: turn, hidden, now,
            signalled: ()=>!link.closed() && link.pump() > 0, yieldMs, inbound: link }) } };
    }
    // Placed before the buffer is asked for, which the place may grow.
    const postedAt = run.place(4);
    const posted = { buffer: /** @type {SharedArrayBuffer} */ (
        /** @type {unknown} */ (bufferReaching(run.memory, postedAt + 4))), index: postedAt / 4 };
    return { options: {
        pacing: ringPacing({ inbound: link, macrotask: turn, now, intervalMs: yieldMs, posted }),
        cork: { ...cork, config: { ...cork?.config,
            doorbell: { posted, bell: link.bell.memory } } },
    } };
}
