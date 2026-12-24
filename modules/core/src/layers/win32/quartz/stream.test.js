/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createComRegistry } from '../ole32/objects.js';
import { formatGuid } from '../../../system/guid.js';
import { registerQuartzClasses } from './graph.js';
import { IID_IFILE_SOURCE_FILTER } from './filesource.js';
import { AM_MEDIA_TYPE } from '../common/media-type.js';
import { createStreaming, packBottomUpRgb24 } from './stream.js';
import {
    CLSID_ASYNC_READER, CLSID_FILTER_GRAPH, CLSID_FILTER_GRAPH_NO_THREAD, IID_IBASE_FILTER,
    IID_IBASIC_VIDEO,
    CLSID_SYSTEM_CLOCK, IID_IMEDIA_FILTER, IID_IREFERENCE_CLOCK, IID_IAM_FILTER_MISC_FLAGS,
    CLSID_MEMORY_ALLOCATOR, IID_IMEM_ALLOCATOR, IID_IOBJECT_WITH_SITE,
    FILTER_INFO, IID_IFILTER_GRAPH2, IID_IGRAPH_BUILDER, IID_IMEDIA_CONTROL, IID_IMEDIA_EVENT,
    IID_IMEDIA_EVENT_SINK, IID_IMEDIA_POSITION, IID_IMEDIA_SEEKING, IID_IMEM_INPUT_PIN,
    IID_IPIN, PIN_INFO,
} from './interfaces.js';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';

const S_OK = 0;
const S_FALSE = 1;
const E_NOTIMPL = 0x80004001;
const E_ABORT = 0x80004004;
const E_NOINTERFACE = 0x80004002;
const VFW_E_NOT_FOUND = 0x80040216;
const EC_COMPLETE = 1;

const MEDIATYPE_VIDEO = '{73646976-0000-0010-8000-00AA00389B71}';
const MEDIASUBTYPE_RGB24 = '{E436EB7D-524F-11CE-9F53-0020AF0BA770}';
const FORMAT_VIDEO_INFO = '{05589F80-C356-11CE-BF01-00AA0055595A}';

/** A 2x2 film of `frames` frames: pixel (x, y) of frame n is BGRA (n, x, y, 255). */
function film(frames = 3){
    let given = 0;
    return {
        width: 2, height: 2, fps: 10, frameCount: frames, hasVideo: true, hasAudio: false,
        sampleRate: 0, channels: 0, closed: false,
        decode(){
            if (given >= frames)
            {
                return 'end';
            }
            given++;
            return 'frame';
        },
        frame(){
            const bgra = new Uint8Array(16);
            for (let y = 0; y < 2; y++)
            {
                for (let x = 0; x < 2; x++)
                {
                    bgra.set([given, x, y, 255], (y * 2 + x) * 4);
                }
            }
            return bgra;
        },
        readAudio: ()=>null,
        close(){
            this.closed = true;
        },
    };
}

/**
 * A machine with guest memory, the program's objects as tables of JS routines
 * standing at guest addresses, and a streaming thread the test turns by hand.
 * @param {4 | 8} [width]
 */
function machine(width = 4){
    const bytes = new Uint8Array(0x20000);
    const view = new DataView(bytes.buffer);
    const guest = guestOver(bytes, width);
    let free = 0x8000;
    /** @param {number} size */
    const allocate = size=>{
        const at = free;
        free += (size + 15) & ~15;
        return at;
    };
    /** @type {Map<number, (args: number[]) => number | Promise<number>>} */
    const routines = new Map();
    let nextRoutine = 0x7000_0000;
    /** @type {Map<number, { object: any, iid: string }>} */
    const published = new Map();
    /** @type {Map<any, Map<string, number>>} */
    const pointers = new Map();
    /** @type {{ entry: number, args: number[], done?: () => void, tag?: any }[]} */
    const queue = [];
    const thread = { name: 'main' };

    /**
     * One of the program's objects: a vtable of routines, IUnknown's three first.
     *
     * @param {((args: number[]) => number | Promise<number>)[]} methods
     */
    const guestObject = methods=>{
        const self = allocate(8);
        const table = allocate(methods.length * width);
        guest.setPtr(self, table);
        methods.forEach((method, slot)=>{
            const entry = nextRoutine++;
            routines.set(entry, method);
            guest.setPtr(table + slot * width, entry);
        });
        return self;
    };

    const host = {
        bytes, view, queue, thread,
        guest,
        /** @param {number} at @param {string} text */
        putWide(at, text){
            [...text].forEach((ch, i)=>view.setUint16(at + i * 2, ch.charCodeAt(0), true));
            view.setUint16(at + text.length * 2, 0, true);
        },
        post: ()=>{},
        divergence: ()=>{},
        opened: /** @type {string[]} */ ([]),
        /** @type {ReturnType<typeof film>[]} */
        clips: [],
        video: {
            /** @param {string} path */
            open(path){
                host.opened.push(path);
                const clip = film();
                host.clips.push(clip);
                return Promise.resolve(clip);
            },
        },
        stream: {
            guest,
            allocate,
            free: ()=>{},
            /** @param {number} entry @param {number[]} args */
            callGuest: async(entry, args)=>{
                const routine = routines.get(entry);
                assert.ok(routine, `no routine at 0x${entry.toString(16)}`);
                return (await routine(args)) >>> 0;
            },
            currentThread: ()=>thread,
            /** @param {any} object @param {string} iid */
            publish(object, iid){
                let byIid = pointers.get(object);
                if (!byIid)
                {
                    byIid = new Map();
                    pointers.set(object, byIid);
                }
                const known = byIid.get(iid);
                if (known !== undefined)
                {
                    return known;
                }
                const at = allocate(8);
                byIid.set(iid, at);
                published.set(at, { object, iid });
                return at;
            },
            objectAt: (/** @type {number} */ at)=>published.get(at)?.object ?? null,
            notices: {
                /**
                 * @param {number} entry @param {number[]} args @param {() => void} [done]
                 * @param {any} [tag]
                 */
                deliver: (entry, args, done, tag)=>queue.push({ entry, args, done, tag }),
                /** @param {any} tag */
                drop(tag){
                    const dropped = queue.filter(notice=>notice.tag === tag);
                    queue.splice(0, queue.length, ...queue.filter(notice=>notice.tag !== tag));
                    return dropped;
                },
            },
        },
    };

    /** Runs what the streaming thread owes, in order. */
    const pump = async()=>{
        while (queue.length > 0)
        {
            const next = /** @type {{ entry: number, args: number[], done?: () => void }} */ (
                queue.shift());
            await host.stream.callGuest(next.entry, next.args);
            next.done?.();
        }
    };

    /** Calls a method of one of our objects the way the program would. @param {number} pointer @param {string} name @param {number[]} [args] */
    const invoke = (pointer, name, args = [])=>{
        const record = published.get(pointer);
        assert.ok(record, `0x${pointer.toString(16)} is not one of ours`);
        const methods = record.object.interfaceFor(record.iid).methods;
        const method = methods.find((/** @type {any} */ m)=>m.name === name);
        assert.ok(method?.invoke, `${name} is not implemented`);
        return method.invoke(record.object, args);
    };

    return { host, allocate, guestObject, pump, invoke, view, bytes };
}

/**
 * A renderer as the SDK's base classes build one: accepts RGB24 in a
 * VIDEOINFOHEADER, takes the allocator it is offered, copies each sample it is
 * given, and tells the graph EC_COMPLETE at the end of the stream.
 *
 * @param {ReturnType<typeof machine>} m
 */
function renderer(m, automatic = false){
    const seen = {
        refs: 0, graph: 0, pauseResult: S_OK, states: /** @type {string[]} */ ([]),
        mediaType: /** @type {any} */ (null),
        connector: 0, allocator: 0, frames: /** @type {number[][]} */ ([]),
        discontinuities: /** @type {number[]} */ ([]), flushes: 0, ended: 0, filter: 0, pin: 0,
        memInput: 0,
    };
    /** @type {((args: number[]) => number | Promise<number>)[]} */
    const iunknown = [
        ([, iid, out])=>{
            const asked = formatGuid(m.bytes.slice(iid, iid + 16));
            const answer = asked === IID_IMEM_INPUT_PIN ? seen.memInput
                : asked === IID_IPIN ? seen.pin : 0;
            m.view.setUint32(out, answer, true);
            if (answer === 0)
            {
                return E_NOINTERFACE;
            }
            seen.refs++;
            return S_OK;
        },
        ()=>++seen.refs,
        ()=>--seen.refs,
    ];
    const graphCall = (/** @type {string} */ iid, /** @type {string} */ name, /** @type {number[]} */ args)=>{
        const object = m.host.stream.objectAt(seen.graph);
        return m.invoke(m.host.stream.publish(object, iid), name, args);
    };
    seen.filter = m.guestObject([
        ...iunknown,
        ()=>S_OK, // GetClassID
        ()=>(seen.states.push('stop'), S_OK),
        ()=>(seen.states.push('pause'), seen.pauseResult),
        ()=>(seen.states.push('run'), S_OK),
        ()=>S_OK, ()=>S_OK, ()=>S_OK,
        ([, out])=>{ // EnumPins
            if (!automatic)
            {
                return S_OK;
            }
            let sent = false;
            const pins = m.guestObject([...iunknown, ([, count, at])=>{
                assert.equal(count, 1);
                if (sent)
                {
                    return S_FALSE;
                }
                sent = true;
                seen.refs++;
                m.view.setUint32(at, seen.pin, true);
                return S_OK;
            }]);
            m.view.setUint32(out, pins, true);
            seen.refs++;
            return S_OK;
        },
        ()=>S_OK, ()=>S_OK,
        ([, graph])=>{
            seen.graph = graph;
            return S_OK;
        },
        ()=>S_OK,
    ]);
    seen.pin = m.guestObject([
        ...iunknown,
        ()=>S_OK, // Connect
        ([, connector, mt])=>{
            const guid = (/** @type {number} */ at)=>formatGuid(m.bytes.slice(at, at + 16));
            const format = m.view.getUint32(mt + 0x44, true);
            seen.mediaType = {
                major: guid(mt), sub: guid(mt + 0x10), formatType: guid(mt + 0x2c),
                formatBytes: m.view.getUint32(mt + 0x40, true),
                width: m.view.getInt32(format + 0x34, true),
                height: m.view.getInt32(format + 0x38, true),
                bits: m.view.getUint16(format + 0x3e, true),
            };
            const accepted = seen.mediaType.major === MEDIATYPE_VIDEO
                && seen.mediaType.sub === MEDIASUBTYPE_RGB24
                && seen.mediaType.formatType === FORMAT_VIDEO_INFO
                && seen.mediaType.formatBytes >= 0x58;
            if (accepted)
            {
                seen.connector = connector;
                seen.refs++;
            }
            return accepted ? S_OK : 0x80004005;
        },
        ()=>{
            seen.connector = 0;
            return S_OK;
        },
        ()=>0x80040209, // ConnectedTo: VFW_E_NOT_CONNECTED
        ()=>S_OK, ()=>S_OK,
        ([, out])=>{
            m.view.setUint32(out, 0, true); // PINDIR_INPUT
            return S_OK;
        },
        ()=>S_OK, ()=>S_OK, ()=>S_OK, ()=>S_OK,
        ()=>{
            seen.ended++;
            return graphCall(IID_IMEDIA_EVENT_SINK, 'Notify', [EC_COMPLETE, 0, seen.filter]);
        },
        ()=>(seen.flushes++, S_OK),
        ()=>S_OK,
        ()=>S_OK,
    ]);
    seen.memInput = m.guestObject([
        ...iunknown,
        ()=>S_OK, // GetAllocator
        ([, allocator])=>{
            seen.allocator = allocator;
            return S_OK;
        },
        ()=>S_OK,
        ([, sample])=>{
            const out = m.allocate(4);
            assert.equal(m.invoke(sample, 'GetPointer', [out]), S_OK);
            const at = m.view.getUint32(out, true);
            const length = m.invoke(sample, 'GetActualDataLength');
            seen.frames.push([...m.bytes.slice(at, at + length)]);
            seen.discontinuities.push(/** @type {number} */ (m.invoke(sample, 'IsDiscontinuity')));
            return S_OK;
        },
    ]);
    return seen;
}

