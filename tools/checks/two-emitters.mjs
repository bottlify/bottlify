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
 *     node tools/checks/two-emitters.mjs --other <module> [--regions N] [--sequences N]
 *   --other      a module with `emitBatch` of the first's form, and `ready`, awaited, if it has one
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
const of = { regions: Number(values.regions), sequences: Number(values.sequences) };
const watch = new Watch();
let red = false;
for (const [name, batches] of /** @type {const} */ ([['32 bits', batchesOf(32, of)],
    ['64 bits', batchesOf(64, of)], ['refused whole', refusedBatches()]]))
{
    const { batches: count, regions, refused, thrown, bytes, differ, differences } =
        compareEmitters(emitBatch, other.emitBatch, batches, { watch });
    console.log(`${name}: ${count} batches, ${regions} regions, ${refused} refused, ${thrown
    } batches refused whole, ${bytes} bytes; ${differ} batches differ`);
    differences.forEach(one=>console.error(`  ${one}`));
    red ||= differ > 0;
}
for (const one of watch.uncovered())
{
    console.error(`no batch gives another ${one}`);
    red = true;
}
process.exitCode = red ? 1 : 0;
