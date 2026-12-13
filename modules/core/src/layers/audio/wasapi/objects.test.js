/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWasapi } from './objects.js';
import * as ids from './ids.js';
import { createComObject } from '../../win32/ole32/objects.js';
import { readGuid, writeGuid } from '../../win32/ole32/guid.js';

/** A flat guest memory, a fake mixer track and the host around them. */
function setup({ withTrack = true } = {}){
    const bytes = new Uint8Array(1 << 20);
    let next = 0x1000;
    const memory = {
        readBytes: (/** @type {number} */ a, /** @type {number} */ l)=>bytes.slice(a, a + l),
        writeBytes: (/** @type {number} */ a, /** @type {Uint8Array} */ b)=>bytes.set(b, a),
    };
    /** @type {Map<string, () => any>} */
    const classes = new Map();
    /** @type {any[]} */
    const pointers = [];
    const track = {
        written: /** @type {Uint8Array[]} */ ([]),
        queued: 0,
        paused: false,
        gain: 1,
        closed: false,
        write(/** @type {Uint8Array} */ pcm){
            this.written.push(pcm.slice());
            this.queued += pcm.length / 4;
        },
        pending(){
            return this.queued;
        },
        reset(){
            this.queued = 0;
        },
        close(){
            this.closed = true;
        },
    };
    /** @type {any[]} */
    const opened = [];
    let clock = 0;
    /** @type {number[]} */
    const signalled = [];
    const wasapi = createWasapi({
        registry: { registerClass: (clsid, factory)=>classes.set(clsid, factory) },
        memory,
        publishInterface: (object, iid)=>{
            pointers.push({ object, iid });
            return 0x8000 + pointers.length * 16;
        },
        allocate: bytesWanted=>{
            const at = next;
            next += (bytesWanted + 15) & ~15;
            return at;
        },
        now: ()=>clock,
        signal: handle=>signalled.push(handle),
        output: ()=>withTrack ? {
            sampleRate: 48000,
            open: (/** @type {any} */ format)=>{
                opened.push(format);
                return track;
            },
        } : null,
    });
    const view = new DataView(bytes.buffer);
    const guidMemory = {
        readMemory: memory.readBytes,
        writeMemory: memory.writeBytes,
    };
    /** Calls a method by name on whichever interface the pointer last named. */
    /**
     * @param {any} object @param {string} iid @param {string} name
     * @param {number[]} [args]
     */
    const call = (object, iid, name, args = [])=>{
        const method = object.interfaceFor(iid).methods
            .find((/** @type {any} */ m)=>m.name === name);
        assert.ok(method, `${iid} has ${name}`);
        // argBytes counts `this` and invoke is given the rest, so a test that
        // passes the wrong number of arguments is caught here.
        const taken = method.argBytes / 4 - 1;
        assert.equal(args.length, taken, `${name} takes ${taken}`);
        return method.invoke(object, args);
    };
    const lastPointer = ()=>pointers[pointers.length - 1];
    return {
        bytes, view, memory, classes, pointers, track, opened, wasapi, call, lastPointer,
        guidMemory,
        signalled,
        advance: (/** @type {number} */ ms)=>{
            clock += ms;
        },
        enumerator: ()=>createComObject(ids.CLSID_MMDEVICEENUMERATOR,
            /** @type {any} */ (classes.get(ids.CLSID_MMDEVICEENUMERATOR))()),
        out: 0x400,
        guid(/** @type {number} */ at, /** @type {string} */ id){
            writeGuid(guidMemory, at, id);
            return at;
        },
    };
}

/**
 * Walks the enumerator to an audio client and returns the client object.
 *
 * @param {ReturnType<typeof setup>} s
 */
function activeClient(s){
    const enumerator = s.enumerator();
    assert.equal(s.call(enumerator, ids.IID_IMMDEVICEENUMERATOR, 'GetDefaultAudioEndpoint',
        [0, 0, s.out]), 0);
    const device = s.lastPointer().object;
    assert.equal(s.lastPointer().iid, ids.IID_IMMDEVICE);
    assert.equal(s.call(device, ids.IID_IMMDEVICE, 'Activate',
        [s.guid(0x500, ids.IID_IAUDIOCLIENT), 23, 0, s.out]), 0);
    return s.lastPointer().object;
}

