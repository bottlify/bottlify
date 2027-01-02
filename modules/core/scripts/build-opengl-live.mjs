/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Build the independent graphics worker used by game.mjs --rust-gl. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownLibrary } from '../../../tools/lib/rust-wasm.mjs';
import { withSharedMemoryImport } from '../../cork/src/wasm/shared-import.js';
import { SIZED_FORMATS, componentTypeOf,
    sizedFormatOf } from '../src/layers/graphics/opengl/formats.js';
import { GL } from '../src/layers/graphics/opengl/constants.js';
import { computeAnswers } from '../src/layers/graphics/opengl/context-compute.js';
import { NOT_SAVED } from '../src/layers/graphics/opengl/attributes.js';
import { DEFAULT_STATE } from '../src/layers/graphics/opengl/state.js';
import { baseFormatOf } from '../src/layers/graphics/opengl/texture.js';
import { UNSIZED_FORMATS, copyFormatOf } from '../src/layers/graphics/opengl/texture-copy.js';
import { FORMATS, NAMED, storedAs, texelRows } from './opengl-live-formats.mjs';
import { uncompressedTwin } from '../src/layers/graphics/opengl/texture-levels.js';
import { GL_COMMANDS } from '../src/layers/graphics/opengl/commands.js';
import { stampOf } from '../src/layers/graphics/internal/command-table.js';
import { stamped } from './stamped.mjs';
import { FAR } from '../src/layers/graphics/opengl-core/live/far.mjs';
import { INDEXED_BUFFER_TARGETS } from '../src/layers/graphics/opengl/context-uniform-buffers.js';
const root = fileURLToPath(new URL('../src/layers/graphics/opengl-core/live/', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'rust-gl-'));
const check = process.argv.includes('--check');
const compiler = '1.100.1';
// Compile the same format descriptors as the reference. The live renderer
// never calls JS for level queries. Unsized/legacy formats follow GL 1.x.
const formats = [...SIZED_FORMATS.keys()].filter(key=>sizedFormatOf(key))
    .sort((a, b)=>a-b).map(key=>{
        const format = uncompressedTwin(sizedFormatOf(key));
        return [key, ...format.bits, format.depth, format.stencil, format.shared,
            componentTypeOf(format, 'colour'), componentTypeOf(format, 'depth')];
    });
const legacy = [...new Set([1, 2, 3, 4, ...Object.values(GL)])]
    .filter(key=>baseFormatOf(key) !== null).sort((a, b)=>a-b);
const storage = [...new Set([...legacy, ...SIZED_FORMATS.keys()])]
    .filter(key=>!UNSIZED_FORMATS.has(key)).sort((a, b)=>a-b);
// Keep glCopyImageSubData view classes in sync with the JS renderer.
const classes = new Map();
const copyFormats = storage.map(key=>{
    const { compressed, viewClass } = copyFormatOf(key);
    if (viewClass !== null && !classes.has(viewClass))
    {
        classes.set(viewClass, classes.size+1);
    }
    return [key, classes.get(viewClass) ?? 0, Number(compressed)];
});
// Some sized formats use the legacy storage path but are still queryable.
const queryFormats = [...SIZED_FORMATS.keys()].sort((a, b)=>a-b);
// What nothing a program calls changes, by its query: how many numbers, and they.
const limits = [...DEFAULT_STATE.filter(({ query, dependsOn })=>NOT_SAVED.has(query) && !dependsOn),
    { query: GL.INDEX_CLEAR_VALUE, value: [0] },
    ...computeAnswers().map(([query, value])=>({ query, value: [value] }))]
    .sort((a, b)=>a.query - b.query).map(({ query, value })=>
        [query, value.length, ...value, ...new Array(4 - value.length).fill(0)]);
const table = 'const STORAGE_FORMATS: &[u32] = &' + JSON.stringify(storage) + ';\n'
    + 'const LIMITS: &[[i32; 6]] = &' + JSON.stringify(limits) + ';\n'
    + 'const QUERY_FORMATS: &[u16] = &' + JSON.stringify(queryFormats) + ';\n'
    + 'const COPY_FORMATS: &[[u16; 3]] = &' + JSON.stringify(copyFormats) + ';\n'
    + 'const SIZED_LEVELS: &[[u16; 10]] = &' + JSON.stringify(formats) + ';\n'
    + 'const NAMED: &[u32] = &' + JSON.stringify(NAMED) + ';\n'
    + 'const KEPT: &[u8] = &' + JSON.stringify(formats.map(([key])=>
    storedAs(uncompressedTwin(sizedFormatOf(key))))) + ';\n'
    + 'const TEXELS: &[[u8; 5]] = &' + JSON.stringify(texelRows(
    [...SIZED_FORMATS.keys()].map(sizedFormatOf).filter(one=>one && !one.compressed))) + ';\n'
    + [['BLOCK_ARRAYS', 'bc4-r-unorm'], ['CURVED', 'rgba8unorm-srgb'], ['HALVES', 'rgba16float'],
        ['PACKED', 'rg11b10ufloat']].map(([name, gpu])=>
        `const ${name}: u32 = ${FORMATS.indexOf(gpu)};\n`).join('')
    + 'const LEGACY_LEVELS: &[u32] = &' + JSON.stringify(legacy) + ';\n'
    + `const FAR: usize = ${FAR};\n`
    + Object.keys(GL_COMMANDS.COMMANDS).map(name=>
        'const ' + name + ': u32 = ' + GL_COMMANDS.commandSlot(name) + ';').join('\n');
