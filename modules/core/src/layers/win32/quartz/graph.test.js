/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createComRegistry } from '../ole32/objects.js';
import { registerQuartzClasses } from './graph.js';
import {
    CLSID_FILTER_GRAPH, CLSID_FILTER_GRAPH_NO_THREAD, CLSID_FILTER_MAPPER, CLSID_FILTER_MAPPER2,
    IID_IFILTER_MAPPER, IID_IBASIC_AUDIO, IID_IBASIC_VIDEO, IID_IFILTER_GRAPH, IID_IFILTER_MAPPER2,
    IID_IGRAPH_BUILDER, IID_IMEDIA_CONTROL, IID_IMEDIA_EVENT, IID_IMEDIA_EVENT_EX,
    IID_IMEDIA_POSITION, IID_IMEDIA_SEEKING, IID_IVIDEO_WINDOW,
    IID_IFILTER_GRAPH2, IID_IBASIC_VIDEO2, IID_IFILTER_MAPPER3, IID_IGRAPH_CONFIG,
    IID_IGRAPH_VERSION, IID_IMEDIA_FILTER, IID_IOBJECT_WITH_SITE, IID_IVIDEO_FRAME_STEP,
    IID_IBASE_FILTER,
} from './interfaces.js';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';
import { argBytesOf } from '../../../system/signature.js';

const S_OK = 0;
const S_FALSE = 1;
const E_NOTIMPL = 0x80004001 | 0;
const E_FAIL = 0x80004005 | 0;
const E_POINTER = 0x80004003 | 0;
const E_ABORT = 0x80004004 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const VFW_E_WRONG_STATE = 0x80040227 | 0;
const EC_COMPLETE = 1;
const EC_ERRORABORT = 3;

/** Somewhere to point an out-parameter at. */
const OUT = 0x1000;

/** What the double's sound is recorded at. */
const CLIP_RATE = 44100;
const CLIP_CHANNELS = 2;

/**
 * A clip that hands out `frameCount` frames and then ends, each with the sound
 * that belongs to it handed over just before -- which is the order a decoder
 * that stops early to drain its audio produces, and makes one frame and one
 * frame's worth of sound the same length of film.
 *
 * @param {{ frameCount?: number, fps?: number, width?: number, height?: number }} [shape]
 */
function fakeClip({ frameCount = 3, fps = 10, width = 800, height = 368 } = {}){
    let given = 0;
    let heard = 0;
    // Whether there is PCM to hand over, as a real decoder tracks: reading when
    // it is holding nothing answers with nothing rather than with a block.
    let pending = false;
    const samples = Math.round(CLIP_RATE / fps) * CLIP_CHANNELS;
    return {
        width, height, fps, frameCount, hasVideo: true, hasAudio: true,
        sampleRate: CLIP_RATE, channels: CLIP_CHANNELS,
        closed: false,
        // The picture and the sound read apart, a frame's worth of sound a step.
        decode(){
            if (given >= frameCount)
            {
                return 'end';
            }
            given++;
            return 'frame';
        },
        decodeAudio(){
            if (heard >= frameCount)
            {
                return 'end';
            }
            heard++;
            pending = true;
            return 'audio';
        },
        frame: ()=>Uint8Array.of(given, 0, 0, 0xff),
        readAudio(){
            if (!pending)
            {
                return null;
            }
            pending = false;
            return new Int16Array(samples);
        },
        close(){
            this.closed = true;
        },
    };
}

/** Milliseconds of film the sound in these blocks is. @param {Int16Array[]} blocks */
function soundMs(blocks){
    return blocks.reduce(
        (total, block)=>total + block.length / CLIP_CHANNELS * 1000 / CLIP_RATE, 0);
}

/** @param {{ clip?: ReturnType<typeof fakeClip> | (()=>ReturnType<typeof fakeClip>) | null,
 *     width?: 4 | 8 }} [options] */
function createHost({ clip, width } = {}){
    const bytes = new Uint8Array(0x4000);
    const view = new DataView(bytes.buffer);
    /** @type {{ hwnd: number, message: number, wParam: number, lParam: number }[]} */
    const posted = [];
    /** @type {string[]} */
    const reported = [];
    /** @type {string[]} */
    const opened = [];
    return {
        posted,
        reported,
        opened,
        guest: guestOver(bytes, width),
        /** @param {number} address @param {string} text */
        putWide(address, text){
            for (let at = 0; at < text.length; at++)
            {
                view.setUint16(address + at * 2, text.charCodeAt(at), true);
            }
            view.setUint16(address + text.length * 2, 0, true);
        },
        video: clip === undefined ? undefined : {
            /** @param {string} path */
            open(path){
                opened.push(path);
                return typeof clip === 'function' ? clip() : clip ?? null;
            },
        },
        /** @param {string} api @param {string} detail */
        divergence: (api, detail)=>reported.push(`${api}: ${detail}`),
        /** @param {{ hwnd: number, message: number, wParam: number, lParam: number }} m */
        post: m=>{
            posted.push(m);
        },
        /** @param {number} address */
        i32: address=>view.getInt32(address, true),
        /** @param {number} address */
        f64: address=>view.getFloat64(address, true),
        /** @param {number} address */
        i64: address=>view.getBigInt64(address, true),
    };
}

/**
 * @param {string} clsid
 * @param {{ clip?: ReturnType<typeof fakeClip> | (()=>ReturnType<typeof fakeClip>) | null,
 *     width?: 4 | 8 }} [options]
 */
function createObject(clsid = CLSID_FILTER_GRAPH, options = {}){
    const host = createHost(options);
    const registry = createComRegistry();
    const { tick } = registerQuartzClasses(registry, host);
    const object = registry.create(clsid);
    assert.ok(object, `${clsid} produced no object`);
    return { host, registry, object, tick };
}

/** The path a program hands RenderFile, and where the test writes it. */
const PATH = 0x2000;
const MOVIE = String.raw`C:\App\Movies\TutorialIn.mpq`;

/** @param {import('../ole32/objects.js').ComObject} object @param {string} iid */
function methodsOf(object, iid){
    const record = object.interfaceFor(iid);
    assert.ok(record, `no interface ${iid}`);
    return record.methods;
}

/**
 * @param {import('../ole32/objects.js').ComObject} object
 * @param {string} iid @param {string} name @param {number[]} [args]
 */
function call(object, iid, name, args = []){
    const method = methodsOf(object, iid).find(entry=>entry.name === name);
    assert.ok(method, `${iid} has no ${name}`);
    assert.ok(method.invoke, `${iid}::${name} is not implemented`);
    // A method may answer with a promise -- RenderFile has to read a file --
    // and a test that wants the number awaits it itself.
    const answer = method.invoke(object, args);
    return typeof answer === 'number' ? answer | 0 : answer;
}

test('CoCreateInstance finds the filter graph under both of its class ids', ()=>{
    const registry = createComRegistry();
    registerQuartzClasses(registry, createHost());
    for (const clsid of [CLSID_FILTER_GRAPH, CLSID_FILTER_GRAPH_NO_THREAD, CLSID_FILTER_MAPPER,
        CLSID_FILTER_MAPPER2])
    {
        assert.equal(registry.isRegistered(clsid), true, clsid);
        assert.ok(registry.create(clsid), clsid);
    }
});

test('one object answers QueryInterface for every interface Windows\' graph has', ()=>{
    const { object } = createObject();
    for (const iid of [
        IID_IFILTER_GRAPH, IID_IGRAPH_BUILDER, IID_IFILTER_GRAPH2, IID_IMEDIA_CONTROL,
        IID_IMEDIA_EVENT, IID_IMEDIA_EVENT_EX, IID_IVIDEO_WINDOW, IID_IBASIC_VIDEO,
        IID_IBASIC_VIDEO2, IID_IBASIC_AUDIO, IID_IMEDIA_POSITION, IID_IMEDIA_SEEKING,
        // The graph is the system's filter mapper too, as quartz's is.
        IID_IFILTER_MAPPER, IID_IFILTER_MAPPER2, IID_IFILTER_MAPPER3, IID_IGRAPH_CONFIG,
        IID_IGRAPH_VERSION, IID_IMEDIA_FILTER, IID_IOBJECT_WITH_SITE, IID_IVIDEO_FRAME_STEP,
    ])
    {
        assert.ok(object.queryInterface(iid), iid);
    }
    // It runs filters, it is not one.
    assert.equal(object.queryInterface(IID_IBASE_FILTER), null);
});

