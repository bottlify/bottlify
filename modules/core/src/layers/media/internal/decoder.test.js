/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { createDecoder, decoderSession } from './decoder.js';

/**
 * The binary is a build artifact and is not in git, so these tests say what is
 * missing and skip rather than fail on a machine that has not fetched it:
 * `npm run fetch:video-decoder`.
 */
const ARTIFACT = new URL('../../../../vendor/prebuilt/video-decoder.wasm', import.meta.url);

async function loadDecoder(){
    try
    {
        return await createDecoder(await readFile(ARTIFACT));
    }
    catch (e){
        if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT')
        {
            return null;
        }
        throw e;
    }
}

const MISSING = 'video-decoder.wasm is absent: run `npm run fetch:video-decoder`';

/**
 * A complete, minimal WAV: the smallest real container this build can open, and
 * enough to prove the whole path -- demux, decode, resample, hand back PCM --
 * without a fixture in the repository.
 *
 * @param {Int16Array} samples @param {number} rate
 * @returns {Uint8Array}
 */
function wav(samples, rate){
    const data = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    const file = new Uint8Array(44 + data.length);
    const header = new DataView(file.buffer);
    const ascii = (/** @type {number} */ at, /** @type {string} */ text)=>{
        for (let i = 0; i < text.length; i++)
        {
            file[at + i] = text.charCodeAt(i);
        }
    };
    ascii(0, 'RIFF');
    header.setUint32(4, 36 + data.length, true);
    ascii(8, 'WAVEfmt ');
    header.setUint32(16, 16, true);        // fmt chunk size
    header.setUint16(20, 1, true);         // PCM
    header.setUint16(22, 1, true);         // mono
    header.setUint32(24, rate, true);
    header.setUint32(28, rate * 2, true);  // bytes per second
    header.setUint16(32, 2, true);         // block align
    header.setUint16(34, 16, true);        // bits per sample
    ascii(36, 'data');
    header.setUint32(40, data.length, true);
    file.set(data, 44);
    return file;
}

test('a file the build cannot make sense of is refused by name', async t=>{
    const decoder = await loadDecoder();
    if (!decoder)
    {
        return t.skip(MISSING);
    }
    assert.throws(
        ()=>decoder.open(new Uint8Array(4096).fill(0x5a)),
        /not recognised|neither video nor audio/);
});

test('a file FFmpeg complains of is refused, the complaint taken off its hands', async t=>{
    const decoder = await loadDecoder();
    if (!decoder)
    {
        return t.skip(MISSING);
    }
    // Its samples before what describes them.
    const file = wav(new Int16Array(64), 22050);
    const shuffled = file.slice();
    shuffled.set(file.subarray(36), 12);
    assert.throws(()=>decoder.open(shuffled), /media: the container was not recognised/);
});

test('an empty file is refused rather than opened', async t=>{
    const decoder = await loadDecoder();
    if (!decoder)
    {
        return t.skip(MISSING);
    }
    assert.throws(()=>decoder.open(new Uint8Array(0)), /media:/);
});

test('a clip reports what it holds, and hands back every sample of it', async t=>{
    const decoder = await loadDecoder();
    if (!decoder)
    {
        return t.skip(MISSING);
    }
    const samples = Int16Array.from({ length: 400 }, (_, i)=>(i * 37) % 4096 - 2048);
    const clip = decoder.open(wav(samples, 8000));

    assert.equal(clip.hasAudio, true);
    assert.equal(clip.hasVideo, false);
    assert.equal(clip.sampleRate, 8000);
    assert.equal(clip.channels, 1);
    assert.equal(clip.frame(), null);

    /** @type {number[]} */
    const decoded = [];
    let status = '';
    for (let guard = 0; guard < 64 && status !== 'end'; guard++)
    {
        status = clip.decodeAudio();
        const pcm = clip.readAudio();
        if (pcm)
        {
            decoded.push(...pcm);
        }
    }
    // Whatever was still held when the stream ended is still ours to take.
    const tail = clip.readAudio();
    if (tail)
    {
        decoded.push(...tail);
    }

    assert.equal(status, 'end');
    assert.deepEqual(decoded, [...samples]);
    assert.equal(clip.decode(), 'end', 'a file with no picture has no frame to give');

    clip.close();
    assert.throws(()=>clip.decode(), /closed clip/);
    assert.throws(()=>clip.decodeAudio(), /closed clip/);
});

test('a container streams straight to the decoder over misses and concurrent opens', async t=>{
    const decoder = await loadDecoder();
    if (!decoder)
    {
        return t.skip(MISSING);
    }
    const session = decoderSession(decoder);
    const file = wav(new Int16Array(64).fill(700), 22050);
    const clip = await session.openFrom(async(/** @type {import('./decoder.js').PutPiece} */ put)=>{
        put(file.subarray(0, 9), 0, file.length);
        await Promise.resolve();
        const second = session.open(wav(new Int16Array(1 << 19), 44100));
        put(file.subarray(0, 21), 0, file.length);
        put(file.subarray(21), 21, file.length);
        second.close();
        return file.length;
    });
    file.fill(0);
    assert.equal(clip.sampleRate, 22050);
    clip.decodeAudio();
    assert.deepEqual(clip.readAudio(), new Int16Array(64).fill(700));
    const closes = t.mock.method(clip, 'close');
    clip.close();
    session.closeAll();
    assert.equal(closes.mock.callCount(), 1);
    assert.equal(decoder.diagnostics().clips, 0);
});

