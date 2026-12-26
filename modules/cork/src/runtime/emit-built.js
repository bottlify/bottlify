/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** emit-built - what a thread that emits and forms by itself does it by, in JavaScript: batches of
 * regions (`emit-jobs.js`), and the regions (`own-forming.js`). */

import { emitRegion } from '../emit/region.js';
import { beginModule } from './built-module.js';
import { emitBatchBy, relinkBatchBy } from './emit-jobs.js';
import { relinkForming } from './relink-forming.js';

export { createOwnForming } from './own-forming.js';
export { summaryOf, usesX87 } from './summary.js';

const HERE = { emitRegion, beginModule, relinkForming };

/**
 * What `By` answers told this emitter first.
 * @template {(by: any, ...rest: any[]) => any} By
 * @typedef {By extends (by: any, ...rest: infer Rest) => infer Batch
 *     ? (...rest: Rest) => Batch : never} Told
 */

/** @type {Told<typeof emitBatchBy>} */
export const emitBatch = (jobs, layout, features, options)=>
    emitBatchBy(HERE, jobs, layout, features, options);

/** @type {Told<typeof relinkBatchBy>} */
export const relinkBatch = (request, layout, features, options, stored, over, rust)=>
    relinkBatchBy(HERE, request, layout, features, options, stored, over, rust);
