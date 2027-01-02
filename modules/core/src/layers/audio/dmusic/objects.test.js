/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { soundRun } from '../output/sound.fixture.js';
import { guestOver, heapGuest, heapOver, piecesVolume } from '../../win32/common/guest.fixture.js';
import { withFile } from '../../win32/kernel32/vfs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createComObject } from '../../win32/ole32/objects.js';
import { parseGuid } from '../../../system/guid.js';
import { createDirectMusic } from './objects.js';
import { frameConfigurations, makeStream } from '../asi/layer3-frames.fixture.js';
import { decodeLayer3, decodeLayer3Frame } from '../asi/layer3.fixture.js';
import { LAYER3_STATE_BYTES } from '../asi/layer3.js';
import { WaveStore } from './waves.js';
import { ascii, chunk, dmsgSegment, wavFile, segmentWithWave } from './test-fixtures.js';
import * as ids from './ids.js';
import { liesIn } from '../../../system/buffer-now.js';

const OBJECTDESC = ids.DMUS_OBJECTDESC.at(4);
const NOTIFICATION = ids.DMUS_NOTIFICATION_PMSG.at(4);

const S_OK = 0;
const S_FALSE = 1;
const E_POINTER = 0x80004003 | 0;
const E_INVALIDARG = 0x80070057 | 0;

/** A guest address space with a bump allocator, for the descriptors a call writes. */
function arena(){
    const ram = new Uint8Array(1 << 20);
    let next = 0x10000;
    return {
        ram,
        /** @param {number} bytes @returns {number} */
        alloc(bytes){
            next = (next + 15) & ~15;
            const at = next;
            next += bytes;
            return at;
        },
        /** @param {number} address @returns {number} */
        readU32(address){
            return new DataView(ram.buffer).getUint32(address, true);
        },
        /** @param {number} address @param {number} value */
        writeU32(address, value){
            new DataView(ram.buffer).setUint32(address, value >>> 0, true);
        },
        /** @param {number} address @param {Uint8Array} bytes */
        writeBytes(address, bytes){
            ram.set(bytes, address);
        },
        /** @param {number} address @param {string} text */
        writeWide(address, text){
            for (let at = 0; at < text.length; at++)
            {
                new DataView(ram.buffer).setUint16(address + at * 2, text.charCodeAt(at), true);
            }
            new DataView(ram.buffer).setUint16(address + text.length * 2, 0, true);
        },
        /** @param {number} address @param {string} guid */
        writeGuid(address, guid){
            const bytes = parseGuid(guid);
            assert.ok(bytes);
            ram.set(/** @type {Uint8Array} */ (bytes), address);
        },
    };
}

/** A mixer that remembers every track it opened. */
function mixer(){
    /** @type {any[]} */
    const tracks = [];
    return {
        tracks,
        open(/** @type {any} */ format){
            const track = { format, gain: 1, closed: false, bytes: 0,
                /** @param {Uint8Array} data */
                write(data){ track.bytes += data.length; },
                close(){ track.closed = true; } };
            tracks.push(track);
            return track;
        },
    };
}

/**
 * A test rig with a guest memory, a mixer and the files the loader reads.
 *
 * @param {(host: any, space: ReturnType<typeof arena>) => void} [configure]
 *     Edits the host the module is made with -- the stream reader, the
 *     allocator -- before it exists.
 */
function rig(configure){
    const space = arena();
    const out = mixer();
    const time = { at: 1000 };
    /** @type {Map<string, Uint8Array>} */
    const files = new Map();
    /** Events the performance set, in order. @type {number[]} */
    const signals = [];
    /** @type {{ api: string, detail: string }[]} */
    const divergences = [];
    // One pointer per object and interface, as the bridge's publisher gives:
    // the same interface asked for twice is the same pointer, which is how a
    // program and this engine agree on identity.
    /** @type {Map<any, Map<string, number>>} */
    const published = new Map();
    let pointer = 0x20000000;
    const host = /** @type {any} */ ({
        registry: {},
        run: soundRun,
        guest: guestOver(space.ram),
        publishInterface: (/** @type {any} */ object, /** @type {string} */ iid)=>{
            let byInterface = published.get(object);
            if (!byInterface)
            {
                byInterface = new Map();
                published.set(object, byInterface);
            }
            if (!byInterface.has(iid))
            {
                byInterface.set(iid, pointer++);
            }
            return byInterface.get(iid);
        },
        output: ()=>out,
        now: ()=>time.at,
        signal: (/** @type {number} */ handle)=>signals.push(handle),
        allocate: (/** @type {number} */ bytes)=>space.alloc(bytes),
        free: ()=>{},
        withFile: async(/** @type {string} */ path,
            /** @type {(bytes: Uint8Array) => any} */ use)=>
        {
            const held = files.get(path) ?? files.get(path.toLowerCase());
            return held ? await use(held) : null;
        },
        divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>{
            divergences.push({ api, detail });
        },
    });
    configure?.(host, space);
    const dm = createDirectMusic(host);
    return { space, out, time, files, signals, divergences, host, dm };
}

/**
 * @param {any} object @param {string} iid @param {string} name @param {number[]} args
 */
function call(object, iid, name, args){
    const record = object.interfaceFor(iid);
    assert.ok(record, `${iid} is not on this object`);
    const method = record.methods.find((/** @type {any} */ m)=>m.name === name);
    assert.ok(method, `${name} is not in this interface`);
    return method.invoke(object, args);
}

/**
 * @param {any} host @param {ReturnType<typeof arena>} space
 * @param {any} object @param {Uint8Array} bytes
 */
