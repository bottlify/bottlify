/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * shot - a texture read back for a person to look at, as the page is told it: a record between the
 * threads holds 64 KB, and a screen's target is megabytes. A larger one goes as every so many
 * texels of it, with what was counted over all of them said beside.
 */

/** Under a record's, with room for what is said. */
const MOST_BYTES = 48 << 10;

/**
 * @typedef {{ width: number, height: number, format: string, data: Uint8Array,
 *     info?: string | null }} Shot
 */

/** @param {Shot} shot  its rows one right after another @returns {Shot} */
export const fittedShot = shot=>(shot.data.length <= MOST_BYTES ? shot : fewerTexels(shot));

/** @param {Shot} shot @returns {Shot} */
function fewerTexels(shot){
    const { width, height, data } = shot;
    const texel = data.length / (width * height);
    // cold: a person asked.
    const sums = new Float64Array(4);
    let least = 255;
    let most = 0;
    for (let at = 0; at < data.length; at++)
    {
        sums[at & 3] += data[at];
        least = Math.min(least, data[at]);
        most = Math.max(most, data[at]);
    }
    // cold: the same.
    const means = Array.from(sums, sum=>Math.round(sum * 4 / data.length * 10) / 10).join(',');
    const told = `${width}x${height}: bytes ${least} to ${most}, of every fourth from each of the`
        + ` first four ${means} on average`;
    if (!Number.isInteger(texel))
    {
        // Blocks: no texel is one's own.
        // cold: the same.
        return { ...shot, data: data.slice(0, MOST_BYTES), info: `${told}; its first bytes alone` };
    }
    let step = 2;
    while (Math.ceil(width / step) * Math.ceil(height / step) * texel > MOST_BYTES)
    {
        step++;
    }
    const across = Math.ceil(width / step);
    const down = Math.ceil(height / step);
    const small = new Uint8Array(across * down * texel);
    for (let y = 0; y < down; y++)
    {
        for (let x = 0; x < across; x++)
        {
            for (let byte = 0; byte < texel; byte++)
            {
                small[(y * across + x) * texel + byte]
                    = data[(y * step * width + x * step) * texel + byte];
            }
        }
    }
    // cold: the same.
    return { width: across, height: down, format: shot.format, data: small,
        info: `${told}; every ${step}th texel each way` };
}
