/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { createAcmFunctions } from './functions.js';
import { argBytesOf } from '../../../system/signature.js';

/** A flat guest and a callback that records what the manager hands it. */
function fixture(){
    const bytes = new Uint8Array(0x20000);
    const view = new DataView(bytes.buffer);
    /** @type {number[][]} */
    const calls = [];
    const guest = guestOver(bytes);
    const fns = createAcmFunctions({
        guest,
        callGuest: (entry, args)=>{
            calls.push([entry, ...args]);
            return Promise.resolve(1);
        },
        currentThread: ()=>'t',
    });
    /** @param {string} name @param {number[]} args */
    const call = (name, args = [])=>fns[name].handler(args);
    return { bytes, view, fns, calls, call, guest };
}

/**
 * A WAVEFORMATEX at `at`, with the ADPCM formats' samples-per-block after it.
 *
 * @param {DataView} view @param {number} at
 * @param {{ tag: number, channels: number, rate: number, blockAlign: number, bits: number,
 *     samplesPerBlock?: number }} format
 */
function writeFormat(view, at, format){
    view.setUint16(at, format.tag, true);
    view.setUint16(at + 2, format.channels, true);
    view.setUint32(at + 4, format.rate, true);
    view.setUint32(at + 8, format.rate * format.blockAlign, true);
    view.setUint16(at + 12, format.blockAlign, true);
    view.setUint16(at + 14, format.bits, true);
    view.setUint16(at + 16, format.samplesPerBlock === undefined ? 0 : 2, true);
    if (format.samplesPerBlock !== undefined)
    {
        view.setUint16(at + 18, format.samplesPerBlock, true);
    }
}

test('every export pops its stack, and the version is the manager\'s own', ()=>{
    const { fns } = fixture();
    assert.equal(fns.acmGetVersion.handler([]), 0x04000000);
    assert.equal(argBytesOf(fns.acmStreamOpen), 32, 'eight dwords');
    assert.equal(argBytesOf(fns.acmFormatEnumA), 20);
    assert.equal(Object.keys(fns).length, 42);
    for (const [name, entry] of Object.entries(fns))
    {
        assert.ok(Number.isInteger(argBytesOf(entry)), `${name} declares its stack width`);
    }
});

test('the drivers a Windows install has are enumerated, described and opened', async()=>{
    const f = fixture();
    assert.equal(await f.call('acmDriverEnum', [0x7777, 0x55, 0]), 0);
    assert.equal(f.calls.length, 3, 'MS ADPCM, IMA ADPCM and the PCM converter');
    assert.deepEqual(f.calls.map(([, , instance, support])=>[instance, support]),
        [[0x55, 1], [0x55, 1], [0x55, 2]]);
    const ima = f.calls[1][1];

    const DETAILS = 0x1000;
    f.view.setUint32(DETAILS, 920, true);
    assert.equal(f.call('acmDriverDetailsA', [ima, DETAILS, 0]), 0);
    assert.equal(f.view.getUint32(DETAILS + 24, true), 1, 'a codec');
    assert.equal(new TextDecoder().decode(f.bytes.subarray(DETAILS + 40, DETAILS + 59)),
        'Microsoft IMA ADPCM');

    assert.equal(f.call('acmDriverOpen', [0x1400, ima, 0]), 0);
    const opened = f.view.getUint32(0x1400, true);
    assert.equal(f.call('acmMetrics', [opened, 100, 0x1404]), 0);
    assert.equal(f.view.getUint32(0x1404, true), 1, 'DRIVER_SUPPORT of the handle');
    assert.equal(f.call('acmMetrics', [0, 1, 0x1408]), 0);
    assert.equal(f.view.getUint32(0x1408, true), 3, 'three drivers');
    assert.equal(f.call('acmDriverClose', [opened, 0]), 0);
    assert.equal(f.call('acmDriverClose', [opened, 0]), 5, 'closed already');
});