/** A graph with the renderer joined and the film connected, as a texture-movie player builds it. */
async function built(automatic = false){
    const m = machine();
    const registry = createComRegistry();
    const { tick } = registerQuartzClasses(registry, /** @type {any} */ (m.host));
    const graphObject = registry.create(CLSID_FILTER_GRAPH);
    assert.ok(graphObject);
    const graph = m.host.stream.publish(graphObject, IID_IGRAPH_BUILDER);
    const seen = renderer(m, automatic);

    const name = m.allocate(64);
    m.host.putWide(name, 'TEXTURERENDERER');
    assert.equal(await m.invoke(graph, 'AddFilter', [seen.filter, name]), S_OK);

    const path = m.allocate(128);
    m.host.putWide(path, String.raw`C:\App\Movies\Menu.avi`);
    const out = m.allocate(4);
    if (automatic)
    {
        const opening = m.invoke(graph, 'RenderFile', [path, 0]);
        const before = m.host.stream.currentThread;
        m.host.stream.currentThread = ()=>{ throw Error('caller is parked'); };
        assert.equal(await opening, S_OK);
        m.host.stream.currentThread = before;
        return { m, graph, graphObject, seen, tick, source: 0, pin: seen.connector };
    }
    assert.equal(await m.invoke(graph, 'AddSourceFilter', [path, 0, out]), S_OK);
    const source = m.view.getUint32(out, true);

    const pinName = m.allocate(32);
    m.host.putWide(pinName, 'Output');
    assert.equal(m.invoke(source, 'FindPin', [pinName, out]), S_OK);
    const pin = m.view.getUint32(out, true);
    assert.equal(await m.invoke(graph, 'Connect', [pin, seen.pin]), S_OK);
    return { m, graph, graphObject, seen, tick, source, pin };
}

test('RenderFile connects a guest renderer across an async open and delivers the film', async()=>{
    const { m, seen, graphObject, tick } = await built(true);
    assert.ok(seen.connector);
    assert.deepEqual(m.host.opened, [String.raw`C:\App\Movies\Menu.avi`]);
    assert.ok(seen.allocator);
    assert.equal(seen.mediaType.sub, MEDIASUBTYPE_RGB24);
    const control = m.host.stream.publish(graphObject, IID_IMEDIA_CONTROL);
    assert.equal(await m.invoke(control, 'Run'), S_OK);
    tick(0);
    await m.pump();
    assert.equal(seen.frames.length, 1);
    const media = m.host.stream.publish(graphObject, IID_IMEDIA_POSITION);
    const out = m.allocate(8);
    assert.equal(m.invoke(media, 'get_Duration', [out]), S_OK);
    assert.equal(m.view.getFloat64(out, true), 0.3);
    assert.equal(m.invoke(media, 'get_CurrentPosition', [out]), S_OK);
    assert.equal(m.view.getFloat64(out, true), 0.1);
    const video = m.host.stream.publish(graphObject, IID_IBASIC_VIDEO);
    assert.equal(m.invoke(video, 'get_AvgTimePerFrame', [out]), S_OK);
    assert.equal(m.view.getFloat64(out, true), 0.1);
    await releaseAll(graphObject);
    assert.equal(seen.connector, 0);
    assert.equal(m.host.clips[0].closed, true);
});

test('a renderer the program wrote joins the graph and is offered bottom-up RGB24', async()=>{
    const { m, seen, graph, pin } = await built();
    assert.notEqual(seen.graph, 0, 'told which graph it is in');
    assert.equal(m.host.stream.objectAt(seen.graph), m.host.stream.objectAt(graph));
    assert.deepEqual(seen.mediaType, {
        major: MEDIATYPE_VIDEO, sub: MEDIASUBTYPE_RGB24, formatType: FORMAT_VIDEO_INFO,
        formatBytes: 0x58, width: 2, height: 2, bits: 24,
    });
    assert.equal(seen.connector, pin, 'connected to the source pin');
    assert.notEqual(seen.allocator, 0, 'handed an allocator');
    assert.deepEqual(m.host.opened, [String.raw`C:\App\Movies\Menu.avi`]);
});

test('running feeds a frame at a time by the film clock, then ends in EC_COMPLETE', async()=>{
    const { m, seen, graph, tick } = await built();
    const control = m.host.stream.publish(m.host.stream.objectAt(graph), IID_IMEDIA_CONTROL);
    assert.equal(await m.invoke(control, 'Run'), S_OK);
    assert.deepEqual(seen.states, ['pause', 'run'], 'paused, then run');

    tick(1000);
    tick(1050);
    assert.equal(m.host.queue.length, 1, 'the next sample waits for the renderer to return');
    await m.pump();
    // Frame 1, bottom row first: (x, y=1) then (x, y=0), three bytes a pixel,
    // each row padded to four bytes.
    assert.deepEqual(seen.frames[0], [1, 0, 1, 1, 1, 1, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0]);
    assert.deepEqual(seen.discontinuities, [S_OK], 'the first sample starts the stream');

    tick(1050);
    assert.equal(m.host.queue.length, 0, 'the second frame is not due yet');
    tick(1100);
    await m.pump();
    tick(1200);
    await m.pump();
    assert.deepEqual(seen.frames.map(frame=>frame[0]), [1, 2, 3]);
    assert.deepEqual(seen.discontinuities, [S_OK, S_FALSE, S_FALSE]);

    tick(1300);
    await m.pump();
    assert.equal(seen.ended, 1, 'EndOfStream after the last frame');
    const events = m.host.stream.publish(m.host.stream.objectAt(graph), IID_IMEDIA_EVENT);
    const codes = m.allocate(12);
    assert.equal(m.invoke(events, 'GetEvent', [codes, codes + 4, codes + 8, 0]), S_OK);
    assert.equal(m.view.getInt32(codes, true), EC_COMPLETE);
    assert.equal(m.invoke(events, 'GetEvent', [codes, codes + 4, codes + 8, 0]), E_ABORT);
    tick(1400);
    assert.equal(m.host.queue.length, 0, 'nothing after the end');
});

test('a film whose bytes are on their way is not at its end, and goes on with them', async()=>{
    const { m, seen, graph, tick } = await built();
    const control = m.host.stream.publish(m.host.stream.objectAt(graph), IID_IMEDIA_CONTROL);
    assert.equal(await m.invoke(control, 'Run'), S_OK);
    const clip = m.host.clips[0];
    const { decode } = clip;
    tick(1000);
    await m.pump();
    clip.decode = ()=>/** @type {any} */ ('wait');
    for (let at = 1100; at <= 2000; at += 100)
    {
        tick(at);
        await m.pump();
    }
    assert.deepEqual([seen.frames.length, seen.ended], [1, 0]);
    clip.decode = decode;
    for (let at = 2100; at <= 2500; at += 100)
    {
        tick(at);
        await m.pump();
    }
    // The frame due when they came was a tick late by then, and the newest is sent.
    assert.deepEqual(seen.frames.map(frame=>frame[0]), [1, 3]);
    assert.equal(seen.ended, 1);
});

test('a seek to the start opens the film again and flushes the renderer first', async()=>{
    const { m, seen, graph, tick } = await built();
    const object = m.host.stream.objectAt(graph);
    await m.invoke(m.host.stream.publish(object, IID_IMEDIA_CONTROL), 'Run');
    for (const at of [0, 100, 200, 300])
    {
        tick(at);
        await m.pump();
    }
    assert.equal(seen.ended, 1);

    // put_CurrentPosition(0.0): a double pushed as two zero words.
    const position = m.host.stream.publish(object, IID_IMEDIA_POSITION);
    assert.equal(await m.invoke(position, 'put_CurrentPosition', [0, 0]), S_OK);
    assert.equal(m.host.opened.length, 2, 'opened again');
    assert.equal(m.host.clips[0].closed, true, 'and the first let go');
    tick(400);
    await m.pump();
    assert.equal(seen.flushes, 1, 'flushed, which clears the end of stream it held');
    assert.equal(seen.frames.at(-1)?.[0], 1, 'from the first frame');
    assert.equal(seen.discontinuities.at(-1), S_OK, 'marked as a break in the stream');
});

test('the source pin is found by its name, and a pin the graph does not own connects itself',
    async()=>{
        const { m, graph, source, seen } = await built();
        const out = m.allocate(4);
        const wrong = m.allocate(32);
        m.host.putWide(wrong, 'Input');
        assert.equal(m.invoke(source, 'FindPin', [wrong, out]), VFW_E_NOT_FOUND);
        assert.equal(m.view.getUint32(out, true), 0);
        // ConnectDirect is the output pin's IPin::Connect: the program's pin is
        // asked, and its answer is the graph's.
        assert.equal(await m.invoke(graph, 'Connect', [seen.pin, seen.pin]), S_OK);
    });

/**
 * The program's Release, as the bridge runs it: what the object owes as its
 * last reference goes is waited for first.
 *
 * @param {import('../ole32/objects.js').ComObject} object
 */
