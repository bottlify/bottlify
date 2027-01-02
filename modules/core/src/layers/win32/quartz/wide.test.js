/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The filter graph and its mappers with every address past 4 GiB: no method cuts one or takes
 * it for null.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { processAt, wrongAddresses } from '../../graphics/seam/wide.fixture.js';
import { guestOf, methodsOf, oleEnv, programOf, slotOf } from '../ole32/wide-ole.fixture.js';
import { createMemoryAllocator } from './allocator.js';
import { createFilterStore } from '../devenum/devenum.js';
import { VIDEOINFOHEADER } from '../common/media-type.js';
import { BITMAPINFOHEADER as B } from '../gdi32/structs.js';
import { MEDIASUBTYPE } from './colorspace.js';
import { FORMAT_VIDEO_INFO, MEDIATYPE_VIDEO, mediaType } from './filter.js';
import { connectVideo } from './video.js';
import { registerQuartzClasses } from './graph.js';
import { IID_IAM_FILTER_DATA } from './mapper.js';
import {
    CLSID_FILTER_GRAPH, CLSID_FILTER_MAPPER2, CLSID_MEMORY_ALLOCATOR, IID_IMEDIA_SAMPLE2,
    IID_IMEM_ALLOCATOR, IID_IBASIC_AUDIO, IID_IBASIC_VIDEO2,
    IID_IFILTER_GRAPH2, IID_IFILTER_MAPPER, IID_IFILTER_MAPPER3, IID_IGRAPH_CONFIG,
    IID_IGRAPH_VERSION, IID_IMEDIA_CONTROL, IID_IMEDIA_EVENT_EX, IID_IMEDIA_EVENT_SINK,
    IID_IMEDIA_FILTER,
    IID_IMEDIA_POSITION, IID_IMEDIA_SEEKING, IID_IOBJECT_WITH_SITE, IID_IVIDEO_FRAME_STEP,
    IID_IVIDEO_WINDOW,
} from './interfaces.js';

/** @typedef {import('../../graphics/seam/wide.fixture.js').WideProcess} WideProcess */

const P = null;
const FILTER = '{11111111-0000-0000-0000-000000000001}';
const VIDEO = '{73646976-0000-0010-8000-00AA00389B71}';
const NONE = '{00000000-0000-0000-0000-000000000000}';
const PAST_4_GIB = 2 ** 32 + 0x20000000;
const ABOVE_2_GIB = 0x90000000;

/** What the graph posted to the program's window. @type {WeakMap<WideProcess, any[]>} */
const posted = new WeakMap();
/**
 * An object of quartz's, by one of its interfaces.
 *
 * @param {string} clsid @param {string} iid
 */
const quartz = (clsid, iid)=>/** @type {(process: WideProcess) => number} */ (process=>{
    const { ole } = oleEnv(process);
    if (!ole.registry.isRegistered(clsid))
    {
        const { guest, call } = programOf(process);
        const memory = { guest, allocate: ole.heap.allocate, free: ole.heap.free,
            publish: ole.vtables.publish, objectAt: process.vtables.objectAt };
        registerQuartzClasses(ole.registry, /** @type {any} */ ({ guest,
            post: (/** @type {any} */ message)=>{
                posted.set(process, [...posted.get(process) ?? [], message]);
            },
            divergence: ()=>{}, video: { open: ()=>null },
            devices: { ...memory, allocateString: ()=>0, createInstance: ()=>0,
                store: createFilterStore() },
            // The mapper tests register their own filters in an empty catalogue.
            filters: clsid === CLSID_FILTER_GRAPH ? {
                ...memory, callGuest: call, currentThread: ()=>null,
                createInstance: (/** @type {string} */ id, /** @type {string} */ face)=>
                    ole.publish(ole.registry.create(id), face),
                files: { open: async()=>({ size: 0, read: async()=>new Uint8Array(0),
                    close: ()=>{} }) } } : undefined,
            stream: { ...memory, callGuest: call, currentThread: ()=>null } }));
    }
    return ole.publish(ole.registry.create(clsid), iid);
});
const graph = (/** @type {string} */ iid)=>quartz(CLSID_FILTER_GRAPH, iid);
const interfaceOf = (/** @type {string} */ called, /** @type {(process: any) => any} */ make,
    /** @type {import('../ole32/wide-ole.fixture.js').Calls} */ more = {})=>
    methodsOf(processAt(8, PAST_4_GIB), called, make, more);