async function loadWave(host, space, object, bytes){
    const previous = host.callGuest;
    const stream = space.alloc(4);
    const methods = space.alloc(24);
    space.writeU32(stream, methods);
    space.writeU32(methods + 12, 1);
    let at = 0;
    host.callGuest = async(/** @type {number} */ _, /** @type {number[]} */ args)=>{
        const got = Math.min(args[2], bytes.length - at);
        space.writeBytes(args[1], bytes.subarray(at, at + got));
        space.writeU32(args[3], got);
        at += got;
        return got < args[2] ? S_FALSE : S_OK;
    };
    try
    {
        assert.equal(await call(object, ids.IID_IPERSIST_STREAM, 'Load', [stream]), S_OK);
    }
    finally
    {
        host.callGuest = previous;
    }
}

test('with no sound device - no room for the output - InitAudio and Init answer'
    + ' DSERR_NODRIVER, as the DirectSound device they make is none', async()=>{
    let device = false;
    const { space, dm } = rig(host=>{
        host.device = ()=>device;
    });
    const performance = createComObject(ids.CLSID_DIRECTMUSIC_PERFORMANCE, dm.performance());
    const musicOut = space.alloc(4);
    const DSERR_NODRIVER = 0x88780078 | 0;
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8, 'InitAudio',
        [musicOut, 0, 0, 5, 128, 0xffffffff, 0]), DSERR_NODRIVER);
    assert.equal(space.readU32(musicOut), 0, 'nothing handed back');
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE, 'Init', [0, 0, 0]),
        DSERR_NODRIVER);
    device = true;
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8, 'InitAudio',
        [musicOut, 0, 0, 5, 128, 0xffffffff, 0]), S_OK);
});

test('InitAudio makes a performance, a default path and a DirectMusic object', async()=>{
    const { space, dm } = rig();
    const performance = createComObject(ids.CLSID_DIRECTMUSIC_PERFORMANCE, dm.performance());
    const musicOut = space.alloc(4);
    const soundOut = space.alloc(4);
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8, 'InitAudio',
        [musicOut, soundOut, 0, 5, 128, 0xffffffff, 0]), S_OK);
    assert.notEqual(space.readU32(musicOut), 0, 'a DirectMusic object was handed back');
    assert.equal(space.readU32(soundOut), 0, 'DirectSound is another layer to make');

    const pathOut = space.alloc(4);
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8,
        'CreateStandardAudioPath', [5, 128, 1, pathOut]), S_OK);
    assert.notEqual(space.readU32(pathOut), 0);

    const defaultOut = space.alloc(4);
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8,
        'GetDefaultAudioPath', [defaultOut]), S_OK);
    assert.notEqual(space.readU32(defaultOut), 0);
});

test('the loader reads a segment from memory and its wave plays through the mixer', async()=>{
    const { space, out, files, dm } = rig();
    const { segment, wave } = segmentWithWave();
    files.set('a.wav', wave);
    const loader = createComObject(ids.CLSID_DIRECTMUSIC_LOADER, dm.loader());
    const performance = createComObject(ids.CLSID_DIRECTMUSIC_PERFORMANCE, dm.performance());

    const block = space.alloc(segment.length);
    space.writeBytes(block, segment);
    const desc = space.alloc(OBJECTDESC.SIZE);
    space.writeU32(desc + OBJECTDESC.dwSize, OBJECTDESC.SIZE);
    space.writeU32(desc + OBJECTDESC.dwValidData,
        ids.DMUS_OBJ.CLASS | ids.DMUS_OBJ.MEMORY);
    space.writeGuid(desc + OBJECTDESC.guidClass, ids.CLSID_DIRECTMUSIC_SEGMENT);
    space.writeU32(desc + OBJECTDESC.llMemLength, segment.length);
    space.writeU32(desc + OBJECTDESC.pbMemData, block);

    const segmentOut = space.alloc(4);
    assert.equal(await call(loader, ids.IID_DIRECTMUSIC_LOADER8, 'GetObject',
        [desc, 0, segmentOut]), S_OK);
    const segmentPointer = space.readU32(segmentOut);
    assert.notEqual(segmentPointer, 0);

    const stateOut = space.alloc(4);
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8, 'PlaySegmentEx',
        [segmentPointer, 0, 0, 0, 0, 0, stateOut, 0, 0]), S_OK);
    assert.notEqual(space.readU32(stateOut), 0, 'a play state was handed back');
    assert.equal(out.tracks.length, 1, 'the wave became one mixer track');
    assert.equal(out.tracks[0].format.sampleRate, 1000);
    assert.equal(out.tracks[0].bytes, 4000, 'the PCM samples crossed to the mixer');
    assert.equal(dm.diagnostics().playing, 1);
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8, 'IsPlaying',
        [segmentPointer, 0]), S_OK);

    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8, 'StopEx',
        [segmentPointer, 0, 0, 0]), S_OK);
    assert.equal(out.tracks[0].closed, true);
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8, 'IsPlaying',
        [segmentPointer, 0]), S_FALSE);
});

