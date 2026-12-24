/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The wasm bytes a guest byte takes, at both widths, over the emit corpus with its accesses
 * through the frame table and flat over a run of the space's frames (a run's
 * placed layout is not in it: `emit-bytes.mjs --space`). A
 * tab holds each module's bytes and its compiled code, so a translation that grows is memory
 * in every program. Fewer wasm bytes are not always less machine code (a helper's call spills
 * what is live around it): weigh a change by V8's code size too before writing its density.
 *
 *     node tools/checks/check-emit-density.mjs [--write]
 *   --write   keep the densities found in `emit-density.json`
 *
 * Fails where a width's density is over the kept one by more than SLACK, and where it is
 * under it by more: the gain is kept (`--write`), or the next change may give it back unseen.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { regionModule } from '../../modules/cork/src/region-module.js';
import { placeTestWorkspace } from '../../modules/cork/src/testing/workspace.fixture.js';
import { corpus, HOST } from '../lib/emit-corpus.mjs';
import { isMain } from '../lib/common.mjs';

const KEPT = new URL('./emit-density.json', import.meta.url);
/** How far a density may move unsaid, as a share of the kept one. */
export const SLACK = 0.002;
/** Regions formed from each image: enough for the figure to hold to a per cent. */
const REGIONS = 40;

/** One run of a space's frames, as a process is given it. */
const RUN = { at: 128 << 20, bytes: 2 ** 31 - (128 << 20) };
/** What is emitted: the code's width, and how it addresses the guest's memory. */
const FORMS = /** @type {const} */ ({
    32: { bits: 32 },
    64: { bits: 64, space: 8 * 2 ** 30 },
    'flat 32': { bits: 32, run: RUN },
    'flat 64': { bits: 64, space: 8 * 2 ** 30, run: RUN },
});

/**
 * @param {keyof typeof FORMS} name
 * @returns {{ wasm: number, guest: number, density: number }}
 */
function densityOf(name){
    const form = FORMS[name];
    let wasm = 0;
    let guest = 0;
    for (const { code, at, entry } of corpus(form.bits, REGIONS, 0))
    {
        const made = regionModule({ code, at, entry, hash: true, callReturn: true,
            looseStacks: true, hostFeatures: HOST, ...form });
        wasm += made.wasm.length;
        guest += made.bytes;
    }
    return { wasm, guest, density: Number((wasm / guest).toFixed(3)) };
}

/**
 * What is wrong with a density against the kept one, or null.
 * @param {string} bits @param {number} found @param {number | undefined} kept
 */
export function verdict(bits, found, kept){
    if (kept === undefined)
    {
        return `${bits}-bit: no kept density (--write)`;
    }
    const moved = found / kept - 1;
    if (Math.abs(moved) <= SLACK)
    {
        return null;
    }
    return `${bits}-bit: ${found} wasm bytes a guest byte, kept ${kept}`
        + ` (${moved > 0 ? '+' : ''}${(100 * moved).toFixed(2)} %): ${moved > 0
            ? 'the translation grew' : 'keep the gain with --write'}`;
}

if (isMain(import.meta.url))
{
    await placeTestWorkspace();
    const found = Object.fromEntries(/** @type {(keyof typeof FORMS)[]} */ (Object.keys(FORMS))
        .map(name=>[name, densityOf(name)]));
    for (const [bits, { wasm, guest, density }] of Object.entries(found))
    {
        console.log(`emit density ${bits}-bit: ${density} (${wasm} wasm bytes, ${guest} guest)`);
    }
    if (process.argv.includes('--write'))
    {
        writeFileSync(KEPT, `${JSON.stringify(found, null, 4)}\n`);
    }
    else
    {
        const kept = JSON.parse(readFileSync(KEPT, 'utf8'));
        for (const bits of Object.keys(found))
        {
            const wrong = verdict(bits, found[bits].density, kept[bits]?.density);
            if (wrong !== null)
            {
                console.error(`emit-density: ${wrong}`);
                process.exitCode = 1;
            }
        }
    }
}
