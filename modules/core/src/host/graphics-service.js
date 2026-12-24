/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { joined } from '@bottlify/cellar';
import { linkSide } from '../system/run-link.js';
import { GRAPHICS_LINK, serveGraphics } from '../layers/graphics/remote/worker.js';
import { collectOften, collectionsAsked, frameShown }
    from '../layers/cpu/internal/gc-nudge.js';

/** This thread's collections, asked after its frames. */
const collections = { often: (/** @type {number | undefined} */ everyMs)=>
    collectOften(everyMs, { framed: true }), frameShown, asked: collectionsAsked };

/**
 * The GPU worker and its test devices join the same run protocol; the first graphics.open asks for
 * the device. A worker that was given the page's canvas lives as long as that, one run after
 * another: as it leaves one (Cellar's `leave`), the next is served anew with the canvas alone.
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
    const served = serveGraphics(scope, { ...graphics, handlers, collections,
        run: joined({ handlers, calls: GRAPHICS_LINK, timeoutMs, left: async()=>{
            joinGraphics(scope, { ...graphics, keptCanvas: await served.leave() }, Infinity);
        } }).then(here=>
            Object.assign(Object.create(here), { parent: side.open(here.parent) })) });
    return served;
}