test('an IMA ADPCM block goes through a stream into 16-bit PCM', ()=>{
    const f = fixture();
    const SOURCE = 0x2000;
    const DESTINATION = 0x2100;
    writeFormat(f.view, SOURCE, { tag: 0x11, channels: 1, rate: 22050, blockAlign: 12,
        bits: 4, samplesPerBlock: 17 });
    // With no driver named, room for the largest format any driver lists.
    assert.equal(f.call('acmFormatSuggest', [0, SOURCE, DESTINATION, 18, 0]), 11);
    assert.equal(f.call('acmMetrics', [0, 50, 0x2300]), 0, 'ACM_METRIC_MAX_SIZE_FORMAT');
    const largest = f.view.getUint32(0x2300, true);
    assert.equal(f.call('acmFormatSuggest', [0, SOURCE, DESTINATION, largest, 0]), 0);
    assert.equal(f.view.getUint16(DESTINATION, true), 1, 'PCM');
    assert.equal(f.view.getUint16(DESTINATION + 14, true), 16);
    assert.equal(f.view.getUint32(DESTINATION + 4, true), 22050);

    assert.equal(f.call('acmStreamOpen', [0, 0, SOURCE, DESTINATION, 0, 0, 0, 1]), 0, 'a query');
    assert.equal(f.call('acmStreamOpen', [0x2200, 0, SOURCE, DESTINATION, 0, 0, 0, 0]), 0);
    const stream = f.view.getUint32(0x2200, true);
    assert.equal(f.call('acmStreamSize', [stream, 24, 0x2204, 0]), 0);
    assert.equal(f.view.getUint32(0x2204, true), 2 * 17 * 2, 'two blocks, 17 samples each');

    const HEADER = 0x3000;
    const IN = 0x3100;
    const OUT = 0x3200;
    f.view.setInt16(IN, 100, true);
    f.bytes[IN + 4] = 0x07;
    f.view.setUint32(HEADER, 84, true);
    f.view.setUint32(HEADER + 12, IN, true);
    f.view.setUint32(HEADER + 16, 12, true);
    f.view.setUint32(HEADER + 28, OUT, true);
    f.view.setUint32(HEADER + 32, 0x100, true);
    assert.equal(f.call('acmStreamConvert', [stream, HEADER, 0]), 0x202, 'not prepared');
    assert.equal(f.call('acmStreamPrepareHeader', [stream, HEADER, 0]), 0);
    assert.equal(f.call('acmStreamConvert', [stream, HEADER, 0]), 0);
    assert.equal(f.view.getUint32(HEADER + 20, true), 12, 'the block was used');
    assert.equal(f.view.getUint32(HEADER + 36, true), 34, '17 samples written');
    assert.equal(f.view.getInt16(OUT, true), 100);
    assert.equal(f.view.getInt16(OUT + 2, true), 111);
    assert.ok((f.view.getUint32(HEADER + 4, true) & 0x10000) !== 0, 'done');
    assert.equal(f.call('acmStreamUnprepareHeader', [stream, HEADER, 0]), 0);
    assert.equal(f.call('acmStreamClose', [stream, 0]), 0);
});