test('IGraphBuilder derives from IUnknown, so its own methods start at slot 3', ()=>{
    const { object } = createObject();
    const methods = methodsOf(object, IID_IGRAPH_BUILDER).map(entry=>entry.name);
    assert.deepEqual(methods.slice(0, 4), ['QueryInterface', 'AddRef', 'Release', 'AddFilter']);
    assert.equal(methods[13], 'RenderFile');
    assert.equal(methods.length, 18);
});

test('the dispatch-derived interfaces put their own methods after IDispatch', ()=>{
    const { object } = createObject();
    const dispatch = ['GetTypeInfoCount', 'GetTypeInfo', 'GetIDsOfNames', 'Invoke'];
    /** @type {[string, string, number][]} slots the guest was compiled against */
    const expected = [
        [IID_IMEDIA_CONTROL, 'Run', 7],
        [IID_IMEDIA_CONTROL, 'GetState', 10],
        // Confirmed against a compiled caller: vtable+0x34.
        [IID_IMEDIA_EVENT_EX, 'SetNotifyWindow', 13],
        [IID_IMEDIA_EVENT_EX, 'GetEvent', 8],
        [IID_IVIDEO_WINDOW, 'put_Owner', 29],
        [IID_IVIDEO_WINDOW, 'SetWindowPosition', 39],
        [IID_IBASIC_VIDEO, 'get_VideoWidth', 10],
        // vtable+0x88, which is where a compiled caller reaches for it.
        [IID_IBASIC_VIDEO, 'GetVideoSize', 34],
        [IID_IBASIC_AUDIO, 'put_Volume', 7],
        [IID_IMEDIA_POSITION, 'get_CurrentPosition', 9],
    ];
    for (const [iid, name, slot] of expected)
    {
        const methods = methodsOf(object, iid).map(entry=>entry.name);
        assert.deepEqual(methods.slice(3, 7), dispatch, `${iid} IDispatch block`);
        assert.equal(methods[slot], name, `${iid} slot ${slot}`);
    }
});

test('IMediaSeeking has no IDispatch block, so it starts three slots earlier', ()=>{
    const { object } = createObject();
    const methods = methodsOf(object, IID_IMEDIA_SEEKING).map(entry=>entry.name);
    assert.equal(methods[3], 'GetCapabilities');
    assert.equal(methods[19], 'GetPreroll');
    assert.equal(methods.length, 20);
});

test('every slot counts the interface pointer, and a REFTIME counts as two words', ()=>{
    const { object } = createObject();
    for (const iid of [IID_IGRAPH_BUILDER, IID_IVIDEO_WINDOW, IID_IMEDIA_POSITION])
    {
        for (const method of methodsOf(object, iid))
        {
            assert.equal(argBytesOf(method, { method: true }) % 4, 0, `${iid}::${method.name}`);
            assert.ok(argBytesOf(method, { method: true }) >= 4, `${iid}::${method.name}`);
        }
    }
    const position = methodsOf(object, IID_IMEDIA_POSITION);
    const setter = position.find(entry=>entry.name === 'put_CurrentPosition');
    const getter = position.find(entry=>entry.name === 'get_CurrentPosition');
    assert.equal(argBytesOf(setter, { method: true }), 12, 'a double by value is two words');
    assert.equal(argBytesOf(getter, { method: true }), 8, 'a pointer to one is a single word');
});

test('a slot nothing implements keeps its place and answers E_NOTIMPL', ()=>{
    const { object } = createObject();
    const methods = methodsOf(object, IID_IGRAPH_BUILDER);
    const reconnect = methods.find(entry=>entry.name === 'Reconnect');
    assert.ok(reconnect, 'the slot exists');
    assert.equal(reconnect.invoke, undefined, 'and the bridge answers E_NOTIMPL for it');
});

test('RenderFile builds a graph, empty though it is', ()=>{
    // Nothing is decoded yet, so what it builds contains no filters and has no
    // length. That is a real state and it succeeds; refusing instead is worse,
    // because a program that handles the refusal correctly releases the graph
    // and its own timer then reads the pointer it has just released.
    const { object } = createObject();
    assert.equal(call(object, IID_IGRAPH_BUILDER, 'RenderFile', [0x2000, 0]), S_OK);
    assert.equal(call(object, IID_IMEDIA_CONTROL, 'RenderFile', [0x2000]), S_OK);
});

test('Run on an empty graph completes at once', ()=>{
    const { object, host } = createObject();
    assert.equal(call(object, IID_IGRAPH_BUILDER, 'RenderFile', [0x2000, 0]), S_OK);
    assert.equal(call(object, IID_IMEDIA_CONTROL, 'Run'), S_OK);
    assert.equal(call(object, IID_IMEDIA_CONTROL, 'GetState', [0, OUT]), S_OK);
    assert.equal(host.i32(OUT), 2, 'State_Running');

    // A presentation of no length has reached its end, which is the same event
    // a whole film ends with -- and the path every program is written for.
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEvent', [OUT, OUT + 4, OUT + 8, 0]), S_OK);
    assert.equal(host.i32(OUT), EC_COMPLETE);
    assert.equal(host.i32(OUT + 8), 0);
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'FreeEventParams', [EC_COMPLETE, 0, 0]), S_OK);
});

test('GetEvent empties the queue and then reports there is nothing more', ()=>{
    const { object } = createObject();
    call(object, IID_IMEDIA_CONTROL, 'Run');
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEvent', [OUT, OUT + 4, OUT + 8, 0]), S_OK);
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEvent', [OUT, OUT + 4, OUT + 8, 0]),
        E_ABORT);
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEvent', [0, OUT + 4, OUT + 8, 0]),
        E_POINTER, 'and refuses a null out-parameter rather than dereferencing it');
});

test('Run posts the private message to the window SetNotifyWindow named', ()=>{
    const { object, host } = createObject();
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'SetNotifyWindow', [0x40, 0x8001, 0xabcd]),
        S_OK);
    call(object, IID_IMEDIA_CONTROL, 'Run');
    assert.deepEqual(host.posted,
        [{ hwnd: 0x40, message: 0x8001, wParam: 0, lParam: 0xabcd }]);
});

test('a graph with no notify window still queues the event and posts nothing', ()=>{
    const { object, host } = createObject();
    call(object, IID_IMEDIA_CONTROL, 'Run');
    assert.equal(host.posted.length, 0);
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEvent', [OUT, OUT + 4, OUT + 8, 0]), S_OK);
});

test('AM_MEDIAEVENT_NONOTIFY posts nothing and queues nothing, as SetNotifyFlags documents', ()=>{
    const { object, host } = createObject();
    call(object, IID_IMEDIA_EVENT_EX, 'SetNotifyWindow', [0x40, 0x8001, 0]);
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'SetNotifyFlags', [1]), S_OK);
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetNotifyFlags', [OUT]), S_OK);
    assert.equal(host.i32(OUT), 1);
    call(object, IID_IMEDIA_CONTROL, 'Run');
    assert.equal(host.posted.length, 0);
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEvent', [OUT, OUT + 4, OUT + 8, 0]),
        E_ABORT, 'the queue takes no event while notification is off');
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'SetNotifyFlags', [2]), E_INVALIDARG);
});

test('WaitForCompletion answers with the abort code, and only while running', ()=>{
    const { object, host } = createObject();
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'WaitForCompletion', [0, OUT]),
        VFW_E_WRONG_STATE);
    call(object, IID_IMEDIA_CONTROL, 'Run');
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'WaitForCompletion', [0, OUT]), S_OK);
    assert.equal(host.i32(OUT), EC_ERRORABORT);
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'WaitForCompletion', [0, OUT]), E_ABORT);
});

test('GetEventHandle with no kernel events behind it refuses and zeroes the pointer', ()=>{
    const { object, host } = createObject();
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEventHandle', [OUT]), E_NOTIMPL);
    assert.equal(host.i32(OUT), 0);
});

/** Kernel events as a host keeps them: a handle each, raised or not, closed or not. */
function fakeEvents(){
    /** @type {Map<number, { up: boolean, closed: boolean }>} */
    const made = new Map();
    return {
        made,
        create: ()=>{
            const handle = 0x100 + made.size * 4;
            made.set(handle, { up: false, closed: false });
            return handle;
        },
        /** @param {number} handle */
        set: handle=>{ /** @type {any} */ (made.get(handle)).up = true; },
        /** @param {number} handle */
        reset: handle=>{ /** @type {any} */ (made.get(handle)).up = false; },
        /** @param {number} handle */
        close: handle=>{ /** @type {any} */ (made.get(handle)).closed = true; },
    };
}

