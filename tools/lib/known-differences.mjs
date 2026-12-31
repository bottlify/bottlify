/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The scenes the two Direct3D 9 renderers are known to draw apart, by the adapter's architecture
 * and for no more than this: a comparison that always fails is one nobody reads.
 *
 * @type {Record<string, Record<string, { different: number, maxDelta: number }>>}
 */
export const KNOWN = {
    // A light's sum rounded otherwise by the two shaders, as it was before 2026-12-31.
    swiftshader: { 'light-2': { different: 31, maxDelta: 1 } },
};

/**
 * What of a comparison's rows nobody expects.
 *
 * @param {{ name?: string, version?: number, seed?: number, different: number,
 *     maxDelta?: number, equivalent?: { different: number } }[]} rows
 *     by its name, or by its version and seed
 * @param {string} [architecture] @param {typeof KNOWN} [known]
 * @returns {string[]}
 */
export function unexpected(rows, architecture = '', known = KNOWN){
    const here = known[architecture] ?? {};
    const said = [];
    for (const { version, seed, name = `Direct3D ${version}, seed ${seed}`, different,
        maxDelta = Infinity, equivalent } of rows)
    {
        const most = here[name];
        const by = maxDelta === Infinity ? '' : `, by ${maxDelta} at most`;
        if (equivalent?.different || (different && !(most && different <= most.different
            && maxDelta <= most.maxDelta)))
        {
            said.push(`${name}: ${different} pixels apart${by}`);
        }
        else if (most && !different)
        {
            said.push(`${name}: drawn the same now, take it off tools/lib/known-differences.mjs`);
        }
    }
    return said;
}