test('a wave past a mebibyte is read into the heap, held while it decodes, then let go', async()=>{
    // DirectMusic's loader reads a file through its stream into the process:
    // the volume hands it in pieces, never whole into a host array. No room
    // for it is said, and the wave left silent.
    const samples = new Int16Array((1 << 19) + 100).map((_, at)=>at & 0x7fff);
    const { segment, wave } = { ...segmentWithWave(), wave: wavFile(samples,
        { sampleRate: 1000, channels: 1 }) };
    const memory = new Uint8Array(4 << 20);
    const heap = heapOver(0x1000, memory.length);
    const volume = piecesVolume({ 'a.wav': wave });
    const { space, out, divergences, dm } = rig(host=>{
        host.withFile = (/** @type {string} */ path,
            /** @type {(bytes: Uint8Array) => any} */ use)=>withFile(volume,
            { heap, guest: heapGuest(memory) }, path, use);
    });
    const loader = createComObject(ids.CLSID_DIRECTMUSIC_LOADER, dm.loader());
    const performance = createComObject(ids.CLSID_DIRECTMUSIC_PERFORMANCE, dm.performance());
    const block = space.alloc(segment.length);
    space.writeBytes(block, segment);
    const desc = space.alloc(OBJECTDESC.SIZE);
    space.writeU32(desc + OBJECTDESC.dwSize, OBJECTDESC.SIZE);
    space.writeU32(desc + OBJECTDESC.dwValidData,
        ids.DMUS_OBJ.CLASS | ids.DMUS_OBJ.MEMORY);
    space.writeGuid(desc + OBJECTDESC.guidClass, ids.CLSID_DIRECTMUSIC_SEGMENT);
    space.writeU32(desc + OBJECTDESC.llMemLength, segment.length);
    space.writeU32(desc + OBJECTDESC.pbMemData, block);
    /** A segment loaded and played: what its wave gave the mixer. */
    const played = async()=>{
        const segmentOut = space.alloc(4);
        assert.equal(await call(loader, ids.IID_DIRECTMUSIC_LOADER8, 'GetObject',
            [desc, 0, segmentOut]), S_OK);
        await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8, 'PlaySegmentEx',
            [space.readU32(segmentOut), 0, 0, 0, 0, 0, space.alloc(4), 0, 0]);
    };
    await played();
    assert.equal(out.tracks.length, 1);
    assert.ok(out.tracks[0].bytes > 0, 'its samples crossed to the mixer');
    assert.equal(heap.live.size, 0, 'the file let go once its samples were taken');
    heap.allocate = ()=>0;
    await played();
    assert.equal(out.tracks.length, 1, 'no room: the wave silent');
    assert.match(divergences.at(-1)?.detail ?? '', /no room in the heap to read/);
});

test('LoadObjectFromFile reads a named file and hands back a segment', async()=>{
    const { space, files, dm } = rig();
    const { segment } = segmentWithWave();
    const name = 'C:\\music\\track.sgt';
    files.set(name, segment);
    const loader = createComObject(ids.CLSID_DIRECTMUSIC_LOADER, dm.loader());
    const path = space.alloc(600);
    space.writeWide(path, name);
    const out = space.alloc(4);
    assert.equal(await call(loader, ids.IID_DIRECTMUSIC_LOADER8, 'LoadObjectFromFile',
        [0, 0, path, out]), S_OK);
    assert.notEqual(space.readU32(out), 0);
});

test('GetObject reads only the fields dwValidData names', async()=>{
    const { space, files, dm } = rig();
    const { segment } = segmentWithWave();
    files.set('C:\\music\\track.sgt', segment);
    const loader = createComObject(ids.CLSID_DIRECTMUSIC_LOADER, dm.loader());
    const directory = space.alloc(600);
    space.writeWide(directory, 'C:\\music');
    assert.equal(await call(loader, ids.IID_DIRECTMUSIC_LOADER8, 'SetSearchDirectory',
        [0, directory]), S_OK);

    // A class and a file name, and the rest of the structure as a caller's
    // stack left it: a length, a data pointer and a stream that were never
    // set, which must not be taken for a request to load from memory.
    const desc = space.alloc(OBJECTDESC.SIZE);
    space.writeBytes(desc, new Uint8Array(OBJECTDESC.SIZE).fill(0xcc));
    space.writeU32(desc + OBJECTDESC.dwSize, OBJECTDESC.SIZE);
    space.writeU32(desc + OBJECTDESC.dwValidData,
        ids.DMUS_OBJ.CLASS | ids.DMUS_OBJ.FILENAME);
    space.writeGuid(desc + OBJECTDESC.guidClass, ids.CLSID_DIRECTMUSIC_SEGMENT);
    space.writeWide(desc + OBJECTDESC.wszFileName, 'track.sgt');

    const out = space.alloc(4);
    assert.equal(await call(loader, ids.IID_DIRECTMUSIC_LOADER8, 'GetObject',
        [desc, 0, out]), S_OK);
    assert.notEqual(space.readU32(out), 0, 'the file beside the search directory was loaded');

    // Nothing valid to load by: no flag for a name, a file, memory or a stream.
    space.writeU32(desc + OBJECTDESC.dwValidData, ids.DMUS_OBJ.CLASS);
    assert.equal(await call(loader, ids.IID_DIRECTMUSIC_LOADER8, 'GetObject',
        [desc, 0, out]), E_INVALIDARG);
    assert.equal(space.readU32(out), 0);
});

test('a wave\'s descriptor keeps each name within its field', async()=>{
    const { space, dm } = rig();
    const wave = createComObject(ids.CLSID_DIRECTSOUND_WAVE, dm.wave());
    const desc = space.alloc(OBJECTDESC.SIZE);
    space.writeU32(desc + OBJECTDESC.dwValidData, ids.DMUS_OBJ.NAME | ids.DMUS_OBJ.FILENAME);
    // A name that fills its field to the last character: the category after it is no part of it.
    space.writeWide(desc + OBJECTDESC.wszName, 'n'.repeat(64));
    space.writeWide(desc + OBJECTDESC.wszCategory, 'category');
    space.writeWide(desc + OBJECTDESC.wszFileName, 'f'.repeat(200));
    assert.equal(await call(wave, ids.IID_DIRECTMUSIC_OBJECT, 'SetDescriptor', [desc]), S_OK);

    const wide = (/** @type {number} */ at, /** @type {number} */ units)=>
        new TextDecoder('utf-16le').decode(space.ram.slice(at, at + units * 2));
    const out = space.alloc(OBJECTDESC.SIZE);
    assert.equal(await call(wave, ids.IID_DIRECTMUSIC_OBJECT, 'GetDescriptor', [out]), S_OK);
    assert.equal(wide(out + OBJECTDESC.wszName, 64), `${'n'.repeat(63)}\0`);
    assert.equal(space.readU32(out + OBJECTDESC.wszCategory), 0, 'nothing runs over the category');
    assert.equal(wide(out + OBJECTDESC.wszFileName, 201), `${'f'.repeat(200)}\0`);
});