test('the event handle is one for the graph, up exactly while the queue holds an event', ()=>{
    const host = createHost({});
    const events = fakeEvents();
    const registry = createComRegistry();
    registerQuartzClasses(registry, { ...host, events });
    const object = /** @type {any} */ (registry.create(CLSID_FILTER_GRAPH));
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEventHandle', [0]), E_POINTER);
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEventHandle', [OUT]), S_OK);
    const handle = host.i32(OUT);
    assert.equal(events.made.get(handle)?.up, false, 'nothing queued yet');
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IMEDIA_CONTROL, 'Run');
    assert.equal(events.made.get(handle)?.up, true, 'EC_COMPLETE raises it');
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEventHandle', [OUT + 16]), S_OK);
    assert.equal(host.i32(OUT + 16), handle, 'the same handle every time');
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEvent', [OUT, OUT + 4, OUT + 8, 0]), S_OK);
    assert.equal(events.made.get(handle)?.up, false,
        'the GetEvent that empties the queue lowers it');

    // With notification off, only the end of a stream raises it.
    call(object, IID_IMEDIA_CONTROL, 'Stop');
    call(object, IID_IMEDIA_EVENT_EX, 'SetNotifyFlags', [1]);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IMEDIA_CONTROL, 'Run');
    assert.equal(events.made.get(handle)?.up, true);
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEvent', [OUT, OUT + 4, OUT + 8, 0]),
        E_ABORT);

    while (object.release() > 0)
    {
        // The graph's own references.
    }
    assert.equal(events.made.get(handle)?.closed, true,
        'the graph closes its handle when it goes');
});

test('Stop and Pause move the reported state', ()=>{
    const { object, host } = createObject();
    for (const [name, state] of /** @type {[string, number][]} */ ([
        ['Pause', 1], ['Run', 2], ['Stop', 0], ['StopWhenReady', 0],
    ]))
    {
        assert.equal(call(object, IID_IMEDIA_CONTROL, name), S_OK, name);
        assert.equal(call(object, IID_IMEDIA_CONTROL, 'GetState', [0, OUT]), S_OK);
        assert.equal(host.i32(OUT), state, name);
    }
});

test('IVideoWindow remembers what it was set to', ()=>{
    const { object, host } = createObject();
    assert.equal(call(object, IID_IVIDEO_WINDOW, 'put_Owner', [0x40]), S_OK);
    assert.equal(call(object, IID_IVIDEO_WINDOW, 'get_Owner', [OUT]), S_OK);
    assert.equal(host.i32(OUT), 0x40);

    assert.equal(call(object, IID_IVIDEO_WINDOW, 'put_MessageDrain', [0x44]), S_OK);
    assert.equal(call(object, IID_IVIDEO_WINDOW, 'put_WindowStyle', [0x40000000]), S_OK);
    assert.equal(call(object, IID_IVIDEO_WINDOW, 'get_WindowStyle', [OUT]), S_OK);
    assert.equal(host.i32(OUT), 0x40000000);

    assert.equal(call(object, IID_IVIDEO_WINDOW, 'SetWindowPosition', [10, 20, 320, 240]), S_OK);
    assert.equal(call(object, IID_IVIDEO_WINDOW,
        'GetWindowPosition', [OUT, OUT + 4, OUT + 8, OUT + 12]), S_OK);
    assert.deepEqual(
        [host.i32(OUT), host.i32(OUT + 4), host.i32(OUT + 8), host.i32(OUT + 12)],
        [10, 20, 320, 240]);
    assert.equal(call(object, IID_IVIDEO_WINDOW, 'get_Owner', [0]), E_POINTER);
});

test('the video window starts hidden, and AutoShow shows it when the graph pauses or runs',
    ()=>{
        // quartz's video renderer tests: before anything shows it the window is
        // SW_HIDE and not visible, AutoShow is OATRUE, and Pause makes it
        // visible whatever put_Visible said; with AutoShow off it stays as set,
        // and Stop leaves it as it was.
        const OATRUE = -1;
        const OAFALSE = 0;
        const SW_HIDE = 0;
        const { object, host } = createObject();
        /** @param {string} name */
        const get = name=>{
            assert.equal(call(object, IID_IVIDEO_WINDOW, `get_${name}`, [OUT]), S_OK);
            return host.i32(OUT);
        };
        assert.equal(get('WindowState'), SW_HIDE);
        assert.equal(get('Visible'), OAFALSE);
        assert.equal(get('AutoShow'), OATRUE);

        call(object, IID_IVIDEO_WINDOW, 'put_Visible', [OAFALSE]);
        call(object, IID_IMEDIA_CONTROL, 'Pause');
        assert.equal(get('Visible'), OATRUE, 'shown by pausing');
        call(object, IID_IMEDIA_CONTROL, 'Stop');
        assert.equal(get('Visible'), OATRUE, 'and not hidden by stopping');

        call(object, IID_IVIDEO_WINDOW, 'put_AutoShow', [OAFALSE]);
        call(object, IID_IVIDEO_WINDOW, 'put_Visible', [OAFALSE]);
        call(object, IID_IMEDIA_CONTROL, 'Run');
        assert.equal(get('Visible'), OAFALSE, 'without AutoShow it stays hidden');
    });

test('a frame carries where the program put the video window and whether it is shown', ()=>{
    // The film is presented in the window the program laid out, not over the
    // whole screen, and not at all while the window is hidden.
    const { object, host, tick } = createObject(CLSID_FILTER_GRAPH,
        { clip: fakeClip({ frameCount: 3, fps: 10 }) });
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IVIDEO_WINDOW, 'put_Owner', [0x40b4]);
    call(object, IID_IVIDEO_WINDOW, 'SetWindowPosition', [16, 32, 160, 120]);
    call(object, IID_IMEDIA_CONTROL, 'Run');
    tick(1000);
    const shown = tick(1100);
    assert.deepEqual(shown?.window,
        { left: 16, top: 32, width: 160, height: 120, visible: true, fullScreen: false });

    call(object, IID_IVIDEO_WINDOW, 'put_Visible', [0]);
    assert.equal(tick(1200)?.window.visible, false);
});

test('a frame says when the program asked for the film to fill the screen', ()=>{
    // Full-screen mode is the graph's, not the window's: the rectangle the
    // program laid out stays what it was, and the film covers the screen.
    const OATRUE = -1;
    const { object, host, tick } = createObject(CLSID_FILTER_GRAPH,
        { clip: fakeClip({ frameCount: 3, fps: 10 }) });
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IVIDEO_WINDOW, 'put_Owner', [0x40b4]);
    call(object, IID_IVIDEO_WINDOW, 'SetWindowPosition', [16, 32, 160, 120]);
    call(object, IID_IVIDEO_WINDOW, 'put_FullScreenMode', [OATRUE]);
    call(object, IID_IMEDIA_CONTROL, 'Run');
    tick(1000);
    assert.deepEqual(tick(1100)?.window,
        { left: 16, top: 32, width: 160, height: 120, visible: true, fullScreen: true });
});

test('IBasicVideo answers a size a caller can lay a window out from', ()=>{
    const { object, host } = createObject();
    assert.equal(call(object, IID_IBASIC_VIDEO, 'get_VideoWidth', [OUT]), S_OK);
    assert.equal(call(object, IID_IBASIC_VIDEO, 'get_VideoHeight', [OUT + 4]), S_OK);
    assert.ok(host.i32(OUT) > 0 && host.i32(OUT + 4) > 0);
    assert.equal(call(object, IID_IBASIC_VIDEO, 'GetVideoSize', [OUT + 8, OUT + 12]), S_OK);
    assert.equal(host.i32(OUT + 8), host.i32(OUT));
    assert.equal(host.i32(OUT + 12), host.i32(OUT + 4));
});

test('IBasicAudio takes a volume in its declared range and refuses one outside it', ()=>{
    const { object, host } = createObject();
    assert.equal(call(object, IID_IBASIC_AUDIO, 'put_Volume', [-10000]), S_OK);
    assert.equal(call(object, IID_IBASIC_AUDIO, 'get_Volume', [OUT]), S_OK);
    assert.equal(host.i32(OUT), -10000);
    assert.equal(call(object, IID_IBASIC_AUDIO, 'put_Volume', [1]), E_INVALIDARG);
    assert.equal(call(object, IID_IBASIC_AUDIO, 'put_Volume', [-20000]), E_INVALIDARG);
});