async function releaseAll(object){
    while (object.refCount > 0)
    {
        if (object.refCount === 1)
        {
            await object.lastRelease?.();
        }
        object.release();
    }
}

test('the last Release stops the renderer and takes it out of the graph first', async()=>{
    const { m, graphObject, seen, tick } = await built();
    const control = m.host.stream.publish(graphObject, IID_IMEDIA_CONTROL);
    await m.invoke(control, 'Run');
    tick(0);
    assert.equal(m.host.queue.length, 1, 'a sample is owed');
    const before = seen.refs;
    await releaseAll(graphObject);
    assert.equal(m.host.queue.length, 0, 'and taken back: nothing is left for later');
    assert.equal(seen.states.at(-1), 'stop');
    assert.equal(seen.graph, 0, 'told it is in no graph');
    assert.equal(seen.connector, 0, 'disconnected');
    assert.ok(seen.refs < before, 'its references given back');
    assert.equal(m.host.clips[0].closed, true);
});

test('the sample a renderer is given is the frame, bottom-up, rows padded to four bytes', ()=>{
    const bgra = Uint8Array.of(
        1, 2, 3, 0, 4, 5, 6, 0, 7, 8, 9, 0,
        10, 11, 12, 0, 13, 14, 15, 0, 16, 17, 18, 0);
    const out = new Uint8Array(24).fill(0xcc);
    packBottomUpRgb24(bgra, out.subarray(0, 12), 3, 2, 12);
    packBottomUpRgb24(bgra, out.subarray(12), 3, 2, 12, 1);
    assert.deepEqual([...out], [
        10, 11, 12, 13, 14, 15, 16, 17, 18, 0, 0, 0,
        1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 0, 0,
    ]);
});

test('rendering the source pin plays the film in the window of the graph', async()=>{
    const m = machine();
    const registry = createComRegistry();
    const { tick } = registerQuartzClasses(registry, /** @type {any} */ (m.host));
    const graphObject = registry.create(CLSID_FILTER_GRAPH);
    assert.ok(graphObject);
    const graph = m.host.stream.publish(graphObject, IID_IGRAPH_BUILDER);
    const path = m.allocate(128);
    m.host.putWide(path, String.raw`C:\App\Movies\Intro.avi`);
    const out = m.allocate(4);
    assert.equal(await m.invoke(graph, 'AddSourceFilter', [path, 0, out]), S_OK);
    const name = m.allocate(32);
    m.host.putWide(name, 'Output');
    assert.equal(m.invoke(m.view.getUint32(out, true), 'FindPin', [name, out]), S_OK);
    assert.equal(await m.invoke(graph, 'Render', [m.view.getUint32(out, true)]), S_OK);
    await m.invoke(m.host.stream.publish(graphObject, IID_IMEDIA_CONTROL), 'Run');
    tick(0);
    const shown = tick(150);
    assert.ok(shown, 'a frame for the window');
    assert.equal(shown.width, 2);
    assert.equal(m.host.queue.length, 0, 'nothing for a renderer of the program');
});

test('RenderFile feeds sound alongside a guest video pin and drains it before EOS', async()=>{
    const { m, seen, graphObject, tick } = await built(true);
    let count = 0;
    let played = 0;
    Object.assign(m.host.clips[0], {
        hasAudio: true, sampleRate: 1000, channels: 1,
        decodeAudio: ()=>++count <= 4 ? 'frame' : 'end',
        /** @param {((data: Int16Array)=>void) | undefined} consume */
        readAudio(consume){
            if (count <= 4)
            {
                consume?.(new Int16Array(100).fill(1));
            }
            return null;
        },
    });
    const control = m.host.stream.publish(graphObject, IID_IMEDIA_CONTROL);
    assert.equal(await m.invoke(control, 'Run'), S_OK);
    /** @param {Int16Array} samples */
    const play = samples=>{ played += samples.length; };
    for (const ms of [0, 180, 230, 300])
    {
        const image = tick(ms, Math.max(0, played - ms), play);
        assert.ok(!image?.bgra);
        await m.pump();
        assert.equal(seen.frames.length, Math.min(3, 1 + Math.floor(ms / 100)));
        assert.equal(seen.ended, 0);
    }
    assert.equal(played, 400);
    tick(400, 0, play);
    await m.pump();
    tick(410, 0, play);
    await m.pump();
    assert.equal(seen.ended, 1);
    await releaseAll(graphObject);
});

test('a failed pause stops the graph and prevents Run from starting the source', async()=>{
    const { m, graph, seen, tick } = await built();
    const control = m.host.stream.publish(m.host.stream.objectAt(graph), IID_IMEDIA_CONTROL);
    seen.pauseResult = 0x80040212;
    assert.equal(await m.invoke(control, 'Run') >>> 0, 0x80040212);
    assert.deepEqual(seen.states, ['pause', 'stop']);
    tick(1000);
    assert.equal(m.host.queue.length, 0);
    seen.pauseResult = S_OK;
    assert.equal(await m.invoke(control, 'Run'), S_OK);
    assert.deepEqual(seen.states, ['pause', 'stop', 'pause', 'run']);
});

test('Run reports an intermediate pause even if the run command was accepted', async()=>{
    const { m, graph, seen } = await built();
    const control = m.host.stream.publish(m.host.stream.objectAt(graph), IID_IMEDIA_CONTROL);
    seen.pauseResult = S_FALSE;
    assert.equal(await m.invoke(control, 'Run'), S_FALSE);
    assert.deepEqual(seen.states, ['pause', 'run']);
});

test('AddSourceFilter loads the byte stream even without a video decoder', async()=>{
    const m = machine();
    const registry = createComRegistry();
    const path = m.allocate(64);
    const out = m.allocate(8);
    m.host.putWide(path, 'film.avi');
    let refs = 0;
    let loadResult = 0x80070002;
    let joined = 0;
    let joinResult = 0x80004005;
    const filter = m.guestObject([
        ()=>E_NOINTERFACE, ()=>++refs, ()=>--refs,
        ()=>0, ()=>0, ()=>0, ()=>0, ()=>0, ()=>0, ()=>0, ()=>0, ()=>0, ()=>0,
        ([, graph])=>(joined = graph, joinResult),
    ]);
    const source = m.guestObject([
        ([, iid, at])=>{
            assert.equal(formatGuid(m.bytes.subarray(iid, iid + 16)), IID_IBASE_FILTER);
            m.host.guest.setPtr(at, filter);
            refs++;
            return S_OK;
        },
        ()=>++refs, ()=>--refs,
        ([, name, type])=>{
            assert.equal(name, path);
            assert.equal(type, 0);
            return loadResult;
        },
    ]);
    const filters = {
        ...m.host.stream,
        createInstance: (/** @type {string} */ clsid, /** @type {string} */ iid)=>{
            assert.equal(clsid, CLSID_ASYNC_READER);
            assert.equal(iid, IID_IFILE_SOURCE_FILTER);
            refs++;
            return source;
        },
    };
    registerQuartzClasses(registry, /** @type {any} */ ({ ...m.host, video: undefined, filters }));
    const object = registry.create(CLSID_FILTER_GRAPH);
    assert.ok(object);
    const graph = m.host.stream.publish(object, IID_IGRAPH_BUILDER);
    m.host.guest.setPtr(out, 1);
    assert.equal(await m.invoke(graph, 'AddSourceFilter', [path, 0, out]) >>> 0, loadResult);
    assert.equal(m.host.guest.ptr(out), 0);
    assert.equal(refs, 0);
    loadResult = S_OK;
    assert.equal(await m.invoke(graph, 'AddSourceFilter', [path, 0, out]) >>> 0, joinResult);
    assert.equal(m.host.guest.ptr(out), 0);
    assert.equal(refs, 0);
    joinResult = S_OK;
    assert.equal(await m.invoke(graph, 'AddSourceFilter', [path, 0, out]), S_OK);
    assert.equal(m.host.guest.ptr(out), filter);
    assert.equal(m.host.stream.objectAt(joined), object);
    assert.equal(refs, 2, 'one reference for the graph and one for the caller');
});

test('filter enumeration holds the graph and notices additions until reset', async()=>{
    const m = machine();
    const registry = createComRegistry();
    const filters = { ...m.host.stream, createInstance: ()=>0 };
    registerQuartzClasses(registry, /** @type {any} */ ({ ...m.host, filters }));
    const object = registry.create(CLSID_FILTER_GRAPH);
    assert.ok(object);
    const graph = m.host.stream.publish(object, IID_IGRAPH_BUILDER);
    const out = m.allocate(32);
    const fetched = out + 16;
    assert.equal(await m.invoke(graph, 'EnumFilters', [out]), S_OK);
    const list = m.host.guest.ptr(out);
    const next = (on = list, count = 1)=>m.invoke(on, 'Next', [count, out, fetched]);
    assert.equal(await next(), S_FALSE);
    assert.equal(await m.invoke(list, 'Skip', [0]) >>> 0, 0x80070057);
    const first = renderer(m);
    const second = renderer(m);
    assert.equal(await m.invoke(graph, 'AddFilter', [first.filter, 0]), S_OK);
    assert.equal(await m.invoke(graph, 'AddFilter', [second.filter, 0]), S_OK);
    assert.equal(await next() >>> 0, 0x80040203);
    assert.equal(await m.invoke(list, 'Skip', [1]) >>> 0, 0x80040203);
    assert.equal(await m.invoke(list, 'Reset'), S_OK);
    assert.equal(await next(), S_OK);
    assert.equal(m.host.guest.ptr(out), second.filter);
    assert.equal(second.refs, 2);
    assert.equal(await m.invoke(list, 'Clone', [out]), S_OK);
    const copy = m.host.guest.ptr(out);
    assert.equal(await next(copy, 2), S_FALSE);
    assert.equal(m.host.guest.u32(fetched), 1);
    assert.equal(m.host.guest.ptr(out), first.filter);
    assert.equal(await next(), S_OK);
    assert.equal(first.refs, 3);
    assert.equal(await next(), S_FALSE);
    const path = m.allocate(32);
    m.host.putWide(path, 'film.avi');
    assert.equal(await m.invoke(graph, 'AddSourceFilter', [path, 0, out]), S_OK);
    const decoded = m.host.guest.ptr(out);
    assert.equal(await next(copy) >>> 0, 0x80040203);
    assert.equal(await m.invoke(list, 'Reset'), S_OK);
    assert.equal(await next(), S_OK);
    assert.equal(m.host.guest.ptr(out), decoded);
    const source = m.host.stream.objectAt(decoded);
    source.release();
    source.release();
    assert.equal(object.release(), 2);
    m.host.stream.objectAt(copy).release();
    assert.equal(m.host.stream.objectAt(list).release(), 0);
    await m.pump();
    assert.equal(first.refs, 2);
    assert.equal(second.refs, 1);
});

