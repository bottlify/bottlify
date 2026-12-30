/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Build the test ABI for the Rust D3D9 instruction decoder, without Cargo. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const path = fileURLToPath(new URL('../src/layers/graphics/d3d9-core/', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'd3d9-code-'));
try
{
    const source = join(path, 'bytecode-probe.rs');
    const output = join(path, 'bytecode-probe.wasm');
    const binary = join(dir, 'probe.wasm');
    const flags = ['--edition=2021', '--crate-type=cdylib', '--target=wasm32-unknown-unknown',
        '-Dwarnings', '-Copt-level=3', '-Cpanic=abort', '-Cstrip=symbols', '-Clto=fat'];
    execFileSync('rustc', [...flags, source, '-o', binary], { stdio: 'inherit' });
    const data = readFileSync(binary);
    if (process.argv.includes('--check'))
    {
        if (!readFileSync(output).equals(data))
        {
            throw new Error('D3D9 bytecode probe is stale or compiler differs (rustc 1.100.1)');
        }
    }
    else
    {
        writeFileSync(output, data);
    }
}
finally
{
    rmSync(dir, { recursive: true, force: true });
}
