/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { decodeAdpcm, keepWave, parseWave } from './wave.js';

/** @param {string} s */
const text = s=>[...s].map(c=>c.charCodeAt(0));
/** @param {number} v */
const le16 = v=>[v & 0xff, v >>> 8 & 0xff];
/** @param {number} v */
const le32 = v=>[v & 0xff, v >>> 8 & 0xff, v >>> 16 & 0xff, v >>> 24 & 0xff];

/** @param {number[]} chunks */
const riff = chunks=>new Uint8Array([
    ...text('RIFF'), ...le32(4 + chunks.length), ...text('WAVE'), ...chunks,
]);

/** @param {string} tag @param {number[]} body */
const chunk = (tag, body)=>[
    ...text(tag), ...le32(body.length), ...body, ...(body.length & 1 ? [0] : []),
];

/** A mono ADPCM format with the standard first coefficient pair only. */
const adpcmFormat = (channels = 1, blockAlign = 16, samplesPerBlock = 20)=>[
    ...le16(2), ...le16(channels), ...le32(22050), ...le32(22050),
    ...le16(blockAlign), ...le16(4), ...le16(32),
    ...le16(samplesPerBlock), ...le16(2),
    ...le16(256), ...le16(0), // predictor 0: the previous sample as it is
    ...le16(512), ...le16(-256 & 0xffff), // predictor 1: linear extrapolation
];

/** WAVEFORMATEX to its bit count, at 8 kHz. @param {number} tag @param {number} channels
 * @param {number} bits @param {number} [block] */
const plain = (tag, channels, bits, block = channels * bits / 8)=>[...le16(tag), ...le16(channels),
    ...le32(8000), ...le32(8000 * block), ...le16(block), ...le16(bits)];

test('PCM comes out as it went in, past an odd-sized chunk and its pad byte', ()=>{
    const fmt = [
        ...le16(1), ...le16(2), ...le32(44100), ...le32(44100 * 4), ...le16(4), ...le16(16),
    ];
    const wave = parseWave(riff([
        ...chunk('fmt ', fmt), ...chunk('LIST', [1, 2, 3]), ...chunk('data', [9, 8, 7, 6]),
    ]));
    assert.ok(wave);
    assert.deepEqual(wave.format, { sampleRate: 44100, channels: 2, bitsPerSample: 16 });
    assert.deepEqual([...wave.pcm], [9, 8, 7, 6]);
});

test('what is not a WAVE, or is a format nothing decodes, is refused', ()=>{
    assert.equal(parseWave(new Uint8Array([1, 2, 3])), null);
    for (const [tag, bits] of [[0x31, 0], [0x55, 0], [1, 12], [3, 64], [6, 16]])
    {
        assert.equal(parseWave(riff([...chunk('fmt ', plain(tag, 1, bits)),
            ...chunk('data', [1, 2])])), null, `tag ${tag}, ${bits} bits`);
    }
});

/**
 * WAVEFORMATEXTENSIBLE: the tag 0xFFFE, then after the 18-byte header the
 * valid bits, the channel mask and the sub-format GUID that names the
 * encoding -- here KSDATAFORMAT_SUBTYPE_PCM or _IEEE_FLOAT, which differ only
 * in their first dword.
 *
 * @param {number} subtype
 */
const extensible = subtype=>[
    ...le16(0xfffe), ...le16(2), ...le32(22050), ...le32(22050 * 4), ...le16(4), ...le16(16),
    ...le16(22), ...le16(16), ...le32(3),
    ...le32(subtype), ...le16(0), ...le16(0x10),
    0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
];

test('an extensible format whose sub-format is PCM is PCM', ()=>{
    const wave = parseWave(riff([
        ...chunk('fmt ', extensible(1)), ...chunk('data', [1, 2, 3, 4]),
    ]));
    assert.ok(wave, 'KSDATAFORMAT_SUBTYPE_PCM');
    assert.deepEqual(wave.format, { sampleRate: 22050, channels: 2, bitsPerSample: 16 });
    assert.deepEqual([...wave.pcm], [1, 2, 3, 4]);
    assert.equal(parseWave(riff([
        ...chunk('fmt ', extensible(3)), ...chunk('data', [1, 2, 3, 4]),
    ])), null, 'KSDATAFORMAT_SUBTYPE_IEEE_FLOAT of 16 bits');
    assert.equal(parseWave(riff([
        ...chunk('fmt ', extensible(1).slice(0, 24)), ...chunk('data', [1, 2, 3, 4]),
    ])), null, 'an extensible header too short to carry its sub-format');
});

test('an ADPCM block opens with its two samples and predicts the rest from them', ()=>{
    // Predictor 0 repeats the previous sample, so a run of zero nibbles holds
    // the level; each nibble then scales the step by the adaptation table's
    // 230/256, floored, and a nibble of +1 adds one of the scaled steps.
    const block = [
        0, // predictor 0
        ...le16(64), // delta
        ...le16(1000), // sample1, the newer
        ...le16(-1000 & 0xffff), // sample2, the older
        0x00, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ];
    const fmt = new Uint8Array(adpcmFormat(1, block.length, 20));
    const pcm = new Int16Array(decodeAdpcm(fmt, new Uint8Array(block)).buffer);
    assert.equal(pcm.length, 20);
    assert.deepEqual([...pcm.subarray(0, 6)], [-1000, 1000, 1000, 1000, 1000 + 51, 1051]);
});