const AUDCLNT = ids.IID_IAUDIOCLIENT;

test('the enumerator is a class, and capture has no default endpoint', ()=>{
    const s = setup();
    const enumerator = s.enumerator();
    assert.equal(s.call(enumerator, ids.IID_IMMDEVICEENUMERATOR, 'GetDefaultAudioEndpoint',
        [1, 0, s.out]), ids.E_NOTFOUND);
    assert.equal(s.view.getUint32(s.out, true), 0);
    assert.equal(s.call(enumerator, ids.IID_IMMDEVICEENUMERATOR, 'GetDefaultAudioEndpoint',
        [0, 7, s.out]), ids.E_INVALIDARG);
});

test('the device names itself and the enumerator finds it by that name', ()=>{
    const s = setup();
    const enumerator = s.enumerator();
    s.call(enumerator, ids.IID_IMMDEVICEENUMERATOR, 'GetDefaultAudioEndpoint', [0, 0, s.out]);
    const device = s.lastPointer().object;
    assert.equal(s.call(device, ids.IID_IMMDEVICE, 'GetId', [s.out]), 0);
    const id = s.view.getUint32(s.out, true);
    assert.equal(s.call(enumerator, ids.IID_IMMDEVICEENUMERATOR, 'GetDevice', [id, s.out + 8]), 0);
    assert.equal(s.call(enumerator, ids.IID_IMMDEVICEENUMERATOR, 'GetDevice', [0, s.out + 8]),
        ids.E_POINTER);
    assert.equal(s.call(device, ids.IID_IMMDEVICE, 'GetState', [s.out]), 0);
    assert.equal(s.view.getUint32(s.out, true), ids.DEVICE_STATE_ACTIVE);
    s.call(enumerator, ids.IID_IMMDEVICEENUMERATOR, 'EnumAudioEndpoints', [0, 1, s.out]);
    const collection = s.lastPointer().object;
    s.call(collection, ids.IID_IMMDEVICECOLLECTION, 'GetCount', [s.out]);
    assert.equal(s.view.getUint32(s.out, true), 1);
});

test('the mix format is float32 stereo at the mixer rate, as a WAVEFORMATEXTENSIBLE', ()=>{
    const s = setup();
    const client = activeClient(s);
    assert.equal(s.call(client, AUDCLNT, 'GetMixFormat', [s.out]), 0);
    const at = s.view.getUint32(s.out, true);
    assert.equal(s.view.getUint16(at, true), ids.WAVE_FORMAT_EXTENSIBLE);
    assert.equal(s.view.getUint16(at + 2, true), 2);
    assert.equal(s.view.getUint32(at + 4, true), 48000);
    assert.equal(s.view.getUint32(at + 8, true), 48000 * 8);
    assert.equal(s.view.getUint16(at + 12, true), 8);
    assert.equal(s.view.getUint16(at + 14, true), 32);
    assert.equal(s.view.getUint16(at + 16, true), 22);
    assert.equal(readGuid(s.guidMemory, at + 24), ids.SUBTYPE_IEEE_FLOAT);
    // The format it describes is one it accepts.
    assert.equal(s.call(client, AUDCLNT, 'IsFormatSupported', [0, at, s.out + 8]), 0);
});

/**
 * Initializes a shared, event-driven client on the mix format and returns the format's address.
 *
 * @param {ReturnType<typeof setup>} s @param {any} client
 */
function initialize(s, client, { duration = 200000, flags = ids.STREAMFLAGS_EVENTCALLBACK } = {}){
    s.call(client, AUDCLNT, 'GetMixFormat', [s.out]);
    const format = s.view.getUint32(s.out, true);
    const code = s.call(client, AUDCLNT, 'Initialize', [0, flags, duration, 0, 0, 0, format, 0]);
    return { code, format };
}