test('what no driver here can do is refused as Windows refuses it', ()=>{
    const f = fixture();
    writeFormat(f.view, 0x2000, { tag: 1, channels: 2, rate: 44100, blockAlign: 4, bits: 16 });
    writeFormat(f.view, 0x2100, { tag: 0x11, channels: 2, rate: 44100, blockAlign: 2048,
        bits: 4, samplesPerBlock: 2041 });
    assert.equal(f.call('acmStreamOpen', [0x2200, 0, 0x2000, 0x2100, 0, 0, 0, 0]), 0x200,
        'encoding is not done here');
    writeFormat(f.view, 0x2100, { tag: 0x11, channels: 2, rate: 22050, blockAlign: 2048,
        bits: 4, samplesPerBlock: 2041 });
    writeFormat(f.view, 0x2000, { tag: 1, channels: 2, rate: 44100, blockAlign: 4, bits: 16 });
    assert.equal(f.call('acmStreamOpen', [0x2200, 0, 0x2100, 0x2000, 0, 0, 0, 0]), 0x200,
        'nor does a codec change the rate on the way');
    writeFormat(f.view, 0x2000, { tag: 1, channels: 2, rate: 44100, blockAlign: 4, bits: 16 });
    writeFormat(f.view, 0x2100, { tag: 1, channels: 1, rate: 44100, blockAlign: 1, bits: 8 });
    assert.equal(f.call('acmStreamOpen', [0x2200, 0, 0x2000, 0x2100, 0, 0, 0, 0]), 0,
        'a change of width and channels is');
});

test('a driver\'s formats of one tag go to the callback with their details filled', async()=>{
    const f = fixture();
    await f.call('acmDriverEnum', [0x7777, 0, 0]);
    const ima = f.calls[1][1];
    f.calls.length = 0;
    assert.equal(f.call('acmDriverOpen', [0x1400, ima, 0]), 0);
    const opened = f.view.getUint32(0x1400, true);
    const DETAILS = 0x1800;
    const FORMAT = 0x1900;
    f.view.setUint32(DETAILS, 152, true);
    f.view.setUint32(DETAILS + 16, FORMAT, true);
    f.view.setUint32(DETAILS + 20, 50, true);
    f.view.setUint16(FORMAT, 0x11, true);
    assert.equal(await f.call('acmFormatEnumA', [opened, DETAILS, 0x8888, 0x99, 0x10000]), 0);
    assert.equal(f.calls.length, 8, 'four rates, mono and stereo');
    assert.ok(f.calls.every(([entry, id, details, instance])=>entry === 0x8888 && id === ima
        && details === DETAILS && instance === 0x99));
    // The last one stays in the caller's structure: 44.1 kHz stereo.
    assert.equal(f.view.getUint16(FORMAT, true), 0x11);
    assert.equal(f.view.getUint16(FORMAT + 2, true), 2);
    assert.equal(f.view.getUint32(FORMAT + 4, true), 44100);
    assert.equal(f.view.getUint16(FORMAT + 12, true), 2048);
    assert.equal(f.view.getUint16(FORMAT + 18, true), 2041, 'samples per block');
});

test('the PCM converter changes the rate, joining one piece to the next', ()=>{
    const f = fixture();
    writeFormat(f.view, 0x2000, { tag: 1, channels: 1, rate: 8000, blockAlign: 2, bits: 16 });
    writeFormat(f.view, 0x2100, { tag: 1, channels: 2, rate: 16000, blockAlign: 4, bits: 16 });
    assert.equal(f.call('acmStreamOpen', [0x2200, 0, 0x2000, 0x2100, 0, 0, 0, 0]), 0);
    const stream = f.view.getUint32(0x2200, true);
    assert.equal(f.call('acmStreamSize', [stream, 8, 0x2204, 0]), 0);
    assert.equal(f.view.getUint32(0x2204, true), 8 * 4, 'four frames become eight, stereo');
    const HEADER = 0x3000;
    const IN = 0x3100;
    const OUT = 0x3200;
    /** @param {number[]} samples */
    const convert = samples=>{
        samples.forEach((value, index)=>f.view.setInt16(IN + index * 2, value, true));
        f.view.setUint32(HEADER, 84, true);
        f.view.setUint32(HEADER + 4, 0, true);
        f.view.setUint32(HEADER + 12, IN, true);
        f.view.setUint32(HEADER + 16, samples.length * 2, true);
        f.view.setUint32(HEADER + 28, OUT, true);
        f.view.setUint32(HEADER + 32, 0x100, true);
        assert.equal(f.call('acmStreamPrepareHeader', [stream, HEADER, 0]), 0);
        assert.equal(f.call('acmStreamConvert', [stream, HEADER, 0]), 0);
        const written = f.view.getUint32(HEADER + 36, true) / 4;
        return Array.from({ length: written }, (_, frame)=>f.view.getInt16(OUT + frame * 4, true));
    };
    // Each source frame held, never blended: what Windows' converter gives.
    assert.deepEqual(convert([0, 100, 200, 300]), [0, 0, 100, 100, 200, 200, 300, 300]);
    assert.equal(f.view.getUint32(HEADER + 20, true), 8, 'the whole piece was taken');
    assert.deepEqual(convert([400, 500]), [400, 400, 500, 500], 'joined at the seam');
});

