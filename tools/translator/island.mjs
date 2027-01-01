/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What code that runs once a frame costs: a program of so many functions, each called once a frame
 * (`island.fixture.js`), by the rule of hot code as it is, with everything met twice translated,
 * and with nothing.
 *
 *   node tools/translator/island.mjs [--places 1000,4000,16000] [--pieces 1] [--alike] [--rest 0] [--executors 1]
 *       [--changing] [--bits 32] [--warm 200] [--frames 20] [--reps 3]
 *       [--arms by,all,none]
 *
 * `--pieces`: how long a function is, each piece some eight instructions, of other kinds and in
 * another order than the next; `--alike`: every piece the same, which an interpreter runs in half
 * the time.
 * `--rest`: instructions of a short hot loop in a frame besides the places, in millions.
 * `--changing`: two executors take each other's part every frame. A time is the frame's on the
 * first executor less that loop's own, translation apart; the median of the repetitions. With
 * nothing translated the loop is not either, so that arm is not measured beside one.
 */

import '../../modules/cork/src/testing/workspace.preload.js';
import { createIsland } from '../../modules/core/src/layers/cpu/island.fixture.js';
import { median } from '../lib/common.mjs';

const args = process.argv.slice(2);
/** @param {string} name @param {string} fallback */
const option = (name, fallback)=>{
    const at = args.indexOf(`--${name}`);
    return at >= 0 ? args[at + 1] : fallback;
};
const PLACES = option('places', '1000,4000,16000').split(',').map(Number);
const REST = Number(option('rest', '0')) * 1e6;
const EXECUTORS = /** @type {1 | 2} */ (Number(option('executors', '1')));
const varied = !args.includes('--alike');
const BITS = /** @type {32 | 64} */ (Number(option('bits', '32')));
const WARM = Number(option('warm', '200'));
const FRAMES = Number(option('frames', '20'));
const REPS = Number(option('reps', '3'));
/** A frame at 30 a second. */
const FRAME_MS = 1000 / 30;
/** Instructions of a place, its call among them, on the average. */
const PIECES = Number(option('pieces', '1'));
const RUNS = 7.5 * PIECES + 5;
/** The arms asked for, by how they begin. */
const ONLY = option('arms', 'by,all,none').split(',');
const ARMS = Object.entries({ 'by rule': {}, 'all of it': { hotThreshold: 2 },
    'none of it': { hotThreshold: 2 ** 30 } })
    .filter(([name])=>ONLY.some(asked=>name.startsWith(asked)));
const engineUrl = new URL('../../modules/cork/src/index.js', import.meta.url).href;

/** One island's frame once warm. @param {number} places @param {Record<string, any>} cork */
async function measure(places, cork){
    const each = places / EXECUTORS;
    const island = await createIsland({ engineUrl, places, pieces: PIECES, bits: BITS, varied,
        executors: EXECUTORS, changing: args.includes('--changing'),
        frame: each * (8 * PIECES + 5) + REST, cork });
    try
    {
        await island.run(WARM);
        const { ms, by: [own] } = await island.run(FRAMES);
        const [{ regions, bytes }] = await island.figures();
        return { ms, ...own, regions, bytes };
    }
    finally
    {
        await island.close();
    }
}

/** The loop's own time, of a frame with one place. */
const restMs = REST === 0 ? 0 : (await measure(EXECUTORS, {})).ms;
console.log(`${BITS}-bit, ${EXECUTORS} executor(s)${args.includes('--changing') ? ' changing' : ''
}, ${REST / 1e6} M of a loop a frame (${restMs.toFixed(1)} ms), ${WARM} frames before, ${FRAMES
} timed, median of ${REPS} [least, most], node ${process.version}`);
console.log('  places  translated      ms a frame  of 33 ms  ns/instr  interpreted  anew'
    + '  regions   wasm MB');
for (const places of PLACES)
{
    for (const [name, cork] of ARMS)
    {
        if (REST > 0 && name === 'none of it')
        {
            console.log(`${String(places).padStart(8)}  ${name}  not measured: the loop too would`
                + ' be interpreted');
            continue;
        }
        const runs = [];
        for (let i = 0; i < REPS; i++)
        {
            runs.push(await measure(places, cork));
        }
        const times = runs.map(run=>run.ms - restMs).sort((a, b)=>a - b);
        const ms = median(times);
        const { interpreted, read, regions, bytes } = runs[0];
        const own = places / EXECUTORS * RUNS;
        const share = (/** @type {number} */ part, /** @type {number} */ of)=>(of === 0 ? '-'
            : `${(100 * part / of).toFixed(0)} %`);
        const spread = [times[0], times[REPS - 1]].map(one=>one.toFixed(2)).join(', ');
        console.log([String(places).padStart(8), ` ${name.padEnd(10)}`,
            `${ms.toFixed(2)} [${spread}]`.padStart(19), share(ms, FRAME_MS).padStart(6),
            (1e6 * ms / own).toFixed(1).padStart(9), share(interpreted, own).padStart(11),
            share(read, interpreted).padStart(5), String(regions).padStart(8),
            (bytes / 2 ** 20).toFixed(1).padStart(9)].join(' '));
    }
}
process.exit(0);
