/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Builds the engine's small modules in Rust, each one `lib.rs`, for a memory of 32-bit addresses
 * and one of 64-bit ones, into a module of their bytes beside it, with the SHA-256 of the source:
 * a test of each fails when the source changed and this was not run again. None has statics or a
 * stack in memory, which nobody would place: a build that needs either is refused.
 *
 *   node modules/core/scripts/build-rust-bytes.mjs [--changed]
 *
 * `--changed` builds only what is not of its source already, and asks for no compiler with none.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toBase64 } from '../src/system/base64.js';
import { withSharedMemoryImport } from '../../cork/src/wasm/shared-import.js';
import { sectionsOf } from '../../cork/src/runtime/module-bytes.js';
import { isMain } from '../../../tools/lib/common.mjs';
import { cellarFile, cellarNumbers } from '../../../tools/lib/cellar-numbers.mjs';
import { narrowModule, rustCompiler, wideModule } from '../../../tools/lib/rust-wasm.mjs';
import { sourcesOfRoot } from '../../../tools/lib/wasm-atomics.mjs';

const SRC = new URL('../src/', import.meta.url);
/** The modules: the source and the bytes, from `src`, and what the two arrays are called. */
export const PARTS = Object.freeze({
    // Keep word offsets distinct and the calls' table out of shared memory.
    bindings: { source: 'layers/graphics/d3d10/bindings-rust/lib.rs',
        target: 'layers/graphics/d3d10/bindings-rust/bindings.bytes.js', name: 'BINDINGS',
        own: ['-Zmerge-functions=disabled', '-Cjump-tables=no'] },
    clock: { source: 'layers/kernel/internal/clock-rust/lib.rs',
        target: 'layers/kernel/internal/clock.bytes.js', name: 'CLOCK' },
    blocks: { source: 'layers/graphics/d3d10/blocks-rust/lib.rs',
        target: 'layers/graphics/d3d10/blocks-rust/blocks.bytes.js', name: 'BLOCKS' },
    tessellator: { source: 'layers/graphics/d3d10/tessellator-rust/lib.rs',
        target: 'layers/graphics/d3d10/tessellator-rust/tessellator.bytes.js', name: 'TESSELLATOR' },
    // Keep resolvable and gpu_filter distinct and format tables out of shared memory.
    resources: { source: 'layers/graphics/d3d10/resources-rust/lib.rs',
        target: 'layers/graphics/d3d10/resources-rust/resources.bytes.js', name: 'RESOURCES',
        own: ['-Zmerge-functions=disabled', '-Cjump-tables=no'] },
    // A pass selector must not leave a lookup table in shared memory.
    passes: { source: 'layers/graphics/d3d10/passes-rust/lib.rs',
        target: 'layers/graphics/d3d10/passes-rust/passes.bytes.js', name: 'PASSES',
        asks: 'tessellate', own: ['-Cjump-tables=no'] },
    // Pin and release resources through their owner's reference export.
    device10: { source: 'layers/graphics/d3d10/device-rust/lib.rs',
        target: 'layers/graphics/d3d10/device-rust/device.bytes.js', name: 'DEVICE10', asks: 'reference',
        own: ['-Cjump-tables=no'] },
    // Keep format selectors and aliased exports out of shared memory and tables.
    images: { source: 'layers/win32/images-rust/lib.rs',
        target: 'layers/win32/images-rust/images.bytes.js', name: 'IMAGES',
        own: ['-Zmerge-functions=disabled', '-Cjump-tables=no'] },
    effect10: { source: 'layers/graphics/d3d10/effects-rust/lib.rs',
        target: 'layers/graphics/d3d10/effects-rust/effect.bytes.js', name: 'EFFECT10' },
    // Keep listener and voice field offsets distinct without a table.
    spatial: { source: 'layers/audio/dsound/spatial-rust/lib.rs',
        target: 'layers/audio/dsound/spatial-rust/spatial.bytes.js', name: 'SPATIAL',
        own: ['-Zmerge-functions=disabled', '-Cjump-tables=no'] },
    // Keep effect constants in code and identical field offsets separate.
    effects: { source: 'layers/audio/dsound/effects-rust/lib.rs',
        target: 'layers/audio/dsound/effects-rust/effects.bytes.js', name: 'EFFECTS',
        own: ['-Zmerge-functions=disabled', '-Cjump-tables=no'] },
    // Keep player flags and event type numbers separate and in code.
    player: { source: 'layers/audio/dmusic/player-rust/lib.rs',
        target: 'layers/audio/dmusic/player-rust/player.bytes.js', name: 'PLAYER',
        own: ['-Zmerge-functions=disabled', '-Cjump-tables=no'] },
    // Keep stage field offsets distinct and selectors out of static data.
    glStages: { source: 'layers/graphics/opengl-core/shader-language/stages-rust/lib.rs',
        target: 'layers/graphics/opengl-core/shader-language/stages-rust/stages.bytes.js', name: 'GL_STAGES',
        own: ['-Zmerge-functions=disabled', '-Cjump-tables=no'] },
    effect9: { source: 'layers/win32/d3dx9/effect-rust/lib.rs',
        target: 'layers/win32/d3dx9/effect-rust/effect.bytes.js', name: 'EFFECT9' },
    // Keep the channels' kinds and the dither's rows in code.
    levels: { source: 'layers/win32/d3dx9/levels-rust/lib.rs',
        target: 'layers/win32/d3dx9/levels-rust/levels.bytes.js', name: 'LEVELS',
        own: ['-Cjump-tables=no'] },
    messages: { source: 'layers/win32/user32/queue-rust/lib.rs',
        target: 'layers/win32/user32/queue-rust/messages.bytes.js', name: 'MESSAGES' },
    // Keep compiler selectors in code and identical field offsets distinct.
    hlsl: { source: 'layers/win32/d3dx9/hlsl-rust/lib.rs',
        target: 'layers/win32/d3dx9/hlsl-rust/hlsl.bytes.js', name: 'HLSL',
        own: ['-Zmerge-functions=disabled', '-Cjump-tables=no'] },
    heap: { source: 'layers/win32/kernel32/heap-rust/lib.rs',
        target: 'layers/win32/kernel32/heap-kernel.bytes.js', name: 'HEAP' },
    // Keep identical GL exports separate and switch tables out of shared memory.
    glContext: { source: 'layers/graphics/opengl/context-rust/lib.rs',
        target: 'layers/graphics/opengl/context-rust/context.bytes.js', name: 'GL_CONTEXT',
        own: ['-Zmerge-functions=disabled', '-Cjump-tables=no'] },
    jpegWriter: { source: 'layers/win32/windowscodecs/jpeg-rust/lib.rs',
        target: 'layers/win32/windowscodecs/jpeg-rust/jpeg.bytes.js', name: 'JPEG_WRITER' },
    lzwWriter: { source: 'layers/win32/windowscodecs/lzw-rust/lib.rs',
        target: 'layers/win32/windowscodecs/lzw-rust/lzw.bytes.js', name: 'LZW_WRITER' },
    pngWriter: { source: 'layers/win32/windowscodecs/png-rust/lib.rs',
        target: 'layers/win32/windowscodecs/png-rust/png.bytes.js', name: 'PNG_WRITER',
        own: ['-C', 'target-feature=+simd128'] },
    inflate: { source: 'system/inflate-rust/lib.rs', target: 'system/inflate.bytes.js',
        name: 'INFLATE' },
    layer3: { source: 'layers/audio/asi/layer3-rust/lib.rs',
        target: 'layers/audio/asi/layer3.bytes.js', name: 'LAYER3',
        own: ['-C', 'target-feature=+simd128'] },
    looks: { source: 'layers/audio/dsound/looks-rust/lib.rs',
        target: 'layers/audio/dsound/looks.bytes.js', name: 'LOOKS',
        own: ['-C', 'target-feature=+atomics'] },
    // Keep the D3D8 adapter table out of shared memory.
    d3dDevice: { source: 'layers/graphics/d3d-device-rust/lib.rs',
        target: 'layers/graphics/d3d-device-rust/device.bytes.js', name: 'D3D_DEVICE',
        own: ['-Cjump-tables=no', '-C', 'target-feature=+atomics'] },
    mix: { source: 'layers/audio/output/mix-rust/lib.rs',
        target: 'layers/audio/output/mix.bytes.js', name: 'MIX' },
    // The same, which calls a test before every word it shares with the engine.
    'mix-gate': { source: 'layers/audio/output/mix-rust/lib.rs',
        target: 'layers/audio/output/mix-gate.bytes.fixture.js', name: 'MIX_GATE',
        own: ['--cfg', 'gate'], asks: 'between' },
    // Keep equal offsets distinct and volume selectors out of shared memory.
    files: { source: 'layers/filesystem/files-rust/lib.rs',
        target: 'layers/filesystem/files-rust/files.bytes.js', name: 'FILES',
        own: ['-Zmerge-functions=disabled', '-Cjump-tables=no'] },
    sched: { source: 'layers/kernel/internal/sched-rust/lib.rs',
        target: 'layers/kernel/internal/sched-kernel.bytes.js', name: 'SCHED',
        own: ['-C', 'target-feature=+atomics'] },
    tsc: { source: 'layers/cpu/internal/tsc-rust/lib.rs',
        target: 'layers/cpu/internal/tsc.bytes.js', name: 'TSC',
        own: ['-C', 'target-feature=+atomics'] },
    walk: { source: 'layers/graphics/remote/walk-rust/lib.rs',
        target: 'layers/graphics/remote/walk.bytes.js', name: 'WALK' },
    words: { source: 'layers/cpu/internal/words-rust/lib.rs',
        target: 'layers/cpu/internal/words.bytes.js', name: 'WORDS',
        own: ['-C', 'target-feature=+atomics'] },
    spans: { source: 'system/byte-spans-rust/lib.rs', target: 'system/byte-spans.bytes.js',
        name: 'SPANS' },
    writeClock: { source: 'layers/cpu/internal/write-clock-rust/lib.rs',
        target: 'layers/cpu/internal/write-clock.bytes.js', name: 'WRITE_CLOCK' },
    // Keep word offsets distinct and the palette lookup out of shared memory.
    raster: { source: 'layers/graphics/gdi/raster-rust/lib.rs',
        target: 'layers/graphics/gdi/raster-rust/raster.bytes.js', name: 'RASTER',
        own: ['-Zmerge-functions=disabled', '-Cjump-tables=no'] },
});
/**
 * `own`: what the compiler is told of it beside; `asks`: the function it imports beside.
 *
 * @typedef {{ source: string, target: string, name: string, own?: string[], asks?: string }} Part
 */