test('a codec another layer installs is a driver like Windows\' own', async()=>{
    const bytes = new Uint8Array(0x20000);
    const view = new DataView(bytes.buffer);
    /** @type {number[][]} */
    const calls = [];
    let closed = 0;
    /** @type {import('./functions.js').AcmCodec} */
    const codec = {
        tag: 0x55, short: 'MPEG Layer-3 Codec', long: 'MPEG Layer-3', comp: 'l3ac',
        tagName: 'MPEG Layer-3', formats: [],
        converts: (from, to)=>to.tag === 1 && to.rate === from.rate,
        // It reads and writes the guest itself, where the buffers lie.
        open: ()=>({
            convert: (sourceAt, sourceLength, destinationAt, room)=>{
                bytes.fill(7, destinationAt, destinationAt + Math.min(room, 8));
                return { consumed: sourceLength, produced: Math.min(room, 8) };
            },
            size: bytesIn=>bytesIn * 10,
            close: ()=>{
                closed++;
            },
        }),
    };
    const guest = guestOver(bytes);
    const fns = createAcmFunctions({
        guest,
        callGuest: (entry, args)=>{
            calls.push([entry, ...args]);
            return Promise.resolve(1);
        },
        currentThread: ()=>'t',
        codecs: ()=>[codec],
    });
    await fns.acmDriverEnum.handler([0x9000, 0, 0]);
    assert.deepEqual(calls.map(([, id])=>id), [0x41c00001, 0x41c00002, 0x41c00003, 0x41c00004]);
    fns.acmMetrics.handler([0, 1, 0x100]);
    assert.equal(view.getUint32(0x100, true), 4, 'ACM_METRIC_COUNT_DRIVERS');

    const SOURCE = 0x200;
    const DESTINATION = 0x300;
    const HANDLE = 0x400;
    writeFormat(view, SOURCE, { tag: 0x55, channels: 2, rate: 22050, blockAlign: 1, bits: 0 });
    writeFormat(view, DESTINATION, { tag: 1, channels: 2, rate: 22050, blockAlign: 4, bits: 16 });
    assert.equal(fns.acmStreamOpen.handler([HANDLE, 0, SOURCE, DESTINATION, 0, 0, 0, 0]), 0);
    const stream = view.getUint32(HANDLE, true);
    fns.acmStreamSize.handler([stream, 100, 0x404, 0]);
    assert.equal(view.getUint32(0x404, true), 1000, 'the codec says how much');

    const HEADER = 0x500;
    view.setUint32(HEADER, 84, true);
    view.setUint32(HEADER + 12, 0x1000, true);
    view.setUint32(HEADER + 16, 5, true);
    view.setUint32(HEADER + 28, 0x2000, true);
    view.setUint32(HEADER + 32, 64, true);
    assert.equal(fns.acmStreamPrepareHeader.handler([stream, HEADER, 0]), 0);
    assert.equal(fns.acmStreamConvert.handler([stream, HEADER, 0]), 0);
    assert.equal(view.getUint32(HEADER + 20, true), 5, 'cbSrcLengthUsed');
    assert.equal(view.getUint32(HEADER + 36, true), 8, 'cbDstLengthUsed');
    assert.equal(bytes[0x2000], 7);
    assert.equal(fns.acmStreamClose.handler([stream, 0]), 0);
    assert.equal(closed, 1, 'closing the stream lets the codec give back what it holds');
    writeFormat(view, DESTINATION, { tag: 1, channels: 2, rate: 44100, blockAlign: 4, bits: 16 });
    assert.equal(fns.acmStreamOpen.handler([HANDLE, 0, SOURCE, DESTINATION, 0, 0, 0, 1]), 0x200,
        'what the codec cannot do is ACMERR_NOTPOSSIBLE');
});

