/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The worker the Direct3D and OpenGL devices draw in, on a GPU device of its
 * own; the engine's worker opens it for a run (`graphics-worker.js`), the run
 * joins it to its memory (Cellar's `attach`) over a link its frames go back on,
 * and it is sent each root's calls.
 */

import { joined } from '@bottlify/cellar';
import { linkSide } from '../system/run-link.js';
import { GRAPHICS_LINK, serveGraphics } from '../layers/graphics/remote/worker.js';
import { nudgeWhenAsked } from '../layers/cpu/internal/gc-nudge.js';

nudgeWhenAsked(/** @type {any} */ (globalThis));
/**
 * What this side answers on the run's link, filled by `serveGraphics`.
 *
 * @type {Record<string, Record<string, (...args: any[]) => any>>}
 */
const handlers = {};
// Its side of the run's link as core opens every one (`linkSide`).
const side = linkSide({ handlers, lost: detail=>console.error(`graphics worker: ${detail}`) });
serveGraphics(/** @type {any} */ (globalThis), { gpu: /** @type {any} */ (navigator).gpu,
    handlers, run: joined({ handlers: side.handlers, calls: GRAPHICS_LINK }).then(here=>
        Object.assign(Object.create(here), { parent: side.open(here.parent, here) })) });
