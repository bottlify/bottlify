/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** emit-built - batches of regions by the emitter in JavaScript (`emit-jobs.js`). */

import { emitRegion } from '../emit/region.js';
import { emitBatchBy, relinkBatchBy } from './emit-jobs.js';

/**
 * @template {any[]} Rest @template Batch
 * @param {(emitRegion: import('./emit-jobs.js').EmitRegion, ...rest: Rest) => Batch} by
 * @returns {(...rest: Rest) => Batch}
 */
const here = by=>(...rest)=>by(emitRegion, ...rest);

export const emitBatch = here(emitBatchBy);
export const relinkBatch = here(relinkBatchBy);
