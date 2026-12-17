/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { joined } from '@bottlify/cellar';
import { linkSide } from '../system/run-link.js';
import { GRAPHICS_LINK, serveGraphics } from '../layers/graphics/remote/worker.js';
import { startGcNudge } from '../layers/cpu/internal/gc-nudge.js';

/**
 * The GPU worker and its test devices join the same run protocol. The
 * device is requested by the first graphics.open call on this link.
 *
 * @param {Parameters<typeof serveGraphics>[0]} scope
 * @param {Pick<Parameters<typeof serveGraphics>[1], 'gpu' | 'canvas'>} graphics
 */
export function joinGraphics(scope, graphics){
    /** @type {Record<string, Record<string, (...args: any[]) => any>>} */
    const handlers = {};
    const side = linkSide({ handlers, lost: detail=>console.error(`graphics worker: ${detail}`) });
    return serveGraphics(scope, { ...graphics, handlers, nudge: startGcNudge,
        run: joined({ handlers, calls: GRAPHICS_LINK }).then(here=>
            Object.assign(Object.create(here), { parent: side.open(here.parent) })) });
}
