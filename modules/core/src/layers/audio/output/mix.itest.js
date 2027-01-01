/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the device in Rust (`mix-rust/lib.rs`) against the one in JavaScript
 * (`mix.fixture.js`): a seeded program plays the same sounds on two outputs, each a device's, and
 * after every block the samples, every word the device says and every answer a program can ask of
 * its tracks and voices are the same. Integers and floats alike are equal to the bit.
 *
 * One change of the Rust it does not tell: the count of frames a stream was waited for left as it
 * is once it is given up. The voice plays on whole from then, and the count is 0 a block later.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { copyOf } from '../../../system/seqlock-copy.js';
import { mixBlock as referenceBlock, playedTable } from './mix.fixture.js';
import { PARTS, sourceDigest } from '../../../../scripts/build-rust-bytes.mjs';
import { SOURCE_SHA256 } from './mix.bytes.js';
import { SOURCE_SHA256 as GATE_SHA256 } from './mix-gate.bytes.fixture.js';
import { createMixer, outputMemory } from './mixer.js';
import { mixBlock, playedIn } from './sound.fixture.js';
import { GAVE_UP, SLOTS, tableViews } from './table.js';

const PROGRAMS = 120;
const TURNS = 250;

/** @param {number} seed @returns {(below: number) => number} whole numbers below `below` */
const numbers = seed=>below=>{
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    return Math.floor((seed >>> 8) / 2 ** 24 * below);
};

/** What a program may play: every width, 5 bytes and a width of no whole byte among them. */
const FORMATS = [[8], [16], [24], [32], [32, true], [40], [12]];
const RATES = [8000, 11025, 22050, 44100, 48000, 96000, 191999, 100, 0xffffffff];

/** @param {(below: number) => number} pick */
const formatOf = pick=>{
    // Two sounds in three are what most are: 16 bits, one channel or two.
    const plain = pick(3) > 0;
    const [bitsPerSample, float = false] = plain ? [16] : FORMATS[pick(FORMATS.length)];
    return { sampleRate: RATES[pick(pick(4) ? 6 : RATES.length)],
        channels: 1 + pick(plain ? 2 : 8), bitsPerSample: /** @type {number} */ (bitsPerSample),
        float: /** @type {boolean} */ (float), whole: pick(3) > 0 };
};

/** @typedef {{ mixer: ReturnType<typeof createMixer>, sounds: any[] }} Side */

/**
 * One output and its device. @param {any} run @param {number} rate @param {() => number} now
 * @param {boolean} rust
 */
function side(run, rate, now, rust){
    const made = /** @type {import('./mixer.js').SoundMemory} */ (outputMemory(run));
    const mixer = createMixer({ made, sampleRate: rate, now });
    const { slots, counts } = tableViews(made.table);
    const words = [counts, ...slots.map(({ device })=>device)].map(copyOf);
    const played = rust ? playedIn(made.table, run) : playedTable(made.table, run.memory);
    return {
        mixer, release: ()=>made.release?.(),
        /** @type {any[]} */
        sounds: [],
        /** @param {Float32Array} block @param {number} frames @returns {number} */
        mix: (block, frames)=>(rust ? mixBlock(/** @type {any} */ (played), block, frames)
            : referenceBlock(/** @type {any} */ (played), block, frames)),
        said: ()=>words.map(one=>[...one.look()]),
    };
}

/** What a program hears of a sound. @param {any} sound */
const told = ({ voice, of })=>(voice
    ? [of.playing, of.position, of.laps, of.ends, of.held]
    : [of.played(), of.playedBytes(), of.pending(), of.room(), of.silent]);

/**
 * The next thing the program does, as both sides do it: made of numbers picked once.
 *
 * @param {(below: number) => number} pick @param {any[]} sounds  one side's, for what is open
 * @returns {(side: Side) => unknown}
 */
