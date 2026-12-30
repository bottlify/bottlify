/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Build the independent graphics worker used by game.mjs --rust-gl. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withSharedMemoryImport } from '../../cork/src/wasm/shared-import.js';
import { GL_COMMANDS } from '../src/layers/graphics/opengl/commands.js';
const root = fileURLToPath(new URL('../src/layers/graphics/opengl-core/live/', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'rust-gl-'));
const check = process.argv.includes('--check');
const compiler = '1.100.1';
const table = Object.keys(GL_COMMANDS.COMMANDS).map(name=>
    'const ' + name + ': u32 = ' + GL_COMMANDS.commandSlot(name) + ';').join('\n');
const source = readFileSync(join(root, 'renderer.rs'));
const digest = createHash('sha256').update(source).update(table)
    .update(readFileSync(import.meta.filename)).digest('hex');
try
{
    const path = join(root, 'renderer.wasm');
    const mark = join(root, 'renderer.json');
    if (!check)
    {
        if (execFileSync('rustc', ['-V']).toString().split(' ')[1] !== compiler)
        {
            throw new Error('need rustc ' + compiler);
        }
        writeFileSync(join(dir, 'renderer.rs'), source);
        writeFileSync(join(dir, 'slots.rs'), table);
        execFileSync('rustc', ['--edition=2021', '--crate-type=cdylib',
            '--target=wasm32-unknown-unknown', '-Copt-level=3', '-Cpanic=abort', '-Clto=fat',
            '-Ctarget-feature=+bulk-memory,+mutable-globals', '-Crelocation-model=pic',
            '-Clink-arg=--experimental-pic', '-Clink-arg=-shared', '-Clink-arg=--import-memory',
            '-Clink-arg=--allow-undefined', '-Cstrip=symbols', '-Dwarnings',
            '-o', 'live.wasm', 'renderer.rs'],
        { cwd: dir, stdio: 'inherit' });
        writeFileSync(path, withSharedMemoryImport(readFileSync(join(dir, 'live.wasm'))));
    }
    const bytes = readFileSync(path);
    const sha = createHash('sha256').update(bytes).digest('hex');
    const record = JSON.stringify({ compiler, digest, sha }, null, 2) + '\n';
    if (!check)
    {
        writeFileSync(mark, record);
    }
    else if (readFileSync(mark, 'utf8') !== record)
    {
        throw new Error('rebuild the OpenGL worker');
    }
    console.log(sha, bytes.length);
}
finally
{
    rmSync(dir, { recursive: true, force: true });
}
