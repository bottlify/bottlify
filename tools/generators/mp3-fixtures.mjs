#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Rewrites the reference answers the layer III decoder is held to
 * (`modules/core/src/layers/audio/asi/layer3.fixture.json.gz`): a reference
 * decoder's samples for the seeded random streams of `layer3-frames.fixture.js`
 * and for encoded streams in `asi/fixtures/` when there are any.
 *
 * The reference is minimp3 built to wasm, which the tree carried until the
 * decoder replaced it: check its two files out of commit 0d17a1352
 * (`modules/core/src/layers/audio/asi/minimp3.js`, `minimp3.wasm.js`) into a
 * directory and name the first with `--reference`.
 *
 * Random content breaks rules an encoder keeps, and where it does the two
 * decoders may part: minimp3 keeps a count1 quadruple whose sign bits run
 * past part2_3_length, which the standard's reading drops. So each
 * configuration takes the first of its seeds whose stream both decode alike
 * (within the bound), and the seeds passed over are counted: the fixture
 * holds what both agree on, so a change that breaks it is ours.
 *
 * Encoded streams (`asi/fixtures/*.mp3`, none yet) are made with an MP3
 * encoder from a synthetic signal, and each is taken whole.
 *
 * Usage: node tools/generators/mp3-fixtures.mjs --reference <dir>/minimp3.js
 */

import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ASI = path.join(ROOT, 'modules/core/src/layers/audio/asi');
const OUT = path.join(ASI, 'layer3.fixture.json.gz');
const ENCODED = path.join(ASI, 'fixtures');
/** Every this many samples is kept: enough that a wrong band or window shows. */
const STRIDE = 61;
/** Frames in each random stream: the first, and two that reach back into it. */
const STREAM_FRAMES = 3;
/** The bound in 16-bit steps, `layer3.test.js`'s. */
const BOUND = 4;
/** Seeds tried for each configuration. */
const TRIES = 60;

const at = process.argv.indexOf('--reference');
if (at < 0 || !process.argv[at + 1])
{
    console.error('usage: mp3-fixtures.mjs --reference <dir>/minimp3.js');
    process.exit(2);
}
/** @param {string} file */
const load = file=>import(pathToFileURL(file).href);
const { createMinimp3Decoder } = await load(path.resolve(process.argv[at + 1]));
const { decodeLayer3Frame } = await load(path.join(ASI, 'layer3.fixture.js'));
const { LAYER3_STATE_BYTES } = await load(path.join(ASI, 'layer3.js'));
const { frameConfigurations, makeStream } = await load(path.join(ASI, 'layer3-frames.fixture.js'));
const { splitFrames } = await load(path.join(ASI, 'mp3.js'));

/** FNV-1a of a frame's bytes, so a changed frame maker is told from a changed decoder. */
const checksum = (/** @type {Uint8Array} */ bytes)=>{
    let hash = 0x811c9dc5;
    for (const byte of bytes)
    {
        hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
    }
    return hash;
};

/**
 * Both decoders' samples for a stream of frames, the reference's kept every
 * STRIDE; null when they part by more than the bound anywhere.
 *
 * @param {{ frame: Uint8Array, header: any }[]} frames
 */
function reference(frames){
    /** @type {Int16Array[]} */
    const theirs = [];
    const stream = createMinimp3Decoder().open(frames[0].header, pcm=>theirs.push(pcm), error=>{
        throw error;
    });
    const state = new Uint8Array(LAYER3_STATE_BYTES);
    const kept = [];
    for (const [index, { frame, header }] of frames.entries())
    {
        stream.feed(frame, header);
        const ours = new Int16Array(header.samples * header.channels);
        decodeLayer3Frame(state, frame, ours);
        const answer = theirs[index];
        for (let i = 0; i < ours.length; i++)
        {
            if (Math.abs(ours[i] - answer[i]) > BOUND)
            {
                return null;
            }
        }
        kept.push(Array.from({ length: Math.ceil(answer.length / STRIDE) },
            (_, i)=>answer[i * STRIDE]));
    }
    return kept;
}

const random = [];
let dropped = 0;
let passed = 0;
for (const [index, configuration] of frameConfigurations().entries())
{
    let kept = false;
    for (let attempt = 0; attempt < TRIES && !kept; attempt++)
    {
        const seed = index * TRIES + attempt + 1;
        const frames = makeStream(configuration, seed, STREAM_FRAMES);
        const samples = reference(frames);
        if (samples === null)
        {
            passed++;
            continue;
        }
        random.push({ configuration, seed, checksums: frames.map(({ frame })=>checksum(frame)),
            samples });
        kept = true;
    }
    if (!kept)
    {
        dropped++;
        console.log('left out:', JSON.stringify(configuration));
    }
}

const encoded = [];
if (existsSync(ENCODED))
{
    for (const file of readdirSync(ENCODED).filter(name=>name.endsWith('.mp3')).sort())
    {
        const bytes = new Uint8Array(readFileSync(path.join(ENCODED, file)));
        const frames = splitFrames(bytes).map(({ offset, header })=>
            ({ frame: bytes.subarray(offset, offset + header.length), header }));
        const samples = reference(frames);
        if (samples === null)
        {
            dropped++;
            console.log('left out:', file);
            continue;
        }
        encoded.push({ file, samples });
    }
}

writeFileSync(OUT, gzipSync(JSON.stringify({ stride: STRIDE, bound: BOUND, random, encoded })));
console.log(`${random.length} random streams (${passed} seeds passed over),`
    + ` ${encoded.length} encoded, ${dropped} left out`
    + ` -> ${path.relative(ROOT, OUT)}`);