const FILM = 'C:\\film.avi';
/** A file's name in the memory of the first argument, a BSTR's length before it. */
const film = (/** @type {any} */ process, /** @type {number} */ _, /** @type {any} */ part)=>{
    guestOf(process).set32(part(0) - 4, FILM.length * 2);
    guestOf(process).writeWide(part(0), FILM);
};
/** The end of a film, told to the graph. */
const ended = async(/** @type {WideProcess} */ process, /** @type {number} */ events)=>{
    const sink = oleEnv(process).ole.publish(process.vtables.objectAt(events),
        IID_IMEDIA_EVENT_SINK);
    const EC_COMPLETE = 1;
    assert.equal(await process.call(sink, slotOf(process, sink, 'Notify'),
        [EC_COMPLETE, 0, 0]), 0);
};

/** quartz's allocator with one buffer of 64 bytes, and a sample over it. */
const allocator = (/** @type {WideProcess} */ process)=>{
    const { ole } = oleEnv(process);
    if (!ole.registry.isRegistered(CLSID_MEMORY_ALLOCATOR))
    {
        ole.registry.registerClass(CLSID_MEMORY_ALLOCATOR, createMemoryAllocator({
            guest: guestOf(process), allocate: ole.heap.allocate, free: ole.heap.free,
            publish: ole.vtables.publish }));
    }
    return ole.publish(ole.registry.create(CLSID_MEMORY_ALLOCATOR), IID_IMEM_ALLOCATOR);
};
/** The allocator given its buffers. */
const committed = async(/** @type {WideProcess} */ process, /** @type {number} */ pool)=>{
    const properties = process.allocateFar(16);
    guestOf(process).set32s(properties, [1, 64, 1, 0]);
    assert.equal(await process.call(pool, slotOf(process, pool, 'SetProperties'),
        [properties, process.allocateFar(16)]), 0);
    assert.equal(await process.call(pool, slotOf(process, pool, 'Commit'), []), 0);
};
const sample = async(/** @type {WideProcess} */ process)=>{
    const pool = allocator(process);
    await committed(process, pool);
    const out = process.allocateFar(8);
    assert.equal(await process.call(pool, slotOf(process, pool, 'GetBuffer'), [out, 0, 0, 0]), 0);
    return oleEnv(process).ole.publish(process.vtables.objectAt(guestOf(process).ptr(out)),
        IID_IMEDIA_SAMPLE2);
};
/** A sample's times set by a method. @param {string} name */
const timed = name=>async(/** @type {WideProcess} */ process, /** @type {number} */ made)=>
    assert.equal(await process.call(made, slotOf(process, made, name),
        [process.allocateFar(8), process.allocateFar(8)]), 0);
/** A graph's film run and ended: what a wait for its end is answered with. */
const ranOut = async(/** @type {WideProcess} */ process, /** @type {number} */ events)=>{
    const control = oleEnv(process).ole.publish(process.vtables.objectAt(events),
        IID_IMEDIA_CONTROL);
    assert.ok((await process.call(control, slotOf(process, control, 'Run'), []) | 0) >= 0);
    await ended(process, events);
};
/** The class of zeros registered, whose pins are then named. */
const registered = async(/** @type {WideProcess} */ process, /** @type {number} */ mapper)=>
    assert.equal(await process.call(mapper, slotOf(process, mapper, 'RegisterFilter'),
        [0, 0, 0, 0, process.base, 0]) | 0, 0);

