/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The operations that take the source and the destination as they are. */
const TAKES_NO_FACTORS = new Set(['min', 'max']);

/**
 * One half of a blend, colour or alpha. Direct3D's MIN and MAX ignore the factors, and WebGPU
 * refuses a min or max whose factors are not both one: the program's own would make the
 * pipeline invalid and its draws vanish.
 *
 * @param {string} operation  WebGPU's name
 * @param {() => string} source @param {() => string} destination  the factors, by WebGPU's
 *     names; not asked where the operation takes none
 */
export function blendPart(operation, source, destination){
    const none = TAKES_NO_FACTORS.has(operation);
    return { srcFactor: none ? 'one' : source(), dstFactor: none ? 'one' : destination(),
        operation };
}