/** What such a module imports with neither: the last two are zeros nothing reads. */
const IMPORTS = 'memory,__memory_base,__table_base';
/** The section statics are in. */
const DATA = 11;

const read = (/** @type {string} */ path)=>(existsSync(path) ? readFileSync(path, 'utf8') : null);

/** The SHA-256 of a part's source, the files its root names with it. @param {Part} part */
export const sourceDigest = ({ source })=>createHash('sha256').update(
    sourcesOfRoot(fileURLToPath(new URL(source, SRC)), read).map(read).join('')).digest('hex');

/** Made ready for a shared memory. @param {Uint8Array} bytes @param {Part} part */
function shared(bytes, { source, asks }){
    // Position-independent, it would import where its stack and its statics are.
    const asked = WebAssembly.Module.imports(new WebAssembly.Module(
        /** @type {BufferSource} */ (bytes)))
        .filter(({ name })=>name !== asks).map(({ name })=>name).join();
    if (asked !== IMPORTS || sectionsOf(bytes).some(({ id })=>id === DATA))
    {
        throw new Error(`build-rust-bytes: ${source} has a stack or statics, which have no place:`
            + ` it asks for ${asked}`);
    }
    return withSharedMemoryImport(bytes);
}

/** A module of more bytes than this is kept as text: in the list of a large one each byte is a
 * number for who parses it, and all of them took the checks gigabytes. A small one stays a list,
 * which a worklet, having no `atob`, can take. */