test('the source a destination is asked for converts into it, and a destination too small for '
    + 'any of it is refused', ()=>{
    // ACM_STREAMSIZEF_DESTINATION: a caller sizes its source from the room it
    // has and feeds that much each time; what it is told must fit.
    const f = fixture();
    writeFormat(f.view, 0x2000, { tag: 0x11, channels: 1, rate: 22050, blockAlign: 12,
        bits: 4, samplesPerBlock: 17 });
    writeFormat(f.view, 0x2100, { tag: 1, channels: 1, rate: 22050, blockAlign: 2, bits: 16 });
    assert.equal(f.call('acmStreamOpen', [0x2200, 0, 0x2000, 0x2100, 0, 0, 0, 0]), 0);
    const adpcm = f.view.getUint32(0x2200, true);
    assert.equal(f.call('acmStreamSize', [adpcm, 100, 0x2204, 1]), 0);
    assert.equal(f.view.getUint32(0x2204, true), 2 * 12, 'two blocks of 34 bytes fit in 100');
    assert.equal(f.call('acmStreamSize', [adpcm, 20, 0x2204, 1]), 0x200,
        'ACMERR_NOTPOSSIBLE: not one block fits');

    writeFormat(f.view, 0x2000, { tag: 1, channels: 1, rate: 8000, blockAlign: 2, bits: 16 });
    writeFormat(f.view, 0x2100, { tag: 1, channels: 2, rate: 16000, blockAlign: 4, bits: 16 });
    assert.equal(f.call('acmStreamOpen', [0x2200, 0, 0x2000, 0x2100, 0, 0, 0, 0]), 0);
    const pcm = f.view.getUint32(0x2200, true);
    assert.equal(f.call('acmStreamSize', [pcm, 30, 0x2204, 1]), 0);
    const source = f.view.getUint32(0x2204, true);
    assert.equal(source, 3 * 2, 'three frames become six, of the seven 30 bytes hold');
    const HEADER = 0x3000;
    f.view.setUint32(HEADER, 84, true);
    f.view.setUint32(HEADER + 12, 0x3100, true);
    f.view.setUint32(HEADER + 16, source, true);
    f.view.setUint32(HEADER + 28, 0x3200, true);
    f.view.setUint32(HEADER + 32, 30, true);
    assert.equal(f.call('acmStreamPrepareHeader', [pcm, HEADER, 0]), 0);
    assert.equal(f.call('acmStreamConvert', [pcm, HEADER, 0]), 0);
    assert.equal(f.view.getUint32(HEADER + 20, true), source, 'all of the source used');
    assert.ok(f.view.getUint32(HEADER + 36, true) <= 30, 'into the room there was');
});

