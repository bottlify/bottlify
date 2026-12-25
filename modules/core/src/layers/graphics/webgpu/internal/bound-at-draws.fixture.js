/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The buffer ranges each draw had bound, by group: what a shader read, whichever way it was bound.
 *
 * @param {any[]} calls  a fake device's
 * @returns {{ binding: number, range: Uint8Array }[][][]}  a draw, its groups, their buffers; a
 *     `range` is read when asked, after the draw's submit
 */
export function boundAtDraws(calls){
    /** @type {any[][]} */
    const draws = [];
    /** @type {any[]} */
    let groups = [];
    for (const call of calls)
    {
        if (call.op === 'beginRenderPass')
        {
            groups = [];
        }
        else if (call.op === 'setBindGroup')
        {
            groups[call.index] = call.resolved;
        }
        else if (/^draw/.test(call.op))
        {
            draws.push([...groups]);
        }
    }
    return draws;
}