function nextMove(pick, sounds){
    const roll = pick(20);
    if (roll < 2 || sounds.length === 0)
    {
        const format = formatOf(pick);
        const voice = pick(2) === 0;
        const bytes = 1 + pick(pick(4) ? 20000 : 60);
        return ({ mixer, sounds: all })=>{
            const of = voice ? mixer.openVoice({ ...format, bytes }) : mixer.open(format);
            of && all.push({ voice, of, bytes, next: 0 });
        };
    }
    const which = pick(sounds.length);
    const { voice, bytes: size, next } = sounds[which];
    // Half the writes into a voice go on where the last ended: a stream is one written so.
    const streams = voice && pick(2) === 0;
    const [level, left, right] = [pick(1001) / 1000, pick(1001) / 1000, pick(1001) / 1000];
    const offset = streams ? next : pick(voice ? size : 1);
    const length = 1 + pick(voice ? size - offset : pick(4) ? 9000 : 90);
    const seed = pick(1 << 24);
    /** @type {(_from: number, bytes: number, into: Uint8Array, at: number) => void} */
    const noise = (_from, bytes, into, at)=>{
        const sample = numbers(seed);
        for (let index = 0; index < bytes; index++)
        {
            into[at + index] = sample(256);
        }
    };
    const other = RATES[pick(RATES.length)];
    const on = pick(2) === 0;
    /** @param {(of: any) => unknown} move @returns {(side: any) => unknown} */
    const to = move=>({ sounds: all })=>move(all[which].of);
    switch (roll)
    {
        case 2: return ({ sounds: all })=>{
            all.splice(which, 1)[0].of.close();
        };
        case 3: case 4: return to(of=>{
            of.gain = level;
            of.balance = [left, right];
        });
        case 5: return to(of=>of.retune(other));
        case 6: return to(of=>(voice ? of.stop() : of.reset()));
        case 7: return to(of=>{
            if (voice)
            {
                of.position = offset;
            }
            else
            {
                of.paused = on;
            }
        });
        case 8: case 9: case 10: return to(of=>(voice ? of.play(on) : of.writeMade(length, noise)));
        default: return ({ sounds: all })=>{
            const sound = all[which];
            if (!voice)
            {
                return sound.of.writeMade(length, noise);
            }
            sound.of.writeMade(offset, length, noise);
            sound.of.wrote(offset, length);
            sound.next = (offset + length) % size;
        };
    }
}

test('the bytes are of the source: node modules/core/scripts/build-rust-bytes.mjs', ()=>{
    assert.deepEqual([SOURCE_SHA256, GATE_SHA256],
        [PARTS.mix, PARTS['mix-gate']].map(sourceDigest));
});

for (const address of ['i32', 'i64'])
{
    test('a seeded program is played the same by the device in Rust and by the one in JavaScript,'
        + ` sample for sample and word for word, over a memory of ${address} addresses`,
    ()=>playBoth(address));
}

/** @param {string} address */
async function playBoth(address){
    // Past 4 GiB of addresses a run's memory is one of 64-bit ones.
    const reserve = address === 'i64' ? 2 ** 32 : 0;
    const run = await createMemory({ memory: { hot: 128 << 20, reserve }, threads: 4 });
    assert.equal(run.address, address);
    const done = { heard: 0, ends: 0, laps: 0, held: 0, starved: 0, gaveUp: 0 };
    for (let seed = 1; seed <= PROGRAMS; seed++)
    {
        const pick = numbers(seed * 7919);
        const rate = [44100, 48000, 96000][pick(3)];
        let ms = 0;
        const sides = [false, true].map(rust=>side(run, rate, ()=>ms, rust));
        const [reference, rust] = sides;
        /** Turns left of a spell the program does nothing in, as one that loads. */
        let quiet = 0;
        for (let turn = 0; turn < TURNS; turn++)
        {
            quiet = quiet > 0 ? quiet - 1 : pick(60) ? 0 : 120;
            for (let moves = quiet > 0 ? 0 : pick(4); moves > 0; moves--)
            {
                const move = nextMove(pick, reference.sounds);
                const [one, two] = sides.map(move);
                assert.deepEqual(two, one);
            }
            const frames = pick(5) ? 128 : 1 + pick(1024);
            const blocks = sides.map(()=>new Float32Array(frames * 2));
            const [one, two] = sides.map(({ mix }, which)=>mix(blocks[which], frames));
            ms += frames * 1000 / rate;
            const where = `program ${seed}, turn ${turn}`;
            assert.equal(two, one, `${where}: frames given`);
            assert.deepEqual(blocks[1], blocks[0], `${where}: samples`);
            assert.deepEqual(rust.said(), reference.said(), `${where}: the device's words`);
            assert.deepEqual(rust.sounds.map(told), reference.sounds.map(told),
                `${where}: what the program is told`);
            sides.forEach(({ mixer })=>mixer.pump());
            done.heard += one;
        }
        const [counts, ...slots] = reference.said();
        done.starved += counts[1];
        assert.equal(slots.length, SLOTS);
        done.gaveUp += slots.filter(words=>words[GAVE_UP] !== 0).length;
        for (const { voice, of } of reference.sounds)
        {
            done.ends += voice ? of.ends : 0;
            done.laps += voice ? of.laps : 0;
            done.held += voice ? of.held : 0;
        }
        sides.forEach(({ mixer, mix, release })=>{
            mixer.close();
            mix(new Float32Array(2), 1);
            mixer.settle();
            release();
        });
    }
    // The program reached what it is there to compare.
    for (const [what, count] of Object.entries(done))
    {
        assert.ok(count > 10, `${what}: ${count}`);
    }
}