test('IMediaPosition answers zero rather than faulting a timer that polls it', ()=>{
    const { object, host } = createObject();
    assert.equal(call(object, IID_IMEDIA_POSITION, 'get_CurrentPosition', [OUT]), S_OK);
    assert.equal(host.f64(OUT), 0);
    assert.equal(call(object, IID_IMEDIA_POSITION, 'get_Duration', [OUT]), S_OK);
    assert.equal(host.f64(OUT), 0);
    assert.equal(call(object, IID_IMEDIA_POSITION, 'get_Rate', [OUT]), S_OK);
    assert.equal(host.f64(OUT), 1);
    assert.equal(call(object, IID_IMEDIA_POSITION, 'CanSeekForward', [OUT]), S_OK);
    assert.equal(host.i32(OUT), 0);
});

test('IMediaSeeking reports no capabilities and a position of zero', ()=>{
    const { object, host } = createObject();
    assert.equal(call(object, IID_IMEDIA_SEEKING, 'GetCapabilities', [OUT]), S_OK);
    assert.equal(host.i32(OUT), 0);
    assert.equal(call(object, IID_IMEDIA_SEEKING, 'GetCurrentPosition', [OUT]), S_OK);
    assert.equal(host.i64(OUT), 0n);
    assert.equal(call(object, IID_IMEDIA_SEEKING, 'GetPositions', [OUT, OUT + 8]), S_OK);
    assert.equal(host.i64(OUT + 8), 0n);
});

test('AddSourceFilter zeroes the pointer it refused to fill', ()=>{
    const { object, host } = createObject();
    host.guest.setBytes(OUT, new Uint8Array([0xef, 0xbe, 0xad, 0xde]));
    assert.notEqual(call(object, IID_IGRAPH_BUILDER, 'AddSourceFilter', [0x2000, 0, OUT]), S_OK);
    assert.equal(host.i32(OUT), 0);
});

test('ShouldOperationContinue says stop, because nothing is in progress', ()=>{
    const { object } = createObject();
    assert.equal(call(object, IID_IGRAPH_BUILDER, 'ShouldOperationContinue'), S_FALSE);
    assert.equal(call(object, IID_IGRAPH_BUILDER, 'Abort'), S_OK);
});

test('IFilterMapper2 accepts a registration and refuses to invent a moniker', ()=>{
    const { object, host } = createObject(CLSID_FILTER_MAPPER2);
    const methods = methodsOf(object, IID_IFILTER_MAPPER2).map(entry=>entry.name);
    assert.deepEqual(methods.slice(3), [
        'CreateCategory', 'UnregisterFilter', 'RegisterFilter', 'EnumMatchingFilters',
    ]);
    assert.equal(call(object, IID_IFILTER_MAPPER2,
        'RegisterFilter', [0x2000, 0x2010, 0, 0, 0, 0x2020]), S_OK);
    assert.equal(call(object, IID_IFILTER_MAPPER2,
        'RegisterFilter', [0x2000, 0x2010, OUT, 0, 0, 0x2020]), E_NOTIMPL);
    assert.equal(host.i32(OUT), 0);
});

test('two graphs keep their own state', ()=>{
    const registry = createComRegistry();
    registerQuartzClasses(registry, createHost());
    const first = registry.create(CLSID_FILTER_GRAPH);
    const second = registry.create(CLSID_FILTER_GRAPH);
    assert.ok(first && second);
    call(first, IID_IMEDIA_CONTROL, 'Run');
    assert.equal(call(second, IID_IMEDIA_EVENT_EX, 'GetEvent', [OUT, OUT + 4, OUT + 8, 0]),
        E_ABORT);
});

test('RenderFile opens the file it was given and the graph takes the clip\'s size', ()=>{
    // A program sizes its window from IBasicVideo before a frame exists, so
    // these have to be the clip's and not the placeholder they used to be.
    const { object, host } = createObject(CLSID_FILTER_GRAPH, { clip: fakeClip() });
    host.putWide(PATH, MOVIE);

    assert.equal(call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]), S_OK);
    assert.deepEqual(host.opened, [MOVIE], 'the name reached the decoder as written');

    assert.equal(call(object, IID_IBASIC_VIDEO, 'get_VideoWidth', [OUT]), S_OK);
    assert.equal(host.i32(OUT), 800);
    assert.equal(call(object, IID_IBASIC_VIDEO, 'get_VideoHeight', [OUT]), S_OK);
    assert.equal(host.i32(OUT), 368);
});

test('a clip has the length its frames add up to, not zero', ()=>{
    // A program that waits for the position to reach the duration waits for
    // ever when both are zero, which is what a graph with nothing in it says.
    const { object, host } = createObject(CLSID_FILTER_GRAPH,
        { clip: fakeClip({ frameCount: 30, fps: 10 }) });
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);

    assert.equal(call(object, IID_IMEDIA_POSITION, 'get_Duration', [OUT]), S_OK);
    assert.equal(host.f64(OUT), 3, 'thirty frames at ten a second');
    assert.equal(call(object, IID_IMEDIA_SEEKING, 'GetDuration', [OUT]), S_OK);
    assert.equal(host.i64(OUT), 30000000n, 'and the same in REFERENCE_TIME units');
});

test('Run with a clip plays it instead of completing at once', ()=>{
    const { object, host, tick } = createObject(CLSID_FILTER_GRAPH,
        { clip: fakeClip({ frameCount: 3, fps: 10 }) });
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IVIDEO_WINDOW, 'put_Owner', [0x40b4]);

    assert.equal(call(object, IID_IMEDIA_CONTROL, 'Run'), S_OK);
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEvent', [OUT, OUT + 4, OUT + 8, 0]),
        E_ABORT, 'a film that has not been shown is not over');

    // The clock starts at the first tick, so this one is where time zero is:
    // no picture is due yet, and the sound is handed over a lead ahead of it.
    const first = tick(1000);
    assert.equal(first?.bgra, null, 'no picture at the moment it starts');
    assert.equal(Math.round(soundMs(first?.audio ?? [])), 200, 'the sound a lead ahead');
    const shown = tick(1100);
    assert.ok(shown, 'a tenth of a second later, one frame');
    assert.equal(shown.hwnd, 0x40b4, 'addressed to the window the program owns it with');
    assert.deepEqual([shown.width, shown.height], [800, 368]);
    assert.ok(shown.bgra, 'and carries the picture');
    assert.equal(Math.round(soundMs(shown.audio)), 100,
        'and the sound kept a lead ahead of it: one frame of film, one frame of sound');

    assert.equal(call(object, IID_IMEDIA_POSITION, 'get_CurrentPosition', [OUT]), S_OK);
    assert.equal(host.f64(OUT), 0.1, 'the position is what has been shown');
});

test('a film whose bytes are on their way stands still, and ends no sooner for it', ()=>{
    const clip = fakeClip({ frameCount: 5, fps: 10 });
    const { decode, decodeAudio } = clip;
    let waiting = false;
    clip.decode = ()=>(waiting ? /** @type {any} */ ('wait') : decode());
    clip.decodeAudio = ()=>(waiting ? /** @type {any} */ ('wait') : decodeAudio());
    const { object, host, tick } = createObject(CLSID_FILTER_GRAPH, { clip });
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IMEDIA_CONTROL, 'Run');
    const position = ()=>{
        call(object, IID_IMEDIA_POSITION, 'get_CurrentPosition', [OUT]);
        return host.f64(OUT);
    };
    tick(1000);
    tick(1100);
    assert.equal(position(), 0.1);
    waiting = true;
    for (let at = 1200; at <= 3000; at += 100)
    {
        assert.equal(tick(at)?.bgra ?? null, null);
    }
    assert.equal(position(), 0.1, 'two seconds of waiting are no part of the film');
    waiting = false;
    tick(3100);
    assert.equal(position(), 0.2, 'it goes on from the next frame, none passed over');
    for (let at = 3200; at <= 3700; at += 100)
    {
        tick(at);
    }
    assert.equal(position(), 0.5, 'and every frame is shown');
});

