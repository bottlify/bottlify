/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One arm of `tools/bench/memory-road.mjs`, the same code in node and in a page's worker: the
 * program run at two lengths, their difference timed, so that its start is in neither.
 */

/**
 * @typedef {{ core: string, short: Uint8Array, long: Uint8Array, options: any }} Arm
 *     `core`: where app.js is loaded from
 */

/**
 * @param {Arm} arm
 * @returns {Promise<{ ms: number, codes: number[], oneRun: boolean | null, why: string | null }>}
 */
export async function runArm({ core, short, long, options }){
    const { createApp } = await import(core);
    /** @type {number[]} */
    const took = [];
    /** @type {number[]} */
    const codes = [];
    /** @type {any} */
    let cork = null;
    for (const executable of [short, long])
    {
        const app = await createApp({ executable, cpu: { cores: 1 }, ...options });
        try
        {
            const began = performance.now();
            codes.push(await app.run({ timeoutMs: 300_000, maxTurns: Infinity }) >>> 0);
            took.push(performance.now() - began);
            cork = app.diagnostics().find((/** @type {any} */ one)=>one.name === 'cpu')
                ?.metrics?.cork;
        }
        finally
        {
            await app.dispose();
        }
    }
    return { ms: took[1] - took[0], codes, oneRun: cork?.oneRun ?? null,
        why: cork?.noRunFor ?? null };
}