testAtWidths('an aggregated graph delegates its public interfaces and owns its lists',
    async width=>{
        const m = machine(width);
        const registry = createComRegistry();
        const filters = { ...m.host.stream, createInstance: ()=>0 };
        registerQuartzClasses(registry, /** @type {any} */ ({ ...m.host, filters }));
        const out = m.allocate(width);
        const iid = m.allocate(16);
        m.host.guest.setGuid(iid, IID_IPIN);
        for (const clsid of [CLSID_FILTER_GRAPH, CLSID_FILTER_GRAPH_NO_THREAD])
        {
            let refs = 1;
            const object = registry.createAggregated(clsid, {
                outer: m.allocate(width),
                call: async(slot, args)=>{
                    if (!slot)
                    {
                        assert.deepEqual(args, [iid, out]);
                        return E_NOINTERFACE;
                    }
                    assert.ok(slot === 1 || slot === 2);
                    return slot === 1 ? ++refs : --refs;
                },
            });
            assert.ok(object);
            const graph = m.host.stream.publish(object, IID_IGRAPH_BUILDER);
            const control = m.host.stream.publish(object, IID_IMEDIA_CONTROL);
            assert.equal(await m.invoke(graph, 'AddRef'), 2);
            assert.equal(await m.invoke(control, 'QueryInterface', [iid, out]), E_NOINTERFACE);
            assert.equal(await m.invoke(graph, 'EnumFilters', [out]), S_OK);
            const list = m.host.stream.objectAt(m.host.guest.ptr(out));
            assert.equal(object.refCount, 2);
            assert.equal(await m.invoke(control, 'Release'), 1);
            assert.equal(object.release(), 1);
            assert.equal(list.release(), 0);
            assert.ok(object.destroyed);
            assert.equal(refs, 1);
        }
    });

testAtWidths('a producer can deliver as soon as Pause reaches it, in either insertion order',
    async width=>{
        const m = machine(width);
        const { guest } = m.host;
        const registry = createComRegistry();
        registerQuartzClasses(registry, /** @type {any} */ (m.host));
        /** @type {string[]} */
        const order = [];
        let refs = 0;
        const add = ()=>++refs;
        const drop = ()=>--refs;
        const ignored = ()=>0x80004001;
        /** @param {number} at @param {number} pointer */
        const give = (at, pointer)=>{
            guest.setPtr(at, pointer);
            add();
            return S_OK;
        };
        /** @param {string} name @param {number} downstream */
        const filter = (name, downstream)=>{
            const peer = m.guestObject([ignored, add, drop, ignored, ignored, ignored, ignored,
                ignored, ([, info])=>{
                    guest.set32(info + PIN_INFO.at(width).dir, 0);
                    return give(info, downstream);
                }]);
            const pin = m.guestObject([ignored, add, drop, ignored, ignored, ignored,
                ([, out])=>give(out, peer), ignored, ignored,
                ([, out])=>(guest.set32(out, 1), S_OK)]);
            let sent = false;
            const pins = m.guestObject([ignored, add, drop, ([, , out])=>{
                if (sent || !downstream)
                {
                    return S_FALSE;
                }
                sent = true;
                return give(out, pin);
            }]);
            return m.guestObject([ignored, add, drop, ignored, ()=>S_OK, async()=>{
                order.push(name);
                if (name === 'producer')
                {
                    // Run the streaming thread before Pause returns to the graph.
                    await m.pump();
                }
                return S_OK;
            }, ()=>(order.push('run ' + name), S_OK), ignored, ignored, ignored, ([, out])=>{
                sent = false;
                return give(out, pins);
            }, ignored, ignored, ()=>S_OK]);
        };
        const sink = filter('sink', 0);
        const transform = filter('transform', sink);
        const producer = filter('producer', transform);
        const callback = m.guestObject([()=>{
            order.push('sample');
            return S_OK;
        }]);
        for (const chain of [[producer, sink, transform], [transform, sink, producer]])
        {
            order.length = 0;
            const graph = registry.create(CLSID_FILTER_GRAPH);
            assert.ok(graph);
            const builder = m.host.stream.publish(graph, IID_IGRAPH_BUILDER);
            for (const member of chain)
            {
                assert.equal(await m.invoke(builder, 'AddFilter', [member, 0]), S_OK);
            }
            const control = m.host.stream.publish(graph, IID_IMEDIA_CONTROL);
            const held = refs;
            m.host.stream.notices.deliver(guest.method(callback, 0), []);
            assert.equal(await m.invoke(control, 'Run'), S_OK);
            assert.deepEqual(order, ['sink', 'transform', 'producer', 'sample',
                'run sink', 'run transform', 'run producer']);
            assert.equal(refs, held);
            await releaseAll(graph);
            assert.equal(refs, 0);
        }
    });

test('Run keeps its caller when another thread resumes during Pause', async()=>{
    const { m, graphObject, seen } = await built();
    const control = m.host.stream.publish(graphObject, IID_IMEDIA_CONTROL);
    const worker = { name: 'streaming' };
    const { stream, thread } = m.host;
    stream.currentThread = ()=>seen.states.length ? worker : thread;
    const call = stream.callGuest;
    stream.callGuest = async(entry, args, caller = thread)=>{
        assert.equal(caller, thread);
        return call(entry, args);
    };
    assert.equal(await m.invoke(control, 'Run'), S_OK);
    assert.deepEqual(seen.states, ['pause', 'run']);
});

testAtWidths('the graph finds the name it assigned and releases each FILTER_INFO graph',
    async width=>{
        const m = machine(width);
        const { guest, stream } = m.host;
        const registry = createComRegistry();
        registerQuartzClasses(registry, /** @type {any} */ (m.host));
        const object = registry.create(CLSID_FILTER_GRAPH);
        assert.ok(object);
        const graph = stream.publish(object, IID_IFILTER_GRAPH2);
        const name = m.allocate(64);
        const out = m.allocate(width);
        let held = 0;
        const ignored = ()=>0x80004001;
        const owner = m.guestObject([ignored, ()=>++held, ()=>--held]);
        const member = ()=>{
            let refs = 0;
            let label = '';
            const filter = m.guestObject([ignored, ()=>++refs, ()=>--refs,
                ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored,
                ([, info])=>{
                    const fields = FILTER_INFO.at(width);
                    guest.writeWide(info + fields.achName, label);
                    guest.setPtr(info + fields.pGraph, owner);
                    held++;
                    return S_OK;
                },
                ([, joined, at])=>{
                    if (joined)
                    {
                        assert.equal(joined, graph);
                        label = at ? guest.wstr(at, 256) : '';
                    }
                    return S_OK;
                }]);
            return { filter, refs: ()=>refs, label: ()=>label };
        };
        const first = member();
        const second = member();
        const third = member();
        /** @param {string} text */
        const lookup = async text=>{
            guest.writeWide(name, text);
            guest.setPtr(out, 1);
            const result = await m.invoke(graph, 'FindFilterByName', [name, out]);
            assert.equal(held, 0);
            return result >>> 0;
        };
        assert.equal(await lookup('screen'), VFW_E_NOT_FOUND);
        assert.equal(guest.ptr(out), 0);
        assert.equal(await m.invoke(graph, 'AddFilter', [first.filter, name]), S_OK);
        assert.equal(first.label(), 'screen');
        assert.equal(await m.invoke(graph, 'AddFilter', [second.filter, 0]), S_OK);
        assert.equal(second.label(), '0001');
        assert.equal(await m.invoke(graph, 'AddFilter', [third.filter, name]), 0x4022d);
        assert.notEqual(third.label(), first.label());
        for (const item of [first, second, third])
        {
            assert.equal(await lookup(item.label()), S_OK);
            assert.equal(guest.ptr(out), item.filter);
            assert.equal(item.refs(), 2);
            await stream.callGuest(guest.method(item.filter, 2), [item.filter]);
            assert.equal(await m.invoke(graph, 'RemoveFilter', [item.filter]), S_OK);
            assert.equal(item.refs(), 0);
            assert.equal(await lookup(item.label()), VFW_E_NOT_FOUND);
            assert.equal(guest.ptr(out), 0);
        }
        await releaseAll(object);
    });

/** @param {4 | 8} width @param {bigint} [stop] @param {boolean} [both] */
async function timedGraph(width, stop, both = false){
    const m = machine(width);
    const { guest, stream } = m.host;
    const registry = createComRegistry();
    registerQuartzClasses(registry, /** @type {any} */ (m.host));
    const graph = registry.create(CLSID_FILTER_GRAPH);
    assert.ok(graph);
    const builder = stream.publish(graph, IID_IGRAPH_BUILDER);
    const media = stream.publish(graph, IID_IMEDIA_FILTER);
    const control = stream.publish(graph, IID_IMEDIA_CONTROL);
    const time = { now: 0x200000fffffffdn, reads: 0, result: S_OK };
    const ignored = ()=>0x80004001;
    let refs = 0;
    const add = ()=>++refs;
    const drop = ()=>--refs;
    const clock = m.guestObject([ignored, add, drop, ([, out])=>{
        time.reads++;
        guest.set64(out, time.now);
        return time.result;
    }]);
    /** @type {bigint[]} */
    const starts = [];
    /** @type {number[]} */
    const stopped = [];
    /** @type {number[]} */
    const members = [];
    const sink = { clock: 0, start: 0n };
    const seek = { result: S_OK, calls: /** @type {number[][]} */ ([]),
        adjusted: /** @type {bigint | null} */ (null) };
    const seeking = stop === undefined ? 0 : m.guestObject([ignored, add, drop,
        ignored, ignored, ignored, ignored, ignored, ignored, ignored, ignored,
        ([, out])=>(guest.set64(out, stop), S_OK), ignored, ignored,
        ([, current, flags, limit, mode])=>{
            seek.calls.push([current, flags, limit, mode]);
            if (current && (flags & 8) && seek.adjusted !== null)
            {
                guest.set64(current, seek.adjusted);
            }
            return seek.result;
        }]);
    for (let i = 0; i < 2; i++)
    {
        /** @param {number[]} args */
        const query = ([, iid, at])=>{
            if ((i && !both) || !seeking || guest.guid(iid) !== IID_IMEDIA_SEEKING)
            {
                return E_NOINTERFACE;
            }
            add();
            guest.setPtr(at, seeking);
            return S_OK;
        };
        const filter = m.guestObject([query, add, drop, ignored,
            ([self])=>(stopped.push(self), S_OK), ()=>S_OK, args=>{
                const [, low, high] = args;
                starts.push(width === 8 ? BigInt(low) : BigInt(high) << 32n | BigInt(low));
                if (!i)
                {
                    sink.start = starts[starts.length - 1];
                }
                assert.equal(args.length, width === 8 ? 2 : 3);
                return S_OK;
            }, ignored, ([, source])=>{
                if (!i)
                {
                    sink.clock = source;
                }
                return S_OK;
            }, ignored, ignored, ignored, ignored, ()=>S_OK]);
        assert.equal(await m.invoke(builder, 'AddFilter', [filter, 0]), S_OK);
        members.push(filter);
    }
    assert.equal(await m.invoke(media, 'SetSyncSource', [clock]), S_OK);
    return { m, graph, media, control, time, starts, stopped, members, registry, sink, seek };
}