test('the picture is shown where the sound has got to, not where the clock has', ()=>{
    // The defect this pins: the picture was decoded against the host clock and
    // the sound played at whatever rate a device drained it, so the two ran on
    // separate clocks and the gap between them grew for as long as the film did
    // -- a second and more of it, measured on a real run.
    const { object, host, tick } = createObject(CLSID_FILTER_GRAPH,
        { clip: fakeClip({ frameCount: 1000, fps: 10 }) });
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IMEDIA_CONTROL, 'Run');

    /** @returns {number} the film's own position, in milliseconds */
    const position = ()=>{
        assert.equal(call(object, IID_IMEDIA_POSITION, 'get_CurrentPosition', [OUT]), S_OK);
        return Math.round(host.f64(OUT) * 1000);
    };

    // A device playing at the rate a device plays at, and never faster than the
    // film hands it something -- which is what makes this a loop rather than
    // two numbers that happen to agree.
    let handed = 0;
    let played = 0;
    for (let at = 0; at <= 5000; at += 50)
    {
        played = Math.min(handed, at);
        const shown = tick(at, handed - played);
        handed += soundMs(shown?.audio ?? []);
    }
    const drift = position() - played;
    assert.ok(drift >= 0 && drift <= 250,
        `the picture stood ${drift}ms ahead of the sound a person heard`);
});

test('a film\'s sound is read on its own, ahead of a picture decoded only as it is due', ()=>{
    // A file's muxer may put the sound seconds after the picture it belongs to
    // (an MPEG intro, measured: up to 5 s). Read in the file's order, the sound
    // was reached only by decoding the picture that far ahead; it ran out,
    // stalled, and the film went over to the host clock and back - in jerks.
    const fps = 10;
    let decodedFrames = 0;
    const base = fakeClip({ frameCount: 1000, fps });
    const clip = {
        ...base,
        decode(){
            decodedFrames++;
            return base.decode();
        },
    };
    const { object, host, tick } = createObject(CLSID_FILTER_GRAPH, { clip });
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IMEDIA_CONTROL, 'Run');

    // A device playing in real time whatever it has been handed.
    let handed = 0;
    let played = 0;
    /** @type {number[]} */
    const shownAt = [];
    for (let at = 0; at <= 5000; at += 20)
    {
        played = Math.min(handed, played + 20);
        const shown = tick(at, handed - played);
        handed += soundMs(shown?.audio ?? []);
        if (shown?.bgra)
        {
            shownAt.push(at);
        }
    }
    assert.ok(!host.reported.some(line=>line.includes('host clock alone')),
        'the sound never stopped moving');
    assert.ok(played >= 4500, `the sound played on in real time: ${played} ms of 5000`);
    assert.equal(call(object, IID_IMEDIA_POSITION, 'get_CurrentPosition', [OUT]), S_OK);
    const drift = Math.round(host.f64(OUT) * 1000) - played;
    assert.ok(drift >= 0 && drift <= 250, `the picture stood ${drift} ms ahead of the sound`);
    const gaps = shownAt.slice(1).map((at, index)=>at - shownAt[index]);
    assert.ok(Math.max(...gaps) <= 200, `no frame waited ${Math.max(...gaps)} ms for the next`);
    assert.ok(decodedFrames <= Math.ceil((played + 250) * fps / 1000),
        `the picture decoded no further than it was due: ${decodedFrames} frames`);
});

test('a film with no sound to follow runs on the host clock, and says so', ()=>{
    const { object, host, tick } = createObject(CLSID_FILTER_GRAPH,
        { clip: fakeClip({ frameCount: 1000, fps: 10 }) });
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IMEDIA_CONTROL, 'Run');

    // Nothing reports the sound: no mixer, or nothing draining it.
    for (let at = 0; at <= 1000; at += 100)
    {
        tick(at);
    }
    assert.equal(call(object, IID_IMEDIA_POSITION, 'get_CurrentPosition', [OUT]), S_OK);
    assert.equal(host.f64(OUT), 1, 'a second of host clock is a second of film');
    assert.ok(host.reported.some(line=>line.includes('host clock alone')),
        'and the run is told the picture may drift against the sound');
});

test('a sound nobody is playing stops holding the film back', ()=>{
    // A device that goes away -- a suspended context, a build with nothing
    // draining the ring -- must not leave the picture frozen for ever waiting
    // for a sound that will never be heard.
    const { object, host, tick } = createObject(CLSID_FILTER_GRAPH,
        { clip: fakeClip({ frameCount: 1000, fps: 10 }) });
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IMEDIA_CONTROL, 'Run');

    /** @returns {number} the film's own position, in milliseconds */
    const position = ()=>{
        assert.equal(call(object, IID_IMEDIA_POSITION, 'get_CurrentPosition', [OUT]), S_OK);
        return Math.round(host.f64(OUT) * 1000);
    };

    // Everything handed over is owed: nothing is ever played.
    let handed = 0;
    for (let at = 0; at <= 400; at += 100)
    {
        const shown = tick(at, handed);
        handed += soundMs(shown?.audio ?? []);
    }
    assert.equal(position(), 200, 'held at the lead while the sound might still start');

    for (let at = 500; at <= 3000; at += 100)
    {
        const shown = tick(at, handed);
        handed += soundMs(shown?.audio ?? []);
    }
    assert.ok(position() > 200, 'and moving again once nothing is plainly playing it');
    assert.ok(host.reported.some(line=>line.includes('host clock alone')),
        'and the run is told the two may have come apart');
});

test('sound handed over while nobody reports it does not count as heard', ()=>{
    // The picture is placed against the sound a person has heard. A tick that
    // reports nothing says nothing about what was heard, and taking it for
    // "all of it" would send the picture off to wherever the decoder had got
    // to -- which is the very gap this pacing exists to close.
    const { object, host, tick } = createObject(CLSID_FILTER_GRAPH,
        { clip: fakeClip({ frameCount: 1000, fps: 10 }) });
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IMEDIA_CONTROL, 'Run');

    /** @returns {number} the film's own position, in milliseconds */
    const position = ()=>{
        assert.equal(call(object, IID_IMEDIA_POSITION, 'get_CurrentPosition', [OUT]), S_OK);
        return Math.round(host.f64(OUT) * 1000);
    };

    // A second of film with nothing able to report the sound, so it runs on the
    // host clock and hands a second of sound over.
    let handed = 0;
    for (let at = 0; at <= 1000; at += 100)
    {
        const shown = tick(at);
        handed += soundMs(shown?.audio ?? []);
    }
    assert.ok(handed > 500, 'a second of film handed over its second of sound');

    // Now a device appears with all of it still to play. None of it has been
    // heard, so the picture stays where it is rather than running on.
    const before = position();
    for (let at = 1100; at <= 1400; at += 100)
    {
        tick(at, handed);
    }
    assert.equal(position(), before, 'the picture waited for sound nobody had heard yet');
});

test('a sound that stays late keeps the film running, late but moving', ()=>{
    // Between a device that has stopped and one that is keeping up there is one
    // that plays steadily and stays behind. The film follows it rather than
    // stopping to wait, because a picture that stops is the worse fault.
    const { object, host, tick } = createObject(CLSID_FILTER_GRAPH,
        { clip: fakeClip({ frameCount: 1000, fps: 10 }) });
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IMEDIA_CONTROL, 'Run');

    // A device that is always a second behind whatever it has been handed.
    let handed = 0;
    for (let at = 0; at <= 4000; at += 50)
    {
        const shown = tick(at, Math.min(handed, 1000));
        handed += soundMs(shown?.audio ?? []);
    }
    assert.equal(call(object, IID_IMEDIA_POSITION, 'get_CurrentPosition', [OUT]), S_OK);
    assert.ok(host.f64(OUT) > 1, `the film kept going and stood at ${host.f64(OUT)}s`);
});

test('a second film starts its own sound rather than the last one\'s', ()=>{
    // Whoever plays the sound has to know a new film began: a track carried
    // over would report the last film's position, which is a clock hours ahead
    // of a picture that has just started.
    const { object, host, tick } = createObject(CLSID_FILTER_GRAPH,
        { clip: fakeClip({ frameCount: 1000, fps: 10 }) });
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IMEDIA_CONTROL, 'Run');
    tick(0);
    const first = tick(100);
    assert.ok(first, 'the first film hands something over');

    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IMEDIA_CONTROL, 'Run');
    tick(200);
    const second = tick(300);
    assert.ok(second);
    assert.notEqual(second.film, first.film, 'and is not taken for the one before it');
});

