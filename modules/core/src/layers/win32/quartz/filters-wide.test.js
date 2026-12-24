/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * quartz's filters and their pins with every address past 4 GiB: no method cuts one or takes it
 * for null, and a file is read and parsed through them.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { processAt, wrongAddresses } from '../../graphics/seam/wide.fixture.js';
import { guestOf, methodsOf, oleEnv, programOf, slotOf } from '../ole32/wide-ole.fixture.js';
import { mediaTypes } from '../common/media-type.js';
import { registerQuartzClasses } from './graph.js';
import { CLSID_ASYNC_READER, CLSID_MEMORY_ALLOCATOR } from './interfaces.js';
import { CLSID_DSOUND_RENDER } from './renderers.js';

/** @typedef {import('../../graphics/seam/wide.fixture.js').WideProcess} WideProcess */

const P = null;
const PAST_4_GIB = 2 ** 32 + 0x20000000;
const ABOVE_2_GIB = 0x90000000;
const CLSID_WAVE_PARSER = '{D51BD5A1-7548-11CF-A520-0080C77EF58A}';
const IID = { FILTER: '{56A86895-0AD4-11CE-B03A-0020AF0BA770}',
    FILE_SOURCE: '{56A868A6-0AD4-11CE-B03A-0020AF0BA770}',
    READER: '{56A868AA-0AD4-11CE-B03A-0020AF0BA770}',
    ALLOCATOR: '{56A8689C-0AD4-11CE-B03A-0020AF0BA770}',
    INPUT: '{56A8689D-0AD4-11CE-B03A-0020AF0BA770}',
    CLOCK: '{56A86897-0AD4-11CE-B03A-0020AF0BA770}' };
const NONE = '{00000000-0000-0000-0000-000000000000}';
const STREAM = '{E436EB83-524F-11CE-9F53-0020AF0BA770}';
const WAVE = '{E436EB8B-524F-11CE-9F53-0020AF0BA770}';
const AUDIO = '{73647561-0000-0010-8000-00AA00389B71}';
const PCM = '{00000001-0000-0010-8000-00AA00389B71}';
const WAVE_FORMAT = '{05589F81-C356-11CE-BF01-00AA0055595A}';
/** A second of 8 kHz mono in a WAVE file, whose bytes count up. */
const FILE = (()=>{
    const bytes = new Uint8Array(44 + 8000);
    const view = new DataView(bytes.buffer);
    [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']].forEach(([at, text])=>
        [...String(text)].forEach((one, index)=>view.setUint8(Number(at) + index,
            one.charCodeAt(0))));
    [[4, 8036], [16, 16], [24, 8000], [28, 8000], [40, 8000]].forEach(([at, value])=>
        view.setUint32(at, value, true));
    [[20, 1], [22, 1], [32, 1], [34, 8]].forEach(([at, value])=>view.setUint16(at, value, true));
    bytes.subarray(44).forEach((_, at, data)=>{
        data[at] = at;
    });
    return bytes;
})();

/** @type {WeakSet<WideProcess>} */
const ready = new WeakSet();
/** An object of quartz's, by one of its interfaces. @param {string} clsid @param {string} iid */
const quartz = (clsid, iid)=>(/** @type {WideProcess} */ process)=>{
    const { ole } = oleEnv(process);
    if (!ready.has(process))
    {
        ready.add(process);
        const { guest, call } = programOf(process);
        registerQuartzClasses(ole.registry, /** @type {any} */ ({ guest, post: ()=>{},
            divergence: ()=>{}, video: { open: ()=>null },
            clock: { guest, now: ()=>1000, setEvent: ()=>{}, releaseSemaphore: ()=>{},
                at: ()=>({ cancel: ()=>{} }) },
            stream: { guest, allocate: ole.heap.allocate, free: ole.heap.free,
                publish: ole.vtables.publish, objectAt: process.vtables.objectAt,
                callGuest: call, currentThread: ()=>null },
            filters: { guest, allocate: ole.heap.allocate, free: ole.heap.free,
                publish: ole.vtables.publish, callGuest: call, currentThread: ()=>null,
                createInstance: (/** @type {string} */ one, /** @type {string} */ as)=>
                    ole.publish(ole.registry.create(one), as),
                files: { open: async(/** @type {string} */ path)=>(path === 'C:\\a.wav' ? {
                    size: FILE.length, close: ()=>{},
                    read: async(/** @type {number} */ offset, /** @type {number} */ length)=>
                        FILE.slice(offset, offset + length) } : null) } } }));
    }
    return ole.publish(ole.registry.create(clsid), iid);
};
/** @param {any} process @param {string} text */
const wide = (process, text)=>{
    const at = process.allocateFar(text.length * 2 + 2);
    guestOf(process).writeWide(at, text);
    return at;
};
/**
 * @param {any} process @param {number} on @param {string} name @param {(number | bigint)[]} args
 */
const call = async(process, on, name, ...args)=>
    (await process.call(on, slotOf(process, on, name), args)) | 0;
