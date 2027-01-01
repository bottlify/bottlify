/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { joined } from '@bottlify/cellar';
import { watchSleeps } from '../system/sleeps.js';
import { linkSide } from '../system/run-link.js';
import { GRAPHICS_LINK, serveGraphics } from '../layers/graphics/remote/worker.js';

/**
 * `alone`, said anew at each run: out of a run whose engine is gone and asks nothing (Cellar's
 * `left` never comes), and whether the canvas is here. Handed in: an answer holds its run.
 *
 * @typedef {{ alone: () => Promise<boolean> }} Serving
 * @typedef {Pick<Parameters<typeof serveGraphics>[1], 'gpu' | 'canvas' | 'clockAt'
 *     | 'keptCanvas'>} Kept
 */

/**
 * The GPU worker and its test devices join the same run protocol; the first graphics.open asks for
 * the device. A worker that was given the page's canvas lives as long as that, one run after
 * another: as it leaves one (Cellar's `leave`), the next is served anew with the canvas alone.
 *
 * @param {Parameters<typeof serveGraphics>[0]} scope
 * @param {Kept} graphics
 * @param {number} [timeoutMs]  how long the run's joining is waited for
 * @param {Serving} [serving]
 */
export function joinGraphics(scope, graphics, timeoutMs, serving = { alone: async()=>false }){
    /** @type {Record<string, Record<string, (...args: any[]) => any>>} */
    const handlers = {};
    const side = linkSide({ handlers, lost: detail=>console.error(`graphics worker: ${detail}`) });
    const left = async()=>{
        const keptCanvas = await served.leave();
        joinGraphics(scope, { ...graphics, keptCanvas }, Infinity, serving);
    };
    serving.alone = async()=>Boolean(graphics.keptCanvas);
    const served = serveGraphics(scope, { ...graphics, handlers,
        run: joined({ handlers, calls: GRAPHICS_LINK, timeoutMs, left }).then(here=>{
            serving.alone = async()=>{
                await left(); // cold: once an engine failed
                here.close();
                return serving.alone();
            };
            const { sleeps } = here.extra ?? {};
            sleeps && watchSleeps(here, sleeps, 'graphics');
            return Object.assign(Object.create(here), { parent: side.open(here.parent) });
        }) });
    return served;
}