test('EC_COMPLETE arrives when the clip ends, exactly once', ()=>{
    // Once, because a program drains the queue with while (SUCCEEDED(GetEvent))
    // and an event that keeps coming back is a loop that never ends.
    const { object, host, tick } = createObject(CLSID_FILTER_GRAPH,
        { clip: fakeClip({ frameCount: 2, fps: 10 }) });
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IMEDIA_EVENT_EX, 'SetNotifyWindow', [0x40, 0x8001, 0xabcd]);
    call(object, IID_IMEDIA_CONTROL, 'Run');

    tick(0);
    tick(10000);
    assert.deepEqual(host.posted,
        [{ hwnd: 0x40, message: 0x8001, wParam: 0, lParam: 0xabcd }]);
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEvent', [OUT, OUT + 4, OUT + 8, 0]), S_OK);
    assert.equal(host.i32(OUT), EC_COMPLETE);

    tick(20000);
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEvent', [OUT, OUT + 4, OUT + 8, 0]),
        E_ABORT, 'and the queue stays empty however long it is ticked');
});

test('a paused graph stops advancing, and a stopped one is dropped', ()=>{
    const { object, host, tick } = createObject(CLSID_FILTER_GRAPH,
        { clip: fakeClip({ frameCount: 100, fps: 10 }) });
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IMEDIA_CONTROL, 'Run');
    tick(0);
    assert.ok(tick(200), 'running, so it advances');

    call(object, IID_IMEDIA_CONTROL, 'Pause');
    assert.equal(tick(400), null, 'paused, so it does not');

    call(object, IID_IMEDIA_CONTROL, 'Stop');
    assert.equal(tick(600), null);
    assert.ok(host.reported.some(line=>line.includes('cannot rewind')),
        'and says that stopping is not the rewind a real graph would do');
});

test('a build with no decoder behaves exactly as it did before', ()=>{
    // The empty graph is not a stub: it is what a machine with no filter for
    // the format does, and a build assembled without media must keep doing it.
    const { object, host, tick } = createObject();
    host.putWide(PATH, MOVIE);
    assert.equal(call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]), S_OK);
    assert.equal(call(object, IID_IMEDIA_CONTROL, 'Run'), S_OK);
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEvent', [OUT, OUT + 4, OUT + 8, 0]), S_OK);
    assert.equal(host.i32(OUT), EC_COMPLETE, 'completing at once, as it always has');
    assert.equal(tick(1000), null, 'and there is nothing to drive');
});

test('a file the decoder cannot open leaves the empty graph, not a failure', ()=>{
    // "No filter for this format" is an ordinary state of a Windows machine and
    // the program is written for it; the graph that results is the empty one.
    const { object, host, tick } = createObject(CLSID_FILTER_GRAPH, { clip: null });
    host.putWide(PATH, MOVIE);
    assert.equal(call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]), S_OK);
    call(object, IID_IMEDIA_CONTROL, 'Run');
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEvent', [OUT, OUT + 4, OUT + 8, 0]), S_OK);
    assert.equal(host.i32(OUT), EC_COMPLETE);
    assert.equal(tick(1000), null);
});

/** A film of three frames a tenth of a second apart, in a graph that rendered it. Each opening is
 * a clip of its own. @param {4 | 8} [width] */
function rendered(width){
    /** @type {ReturnType<typeof fakeClip>[]} */
    const clips = [];
    const made = createObject(CLSID_FILTER_GRAPH, { width, clip: ()=>{
        clips.push(fakeClip());
        return clips[clips.length - 1];
    } });
    const { host, object } = made;
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    const position = ()=>{
        assert.equal(call(object, IID_IMEDIA_POSITION, 'get_CurrentPosition', [OUT]), S_OK);
        return host.f64(OUT);
    };
    /** The event there is, or null. */
    const event = ()=>(call(object, IID_IMEDIA_EVENT_EX, 'GetEvent',
        [OUT, OUT + 8, OUT + 16, 0]) === S_OK ? host.i32(OUT) : null);
    return { ...made, clips, position, event };
}

/** Each way a program asks for a place in the film, in seconds.
 * @type {Record<string, (made: ReturnType<typeof rendered>, seconds: number) => any>} */
const SEEKS = {
    put_CurrentPosition: ({ object }, seconds)=>call(object, IID_IMEDIA_POSITION,
        'put_CurrentPosition', [...new Uint32Array(new Float64Array([seconds]).buffer)]),
    SetPositions: ({ object, host }, seconds)=>{
        host.guest.set64(OUT, BigInt(Math.round(seconds * 1e7)));
        return call(object, IID_IMEDIA_SEEKING, 'SetPositions', [OUT, 1, 0, 0]);
    },
    'SetPositions from where it is': (made, seconds)=>{
        const from = made.position();
        made.host.guest.set64(OUT, BigInt(Math.round((seconds - from) * 1e7)));
        return call(made.object, IID_IMEDIA_SEEKING, 'SetPositions', [OUT, 2, 0, 0]);
    },
};

for (const width of /** @type {const} */ ([4, 8]))
{
    for (const [name, seek] of Object.entries(SEEKS))
    {
        test(`${name}: back to the start plays the film again, ${width * 8} bits`, ()=>{
            const made = rendered(width);
            const { object, host, tick, clips, position, event } = made;
            assert.equal(call(object, IID_IVIDEO_WINDOW, 'SetWindowPosition', [5, 6, 70, 80]),
                S_OK);
            assert.equal(seek(made, 0), S_OK);
            assert.equal(clips.length, 1, 'a film at its start is not opened again');
            call(object, IID_IMEDIA_CONTROL, 'Run');
            tick(0);
            const before = tick(1000);
            assert.equal(before?.bgra?.[0], 3);
            tick(1100);
            assert.equal(event(), EC_COMPLETE);

            assert.equal(seek(made, 0), S_OK);
            assert.deepEqual(host.opened, [MOVIE, MOVIE]);
            assert.deepEqual(clips.map(({ closed })=>closed), [true, false]);
            assert.equal(position(), 0);
            assert.equal(event(), null, 'its end is told once');
            // It was running and is: a loop seeks on EC_COMPLETE and calls nothing more.
            tick(2000);
            const again = tick(2100);
            assert.equal(again?.bgra?.[0], 1, 'from the first picture');
            assert.notEqual(again?.film, before?.film, 'the sound left of the last is not its own');
            assert.deepEqual([again?.window.left, again?.window.top, again?.window.width,
                again?.window.height], [5, 6, 70, 80], 'where the program laid it');
            tick(3000);
            tick(3100);
            assert.equal(event(), EC_COMPLETE, 'and ends again');
        });

        test(`${name}: a place it cannot go to is refused, ${width * 8} bits`, ()=>{
            const made = rendered(width);
            const { object, host, tick, clips, position } = made;
            call(object, IID_IMEDIA_CONTROL, 'Run');
            tick(0);
            tick(100);
            assert.equal(position(), 0.1);
            assert.equal(seek(made, 0.2), E_NOTIMPL);
            assert.equal(position(), 0.1);
            assert.equal(clips.length, 1);
            assert.ok(host.reported.some(line=>line.includes('only to the start')));
        });
    }
}

test('a paused or stopped film sent to its start stays so until it is run', ()=>{
    for (const halt of ['Pause', 'Stop'])
    {
        const made = rendered();
        const { object, tick, position } = made;
        call(object, IID_IMEDIA_CONTROL, 'Run');
        tick(0);
        tick(200);
        call(object, IID_IMEDIA_CONTROL, halt);
        assert.equal(SEEKS.SetPositions(made, 0), S_OK);
        tick(5000);
        tick(9000);
        assert.equal(position(), 0, halt);
        call(object, IID_IMEDIA_CONTROL, 'Run');
        tick(10000);
        // Paused, its first picture stands already.
        assert.equal(tick(10100)?.bgra?.[0], halt === 'Pause' ? undefined : 1, halt);
        assert.equal(tick(10200)?.bgra?.[0], 2, halt);
    }
});

test('a film run again after a pause goes on at once, not once it has stood as long', ()=>{
    const { object, tick } = rendered();
    call(object, IID_IMEDIA_CONTROL, 'Run');
    tick(0);
    tick(100);
    assert.equal(tick(200)?.bgra?.[0], 2);
    call(object, IID_IMEDIA_CONTROL, 'Pause');
    tick(5000);
    call(object, IID_IMEDIA_CONTROL, 'Run');
    tick(9000);
    assert.equal(tick(9100)?.bgra?.[0], 3);
});