test('a conversion reads the source and writes the samples where they lie', ()=>{
    // The program's sound is never copied into an array of the host's: a block
    // is read in place, a sample written straight to the destination.
    const f = fixture();
    const SOURCE = 0x2000;
    const DESTINATION = 0x2100;
    const HEADER = 0x3000;
    const IN = 0x3100;
    const OUT = 0x3200;
    /** @param {number} stream @param {number} length @param {number} room */
    const convert = (stream, length, room)=>{
        f.view.setUint32(HEADER, 84, true);
        f.view.setUint32(HEADER + 4, 0, true);
        f.view.setUint32(HEADER + 12, IN, true);
        f.view.setUint32(HEADER + 16, length, true);
        f.view.setUint32(HEADER + 28, OUT, true);
        f.view.setUint32(HEADER + 32, room, true);
        assert.equal(f.call('acmStreamPrepareHeader', [stream, HEADER, 0]), 0);
        assert.equal(f.call('acmStreamConvert', [stream, HEADER, 0]), 0);
        return f.view.getUint32(HEADER + 36, true);
    };
    writeFormat(f.view, SOURCE, { tag: 0x11, channels: 1, rate: 22050, blockAlign: 12,
        bits: 4, samplesPerBlock: 17 });
    writeFormat(f.view, DESTINATION, { tag: 1, channels: 1, rate: 22050, blockAlign: 2,
        bits: 16 });
    assert.equal(f.call('acmStreamOpen', [0x2200, 0, SOURCE, DESTINATION, 0, 0, 0, 0]), 0);
    const adpcm = f.view.getUint32(0x2200, true);
    writeFormat(f.view, SOURCE, { tag: 1, channels: 1, rate: 8000, blockAlign: 2, bits: 16 });
    writeFormat(f.view, DESTINATION, { tag: 1, channels: 2, rate: 16000, blockAlign: 4,
        bits: 16 });
    assert.equal(f.call('acmStreamOpen', [0x2200, 0, SOURCE, DESTINATION, 0, 0, 0, 0]), 0);
    const pcm = f.view.getUint32(0x2200, true);
    f.view.setInt16(IN, 100, true);
    f.bytes[IN + 4] = 0x07;
    f.view.setInt16(IN + 6, 7, true);
    f.view.setInt16(IN + 8, -7, true);

    const port = /** @type {any} */ (f.guest);
    port.snapshot = ()=>assert.fail('the source copied out');
    const setBytes = port.setBytes;
    port.setBytes = (/** @type {number} */ at, /** @type {Uint8Array} */ bytes)=>{
        assert.equal(bytes.buffer, f.bytes.buffer, 'only the guest\'s own bytes written back');
        return setBytes(at, bytes);
    };
    assert.equal(convert(adpcm, 12, 0x100), 34, '17 samples written');
    assert.deepEqual([f.view.getInt16(OUT, true), f.view.getInt16(OUT + 2, true)], [100, 111]);
    assert.equal(convert(pcm, 6, 0x100), 24, 'three frames become six, two channels each');
    assert.deepEqual([0, 1, 2, 3].map(i=>f.view.getInt16(OUT + i * 2, true)), [100, 100, 100, 100]);
});

test('each driver suggests what it converts; with none named, an unknown tag has no driver', ()=>{
    const f = fixture();
    const [adpcm, , converter] = [0x41c00001, 0x41c00002, 0x41c00003];
    const SOURCE = 0x2000;
    const DESTINATION = 0x2100;
    writeFormat(f.view, SOURCE, { tag: 1, channels: 1, rate: 8000, blockAlign: 2, bits: 16 });
    assert.equal(f.call('acmDriverOpen', [0x2200, adpcm, 0]), 0);
    const codec = f.view.getUint32(0x2200, true);
    assert.equal(f.call('acmDriverOpen', [0x2200, converter, 0]), 0);
    const pcm = f.view.getUint32(0x2200, true);
    assert.equal(f.call('acmFormatSuggest', [codec, SOURCE, DESTINATION, 50, 0]), 0x200,
        'the ADPCM codec here decodes only');
    assert.equal(f.call('acmFormatSuggest', [pcm, SOURCE, DESTINATION, 16, 0]), 0,
        'PCM to PCM, in a PCMWAVEFORMAT of room');
    f.view.setUint16(DESTINATION, 1, true);
    assert.equal(f.call('acmFormatSuggest', [codec, SOURCE, DESTINATION, 50, 0x10000]), 0x200,
        'only the converter turns PCM into PCM');
    assert.equal(f.call('acmFormatSuggest', [pcm, SOURCE, DESTINATION, 16, 0xffffffff]), 10,
        'MMSYSERR_INVALFLAG');
    f.view.setUint16(SOURCE, 0xbeef, true);
    assert.equal(f.call('acmFormatSuggest', [0, SOURCE, DESTINATION, 50, 0]), 6,
        'MMSYSERR_NODRIVER: no driver lists the tag');
});

