/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** node modules/core/scripts/build-opengl-core.mjs [--check] */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withSharedMemoryImport } from '../../cork/src/wasm/shared-import.js';
import { GL_COMMANDS } from '../src/layers/graphics/opengl/commands.js';
import { GPU } from '../src/layers/graphics/opengl-core/commands.js';

const root = fileURLToPath(new URL('../src/layers/graphics/opengl-core/', import.meta.url));
const compiler = '1.100.1';
const names = ['glClear', 'glEnable', 'glDisable', 'glStencilFunc', 'glStencilOp',
    'glScissor', 'glDepthFunc', 'glDrawArrays', 'glActiveTextureARB', 'glBindTexture',
    'glBindBufferARB', 'glVertexPointer', 'glVertexAttribPointerARB'];
const slots = Object.fromEntries(names.map(name=>['GL_' + name.slice(2).toUpperCase(),
    GL_COMMANDS.commandSlot(name)]));
const table = Object.entries({ ...slots, ...GPU }).map(([name, value])=>
    'const ' + name + ': u32 = ' + value + ';').join('\n');
/** @param {Uint8Array} data */
const sha = data=>createHash('sha256').update(data).digest('hex');
const source = sha(Buffer.concat([readFileSync(import.meta.filename),
    readFileSync(join(root, 'lib.rs')), readFileSync(join(root, 'commands.js')),
    Buffer.from(table)]));
const check = process.argv.includes('--check');
const dir = mkdtempSync(join(tmpdir(), 'gl-compile-'));
const flags = ['-Ctarget-feature=+bulk-memory,+mutable-globals', '-Clink-arg=--import-memory',
    '-Cjump-tables=no', '-Clink-arg=-zstack-size=0', '-Cpanic=abort', '-Copt-level=3',
    '-Cstrip=symbols', '-Ccodegen-units=1', '--remap-path-prefix=' + dir + '=core'];
/** @param {boolean} wide */
function compile(wide){
    const target = wide ? 'wasm64-unknown-unknown' : 'wasm32-unknown-unknown';
    const out = wide ? join(dir, 'target', target, 'release', 'probe.wasm') : join(dir, 'out.wasm');
    if (wide)
    {
        writeFileSync(join(dir, 'Cargo.toml'), `[package]
name = "probe"
version = "0.0.0"
edition = "2021"
[lib]
path = "lib.rs"
crate-type = ["cdylib"]
[profile.release]
lto = true
panic = "abort"
`);
        execFileSync('cargo', ['rustc', '--quiet', '--release', '-Zbuild-std=core', '--target',
            target, '--', '-Dwarnings'], { cwd: dir, stdio: 'inherit', env: { ...process.env,
            RUSTC_BOOTSTRAP: '1', CARGO_TARGET_DIR: join(dir, 'target'),
            CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') } });
    }
    else
    {
        execFileSync('rustc', ['--edition=2021', '--crate-type=cdylib', '--target', target,
            ...flags, '-Clto=fat', '-Dwarnings', '-o', out, 'lib.rs'],
        { cwd: dir, stdio: 'inherit' });
    }
    return withSharedMemoryImport(readFileSync(out));
}

try
{
    if (!check)
    {
        if (execFileSync('rustc', ['-V']).toString().split(' ')[1] !== compiler)
        {
            throw new Error('need rustc ' + compiler);
        }
        writeFileSync(join(dir, 'lib.rs'), readFileSync(join(root, 'lib.rs')));
        writeFileSync(join(dir, 'codes.rs'), table);
    }
    const files = ['gl.wasm', 'gl64.wasm'];
    const bytes = files.map((name, i)=>check ? readFileSync(join(root, name)) : compile(i === 1));
    const digest = JSON.stringify({ compiler, source, wasm: bytes.map(sha) }, null, 2) + '\n';
    const path = join(root, 'built.json');
    if (check)
    {
        if (digest !== readFileSync(path, 'utf8'))
        {
            throw new Error('rebuild with node modules/core/scripts/build-opengl-core.mjs');
        }
    }
    else
    {
        files.forEach((name, i)=>writeFileSync(join(root, name), bytes[i]));
        writeFileSync(path, digest);
    }
    console.log('OpenGL probe', compiler, bytes.map(b=>b.byteLength), source);
}
finally
{
    rmSync(dir, { recursive: true, force: true });
}