test('a film paused before it is run shows its first picture and no more, and plays on', ()=>{
    const plain = rendered();
    const cued = rendered();
    call(cued.object, IID_IMEDIA_CONTROL, 'Pause');
    const first = cued.tick(0);
    assert.equal(first?.bgra?.[0], 1);
    assert.deepEqual([first?.positionMs, first?.audio.length], [0, 0], 'nothing has passed');
    assert.equal(cued.tick(5000), null);
    assert.equal(cued.position(), 0);
    /** @param {ReturnType<typeof rendered>} made */
    const played = made=>{
        call(made.object, IID_IMEDIA_CONTROL, 'Run');
        return [0, 100, 200, 300, 400].map(at=>{
            const shown = made.tick(10_000 + at);
            return [shown?.bgra?.[0], made.position(), soundMs(shown?.audio ?? []), made.event()];
        });
    };
    const [expected, got] = [played(plain), played(cued)];
    // The picture that stands already is not sent again; all else is as without the pause.
    expected[1][0] = undefined;
    assert.deepEqual(got, expected);
});

test('a first picture still on its way is shown once it comes, unless the film is stopped', ()=>{
    for (const stopped of [false, true])
    {
        const { object, tick, clips } = rendered();
        const { decode } = clips[0];
        clips[0].decode = ()=>/** @type {any} */ ('wait');
        call(object, IID_IMEDIA_CONTROL, 'Pause');
        assert.equal(tick(0), null);
        stopped && call(object, IID_IMEDIA_CONTROL, 'Stop');
        clips[0].decode = decode;
        assert.equal(tick(100)?.bgra?.[0], stopped ? undefined : 1);
    }
});

test('a paused film sent back to its start shows its first picture', ()=>{
    const made = rendered();
    const { object, tick } = made;
    call(object, IID_IMEDIA_CONTROL, 'Run');
    tick(0);
    tick(200);
    call(object, IID_IMEDIA_CONTROL, 'Pause');
    assert.equal(tick(300), null, 'paused in its middle it stands as it is');
    SEEKS.SetPositions(made, 0);
    assert.equal(tick(400)?.bgra?.[0], 1);
    assert.equal(tick(500), null);
});

test('a file that does not open again leaves the film where it was and says so', ()=>{
    const made = rendered();
    const { object, host, tick, clips, position } = made;
    call(object, IID_IMEDIA_CONTROL, 'Run');
    tick(0);
    tick(100);
    /** @type {any} */ (host.video).open = ()=>null;
    assert.equal(SEEKS.SetPositions(made, 0), E_FAIL);
    assert.deepEqual([position(), clips[0].closed], [0.1, false]);
});

test('a film rendered while another was being opened again is not replaced by it', async()=>{
    const made = rendered();
    const { object, host, tick, clips } = made;
    call(object, IID_IMEDIA_CONTROL, 'Run');
    tick(0);
    tick(100);
    const { open } = /** @type {any} */ (host.video);
    /** @type {(clip: any) => void} */
    let arrive = ()=>{};
    /** @type {any} */ (host.video).open = ()=>new Promise(done=>{ arrive = done; });
    const seeking = SEEKS.SetPositions(made, 0);
    /** @type {any} */ (host.video).open = open;
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    const late = fakeClip();
    arrive(late);
    assert.equal(await seeking | 0, S_OK);
    assert.deepEqual([late.closed, clips[1].closed], [true, false]);
});

test('SetPositions gives back the time it was asked for, and refuses a mode there is none of', ()=>{
    const made = rendered();
    const { object, host, tick } = made;
    call(object, IID_IMEDIA_CONTROL, 'Run');
    tick(0);
    tick(100);
    const seek = (/** @type {number[]} */ ...args)=>call(object, IID_IMEDIA_SEEKING,
        'SetPositions', args);
    host.guest.set64(OUT, -5_000_000n);
    assert.equal(seek(OUT, 2 | 8, 0, 0), S_OK);
    assert.equal(host.i64(OUT), 0n, 'relative given back as a time of the film');
    assert.equal(seek(0, 1, 0, 0), E_POINTER);
    assert.equal(seek(OUT, 3, 0, 0), E_INVALIDARG);
    assert.equal(seek(0, 0, 0, 0), S_OK);
});

test('a rate is accepted and said to do nothing', ()=>{
    const { object, host } = rendered();
    assert.equal(call(object, IID_IMEDIA_POSITION, 'put_Rate', [0, 0]), S_OK);
    assert.ok(host.reported.some(line=>line.includes('put_Rate')));
});

test('releasing a running graph stops the film rather than leaving it decoding', ()=>{
    // How a skip is often written: the program drops the graph instead of
    // stopping it. A graph left in the playing set went on being ticked, so its
    // frames went on being presented over whatever the program drew next -- and
    // the file stayed open for the rest of the run.
    const clip = fakeClip({ frameCount: 1000, fps: 10 });
    const { object, host, tick } = createObject(CLSID_FILTER_GRAPH, { clip });
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IMEDIA_CONTROL, 'Run');
    tick(0);
    assert.ok(tick(200), 'running, so it advances');

    assert.equal(object.release(), 0, 'the last reference');
    assert.equal(tick(400), null, 'and nothing is left to drive');
    assert.equal(clip.closed, true, 'nor is the file left open');
});

test('a graph released after the film has finished closes the clip too', ()=>{
    const clip = fakeClip({ frameCount: 2, fps: 10 });
    const { object, host, tick } = createObject(CLSID_FILTER_GRAPH, { clip });
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IMEDIA_CONTROL, 'Run');
    tick(0);
    tick(10000);
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEvent', [OUT, OUT + 4, OUT + 8, 0]), S_OK);
    assert.equal(host.i32(OUT), EC_COMPLETE);

    assert.equal(clip.closed, false, 'a finished film is not a released graph');
    object.release();
    assert.equal(clip.closed, true);
});

test('IFilterMapper takes a filter DLL\'s registration, and an instance gets a GUID of its own',
    ()=>{
        const { object, host } = createObject(CLSID_FILTER_MAPPER);
        const methods = methodsOf(object, IID_IFILTER_MAPPER).slice(3);
        assert.deepEqual(methods.map(entry=>entry.name), ['RegisterFilter',
            'RegisterFilterInstance', 'RegisterPin', 'RegisterPinType', 'UnregisterFilter',
            'UnregisterFilterInstance', 'UnregisterPin', 'EnumMatchingFilters']);
        // A CLSID by value is four dwords: the name and the merit come after it.
        assert.deepEqual(methods.map(entry=>
            argBytesOf(entry, { method: true })), [28, 28, 60, 56, 20, 20, 24, 88]);
        assert.equal(call(object, IID_IFILTER_MAPPER, 'RegisterFilter',
            [1, 2, 3, 4, 0x2000, 0x600000]), S_OK);
        assert.equal(call(object, IID_IFILTER_MAPPER, 'RegisterPin',
            [1, 2, 3, 4, 0x2000, 0, 1, 0, 0, 0, 0, 0, 0, 0x2010]), S_OK);
        assert.equal(call(object, IID_IFILTER_MAPPER, 'RegisterFilterInstance',
            [1, 2, 3, 4, 0x2000, OUT]), S_OK);
        assert.equal(call(object, IID_IFILTER_MAPPER, 'RegisterFilterInstance',
            [1, 2, 3, 4, 0x2000, OUT + 16]), S_OK);
        const first = [0, 4, 8, 12].map(at=>host.i32(OUT + at));
        const second = [0, 4, 8, 12].map(at=>host.i32(OUT + 16 + at));
        assert.notDeepEqual(first, second, 'each instance its own id');
        assert.equal((host.i32(OUT + 4) >>> 28) & 0xf, 4, 'a version 4 GUID');
        assert.equal(call(object, IID_IFILTER_MAPPER, 'RegisterFilterInstance',
            [1, 2, 3, 4, 0x2000, 0]), E_POINTER);
        assert.equal(call(object, IID_IFILTER_MAPPER, 'UnregisterFilter', [1, 2, 3, 4]), S_OK);
    });