const INTERFACES = [
    interfaceOf('IFilterGraph2', graph(IID_IFILTER_GRAPH2), {
        before: { RenderFile: film, AddSourceFilter: film },
    }),
    interfaceOf('IMediaControl', graph(IID_IMEDIA_CONTROL),
        { before: { RenderFile: film, AddSourceFilter: film } }),
    interfaceOf('IMediaEventEx', graph(IID_IMEDIA_EVENT_EX),
        { before: { GetEvent: ended, WaitForCompletion: ranOut } }),
    interfaceOf('IVideoWindow', graph(IID_IVIDEO_WINDOW), { before: {
        put_Caption: (process, self, part)=>{
            const object = process.vtables.objectAt(self);
            assert.ok(object);
            object.state.loaded = true;
            film(process, self, part);
        },
    } }),
    interfaceOf('IBasicVideo2', graph(IID_IBASIC_VIDEO2), { before: {
        GetVideoPaletteEntries: (process, self)=>{
            // Entry one is present, so the sweep must see both output addresses.
            const format = new Uint8Array(VIDEOINFOHEADER.SIZE + 8);
            const view = new DataView(format.buffer, VIDEOINFOHEADER.bmiHeader);
            view.setUint32(B.biSize, B.SIZE, true);
            view.setUint32(B.biWidth, 32, true);
            view.setUint32(B.biHeight, 24, true);
            view.setUint16(B.biPlanes, 1, true);
            view.setUint16(B.biBitCount, 8, true);
            view.setUint32(B.biClrUsed, 2, true);
            const object = process.vtables.objectAt(self);
            assert.ok(object);
            assert.equal(connectVideo(object.state.video, mediaType({
                major: MEDIATYPE_VIDEO, sub: MEDIASUBTYPE.RGB8, formatType: FORMAT_VIDEO_INFO,
                format,
            })), 0);
        },
    } }),
    interfaceOf('IBasicAudio', graph(IID_IBASIC_AUDIO)),
    interfaceOf('IMediaPosition', graph(IID_IMEDIA_POSITION)),
    interfaceOf('IMediaSeeking', graph(IID_IMEDIA_SEEKING)),
    interfaceOf('IGraphConfig', graph(IID_IGRAPH_CONFIG)),
    interfaceOf('IGraphVersion', graph(IID_IGRAPH_VERSION)),
    interfaceOf('IMediaFilter', graph(IID_IMEDIA_FILTER)),
    interfaceOf('IObjectWithSite', graph(IID_IOBJECT_WITH_SITE)),
    interfaceOf('IVideoFrameStep', graph(IID_IVIDEO_FRAME_STEP)),
    interfaceOf('IMemAllocator', allocator, { before: { GetBuffer: committed,
        SetProperties: (process, _, part)=>guestOf(process).set32s(part(0), [1, 64, 1, 0]) } }),
    interfaceOf('IMediaSample2', sample, { given: { SetProperties: [[64, P]] },
        before: { GetTime: timed('SetTime'), GetMediaTime: timed('SetMediaTime') } }),
    interfaceOf('IFilterMapper', quartz(CLSID_FILTER_MAPPER2, IID_IFILTER_MAPPER),
        { before: { RegisterPin: registered, UnregisterPin: registered } }),
    // A REGFILTER2 of the second form, with no pins.
    interfaceOf('IFilterMapper3', quartz(CLSID_FILTER_MAPPER2, IID_IFILTER_MAPPER3), { before: {
        RegisterFilter: (process, _, part)=>guestOf(process).set32(part(5), 2),
    } }),
];
const of = (/** @type {string} */ one, /** @type {string[]} */ ...names)=>
    names.map(argument=>`${one}.${argument}`);
/** Arguments no method reads, and why. @type {Record<string, string>} */
const UNREAD = Object.fromEntries(/** @type {[string, string[]][]} */ ([
    ['looked for among the graph\'s own, by its whole address', of('IFilterGraph2',
        'RemoveFilter pFilter', 'Render ppinOut')],
    ['the graph is empty and no list of files is read', of('IFilterGraph2',
        'FindFilterByName pName', 'RenderFile lpcwstrPlayList')],
    ['known by its whole address, and a buffer is handed out whatever its times',
        of('IMemAllocator', 'ReleaseBuffer pBuffer', 'GetBuffer pStartTime',
            'GetBuffer pEndTime')],
    ['refused: a graph makes no source for a script',
        ['IMediaControl.AddSourceFilter strFilename']],
    ['accepted and not kept', ['IFilterMapper.RegisterFilterInstance Name',
        'IFilterMapper.RegisterPin ConnectsToPin',
        ...of('IFilterMapper3', 'CreateCategory clsidCategory', 'CreateCategory Description')]],
    ['no filter here is of a medium or a pin category', of('IFilterMapper3',
        'EnumMatchingFilters pMedIn', 'EnumMatchingFilters pMedOut',
        'EnumMatchingFilters pPinCategoryIn', 'EnumMatchingFilters pPinCategoryOut')],
    ['read once a site is set', ['IObjectWithSite.GetSite riid']],
    ['no filter here steps a frame', of('IVideoFrameStep', 'Step pStepObject',
        'CanStep pStepObject')],
]).flatMap(([why, which])=>which.map(argument=>[argument, why])));

test('no method of the filter graph cuts an address past 4 GiB, or takes one for null', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 8,
        PAST_4_GIB)).wrong, []);
});

test('a notify message carries the instance data whole, and an owner is a handle', async()=>{
    const process = processAt(8, PAST_4_GIB);
    const guest = guestOf(process);
    const events = graph(IID_IMEDIA_EVENT_EX)(process);
    const call = async(/** @type {number} */ on, /** @type {string} */ name,
        /** @type {any[]} */ ...args)=>
        assert.equal(await process.call(on, slotOf(process, on, name), args) | 0, 0, name);
    const instance = process.allocateFar(8);
    await call(events, 'SetNotifyWindow', 0x44, 0x8001, instance);
    const control = oleEnv(process).ole.publish(process.vtables.objectAt(events),
        IID_IMEDIA_CONTROL);
    await process.call(control, slotOf(process, control, 'Run'), []);
    await ended(process, events);
    assert.deepEqual(posted.get(process)?.at(-1), { hwnd: 0x44, message: 0x8001, wParam: 0,
        lParam: instance | 0, wide: { l: BigInt(instance) } });
    const window = oleEnv(process).ole.publish(process.vtables.objectAt(events),
        IID_IVIDEO_WINDOW);
    const out = process.allocateFar(8);
    guest.fill(out, 0xee, 8);
    await call(window, 'put_Owner', 0x44);
    await call(window, 'get_Owner', out);
    assert.equal(guest.u64(out), 0x44n);
    process.end();
});