test('Initialize sizes the buffer from the duration and opens a track at the stream rate', ()=>{
    const s = setup();
    const client = activeClient(s);
    assert.equal(initialize(s, client).code, 0);
    assert.deepEqual(s.opened, [{ sampleRate: 48000, channels: 2, bitsPerSample: 16 }]);
    s.call(client, AUDCLNT, 'GetBufferSize', [s.out]);
    assert.equal(s.view.getUint32(s.out, true), 960);
    // A second Initialize is refused, and an exclusive one is not allowed here.
    assert.equal(initialize(s, client).code, ids.AUDCLNT_E_ALREADY_INITIALIZED);
    const other = activeClient(s);
    s.call(other, AUDCLNT, 'GetMixFormat', [s.out]);
    assert.equal(s.call(other, AUDCLNT, 'Initialize', [1, 0, 0, 0, 0, 0,
        s.view.getUint32(s.out, true), 0]), ids.AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED);
});

test('a buffer is clamped to what the mixer will hold', ()=>{
    const s = setup();
    const client = activeClient(s);
    initialize(s, client, { duration: 100000000 });
    s.call(client, AUDCLNT, 'GetBufferSize', [s.out]);
    assert.equal(s.view.getUint32(s.out, true), Math.floor(48000 / 5 * 0.75));
});

test('methods before Initialize say so, and Start needs the event handle', ()=>{
    const s = setup();
    const client = activeClient(s);
    assert.equal(s.call(client, AUDCLNT, 'GetBufferSize', [s.out]), ids.AUDCLNT_E_NOT_INITIALIZED);
    assert.equal(s.call(client, AUDCLNT, 'Start'), ids.AUDCLNT_E_NOT_INITIALIZED);
    initialize(s, client);
    assert.equal(s.call(client, AUDCLNT, 'Start'), ids.AUDCLNT_E_EVENTHANDLE_NOT_SET);
    assert.equal(s.call(client, AUDCLNT, 'SetEventHandle', [0x44]), 0);
    assert.equal(s.call(client, AUDCLNT, 'Start'), 0);
    assert.equal(s.call(client, AUDCLNT, 'Start'), ids.AUDCLNT_E_NOT_STOPPED);
    assert.equal(s.call(client, AUDCLNT, 'Reset'), ids.AUDCLNT_E_NOT_STOPPED);
    assert.equal(s.call(client, AUDCLNT, 'Stop'), 0);
    assert.equal(s.call(client, AUDCLNT, 'Stop'), 1);
});

/**
 * GetService for the render client, returning its object.
 *
 * @param {ReturnType<typeof setup>} s @param {any} client
 */
function renderOf(s, client){
    assert.equal(s.call(client, AUDCLNT, 'GetService',
        [s.guid(0x600, ids.IID_IAUDIORENDERCLIENT), s.out + 16]), 0);
    return s.lastPointer().object;
}

test('float samples reach the track as 16-bit PCM, clipped, and the padding follows', ()=>{
    const s = setup();
    const client = activeClient(s);
    initialize(s, client);
    const render = renderOf(s, client);
    const R = ids.IID_IAUDIORENDERCLIENT;
    assert.equal(s.call(render, R, 'GetBuffer', [4, s.out]), 0);
    const buffer = s.view.getUint32(s.out, true);
    assert.notEqual(buffer, 0);
    // Two stereo frames: half scale both ways, then beyond full scale and NaN.
    s.view.setFloat32(buffer, 0.5, true);
    s.view.setFloat32(buffer + 4, -0.5, true);
    s.view.setFloat32(buffer + 8, 3, true);
    s.view.setFloat32(buffer + 12, NaN, true);
    // A buffer already held is an out of order GetBuffer; too much is too large.
    assert.equal(s.call(render, R, 'GetBuffer', [1, s.out + 8]), ids.AUDCLNT_E_OUT_OF_ORDER);
    assert.equal(s.call(render, R, 'ReleaseBuffer', [5, 0]), ids.AUDCLNT_E_INVALID_SIZE);
    assert.equal(s.call(render, R, 'ReleaseBuffer', [2, 0]), 0);
    const pcm = new Int16Array(s.track.written[0].buffer);
    assert.deepEqual([...pcm], [16384, -16384, 32767, 0]);
    s.call(client, AUDCLNT, 'GetCurrentPadding', [s.out]);
    assert.equal(s.view.getUint32(s.out, true), 2);
    assert.equal(s.call(render, R, 'GetBuffer', [10000, s.out]), ids.AUDCLNT_E_BUFFER_TOO_LARGE);
});