test('SetSearchDirectory tells a not-yet-named path from one already set', async()=>{
    const { space, dm } = rig();
    const loader = createComObject(ids.CLSID_DIRECTMUSIC_LOADER, dm.loader());
    const path = space.alloc(600);
    space.writeWide(path, 'C:\\music');
    assert.equal(await call(loader, ids.IID_DIRECTMUSIC_LOADER8, 'SetSearchDirectory',
        [0, path]), S_OK);
    assert.equal(await call(loader, ids.IID_DIRECTMUSIC_LOADER8, 'SetSearchDirectory',
        [0, path]), S_FALSE);
    assert.equal(await call(loader, ids.IID_DIRECTMUSIC_LOADER8, 'SetSearchDirectory',
        [0, 0]), E_POINTER);
});

test('a segment that is not a DMSG is refused and nothing is played', async()=>{
    const { space, files, dm } = rig();
    files.set('C:\\bad.sgt', new Uint8Array([1, 2, 3, 4]));
    const loader = createComObject(ids.CLSID_DIRECTMUSIC_LOADER, dm.loader());
    const path = space.alloc(600);
    space.writeWide(path, 'C:\\bad.sgt');
    const out = space.alloc(4);
    assert.equal(await call(loader, ids.IID_DIRECTMUSIC_LOADER8, 'LoadObjectFromFile',
        [0, 0, path, out]), S_OK);
    // An unparseable file still produces an object; it has no waves, so it
    // starts and ends at once rather than sitting open for ever.
    const performance = createComObject(ids.CLSID_DIRECTMUSIC_PERFORMANCE, dm.performance());
    const stateOut = space.alloc(4);
    const segmentPointer = space.readU32(out);
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8, 'PlaySegmentEx',
        [segmentPointer, 0, 0, 0, 0, 0, stateOut, 0, 0]), S_OK);
    assert.equal(dm.diagnostics().playing, 0, 'an empty segment does not stay playing');
});

test('InitPlay hands back a segment state for the segment it was called on', async()=>{
    const { space, dm, host } = rig();
    const { segment, wave } = segmentWithWave();
    const object = dm.createSegment(segment, '').object;
    host.objectAt = ()=>object;
    const stateOut = space.alloc(4);
    assert.equal(await call(object, ids.IID_DIRECTMUSIC_SEGMENT8, 'InitPlay',
        [stateOut, 0x22223333, 0]), S_OK);
    assert.notEqual(space.readU32(stateOut), 0, 'a state pointer was written');
    void wave;
});

test('a cloned segment is a real segment that plays the same music', async()=>{
    const { space, files, out, dm } = rig();
    const { segment, wave } = segmentWithWave();
    files.set('a.wav', wave);
    const source = dm.createSegment(segment, '');
    const cloneOut = space.alloc(4);
    assert.equal(await call(source.object, ids.IID_DIRECTMUSIC_SEGMENT8, 'Clone',
        [0, 0, cloneOut]), S_OK);
    const clonePointer = space.readU32(cloneOut);
    assert.notEqual(clonePointer, 0, 'Clone hands back a segment, not a refusal');

    // A second clone is a second object: the pointer is not the same one
    // handed out twice, which a program comparing them would notice.
    const secondOut = space.alloc(4);
    assert.equal(await call(source.object, ids.IID_DIRECTMUSIC_SEGMENT8, 'Clone',
        [0, 0, secondOut]), S_OK);
    assert.notEqual(space.readU32(secondOut), clonePointer);

    const performance = createComObject(ids.CLSID_DIRECTMUSIC_PERFORMANCE, dm.performance());
    const stateOut = space.alloc(4);
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8, 'PlaySegmentEx',
        [clonePointer, 0, 0, 0, 0, 0, stateOut, 0, 0]), S_OK);
    assert.equal(out.tracks.length, 1, 'the clone plays the segment wave');
    assert.equal(out.tracks[0].bytes, 4000);
});

test('Load asks a stream for exactly what is left, not a chunk past its end', async()=>{
    const { segment } = segmentWithWave();
    const SEEK_ENTRY = 0x00600000;
    const READ_ENTRY = 0x00600004;
    const E_FAIL = 0x80004005 | 0;
    /** @type {{ reads: number, overLong: number }} */
    const counted = { reads: 0, overLong: 0 };
    /** @type {number} */
    let stream = 0;
    const { dm } = rig((host, space)=>{
        const vtable = space.alloc(16 * 4);
        stream = space.alloc(8);
        space.writeU32(vtable + 3 * 4, READ_ENTRY);
        space.writeU32(vtable + 5 * 4, SEEK_ENTRY);
        space.writeU32(stream, vtable);
        host.allocate = (/** @type {number} */ bytes)=>space.alloc(bytes);
        host.free = ()=>{};
        host.callerThread = ()=>({});
        let position = 0;
        /**
         * @param {number} entry
         * @param {number[]} args
         */
        const guest = async(entry, args)=>{
            if (entry === SEEK_ENTRY)
            {
                // STREAM_SEEK_END is 2: the answer a file stream gives is its
                // size, and the reader starts from the front again.
                position = (args[3] >>> 0) === 2 ? segment.length : 0;
                space.writeU32(args[4], position);
                space.writeU32(args[4] + 4, 0);
                return S_OK;
            }
            if (entry === READ_ENTRY)
            {
                const want = args[2] >>> 0;
                const left = segment.length - position;
                counted.reads++;
                if (want > left)
                {
                    // What the game's own file stream does with an over-long
                    // read: E_FAIL and not a byte, where IStream promises a
                    // short count.
                    counted.overLong++;
                    space.writeU32(args[3], 0);
                    return E_FAIL;
                }
                space.writeBytes(args[1], segment.subarray(position, position + want));
                space.writeU32(args[3], want);
                position += want;
                return S_OK;
            }
            return 0x80004001 | 0;
        };
        host.callGuest = guest;
    });
    const object = createComObject(ids.CLSID_DIRECTMUSIC_SEGMENT, dm.segment());
    assert.equal(await call(object, ids.IID_IPERSIST_STREAM, 'Load', [stream]), S_OK);
    assert.equal(counted.overLong, 0, 'nothing was asked for past the end');
    assert.equal(object.state.parsed.waves.length, 1, 'the segment arrived whole');
});

