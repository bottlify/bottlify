/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { soundDirectory, connectSound, deviceOf } from './directory.js';
import { playedIn, ringOf, soundMemory, soundRun } from './sound.fixture.js';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { buildSync } from 'esbuild';
import { fileURLToPath } from 'node:url';

import { createMixer } from './mixer.js';
import { openSeqlock, seqlockBytes } from '@bottlify/cellar';
import { ENGINE_WORDS, mixBlock, slotOffset, tableViews } from './mix.js';
import { readSoundTable } from '../../../host/sound-meter.js';

/**
 * A view of the sound output's table at `offset`, as the device makes one:
 * the table is a view of memory the run holds, so offsets count from its start.
 *
 * @template {Int32ArrayConstructor | Uint8ArrayConstructor} K
 * @param {K} Kind @param {Uint8Array} table @param {number} offset @param {number} length
 * @returns {InstanceType<K>}
 */
const WORKLET_PATH = fileURLToPath(new URL('./worklet.js', import.meta.url));
/** worklet.js with what it imports, as the build bundles it. */
const bundleWorklet = ()=>buildSync({
    entryPoints: [WORKLET_PATH], bundle: true, write: false, format: 'iife', target: 'es2022',
}).outputFiles[0].text;

test('worklet.js reads the table through mix.js, with no copy of it', ()=>{
    const text = readFileSync(WORKLET_PATH, 'utf8');
    assert.match(text, /from '\.\/mix\.js'/);
    assert.doesNotMatch(text, /function (mixBlock|tableViews|createSeam)b|WORKLET-SHARED/);
});

test('the bundle the build ships is one script that registers the output', ()=>{
    assert.doesNotMatch(bundleWorklet(), /^\s*(import|export)\s/m,
        'nothing left to resolve on the audio thread');
    assert.equal(typeof loadWorkletClass(), 'function');
});

/**
 * Loads worklet.js's actual source into a sandbox with a stand-in
 * `AudioWorkletProcessor`/`registerProcessor`/`sampleRate`, the way a real
 * audio worklet global scope offers them, and returns the class it registers.
 */
function loadWorkletClass(){
    const source = bundleWorklet();
    /** @type {{ name: string, cls: any } | null} */
    let registered = null;
    class FakeAudioWorkletProcessor {
        constructor(){
            this.port = { onmessage: null, postMessage(){} };
        }
    }
    const context = vm.createContext({
        AudioWorkletProcessor: FakeAudioWorkletProcessor,
        registerProcessor: (/** @type {string} */ name, /** @type {any} */ cls)=>{
            registered = { name, cls };
        },
        Atomics, Math,
        Float32Array, Int32Array, Uint8Array, ArrayBuffer, SharedArrayBuffer,
        sampleRate: 48000,
    });
    vm.runInContext(source, context, { filename: WORKLET_PATH });
    assert.ok(registered, 'registerProcessor was called');
    assert.equal(/** @type {any} */ (registered).name, 'bottlify-output');
    return /** @type {any} */ (registered).cls;
}

/** @param {number[]} samples signed 16-bit, interleaved */
const pcm16 = samples=>{
    const bytes = new Uint8Array(samples.length * 2);
    const view = new DataView(bytes.buffer);
    samples.forEach((value, at)=>view.setInt16(at * 2, value, true));
    return bytes;
};

/** @param {number} frames */
const outputBlock = frames=>[new Float32Array(frames), new Float32Array(frames)];

/** Waits out the lead of every queue the output plays (`hasLead`). @param {any} processor */
const waitOut = processor=>{
    // A block of no frames takes the tables.
    processor.process([], [outputBlock(0)]);
    for (const { slots } of processor.fixed ? [processor.fixed] : processor.played)
    {
        for (const slot of slots)
        {
            slot.waited = Infinity;
        }
    }
};

test('two tracks at different rates and gains come out summed', ()=>{
    const mixer = createMixer({ made: soundMemory(), sampleRate: 48000 });
    const music = mixer.open({ sampleRate: 48000, channels: 1, bitsPerSample: 16 });
    const effect = mixer.open({ sampleRate: 48000, channels: 1, bitsPerSample: 16 });
    music.gain = 1;
    effect.gain = 0.5;
    music.write(pcm16([16384, 16384]));
    effect.write(pcm16([16384, 16384]));

    const Processor = loadWorkletClass();
    const { output } = connectSound(soundDirectory(soundRun, mixer.table).memory);
    const processor = new Processor({ processorOptions: { output, channels: 2 } });
    waitOut(processor);
    const outputs = [outputBlock(2)];
    processor.process([], outputs);

    // 0.5 (music, full gain) + 0.25 (effect, half gain) on both channels.
    assert.ok(Math.abs(outputs[0][0][0] - 0.75) < 1e-6, `left[0] = ${outputs[0][0][0]}`);
    assert.ok(Math.abs(outputs[0][1][0] - 0.75) < 1e-6, `right[0] = ${outputs[0][1][0]}`);
    assert.equal(music.played(), 2);
    assert.equal(effect.played(), 2);
    assert.equal(music.playedBytes(), 4);
});

