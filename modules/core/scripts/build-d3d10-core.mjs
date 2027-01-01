/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Builds the Direct3D 10 and 11 core (`graphics/d3d10-core`) and the probe of the table under it
 * (`graphics/gpu-core`), each into the module beside its sources.
 *
 *     node modules/core/scripts/build-d3d10-core.mjs [--check]
 *
 * `--check` builds and compares: an error where a module is not of its sources. A module carries
 * the digest of them (`SOURCES`), by which a test knows one that is stale with no compiler.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isMain } from '../../../tools/lib/common.mjs';
import { ownLibrary, rustCompiler } from '../../../tools/lib/rust-wasm.mjs';

const GRAPHICS = fileURLToPath(new URL('../src/layers/graphics/', import.meta.url));
/** The modules: each, its root, and the folders and files it is built from. */
export const MODULES = Object.freeze({
    d3d10: { file: 'd3d10-core/d3d10.wasm', root: 'd3d10-core/lib.rs',
        from: ['d3d10-core', 'shader-core'] },
    drawing: { file: 'd3d10-core/drawing.wasm', root: 'd3d10-core/drawing.rs',
        from: ['d3d10-core', 'shader-core', 'gpu-core'] },
    probe: { file: 'gpu-core/probe.wasm', root: 'gpu-core/probe.rs',
        from: ['gpu-core', 'd3d10-core/scratch.rs'] },
});
/** @typedef {typeof MODULES[keyof typeof MODULES]} Module */
/** The custom section the digest is in. */
export const SOURCES = 'sources';

/** A module's sources, from the graphics' folder. @param {Module} module @returns {string[]} */
const sourcesOf = ({ from })=>from.flatMap(path=>(statSync(join(GRAPHICS, path)).isDirectory()
    ? readdirSync(join(GRAPHICS, path), { recursive: true, encoding: 'utf8' })
        .filter(name=>/\.(rs|wgsl)$/.test(name)).map(name=>`${path}/${name.replaceAll('\\', '/')}`)
    : [path])).sort();

/** The SHA-256 of what a module is built from, as a text. @param {Module} module */
export function sourceDigest(module){
    const digest = createHash('sha256');
    sourcesOf(module).forEach(path=>
        digest.update(`${path}\0`).update(readFileSync(join(GRAPHICS, path))));
    return digest.digest('hex');
}

/** A module with a custom section after the rest. @param {Uint8Array} wasm @param {string} text */
function withSources(wasm, text){
    const body = Buffer.from(`${String.fromCharCode(SOURCES.length)}${SOURCES}${text}`);
    return Buffer.concat([wasm, Buffer.from([0, body.length]), body]);
}

/** A module of its sources as they are. @param {Module} module */
async function built(module){
    const dir = mkdtempSync(join(tmpdir(), 'd3d10-'));
    try
    {
        const out = join(dir, 'module.wasm');
        await promisify(execFile)('rustc', ['--edition=2021', '--crate-type=cdylib',
            '--target=wasm32-unknown-unknown', '-Dwarnings', '-Copt-level=3', '-Cpanic=abort',
            '-Cstrip=symbols', '-Clto=fat', '-Ccodegen-units=1',
            `--remap-path-prefix=${GRAPHICS}=`, ownLibrary().named, '-o', out,
            join(GRAPHICS, module.root)]).catch(({ stderr })=>{
            throw new Error(`${module.root}:\n${stderr}`);
        });
        return withSources(readFileSync(out), sourceDigest(module));
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

if (isMain(import.meta.url))
{
    rustCompiler('build-d3d10-core');
    const modules = Object.values(MODULES);
    const made = await Promise.all(modules.map(built));
    for (const [at, module] of modules.entries())
    {
        const bytes = made[at];
        const file = join(GRAPHICS, module.file);
        if (!process.argv.includes('--check'))
        {
            writeFileSync(file, bytes);
        }
        else if (!bytes.equals(readFileSync(file)))
        {
            throw new Error(`${module.file} is stale:`
                + ' run node modules/core/scripts/build-d3d10-core.mjs');
        }
        console.log(`${module.file}: ${bytes.length} bytes`);
    }
}