test('stereo nibbles alternate channels, left in the high half of each byte', ()=>{
    const block = [
        0, 0,
        ...le16(16), ...le16(16),
        ...le16(100), ...le16(-100 & 0xffff),
        ...le16(0), ...le16(0),
        0x1f, 0x00,
    ];
    const fmt = new Uint8Array(adpcmFormat(2, block.length, 4));
    const pcm = new Int16Array(decodeAdpcm(fmt, new Uint8Array(block)).buffer);
    // Both channels' older samples, then the newer, then left +1 step and
    // right -1 step, then a held level for each.
    assert.deepEqual([...pcm], [0, 0, 100, -100, 116, -116, 116, -116]);
});

test('an ADPCM WAVE is played as 16-bit PCM at its own rate and channel count', ()=>{
    const block = [0, ...le16(16), ...le16(5), ...le16(6), 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const wave = parseWave(riff([
        ...chunk('fmt ', adpcmFormat(1, 16, 20)), ...chunk('data', block),
    ]));
    assert.ok(wave);
    assert.deepEqual(wave.format, { sampleRate: 22050, channels: 1, bitsPerSample: 16 });
    assert.equal(wave.pcm.length, 40);
    assert.deepEqual([...new Int16Array(wave.pcm.buffer, 0, 3)], [6, 5, 5]);
});

test('a split WAVE decodes to its sole guest block and returns it on a read fault', ()=>{
    const block = [0, ...le16(16), ...le16(5), ...le16(6), 0x21, 0x43];
    const image = riff([...chunk('fmt ', adpcmFormat(1, block.length, 6)),
        ...chunk('data', [...block, ...block])]);
    const memory = new Uint8Array(0x20000);
    const from = 0x10000 - image.length + 5;
    memory.set(image, from);
    const guest = guestOver(memory);
    const answer = 0x400;
    const freed = /** @type {number[]} */ ([]);
    const heap = { allocate: (/** @type {number} */ n)=>{
        assert.equal(n, 24);
        return answer;
    }, free: (/** @type {number} */ at)=>{ freed.push(at); } };
    guest.view = ()=>assert.fail('joined the WAVE input');
    guest.contiguous = ()=>null;
    const wave = keepWave(guest, heap, from, image.length);
    assert.ok(wave);
    assert.deepEqual(memory.subarray(answer, answer + 24), parseWave(image)?.pcm);
    assert.deepEqual(freed, []);
    guest.u8 = ()=>{ throw new Error('ADPCM read'); };
    assert.throws(()=>keepWave(guest, heap, from, image.length), /ADPCM read/);
    assert.deepEqual(freed, [answer]);
});

test('G.711, IMA ADPCM, wide PCM and float are read as Windows\' own codecs read them', ()=>{
    const samples = (/** @type {any} */ wave)=>[...new Int16Array(new Uint8Array(wave.pcm).buffer)];
    const alaw = parseWave(riff([...chunk('fmt ', plain(6, 1, 8)),
        ...chunk('data', [0xd5, 0x55])]));
    assert.deepEqual(alaw?.format, { sampleRate: 8000, channels: 1, bitsPerSample: 16 });
    assert.deepEqual(samples(alaw), [8, -8]);
    const mulaw = riff([...chunk('fmt ', plain(7, 1, 8)), ...chunk('data', [0xff, 0x80, 0])]);
    assert.deepEqual(samples(parseWave(mulaw)), [0, 32124, -32124]);
    // IMA: a sample, its step index, then nibbles low first: at step 7 a code
    // of 0 adds 7 >> 3, one of 7 adds 7 + 3 + 1 besides.
    const ima = parseWave(riff([...chunk('fmt ', [...plain(0x11, 1, 4, 8), ...le16(2), ...le16(9)]),
        ...chunk('data', [...le16(100), 0, 0, 0x70, 0, 0, 0])]));
    assert.deepEqual(samples(ima).slice(0, 3), [100, 100, 111]);
    assert.equal(samples(ima).length, 9);
    // Microsoft ADPCM that names no predictor pairs takes the seven standard ones.
    const bare = parseWave(riff([...chunk('fmt ', plain(2, 1, 4, 8)),
        ...chunk('data', [0, ...le16(16), ...le16(5), ...le16(6), 0])]));
    assert.deepEqual(samples(bare), [6, 5, 5, 5]);
    for (const [tag, bits, float] of /** @type {[number, number, boolean][]} */ (
        [[1, 24, false], [1, 32, false], [3, 32, true]]))
    {
        const wave = parseWave(riff([...chunk('fmt ', plain(tag, 1, bits)),
            ...chunk('data', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])]));
        assert.deepEqual(wave?.format, { sampleRate: 8000, channels: 1, bitsPerSample: bits,
            ...float ? { float } : {} });
        assert.equal(wave?.pcm.length, 12);
    }
});

test('a file read for a sound is the sound, or is given back', ()=>{
    const memory = new Uint8Array(0x1000);
    const guest = guestOver(memory);
    /** @type {number[]} */
    let freed = [];
    const heap = { allocate: ()=>0x800, free: (/** @type {number} */ at)=>void freed.push(at) };
    const kept = (/** @type {number[]} */ format)=>{
        freed = [];
        const image = riff([...chunk('fmt ', format), ...chunk('data', [0xff, 0x80])]);
        memory.set(image, 0x100);
        return keepWave(guest, heap, 0x100, image.length, true);
    };
    const pcm = kept(plain(1, 1, 8));
    assert.deepEqual([pcm?.block, pcm?.at, freed], [0x100, 0x100 + 44, []], 'read where it lies');
    assert.deepEqual([kept(plain(7, 1, 8))?.block, freed], [0x800, [0x100]], 'expanded beside it');
    assert.deepEqual([kept(plain(0x31, 1, 0)), freed], [null, [0x100]]);
});