test('each process\'s table is its own, and the output plays them all at once', ()=>{
    // Two processes, as two films playing at once: neither table holds the
    // other's tracks, so neither can close them, and they meet only here.
    const run = createMixer({ made: soundMemory(), sampleRate: 48000 });
    const child = createMixer({ made: soundMemory(), sampleRate: 48000 });
    const music = run.open({ sampleRate: 48000, channels: 1, bitsPerSample: 16 });
    const voice = child.open({ sampleRate: 48000, channels: 1, bitsPerSample: 16 });
    music.gain = 1;
    voice.gain = 1;
    music.write(pcm16([16384, 16384, 16384]));
    voice.write(pcm16([8192, 8192, 8192]));

    const Processor = loadWorkletClass();
    const directory = soundDirectory(soundRun);
    directory.publish(run.table);
    const device = connectSound(directory.memory);
    const processor = new Processor({ processorOptions: { output: device.output, channels: 2 } });
    const childSlot = directory.publish(child.table);
    waitOut(processor);
    const both = [outputBlock(1)];
    processor.process([], both);
    assert.ok(Math.abs(both[0][0][0] - 0.75) < 1e-6, `both: ${both[0][0][0]}`);

    const first = processor.played[0];
    directory.withdraw(childSlot, ()=>{});
    const alone = [outputBlock(1)];
    processor.process([], alone);
    assert.ok(Math.abs(alone[0][0][0] - 0.5) < 1e-6, `the run's alone: ${alone[0][0][0]}`);
    assert.equal(processor.played[0], first, 'the remaining track kept its seam');
    assert.equal(voice.played(), 1, 'a table given back is not read again');
});

test('a track\'s balance reaches the audio thread, one side at a time', ()=>{
    const mixer = createMixer({ made: soundMemory(), sampleRate: 48000 });
    const left = mixer.open({ sampleRate: 48000, channels: 1, bitsPerSample: 16 });
    const right = mixer.open({ sampleRate: 48000, channels: 2, bitsPerSample: 16 });
    left.balance = [1, 0];
    right.gain = 0.5;
    right.balance = [0.5, 1];
    assert.deepEqual(left.balance, [1, 0]);
    left.write(pcm16([16384]));
    right.write(pcm16([16384, 16384]));

    const Processor = loadWorkletClass();
    const { output } = connectSound(soundDirectory(soundRun, mixer.table).memory);
    const processor = new Processor({ processorOptions: { output, channels: 2 } });
    waitOut(processor);
    const outputs = [outputBlock(1)];
    processor.process([], outputs);

    // Left: 0.5 from the first track, 0.125 from the second; right: the
    // second track's alone, at its gain.
    assert.ok(Math.abs(outputs[0][0][0] - 0.625) < 1e-6, `left[0] = ${outputs[0][0][0]}`);
    assert.ok(Math.abs(outputs[0][1][0] - 0.25) < 1e-6, `right[0] = ${outputs[0][1][0]}`);
});

test('a silent block counts STARVED_BLOCKS and STARVED_FRAMES', ()=>{
    const mixer = createMixer({ made: soundMemory(), sampleRate: 48000 });
    mixer.open({ sampleRate: 48000, channels: 1, bitsPerSample: 16 }); // nothing written

    const Processor = loadWorkletClass();
    const { output } = connectSound(soundDirectory(soundRun, mixer.table).memory);
    const processor = new Processor({ processorOptions: { output, channels: 2 } });
    processor.process([], [outputBlock(16)]);

    assert.deepEqual(readSoundTable(mixer.table),
        { rate: 48000, blocks: 1, starvedBlocks: 1, starvedFrames: 16 });
});