test('a failed read or closing the owner mid-read leaves no open clip', async t=>{
    const decoder = await loadDecoder();
    if (!decoder)
    {
        return t.skip(MISSING);
    }
    const session = decoderSession(decoder);
    const file = wav(new Int16Array(64), 22050);
    /** @typedef {import('./decoder.js').PutPiece} Put */
    await assert.rejects(session.openFrom(async(/** @type {Put} */ put)=>{
        put(file.subarray(0, 4), 0, file.length);
        throw new Error('not resident');
    }), /not resident/);
    await assert.rejects(session.openFrom(async(/** @type {Put} */ put)=>{
        put(file.subarray(1), 1, file.length);
        return file.length;
    }), /invalid container range/);
    await assert.rejects(session.openFrom(async(/** @type {Put} */ put)=>{
        put(file.subarray(0, 4), 0, file.length);
        return 4;
    }), /incomplete container/);
    await assert.rejects(session.openFrom(async(/** @type {Put} */ put)=>{
        put(file, 0, file.length);
        session.closeAll();
        return file.length;
    }), /closed during open/);
    assert.equal(decoder.diagnostics().clips, 0);
    session.open(file).close();
    assert.equal(decoder.diagnostics().clips, 0);
});

test('a decoded clip is counted, and closeAll lets go of it', async t=>{
    const decoder = await loadDecoder();
    if (!decoder)
    {
        return t.skip(MISSING);
    }
    const clip = decoder.open(wav(new Int16Array(64), 22050));
    assert.equal(decoder.diagnostics().clips, 1);
    clip.decodeAudio();
    assert.ok(clip.audioPending() > 0, 'the samples are waiting to be taken');

    decoder.closeAll();
    assert.equal(decoder.diagnostics().clips, 0);
});

test('with no clip open the decoder holds no memory, and the next film decodes the same', async t=>{
    const decoder = await loadDecoder();
    if (!decoder)
    {
        return t.skip(MISSING);
    }
    const samples = Int16Array.from({ length: 1 << 21 }, (_, i)=>i * 37);
    const file = wav(samples, 44100);
    const heap = ()=>decoder.diagnostics().heapBytes;
    /** @param {any} clip */
    const firstSamples = clip=>{
        clip.decodeAudio();
        return clip.readAudio();
    };
    const first = decoder.open(file);
    const heard = firstSamples(first);
    assert.deepEqual(heard, samples.subarray(0, heard.length));
    const second = await decoder.openFrom(async(/** @type {any} */ put)=>{
        put(file, 0, file.length);
        first.close();
        assert.ok(heap() > file.length, 'an open under way keeps the memory it fills');
        return file.length;
    });
    assert.ok(heap() > file.length);
    second.close();
    second.close();
    assert.equal(heap(), 0, 'nothing is kept after the last close');

    assert.throws(()=>decoder.open(new Uint8Array(4096).fill(0x5a)), /media:/);
    assert.equal(heap(), 0, 'nor after a file refused');
    const third = decoder.open(file);
    assert.throws(()=>first.decodeAudio(), /closed clip/);
    assert.throws(()=>first.readAudio(), /closed clip/);
    assert.deepEqual(firstSamples(third), heard);
    third.close();
    assert.equal(heap(), 0);
    assert.equal(decoder.diagnostics().opened, 3, 'the counts go on over every instance');
});

test('clips belong to the machine, the instance to the run', async t=>{
    const instance = await loadDecoder();
    if (!instance)
    {
        return t.skip(MISSING);
    }
    const first = decoderSession(instance);
    const clip = first.open(wav(new Int16Array(64), 22050));
    clip.decodeAudio();
    assert.ok(clip.audioPending() > 0, 'the first machine decoded it');
    assert.equal(instance.diagnostics().opened, 1, 'the instance counted the clip');
    assert.equal(instance.diagnostics().clips, 1);

    // What a machine holds is its clips: dropping them leaves the instance --
    // its counters and its memory -- for whoever holds it next.
    first.closeAll();
    assert.equal(instance.diagnostics().clips, 0, 'the machine closed its clip');
    assert.equal(instance.diagnostics().opened, 1, 'the instance kept its count');
    assert.throws(()=>clip.decode(), /closed clip/);

    const second = decoderSession(instance);
    assert.equal(second.instance(), instance, 'both machines share one instance');
    second.open(wav(new Int16Array(32), 22050));
    assert.equal(instance.diagnostics().opened, 2, 'the count continues, not starts over');
    assert.equal(instance.diagnostics().clips, 1, 'the second machine still opens');

    second.closeAll();
    assert.equal(instance.diagnostics().clips, 0);
});

test('a synchronous audio sink borrows the decoder block and a failing sink releases it',
    async t=>{
        const decoder = await loadDecoder();
        if (!decoder)
        {
            return t.skip(MISSING);
        }
        const samples = new Int16Array(64).fill(601);
        const file = wav(samples, 22050);
        for (const fail of [true, false])
        {
            const clip = decoder.open(file);
            clip.decodeAudio();
            let called = 0;
            const take = ()=>clip.readAudio((/** @type {Int16Array} */ pcm)=>{
                called++;
                assert.equal(pcm.buffer.byteLength, decoder.diagnostics().heapBytes);
                assert.deepEqual(pcm, samples);
                if (fail)
                {
                    throw new Error('device stopped');
                }
            });
            if (fail)
            {
                assert.throws(take, /device stopped/);
            }
            else
            {
                assert.equal(take(), null);
            }
            assert.equal(called, 1);
            assert.equal(clip.audioPending(), 0);
            clip.close();
        }
        assert.equal(decoder.diagnostics().clips, 0);
    });