test('a handle is judged before a pointer, a structure before flags, flags before the work', ()=>{
    const f = fixture();
    assert.equal(f.call('acmMetrics', [1, 2, 0]), 5, 'a bad object, then the null pointer');
    assert.equal(f.call('acmMetrics', [1, 2, 0x2000]), 5, 'counts too');
    assert.equal(f.call('acmDriverDetailsA', [1, 0, 0]), 11, 'no structure, whatever the handle');
    f.view.setUint32(0x2000, 4, true);
    assert.equal(f.call('acmDriverDetailsA', [0x41c00001, 0x2000, 0]), 0,
        'a structure of four bytes takes its size and nothing more');
    assert.equal(f.view.getUint32(0x2000, true), 4);
    assert.equal(f.call('acmDriverDetailsA', [0x41c00001, 0x2000, 1]), 10);
    assert.equal(f.call('acmDriverOpen', [0x2200, 0x41c00003, 0]), 0);
    const opened = f.view.getUint32(0x2200, true);
    assert.equal(f.call('acmDriverID', [opened, 0x2204, 1]), 10);
    assert.equal(f.call('acmDriverClose', [opened, 1]), 10);
    assert.equal(f.call('acmDriverClose', [opened, 0]), 0);
});

test('a driver\'s tags are enumerated to the program, each with its largest format', async()=>{
    const f = fixture();
    const DETAILS = 0x1000;
    f.view.setUint32(DETAILS, 24 + 48 - 1, true);
    assert.equal(f.call('acmFormatTagEnumA', [0, DETAILS, 0x7777, 9, 0]), 11, 'a short structure');
    f.view.setUint32(DETAILS, 24 + 48, true);
    assert.equal(f.call('acmFormatTagEnumA', [0, DETAILS, 0x7777, 9, 1]), 10);
    assert.equal(await f.call('acmFormatTagEnumA', [0x41c00003, DETAILS, 0x7777, 9, 0]), 0);
    assert.deepEqual(f.calls, [[0x7777, 0x41c00003, DETAILS, 9, 2]], 'the converter has PCM alone');
    assert.equal(f.view.getUint32(DETAILS + 8, true), 1, 'WAVE_FORMAT_PCM');
    assert.equal(f.view.getUint32(DETAILS + 12, true), 16, 'a PCMWAVEFORMAT');
});

test('the PCM converter adds two channels into one, saturated, and holds a frame going down', ()=>{
    const f = fixture();
    writeFormat(f.view, 0x2000, { tag: 1, channels: 2, rate: 22050, blockAlign: 4, bits: 16 });
    writeFormat(f.view, 0x2100, { tag: 1, channels: 1, rate: 8000, blockAlign: 2, bits: 16 });
    assert.equal(f.call('acmStreamOpen', [0x2200, 0, 0x2000, 0x2100, 0, 0, 0, 0]), 0);
    const stream = f.view.getUint32(0x2200, true);
    const IN = 0x3100;
    for (let frame = 0; frame < 8; frame++)
    {
        f.view.setInt16(IN + frame * 4, frame * 1000, true);
        f.view.setInt16(IN + frame * 4 + 2, frame === 6 ? 30000 : 1, true);
    }
    f.view.setUint32(0x3000, 84, true);
    f.view.setUint32(0x3000 + 12, IN, true);
    f.view.setUint32(0x3000 + 16, 32, true);
    f.view.setUint32(0x3000 + 28, 0x3200, true);
    f.view.setUint32(0x3000 + 32, 0x100, true);
    assert.equal(f.call('acmStreamPrepareHeader', [stream, 0x3000, 0]), 0);
    assert.equal(f.call('acmStreamConvert', [stream, 0x3000, 0]), 0);
    // Output frame j holds source frame floor((j + 1/2) * 22050 / 8000): 1, 4, 6.
    const out = [0, 1, 2].map(frame=>f.view.getInt16(0x3200 + frame * 2, true));
    assert.deepEqual(out, [1001, 4001, 32767], 'the last one saturated');
    assert.equal(f.view.getUint32(0x3000 + 36, true), 6, 'three frames');
});