test('IBasicVideo places the source inside the frame and the destination anywhere', ()=>{
    const { object, host } = createObject();
    const video = (/** @type {string} */ name, /** @type {number[]} */ args = [])=>
        call(object, IID_IBASIC_VIDEO, name, args);
    const rect = ()=>[0, 4, 8, 12].map(at=>host.i32(OUT + at));

    assert.equal(video('GetSourcePosition', [OUT, OUT + 4, OUT + 8, 0]), E_POINTER);
    assert.equal(video('GetSourcePosition', [OUT, OUT + 4, OUT + 8, OUT + 12]), S_OK);
    assert.deepEqual(rect(), [0, 0, 640, 480], 'the whole frame by default');
    assert.equal(video('IsUsingDefaultSource'), S_OK);
    assert.equal(video('SetSourcePosition', [640, 0, 640, 480]), E_INVALIDARG, 'past the frame');
    assert.equal(video('put_SourceLeft', [-1]), E_INVALIDARG);
    assert.equal(video('SetSourcePosition', [320, 240, 214, 161]), S_OK);
    assert.equal(video('put_SourceLeft', [213]), S_OK);
    video('GetSourcePosition', [OUT, OUT + 4, OUT + 8, OUT + 12]);
    assert.deepEqual(rect(), [213, 240, 214, 161], 'a side put keeps the other three');
    assert.equal(video('IsUsingDefaultSource'), S_FALSE);
    assert.equal(video('SetDefaultSourcePosition'), S_OK);
    assert.equal(video('IsUsingDefaultSource'), S_OK);

    assert.equal(video('SetDestinationPosition', [-10, -10, 2000, 2000]), S_OK,
        'a destination may reach past the window');
    assert.equal(video('put_DestinationWidth', [0]), E_INVALIDARG, 'but has a size');
    video('GetDestinationPosition', [OUT, OUT + 4, OUT + 8, OUT + 12]);
    assert.deepEqual(rect(), [-10, -10, 2000, 2000]);
    assert.equal(video('IsUsingDefaultDestination'), S_FALSE);
});

test('a graph seeks in REFERENCE_TIME alone, and converts a time to itself in it', ()=>{
    const { object, host } = createObject();
    const seeking = (/** @type {string} */ name, /** @type {number[]} */ args = [])=>
        call(object, IID_IMEDIA_SEEKING, name, args);
    assert.equal(seeking('QueryPreferredFormat', [OUT]), S_OK);
    assert.equal(host.i32(OUT) >>> 0, 0x7b785574, 'TIME_FORMAT_MEDIA_TIME');
    assert.equal(seeking('ConvertTimeFormat', [OUT, 0, 0x3456789a, 0x12, 0]), S_OK);
    assert.equal(host.i64(OUT), 0x123456789an);
    assert.equal(seeking('ConvertTimeFormat', [0, 0, 1, 0, 0]), E_POINTER);
});

test('a graph can play borrowed PCM before the next decode without retaining an audio array', ()=>{
    const fake = fakeClip();
    let played = 0;
    const clip = {
        ...fake,
        /** @param {(samples: Int16Array) => void} [consume] */
        readAudio(consume){
            const samples = fake.readAudio();
            if (samples)
            {
                assert.ok(consume);
                samples.fill(17);
                consume(samples);
                samples.fill(0);
            }
            return null;
        },
    };
    const { object, host, tick } = createObject(CLSID_FILTER_GRAPH, { clip });
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    call(object, IID_IMEDIA_CONTROL, 'Run');
    /** @type {import('./clip.js').FilmAudio} */
    const sink = (samples, film, rate, channels)=>{
        assert.ok(film > 0);
        assert.equal(samples[0], 17);
        assert.equal(rate, CLIP_RATE);
        assert.equal(channels, CLIP_CHANNELS);
        played += samples.length;
    };
    const first = tick(1000, null, sink);
    assert.ok(first);
    assert.deepEqual(first.audio, []);
    assert.ok(played > 0);
    const heard = played;
    tick(1000, null, sink);
    assert.equal(played, heard, 'the graph credited what the sink already took');
});

test('the graph attenuates decoded stereo in place and leaves the louder side at volume', ()=>{
    const source = fakeClip({ frameCount: 1 });
    const samples = new Int16Array([20000, -20000]);
    const clip = { ...source, readAudio: ()=>source.readAudio() && samples };
    const { object, host, tick } = createObject(CLSID_FILTER_GRAPH, { clip });
    host.putWide(PATH, MOVIE);
    call(object, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]);
    assert.equal(call(object, IID_IBASIC_AUDIO, 'put_Balance', [2000]), S_OK);
    assert.equal(call(object, IID_IBASIC_AUDIO, 'put_Volume', [-2000]), S_OK);
    call(object, IID_IMEDIA_CONTROL, 'Run');
    assert.equal(tick(1000)?.audio[0], samples);
    assert.deepEqual([...samples], [200, -2000]);
});

test('GetEvent waits for a new notification and leaves no waiting consumer behind', async()=>{
    const { object, host } = createObject();
    const pending = call(object, IID_IMEDIA_EVENT_EX, 'GetEvent', [OUT, OUT + 4, OUT + 8, 1000]);
    const sink = '{56A868A2-0AD4-11CE-B03A-0020AF0BA770}';
    assert.equal(call(object, sink, 'Notify', [2, 0, 0]), 0);
    assert.equal(await pending, 0);
    assert.equal(host.i32(OUT), 2);
    assert.equal(await call(object, IID_IMEDIA_EVENT_EX, 'GetEvent',
        [OUT, OUT + 4, OUT + 8, 1]) >>> 0, 0x80004004);
    assert.equal(call(object, sink, 'Notify', [2, 0, 0]), 0);
    assert.equal(call(object, IID_IMEDIA_EVENT_EX, 'GetEvent', [OUT, OUT + 4, OUT + 8, 0]), 0);
});

testAtWidths('RenderFile keeps window controls for the built-in player', async width=>{
    const host = createHost({ clip: fakeClip(), width });
    const { guest } = host;
    const registry = createComRegistry();
    let next = 0x3000;
    const live = new Set();
    let refuse = false;
    /** @param {number} bytes */
    const allocate = bytes=>{
        if (refuse)
        {
            return 0;
        }
        const at = next;
        next += bytes;
        live.add(at);
        return at;
    };
    const free = (/** @type {number} */ at)=>assert.ok(live.delete(at));
    /** @type {import('./filter.js').Strings} */
    const strings = {
        SysAllocStringLen: { handler: ([from, length])=>{
            const at = allocate(length * 2 + 6);
            guest.set32(at, length * 2);
            guest.copy(at + 4, from, length * 2);
            return at + 4;
        } },
        SysFreeString: { handler: ([at])=>free(at - 4) },
    };
    registerQuartzClasses(registry, { ...host, filters: /** @type {any} */ ({
        guest, allocate, free, strings: ()=>strings, divergence: host.divergence,
    }) });
    const graph = registry.create(CLSID_FILTER_GRAPH);
    assert.ok(graph);
    host.putWide(PATH, MOVIE);
    assert.equal(await call(graph, IID_IGRAPH_BUILDER, 'RenderFile', [PATH, 0]), S_OK);
    const window = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
        call(graph, IID_IVIDEO_WINDOW, name, args);
    host.putWide(PATH, 'First');
    assert.equal(await window('put_Caption', PATH), S_OK);
    host.putWide(PATH, 'Movie');
    assert.equal(await window('put_Caption', PATH), S_OK);
    host.putWide(PATH, 'Reused');
    refuse = true;
    assert.equal(await window('put_Caption', PATH) >>> 0, 0x8007000e);
    refuse = false;
    assert.equal(await window('get_Caption', OUT), S_OK);
    const text = guest.ptr(OUT);
    assert.equal(guest.wstr(text, 32), 'Movie');
    strings.SysFreeString.handler([text]);
    assert.equal(await window('SetWindowForeground', -1), S_OK);
    assert.equal(await window('NotifyOwnerMessage', 42, 3, 0, 0), S_OK);
    assert.equal(await window('HideCursor', -1), S_OK);
    assert.equal(await window('IsCursorHidden', OUT), S_OK);
    assert.equal(host.i32(OUT), -1);
    assert.equal(await window('put_BorderColor', 0x123456), S_OK);
    assert.equal(await window('get_BorderColor', OUT), S_OK);
    assert.equal(host.i32(OUT), 0x123456);
    assert.equal(await window('put_BackgroundPalette', -1), S_OK);
    assert.equal(await window('get_BackgroundPalette', OUT), S_OK);
    assert.equal(host.i32(OUT), -1);
    assert.ok(host.reported.some(item=>item.includes('SetWindowForeground')));
    assert.ok(host.reported.some(item=>item.includes('NotifyOwnerMessage')));
    assert.ok(host.reported.some(item=>item.includes('BorderColor')));
    assert.ok(host.reported.some(item=>item.includes('BackgroundPalette')));
    graph.release();
    assert.equal(live.size, 0);
});