testAtWidths('Run shares one reference time, freezes stream time on Pause and resets on Stop',
    async width=>{
        const { m, graph, media, control, time, starts } = await timedGraph(width);
        assert.equal(await m.invoke(control, 'Run'), S_OK);
        const first = starts[0];
        assert.ok(first > time.now && first <= time.now + 1000000n);
        assert.deepEqual(starts, [first, first]);
        assert.equal(time.reads, 1);
        time.now += 12345678n;
        assert.equal(await m.invoke(control, 'Pause'), S_OK);
        time.now += 30000001n;
        assert.equal(await m.invoke(control, 'Run'), S_OK);
        assert.deepEqual(starts.slice(2), [first + 30000001n, first + 30000001n]);
        assert.equal(time.reads, 3);
        assert.equal(await m.invoke(control, 'Stop'), S_OK);
        time.result = S_FALSE;
        assert.equal(await m.invoke(control, 'Run'), S_OK);
        assert.ok(starts[4] > time.now);
        assert.equal(await m.invoke(control, 'Stop'), S_OK);
        assert.equal(await m.invoke(media, 'SetSyncSource', [0]), S_OK);
        assert.equal(await m.invoke(control, 'Run'), S_OK);
        assert.deepEqual(starts.slice(6), [0n, 0n]);
        assert.equal(time.reads, 4);
        await releaseAll(graph);
    });

testAtWidths('IMediaFilter Run accepts an explicit origin or zero for the clock', async width=>{
    const { m, graph, media, time, starts } = await timedGraph(width);
    assert.equal(await m.invoke(media, 'Run', [0xfedcba98, 0x234567]), S_OK);
    const origin = 0x234567fedcba98n;
    assert.deepEqual(starts, [origin, origin]);
    assert.equal(time.reads, 0);
    assert.equal(await m.invoke(media, 'Pause'), S_OK);
    assert.equal(await m.invoke(media, 'Run', [1, 0]), S_OK);
    assert.deepEqual(starts.slice(2), [1n, 1n]);
    assert.equal(await m.invoke(media, 'Stop'), S_OK);
    assert.equal(await m.invoke(media, 'Run', [0, 0]), S_OK);
    assert.ok(starts[4] > time.now);
    await releaseAll(graph);
});

testAtWidths('a clocked renderer presents a stamped sample in its stream interval',
    async width=>{
        const { m, registry, graph, control, time, sink } = await timedGraph(width);
        const { guest, stream } = m.host;
        const allocator = registry.create(CLSID_MEMORY_ALLOCATOR);
        assert.ok(allocator);
        const alloc = stream.publish(allocator, IID_IMEM_ALLOCATOR);
        const props = m.allocate(32);
        guest.set32(props, 1);
        guest.set32(props + 4, 16);
        guest.set32(props + 8, 1);
        assert.equal(m.invoke(alloc, 'SetProperties', [props, props + 16]), S_OK);
        assert.equal(m.invoke(alloc, 'Commit'), S_OK);
        const out = m.allocate(width);
        assert.equal(await m.invoke(alloc, 'GetBuffer', [out, 0, 0, 0]), S_OK);
        const sample = guest.ptr(out);
        const stamp = m.allocate(16);
        guest.set64(stamp, 0);
        guest.set64(stamp + 8, 1000000);
        assert.equal(m.invoke(sample, 'SetTime', [stamp, stamp + 8]), S_OK);
        assert.equal(await m.invoke(control, 'Run'), S_OK);
        time.now += 1000000n;
        const now = m.allocate(8);
        /** @type {number[]} */
        const shown = [];
        /** @param {number} frame */
        const receive = async frame=>{
            assert.equal(m.invoke(frame, 'GetTime', [stamp, stamp + 8]), S_OK);
            await stream.callGuest(guest.method(sink.clock, 3), [sink.clock, now]);
            const elapsed = guest.i64(now) - sink.start;
            if (elapsed >= guest.i64(stamp) && elapsed < guest.i64(stamp + 8))
            {
                shown.push(frame);
            }
        };
        await receive(sample);
        assert.deepEqual(shown, [sample]);
        time.now += 1000000n;
        await receive(sample);
        assert.deepEqual(shown, [sample], 'the renderer discards a late frame');
        stream.objectAt(sample).release();
        assert.equal(m.invoke(alloc, 'Decommit'), S_OK);
        allocator.release();
        await releaseAll(graph);
    });

testAtWidths('a failed clock read stops the paused filters before returning', async width=>{
    const { m, graph, control, time, starts, stopped } = await timedGraph(width);
    time.result = 0x80004005;
    assert.equal(await m.invoke(control, 'Run') >>> 0, time.result);
    assert.deepEqual(starts, []);
    assert.equal(stopped.length, 2);
    await releaseAll(graph);
});

for (const action of ['Stop', 'Pause', 'Run', 'Release'])
{
    testAtWidths(action + ' without ordering scratch stops every filter in list order',
        async width=>{
            const { m, graph, control, members, stopped, starts } = await timedGraph(width);
            const { stream } = m.host;
            const size = PIN_INFO.at(width).SIZE + members.length;
            const setup = action === 'Run' ? 'Pause' : 'Run';
            assert.equal(await m.invoke(control, setup), S_OK);
            let refused = 0;
            stream.allocate = bytes=>bytes === size ? (refused++, 0) : m.allocate(bytes);
            if (action !== 'Release')
            {
                const expected = action === 'Stop' ? S_OK : 0x8007000e;
                assert.equal(await m.invoke(control, action) >>> 0, expected);
            }
            await releaseAll(graph);
            assert.ok(refused);
            assert.deepEqual(stopped, members);
            assert.equal(starts.length, action === 'Run' ? 0 : members.length);
        });
}

testAtWidths('Pause chooses one clock for the graph unless the caller disabled it',
    async width=>{
        const m = machine(width);
        const { stream, guest } = m.host;
        const registry = createComRegistry();
        const ignored = ()=>0x80004001;
        let refs = 0;
        const clock = m.guestObject([ignored, ()=>++refs, ()=>--refs]);
        const filters = {
            ...stream,
            /** @param {string} clsid @param {string} iid */
            createInstance(clsid, iid){
                assert.equal(clsid, CLSID_SYSTEM_CLOCK);
                assert.equal(iid, IID_IREFERENCE_CLOCK);
                refs++;
                return clock;
            },
        };
        registerQuartzClasses(registry, /** @type {any} */ ({ ...m.host, filters }));
        const object = registry.create(CLSID_FILTER_GRAPH);
        assert.ok(object);
        const graph = stream.publish(object, IID_IGRAPH_BUILDER);
        const media = stream.publish(object, IID_IMEDIA_FILTER);
        const control = stream.publish(object, IID_IMEDIA_CONTROL);
        let held = 0;
        let current = 0;
        let atPause = -1;
        const filter = m.guestObject([()=>E_NOINTERFACE, ()=>++held, ()=>--held, ignored,
            ()=>S_OK, ()=>(atPause = current, S_OK), ()=>S_OK, ignored,
            ([, value])=>{
                refs += Number(!!value) - Number(!!current);
                current = value;
                return S_OK;
            }, ignored, ignored, ignored, ignored, ()=>S_OK]);
        const out = m.allocate(width);
        assert.equal(await m.invoke(graph, 'AddFilter', [filter, 0]), S_OK);
        assert.equal(await m.invoke(media, 'GetSyncSource', [out]), S_FALSE);
        assert.equal(await m.invoke(control, 'Pause'), S_OK);
        assert.equal(atPause, clock);
        assert.equal(refs, 2);
        assert.equal(await m.invoke(media, 'GetSyncSource', [out]), S_OK);
        assert.equal(guest.ptr(out), clock);
        assert.equal(refs, 3);
        await stream.callGuest(guest.method(clock, 2), [clock]);
        assert.equal(await m.invoke(control, 'Stop'), S_OK);
        assert.equal(await m.invoke(media, 'SetSyncSource', [0]), S_OK);
        assert.equal(refs, 0);
        assert.equal(await m.invoke(control, 'Run'), S_OK);
        assert.equal(atPause, 0);
        assert.equal(await m.invoke(control, 'Stop'), S_OK);
        assert.equal(await m.invoke(graph, 'SetDefaultSyncSource'), S_OK);
        assert.equal(current, clock);
        assert.equal(refs, 2);
        await releaseAll(object);
        assert.equal(refs, 0);
        assert.equal(held, 0);
    });