test('silence nobody asked a sound in is not hunger', ()=>{
    const mixer = createMixer({ made: soundMemory(), sampleRate: 48000 });
    const played = playedIn(mixer.table);
    const starvedIn = (/** @type {number} */ blocks)=>{
        const before = readSoundTable(mixer.table).starvedBlocks;
        for (let block = 0; block < blocks; block++)
        {
            mixBlock(played, new Float32Array(256), 128);
        }
        return readSoundTable(mixer.table).starvedBlocks - before;
    };
    assert.equal(starvedIn(20), 0, 'before the program opened a sound');
    const voice = /** @type {any} */ (mixer.openVoice({ sampleRate: 48000, channels: 1,
        bitsPerSample: 16, bytes: 512 }));
    assert.equal(starvedIn(3), 0, 'a voice not played yet');
    voice.play(false);
    assert.equal(starvedIn(2), 0, 'played, 256 frames of it');
    assert.ok(starvedIn(5) <= 1, 'and over: the block its end was told in, at the most');
    const track = mixer.open({ sampleRate: 48000, channels: 1, bitsPerSample: 16 });
    assert.equal(starvedIn(4), 4, 'a queue open with nothing in it is hungry');
    track.paused = true;
    assert.equal(starvedIn(4), 0, 'and paused it is not');
});

test('MIXED_FRAMES and the ring\'s consumed count advance by exactly what was mixed', ()=>{
    const mixer = createMixer({ made: soundMemory(), sampleRate: 48000 });
    const track = mixer.open({ sampleRate: 48000, channels: 1, bitsPerSample: 16 });
    // More than one block's worth, at the direct rate: one frame in, one out.
    track.write(pcm16(new Array(40).fill(1000)));

    const Processor = loadWorkletClass();
    const { output } = connectSound(soundDirectory(soundRun, mixer.table).memory);
    const processor = new Processor({ processorOptions: { output, channels: 2 } });
    waitOut(processor);
    const { ring } = ringOf(mixer.table, track.slot);
    processor.process([], [outputBlock(16)]);
    assert.equal(track.played(), 16);
    assert.equal(ring.consumed(), 32);

    processor.process([], [outputBlock(16)]);
    assert.equal(track.played(), 32);
    assert.equal(ring.consumed(), 64);

    // The last 8 frames: a short block, the rest of the output left silent.
    const outputs = [outputBlock(16)];
    processor.process([], outputs);
    assert.equal(track.played(), 40);
    assert.equal(outputs[0][0][7], 1000 / 32768);
    assert.equal(outputs[0][0][8], 0, 'nothing left to mix, so silence rather than a stale value');
});

test('a page reads the speaker\'s gaps off the table the worklet plays', ()=>{
    const mixer = createMixer({ made: soundMemory(), sampleRate: 48000 });
    const music = mixer.open({ sampleRate: 48000, channels: 1, bitsPerSample: 16 });
    music.gain = 1;
    // 80 ms, the lead a queue starts with.
    music.write(pcm16(new Array(3840).fill(1)));
    const Processor = loadWorkletClass();
    const { output } = connectSound(soundDirectory(soundRun, mixer.table).memory);
    const processor = new Processor({ processorOptions: { output, channels: 2 } });
    for (let block = 0; block < 3; block++)
    {
        processor.process([], [outputBlock(2560)]);
    }
    assert.deepEqual(readSoundTable(mixer.table),
        { rate: 48000, blocks: 3, starvedBlocks: 2, starvedFrames: 3840 },
        'a block whole, then half of one, then none: two short by a block and a half');
});

test('a slot and its ring are Cellar\'s: the engine\'s words, the device\'s and the bytes, each'
    + ' written by one side', ()=>{
    // A word written by both threads is a protocol of its own beside Cellar;
    // each part here has one writer, and the device never writes the engine's.
    const mixer = createMixer({ made: soundMemory(), sampleRate: 48000 });
    const track = mixer.open({ sampleRate: 48000, channels: 1, bitsPerSample: 16 });
    track.write(pcm16([1, 2, 3, 4]));
    const buffer = /** @type {SharedArrayBuffer} */ (mixer.table.buffer);
    const { byteOffset } = mixer.table;
    const at = byteOffset + slotOffset(track.slot);
    const engine = openSeqlock({ buffer, at });
    const deviceAt = at + seqlockBytes({ words: ENGINE_WORDS });
    const device = openSeqlock({ buffer, at: deviceAt });
    const { ring } = ringOf(mixer.table, track.slot);
    assert.equal(ring.available(), 8, 'the PCM the engine wrote is the ring\'s');

    const engineBefore = engine.generation();
    const deviceBefore = device.generation();
    const Processor = loadWorkletClass();
    const { output } = connectSound(soundDirectory(soundRun, mixer.table).memory);
    const processor = new Processor({ processorOptions: { output, channels: 2 } });
    waitOut(processor);
    processor.process([], [outputBlock(4)]);
    assert.equal(engine.generation(), engineBefore, 'the device wrote none of the engine\'s words');
    assert.ok(device.generation() > deviceBefore, 'it wrote its own');
    assert.equal(ring.available(), 0, 'and consumed what it played');

    // Closed by the engine, freed by the device, given back by the engine with its ring.
    const { claims } = tableViews(mixer.table);
    assert.equal(claims.used(), 1);
    track.close();
    assert.equal(claims.used(), 1, 'held until the device has seen the close');
    processor.process([], [outputBlock(4)]);
    mixer.settle();
    assert.equal(claims.used(), 0, 'given back once the device freed it');
});