test('past 4 GiB a 64-bit caller gets its handles, details and stream header whole', async()=>{
    const origin = 2 ** 32 + 0x100000;
    const bytes = new Uint8Array(0x4000);
    const view = new DataView(bytes.buffer);
    const guest = guestOver(bytes, 8, [], 0, origin);
    /** @type {number[][]} */
    const calls = [];
    const fns = createAcmFunctions({ guest, currentThread: ()=>'t', callGuest: (entry, args)=>{
        calls.push([entry, ...args]);
        return Promise.resolve(1);
    } });
    /** @param {string} name @param {number[]} args */
    const call = (name, args)=>fns[name].handler(args);
    const at = (/** @type {number} */ offset)=>origin + offset;
    bytes.fill(0xaa);
    assert.equal(call('acmDriverOpen', [at(0x100), 0x41c00002, 0]), 0);
    const opened = guest.ptr(at(0x100));
    assert.ok(opened < 2 ** 32, 'HACMDRIVER written whole');
    assert.equal(call('acmDriverID', [opened, at(0x108), 0]), 0);
    assert.equal(guest.ptr(at(0x108)), 0x41c00002, 'HACMDRIVERID written whole');

    // ACMFORMATDETAILSA at 8 bytes: pwfx at 16, cbwfx at 24, szFormat at 28.
    const details = at(0x200);
    const format = at(0x400);
    guest.fill(details, 0, 160);
    guest.set32(details, 160);
    guest.setPtr(details + 16, format);
    guest.set32(details + 24, 50);
    guest.set16(format, 0x11);
    assert.equal(await call('acmFormatEnumA', [opened, details, at(0x3800), at(0x900), 0x10000]),
        0);
    assert.deepEqual([calls[0][0], ...calls[0].slice(2, 4)], [at(0x3800), details, at(0x900)],
        'the callback called and given them whole');
    assert.equal(guest.u32(format + 4), 44100);
    assert.equal(guest.cstr(details + 28).length > 0, true, 'the name after cbwfx');

    writeFormat(view, 0x1000, { tag: 1, channels: 1, rate: 8000, blockAlign: 2, bits: 16 });
    writeFormat(view, 0x1100, { tag: 1, channels: 1, rate: 8000, blockAlign: 2, bits: 16 });
    assert.equal(call('acmStreamOpen', [at(0x1200), 0, at(0x1000), at(0x1100), 0, 0, 0, 0]), 0);
    const stream = guest.ptr(at(0x1200));
    assert.ok(stream < 2 ** 32, 'HACMSTREAM written whole');
    // ACMSTREAMHEADER at 8 bytes: 128 of them, the buffers' pointers at 16 and 40.
    const header = at(0x2000);
    guest.fill(header, 0, 128);
    guest.set32(header, 128);
    guest.setPtr(header + 16, at(0x2100));
    guest.set32(header + 24, 4);
    guest.set32s(at(0x2100), [0x00640000]);
    guest.setPtr(header + 40, at(0x2200));
    guest.set32(header + 48, 0x100);
    assert.equal(call('acmStreamPrepareHeader', [stream, header, 0]), 0);
    assert.equal(call('acmStreamConvert', [stream, header, 0]), 0);
    assert.equal(guest.u32(header + 52), 4, 'cbDstLengthUsed');
    assert.equal(guest.u32(at(0x2200)), 0x00640000);
});
