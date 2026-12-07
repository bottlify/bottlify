/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Builds the interpreter tier in wasm: `src/interp-wasm.c` compiled by clang
 * for wasm32 into `src/interp-wasm.bytes.js`, and again with LONG defined,
 * long mode's tier, into `src/interp-wasm64.bytes.js`, and with LONG and SPACE,
 * long mode's over a space past 4 GiB, into `src/interp-wasm-space.bytes.js`; and the 32-bit
 * tier and the space's again with MEMORY64 for `--target=wasm64`, over a memory64 past 4 GiB
 * (`interp-wasm-m64.bytes.js`, `interp-wasm-space-m64.bytes.js`): each module as base64
 * beside the SHA-256 of the source it came from. A node that validates memory64 behind a flag
 * (22) is given it: `node --experimental-wasm-memory64 ...`. The
 * generated files are committed, so a checkout runs without a C compiler;
 * `interp-wasm.test.js` fails when the source changed and this was not run
 * again.
 *
 *   node modules/cork/scripts/build-interp-wasm.mjs [--clang PATH | --docker]
 *
 * `--docker` compiles in `Dockerfile.clang`'s image (Debian's clang-19 and
 * lld-19), for a machine whose clang has no wasm32 target
 * or which has none: the source is copied into the container and the module
 * copied out, so nothing depends on a volume shared with the host.
 *
 * The module imports cork's memory and is position-independent: its data lies
 * at the `__memory_base` and its stack below the `__stack_pointer` it is
 * given, so every executor of a process runs an instance of its own over the
 * one memory, its statics and stack in its own state page
 * (`WASM_INTERPRETER_STATICS` bytes from 4096 past its state block). The build
 * fails if the data and the stack would not fit there.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WASM_INTERPRETER_STACK, WASM_INTERPRETER_STATICS } from '../src/interp-wasm.js';

const args = process.argv.slice(2);
const docker = args.includes('--docker');
const clang = args.includes('--clang') ? args[args.indexOf('--clang') + 1] : 'clang';
/** The compiler's image and where its Dockerfile is. */
const IMAGE = 'bottlify-clang:0.2';
const SCRIPTS = fileURLToPath(new URL('./', import.meta.url));

/**
 * Runs clang in the compiler's image over the source, copied in, and
 * copies the module out to `out`.
 *
 * @param {string[]} flags @param {string} out
 * @returns {string} the compiler's first line of `--version`
 */
function compileInDocker(flags, out){
    const built = spawnSync('docker', ['build', '-t', IMAGE, '-f',
        join(SCRIPTS, 'Dockerfile.clang'), SCRIPTS], { stdio: 'inherit' });
    if (built.status !== 0)
    {
        throw new Error('failed to build the builder image');
    }
    const name = `bottlify-interp-wasm-build-${process.pid}`;
    spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
    const created = spawnSync('docker', ['create', '--name', name, '--entrypoint', 'sh', IMAGE,
        '-c', ['mkdir -p /out &&', 'clang-19', ...flags, '-o /out/interp-wasm.wasm',
            '/src/interp-wasm.c'].join(' ')], { stdio: 'inherit' });
    if (created.status !== 0)
    {
        throw new Error('failed to create the build container');
    }
    try
    {
        const steps = [
            ['cp', fileURLToPath(new URL('../src/', import.meta.url)), `${name}:/src`],
            ['start', '-a', name],
            ['cp', `${name}:/out/interp-wasm.wasm`, out],
        ];
        for (const step of steps)
        {
            if (spawnSync('docker', step, { stdio: 'inherit' }).status !== 0)
            {
                throw new Error(`docker ${step[0]} failed`);
            }
        }
        if (!existsSync(out))
        {
            throw new Error('the container built nothing at /out/interp-wasm.wasm');
        }
        return spawnSync('docker', ['run', '--rm', '--entrypoint', 'clang-19', IMAGE, '--version'],
            { encoding: 'utf8' }).stdout.split('\n')[0].trim();
    }
    finally
    {
        spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
    }
}
/**
 * The memory-info subsection of a `dylink.0` section.
 *
 * @param {Uint8Array} section
 */
function dylinkMemory(section){
    let at = 0;
    const leb = ()=>{
        let value = 0;
        let shift = 0;
        let byte = 0x80;
        while (byte & 0x80)
        {
            byte = section[at++];
            value |= (byte & 0x7f) << shift;
            shift += 7;
        }
        return value >>> 0;
    };
    while (at < section.length)
    {
        const kind = section[at++];
        const size = leb();
        const end = at + size;
        if (kind === 1)
        {
            return { memorySize: leb(), memoryAlign: leb(), tableSize: leb(), tableAlign: leb() };
        }
        at = end;
    }
    return { memorySize: 0, memoryAlign: 0, tableSize: 0, tableAlign: 0 };
}

