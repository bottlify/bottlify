/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** emit-built - batches of regions by the emitter in JavaScript (`emit-jobs.js`). */

import { emitRegion } from '../emit/region.js';
import { emitBatchBy, relinkBatchBy } from './emit-jobs.js';

/**
 * What `By` answers told this emitter first.
 * @template {(emitRegion: import('./emit-jobs.js').EmitRegion, ...rest: any[]) => any} By
 * @typedef {By extends (emitRegion: any, ...rest: infer Rest) => infer Batch
 *     ? (...rest: Rest) => Batch : never} Told
 */

/** @type {Told<typeof emitBatchBy>} */
export const emitBatch = (jobs, layout, features, options)=>
    emitBatchBy(emitRegion, jobs, layout, features, options);

/** @type {Told<typeof relinkBatchBy>} */
export const relinkBatch = (request, layout, features, options, stored, over, rust)=>
    relinkBatchBy(emitRegion, request, layout, features, options, stored, over, rust);
