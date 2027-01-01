/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Builds the Direct3D 10 and 11 core (`graphics/d3d10-core`) into the module beside its sources.
 *
 *     node modules/core/scripts/build-d3d10-core.mjs [--check]
 *
 * `--check` builds and compares: an error where the module is not of the sources. The module
 * carries the digest of them (`SOURCES`), by which a test knows one that is stale with no compiler.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../../../tools/lib/common.mjs';
import { ownLibrary, rustCompiler } from '../../../tools/lib/rust-wasm.mjs';

const ROOT = fileURLToPath(new URL('../src/layers/graphics/d3d10-core/', import.meta.url));
const MODULE = join(ROOT, 'd3d10.wasm');
/** What the module is built from: its own folder, and the body every shader front end shares. */
const FOLDERS = Object.freeze(['d3d10-core', 'shader-core']);
/** The custom section the digest is in. */
export const SOURCES = 'sources';

/** The SHA-256 of what the module is built from, as a text. */
export function sourceDigest(){
    const digest = createHash('sha256');
    for (const folder of FOLDERS)
    {
        const at = join(ROOT, '..', folder);
        readdirSync(at, { recursive: true, encoding: 'utf8' })
            .filter(name=>/\.(rs|wgsl)$/.test(name)).map(name=>name.replaceAll('\\', '/')).sort()
            .forEach(name=>digest.update(`${folder}/${name}\0`)
                .update(readFileSync(join(at, name))));
    }
    return digest.digest('hex');
}

/** A module with a custom section after the rest. @param {Uint8Array} wasm @param {string} text */
function withSources(wasm, text){
    const body = Buffer.from(`${String.fromCharCode(SOURCES.length)}${SOURCES}${text}`);
    return Buffer.concat([wasm, Buffer.from([0, body.length]), body]);
}

/** The module of the sources as they are. */
function built(){
    rustCompiler('build-d3d10-core');
    const dir = mkdtempSync(join(tmpdir(), 'd3d10-'));
    try
    {
        const out = join(dir, 'd3d10.wasm');
        execFileSync('rustc', ['--edition=2021', '--crate-type=cdylib',
            '--target=wasm32-unknown-unknown', '-Dwarnings', '-Copt-level=3', '-Cpanic=abort',
            '-Cstrip=symbols', '-Clto=fat', '-Ccodegen-units=1',
            `--remap-path-prefix=${ROOT}=`, ownLibrary().named, '-o', out, join(ROOT, 'lib.rs')],
        { stdio: 'inherit' });
        return withSources(readFileSync(out), sourceDigest());
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

if (isMain(import.meta.url))
{
    const bytes = built();
    if (!process.argv.includes('--check'))
    {
        writeFileSync(MODULE, bytes);
    }
    else if (!bytes.equals(readFileSync(MODULE)))
    {
        throw new Error('d3d10.wasm is stale: run node modules/core/scripts/build-d3d10-core.mjs');
    }
    console.log(`d3d10.wasm: ${bytes.length} bytes`);
}
