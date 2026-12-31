/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Texels compressed on the GPU as a driver does it for a program that asks for an S3TC texture
 * and gives plain ones: a compute pass reads them where the upload wrote them and writes BC
 * blocks, which are copied into the texture. Nothing of it is made here but the pass.
 *
 * The algorithm is `encodeS3tc`'s (`media/internal/s3tc.js`), a block an invocation, in the same
 * whole numbers: `tools/gates/block-encoder-gate.mjs` holds the two to the same blocks.
 */

import { ENCODE_HEAD } from './textures.js';

/** What the head's words hold, in their order: places and pitches in words of four bytes;
 * `ALPHA`: how a block has it (`ALPHA_AS`). */
export const HEAD = Object.freeze({ TEXELS: 0, PITCH: 1, WIDTH: 2, HEIGHT: 3, COLUMNS: 4,
    ROWS: 5, OUT_PITCH: 6, ALPHA: 7 });
/** By the kind of its blocks. @type {Readonly<Record<string, number>>} */
export const ALPHA_AS = Object.freeze({ dxt1: 0, dxt5: 1, dxt3: 2 });
const GROUP = 8;
const LABEL = 'block-encoder';

export const BLOCK_ENCODER_WGSL = /* wgsl */ `
struct Head { texels: u32, pitch: u32, width: u32, height: u32, columns: u32, rows: u32,
    outPitch: u32, alpha: u32 }
@group(0) @binding(0) var<storage, read> source: array<u32>;
@group(0) @binding(1) var<uniform> head: Head;
@group(0) @binding(2) var<storage, read_write> blocks: array<u32>;

var<private> colour: array<vec3i, 16>;
var<private> alphas: array<i32, 16>;
var<private> matchedIndices: u32;
var<private> matchedError: i32;

fn lit(k: u32, punch: bool) -> bool { return !punch || alphas[k] >= 128; }

fn packed(c: vec3i) -> u32 {
    return (u32((c.x * 62 + 255) / 510) << 11u) | (u32((c.y * 126 + 255) / 510) << 5u)
        | u32((c.z * 62 + 255) / 510);
}

fn fields(end: u32) -> vec3i {
    return vec3i(i32((end >> 11u) & 31u), i32((end >> 5u) & 63u), i32(end & 31u));
}

fn matched(first: u32, second: u32, four: bool, punch: bool) {
    let most = vec3i(31, 63, 31);
    let v0 = fields(first);
    let v1 = fields(second);
    var entries = array<vec3i, 4>((v0 * 510 + most) / (2 * most), (v1 * 510 + most) / (2 * most),
        ((v0 + v1) * 255 + most) / (2 * most), ((v0 + 2 * v1) * 510 + 3 * most) / (6 * most));
    if (four) { entries[2] = ((2 * v0 + v1) * 510 + 3 * most) / (6 * most); }
    let count = select(3u, 4u, four);
    var indices = 0u;
    var error = 0;
    for (var k = 0u; k < 16u; k++) {
        if (!lit(k, punch)) { indices |= 3u << (k * 2u); continue; }
        var best = 0u;
        var least = 1 << 30u;
        for (var entry = 0u; entry < count; entry++) {
            let away = entries[entry] - colour[k];
            let distance = away.x * away.x + away.y * away.y + away.z * away.z;
            if (distance < least) { least = distance; best = entry; }
        }
        indices |= best << (k * 2u);
        error += least;
    }
    matchedIndices = indices;
    matchedError = error;
}

fn endsOf(punch: bool) -> vec2u {
    var n = 0;
    var mean = vec3i(0);
    for (var k = 0u; k < 16u; k++) { if (lit(k, punch)) { n++; mean += colour[k]; } }
    if (n == 0) { return vec2u(0u); }
    mean /= n;
    var own = vec3i(0);
    var rg = 0;
    var rb = 0;
    var gb = 0;
    for (var k = 0u; k < 16u; k++) {
        if (lit(k, punch)) {
            let d = colour[k] - mean;
            own += d * d;
            rg += d.x * d.y;
            rb += d.x * d.z;
            gb += d.y * d.z;
        }
    }
    let red = vec3i(own.x, rg, rb);
    let green = vec3i(rg, own.y, gb);
    let blue = vec3i(rb, gb, own.z);
    var axis = blue;
    if (own.x >= own.y && own.x >= own.z) { axis = red; } else if (own.y >= own.z) { axis = green; }
    for (var step = 0; step < 4; step++) {
        let size = abs(axis);
        axis /= max(size.x, max(size.y, size.z)) / 256 + 1;
        if (step == 3) { break; }
        axis = axis.x * red + axis.y * green + axis.z * blue;
    }
    var least = 1 << 30u;
    var most = -(1 << 30u);
    var low = 0u;
    var high = 0u;
    for (var k = 0u; k < 16u; k++) {
        if (lit(k, punch)) {
            let along = colour[k].x * axis.x + colour[k].y * axis.y + colour[k].z * axis.z;
            if (along < least) { least = along; low = k; }
            if (along > most) { most = along; high = k; }
        }
    }
    return vec2u(packed(colour[high]), packed(colour[low]));
}

fn refined(ends: vec2u, indices: u32) -> vec2u {
    var aa = 0;
    var ab = 0;
    var bb = 0;
    var first = vec3i(0);
    var second = vec3i(0);
    for (var k = 0u; k < 16u; k++) {
        let index = i32((indices >> (k * 2u)) & 3u);
        var a = 4 - index;
        if (index == 0) { a = 3; } else if (index == 1) { a = 0; }
        let b = 3 - a;
        aa += a * a;
        ab += a * b;
        bb += b * b;
        first += a * colour[k];
        second += b * colour[k];
    }
    let whole = aa * bb - ab * ab;
    if (whole == 0) { return ends; }
    let none = vec3i(0);
    let full = vec3i(255);
    return vec2u(packed(clamp((first * bb - second * ab) * 3 / whole, none, full)),
        packed(clamp((second * aa - first * ab) * 3 / whole, none, full)));
}

fn alphaBlock() -> vec2u {
    var most = 0;
    var least = 255;
    for (var k = 0u; k < 16u; k++) { most = max(most, alphas[k]); least = min(least, alphas[k]); }
    var levels: array<i32, 8>;
    levels[0] = most;
    levels[1] = least;
    for (var k = 1; k < 7; k++) { levels[k + 1] = (2 * ((7 - k) * most + k * least) + 7) / 14; }
    let steps = select(8u, 1u, most == least);
    var low = 0u;
    var high = 0u;
    for (var k = 0u; k < 16u; k++) {
        var best = 0u;
        for (var i = 1u; i < steps; i++) {
            if (abs(levels[i] - alphas[k]) < abs(levels[best] - alphas[k])) { best = i; }
        }
        if (k < 8u) { low |= best << (k * 3u); } else { high |= best << ((k - 8u) * 3u); }
    }
    return vec2u(u32(most) | (u32(least) << 8u) | (low << 16u), (low >> 16u) | (high << 8u));
}

// Sixteen of four bits each, to the nearest of their steps.
fn alphaBits() -> vec2u {
    var bits = vec2u(0u);
    for (var k = 0u; k < 16u; k++) {
        bits[k >> 3u] |= u32((alphas[k] * 30 + 255) / 510) << ((k & 7u) * 4u);
    }
    return bits;
}

@compute @workgroup_size(${GROUP}, ${GROUP})
fn encode(@builtin(global_invocation_id) block: vec3u) {
    if (block.x >= head.columns || block.y >= head.rows) { return; }
    let hasAlpha = head.alpha != 0u;
    var punch = false;
    for (var k = 0u; k < 16u; k++) {
        let x = min(head.width - 1u, block.x * 4u + (k & 3u));
        let y = min(head.height - 1u, block.y * 4u + (k >> 2u));
        let texel = vec4i(unpack4xU8(source[head.texels + y * head.pitch + x]));
        colour[k] = texel.xyz;
        alphas[k] = texel.w;
        punch = punch || (!hasAlpha && texel.w < 128);
    }
    var ends = endsOf(punch);
    if (select((ends.x < ends.y), (ends.x > ends.y), punch)) { ends = ends.yx; }
    let four = !punch && (hasAlpha || ends.x > ends.y);
    matched(ends.x, ends.y, four, punch);
    var indices = matchedIndices;
    let error = matchedError;
    if (four && error > 0) {
        var better = refined(ends, indices);
        if (better.x < better.y) { better = better.yx; }
        if (better.x != better.y) {
            matched(better.x, better.y, true, false);
            if (matchedError < error) { ends = better; indices = matchedIndices; }
        }
    }
    var at = block.y * head.outPitch + block.x * select(2u, 4u, hasAlpha);
    if (hasAlpha) {
        var alpha: vec2u;
        if (head.alpha == 2u) { alpha = alphaBits(); } else { alpha = alphaBlock(); }
        blocks[at] = alpha.x;
        blocks[at + 1u] = alpha.y;
        at += 2u;
    }
    blocks[at] = ends.x | (ends.y << 16u);
    blocks[at + 1u] = indices;
}
`;