const LISTED_MOST = 32768;
const ROW = 92;

/** A module by its name: an array of its bytes, sixteen a line, or its base64.
 * @param {string} name @param {Uint8Array} bytes */
export const rows = (name, bytes)=>(bytes.length <= LISTED_MOST
    ? ['', `export const ${name} = new Uint8Array([`,
        ...Array.from({ length: Math.ceil(bytes.length / 16) }, (_, line)=>
            `    ${bytes.subarray(line * 16, line * 16 + 16).join(', ')},`), ']);']
    : ['', `export const ${name} = fromBase64([`,
        ...(toBase64(bytes).match(new RegExp(`.{1,${ROW}}`, 'g')) ?? [])
            .map(row=>`    '${row}',`), "].join(''));"]);

/** The file of a part, of its two builds. @param {Part} part @param {string} digest
 * @param {Uint8Array} narrow @param {Uint8Array} wide */
export function fileOf(part, digest, narrow, wide){
    const up = '../'.repeat(part.target.split('/').length - 1) || './';
    return [`// Generated by scripts/build-rust-bytes.mjs from ${part.source}.`, '',
        ...Math.max(narrow.length, wide.length) > LISTED_MOST
            ? [`import { fromBase64 } from '${up}system/base64.js';`, ''] : [],
        '/** The SHA-256 of the source these modules were built from. */',
        `export const SOURCE_SHA256 = '${digest}';`,
        ...rows(`${part.name}_32`, narrow), ...rows(`${part.name}_64`, wide), ''].join('\n');
}

/** The text of a part's bytes. @param {Part} part */
export function buildPart(part){
    const { problems } = cellarNumbers(readFileSync(new URL(part.source, SRC), 'utf8'),
        cellarFile);
    if (problems.length > 0)
    {
        throw new Error(`build-rust-bytes: ${part.source}: ${problems.join('; ')}`);
    }
    rustCompiler('build-rust-bytes');
    const dir = mkdtempSync(join(tmpdir(), 'rust-bytes-'));
    try
    {
        const [narrow, wide] = [narrowModule, wideModule].map(make=>
            shared(make(dir, fileURLToPath(new URL(part.source, SRC)), part.own), part));
        return fileOf(part, sourceDigest(part), narrow, wide);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

/** Whether the bytes are of the source as it is. @param {Part} part */
const isBuilt = part=>existsSync(new URL(part.target, SRC))
    && readFileSync(new URL(part.target, SRC), 'utf8')
        .includes(`SOURCE_SHA256 = '${sourceDigest(part)}'`);

if (isMain(import.meta.url))
{
    const made = Object.values(PARTS).filter(part=>
        !(process.argv.includes('--changed') && isBuilt(part)));
    made.forEach(part=>writeFileSync(new URL(part.target, SRC), buildPart(part)));
    // What makes the files after a merge takes a silent one for one that failed.
    console.log(`rust bytes: ${made.length === 0 ? 'up to date'
        : `made ${made.map(({ target })=>target).join(', ')}`}`);
}
