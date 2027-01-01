/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a block of sound costs the audio thread: so many DirectSound voices, looping, mixed by
 * the device the package ships, in Rust, and by its reference in JavaScript, in node. The first
 * block is of a device just made, as the AudioWorklet's is. And what a frame of an MP3 costs the
 * engine's thread, by both decoders: a seeded one with every line coded, more than music has.
 *
 *     node tools/bench/sound-mix.mjs [--runs 9] [--blocks 1000]
 */

import { cpus } from 'node:os';
import { createMixer } from '../../modules/core/src/layers/audio/output/mixer.js';
import { mixBlock, playedTable }
    from '../../modules/core/src/layers/audio/output/mix.fixture.js';
import { playedIn, roomIn, soundMemory, soundRun }
    from '../../modules/core/src/layers/audio/output/sound.fixture.js';
import { frameConfigurations, makeStream }
    from '../../modules/core/src/layers/audio/asi/layer3-frames.fixture.js';
import { decodeLayer3 } from '../../modules/core/src/layers/audio/asi/layer3.fixture.js';
import { LAYER3_STATE_BYTES, createLayer3 }
    from '../../modules/core/src/layers/audio/asi/layer3.js';
import { commitHere } from '../lib/commit.mjs';
import { isMain, number } from '../lib/common.mjs';

const RATE = 48000;
/** Frames the browser asks for at once. */
const BLOCK = 128;
const BUFFER_BYTES = 65536;
/** Voices, their rate and their channels: an effect of the time, and music. */
const SCENES = [[1, 22050, 1], [8, 22050, 1], [30, 22050, 1], [30, 44100, 2], [60, 44100, 2]];

/** Microseconds a call of `one` takes, over `calls`. @param {() => void} one @param {number} calls */
const timed = (one, calls)=>{
    const from = performance.now();
    for (let call = 0; call < calls; call++)
    {
        one();
    }
    return (performance.now() - from) / calls * 1000;
};

/** What writes a voice's bytes. @param {number} voice
 * @returns {(from: number, bytes: number, into: Uint8Array, at: number) => void} */
const noiseOf = voice=>(_from, bytes, into, at)=>{
    for (let byte = 0; byte < bytes; byte++)
    {
        into[at + byte] = (byte * 31 + voice * 7) & 0xff;
    }
};

/** @param {() => void} one @param {{ runs: number, blocks: number }} options */
function measure(one, { runs, blocks }){
    const first = timed(one, 1);
    timed(one, 3 * blocks);
    const each = Array.from({ length: runs }, ()=>timed(one, blocks)).sort((a, b)=>a - b);
    return { first, median: each[runs >> 1], least: each[0], most: each[runs - 1] };
}

/**
 * Each scene, both devices: microseconds a block, the first, and the median of `runs`.
 *
 * @param {{ runs: number, blocks: number }} options
 */
export function compareMixing(options){
    return SCENES.map(([voices, sampleRate, channels])=>{
        const mixer = createMixer({ made: soundMemory(), sampleRate: RATE });
        for (let index = 0; index < voices; index++)
        {
            const voice = /** @type {any} */ (mixer.openVoice({ sampleRate, channels,
                bitsPerSample: 16, bytes: BUFFER_BYTES }));
            voice.writeMade(0, BUFFER_BYTES, noiseOf(index));
            voice.play(true);
        }
        const block = new Float32Array(BLOCK * 2);
        const reference = playedTable(mixer.table, soundRun.memory);
        const js = measure(()=>{
            block.fill(0);
            mixBlock(reference, block, BLOCK);
        }, options);
        const { device, at } = playedIn(mixer.table);
        const rust = measure(()=>{
            device.clear(BLOCK);
            device.mix(at, BLOCK);
        }, options);
        return { voices, sampleRate, channels, js, rust };
    });
}

/**
 * Microseconds a frame of 44.1 kHz stereo takes both decoders.
 *
 * @param {{ runs: number, blocks: number }} options
 */
export function compareDecoding({ runs, blocks }){
    const configuration = frameConfigurations().find(({ version, rate, mode, kind })=>
        version === 3 && rate === 0 && mode === 0 && kind === 'long');
    const frames = makeStream(/** @type {any} */ (configuration), 1, 20).map(({ frame })=>frame);
    const room = roomIn(1152 * 4);
    const pcm = new Int16Array(room.buffer, room.byteOffset, 1152 * 2);
    /** @param {import('../../modules/core/src/layers/audio/asi/layer3.js').DecodeLayer3} decode */
    const of = decode=>{
        const state = roomIn(LAYER3_STATE_BYTES);
        let next = 0;
        return measure(()=>{
            const frame = frames[next++ % frames.length];
            decode(state, frame, 0, frame.length, pcm);
        }, { runs, blocks: Math.ceil(blocks / 5) });
    };
    return { rust: of(createLayer3(()=>soundRun).decode), js: of(decodeLayer3) };
}

if (isMain(import.meta.url))
{
    const options = { runs: number(process.argv, '--runs', 9),
        blocks: number(process.argv, '--blocks', 1000) };
    console.log(`${commitHere()}, node ${process.version}, ${cpus()[0].model}, ${options.runs}`
        + ` runs of ${options.blocks} blocks; us a block of ${BLOCK / RATE * 1e6 | 0} us`);
    const shown = (/** @type {ReturnType<typeof measure>} */ { median, least, most, first })=>
        `${median.toFixed(1)} (${least.toFixed(1)}-${most.toFixed(1)}), first ${first.toFixed(0)}`;
    for (const { voices, sampleRate, channels, js, rust } of compareMixing(options))
    {
        console.log(`${String(voices).padStart(3)} voices, ${sampleRate} Hz, ${channels} ch:`
            + `  Rust ${shown(rust)};  JavaScript ${shown(js)}`);
    }
    const { rust, js } = compareDecoding(options);
    console.log(`an MP3 frame of 26122 us, 44100 Hz, 2 ch:  Rust ${shown(rust)};  JavaScript ${
        shown(js)}`);
}