/** What a method answers through its last argument. */
const from = async(/** @type {any} */ process, /** @type {number} */ on,
    /** @type {string} */ name, /** @type {number[]} */ ...args)=>
{
    const out = process.allocateFar(8);
    assert.equal(await call(process, on, name, ...args, out), 0, name);
    return guestOf(process).ptr(out);
};
/** @param {any} process @param {number} pointer @param {string} iid */
const as = (process, pointer, iid)=>
    oleEnv(process).ole.publish(process.vtables.objectAt(pointer), iid);
/** An AM_MEDIA_TYPE of a WAVE stream. @param {any} process @param {number} at */
const waveStream = (process, at)=>{
    mediaTypes(guestOf(process), oleEnv(process).ole.heap).write(at, { major: STREAM, sub: WAVE,
        fixed: true, temporal: false, sampleSize: 1, formatType: NONE, format: new Uint8Array(0) });
    return at;
};
/** An AM_MEDIA_TYPE of the file's sound. @param {any} process @param {number} at */
const sound = (process, at)=>{
    mediaTypes(guestOf(process), oleEnv(process).ole.heap).write(at, { major: AUDIO, sub: PCM,
        fixed: true, temporal: false, sampleSize: 1, formatType: WAVE_FORMAT,
        format: Uint8Array.of(...FILE.subarray(20, 36), 0, 0) });
    return at;
};
const source = async(/** @type {WideProcess} */ process)=>{
    const filter = quartz(CLSID_ASYNC_READER, IID.FILTER)(process);
    assert.equal(await call(process, as(process, filter, IID.FILE_SOURCE), 'Load',
        wide(process, 'C:\\a.wav'), 0), 0);
    return filter;
};
const sourcePin = async(/** @type {WideProcess} */ process)=>
    from(process, await source(process), 'FindPin', wide(process, 'Output'));
const parser = quartz(CLSID_WAVE_PARSER, IID.FILTER);
const renderer = quartz(CLSID_DSOUND_RENDER, IID.FILTER);
/** The first pin of a filter. @param {(process: any) => any} make */
const pinOf = make=>async(/** @type {WideProcess} */ process)=>{
    const pins = await from(process, await make(process), 'EnumPins');
    const pin = process.allocateFar(8);
    assert.equal(await call(process, pins, 'Next', 1, pin, 0), 0);
    return guestOf(process).ptr(pin);
};

const interfaceOf = (/** @type {string} */ called, /** @type {(process: any) => any} */ make,
    /** @type {import('../ole32/wide-ole.fixture.js').Calls} */ more = {})=>
    methodsOf(processAt(8, PAST_4_GIB), called, make, more);
/** A media type in an argument's memory. */
const typeAt = (/** @type {number} */ word, write = sound)=>(/** @type {any} */ process,
    /** @type {number} */ _, /** @type {(word: number) => number} */ part)=>
    write(process, part(word));
const INTERFACES = [
    interfaceOf('IBaseFilter', source, { before: {
        FindPin: (process, _, part)=>guestOf(process).writeWide(part(0), 'Output') } }),
    interfaceOf('IFileSourceFilter', quartz(CLSID_ASYNC_READER, IID.FILE_SOURCE), { before: {
        Load: (process, _, part)=>guestOf(process).writeWide(part(0), 'C:\\a.wav') } }),
    interfaceOf('IPin of a source', sourcePin, { before: { Connect: typeAt(1, waveStream),
        QueryAccept: typeAt(0, waveStream) } }),
    interfaceOf('IPin of a renderer', pinOf(renderer), { before: {
        ReceiveConnection: typeAt(1), QueryAccept: typeAt(0) } }),
    interfaceOf('IMemInputPin', async process=>
        as(process, await pinOf(renderer)(process), IID.INPUT)),
    interfaceOf('IAsyncReader', async process=>as(process, await sourcePin(process), IID.READER),
        { given: { SyncRead: [[0, 8, P]] } }),
    interfaceOf('IReferenceClock of a renderer', quartz(CLSID_DSOUND_RENDER, IID.CLOCK)),
    interfaceOf('IEnumPins', async process=>from(process, await source(process), 'EnumPins'),
        { given: { Next: [[1, P, P]] } }),
    interfaceOf('IEnumMediaTypes', async process=>
        from(process, await sourcePin(process), 'EnumMediaTypes'),
    { given: { Next: [[1, P, P]] } }),
];
/** Arguments no method reads, and why. @type {Record<string, string>} */
const UNREAD = Object.fromEntries([
    ...['IPin of a source', 'IPin of a renderer'].flatMap(pin=>['apPin', 'nPin'].map(argument=>
        [`${pin}.QueryInternalConnections ${argument}`, 'E_NOTIMPL: all pins are joined'])),
    ...['pConnector', 'pmt'].map(argument=>
        [`IPin of a source.ReceiveConnection ${argument}`, 'an output pin is not connected to']),
    ...['pReceivePin', 'pmt'].map(argument=>
        [`IPin of a renderer.Connect ${argument}`, 'an input pin does not connect']),
    ['IBaseFilter.JoinFilterGraph pGraph', 'the graph is asked for later, by its whole address'],
    ['IBaseFilter.QueryVendorInfo pVendorInfo', 'E_NOTIMPL: no vendor is named'],
    ['IMemInputPin.GetAllocatorRequirements pProps', 'E_NOTIMPL: any will do'],
    ['IMemInputPin.Receive pSample', 'refused while the filter is stopped'],
]);