test('a silent release writes zeros whatever the buffer held', ()=>{
    const s = setup();
    const client = activeClient(s);
    initialize(s, client);
    const render = renderOf(s, client);
    const R = ids.IID_IAUDIORENDERCLIENT;
    s.call(render, R, 'GetBuffer', [2, s.out]);
    s.view.setFloat32(s.view.getUint32(s.out, true), 1, true);
    s.call(render, R, 'ReleaseBuffer', [2, ids.BUFFERFLAGS_SILENT]);
    assert.deepEqual([...new Int16Array(s.track.written[0].buffer)], [0, 0, 0, 0]);
});

test('the track plays only between Start and Stop', ()=>{
    const s = setup();
    const client = activeClient(s);
    initialize(s, client);
    s.call(client, AUDCLNT, 'SetEventHandle', [0x44]);
    assert.equal(s.track.paused, true);
    s.call(client, AUDCLNT, 'Start');
    assert.equal(s.track.paused, false);
    s.call(client, AUDCLNT, 'Stop');
    assert.equal(s.track.paused, true);
});

test('the event is set once a period while there is room, and not when the buffer is full', ()=>{
    const s = setup();
    const client = activeClient(s);
    initialize(s, client);
    s.call(client, AUDCLNT, 'SetEventHandle', [0x44]);
    s.wasapi.tick();
    assert.deepEqual(s.signalled, [], 'a stopped client is not woken');
    s.call(client, AUDCLNT, 'Start');
    s.wasapi.tick();
    assert.deepEqual(s.signalled, [0x44]);
    s.wasapi.tick();
    assert.equal(s.signalled.length, 1, 'once per period');
    s.advance(10);
    s.wasapi.tick();
    assert.equal(s.signalled.length, 2);
    // Fill the whole buffer: nothing is asked of a program with no room.
    const render = renderOf(s, client);
    s.call(render, ids.IID_IAUDIORENDERCLIENT, 'GetBuffer', [960, s.out]);
    s.call(render, ids.IID_IAUDIORENDERCLIENT, 'ReleaseBuffer', [960, 0]);
    s.advance(10);
    s.wasapi.tick();
    assert.equal(s.signalled.length, 2);
    s.track.queued = 0; // the device played it
    s.advance(10);
    s.wasapi.tick();
    assert.equal(s.signalled.length, 3);
});

test('without a sound device the contract is kept against the guest clock', ()=>{
    const s = setup({ withTrack: false });
    const client = activeClient(s);
    initialize(s, client);
    s.call(client, AUDCLNT, 'SetEventHandle', [0x44]);
    s.call(client, AUDCLNT, 'Start');
    const render = renderOf(s, client);
    const R = ids.IID_IAUDIORENDERCLIENT;
    s.call(render, R, 'GetBuffer', [960, s.out]);
    s.call(render, R, 'ReleaseBuffer', [960, 0]);
    s.call(client, AUDCLNT, 'GetCurrentPadding', [s.out]);
    assert.equal(s.view.getUint32(s.out, true), 960);
    s.advance(10); // 480 frames at 48 kHz
    s.call(client, AUDCLNT, 'GetCurrentPadding', [s.out]);
    assert.equal(s.view.getUint32(s.out, true), 480);
    s.advance(100);
    s.call(client, AUDCLNT, 'GetCurrentPadding', [s.out]);
    assert.equal(s.view.getUint32(s.out, true), 0);
});

