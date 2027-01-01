/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails where a wasm module kept in the repository names a place of the machine it was made on: a
 * panic says the source file it is in, and one of the compiler's own library is told by where that
 * lies on the machine, once its sources are installed there. Another's build of the same sources
 * was other bytes then, and an open repository told whose machine it was.
 *
 * Read are the .wasm files and the modules kept as text (`*.bytes.js`). A build tells its
 * places anew by `--remap-path-prefix`: the tree's, and the library's (`build-emit-rust.mjs`).
 *
 *     node tools/checks/check-wasm-places.mjs
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

/** What a place of a machine begins with: a root, a drive, or a compiler's own folder. The
 * compiler names its library `/rustc/<commit>/` where it has no sources of it. */
const OWN = /^(\/(?!rustc\/[0-9a-f]+\/)|[A-Za-z]:[\\/]|.*[\\/]\.?(rustup|cargo)[\\/])/;

/** The source files a module names that lie at a place of a machine.
 * @param {Uint8Array} wasm @returns {string[]} */
export const placesIn = wasm=>[...new Set((Buffer.from(wasm).toString('latin1')
    .match(/[\x21-\x7e]+\.(rs|c|cc|cpp|h|zig)\b/g) ?? []).filter(name=>OWN.test(name)))];

/** The modules a file holds. @param {string} name @param {() => Buffer} read */
export function modulesOf(name, read){
    if (name.endsWith('.wasm'))
    {
        return [read()];
    }
    if (!name.endsWith('.bytes.js'))
    {
        return [];
    }
    const text = read().toString('latin1');
    const found = [...text.matchAll(/(?:MODULE_BASE64 = |fromBase64\()\[([^\]]*)\]/g)].map(([, list])=>
        Buffer.from(list.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64'))
        .concat([...text.matchAll(/new Uint8Array\(\[([^\]]*)\]/g)].map(([, list])=>
            Buffer.from(list.split(',').map(Number))));
    if (found.length === 0)
    {
        throw new Error(`${name}: no module to read`);
    }
    return found;
}

if (isMain(import.meta.url))
{
    const names = execFileSync('git', ['ls-files', '*.wasm', '*.bytes.js'], { cwd: REPO_ROOT })
        .toString().trim().split('\n');
    let modules = 0;
    const found = names.flatMap(name=>modulesOf(name, ()=>readFileSync(join(REPO_ROOT, name)))
        .flatMap(wasm=>{
            modules++;
            return placesIn(wasm).map(place=>`  ${name}: ${place}`);
        }));
    if (modules === 0)
    {
        throw new Error('check-wasm-places: not measured, no module found');
    }
    if (found.length > 0)
    {
        console.error(`check-wasm-places: modules name places of a machine; build them with`
            + ` --remap-path-prefix:\n${found.join('\n')}`);
        process.exit(1);
    }
    console.log(`check-wasm-places: ${modules} modules, none names a place of a machine`);
}
