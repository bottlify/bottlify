/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whose a function of a CPU profile's is that V8 could not name: `000f386a[84]` is the function of
 * index 84, its module's imports counted, of the module V8 calls `wasm://wasm/000f386a`: a small
 * one by a hash of its bytes, a large one by their number alone. Our modules of Rust are shipped
 * with no names, so the tool compiles each as a run does, asks V8 what it calls it, and for the one
 * asked about builds the same sources with their names kept: the code is the same bytes, or the
 * tool says so and names nothing.
 *
 *     node tools/translator/wasm-names.mjs [<module>[<index>,...]]...
 *
 * With nothing asked, every module of ours and what V8 calls it. Needs the compiler the committed
 * modules come from (`RUSTC` of `tools/lib/rust-wasm.mjs`), for the names alone.
 */

import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { Session } from 'node:inspector';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withSharedMemoryImport } from '../../modules/cork/src/wasm/shared-import.js';
import { functionsIn } from './wasm-functions.mjs';
import { isMain } from '../lib/common.mjs';
import { narrowModule } from '../lib/rust-wasm.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RUST = join(ROOT, 'modules/cork/src/emit-rust');

/** What a module is asked of, and how it is built with its names where this tool can.
 * @typedef {{ name: string, bytes: Uint8Array, root?: string, own?: string[] }} Ours */

/** The module of a file of base64. @param {string} text */
const fromText = text=>{
    const [, held] = /MODULE_BASE64\s*=([\s\S]*?);/.exec(text) ?? [];
    return held === undefined ? null : Buffer.from([...held.matchAll(/['`]([^'`]*)['`]/g)]
        .map(([, part])=>part).join(''), 'base64');
};

/** Every module of ours kept in the tree, as a run compiles it. @returns {Ours[]} */
export function oursIn(root = ROOT){
    /** @type {Ours[]} */
    const ours = [];
    for (const dir of ['modules/cork/src', 'modules/core/src'])
    {
        for (const file of readdirSync(join(root, dir), { recursive: true }).map(String))
        {
            const path = join(root, dir, file);
            const bytes = file.endsWith('.wasm') ? readFileSync(path)
                : file.endsWith('.bytes.js') ? fromText(readFileSync(path, 'utf8')) : null;
            if (bytes === null)
            {
                continue;
            }
            const name = relative(root, path);
            const [, long, wide] = /interp-run(64)?(-m64)?\.bytes\.js$/.exec(file) ?? [];
            const run = /interp-run/.test(file) && wide === undefined
                ? { root: join(RUST, 'run.rs'), own: ['-C', 'target-feature=+atomics,+simd128',
                    '--check-cfg', 'cfg(long)', ...long ? ['--cfg', 'long'] : []] }
                : file === 'emit-rust.wasm' ? { root: join(RUST, 'lib.rs'), own: [] } : {};
            ours.push({ name, bytes, ...run });
            if (file.endsWith('.bytes.js'))
            {
                // Over a run's memory, which is shared (`interp-wasm.js`).
                ours.push({ name: `${name}, over a shared memory`,
                    bytes: withSharedMemoryImport(new Uint8Array(bytes)), ...run });
            }
        }
    }
    return ours;
}

/** What V8 calls each module: '' for one it does not take.
 * @param {Uint8Array[]} modules */
export function calledBy(modules){
    const session = new Session();
    session.connect();
    let last = '';
    session.on('Debugger.scriptParsed', ({ params: { url } })=>{
        last = /^wasm:\/\/wasm\/(?:.*-)?([0-9a-f]{8})$/.exec(url)?.[1] ?? last;
    });
    session.post('Debugger.enable');
    try
    {
        return modules.map(bytes=>{
            last = '';
            try
            {
                // V8 tells of it as it is made.
                new WebAssembly.Module(/** @type {Uint8Array<ArrayBuffer>} */ (bytes));
            }
            catch {
                return '';
            }
            return last;
        });
    }
    finally
    {
        session.disconnect();
    }
}

/** A module's functions' names by their index, of its sources built again with them kept; null
 * where its code is not what is asked about. @param {Ours} one */
export function namesOf({ bytes, root, own = [] }){
    if (root === undefined)
    {
        return null;
    }
    const dir = mkdtempSync(join(tmpdir(), 'wasm-names-'));
    try
    {
        // The last word on it is the one taken.
        const named = functionsIn(narrowModule(dir, root, [...own, '-C', 'strip=none'],
            true));
        const held = functionsIn(bytes);
        return named.bodies.length === held.bodies.length
            && named.bodies.every((body, k)=>Buffer.compare(body, held.bodies[k]) === 0)
            ? named.names : null;
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

/** A Rust function's path out of its symbol, which has each part's length before it: the crate's
 * hash and its own left out. @param {string} symbol */
export function plain(symbol){
    if (!/^_(R|ZN)/.test(symbol))
    {
        return symbol;
    }
    const parts = [];
    for (let at = 2; at < symbol.length;)
    {
        const length = /^(?:s[0-9a-zA-Z]*_)?(\d+)_?/.exec(symbol.slice(at));
        if (length === null)
        {
            at++;
            continue;
        }
        at += length[0].length;
        parts.push(symbol.slice(at, at + Number(length[1])));
        at += Number(length[1]);
    }
    return parts.filter(part=>!/^h[0-9a-f]{16}$/.test(part)).join('::');
}

if (isMain(import.meta.url))
{
    const ours = oursIn();
    const called = calledBy(ours.map(({ bytes })=>bytes));
    const asked = process.argv.slice(2);
    if (asked.length === 0)
    {
        ours.forEach(({ name, bytes }, k)=>console.log(`${called[k] || 'not taken'}  ${name}, ${
            bytes.length} bytes, ${functionsIn(bytes).bodies.length} functions`));
    }
    for (const one of asked)
    {
        const said = /^(?:wasm:\/\/wasm\/)?(?:.*-)?([0-9a-f]{8})(?:\[([\d,]+)\])?$/.exec(one);
        const [, module, indices = ''] = said ?? [];
        const which = called.indexOf(module ?? '?');
        if (which < 0)
        {
            console.log(`${one}: none of the modules kept in this tree: a run's own (regions, the`
                + ' helpers, a module of Cellar\'s), or another build\'s');
            process.exitCode = 1;
            continue;
        }
        const names = namesOf(ours[which]);
        console.log(`${module}: ${ours[which].name}`);
        names ?? console.log('  not named: this tool does not build it, or the compiler here makes'
            + ' other code');
        for (const index of names === null ? [] : indices.split(',').filter(Boolean))
        {
            console.log(`  [${index}] ${plain(names.get(Number(index)) ?? 'an import')}`);
        }
    }
}