test('the clock counts played frames, and the volume sets the track gain', ()=>{
    const s = setup();
    const client = activeClient(s);
    initialize(s, client);
    const render = renderOf(s, client);
    s.call(render, ids.IID_IAUDIORENDERCLIENT, 'GetBuffer', [100, s.out]);
    s.call(render, ids.IID_IAUDIORENDERCLIENT, 'ReleaseBuffer', [100, 0]);
    s.track.queued = 40; // 60 frames played
    s.call(client, AUDCLNT, 'GetService', [s.guid(0x600, ids.IID_IAUDIOCLOCK), s.out + 16]);
    const clock = s.lastPointer().object;
    s.call(clock, ids.IID_IAUDIOCLOCK, 'GetPosition', [s.out + 32, 0]);
    assert.equal(s.view.getUint32(s.out + 32, true), 60);
    s.call(clock, ids.IID_IAUDIOCLOCK, 'GetFrequency', [s.out + 32]);
    assert.equal(s.view.getUint32(s.out + 32, true), 48000);

    s.call(client, AUDCLNT, 'GetService', [s.guid(0x600, ids.IID_ISIMPLEAUDIOVOLUME), s.out + 16]);
    const volume = s.lastPointer().object;
    const half = new DataView(new ArrayBuffer(4));
    half.setFloat32(0, 0.5, true);
    s.call(volume, ids.IID_ISIMPLEAUDIOVOLUME, 'SetMasterVolume', [half.getUint32(0, true), 0]);
    assert.equal(s.track.gain, 0.5);
    s.call(volume, ids.IID_ISIMPLEAUDIOVOLUME, 'SetMute', [1, 0]);
    assert.equal(s.track.gain, 0);
});

test('an unknown service is refused by name, and an unsupported format is rejected', ()=>{
    const s = setup();
    const client = activeClient(s);
    initialize(s, client);
    assert.equal(s.call(client, AUDCLNT, 'GetService',
        [s.guid(0x600, ids.IID_IMMDEVICE), s.out + 16]), ids.E_NOINTERFACE);
    assert.equal(s.view.getUint32(s.out + 16, true), 0);

    const second = activeClient(s);
    // 6 channels of 16-bit PCM.
    const at = 0x700;
    s.view.setUint16(at, 1, true);
    s.view.setUint16(at + 2, 6, true);
    s.view.setUint32(at + 4, 48000, true);
    s.view.setUint32(at + 8, 48000 * 12, true);
    s.view.setUint16(at + 12, 12, true);
    s.view.setUint16(at + 14, 16, true);
    assert.equal(s.call(second, AUDCLNT, 'Initialize', [0, 0, 0, 0, 0, 0, at, 0]),
        ids.AUDCLNT_E_UNSUPPORTED_FORMAT);
    assert.equal(s.call(second, AUDCLNT, 'IsFormatSupported', [0, at, s.out + 8]), 1);
    assert.ok(s.view.getUint32(s.out + 8, true) !== 0, 'the closest match is the mix format');
});

test('a 16-bit PCM stream is passed through untouched', ()=>{
    const s = setup();
    const client = activeClient(s);
    const at = 0x700;
    s.view.setUint16(at, 1, true);
    s.view.setUint16(at + 2, 2, true);
    s.view.setUint32(at + 4, 44100, true);
    s.view.setUint32(at + 8, 44100 * 4, true);
    s.view.setUint16(at + 12, 4, true);
    s.view.setUint16(at + 14, 16, true);
    assert.equal(s.call(client, AUDCLNT, 'Initialize', [0, 0, 0, 0, 0, 0, at, 0]), 0);
    assert.deepEqual(s.opened.at(-1), { sampleRate: 44100, channels: 2, bitsPerSample: 16 });
    const render = renderOf(s, client);
    s.call(render, ids.IID_IAUDIORENDERCLIENT, 'GetBuffer', [1, s.out]);
    s.view.setInt16(s.view.getUint32(s.out, true), 1234, true);
    s.view.setInt16(s.view.getUint32(s.out, true) + 2, -5, true);
    s.call(render, ids.IID_IAUDIORENDERCLIENT, 'ReleaseBuffer', [1, 0]);
    assert.deepEqual([...new Int16Array(s.track.written[0].buffer)], [1234, -5]);
});
