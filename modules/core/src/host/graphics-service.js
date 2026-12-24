/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { joined } from '@bottlify/cellar';
import { linkSide } from '../system/run-link.js';
import { GRAPHICS_LINK, serveGraphics } from '../layers/graphics/remote/worker.js';

/**
 * The GPU worker and its test devices join the same run protocol. The
 * device is requested by the first graphics.open call on this link.
 *
 * A worker that was given the page's canvas lives as long as that, one run after another
 * (Cellar's `leave`): as it leaves a run, all of it is let go of and the next is served anew,
 * with nothing of the one before but the canvas.
 *
 * @param {Parameters<typeof serveGraphics>[0]} scope
 * @param {Pick<Parameters<typeof serveGraphics>[1], 'gpu' | 'canvas' | 'clockAt'
 *     | 'keptCanvas'>} graphics
 * @param {number} [timeoutMs]  how long the run's joining is waited for
 */
export function joinGraphics(scope, graphics, timeoutMs){
    /** @type {Record<string, Record<string, (...args: any[]) => any>>} */
    const handlers = {};
    const side = linkSide({ handlers, lost: detail=>console.error(`graphics worker: ${detail}`) });
    const served = serveGraphics(scope, { ...graphics, handlers,
        run: joined({ handlers, calls: GRAPHICS_LINK, timeoutMs, left: async()=>{
            joinGraphics(scope, { ...graphics, keptCanvas: await served.leave() }, Infinity);
        } }).then(here=>
            Object.assign(Object.create(here), { parent: side.open(here.parent) })) });
    return served;
}
