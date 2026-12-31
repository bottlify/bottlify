/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The wasm kept in the repository is what its sources make, byte for byte, wherever the compiler
 * is installed: anyone can make it again. The compiler that made it is needed for that; where it
 * is not, only that no place of a machine is named in the bytes is looked at.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FILES, RUSTC, RUNS, compilerHere, made } from '../scripts/build-emit-rust.mjs';

const here = compilerHere();
const missing = here?.split(' ')[1] === RUSTC ? false
    : `not measured: rustc ${RUSTC} is not here (${here ?? 'no rustc'})`;

test('the modules are made again of their sources, to the byte',
    { skip: missing, timeout: 900_000 }, ()=>{
        const { files } = made();
        assert.ok(files.size >= FILES.length + RUNS.length, `${files.size} files`);
        const others = [...files].filter(([file, bytes])=>
            !Buffer.from(/** @type {any} */ (bytes)).equals(readFileSync(file)))
            .map(([file])=>basename(fileURLToPath(file)));
        assert.deepEqual(others, [], 'other bytes: run build-emit-rust.mjs, or find what of this'
            + ' machine is in them');
    });

test('no module names a place of the machine it was made on', async()=>{
    const texts = await Promise.all(RUNS.map(async({ file })=>
        Buffer.from((await import(file.href)).MODULE_BASE64, 'base64')));
    for (const bytes of [...FILES.map(file=>readFileSync(file)), ...texts])
    {
        const places = bytes.toString('latin1').match(/[\x21-\x7e]*\.rs\b/g) ?? [];
        assert.deepEqual(places.filter(one=>/^(\/(?!rustc\/)|[A-Za-z]:|.*rustup)/.test(one)), []);
    }
});