const source = new URL('../src/interp-wasm.c', import.meta.url);
/**
 * The builds of the source: 32-bit code's tier, long mode's with LONG defined, and
 * long mode's over a space past 4 GiB with SPACE too; the first and the last again for a
 * memory64 (MEMORY64, wasm64).
 *
 * @type {{ name: string, defines: string[], target: URL, what: string }[]}
 */
const BUILDS = [
    { name: 'interp-wasm', defines: [], target: new URL('../src/interp-wasm.bytes.js', import.meta.url),
        what: 'interp-wasm.c' },
    { name: 'interp-wasm64', defines: ['-DLONG'],
        target: new URL('../src/interp-wasm64.bytes.js', import.meta.url),
        what: 'interp-wasm.c with LONG defined' },
    { name: 'interp-wasm-space', defines: ['-DLONG', '-DSPACE'],
        target: new URL('../src/interp-wasm-space.bytes.js', import.meta.url),
        what: 'interp-wasm.c with LONG and SPACE defined' },
    { name: 'interp-wasm-m64', defines: ['--target=wasm64', '-DMEMORY64'],
        target: new URL('../src/interp-wasm-m64.bytes.js', import.meta.url),
        what: 'interp-wasm.c with MEMORY64 defined, for wasm64' },
    { name: 'interp-wasm-space-m64',
        defines: ['--target=wasm64', '-DLONG', '-DSPACE', '-DMEMORY64'],
        target: new URL('../src/interp-wasm-space-m64.bytes.js', import.meta.url),
        what: 'interp-wasm.c with LONG, SPACE and MEMORY64 defined, for wasm64' },
];

const dir = mkdtempSync(join(tmpdir(), 'interp-wasm-'));
try
{
    const flags = [
        // No contraction: a multiply and an add stay two roundings, as in JavaScript.
        '--target=wasm32', '-O2', '-nostdlib', '-ffreestanding', '-fno-builtin',
        '-ffp-contract=off',
        // memory.copy and memory.fill for a `rep movs`/`rep stos` done a page at once,
        // as translated code does them.
        '-mbulk-memory',
        '-Wall', '-Wextra', '-Werror', '-Wno-unused-parameter',
        // Position-independent: data and stack where each instance is told.
        '-fPIC', '-Wl,--experimental-pic', '-Wl,-shared',
        '-Wl,--no-entry', '-Wl,--import-memory',
    ];
    // Hashed with LF line ends, as the repository keeps it and the test reads it.
    const digest = createHash('sha256')
        .update(readFileSync(source, 'utf8').replaceAll('\r\n', '\n')).digest('hex');
    for (const { name, defines, target, what } of BUILDS)
    {
        const out = join(dir, `${name}.wasm`);
        const compiled = docker ? compileInDocker([...flags, ...defines], out) : null;
        if (!docker)
        {
            execFileSync(clang, [...flags, ...defines, '-o', out, fileURLToPath(source)],
                { stdio: 'inherit' });
        }
        const linked = readFileSync(out);
        const bytes = Buffer.from(linked);
        const module = new WebAssembly.Module(bytes);
        // The dylink section's memory info: the data's size and alignment, then the table's.
        const [dylink] = WebAssembly.Module.customSections(module, 'dylink.0');
        const info = dylinkMemory(new Uint8Array(dylink));
        if (info.tableSize !== 0)
        {
            throw new Error(`${name}: the module wants a function table; the loader gives none`);
        }
        const end = info.memorySize + WASM_INTERPRETER_STACK;
        if (end > WASM_INTERPRETER_STATICS || info.memoryAlign > 4)
        {
            throw new Error(`${name}: data (${info.memorySize}, aligned to 2^${info.memoryAlign})`
                + ` and a stack of ${WASM_INTERPRETER_STACK} need ${end} of the`
                + ` ${WASM_INTERPRETER_STATICS} bytes an executor keeps`);
        }
        const compiler = compiled
            ?? execFileSync(clang, ['--version']).toString().split('\n')[0].trim();
        const base64 = bytes.toString('base64');
        /** @type {string[]} */
        const lines = [];
        for (let at = 0; at < base64.length; at += 88)
        {
            lines.push(`    '${base64.slice(at, at + 88)}',`);
        }
        writeFileSync(target, [
            '/*',
            ' * Copyright © 2026 Bottlify Project',
            ' * Licensed under the Mozilla Public License, version 2.0',
            ' * See LICENSE for details',
            ' */',
            '',
            `// Generated by scripts/build-interp-wasm.mjs from ${what}: run it again after`,
            '// changing the source, never edit this file.',
            '',
            '/** The SHA-256 of the interp-wasm.c this module was built from. */',
            `export const SOURCE_SHA256 = '${digest}';`,
            '',
            '/** The compiler that built it. */',
            `export const COMPILER = '${compiler.replace(/'/g, '')}';`,
            '',
            '/** The module, base64. */',
            'export const MODULE_BASE64 = [',
            ...lines,
            "].join('');",
            '',
        ].join('\n'));
        console.log(`${name}: ${bytes.length} bytes, data and stack take ${end}, ${compiler}`);
    }
}
finally
{
    rmSync(dir, { recursive: true, force: true });
}