test('a stream longer than a read lands where it stays, each read past the last', async()=>{
    const { segment } = segmentWithWave();
    // The segment, then bytes past its RIFF: three reads of 64 KiB and a short one.
    const bytes = new Uint8Array(3 * 0x10000 + 100);
    bytes.set(segment);
    const SEEK_ENTRY = 0x00600000;
    const READ_ENTRY = 0x00600004;
    /** @type {number[]} */
    const readsAt = [];
    /** @type {number} */
    let stream = 0;
    const { dm } = rig((host, space)=>{
        const vtable = space.alloc(16 * 4);
        stream = space.alloc(8);
        space.writeU32(vtable + 3 * 4, READ_ENTRY);
        space.writeU32(vtable + 5 * 4, SEEK_ENTRY);
        space.writeU32(stream, vtable);
        host.allocate = (/** @type {number} */ size)=>space.alloc(size);
        host.free = ()=>{};
        host.callerThread = ()=>({});
        let position = 0;
        host.callGuest = async(/** @type {number} */ entry, /** @type {number[]} */ args)=>{
            if (entry === SEEK_ENTRY)
            {
                position = (args[3] >>> 0) === 2 ? bytes.length : 0;
                space.writeU32(args[4], position);
                space.writeU32(args[4] + 4, 0);
                return S_OK;
            }
            if (entry !== READ_ENTRY)
            {
                return 0x80004001 | 0;
            }
            const want = args[2] >>> 0;
            readsAt.push(args[1] >>> 0);
            space.writeBytes(args[1], bytes.subarray(position, position + want));
            space.writeU32(args[3], want);
            position += want;
            return S_OK;
        };
    });
    const object = createComObject(ids.CLSID_DIRECTMUSIC_SEGMENT, dm.segment());
    assert.equal(await call(object, ids.IID_IPERSIST_STREAM, 'Load', [stream]), S_OK);
    assert.equal(readsAt.length, 4);
    // One block for a known size: each read lands past the one before, not in
    // a buffer read again and gathered on the host.
    readsAt.slice(1).forEach((at, i)=>assert.equal(at - readsAt[i], 0x10000));
});

test('a segment\'s wave is read through the loader its stream names', async()=>{
    const samples = new Int16Array(2000);
    const wave = wavFile(samples, { sampleRate: 1000, channels: 1 });
    const { segment } = segmentWithWave();
    const SOK = 0;
    const E_NOINTERFACE = 0x80004002 | 0;
    const SEEK_ENTRY = 0x00700000;
    const READ_ENTRY = 0x00700004;
    const QI_ENTRY = 0x00700008;
    const GETLOADER_ENTRY = 0x0070000c;
    const RELEASE_ENTRY = 0x00700010;
    const GETOBJECT_ENTRY = 0x00700014;
    const GETLOADER_IID = /** @type {Uint8Array} */ (parseGuid(ids.IID_DIRECTMUSIC_GETLOADER));
    const wavePointer = 0x70000000;
    /** @type {any} */
    let waveObject = null;
    /** @type {number} */
    let stream = 0;
    const { dm, host: bridge, space: memory } = rig((host, space)=>{
        const streamVtable = space.alloc(16 * 4);
        const glVtable = space.alloc(8 * 4);
        const loaderVtable = space.alloc(8 * 4);
        stream = space.alloc(8);
        const getLoader = space.alloc(8);
        const loader = space.alloc(8);
        space.writeU32(streamVtable + 0 * 4, QI_ENTRY);
        space.writeU32(streamVtable + 3 * 4, READ_ENTRY);
        space.writeU32(streamVtable + 5 * 4, SEEK_ENTRY);
        space.writeU32(stream, streamVtable);
        space.writeU32(glVtable + 2 * 4, RELEASE_ENTRY);
        space.writeU32(glVtable + 3 * 4, GETLOADER_ENTRY);
        space.writeU32(getLoader, glVtable);
        space.writeU32(loaderVtable + 3 * 4, GETOBJECT_ENTRY);
        space.writeU32(loader, loaderVtable);
        host.allocate = (/** @type {number} */ bytes)=>space.alloc(bytes);
        host.free = ()=>{};
        host.callerThread = ()=>({});
        host.objectAt = ()=>waveObject;
        let position = 0;
        /**
         * @param {number} entry
         * @param {number[]} args
         */
        const guest = async(entry, args)=>{
            if (entry === SEEK_ENTRY)
            {
                position = (args[3] >>> 0) === 2 ? segment.length : 0;
                space.writeU32(args[4], position);
                space.writeU32(args[4] + 4, 0);
                return SOK;
            }
            if (entry === READ_ENTRY)
            {
                const want = args[2] >>> 0;
                const got = Math.min(want, segment.length - position);
                space.writeBytes(args[1], segment.subarray(position, position + got));
                space.writeU32(args[3], got);
                position += got;
                return SOK;
            }
            if (entry === QI_ENTRY)
            {
                const matches = args[1] !== 0 && GETLOADER_IID
                    .every((byte, at)=>space.ram[args[1] + at] === byte);
                space.writeU32(args[2], matches ? getLoader : 0);
                return matches ? SOK : E_NOINTERFACE;
            }
            if (entry === GETLOADER_ENTRY)
            {
                space.writeU32(args[1], loader);
                return SOK;
            }
            if (entry === RELEASE_ENTRY)
            {
                return 0;
            }
            if (entry === GETOBJECT_ENTRY)
            {
                space.writeU32(args[3], wavePointer);
                return SOK;
            }
            return 0x80004001 | 0;
        };
        host.callGuest = guest;
    });
    waveObject = createComObject(ids.CLSID_DIRECTSOUND_WAVE, dm.wave());
    await loadWave(bridge, memory, waveObject, wave);
    const object = createComObject(ids.CLSID_DIRECTMUSIC_SEGMENT, dm.segment());
    assert.equal(await call(object, ids.IID_IPERSIST_STREAM, 'Load', [stream]), S_OK);
    assert.notEqual(object.state.loader, 0, 'the loader was captured from the stream');
    assert.equal(await call(object, ids.IID_DIRECTMUSIC_SEGMENT8, 'Download', []), S_OK);
    const program = await (/** @type {any} */ (object).dmusic).resolve({});
    assert.equal(program.items.length, 1, 'the wave came through the loader');
    assert.equal(program.items[0].samples.length, samples.length * 2);
});