test('no method of a filter or a pin cuts an address past 4 GiB, or takes one for null', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 8,
        PAST_4_GIB)).wrong, []);
});

test('a 32-bit program\'s pointers above 2 GiB are its own', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 4,
        ABOVE_2_GIB)).wrong, []);
});

test('a number the program keeps with a request comes back as it was, whatever its bits', async()=>{
    for (const [width, base, values] of /** @type {[4 | 8, number, (number | bigint)[]][]} */ ([
        [4, ABOVE_2_GIB, [5, -1, 0x80000000 | 0]],
        [8, PAST_4_GIB, [5, 2 ** 33 + 7, 0xffffffffffffffffn, 0x7ff8_1234_5678_9abdn]]]))
    {
        for (const user of values)
        {
            const process = processAt(width, base);
            const guest = guestOf(process);
            const reader = as(process, await sourcePin(process), IID.READER);
            const pool = quartz(CLSID_MEMORY_ALLOCATOR, IID.ALLOCATOR)(process);
            const properties = process.allocateFar(16);
            guest.set32s(properties, [1, 64, 1, 0]);
            assert.equal(await call(process, pool, 'SetProperties', properties,
                process.allocateFar(16)), 0);
            assert.equal(await call(process, pool, 'Commit'), 0);
            const [sample, times, back] = [8, 16, 16].map(process.allocateFar);
            assert.equal(await call(process, pool, 'GetBuffer', sample, 0, 0, 0), 0);
            guest.set64(times, 0);
            guest.set64(times + 8, 80_000_000);
            assert.equal(await call(process, guest.ptr(sample), 'SetTime', times, times + 8), 0);
            assert.equal(await call(process, reader, 'Request', guest.ptr(sample), user), 0);
            guest.fill(back, 0xee, 16);
            assert.equal(await call(process, reader, 'WaitForNext', 0, back, back + 8), 0);
            const bits = width === 8 ? guest.u64(back + 8) : BigInt(guest.u32(back + 8));
            assert.equal(bits, BigInt.asUintN(width * 8, BigInt(user)));
            process.end();
        }
    }
});

for (const [width, base] of /** @type {[4 | 8, number][]} */ ([[4, ABOVE_2_GIB],
    [8, PAST_4_GIB]]))
{
    test(`a failed IEnumPins skip leaves the next pin in place, ${width * 8}-bit`, async()=>{
        const process = processAt(width, base);
        const pins = await from(process, await source(process), 'EnumPins');
        assert.equal(await call(process, pins, 'Skip', 2), 1);
        assert.equal(await call(process, pins, 'Skip', 1), 0);
        assert.equal(await call(process, pins, 'Next', 1, process.allocateFar(width), 0), 1);
        process.end();
    });

    test(`the WAVE Parser reads its file through the source's pin, ${width * 8}-bit`, async()=>{
        const process = processAt(width, base);
        const guest = guestOf(process);
        const wave = parser(process);
        const input = await from(process, wave, 'FindPin', wide(process, 'input pin'));
        assert.equal(await call(process, await sourcePin(process), 'Connect', input,
            waveStream(process, process.allocateFar(96))), 0);
        // The stream it found in the file: a pin of its own, of the file's sound.
        const output = await pinOf(()=>wave)(process);
        const types = await from(process, output, 'EnumMediaTypes');
        const out = process.allocateFar(8);
        assert.equal(await call(process, types, 'Next', 1, out, 0), 0);
        assert.deepEqual([guest.guid(guest.ptr(out)), guest.guid(guest.ptr(out) + 16)],
            [AUDIO, PCM]);
        process.end();
    });

    test(`a sound renderer's clock is the system's, asked at a time, ${width * 8}-bit`, async()=>{
        const process = processAt(width, base);
        const guest = guestOf(process);
        const clock = quartz(CLSID_DSOUND_RENDER, IID.CLOCK)(process);
        const [time, cookie] = [process.allocateFar(8), process.allocateFar(4)];
        guest.fill(time, 0xff, 8);
        assert.equal(await call(process, clock, 'GetTime', time), 0);
        assert.equal(guest.i64(time), 10_000_000n, 'a second, in hundred nanoseconds');
        // A base past a dword, then a stream time, an event and where the cookie goes.
        assert.equal(await call(process, clock, 'AdviseTime', 5, 1, 7, 0, 0x44, cookie), 0);
        assert.notEqual(guest.u32(cookie), 0);
        assert.equal(await call(process, clock, 'Unadvise', guest.u32(cookie)), 0);
        process.end();
    });
}
