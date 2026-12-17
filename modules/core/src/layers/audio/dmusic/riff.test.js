/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bufferPort } from '../../../system/port.js';
import { GuestSpan } from '../../../system/byte-source.js';
import { readChunks, chunkOf, listOf, wideString, parseSegment, parseWave, parseTempo,
    musicToMs } from './riff.js';
import { ascii, chunk, concat, wideText, dmsgSegment, wavFile, tempoItem }
    from './test-fixtures.js';

test('a RIFF of chunks reads back with each size bounded', ()=>{
    const bytes = chunk('RIFF', ascii('DMSG'),
        chunk('segh', new Uint8Array(56)),
        chunk('LIST', ascii('UNFO'), chunk('UNAM', wideText('Name'))));
    const root = chunkOf(readChunks(bytes), 'RIFF');
    assert.equal(root?.form, 'DMSG');
    assert.equal(chunkOf(root?.children ?? [], 'segh')?.data.length, 56);
    const unfo = listOf(root?.children ?? [], 'UNFO');
    assert.equal(wideString(chunkOf(unfo?.children ?? [], 'UNAM')), 'Name');
});

test('a segment reads its header and its wave items', ()=>{
    const bytes = dmsgSegment([
        { file: 'Icpw1.wav', time: 0, duration: 0, volume: -600 },
        { file: 'Icpw2.wav', time: 3072, startOffset: 1_000_000,
            duration: 6144, flags: 1 },
    ], { repeats: 0xffffffff, length: 12288, refLength: 1_750_0000 });
    const parsed = parseSegment(bytes);
    assert.equal(parsed.header.repeats, 0xffffffff);
    assert.equal(parsed.header.length, 12288);
    assert.equal(parsed.header.refLength, 1_750_0000);
    assert.equal(parsed.trackCount, 1);
    assert.equal(parsed.waves.length, 2);
    assert.deepEqual(parsed.waves[0],
        { volume: -600, pitch: 0, start: 0, startOffset: 0, duration: 0, flags: 0,
            file: 'Icpw1.wav' });
    assert.equal(parsed.waves[1].start, 3072);
    assert.equal(parsed.waves[1].startOffset, 1_000_000);
    assert.equal(parsed.waves[1].duration, 6144);
    assert.equal(parsed.waves[1].file, 'Icpw2.wav');
});

test('a tempo track is read, and music time becomes milliseconds through it', ()=>{
    const tempos = parseTempo(concat([tempoItem(0, 100), tempoItem(768, 200)]));
    assert.deepEqual(tempos, [{ time: 0, tempo: 100 }, { time: 768, tempo: 200 }]);
    // 768 ticks at 100 bpm is a beat of 600 ms; the next beat runs twice as
    // fast, so 1536 ticks is 600 + 300.
    assert.equal(Math.round(musicToMs(tempos, 768)), 600);
    assert.equal(Math.round(musicToMs(tempos, 1536)), 900);
});

test('music time without a tempo track runs at the default 120 bpm', ()=>{
    assert.equal(Math.round(musicToMs([], 768)), 500);
    assert.equal(Math.round(musicToMs([], 0)), 0);
});

test('a short segment header is read without walking past its chunk', ()=>{
    // The DirectX 7 header stops before the reference-time fields; the fields
    // before it are the same and the absent ones are zero.
    const short = new Uint8Array(48);
    new DataView(short.buffer).setUint32(0, 3, true);
    new DataView(short.buffer).setInt32(4, 768, true);
    const bytes = chunk('RIFF', ascii('DMSG'), chunk('segh', short));
    const parsed = parseSegment(bytes);
    assert.equal(parsed.header.repeats, 3);
    assert.equal(parsed.header.length, 768);
    assert.equal(parsed.header.refLength, 0);
    assert.deepEqual(parsed.waves, []);
});

test('a WAVE reads its format and its samples', ()=>{
    const samples = new Int16Array([1, -2, 3, -4]);
    const parsed = parseWave(wavFile(samples, { sampleRate: 48000, channels: 2 }));
    assert.equal(parsed?.format, 'pcm');
    assert.equal(parsed?.formatTag, 1);
    assert.equal(parsed?.channels, 2);
    assert.equal(parsed?.sampleRate, 48000);
    assert.equal(parsed?.bitsPerSample, 16);
    assert.deepEqual([.../** @type {any} */ (parsed).data],
        [...new Uint8Array(samples.buffer)]);
});

test('a wave that is not a WAVE form is refused', ()=>{
    assert.equal(parseWave(chunk('RIFF', ascii('DMSG'))), null);
});

test('a wave item carries the file name the reference wrote', ()=>{
    const bytes = dmsgSegment([{ file: 'BinC17.wav', time: 0 }]);
    assert.equal(parseSegment(bytes).waves[0].file, 'BinC17.wav');
});

test('wave ranges skip lists and padding, clamp the first data chunk and honour offsets', ()=>{
    const nested = chunk('LIST', ascii('INFO'), chunk('data', Uint8Array.of(9)));
    const fmt = chunk('fmt ', Uint8Array.of(1, 0, 2, 0));
    const data = chunk('data', Uint8Array.of(1, 2, 3));
    const file = concat([Uint8Array.of(99), chunk('JUNK', Uint8Array.of(7)),
        chunk('RIFF', ascii('WAVE'), nested, data, fmt, chunk('data', Uint8Array.of(5)))]);
    const wave = parseWave(file.subarray(1));
    assert.ok(wave);
    assert.equal(wave.data.buffer, file.buffer);
    assert.deepEqual([...wave.data], [1, 2, 3]);
    assert.equal(wave.channels, 2);
    assert.equal(wave.bitsPerSample, 0);
    const short = chunk('RIFF', ascii('WAVE'), fmt, data);
    new DataView(short.buffer).setUint32(4, short.length - 10, true);
    assert.deepEqual([...(parseWave(short)?.data ?? [])], [1, 2]);
    assert.equal(parseWave(chunk('RIFF', ascii('WAVE'), nested, fmt)), null);
});

test('split RIFF ranges retain offsets, not full file snapshots', ()=>{
    const file = dmsgSegment([{ file: 'odd.wav', time: 23 }]);
    const memory = new Uint8Array(file.length + 5);
    memory.set(file, 3);
    const port = bufferPort(memory);
    port.view = ()=>assert.fail('joined the input');
    port.contiguous = ()=>null;
    const source = new GuestSpan(port, 3, file.length);
    assert.deepEqual(parseSegment(source), parseSegment(file));
    const wave = wavFile(new Int16Array([1, 7, 11]), { sampleRate: 22050, channels: 1 });
    memory.set(wave, 3);
    const data = parseWave(source.subarray(0, wave.length))?.data;
    assert.ok(data instanceof GuestSpan);
    assert.equal(data.length, 6);
    assert.equal(port.u16(data.address + 4), 11);
});