/**
 * The passes of one device, its pipeline made at the first texture that asks for one.
 *
 * @param {any} device
 */
export function createBlockEncoder(device){
    /** @type {any} */
    let layout = null;
    /** @type {any} */
    let pipeline = null;
    /** The group of the buffers of the pass before: a load's thousands share a few. @type {any} */
    let group = null;
    /** @type {any} */
    let [from, into] = [null, null];
    const PASS = { label: LABEL };
    const offsets = [0];
    const make = ()=>{
        layout = device.createBindGroupLayout({ label: LABEL, entries: [
            { binding: 0, visibility: 4, buffer: { type: 'read-only-storage' } },
            { binding: 1, visibility: 4, buffer: { type: 'uniform', hasDynamicOffset: true,
                minBindingSize: 32 } },
            { binding: 2, visibility: 4, buffer: { type: 'storage' } }] });
        pipeline = device.createComputePipeline({ label: LABEL,
            layout: device.createPipelineLayout({ label: LABEL, bindGroupLayouts: [layout] }),
            compute: { module: device.createShaderModule({ label: LABEL,
                code: BLOCK_ENCODER_WGSL }), entryPoint: 'encode' } });
    };
    return {
        /**
         * What a pass is told of its texels, written before them.
         *
         * @param {import('./textures.js').Place} staging  the head's place in it, the
         *     texels `ENCODE_HEAD` after
         * @param {{ width: number, height: number, encode: string }} image
         * @param {number} columns @param {number} rows  of blocks
         * @param {number} pitch @param {number} outPitch  bytes a row of texels, and of blocks
         */
        head({ bytes, words, offset }, image, columns, rows, pitch, outPitch){
            const head = (bytes.byteOffset + offset) / 4;
            words[head + HEAD.TEXELS] = (offset + ENCODE_HEAD) / 4;
            words[head + HEAD.PITCH] = pitch / 4;
            words[head + HEAD.WIDTH] = image.width;
            words[head + HEAD.HEIGHT] = image.height;
            words[head + HEAD.COLUMNS] = columns;
            words[head + HEAD.ROWS] = rows;
            words[head + HEAD.OUT_PITCH] = outPitch / 4;
            words[head + HEAD.ALPHA] = ALPHA_AS[image.encode];
        },
        /**
         * @param {any} encoder  a command encoder with no pass open
         * @param {any} source @param {number} offset  the head's place, written and unmapped
         * @param {any} blocks  where they go, from its first byte
         * @param {number} columns @param {number} rows  how many of them
         */
        encode(encoder, source, offset, blocks, columns, rows){
            if (pipeline === null)
            {
                make();
            }
            if (group === null || from !== source || into !== blocks)
            {
                from = source;
                into = blocks;
                group = device.createBindGroup({ label: LABEL, layout, entries: [
                    { binding: 0, resource: { buffer: source } },
                    { binding: 1, resource: { buffer: source, offset: 0, size: 32 } },
                    { binding: 2, resource: { buffer: blocks } }] });
            }
            offsets[0] = offset;
            const pass = encoder.beginComputePass(PASS);
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, group, offsets);
            pass.dispatchWorkgroups(Math.ceil(columns / GROUP), Math.ceil(rows / GROUP));
            pass.end();
        },
        /** The buffers it was bound to go: nothing of them is kept. */
        forget(){
            group = from = into = null;
        },
    };
}