testAtWidths('Connect can use joined transforms and unwinds a rejected branch', async width=>{
    const m = machine(width);
    const { guest, stream } = m.host;
    const registry = createComRegistry();
    registerQuartzClasses(registry, /** @type {any} */ (m.host));
    const object = registry.create(CLSID_FILTER_GRAPH);
    assert.ok(object);
    const graph = stream.publish(object, IID_IGRAPH_BUILDER);
    const rejected = 0x8004022a;
    const ignored = ()=>0x80004001;
    const peer = new Map();
    const routes = new Map();
    let refs = 0;
    let refused = 0;
    let hiddenPin = 0;
    const add = ()=>++refs;
    const drop = ()=>--refs;
    /** @param {number} at @param {number} value */
    const give = (at, value)=>{
        guest.setPtr(at, value);
        add();
        return S_OK;
    };
    /** @param {number} direction */
    const pin = direction=>m.guestObject([ignored, add, drop,
        ([self, into])=>{
            if (!routes.get(self)?.includes(into))
            {
                return rejected;
            }
            peer.set(self, into);
            peer.set(into, self);
            return S_FALSE;
        }, ignored, ([self])=>{
            refused++;
            peer.delete(self);
            return S_OK;
        }, ([self, out])=>peer.has(self) ? give(out, peer.get(self)) : 0x80040209,
        ignored, ([self, out])=>{
            const info = PIN_INFO.at(width);
            guest.setPtr(out + info.pFilter, 0);
            guest.set32(out + info.dir, direction);
            guest.writeWide(out + info.achName, self === hiddenPin ? '~hidden' : 'visible');
            return S_OK;
        }, ([, out])=>(guest.set32(out, direction), S_OK)]);
    const transform = async()=>{
        const input = pin(0);
        const output = pin(1);
        const filter = m.guestObject([ignored, add, drop, ignored, ignored, ignored, ignored,
            ignored, ignored, ignored, ([, out])=>{
                let index = 0;
                const list = m.guestObject([ignored, add, drop, ([, , at])=>{
                    if (index >= 2)
                    {
                        return S_FALSE;
                    }
                    return give(at, index++ ? output : input);
                }]);
                return give(out, list);
            }, ignored, ignored, ()=>S_OK]);
        assert.equal(await m.invoke(graph, 'AddFilter', [filter, 0]), S_OK);
        return { input, output };
    };
    const source = pin(1);
    const sink = pin(0);
    const first = await transform();
    const second = await transform();
    const dead = await transform();
    const hidden = await transform();
    hiddenPin = hidden.input;
    routes.set(source, [first.input, dead.input, hidden.input]);
    routes.set(hidden.output, [sink]);
    routes.set(first.output, [second.input]);
    routes.set(second.output, [sink]);
    const held = refs;
    assert.equal(await m.invoke(graph, 'ConnectDirect', [source, sink, 0]) >>> 0, rejected);
    assert.equal(peer.size, 0);
    assert.equal(await m.invoke(graph, 'Connect', [source, sink]), S_OK);
    assert.equal(peer.get(source), first.input);
    assert.equal(peer.get(first.output), second.input);
    assert.equal(peer.get(second.output), sink);
    assert.equal(peer.has(dead.input), false);
    assert.equal(peer.has(hiddenPin), false);
    assert.equal(refused, 2);
    assert.equal(refs, held);
    await releaseAll(object);
    assert.equal(peer.size, 0);
    assert.equal(refs, 0);
});

testAtWidths('a direct connection returns the successful status of the output pin', async width=>{
    const m = machine(width);
    const registry = createComRegistry();
    registerQuartzClasses(registry, /** @type {any} */ (m.host));
    const graph = registry.create(CLSID_FILTER_GRAPH);
    assert.ok(graph);
    const builder = m.host.stream.publish(graph, IID_IGRAPH_BUILDER);
    const ignored = ()=>E_NOINTERFACE;
    const into = m.guestObject([ignored]);
    const from = m.guestObject([ignored, ignored, ignored, ([, peer])=>{
        assert.equal(peer, into);
        return 0x40200;
    }]);
    assert.equal(await m.invoke(builder, 'Connect', [from, into]), 0x40200);
    await releaseAll(graph);
});

testAtWidths('the mapper reads the offered type in place and releases rejected filters',
    async width=>{
        const m = machine(width);
        const { guest, stream, thread } = m.host;
        const freed = new Set();
        const playback = createStreaming({
            ...stream,
            free: at=>{
                assert.ok(!freed.has(at));
                freed.add(at);
            },
            callGuest: (entry, args, caller)=>{
                assert.equal(caller, thread);
                assert.ok(args.every(arg=>typeof arg === 'number'));
                return stream.callGuest(entry, args);
            },
        });
        const ignored = ()=>0x80004001;
        let refs = 0;
        const add = ()=>++refs;
        const drop = ()=>--refs;
        /** @param {number} at @param {number} value */
        const give = (at, value)=>{
            guest.setPtr(at, value);
            add();
            return S_OK;
        };
        /** @param {number[]} entries */
        const list = entries=>{
            let index = 0;
            return m.guestObject([ignored, add, drop, ([, , out])=>index === entries.length
                ? S_FALSE : give(out, entries[index++])]);
        };
        const T = AM_MEDIA_TYPE.at(width);
        const type = m.allocate(T.SIZE);
        const format = m.allocate(12);
        const unknown = m.guestObject([ignored, add, drop]);
        guest.setPtr(type + T.pUnk, unknown);
        guest.setPtr(type + T.pbFormat, format);
        guest.set32(type + T.cbFormat, 12);
        guest.setGuid(type + T.majortype, MEDIATYPE_VIDEO);
        const sink = m.guestObject([ignored, add, drop, ignored, ignored, ignored,
            ignored, ignored, ignored]);
        /** @type {number[]} */
        const disconnected = [];
        /** @param {number[]} args */
        const disconnect = ([self])=>(disconnected.push(self), S_OK);
        /** @param {number} direction */
        const pin = direction=>m.guestObject([ignored, add, drop,
            ([, peer])=>peer === sink ? S_OK : E_NOINTERFACE, ignored, disconnect,
            ()=>0x80040209, ignored, ignored, ([, out])=>(guest.set32(out, direction), S_OK)]);
        const input = pin(0);
        const output = pin(1);
        let sent = false;
        const types = m.guestObject([ignored, add, drop, ([, , out])=>{
            if (sent)
            {
                return S_FALSE;
            }
            sent = true;
            add();
            guest.setPtr(out, type);
            return S_OK;
        }]);
        let result = E_NOINTERFACE;
        const source = m.guestObject([ignored, add, drop,
            ([, peer])=>peer === input ? S_OK : 0x8004022a,
            ignored, disconnect, ignored, ignored, ignored, ignored, ignored, ignored,
            ([, out])=>result || give(out, types)]);
        /** @param {number[]} pins */
        const candidate = pins=>m.guestObject([ignored, add, drop, ignored, ignored, ignored,
            ignored, ignored, ignored, ignored, ([, out])=>give(out, list(pins))]);
        const wrong = candidate([input]);
        const right = candidate([input, output]);
        /** @param {number} filter */
        const moniker = filter=>m.guestObject([ignored, add, drop, ignored, ignored, ignored,
            ignored, ignored, ([, , , iid, out])=>{
                assert.equal(guest.guid(iid), IID_IBASE_FILTER);
                return give(out, filter);
            }]);
        const mapper = m.guestObject([ignored, add, drop, ignored, ignored, ignored, args=>{
            assert.equal(args[7], type + T.majortype);
            assert.equal(guest.guid(args[7]), MEDIATYPE_VIDEO);
            assert.equal(args[11], 1);
            return give(args[1], list([moniker(wrong), moniker(right)]));
        }]);
        const joined = new Set();
        const graph = m.guestObject([ignored, add, drop, ([, filter])=>{
            joined.add(filter);
            return S_OK;
        }, ([, filter])=>{
            joined.delete(filter);
            return S_OK;
        }]);
        const connect = ()=>playback.connectGraph(thread, [], source, sink, graph, mapper);
        assert.equal(await connect(), E_NOINTERFACE);
        result = S_OK;
        assert.equal(await connect(), S_OK);
        assert.deepEqual(disconnected, [input, source]);
        assert.deepEqual([...joined], [right]);
        assert.equal(refs, 0);
        assert.ok(freed.has(type) && freed.has(format));
    });

/** @param {4 | 8} width @param {string} iid */
function graphAt(width, iid){
    const m = machine(width);
    const { guest, stream } = m.host;
    const registry = createComRegistry();
    registerQuartzClasses(registry, /** @type {any} */ (m.host));
    const object = registry.create(CLSID_FILTER_GRAPH);
    assert.ok(object);
    const graph = stream.publish(object, iid);
    return { m, guest, stream, graph, object };
}

testAtWidths('GetSite reports an absent site and queries the installed one',
    async width=>{
        const { m, guest, stream, graph, object } = graphAt(width, IID_IOBJECT_WITH_SITE);
        const iid = m.allocate(16);
        const out = m.allocate(width);
        guest.setGuid(iid, IID_IMEDIA_FILTER);
        let refs = 0;
        const site = m.guestObject([([self, wanted, result])=>{
            assert.equal(guest.guid(wanted), IID_IMEDIA_FILTER);
            guest.setPtr(result, self);
            refs++;
            return S_OK;
        }, ()=>++refs, ()=>--refs]);
        const absent = async()=>{
            guest.setPtr(out, 1);
            assert.equal(await m.invoke(graph, 'GetSite', [iid, out]) >>> 0, E_NOINTERFACE);
            assert.equal(guest.ptr(out), 0);
        };
        await absent();
        assert.equal(await m.invoke(graph, 'SetSite', [site]), S_OK);
        assert.equal(await m.invoke(graph, 'GetSite', [iid, out]), S_OK);
        assert.equal(guest.ptr(out), site);
        assert.equal(refs, 2);
        await stream.callGuest(guest.method(site, 2), [site]);
        assert.equal(await m.invoke(graph, 'SetSite', [0]), S_OK);
        assert.equal(refs, 0);
        await absent();
        await releaseAll(object);
    });

testAtWidths('the graph replaces a site on the caller and drops its reference during Release',
    async width=>{
        const { m, stream, graph, object } = graphAt(width, IID_IOBJECT_WITH_SITE);
        const { thread } = m.host;
        let current = thread;
        stream.currentThread = ()=>current;
        let refs = 0;
        const site = m.guestObject([()=>E_NOINTERFACE, ()=>++refs, ()=>--refs]);
        const next = m.guestObject([()=>E_NOINTERFACE, ()=>{
            current = { name: 'worker' };
            return ++refs;
        }, ()=>--refs]);
        /** @type {string[]} */
        const callers = [];
        const call = stream.callGuest;
        stream.callGuest = async(entry, args, caller = current)=>{
            callers.push(caller.name);
            return call(entry, args);
        };
        assert.equal(await m.invoke(graph, 'SetSite', [site]), S_OK);
        assert.equal(await m.invoke(graph, 'SetSite', [next]), S_OK);
        assert.equal(refs, 1);
        current = thread;
        await releaseAll(object);
        assert.deepEqual(callers, ['main', 'main', 'main', 'main']);
        assert.equal(refs, 0);
        assert.equal(m.host.queue.length, 0);
    });

testAtWidths('a graph without a seeking filter has no duration or stop position', async width=>{
    const { m, guest, graph, object } = graphAt(width, IID_IMEDIA_SEEKING);
    const out = m.allocate(16);
    for (const name of ['GetDuration', 'GetStopPosition'])
    {
        assert.equal(await m.invoke(graph, name, [0]) >>> 0, 0x80004003);
        guest.set64(out, -1n);
        assert.equal(await m.invoke(graph, name, [out]) >>> 0, E_NOTIMPL);
        assert.equal(guest.i64(out), 0n);
    }
    assert.equal(await m.invoke(graph, 'GetPositions', [0, 0]), S_OK);
    guest.set64(out, -1n);
    assert.equal(await m.invoke(graph, 'GetPositions', [out, 0]), S_OK);
    assert.equal(guest.i64(out), 0n);
    assert.equal(await m.invoke(graph, 'GetPositions', [0, out]) >>> 0, E_NOTIMPL);
    await releaseAll(object);
});