/**
 * Loads the one-wave segment into a published pointer through the loader.
 *
 * @param {any} space @param {Map<string, Uint8Array>} files @param {any} dm
 */
async function loadedSegment(space, files, dm){
    const { segment, wave } = segmentWithWave();
    files.set('a.wav', wave);
    const loader = createComObject(ids.CLSID_DIRECTMUSIC_LOADER, dm.loader());
    const block = space.alloc(segment.length);
    space.writeBytes(block, segment);
    const desc = space.alloc(OBJECTDESC.SIZE);
    space.writeU32(desc + OBJECTDESC.dwSize, OBJECTDESC.SIZE);
    space.writeU32(desc + OBJECTDESC.dwValidData,
        ids.DMUS_OBJ.CLASS | ids.DMUS_OBJ.MEMORY);
    space.writeGuid(desc + OBJECTDESC.guidClass, ids.CLSID_DIRECTMUSIC_SEGMENT);
    space.writeU32(desc + OBJECTDESC.llMemLength, segment.length);
    space.writeU32(desc + OBJECTDESC.pbMemData, block);
    const segmentOut = space.alloc(4);
    assert.equal(await call(loader, ids.IID_DIRECTMUSIC_LOADER8, 'GetObject',
        [desc, 0, segmentOut]), S_OK);
    return space.readU32(segmentOut);
}

test('a segment reports start, almost-end and end, and each sets the event', async()=>{
    const { space, files, signals, dm, time } = rig();
    const segmentPointer = await loadedSegment(space, files, dm);
    const performance = createComObject(ids.CLSID_DIRECTMUSIC_PERFORMANCE, dm.performance());

    const handle = 0x1234;
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8,
        'SetNotificationHandle', [handle, 0, 0]), S_OK);
    const type = space.alloc(16);
    space.writeGuid(type, ids.GUID_NOTIFICATION_SEGMENT);
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8,
        'AddNotificationType', [type]), S_OK);
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8,
        'SetPrepareTime', [100]), S_OK);

    const stateOut = space.alloc(4);
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8, 'PlaySegmentEx',
        [segmentPointer, 0, 0, 0, 0, 0, stateOut, 0, 0]), S_OK);
    assert.deepEqual(signals, [handle], 'the segment starting set the event');

    const pmsgOut = space.alloc(4);
    /** @returns {Promise<number>} the option of the next message */
    const nextOption = async()=>{
        assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8,
            'GetNotificationPMsg', [pmsgOut]), S_OK);
        const message = space.readU32(pmsgOut);
        assert.notEqual(message, 0);
        assert.equal(space.readU32(message + NOTIFICATION.dwType),
            ids.DMUS_PMSGT_NOTIFICATION);
        assert.equal(space.readU32(message + NOTIFICATION.punkUser),
            space.readU32(stateOut), 'the message names the segment state');
        const option = space.readU32(message + NOTIFICATION.dwNotificationOption);
        assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8,
            'FreePMsg', [message]), S_OK);
        return option;
    };
    assert.equal(await nextOption(), ids.DMUS_NOTIFICATION_SEGSTART);

    time.at += 450;
    dm.tick();
    assert.equal(await nextOption(), ids.DMUS_NOTIFICATION_SEGALMOSTEND);
    time.at += 200;
    dm.tick();
    assert.equal(await nextOption(), ids.DMUS_NOTIFICATION_SEGEND);
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8,
        'GetNotificationPMsg', [pmsgOut]), S_FALSE, 'nothing is left');
});

test('PlaySegment refuses a source that is not a segment, without throwing', async()=>{
    const { space, dm, divergences } = rig();
    const performance = createComObject(ids.CLSID_DIRECTMUSIC_PERFORMANCE, dm.performance());
    const stateOut = space.alloc(4);
    // A program's local, not a fresh slot: a refusing play must overwrite it,
    // because DirectMusic's own manager follows this word whatever came back.
    space.writeU32(stateOut, 0xdeadbeef);
    const hr = await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8, 'PlaySegmentEx',
        [0x11112222, 0, 0, 0, 0, 0, stateOut, 0, 0]);
    assert.equal(hr, 0x80070057 | 0, 'an unknown source is E_INVALIDARG');
    assert.equal(space.readU32(stateOut), 0, 'a refused play leaves no stale state');
    assert.equal(dm.diagnostics().playing, 0, 'nothing was started');
    assert.ok(divergences.some(entry=>entry.api.includes('PlaySegment')),
        'the refusal is reported');
});