// Pack each target's points into one per-context array, in JS query order.
let points = 0;
const targets = Array.from(INDEXED_BUFFER_TARGETS, ([target, row])=>{
    const first = points;
    points += row.points;
    return `IndexedTarget { target: ${target}, first: ${first}, count: ${row.points},
        queries: [${row.binding}, ${row.start}, ${row.size}], limit: ${row.limit},
        alignment: ${row.alignment}, alignment_query: ${row.alignmentQuery ?? 0},
        size_alignment: ${row.sizeAlignment ?? 1} }`;
});
const indexed = `pub(super) const INDEXED_POINTS: usize = ${points};
    const INDEXED: [IndexedTarget; ${targets.length}] = [${targets.join(',')}];`;
const source = readFileSync(join(root, 'renderer.rs'));
const encoder = readFileSync(join(root, 'encoder.rs'));
const server = readFileSync(join(root, 'server.rs'));
const shader = readFileSync(join(root, 'shader.rs'));
const clearBuffer = readFileSync(join(root, 'clear_buffer.rs'));
const paged = readFileSync(join(root, 'paged.rs'));
const env = readFileSync(join(root, 'environment.rs'));
const lighting = readFileSync(join(root, 'lighting.rs'));
const generation = readFileSync(join(root, 'generation.rs'));
const fog = readFileSync(join(root, 'fog.rs'));
const pixels = readFileSync(join(root, 'pixels.rs'));
const mapped = readFileSync(join(root, 'mapped.rs'));
const away = readFileSync(join(root, 'away.rs'));
const buffer = readFileSync(join(root, 'buffer.rs'));
const instances = readFileSync(join(root, 'instances.rs'));
const ringWords = readFileSync(join(root, 'ring_words.rs'));
const keptRanges = readFileSync(join(root, 'kept_ranges.rs'));
const listed = readFileSync(join(root, 'listed.rs'));
const vao = readFileSync(join(root, 'vao.rs'));
const client = readFileSync(join(root, 'client.rs'));
const immediate = readFileSync(join(root, 'immediate.rs'));
const matrices = readFileSync(join(root, 'matrix.rs'));
const queries = readFileSync(join(root, 'read_state.rs'));
const raster = readFileSync(join(root, 'raster.rs'));
const reads = readFileSync(join(root, 'reads.rs'));
const polygon = readFileSync(join(root, 'polygon.rs'));
const framebuffer = readFileSync(join(root, 'framebuffer.rs'));
const debug = readFileSync(join(root, 'debug.rs'));
const sync = readFileSync(join(root, 'sync.rs'));
const objects = readFileSync(join(root, 'queries.rs'));
const sampler = readFileSync(join(root, 'sampler.rs'));
const texture = readFileSync(join(root, 'texture.rs'));
const assembly = readFileSync(join(root, 'assembly.rs'));
const texels = readFileSync(join(root, 'texels.rs'));
/** The language of shaders, a folder of its own beside the renderer. */
const LANGUAGE = 'shader-language';
const beside = join(root, '..', LANGUAGE);
const glsl = [...['heap.rs', 'named.rs', 'named_text.rs', 'pipelines.rs', 'assembly_text.rs',
    'assembly_wgsl.rs', 'glsl.rs',
    'glsl_reflection.rs', 'glsl_uniforms.rs',
    'glsl_wgsl.rs', 'glsl_compute.rs', 'glsl_kept.rs', 'glsl_capture.rs',
    'glsl_geometry.rs', 'glsl_tessellation.rs', 'glsl_keep.rs']
    .map(name=>[name, readFileSync(join(root, name))]),
...['passes.rs', 'tessellator.rs', 'tessellator.wgsl', 'tessellatorSums.wgsl'].map(name=>
    [`shader-core/${name}`, readFileSync(join(root, '../../shader-core', name))]),
...(existsSync(beside) ? readdirSync(beside, { recursive: true }) : []).map(String)
    .filter(name=>name.endsWith('.rs') && name !== 'gate.rs').sort()
    .map(name=>[join(LANGUAGE, name), readFileSync(join(beside, name))])];