testAtWidths('the graph takes duration and stop independently across seeking filters',
    async width=>{
        const { m, guest, stream, graph, object } = graphAt(width, IID_IMEDIA_SEEKING);
        const builder = stream.publish(object, IID_IGRAPH_BUILDER);
        const out = m.allocate(16);
        let refs = 0;
        const add = ()=>++refs;
        const drop = ()=>--refs;
        const ignored = ()=>E_NOTIMPL;
        /** @param {bigint} length @param {bigint} stop */
        const member = async(length, stop)=>{
            const state = { result: S_OK };
            const seeking = m.guestObject([ignored, add, drop,
                ignored, ignored, ignored, ignored, ignored, ignored, ignored,
                ([, at])=>(guest.set64(at, length), state.result),
                ([, at])=>(guest.set64(at, stop), state.result)]);
            const filter = m.guestObject([([, iid, at])=>{
                if (guest.guid(iid) !== IID_IMEDIA_SEEKING)
                {
                    return E_NOINTERFACE;
                }
                add();
                guest.setPtr(at, seeking);
                return S_OK;
            }, add, drop, ignored, ignored, ignored, ignored, ignored, ignored, ignored,
            ignored, ignored, ignored, ()=>S_OK]);
            assert.equal(await m.invoke(builder, 'AddFilter', [filter, 0]), S_OK);
            return state;
        };
        const first = await member(0x20000000000001n, 123n);
        const second = await member(0x20000000000000n, 456n);
        first.result = S_FALSE;
        assert.equal(await m.invoke(graph, 'GetDuration', [out]), S_OK);
        assert.equal(guest.i64(out), 0x20000000000001n);
        assert.equal(await m.invoke(graph, 'GetStopPosition', [out]), S_OK);
        assert.equal(guest.i64(out), 456n);
        assert.equal(await m.invoke(graph, 'GetPositions', [out, out + 8]), S_OK);
        assert.equal(guest.i64(out), 0n);
        assert.equal(guest.i64(out + 8), 456n);
        second.result = E_NOTIMPL;
        assert.equal(await m.invoke(graph, 'GetStopPosition', [out]), S_OK);
        assert.equal(guest.i64(out), 123n);
        const position = stream.publish(object, IID_IMEDIA_POSITION);
        assert.equal(await m.invoke(position, 'get_StopTime', [out]), S_OK);
        assert.equal(m.view.getFloat64(out, true), 123 / 10_000_000);
        second.result = 0x80004005;
        assert.equal(await m.invoke(graph, 'GetDuration', [out]) >>> 0, second.result);
        first.result = E_NOTIMPL;
        second.result = E_NOTIMPL;
        assert.equal(await m.invoke(graph, 'GetDuration', [out]) >>> 0, E_NOTIMPL);
        stream.allocate = ()=>0;
        assert.equal(await m.invoke(graph, 'GetDuration', [out]) >>> 0, 0x8007000e);
        await releaseAll(object);
        assert.equal(refs, 0);
    });

testAtWidths('the graph reports elapsed stream time across a pause and a new run', async width=>{
    const { m, graph, control, time, starts } = await timedGraph(width);
    const { guest, stream } = m.host;
    const seeking = stream.publish(graph, IID_IMEDIA_SEEKING);
    const position = stream.publish(graph, IID_IMEDIA_POSITION);
    const out = m.allocate(8);
    /** @param {bigint} expected */
    const check = async expected=>{
        assert.equal(await m.invoke(seeking, 'GetCurrentPosition', [out]), S_OK);
        assert.equal(guest.i64(out), expected);
        assert.equal(await m.invoke(seeking, 'GetPositions', [out, 0]), S_OK);
        assert.equal(guest.i64(out), expected);
        assert.equal(await m.invoke(position, 'get_CurrentPosition', [out]), S_OK);
        assert.equal(m.view.getFloat64(out, true), Number(expected) / 10_000_000);
    };
    await check(0n);
    assert.equal(await m.invoke(control, 'Run'), S_OK);
    await check(0n);
    time.now = starts[0] + 1234567n;
    await check(1234567n);
    assert.equal(await m.invoke(control, 'Pause'), S_OK);
    time.now += 40000001n;
    await check(1234567n);
    assert.equal(await m.invoke(control, 'Run'), S_OK);
    time.now += 42n;
    await check(1234609n);
    time.result = 0x80004005;
    assert.equal(await m.invoke(seeking, 'GetCurrentPosition', [out]) >>> 0, time.result);
    assert.equal(await m.invoke(control, 'Stop'), S_OK);
    await check(0n);
    await releaseAll(graph);
});

testAtWidths('a completed stream stays at its stop position until stopped', async width=>{
    const end = 0x20000000000001n;
    const { m, graph, control, time } = await timedGraph(width, end);
    const { guest, stream } = m.host;
    const seeking = stream.publish(graph, IID_IMEDIA_SEEKING);
    const events = stream.publish(graph, IID_IMEDIA_EVENT_SINK);
    const out = m.allocate(16);
    assert.equal(await m.invoke(control, 'Run'), S_OK);
    assert.equal(await m.invoke(events, 'Notify', [EC_COMPLETE, 0, 0]), S_OK);
    time.now += 9n;
    assert.equal(await m.invoke(seeking, 'GetCurrentPosition', [out]), S_OK);
    assert.equal(guest.i64(out), end);
    assert.equal(await m.invoke(seeking, 'GetPositions', [out, out + 8]), S_OK);
    assert.equal(guest.i64(out), end);
    assert.equal(guest.i64(out + 8), end);
    assert.equal(await m.invoke(control, 'Stop'), S_OK);
    assert.equal(await m.invoke(seeking, 'GetCurrentPosition', [out]), S_OK);
    assert.equal(guest.i64(out), 0n);
    await releaseAll(graph);
});

testAtWidths('completion waits for both renderers even when one finishes during Run',
    async width=>{
        const { m, graph, control, members } = await timedGraph(width, 7654321n, true);
        const { guest, stream } = m.host;
        const seeking = stream.publish(graph, IID_IMEDIA_SEEKING);
        const events = stream.publish(graph, IID_IMEDIA_EVENT);
        const sink = stream.publish(graph, IID_IMEDIA_EVENT_SINK);
        const out = m.allocate(24);
        const get = ()=>m.invoke(events, 'GetEvent', [out, out + 8, out + 16, 0]);
        const end = (/** @type {number} */ filter)=>
            m.invoke(sink, 'Notify', [EC_COMPLETE, 0, filter]);
        const call = stream.callGuest;
        stream.callGuest = async(entry, args)=>{
            if (entry === guest.method(members[0], 6))
            {
                assert.equal(await end(members[0]), S_OK);
            }
            return call(entry, args);
        };
        for (let i = 0; i < 2; i++)
        {
            assert.equal(await m.invoke(control, 'Run'), S_OK);
            assert.equal(await get() >>> 0, E_ABORT);
            assert.equal(await m.invoke(seeking, 'GetCurrentPosition', [out]), S_OK);
            assert.equal(guest.i64(out), 0n);
            assert.equal(await end(members[1]), S_OK);
            assert.equal(await get(), S_OK);
            assert.equal(guest.u32(out), EC_COMPLETE);
            assert.equal(await get() >>> 0, E_ABORT);
            assert.equal(await m.invoke(seeking, 'GetCurrentPosition', [out]), S_OK);
            assert.equal(guest.i64(out), 7654321n);
            assert.equal(await m.invoke(control, 'Stop'), S_OK);
        }
        await releaseAll(graph);
    });

testAtWidths('renderer flags override pin inference and a new segment can finish again',
    async width=>{
        const { m, guest, stream, graph, object } = graphAt(width, IID_IGRAPH_BUILDER);
        const control = stream.publish(object, IID_IMEDIA_CONTROL);
        const events = stream.publish(object, IID_IMEDIA_EVENT);
        const sink = stream.publish(object, IID_IMEDIA_EVENT_SINK);
        const out = m.allocate(24);
        const get = ()=>m.invoke(events, 'GetEvent', [out, out + 8, out + 16, 0]);
        let refs = 0;
        const add = ()=>++refs;
        const drop = ()=>--refs;
        const ok = ()=>S_OK;
        const ignored = ()=>E_NOTIMPL;
        let destination = 0;
        for (const flags of [1, 0])
        {
            const misc = m.guestObject([ignored, add, drop, ()=>flags]);
            const filter = m.guestObject([([, iid, at])=>{
                const id = guest.guid(iid);
                if (id !== IID_IAM_FILTER_MISC_FLAGS && id !== IID_IMEDIA_SEEKING)
                {
                    return E_NOINTERFACE;
                }
                add();
                guest.setPtr(at, misc);
                return S_OK;
            }, add, drop, ignored, ok, ok, ok, ignored, ok, ignored, ignored, ignored,
            ignored, ok]);
            assert.equal(await m.invoke(graph, 'AddFilter', [filter, 0]), S_OK);
            if (flags)
            {
                destination = filter;
            }
        }
        assert.equal(await m.invoke(control, 'Run'), S_OK);
        for (let i = 0; i < 2; i++)
        {
            assert.equal(await m.invoke(sink, 'Notify', [EC_COMPLETE, 0, destination]), S_OK);
            assert.equal(await get(), S_OK);
            assert.equal(guest.u32(out), EC_COMPLETE);
        }
        await releaseAll(object);
        assert.equal(refs, 0);
    });

testAtWidths('cancelling default completion passes the original renderer and result',
    async width=>{
        const { m, guest, stream, graph, object } = graphAt(width, IID_IMEDIA_EVENT);
        const sink = stream.publish(object, IID_IMEDIA_EVENT_SINK);
        const out = m.allocate(24);
        const sender = width === 8 ? 0x123456789 : 0x81234567;
        for (const method of ['CancelDefaultHandling', 'RestoreDefaultHandling'])
        {
            assert.equal(await m.invoke(graph, method, [EC_COMPLETE]), S_OK);
            assert.equal(await m.invoke(sink, 'Notify', [EC_COMPLETE, S_FALSE, sender]), S_OK);
            assert.equal(await m.invoke(graph, 'GetEvent', [out, out + 8, out + 16, 0]), S_OK);
            const raw = method === 'CancelDefaultHandling';
            assert.equal(guest.u32(out), EC_COMPLETE);
            assert.equal(guest.ptr(out + 8), raw ? S_FALSE : S_OK);
            assert.equal(guest.ptr(out + 16), raw ? sender : 0);
        }
        await releaseAll(object);
    });

