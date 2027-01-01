/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Builds the shading language in Rust as a module of its own, `shader-language/gate.wasm`, which
 * its gate asks and no product loads. Beside it the digest of the sources: the gate fails where
 * they changed and this was not run again.
 *
 *     node modules/core/scripts/build-shader-language.mjs
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../../../tools/lib/common.mjs';
import { ownLibrary, rustCompiler } from '../../../tools/lib/rust-wasm.mjs';

const ROOT = fileURLToPath(new URL('../src/layers/graphics/opengl-core/shader-language/',
    import.meta.url));

/** The SHA-256 of the language's sources. */
export function languageDigest(){
    const digest = createHash('sha256');
    for (const name of readdirSync(ROOT).filter(one=>one.endsWith('.rs')).sort())
    {
        digest.update(name).update(readFileSync(join(ROOT, name)));
    }
    return digest.digest('hex');
}

if (isMain(import.meta.url))
{
    rustCompiler('build-shader-language');
    const dir = mkdtempSync(join(tmpdir(), 'shader-language-'));
    try
    {
        const out = join(dir, 'gate.wasm');
        // A stack as its callers give it (`STACK`), for the gate to find what overflows it.
        execFileSync('rustc', ['--edition=2021', '--crate-type=cdylib',
            '--target=wasm32-unknown-unknown', '-Copt-level=s', '-Cpanic=abort', '-Clto=fat',
            '-Ccodegen-units=1', '-Cstrip=symbols', '-Clink-arg=--import-memory',
            '-Clink-arg=--export=__heap_base', '-Clink-arg=-zstack-size=1048576',
            '-Dwarnings',
            `--remap-path-prefix=${ROOT}=`, ownLibrary().named, '-o', out,
            join(ROOT, 'gate.rs')], { stdio: 'inherit' });
        const bytes = readFileSync(out);
        writeFileSync(join(ROOT, 'gate.wasm'), bytes);
        writeFileSync(join(ROOT, 'gate.json'), `${JSON.stringify({ digest: languageDigest() },
            null, 2)}\n`);
        console.log(bytes.length);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}