test('late publication, a busy writer and reuse of the same address are distinct blocks', ()=>{
    const directory = soundDirectory(soundRun);
    const device = connectSound(directory.memory);
    const Processor = loadWorkletClass();
    const processor = new Processor({ processorOptions: { output: device.output, channels: 2 } });
    assert.equal(processor.process([], [outputBlock(1)]), true);
    assert.equal(processor.played.length, 0);
    const mixer = createMixer({ made: soundMemory(), sampleRate: 48000 });
    const slot = directory.publish(mixer.table);
    processor.process([], [outputBlock(1)]);
    const first = processor.played[0];
    assert.ok(first);
    const { list } = deviceOf(device.output);
    list.begin();
    const silent = [outputBlock(1)];
    assert.equal(processor.process([], silent), true);
    assert.equal(silent[0][0][0], 0);
    list.end();
    directory.withdraw(slot, ()=>{});
    assert.equal(directory.publish(mixer.table), slot);
    processor.process([], [outputBlock(1)]);
    assert.notEqual(processor.played[0], first);
    assert.throws(()=>connectSound(directory.memory), /already/);
    device.close();
    const next = connectSound(directory.memory);
    device.close();
    assert.equal(processor.process([], [outputBlock(1)]), false);
    assert.ok(deviceOf(next.output).current());
    next.close();
});

test('the engine only gives back a table after the block reading it ends', async()=>{
    const directory = soundDirectory(soundRun);
    const device = connectSound(directory.memory);
    const reader = deviceOf(device.output);
    const slot = directory.publish(soundMemory().table);
    assert.ok(reader.begin());
    let returned = false;
    const released = new Promise(resolve=>directory.withdraw(slot, ()=>{
        returned = true;
        resolve(true);
    }));
    assert.equal(returned, false);
    reader.end();
    assert.ok(reader.begin());
    await released;
    reader.end();
    device.close();
});

test('an earlier device cannot retire the block of its replacement', async()=>{
    const directory = soundDirectory(soundRun);
    const old = connectSound(directory.memory);
    const reader = deviceOf(old.output);
    assert.ok(reader.begin());
    old.close();
    const next = connectSound(directory.memory);
    const replacement = deviceOf(next.output);
    assert.equal(replacement.begin(), false);
    old.stopped();
    assert.ok(replacement.begin());
    const slot = directory.publish(soundMemory().table);
    let freed = false;
    const released = new Promise(done=>directory.withdraw(slot, ()=>{
        freed = true;
        done(true);
    }));
    old.stopped();
    reader.end();
    assert.ok(replacement.current());
    assert.equal(replacement.begin(), false);
    await Promise.resolve();
    assert.equal(freed, false);
    replacement.end();
    await released;
    next.close();
});

test('a private output waits for its port and then mixes without a page-side table',
    { timeout: 5000 }, async t=>{
        const Processor = loadWorkletClass();
        const processor = new Processor({ processorOptions: { channels: 2 } });
        const outputs = [outputBlock(2)];
        assert.equal(processor.process([], outputs), true);
        assert.equal(outputs[0][0][0], 0);
        const mixer = createMixer({ made: soundMemory(), sampleRate: 48000 });
        const sound = mixer.open({ sampleRate: 48000, channels: 1, bitsPerSample: 16 });
        sound.write(pcm16([16384, 16384]));
        const device = connectSound(soundDirectory(soundRun, mixer.table).memory);
        const { port1, port2 } = new MessageChannel();
        t.after(()=>{
            port1.close();
            port2.close();
            device.stopped();
        });
        processor.port.onmessage({ data: { port: port1 } });
        const ready = new Promise(resolve=>port1.addEventListener('message', resolve,
            { once: true }));
        port2.postMessage(device.output);
        await ready;
        waitOut(processor);
        assert.equal(processor.process([], outputs), true);
        assert.equal(outputs[0][0][0], 0.5);
        assert.equal(sound.played(), 2);
    });