testAtWidths('a graph passes a seek to its filters and keeps the accepted position',
    async width=>{
        const { m, graph, control, seek, time, starts } = await timedGraph(width, 1000n, true);
        const { guest, stream } = m.host;
        const seeking = stream.publish(graph, IID_IMEDIA_SEEKING);
        const out = m.allocate(24);
        const args = [out, 9, out + 8, 9];
        guest.set64(out, 101n);
        guest.set64(out + 8, 900n);
        seek.adjusted = 100n;
        seek.result = S_FALSE;
        assert.equal(await m.invoke(seeking, 'SetPositions', args), S_OK);
        assert.deepEqual(seek.calls, [args, args]);
        assert.equal(guest.i64(out), 100n);
        const read = async()=>{
            assert.equal(await m.invoke(seeking, 'GetCurrentPosition', [out + 16]), S_OK);
            return guest.i64(out + 16);
        };
        assert.equal(await read(), 100n);
        assert.equal(await m.invoke(control, 'Run'), S_OK);
        time.now = starts[0] + 42n;
        assert.equal(await read(), 142n);
        assert.equal(await m.invoke(control, 'Pause'), S_OK);
        assert.equal(await m.invoke(seeking, 'SetPositions', [0, 0, out + 8, 1]), S_OK);
        assert.equal(await read(), 142n);
        guest.set64(out, 333n);
        assert.equal(await m.invoke(seeking, 'SetPositions', [out, 1, 0, 0]), S_OK);
        assert.equal(await read(), 333n);
        assert.equal(await m.invoke(control, 'Run'), S_OK);
        time.now += 3n;
        assert.equal(await read(), 336n);
        assert.equal(await m.invoke(control, 'Stop'), S_OK);
        assert.equal(await read(), 333n);
        guest.set64(out, -2n);
        assert.equal(await m.invoke(seeking, 'SetPositions', [out, 2, 0, 0]), S_OK);
        assert.equal(await read(), 331n);
        assert.equal(await m.invoke(seeking, 'SetPositions', [0, 1, 0, 0]) >>> 0, 0x80004003);
        assert.equal(await m.invoke(seeking, 'SetPositions', [out, 3, 0, 0]) >>> 0, 0x80070057);
        await releaseAll(graph);
    });

testAtWidths('only a successful rewind takes the graph out of completion', async width=>{
    const { m, graph, control, seek } = await timedGraph(width, 12345n);
    const { guest, stream } = m.host;
    const seeking = stream.publish(graph, IID_IMEDIA_SEEKING);
    const sink = stream.publish(graph, IID_IMEDIA_EVENT_SINK);
    const out = m.allocate(16);
    assert.equal(await m.invoke(control, 'Run'), S_OK);
    assert.equal(await m.invoke(sink, 'Notify', [EC_COMPLETE, 0, 0]), S_OK);
    guest.set64(out, 0n);
    for (const hr of [E_NOTIMPL, 0x80004005, S_OK])
    {
        seek.result = hr;
        assert.equal(await m.invoke(seeking, 'SetPositions', [out, 1, 0, 0]) >>> 0, hr);
        assert.equal(await m.invoke(seeking, 'GetCurrentPosition', [out + 8]), S_OK);
        assert.equal(guest.i64(out + 8), hr === S_OK ? 0n : 12345n);
    }
    await releaseAll(graph);
});

testAtWidths('a running seek pauses the filters and isolates unrequested time outputs',
    async width=>{
        const { m, graph, control, members, seek } = await timedGraph(width, 1000n, true);
        const { guest, stream } = m.host;
        const seeking = stream.publish(graph, IID_IMEDIA_SEEKING);
        const out = m.allocate(16);
        guest.set64(out, 101n);
        assert.equal(await m.invoke(control, 'Run'), S_OK);
        const call = stream.callGuest;
        let paused = 0;
        stream.callGuest = async(entry, args)=>{
            if (members.includes(args[0]))
            {
                if (entry === guest.method(args[0], 5))
                {
                    paused++;
                }
                if (entry === guest.method(args[0], 6))
                {
                    paused--;
                }
            }
            const result = await call(entry, args);
            if (args.length === 5 && seek.calls.length)
            {
                assert.equal(paused, 2);
                assert.ok(args[1] && args[3]);
                assert.equal(guest.i64(args[1]), 101n);
                guest.set64(args[1], 97n);
                guest.set64(args[3], 500n);
            }
            return result;
        };
        assert.equal(await m.invoke(seeking, 'SetPositions', [out, 1, 0, 0]), S_OK);
        assert.equal(seek.calls.length, 2);
        assert.equal(guest.i64(out), 101n);
        assert.equal(paused, 0);
        assert.equal(await m.invoke(seeking, 'GetCurrentPosition', [out + 8]), S_OK);
        assert.equal(guest.i64(out + 8), 97n);
        await releaseAll(graph);
    });

for (const action of ['Stop', 'Release'])
{
    testAtWidths(action + ' pauses running filters before any filter stops', async width=>{
        const { m, graph, control, members } = await timedGraph(width);
        const { stream, guest } = m.host;
        const call = stream.callGuest;
        assert.equal(await m.invoke(control, 'Run'), S_OK);
        /** @type {string[]} */
        const states = [];
        const caller = stream.currentThread();
        stream.currentThread = ()=>states.length ? { name: 'other' } : caller;
        stream.callGuest = async(entry, args, thread = caller)=>{
            if (members.includes(args[0]))
            {
                if (entry === guest.method(args[0], 5))
                {
                    assert.equal(thread, caller);
                    states.push('pause');
                    return states.length === 1 ? 0x80004005 : S_FALSE;
                }
                if (entry === guest.method(args[0], 4))
                {
                    assert.equal(thread, caller);
                    states.push('stop');
                }
            }
            return call(entry, args);
        };
        if (action === 'Stop')
        {
            assert.equal(await m.invoke(control, 'Stop'), S_OK);
            assert.equal(await m.invoke(control, 'Stop'), S_OK);
        }
        await releaseAll(graph);
        assert.deepEqual(states, ['pause', 'pause', 'stop', 'stop']);
    });
}

testAtWidths('GetState reports the requested state and checks what each filter reached',
    async width=>{
        const { m, graph, control, media, members } = await timedGraph(width);
        const { guest, stream } = m.host;
        const out = m.allocate(4);
        const call = stream.callGuest;
        const actual = [0, 0];
        const answers = [S_OK, S_OK];
        const intermediate = 0x40237;
        const cannotCue = 0x40268;
        stream.callGuest = async(entry, args)=>{
            const index = members.indexOf(args[0]);
            if (index >= 0 && entry === guest.method(args[0], 7))
            {
                assert.equal(args[1], 0);
                assert.ok(args[2]);
                guest.set32(args[2], actual[index]);
                return answers[index];
            }
            return call(entry, args);
        };
        /** @param {number} target @param {number} expected */
        const check = async(target, expected)=>{
            for (const face of [control, media])
            {
                guest.set32(out, 99);
                assert.equal(await m.invoke(face, 'GetState', [0, out]) >>> 0, expected);
                assert.equal(guest.u32(out), target);
            }
        };
        await check(0, S_OK);
        actual[0] = 2;
        await check(0, 0x80004005);
        actual[0] = 1;
        await check(0, intermediate);
        assert.equal(await m.invoke(control, 'Pause'), S_OK);
        await check(1, 0x80004005);
        actual[1] = 1;
        await check(1, S_OK);
        assert.equal(await m.invoke(control, 'Run'), S_OK);
        await check(2, intermediate);
        actual[1] = 0;
        await check(2, 0x80004005);
        actual.fill(2);
        for (const i of [0, 1])
        {
            answers[i] = cannotCue;
            answers[1 - i] = intermediate;
            await check(2, cannotCue);
            answers[1 - i] = 0x80070057;
            await check(2, 0x80070057);
        }
        stream.allocate = ()=>0;
        await check(2, 0x8007000e);
        await releaseAll(graph);
    });

testAtWidths('a graph offers the seeking capabilities shared by every stream', async width=>{
    const { m, guest, stream, graph, object } = graphAt(width, IID_IMEDIA_SEEKING);
    const builder = stream.publish(object, IID_IGRAPH_BUILDER);
    const out = m.allocate(8);
    guest.set32(out + 4, 0x12345678);
    const read = ()=>m.invoke(graph, 'GetCapabilities', [out]);
    /** @param {number} request @param {number} expected @param {number} result */
    const check = async(request, expected, result)=>{
        guest.set32(out, request);
        assert.equal(await m.invoke(graph, 'CheckCapabilities', [out]) >>> 0, result);
        assert.equal(guest.u32(out), expected);
        assert.equal(guest.u32(out + 4), 0x12345678);
    };
    assert.equal(await read(), S_OK);
    assert.equal(guest.u32(out), 0);
    await check(1, 0, 0x80004005);
    assert.equal(await m.invoke(graph, 'CheckCapabilities', [0]) >>> 0, 0x80004003);
    let held = 0;
    const add = ()=>++held;
    const drop = ()=>--held;
    const ignored = ()=>E_NOTIMPL;
    const caps = [0x81, 0x89];
    for (let i = 0; i < caps.length; i++)
    {
        const seeking = m.guestObject([ignored, add, drop,
            ([, at])=>(guest.set32(at, caps[i]), S_OK)]);
        /** @param {number[]} args */
        const query = ([, iid, at])=>{
            if (guest.guid(iid) !== IID_IMEDIA_SEEKING)
            {
                return E_NOINTERFACE;
            }
            guest.setPtr(at, seeking);
            add();
            return S_OK;
        };
        const member = m.guestObject([query, add, drop, ignored, ignored, ignored, ignored,
            ignored, ignored, ignored, ignored, ignored, ignored, ()=>S_OK]);
        assert.equal(await m.invoke(builder, 'AddFilter', [member, 0]), S_OK);
    }
    assert.equal(await read(), S_OK);
    assert.equal(guest.u32(out), 0x81);
    await check(0x81, 0x81, S_OK);
    await check(0x88, 0x80, S_FALSE);
    await check(8, 0, 0x80004005);
    await check(0, 0, 0x80004005);
    caps[1] = 8;
    assert.equal(await read(), S_OK);
    assert.equal(guest.u32(out), 0);
    await releaseAll(object);
    assert.equal(held, 0);
});