const digest =
    createHash('sha256').update(buffer).update(instances).update(ringWords).update(keptRanges)
        .update(listed).update(vao)
        .update(client).update(matrices)
        .update(generation).update(lighting).update(paged).update(env).update(fog)
        .update(clearBuffer).update(pixels).update(mapped).update(away)
        .update(queries).update(raster).update(reads)
        .update(polygon).update(framebuffer).update(sampler).update(sync).update(debug).update(
            objects)
        .update(texture).update(texels).update(assembly)
        .update(immediate).update(encoder).update(server)
        .update(Buffer.concat(glsl.map(([, text])=>/** @type {Buffer} */ (text))))
        .update(shader).update(source).update(table).update(indexed)
        .update(readFileSync(import.meta.filename)).digest('hex');
try
{
    const path = join(root, 'renderer.wasm');
    const mark = join(root, 'renderer.json');
    if (!check)
    {
        const version = join(dir, 'version');
        const fd = openSync(version, 'w');
        try
        {
            execFileSync('rustc', ['-V'], { stdio: ['inherit', fd, 'inherit'] });
        }
        finally
        {
            closeSync(fd);
        }
        if (readFileSync(version, 'utf8').split(' ')[1] !== compiler)
        {
            throw new Error('need rustc ' + compiler);
        }
        writeFileSync(join(dir, 'renderer.rs'), source);
        writeFileSync(join(dir, 'shader.rs'), shader);
        writeFileSync(join(dir, 'encoder.rs'), encoder);
        writeFileSync(join(dir, 'server.rs'), server);
        writeFileSync(join(dir, 'clear_buffer.rs'), clearBuffer);
        writeFileSync(join(dir, 'paged.rs'), paged);
        writeFileSync(join(dir, 'environment.rs'), env);
        writeFileSync(join(dir, 'lighting.rs'), lighting);
        writeFileSync(join(dir, 'generation.rs'), generation);
        writeFileSync(join(dir, 'fog.rs'), fog);
        writeFileSync(join(dir, 'pixels.rs'), pixels);
        writeFileSync(join(dir, 'mapped.rs'), mapped);
        writeFileSync(join(dir, 'away.rs'), away);
        writeFileSync(join(dir, 'buffer.rs'), buffer);
        writeFileSync(join(dir, 'instances.rs'), instances);
        writeFileSync(join(dir, 'ring_words.rs'), ringWords);
        writeFileSync(join(dir, 'kept_ranges.rs'), keptRanges);
        writeFileSync(join(dir, 'listed.rs'), listed);
        writeFileSync(join(dir, 'vao.rs'), vao);
        writeFileSync(join(dir, 'client.rs'), client);
        writeFileSync(join(dir, 'immediate.rs'), immediate);
        writeFileSync(join(dir, 'matrix.rs'), matrices);
        writeFileSync(join(dir, 'read_state.rs'), queries);
        writeFileSync(join(dir, 'raster.rs'), raster);
        writeFileSync(join(dir, 'reads.rs'), reads);
        writeFileSync(join(dir, 'polygon.rs'), polygon);
        writeFileSync(join(dir, 'framebuffer.rs'), framebuffer);
        writeFileSync(join(dir, 'sync.rs'), sync);
        writeFileSync(join(dir, 'debug.rs'), debug);
        writeFileSync(join(dir, 'queries.rs'), objects);
        writeFileSync(join(dir, 'sampler.rs'), sampler);
        writeFileSync(join(dir, 'texture.rs'), texture);
        writeFileSync(join(dir, 'assembly.rs'), assembly);
        writeFileSync(join(dir, 'texels.rs'), texels);
        for (const [file, contents] of glsl)
        {
            mkdirSync(dirname(join(dir, String(file))), { recursive: true });
            writeFileSync(join(dir, String(file)), contents);
        }
        writeFileSync(join(dir, 'slots.rs'), table);
        writeFileSync(join(dir, 'indexed.rs'), indexed);
        const flags = ['--edition=2021', '--target=wasm32-unknown-unknown', '-Cpanic=abort',
            '-Ctarget-feature=+bulk-memory,+mutable-globals', '-Crelocation-model=pic',
            '-Dwarnings', ownLibrary().named];
        // The language is made for its size: a shader is compiled once, a draw made each frame.
        execFileSync('rustc', [...flags, '--crate-type=rlib', '--crate-name=shader_language',
            '-Copt-level=z', join(LANGUAGE, 'lib.rs')], { cwd: dir, stdio: 'inherit' });
        execFileSync('rustc', [...flags, '--crate-type=cdylib', '-Copt-level=3', '-Clto=fat',
            '--extern', 'shader_language=libshader_language.rlib',
            '-Clink-arg=--experimental-pic', '-Clink-arg=-shared', '-Clink-arg=--import-memory',
            '-Clink-arg=--allow-undefined', '-Cstrip=symbols',
            '-o', 'live.wasm', 'renderer.rs'],
        { cwd: dir, stdio: 'inherit' });
        writeFileSync(path, stamped(withSharedMemoryImport(readFileSync(join(dir, 'live.wasm'))),
            stampOf(GL_COMMANDS)));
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
