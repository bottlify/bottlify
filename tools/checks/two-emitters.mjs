#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of a second emitter beside the JavaScript one: the digest's regions at both widths,
 * under every option, layout and host, down both, and everything they answer compared - the
 * module's bytes, the rows, the refusals (tools/lib/two-emitters.mjs). An option the first reads
 * that no batch gives in two ways fails it too.
 *
 *     node tools/checks/two-emitters.mjs --other <module> [--bits 32] [--regions N]
 *         [--sequences N]
 *   --other      a module with `emitBatch` of the first's form; `taken()`, how many regions the
 *                second emitter itself emitted so far, the rest left to the first, which is red;
 *                and `ready`, awaited, if it has one.
 *                `left()`, if it has one, is why it left the others: a reason's count.
 *   --bits N     one width alone, 32 or 64, the other said to be left out
 *   --regions N  regions formed from each image (default 80)
 *   --sequences N  seeded sequences (default 400)
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { emitBatch } from '../../modules/cork/src/runtime/emit-built.js';
import { placeTestWorkspace } from '../../modules/cork/src/testing/workspace.fixture.js';
import { Watch, batchesOf, compareEmitters, refusedBatches } from '../lib/two-emitters.mjs';

const { values } = parseArgs({ options: { other: { type: 'string' },
    bits: { type: 'string', multiple: true, default: ['32', '64'] },
    regions: { type: 'string', default: '80' }, sequences: { type: 'string', default: '400' } } });
if (values.other === undefined)
{
    throw new Error('two-emitters: --other names the emitter to compare; against itself the'
        + ' first says nothing');
}
await placeTestWorkspace();
const other = await import(pathToFileURL(resolve(values.other)).href);
await other.ready;
if (other.emitBatch === emitBatch)
{
    throw new Error('two-emitters: --other is the first emitter itself');
}
if (typeof other.taken !== 'function')
{
    throw new Error('two-emitters: --other does not say how many regions it took (`taken`)');
}
const of = { regions: Number(values.regions), sequences: Number(values.sequences) };
const unknown = values.bits.find(bits=>bits !== '32' && bits !== '64');
if (unknown !== undefined)
{
    throw new Error(`two-emitters: --bits is 32 or 64, not ${unknown}`);
}
/** Why the second left regions so far, as it counts them. @returns {Map<string, number>} */
const leftSoFar = ()=>new Map(other.left?.());
const watch = new Watch();
let red = false;
for (const [name, batches] of /** @type {const} */ ([['32 bits', batchesOf(32, of)],
    ['64 bits', batchesOf(64, of)], ['refused whole', refusedBatches()]]))
{
    if (name !== 'refused whole' && !values.bits.includes(name.slice(0, 2)))
    {
        console.log(`${name}: not asked`);
        continue;
    }
    const before = leftSoFar();
    const { batches: count, regions, taken, refused, thrown, bytes, differ, differences } =
        compareEmitters(emitBatch, other.emitBatch, batches, { watch, took: other.taken });
    console.log(`${name}: ${count} batches, ${regions} regions, ${
        taken} by the second, ${refused} refused, ${thrown
    } batches refused whole, ${bytes} bytes; ${differ} batches differ`);
    const why = [...leftSoFar()].map(([reason, times])=>
        /** @type {const} */ ([reason, times - (before.get(reason) ?? 0)]))
        .filter(([, times])=>times > 0).sort((one, two)=>two[1] - one[1]);
    if (why.length > 0)
    {
        console.log(`  left by the second: ${why.map(([reason, times])=>`${reason} ${times}`)
            .join(', ')}`);
    }
    differences.forEach(one=>console.error(`  ${one}`));
    if (taken < regions)
    {
        console.error(`  ${name}: the second emitter left ${regions - taken} regions to the first,`
            + ' which compares nothing of them');
        red = true;
    }
    red ||= differ > 0;
}
for (const one of watch.uncovered())
{
    console.error(`no batch gives another ${one}`);
    red = true;
}
process.exitCode = red ? 1 : 0;