test('PlaySegmentEx plays an IDirectSoundWave a program loaded itself', async()=>{
    const samples = new Int16Array(1000);
    const bytes = wavFile(samples, { sampleRate: 1000, channels: 1 });
    /** @type {any} */
    let waveObject = null;
    const { space, out, dm, host: bridge, time } = rig(host=>{
        host.objectAt = ()=>waveObject;
    });
    waveObject = createComObject(ids.CLSID_DIRECTSOUND_WAVE, dm.wave());
    await loadWave(bridge, space, waveObject, bytes);
    const performance = createComObject(ids.CLSID_DIRECTMUSIC_PERFORMANCE, dm.performance());
    const stateOut = space.alloc(4);
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8, 'PlaySegmentEx',
        [0x70000000, 0, 0, 0, 0, 0, stateOut, 0, 0]), S_OK);
    assert.equal(out.tracks.length, 1);
    assert.equal(out.tracks[0].format.sampleRate, 1000);
    assert.equal(out.tracks[0].bytes, samples.length * 2, 'the wave samples reached the mixer');
    assert.equal(waveObject.release(), 0);
    assert.equal(dm.diagnostics().waveBytes, samples.byteLength, 'the playing voice holds it');
    time.at += 1100;
    dm.tick();
    assert.equal(dm.diagnostics().waveBytes, 0);
});

test('a segment that repeats for ever keeps playing past its length', async()=>{
    const { space, files, out, time, host, dm } = rig();
    files.set('a.wav', wavFile(new Int16Array(2000), { sampleRate: 1000, channels: 1 }));
    const bytes = dmsgSegment([{ file: 'a.wav', time: 0 }],
        { length: 768, tempo: { time: 0, tempo: 120 } });
    const segment = dm.createSegment(bytes, '');
    await call(segment.object, ids.IID_DIRECTMUSIC_SEGMENT8, 'SetRepeats', [0xffffffff]);
    assert.equal(segment.plays(), Infinity);
    host.objectAt = ()=>segment.object;

    const performance = createComObject(ids.CLSID_DIRECTMUSIC_PERFORMANCE, dm.performance());
    const stateOut = space.alloc(4);
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8, 'PlaySegmentEx',
        [0x50000000, 0, 0, 0, 0, 0, stateOut, 0, 0]), S_OK);
    time.at += 5000;
    dm.tick();
    assert.equal(dm.diagnostics().playing, 1, 'still playing after ten passes');
    assert.ok(out.tracks.length >= 2, 'each pass opens its own track');
});

test('a pointer the bridge hands out again names its new object', async()=>{
    const { segment, wave } = segmentWithWave();
    const reused = 0x30000000;
    /** @type {any} */
    let published = null;
    /** @type {any} */
    let live = null;
    const { space, files, out, dm } = rig(host=>{
        host.publishInterface = (/** @type {any} */ object)=>{
            published = object;
            return reused;
        };
        host.objectAt = ()=>live;
    });
    files.set('a.wav', wave);
    const performance = createComObject(ids.CLSID_DIRECTMUSIC_PERFORMANCE, dm.performance());
    const pathOut = space.alloc(4);
    await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8,
        'CreateStandardAudioPath', [5, 128, 1, pathOut]);

    // The program takes the path's buffer and releases it; the bridge frees the
    // pointer and gives the same words to the segment it is about to play.
    const guid = space.alloc(16);
    space.writeGuid(guid, '{6825A449-7524-4D82-920F-50E36AB3AB1E}');
    const path = published;
    assert.equal(await call(path, ids.IID_DIRECTMUSIC_AUDIOPATH, 'GetObjectInPath',
        [0, 0, 0, 0, 0, guid, space.alloc(4)]), S_OK);
    live = dm.createSegment(segment, '').object;

    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8, 'PlaySegmentEx',
        [reused, 0, 0, 0, 0, 0, space.alloc(4), 0, 0]), S_OK);
    assert.equal(out.tracks.length, 1, 'the segment now behind the pointer played');
});

test('a downloaded wave stays in the run across play, unload and segment replacement', async()=>{
    const { dm, host, files, out, time } = rig();
    const { segment, wave } = segmentWithWave();
    files.set('a.wav', wave);
    const api = dm.createSegment(segment, '');
    host.objectAt = ()=>api.object;
    const performance = createComObject(ids.CLSID_DIRECTMUSIC_PERFORMANCE, dm.performance());
    const iid = ids.IID_DIRECTMUSIC_SEGMENT8;
    assert.equal(await call(api.object, iid, 'Download', []), S_OK);
    const { samples } = (await api.resolve()).items[0];
    assert.ok(liesIn(samples, soundRun.memory));
    assert.equal(samples.length, 4000);
    wave.fill(255, wave.length - 4);
    assert.equal(samples.at(-1), 0, 'the file has gone back to its owner');
    assert.equal(await call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8, 'PlaySegmentEx',
        [0x50000000, 0, 0, 0, 0, 0, 0, 0, 0]), S_OK);
    assert.equal(out.tracks[0].dmusicFeed.samples, samples, 'playing took no snapshot');
    assert.equal(await call(api.object, iid, 'Unload', []), S_OK);
    assert.equal(dm.diagnostics().waveBytes, 4000, 'still playing');
    assert.equal(await call(api.object, iid, 'Download', []), S_OK);
    assert.equal(dm.diagnostics().waveBytes, 8000, 'opened anew');
    api.load(segment, '');
    await Promise.resolve();
    assert.equal(dm.diagnostics().waveBytes, 4000);
    time.at += 1000;
    dm.tick();
    assert.equal(dm.diagnostics().waveBytes, 0);
    await api.resolve();
    api.object.release();
    await Promise.resolve();
    assert.equal(dm.diagnostics().waveBytes, 0);
});

test('a refused second allocation releases the first and the download can be retried', async()=>{
    let calls = 0;
    const { dm, files } = rig(host=>{
        host.run = { memory: soundRun.memory, give: soundRun.give,
            place(/** @type {number} */ bytes){
                if (++calls === 2)
                {
                    throw new RangeError('no room');
                }
                return soundRun.place(bytes);
            } };
    });
    const data = dmsgSegment([{ file: 'a.wav', time: 0 }, { file: 'b.wav', time: 1 }], {});
    files.set('a.wav', segmentWithWave().wave);
    files.set('b.wav', segmentWithWave().wave);
    const { object } = dm.createSegment(data, '');
    const iid = ids.IID_DIRECTMUSIC_SEGMENT8;
    assert.equal(await call(object, iid, 'Download', []), 0x8007000e | 0);
    assert.equal(dm.diagnostics().waveBytes, 0);
    assert.equal(await call(object, iid, 'Download', []), S_OK);
    assert.equal(dm.diagnostics().waveBytes, 8000);
    dm.dispose();
    assert.equal(dm.diagnostics().waveBytes, 0);
    object.release();
});

