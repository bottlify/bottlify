/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A fixed host and corpus let a refactor prove it left every wasm byte alone. Use --list on
 * both trees to find the first difference. Reserve --write for an intentional translation
 * change that also raises CACHE_VERSION.
 *
 *     node tools/checks/emit-digest.mjs [--check | --write] [--regions N] [--sequences N]
 *         [--list FILE] [--rust]
 *   --check        fail unless the digest is the one `emit-digest.json` keeps (the gate)
 *   --write        keep this digest in `emit-digest.json`
 *   --regions N    regions formed from each image (default 80)
 *   --sequences N  seeded sequences (default 400)
 *   --rust         the regions the trial emitter in Rust takes by it, the rest by the JavaScript
 *   --list FILE    each module's name and its own digest, one a line
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { regionModule } from '../../modules/cork/src/region-module.js';
import { placeTestWorkspace } from '../../modules/cork/src/testing/workspace.fixture.js';
import { corpus, OPTIONS, RUN_OPTIONS } from '../lib/emit-corpus.mjs';

await placeTestWorkspace();
/** With --rust the trial emitter in Rust is asked first: the same digest. */
const told = process.argv.includes('--rust') ? await byRust() : null;
async function byRust(){
    const [{ rustEmitter }, { loadRustEmitter },
        { PLACE_BYTES }, { emitFirstBy }] = await Promise.all([
        import('../../modules/cork/src/emit-rust-told.js'),
        import('../../modules/cork/src/emit-rust-file.js'),
        import('../../modules/cork/src/emit-rust.js'),
        import('../../modules/cork/src/emit/region.js')]);
    const pages = Math.ceil(PLACE_BYTES / 65536) + 1;
    const { emitter, told: counts } = rustEmitter(new WebAssembly.Memory({ initial: pages,
        maximum: pages, shared: true }), 1024, await loadRustEmitter());
    emitFirstBy(emitter);
    return counts;
}

const args = process.argv.slice(2);
/** @param {string} name */
const value = name=>{
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
};
const regions = value('--regions');
const sequences = value('--sequences');
const listPath = value('--list');
const KEPT = new URL('./emit-digest.json', import.meta.url);
if ((args.includes('--check') || args.includes('--write'))
    && (regions !== undefined || sequences !== undefined))
{
    throw new Error('emit-digest: the kept digest is over the default regions and sequences');
}

const digest = createHash('sha256');
/** @type {string[]} */
const lines = [];
let modules = 0;
let bytes = 0;

/** @param {string} name @param {Uint8Array} wasm */
const take = (name, wasm)=>{
    digest.update(wasm);
    modules++;
    bytes += wasm.length;
    if (listPath)
    {
        lines.push(`${name} ${createHash('sha256').update(wasm).digest('hex').slice(0, 16)}`);
    }
};

for (const { name, code, at, entry } of corpus(32,
    regions === undefined ? undefined : Number(regions),
    sequences === undefined ? undefined : Number(sequences)))
{
    [...OPTIONS, ...RUN_OPTIONS].forEach((options, which)=>{
        const { wasm } = regionModule({ code, at, entry, ...options });
        take(`${name}#${which}`, wasm);
    });
}

if (listPath)
{
    writeFileSync(listPath, `${lines.join('\n')}\n`);
}
const found = { digest: digest.digest('hex'), modules, bytes };
if (told !== null)
{
    console.log(`by the Rust: ${told.taken.regions} of ${modules}; left: ${[...told.why]
        .sort((a, b)=>b[1] - a[1]).map(([why, times])=>`${why} ${times}`).join(', ')}`);
}
console.log(`emit digest ${found.digest} over ${modules} modules, ${bytes} bytes`);
if (args.includes('--write'))
{
    writeFileSync(KEPT, `${JSON.stringify(found, null, 4)}\n`);
}
else if (args.includes('--check'))
{
    const kept = JSON.parse(readFileSync(KEPT, 'utf8'));
    if (kept.digest !== found.digest)
    {
        console.error(`emit-digest: the 32-bit translation changed (kept ${kept.digest}`
            + ` over ${kept.modules} modules, ${kept.bytes} bytes); --list on both trees`
            + ' names the first module that differs');
        process.exitCode = 1;
    }
}