test('a 32-bit program\'s pointers above 2 GiB are its own', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 4,
        ABOVE_2_GIB)).wrong, []);
});

for (const [width, base] of /** @type {[4 | 8, number][]} */ ([[4, ABOVE_2_GIB],
    [8, PAST_4_GIB]]))
{
    /** A REGFILTER2 of one input pin that takes one kind of media. @param {WideProcess} process */
    const registration = process=>{
        const guest = guestOf(process);
        const guid = (/** @type {string} */ text)=>{
            const at = process.allocateFar(16);
            guest.setGuid(at, text);
            return at;
        };
        const [filter, pin, type] = [24, 48, 16].map(process.allocateFar);
        guest.set32s(filter, [2, 0x200000, 1]);
        guest.setPtr(filter + (width === 8 ? 16 : 12), pin);
        guest.set32s(pin, [0, 1, 1]);
        guest.setPtr(pin + (width === 8 ? 16 : 12), type);
        guest.setPtr(type, guid(VIDEO));
        guest.setPtr(type + width, guid(NONE));
        return { filter, guid };
    };

    test(`a filter's registration is read as the process lays it out, ${width * 8}-bit`,
        async()=>{
            const process = processAt(width, base);
            const guest = guestOf(process);
            const { filter, guid } = registration(process);
            const mapper = quartz(CLSID_FILTER_MAPPER2, IID_IFILTER_MAPPER3)(process);
            const call = (/** @type {number} */ on, /** @type {string} */ name,
                /** @type {number[]} */ ...args)=>
                process.call(on, slotOf(process, on, name), args);
            const name = process.allocateFar(32);
            guest.writeWide(name, 'Renderer');
            assert.equal(await call(mapper, 'RegisterFilter', guid(FILTER), name, 0, 0, 0,
                filter), 0);
            /** How many filters take a kind of media. @param {string} kind */
            const taking = async kind=>{
                const [types, out, found, fetched] = [32, 8, 8, 8].map(process.allocateFar);
                guest.setGuid(types, kind);
                assert.equal(await call(mapper, 'EnumMatchingFilters', out, 0, 0, 0, 1, 1, types,
                    0, 0, 0, 0, 0, 0, 0, 0), 0);
                await call(guest.ptr(out), 'Next', 1, found, fetched);
                return guest.u32(fetched);
            };
            assert.deepEqual([await taking(VIDEO), await taking(FILTER)], [1, 0]);
            process.end();
        });

    test(`a sample's properties name its buffer, ${width * 8}-bit`, async()=>{
        const process = processAt(width, base);
        const guest = guestOf(process);
        const made = await sample(process);
        const [size, buffer, room] = width === 8 ? [64, 48, 56] : [48, 40, 44];
        const [properties, data] = [size, 8].map(process.allocateFar);
        assert.equal(await process.call(made, slotOf(process, made, 'GetProperties'),
            [size, properties]), 0);
        assert.equal(await process.call(made, slotOf(process, made, 'GetPointer'), [data]), 0);
        assert.equal(guest.u32(properties), size, 'cbData');
        assert.ok(guest.ptr(data) >= base);
        assert.deepEqual([guest.ptr(properties + buffer), guest.u32(properties + room)],
            [guest.ptr(data), 64]);
        process.end();
    });

    test(`a filter's data is parsed into the process's own structures, ${width * 8}-bit`,
        async()=>{
            const process = processAt(width, base);
            const guest = guestOf(process);
            const { filter } = registration(process);
            const data = quartz(CLSID_FILTER_MAPPER2, IID_IAM_FILTER_DATA)(process);
            const [out, size, parsed] = [8, 8, 8].map(process.allocateFar);
            assert.equal(await process.call(data, slotOf(process, data, 'CreateFilterData'),
                [filter, out, size]), 0);
            assert.equal(await process.call(data, slotOf(process, data, 'ParseFilterData'),
                [guest.ptr(out), guest.u32(size), parsed]), 0);
            const again = guest.ptr(guest.ptr(parsed));
            assert.deepEqual([guest.u32(again), guest.u32(again + 4), guest.u32(again + 8)],
                [2, 0x200000, 1]);
            const pin = guest.ptr(again + (width === 8 ? 16 : 12));
            const type = guest.ptr(pin + (width === 8 ? 16 : 12));
            assert.deepEqual([guest.guid(guest.ptr(type)), guest.guid(guest.ptr(type + width))],
                [VIDEO, NONE]);
            process.end();
        });
}