test('MPEG writes the same samples straight into the run and returns its scratch', ()=>{
    const frames = makeStream(frameConfigurations()[0], 19, 3);
    const format = new Uint8Array(16);
    format[0] = 0x55;
    const file = chunk('RIFF', ascii('WAVE'), chunk('fmt ', format),
        chunk('data', ...frames.map(each=>each.frame)));
    const state = new Uint8Array(LAYER3_STATE_BYTES);
    const allocations = new Set();
    const run = Object.create(soundRun);
    run.place = (/** @type {number} */ size)=>{
        const at = soundRun.place(size);
        allocations.add(at);
        return at;
    };
    run.give = (/** @type {number} */ at)=>{
        assert.ok(allocations.delete(at));
        soundRun.give(at);
    };
    const store = new WaveStore(run, decodeLayer3);
    const wave = store.read(file, detail=>assert.fail(detail))?.wave;
    assert.ok(wave);
    assert.equal(allocations.size, 1, 'only PCM remains');
    const { samples } = wave;
    assert.ok(liesIn(samples, soundRun.memory));
    let at = samples.byteOffset;
    for (const { frame, header } of frames)
    {
        const expected = new Int16Array(header.samples * header.channels);
        assert.ok(decodeLayer3Frame(state, frame, expected));
        assert.deepEqual(new Int16Array(samples.buffer, at, expected.length), expected);
        at += expected.byteLength;
    }
    assert.equal(at, samples.byteOffset + samples.length);
    wave.release();
    assert.equal(allocations.size, 0);
});

test('unloading a pending download leaves its wave with the voice that already asked', async()=>{
    const { dm, host, time, out } = rig();
    const { segment, wave } = segmentWithWave();
    const { object } = dm.createSegment(segment, '');
    /** @type {() => void} */
    let resume = ()=>{};
    const gate = new Promise(resolve=>{ resume = ()=>resolve(true); });
    host.withFile = async(/** @type {string} */ _, /** @type {any} */ use)=>{
        await gate;
        return use(wave);
    };
    host.objectAt = ()=>object;
    const performance = createComObject(ids.CLSID_DIRECTMUSIC_PERFORMANCE, dm.performance());
    const playing = call(performance, ids.IID_DIRECTMUSIC_PERFORMANCE8, 'PlaySegmentEx',
        [0x50000000, 0, 0, 0, 0, 0, 0, 0, 0]);
    assert.equal(call(object, ids.IID_DIRECTMUSIC_SEGMENT8, 'Unload', []), S_OK);
    resume();
    assert.equal(await playing, S_OK);
    assert.equal(out.tracks[0].bytes, 4000);
    assert.equal(dm.diagnostics().waveBytes, 4000);
    time.at += 1000;
    dm.tick();
    assert.equal(dm.diagnostics().waveBytes, 0);
});

test('a contiguous wave is read in place even when the guest heap is full', async()=>{
    const { segment, wave } = segmentWithWave();
    const volume = piecesVolume({ 'a.wav': wave });
    const heap = heapOver(0x1000, 0x2000);
    heap.allocate = ()=>assert.fail('no guest copy of the file');
    const { dm } = rig(host=>{
        host.withFile = (/** @type {string} */ path,
            /** @type {(bytes: Uint8Array) => any} */ use)=>withFile(volume,
            { heap, guest: host.guest }, path, use);
    });
    const api = dm.createSegment(segment, '');
    const program = await api.resolve();
    assert.equal(program.items[0].samples.length, 4000);
    assert.equal(dm.diagnostics().waveBytes, 4000);
    dm.dispose();
    assert.equal(dm.diagnostics().waveBytes, 0);
});

test('repeated cues for one file share PCM for one download only', async()=>{
    const { dm, files } = rig();
    const data = dmsgSegment([{ file: 'a.wav', time: 0 }, { file: 'b.wav', time: 1 },
        { file: 'a.wav', time: 2 }]);
    files.set('a.wav', segmentWithWave().wave);
    files.set('b.wav', segmentWithWave().wave);
    const api = dm.createSegment(data, '');
    const { items } = await api.resolve();
    assert.equal(items.length, 3);
    assert.equal(items[0].samples, items[2].samples);
    assert.notEqual(items[0].samples, items[1].samples);
    assert.equal(dm.diagnostics().waveBytes, 8000);
    await call(api.object, ids.IID_DIRECTMUSIC_SEGMENT8, 'Unload', []);
    assert.equal(dm.diagnostics().waveBytes, 0);
    const next = await api.resolve();
    assert.notEqual(items[0].samples, next.items[0].samples);
    dm.dispose();
});

test('a borrowed PCM file leaves only its samples in the run until the last release', ()=>{
    const store = new WaveStore(soundRun, decodeLayer3);
    const file = wavFile(Int16Array.of(1, -2, 3, -4));
    const wave = store.read(file, detail=>assert.fail(detail))?.wave;
    assert.ok(wave);
    file.fill(0);
    assert.ok(liesIn(wave.samples, soundRun.memory));
    assert.equal(store.bytes, 8);
    assert.deepEqual([...wave.samples], [1, 0, 254, 255, 3, 0, 252, 255]);
    wave.keep();
    wave.release();
    assert.equal(store.bytes, 8);
    wave.release();
    assert.equal(store.bytes, 0);
    assert.equal(store.first, null);
});
