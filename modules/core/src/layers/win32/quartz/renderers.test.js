/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFilterBase, GUID_NULL, FORMAT_WAVE_FORMAT_EX, MEDIATYPE_AUDIO, MEDIATYPE_VIDEO,
    FORMAT_VIDEO_INFO } from './filter.js';
import { CLSID_DSOUND_RENDER, CLSID_NULL_RENDERER, createRenderers } from './renderers.js';
import { createComObject } from '../ole32/objects.js';
import { SOUND_DEVICE_GUID } from '../devices.js';
import { VARIANT } from '../common/variant.js';
import { createComRegistry } from '../ole32/objects.js';
import { registerQuartzClasses } from './graph.js';
import { MEDIASUBTYPE } from './colorspace.js';
import { createPassThru } from './passthru.js';

/** The renderers over one base, its seeking passed through over the same. @param {any} host */
const renderersOver = host=>{
    const base = createFilterBase(host);
    return createRenderers(base, host, createPassThru(base, host));
};
import { BITMAPINFOHEADER as B } from '../gdi32/structs.js';
import { AM_MEDIA_TYPE, VIDEOINFOHEADER } from '../common/media-type.js';
import { CLSID_FILTER_GRAPH, IID_IBASIC_AUDIO, IID_IBASIC_VIDEO, IID_IBASIC_VIDEO2,
    IID_IFILTER_GRAPH, IID_IVIDEO_WINDOW } from './interfaces.js';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';

const IID_IBASE_FILTER = '{56A86895-0AD4-11CE-B03A-0020AF0BA770}';
const IID_IPIN = '{56A86891-0AD4-11CE-B03A-0020AF0BA770}';
const IID_IMEM_INPUT_PIN = '{56A8689D-0AD4-11CE-B03A-0020AF0BA770}';
const PCM = '{00000001-0000-0010-8000-00AA00389B71}';
const RGB24 = '{E436EB7D-524F-11CE-9F53-0020AF0BA770}';

/**
 * A flat memory with the program's objects in it: each a vtable of entries
 * that are functions on this side, which `callGuest` runs.
 * @param {4 | 8} [width]
 */
function machine(width = 4){
    const memory = new Uint8Array(1 << 16);
    const view = new DataView(memory.buffer);
    let next = 0x100;
    /** @type {Map<number, (args: number[]) => number>} */
    const entries = new Map();
    let entry = 0x8000_0000;
    /** @type {any[]} */
    const published = [];
    const allocate = (/** @type {number} */ n)=>{
        const at = next;
        next += n + 15 & ~15;
        return at;
    };
    /** @type {import('./filter.js').FilterHost} */
    const host = {
        guest: guestOver(memory, width),
        allocate,
        free: ()=>{},
        callGuest: async(at, args)=>/** @type {(args: number[]) => number} */ (entries.get(at))(args),
        currentThread: ()=>null,
        publish: (object, iid)=>{
            published.push([object, iid]);
            return published.length;
        },
        createInstance: ()=>0,
    };
    /**
     * One of the program's objects: its methods by slot, IUnknown's included.
     *
     * @param {Record<number, (args: number[]) => number>} slots
     */
    const guestObject = slots=>{
        const self = allocate(width);
        const table = allocate(width * 32);
        host.guest.setPtr(self, table);
        for (let slot = 0; slot < 32; slot++)
        {
            entries.set(++entry, slots[slot] ?? (()=>0));
            host.guest.setPtr(table + slot * width, entry);
        }
        return self;
    };
    /** @param {string} major @param {string} sub @param {string} format */
    const mediaType = (major, sub, format)=>{
        const media = AM_MEDIA_TYPE.at(width);
        const at = allocate(media.SIZE);
        host.guest.setGuid(at + media.majortype, major);
        host.guest.setGuid(at + media.subtype, sub);
        host.guest.setGuid(at + media.formattype, format);
        return at;
    };
    /** @param {any} object @param {string} iid @param {string} name @param {number[]} args */
    const invoke = (object, iid, name, args = [])=>object.interfaceFor(iid).methods
        .find((/** @type {any} */ m)=>m.name === name).invoke(object, args);
    const objectAt = (/** @type {number} */ pointer)=>published[pointer - 1][0];
    return { host, view, guestObject, mediaType, invoke, objectAt, allocate };
}

test('a renderer takes its media type, refuses samples while stopped, and ends with EC_COMPLETE',
    async()=>{
        const m = machine();
        const renderers = renderersOver(m.host);
        const filter = createComObject(CLSID_DSOUND_RENDER,
            /** @type {any} */ (renderers.get(CLSID_DSOUND_RENDER))());
        const out = m.allocate(8);
        await m.invoke(filter, IID_IBASE_FILTER, 'EnumPins', [out]);
        const pins = m.objectAt(m.view.getUint32(out, true));
        await m.invoke(pins, '{56A86892-0AD4-11CE-B03A-0020AF0BA770}', 'Next', [1, out, 0]);
        const pin = m.objectAt(m.view.getUint32(out, true));

        // The program's output pin: it says it is one.
        const upstream = m.guestObject({ 9: ([, at])=>{
            m.view.setUint32(at, 1, true);
            return 0;
        } });
        const video = m.mediaType(MEDIATYPE_VIDEO, RGB24, FORMAT_VIDEO_INFO);
        assert.equal(await m.invoke(pin, IID_IPIN, 'ReceiveConnection', [upstream, video]),
            0x8004022a | 0, 'VFW_E_TYPE_NOT_ACCEPTED: a sound renderer takes no picture');
        const audio = m.mediaType(MEDIATYPE_AUDIO, PCM, FORMAT_WAVE_FORMAT_EX);
        assert.equal(await m.invoke(pin, IID_IPIN, 'ReceiveConnection', [upstream, audio]), 0);
        assert.equal(await m.invoke(pin, IID_IPIN, 'ReceiveConnection', [upstream, audio]),
            0x80040204 | 0, 'VFW_E_ALREADY_CONNECTED');

        const sample = m.guestObject({ 9: ()=>1 });
        assert.equal(await m.invoke(pin, IID_IMEM_INPUT_PIN, 'Receive', [sample]),
            0x80040227 | 0, 'VFW_E_WRONG_STATE: stopped');
        // Connected and paused with no sample yet: still on its way.
        assert.equal(await m.invoke(filter, IID_IBASE_FILTER, 'Pause'), 1, 'S_FALSE');
        assert.equal(await m.invoke(filter, IID_IBASE_FILTER, 'GetState', [0, 0x7000]),
            0x00040237, 'VFW_S_STATE_INTERMEDIATE');
        assert.equal(await m.invoke(filter, IID_IBASE_FILTER, 'GetState', [1, 0x7000]),
            0x00040237);
        assert.equal(filter.state.state2.waiting.length, 0, 'expired GetState was removed');
        const paused = m.invoke(filter, IID_IBASE_FILTER, 'GetState', [0xffffffff, 0x7000]);
        assert.equal(await m.invoke(filter, IID_IBASE_FILTER, 'Run', [0, 0]), 0);
        assert.equal(filter.state.state2.waiting.length, 0);
        assert.equal(await paused, 0);
        assert.equal(await m.invoke(filter, IID_IBASE_FILTER, 'Pause'), 1);
        const waiting = m.invoke(filter, IID_IBASE_FILTER, 'GetState', [0xfffffffe, 0x7000]);
        let returned = false;
        const held = Promise.resolve(m.invoke(pin, IID_IMEM_INPUT_PIN, 'Receive', [sample]))
            .then(answer=>{
                returned = true;
                return answer;
            });
        await new Promise(done=>setImmediate(done));
        assert.equal(returned, false, 'a paused renderer holds its sample');
        assert.equal(await waiting, 0);
        assert.equal(await m.invoke(filter, IID_IBASE_FILTER, 'GetState', [0, 0x7000]), 0,
            'and has reached paused');
        assert.equal(await m.invoke(filter, IID_IBASE_FILTER, 'Run', [0, 0]), 0);
        assert.equal(await held, 0, 'running lets it go');

        /** @type {number[][]} */
        const notified = [];
        const sink = m.guestObject({ 3: ([, code, param])=>{
            notified.push([code, param]);
            return 0;
        } });
        const graph = m.guestObject({ 0: ([, , at])=>{
            m.view.setUint32(at, sink, true);
            return 0;
        } });
        await m.invoke(filter, IID_IBASE_FILTER, 'JoinFilterGraph', [graph, 0]);
        assert.equal(await m.invoke(pin, IID_IPIN, 'EndOfStream'), 0);
        assert.deepEqual(notified, [[1, 0]], 'EC_COMPLETE, S_OK, at once while running');
        assert.equal(await m.invoke(pin, IID_IMEM_INPUT_PIN, 'Receive', [sample]) >>> 0,
            0x8004022c, 'a stream that ended cannot take another sample');
        assert.equal(await m.invoke(filter, IID_IBASE_FILTER, 'Pause'), 0);
        assert.equal(await m.invoke(pin, IID_IPIN, 'BeginFlush'), 0);
        assert.equal(await m.invoke(pin, IID_IPIN, 'EndFlush'), 0);
        assert.equal(await m.invoke(filter, IID_IBASE_FILTER, 'GetState', [0, out]), 0,
            'a completed pause stays complete through a flush');
        assert.equal(await m.invoke(filter, IID_IBASE_FILTER, 'Run', [0, 0]), 0);
        assert.equal(await m.invoke(pin, IID_IMEM_INPUT_PIN, 'Receive', [sample]), 0);
        assert.equal(await m.invoke(filter, IID_IBASE_FILTER, 'Stop'), 0);
        assert.equal(await m.invoke(pin, IID_IPIN, 'Disconnect'), 0);
        for (let run = 0; run < 2; run++)
        {
            assert.equal(await m.invoke(filter, IID_IBASE_FILTER, 'Pause'), 0);
            assert.equal(await m.invoke(filter, IID_IBASE_FILTER, 'Run', [0, 0]), 0);
            assert.equal(notified.length, run + 2, 'an unconnected renderer is already done');
        }
    });

test('the Null Renderer takes any type', async()=>{
    const m = machine();
    const renderers = renderersOver(m.host);
    const filter = createComObject(CLSID_NULL_RENDERER,
        /** @type {any} */ (renderers.get(CLSID_NULL_RENDERER))());
    const out = m.allocate(8);
    const name = m.allocate(8);
    m.view.setUint16(name, 'I'.charCodeAt(0), true);
    m.view.setUint16(name + 2, 'n'.charCodeAt(0), true);
    assert.equal(await m.invoke(filter, IID_IBASE_FILTER, 'FindPin', [name, out]), 0);
    const pin = m.objectAt(m.view.getUint32(out, true));
    const type = m.mediaType('{11111111-0000-0000-0000-000000000000}',
        '{22222222-0000-0000-0000-000000000000}', '{33333333-0000-0000-0000-000000000000}');
    assert.equal(await m.invoke(pin, IID_IPIN, 'QueryAccept', [type]), 0);
});

test('the graph\'s ConnectDirect is the output pin\'s Connect, and Disconnect the pin\'s own',
    async()=>{
        const m = machine();
        /** @type {number[][]} */
        const calls = [];
        const pin = m.guestObject({
            3: ([, into, type])=>{
                calls.push([3, into, type]);
                return 0;
            },
            5: ()=>{
                calls.push([5]);
                return 0;
            },
        });
        const registry = createComRegistry();
        registerQuartzClasses(registry, /** @type {any} */ ({
            guest: m.host.guest, post: ()=>{},
            stream: { ...m.host, notices: { deliver: ()=>{}, drop: ()=>[] },
                objectAt: ()=>null },
        }));
        const graph = /** @type {any} */ (registry.create(CLSID_FILTER_GRAPH));
        assert.equal(await m.invoke(graph, IID_IFILTER_GRAPH, 'ConnectDirect', [pin, 0x1234, 0x40]),
            0);
        assert.equal(await m.invoke(graph, IID_IFILTER_GRAPH, 'Disconnect', [pin]), 0);
        assert.deepEqual(calls, [[3, 0x1234, 0x40], [5]]);
    });

testAtWidths('audio volume and balance have different limits and belong to one renderer', width=>{
    const guest = guestOver(new Uint8Array(1024), width);
    const make = renderersOver({ guest }).get(CLSID_DSOUND_RENDER);
    assert.ok(make);
    const one = createComObject(CLSID_DSOUND_RENDER, make());
    const two = createComObject(CLSID_DSOUND_RENDER, make());
    const out = 128;
    const audio = (/** @type {string} */ name, /** @type {number} */ value, target = one)=>{
        const method = target.interfaceFor(IID_IBASIC_AUDIO)?.methods.find(m=>m.name === name);
        assert.ok(method?.invoke, name);
        return Number(method.invoke(target, [value])) >>> 0;
    };
    assert.equal(audio('get_Volume', 0), 0x80004003);
    assert.equal(audio('put_Volume', -10000), 0);
    assert.equal(audio('put_Volume', -10001), 0x80070057);
    assert.equal(audio('put_Volume', 1), 0x80070057);
    assert.equal(audio('get_Volume', out), 0);
    assert.equal(guest.i32(out), -10000);
    for (const limit of [-10000, 10000])
    {
        assert.equal(audio('put_Balance', limit), 0);
        assert.equal(audio('put_Balance', limit + Math.sign(limit)), 0x80070057);
        assert.equal(audio('get_Balance', out), 0);
        assert.equal(guest.i32(out), limit);
    }
    assert.equal(audio('get_Balance', out, two), 0);
    assert.equal(guest.i32(out), 0);
    assert.equal(audio('get_Volume', out, two), 0);
    assert.equal(guest.i32(out), 0);
});

testAtWidths('the renderer feeds complete PCM frames into the mixer at the selected levels',
    async width=>{
        const guest = guestOver(new Uint8Array(4096), width);
        const pcm = new Uint8Array(8);
        const table = 128;
        const sample = 64;
        guest.setPtr(sample, table);
        guest.setPtr(table + 3 * width, 3);
        guest.setPtr(table + 9 * width, 9);
        guest.setPtr(table + 11 * width, 11);
        let preroll = false;
        let suspended = false;
        let present = true;
        const track = {
            balance: [1, 1], closed: false, at: 0,
            room: ()=>suspended ? 0 : doubles ? 8 : 4,
            /**
             * @param {number} bytes @param {import('../common/guest.js').Guest['snapshot']} produce
             * @param {number} from
             */
            writeMade(bytes, produce, from){
                assert.equal(bytes, doubles ? 8 : 4);
                produce(from, bytes, pcm, this.at);
                this.at += bytes;
            },
            reset(){},
            close(){ this.closed = true; },
        };
        let doubles = false;
        const mixer = { open: (/** @type {any} */ format)=>{
            assert.deepEqual(format, { sampleRate: 44100, channels: 2,
                bitsPerSample: doubles ? 32 : 16, float: doubles });
            return track;
        } };
        let held = false;
        let failure = 0;
        const make = renderersOver({
            guest, currentThread: ()=>null, openOutput: ()=>mixer,
            output: ()=>present ? mixer : null,
            allocate: ()=>{
                held = true;
                return 256;
            },
            free: ()=>{
                held = false;
            },
            callGuest: (/** @type {number} */ slot, /** @type {number[]} */ args)=>{
                if (slot === 9)
                {
                    return preroll ? 0 : 1;
                }
                if (slot === 11)
                {
                    return doubles ? 16 : 8;
                }
                assert.equal(slot, 3);
                guest.setPtr(args[1], 1024);
                return failure;
            },
        }).get(CLSID_DSOUND_RENDER);
        assert.ok(make);
        const object = createComObject(CLSID_DSOUND_RENDER, make());
        const pin = object.state.pins[0];
        const format = new Uint8Array(18);
        const header = new DataView(format.buffer);
        header.setUint16(0, 1, true);
        header.setUint16(2, 2, true);
        header.setUint32(4, 44100, true);
        header.setUint16(12, 4, true);
        header.setUint16(14, 16, true);
        pin.type = { major: MEDIATYPE_AUDIO, sub: PCM, formatType: FORMAT_WAVE_FORMAT_EX, format };
        object.state.state = 2;
        guest.set32(1024, 0x04030201);
        guest.set32(1028, 0x08070605);
        const face = object.interfaceFor(IID_IBASIC_AUDIO);
        const put = face?.methods.find(m=>m.name === 'put_Balance');
        assert.ok(put?.invoke);
        assert.equal(put.invoke(object, [-10000]), 0);
        assert.equal(await pin.spec.receive(pin, sample), 0);
        assert.equal(held, false);
        assert.deepEqual(track.balance, [1, 0]);
        assert.deepEqual([...pcm], [1, 2, 3, 4, 5, 6, 7, 8]);
        track.at = 0;
        suspended = true;
        const pending = pin.spec.receive(pin, sample);
        await new Promise(done=>setTimeout(done, 3000));
        assert.equal(track.at, 0);
        suspended = false;
        assert.equal(await pending, 0, 'a context can wait for a gesture for three seconds');
        assert.equal(track.at, 8);
        assert.deepEqual([...pcm], [1, 2, 3, 4, 5, 6, 7, 8]);
        suspended = true;
        const interrupted = pin.spec.receive(pin, sample);
        await new Promise(done=>setImmediate(done));
        assert.equal(object.state.state2.held.length, 1);
        pin.spec.flush(pin, true);
        assert.equal(await interrupted, 0);
        pin.spec.flush(pin, false);
        assert.equal(track.at, 8);
        suspended = false;
        assert.equal(put.invoke(object, [10000]), 0);
        assert.deepEqual(track.balance, [0, 1]);
        preroll = true;
        object.state.state = 1;
        const skipped = pin.spec.receive(pin, sample);
        await new Promise(done=>setImmediate(done));
        assert.equal(object.state.state2.held.length, 0, 'preroll never waits for Run');
        assert.equal(await skipped, 0);
        assert.equal(track.at, 8);
        object.state.state = 2;
        assert.equal(await pin.spec.receive(pin, sample), 0);
        assert.equal(track.at, 8, 'preroll never reaches the loudspeaker');
        preroll = false;
        failure = 0x80004005;
        assert.equal(await pin.spec.receive(pin, sample), failure);
        assert.equal(held, false);
        assert.equal(track.at, 8);
        await pin.spec.disconnected(pin);
        assert.equal(track.closed, true);

        const offered = pin.spec.types(pin);
        assert.equal(offered.length, 1);
        assert.equal(offered[0].major, MEDIATYPE_AUDIO);
        assert.equal(offered[0].sub, GUID_NULL);
        assert.equal(offered[0].formatType, GUID_NULL);
        assert.equal(pin.spec.accepts(pin, offered[0]), false);
        pin.type.sub = GUID_NULL;
        assert.equal(pin.spec.accepts(pin, pin.type), true);
        header.setUint16(0, 7, true);
        assert.equal(pin.spec.accepts(pin, pin.type), false, 'compressed stream');
        header.setUint16(0, 3, true);
        header.setUint16(12, 16, true);
        header.setUint16(14, 64, true);
        assert.equal(pin.spec.accepts(pin, pin.type), true);
        doubles = true;
        failure = track.at = 0;
        guest.setF64(1024, -0.5);
        guest.setF64(1032, 0.25);
        assert.equal(await pin.spec.receive(pin, sample), 0);
        assert.deepEqual([...new Float32Array(pcm.buffer)], [-0.5, 0.25]);
        suspended = true;
        const lost = pin.spec.receive(pin, sample);
        await new Promise(done=>setImmediate(done));
        present = false;
        assert.equal(await lost, 0x80040256, 'the output has gone away');
        await pin.spec.disconnected(pin);
    });

testAtWidths('the renderer takes a playback device from a property bag and clears the BSTR',
    async width=>{
        const guest = guestOver(new Uint8Array(4096), width);
        const layout = VARIANT.at(width);
        let cleared = 0;
        let freed = 0;
        let answer = 0;
        let id = SOUND_DEVICE_GUID;
        const bag = 128;
        const table = 256;
        const text = 1024;
        guest.setPtr(bag, table);
        guest.setPtr(table + 3 * width, 42);
        const make = renderersOver({
            guest, allocate: ()=>512, currentThread: ()=>null,
            free: (/** @type {number} */ at)=>{
                assert.equal(at, 512);
                freed++;
            },
            clearVariant: (/** @type {number} */ at)=>{
                assert.equal(guest.ptr(at + layout.value), text);
                cleared++;
            },
            callGuest: (/** @type {number} */ entry, /** @type {number[]} */ args)=>{
                assert.equal(entry, 42);
                assert.equal(guest.wstr(args[1]), 'DSGuid');
                assert.equal(guest.u16(args[2] + layout.vt), 8);
                assert.equal(args[3], 70);
                guest.writeWide(text, id);
                guest.setPtr(args[2] + layout.value, text);
                return answer;
            },
        }).get(CLSID_DSOUND_RENDER);
        assert.ok(make);
        const object = createComObject(CLSID_DSOUND_RENDER, make());
        const face = object.interfaceFor('{37D84F60-42CB-11CE-8135-00AA004BB851}');
        const load = face?.methods.find(m=>m.name === 'Load');
        assert.ok(load?.invoke);
        assert.equal(await load.invoke(object, [bag, 70]), 0);
        id = '{DEF00001-9C6D-47ED-AAF1-4DDA8F2B5C03}';
        assert.equal(await load.invoke(object, [bag, 70]) >>> 0, 0x80040256);
        answer = 0x80070057;
        assert.equal(await load.invoke(object, [bag, 70]) >>> 0, answer);
        assert.equal(cleared, 3);
        assert.equal(freed, 3);
    });

test('flushing the frame held by a paused video renderer leaves it waiting for another', async()=>{
    const m = machine();
    const clsid = '{70E102B0-5556-11CE-97C0-00AA0055595A}';
    const make = renderersOver(m.host).get(clsid);
    assert.ok(make);
    const video = createComObject(clsid, make());
    const input = video.state.pins[0];
    input.peer = 1;
    const out = m.allocate(4);
    assert.equal(await m.invoke(video, IID_IBASE_FILTER, 'Pause'), 1);
    const held = m.invoke(input.object, IID_IMEM_INPUT_PIN, 'Receive', [m.guestObject({})]);
    await new Promise(done=>setImmediate(done));
    assert.equal(await m.invoke(video, IID_IBASE_FILTER, 'GetState', [0, out]), 0);
    assert.equal(await m.invoke(input.object, IID_IPIN, 'BeginFlush'), 0);
    assert.equal(await held, 0);
    assert.equal(await m.invoke(input.object, IID_IPIN, 'EndFlush'), 0);
    assert.equal(await m.invoke(video, IID_IBASE_FILTER, 'GetState', [0, out]), 0x40237);
});

testAtWidths('Run wakes held audio on the thread that delivered each sample', async width=>{
    const guest = guestOver(new Uint8Array(4096), width);
    let current = 'first';
    /** @type {string[]} */
    const calls = [];
    const make = renderersOver({
        guest, currentThread: ()=>current,
        /** @param {number} slot @param {number[]} args @param {string} thread */
        callGuest(slot, args, thread){
            calls.push([slot, args[0], thread].join(' '));
            return slot === 9 ? 1 : 0;
        },
    }).get(CLSID_DSOUND_RENDER);
    assert.ok(make);
    const object = createComObject(CLSID_DSOUND_RENDER, make());
    const input = object.state.pins[0];
    /** @param {string} name */
    const method = name=>input.object.interfaceFor(IID_IMEM_INPUT_PIN).methods
        .find((/** @type {any} */ item)=>item.name === name);
    const run = object.interfaceFor(IID_IBASE_FILTER)?.methods.find(m=>m.name === 'Run');
    assert.ok(run?.invoke);
    guest.setPtr(64, 256);
    guest.setPtr(80, 256);
    guest.setPtr(96, 256);
    guest.setPtr(128, 80);
    guest.setPtr(128 + width, 96);
    guest.setPtr(256 + 9 * width, 9);
    guest.setPtr(256 + 11 * width, 11);
    object.state.state = 1;
    const first = method('Receive').invoke(input.object, [64]);
    await new Promise(done=>setImmediate(done));
    assert.equal(object.state.state2.held.length, 1);
    current = 'second';
    const second = method('ReceiveMultiple').invoke(input.object, [128, 2, 160]);
    current = 'graph';
    assert.equal(await run.invoke(object, [0, 0]), 0);
    assert.deepEqual(await Promise.all([first, second]), [0, 0]);
    assert.equal(guest.u32(160), 2);
    assert.deepEqual(calls, ['9 64 first', '11 64 first', '9 80 second', '11 80 second',
        '9 96 second', '11 96 second']);
    object.release();
});

testAtWidths('IBasicVideo reads the paused sample and the connected bitmap', async width=>{
    const m = machine(width);
    const { guest } = m.host;
    const clsid = '{70E102B0-5556-11CE-97C0-00AA0055595A}';
    const make = renderersOver(m.host).get(clsid);
    assert.ok(make);
    const video = createComObject(clsid, make());
    const input = video.state.pins[0];
    const out = m.allocate(16);
    const frame = m.allocate(24);
    const image = m.allocate(64);
    // The DIB header still describes the bytes when the subtype disagrees.
    const type = m.mediaType(MEDIATYPE_VIDEO, '{E436EB7E-524F-11CE-9F53-0020AF0BA770}',
        FORMAT_VIDEO_INFO);
    const header = m.allocate(VIDEOINFOHEADER.SIZE);
    const bitmap = header + VIDEOINFOHEADER.bmiHeader;
    guest.set32(bitmap + B.biSize, B.SIZE);
    guest.set32(bitmap + B.biWidth, 4);
    guest.set32(bitmap + B.biHeight, -2);
    guest.set16(bitmap + B.biPlanes, 1);
    guest.set16(bitmap + B.biBitCount, 24);
    guest.set32(bitmap + B.biSizeImage, 24);
    guest.set64(header + VIDEOINFOHEADER.AvgTimePerFrame, 400000n);
    const media = AM_MEDIA_TYPE.at(width);
    guest.setPtr(type + media.pbFormat, header);
    guest.set32(type + media.cbFormat, VIDEOINFOHEADER.SIZE);
    const upstream = m.guestObject({ 9: ([, at])=>{ guest.set32(at, 1); return 0; } });
    const sample = m.guestObject({
        3: ([, at])=>{ guest.setPtr(at, frame); return 0; },
        11: ()=>24,
    });
    const current = (into = image)=>m.invoke(video, IID_IBASIC_VIDEO, 'GetCurrentImage',
        [out, into]);
    assert.ok(video.interfaceFor(IID_IBASIC_VIDEO));
    assert.ok(video.interfaceFor(IID_IBASIC_VIDEO2));
    assert.equal(await current(0) >>> 0, 0x80040209);
    assert.equal(await m.invoke(input.object, IID_IPIN, 'ReceiveConnection', [upstream, type]), 0);
    assert.equal(await m.invoke(video, IID_IBASIC_VIDEO2, 'GetVideoSize', [out, out + 4]), 0);
    assert.equal(guest.u32(out), 4);
    assert.equal(guest.u32(out + 4), 2);
    assert.equal(await m.invoke(video, IID_IBASIC_VIDEO, 'get_AvgTimePerFrame', [out]), 0);
    assert.equal(m.view.getFloat64(out, true), 0.04);
    assert.equal(await current(0), 0);
    assert.equal(guest.u32(out), 64);
    assert.equal(await current() >>> 0, 0x80040225);
    await m.invoke(video, IID_IBASE_FILTER, 'Pause');
    assert.equal(await current() >>> 0, 0x8000ffff);
    const held = m.invoke(input.object, IID_IMEM_INPUT_PIN, 'Receive', [sample]);
    await new Promise(done=>setImmediate(done));
    guest.set32(out, 63);
    assert.equal(await current() >>> 0, 0x8007000e);
    assert.equal(guest.u32(out), 63);
    assert.equal(guest.u32(image), 0);
    guest.set32(out, 64);
    guest.set32(frame + 20, 0x12345678);
    assert.equal(await current(), 0);
    assert.equal(guest.u32(image), B.SIZE);
    assert.equal(guest.i32(image + B.biHeight), -2);
    assert.equal(guest.u32(image + B.SIZE + 20), 0x12345678);
    await m.invoke(input.object, IID_IPIN, 'BeginFlush');
    assert.equal(await held, 0);
    assert.equal(await current() >>> 0, 0x8000ffff);
});

testAtWidths('the renderer sizes a planar I420 frame with both chroma planes', async width=>{
    const m = machine(width);
    const { guest } = m.host;
    const clsid = '{70E102B0-5556-11CE-97C0-00AA0055595A}';
    const make = renderersOver(m.host).get(clsid);
    assert.ok(make);
    const video = createComObject(clsid, make());
    const input = video.state.pins[0];
    const out = m.allocate(4);
    const type = m.mediaType(MEDIATYPE_VIDEO, '{30323449-0000-0010-8000-00AA00389B71}',
        FORMAT_VIDEO_INFO);
    const header = m.allocate(VIDEOINFOHEADER.SIZE);
    const bitmap = header + VIDEOINFOHEADER.bmiHeader;
    guest.set32(bitmap + B.biSize, B.SIZE);
    guest.set32(bitmap + B.biWidth, 32);
    guest.set32(bitmap + B.biHeight, 24);
    guest.set16(bitmap + B.biPlanes, 1);
    guest.set16(bitmap + B.biBitCount, 12);
    guest.set32(bitmap + B.biCompression, 0x30323449);
    const media = AM_MEDIA_TYPE.at(width);
    guest.setPtr(type + media.pbFormat, header);
    guest.set32(type + media.cbFormat, VIDEOINFOHEADER.SIZE);
    const upstream = m.guestObject({ 9: ([, at])=>{ guest.set32(at, 1); return 0; } });
    assert.equal(await m.invoke(input.object, IID_IPIN, 'ReceiveConnection', [upstream, type]), 0);
    assert.equal(await m.invoke(video, IID_IBASIC_VIDEO, 'GetCurrentImage', [out, 0]), 0);
    assert.equal(guest.u32(out), B.SIZE + 32 * 24 + 2 * 16 * 12);
    const rects = m.allocate(32);
    assert.equal(await m.invoke(video, IID_IBASIC_VIDEO, 'SetDestinationPosition',
        [-1, 2, 64, 48]), 0);
    assert.equal(await m.invoke(input.object, '{56A868A1-0AD4-11CE-B03A-0020AF0BA770}',
        'GetVideoPosition', [rects, rects + 16]), 0);
    assert.deepEqual(Array.from({ length: 8 }, (_, i)=>guest.i32(rects + i * 4)),
        [0, 0, 32, 24, -1, 2, 63, 50]);
});

testAtWidths('the overlay window belongs to the pin and closing it aborts playback', async width=>{
    const m = machine(width);
    const { guest } = m.host;
    const clsid = '{70E102B0-5556-11CE-97C0-00AA0055595A}';
    const overlay = '{56A868A1-0AD4-11CE-B03A-0020AF0BA770}';
    const hwnd = width === 8 ? 0x100008010 : 0x8010;
    let made = 0;
    let closed = 0;
    let hidden = 0;
    /** @type {any} */
    let proc;
    /** @type {import('./filter.js').Windows} */
    const windows = {
        register: definition=>{ proc = definition.procedure; },
        controls: {
            popup: ()=>{
                made++;
                return hwnd;
            },
            show: (handle, command)=>{
                assert.equal(handle, hwnd);
                if (command === 0)
                {
                    hidden++;
                }
                return 1;
            },
            destroy: handle=>{
                assert.equal(handle, hwnd);
                closed++;
                return 1;
            },
            defWindowProc: ()=>0,
        },
    };
    const make = renderersOver({ ...m.host, windows: ()=>windows }).get(clsid);
    assert.ok(make);
    const video = createComObject(clsid, make());
    const input = video.state.pins[0];
    const out = m.allocate(width);
    const window = ()=>m.invoke(input.object, overlay, 'GetWindowHandle', [out]);
    assert.ok(input.object.interfaceFor(overlay));
    assert.equal(await m.invoke(input.object, overlay, 'GetWindowHandle', [0]) >>> 0, 0x80004003);
    assert.deepEqual(await Promise.all([window(), window()]), [0, 0]);
    assert.equal(guest.ptr(out), hwnd);
    assert.equal(await window(), 0);
    assert.equal(made, 1);
    /** @type {number[]} */
    const events = [];
    const sink = m.guestObject({ 3: ([, code])=>{ events.push(code); return 0; } });
    const graph = m.guestObject({ 0: ([, , at])=>{ guest.setPtr(at, sink); return 0; } });
    await m.invoke(video, IID_IBASE_FILTER, 'JoinFilterGraph', [graph, 0]);
    input.peer = 1;
    await m.invoke(video, IID_IBASE_FILTER, 'Pause');
    await proc({ hwnd }, { message: 0x10 });
    assert.deepEqual(events, [2]);
    assert.equal(hidden, 1);
    assert.equal(closed, 0);
    assert.equal(await m.invoke(input.object, IID_IMEM_INPUT_PIN, 'Receive', [1]) >>> 0,
        0x8000ffff);
    assert.equal(await m.invoke(video, IID_IBASE_FILTER, 'Stop'), 0);
    input.peer = 0;
    video.release();
    assert.equal(closed, 1);
});

testAtWidths('IVideoWindow moves and shows the same window that IOverlay lends', async width=>{
    const m = machine(width);
    const { guest } = m.host;
    const clsid = '{70E102B0-5556-11CE-97C0-00AA0055595A}';
    const hwnd = 0x8102;
    const record = { x: 0, y: 0, width: 0, height: 0, style: 0, title: 'Film' };
    /** @type {any} */
    let proc;
    /** @type {import('./filter.js').Windows} */
    const windows = {
        register: definition=>{ proc = definition.procedure; },
        controls: {
            popup: ()=>hwnd,
            live: handle=>handle === hwnd ? record : null,
            show: (handle, command)=>{
                assert.equal(handle, hwnd);
                record.style = command !== 0 ? 0x10000000 : 0;
                return 0;
            },
            move: (handle, x, y, w, h)=>{
                assert.equal(handle, hwnd);
                Object.assign(record, { x, y, width: w, height: h });
                return 1;
            },
            defWindowProc: ()=>0,
        },
    };
    /** @type {import('./filter.js').Strings} */
    const strings = {
        SysAllocStringLen: { handler: ([, length])=>m.allocate((length + 1) * 2) },
        SysFreeString: { handler: ()=>{} },
    };
    const make = renderersOver({ ...m.host, windows: ()=>windows, strings: ()=>strings })
        .get(clsid);
    assert.ok(make);
    const video = createComObject(clsid, make());
    const input = video.state.pins[0];
    const out = m.allocate(16);
    const call = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
        m.invoke(video, IID_IVIDEO_WINDOW, name, args);
    assert.ok(video.interfaceFor(IID_IVIDEO_WINDOW));
    assert.equal(await call('get_Visible', 0) >>> 0, 0x80004003);
    assert.equal(await call('put_Visible', -1) >>> 0, 0x80040209);
    const type = m.mediaType(MEDIATYPE_VIDEO, RGB24, FORMAT_VIDEO_INFO);
    const header = m.allocate(VIDEOINFOHEADER.SIZE);
    const bitmap = header + VIDEOINFOHEADER.bmiHeader;
    guest.set32(bitmap + B.biSize, B.SIZE);
    guest.set32(bitmap + B.biWidth, 32);
    guest.set32(bitmap + B.biHeight, 24);
    guest.set16(bitmap + B.biPlanes, 1);
    guest.set16(bitmap + B.biBitCount, 24);
    const media = AM_MEDIA_TYPE.at(width);
    guest.setPtr(type + media.pbFormat, header);
    guest.set32(type + media.cbFormat, VIDEOINFOHEADER.SIZE);
    const upstream = m.guestObject({ 9: ([, at])=>{ guest.set32(at, 1); return 0; } });
    assert.equal(await m.invoke(input.object, IID_IPIN, 'ReceiveConnection', [upstream, type]), 0);
    assert.equal(await call('GetMinIdealImageSize', out, out + 4), 0);
    assert.deepEqual([guest.i32(out), guest.i32(out + 4)], [32, 24]);
    assert.equal(await call('SetWindowPosition', -3, 5, 65, 48), 0);
    assert.deepEqual([record.x, record.y, record.width, record.height], [-3, 5, 65, 48]);
    const size = ()=>m.invoke(video, IID_IBASIC_VIDEO, 'get_DestinationWidth', [out]);
    await proc({ hwnd }, { message: 5, wParam: 0, lParam: 31 << 16 | 57 });
    assert.equal(await size(), 0);
    assert.equal(guest.u32(out), 57);
    await m.invoke(video, IID_IBASIC_VIDEO, 'SetDestinationPosition', [0, 0, 57, 31]);
    await proc({ hwnd }, { message: 5, wParam: 0, lParam: 35 << 16 | 62 });
    assert.equal(await size(), 0);
    assert.equal(guest.u32(out), 57);
    await m.invoke(video, IID_IBASIC_VIDEO, 'SetDefaultDestinationPosition');
    assert.equal(await size(), 0);
    assert.equal(guest.u32(out), 62);
    assert.equal(await call('get_Caption', out), 0);
    assert.equal(guest.wstr(guest.ptr(out)), 'Film');
    assert.equal(await call('put_AutoShow', 0), 0);
    await m.invoke(video, IID_IBASE_FILTER, 'Pause');
    assert.equal(record.style, 0);
    assert.equal(await call('put_Visible', -1), 0);
    assert.equal(record.style, 0x10000000);
    assert.equal(await call('get_Visible', out), 0);
    assert.equal(guest.i32(out), -1);
    assert.equal(await call('put_Visible', 0), 0);
    assert.equal(record.style, 0);
    assert.equal(await call('put_AutoShow', -1), 0);
    await m.invoke(video, IID_IBASE_FILTER, 'Run', [0, 0]);
    assert.equal(record.style, 0x10000000);
    video.release();
});

testAtWidths('the video properties follow the connection, palette and client area', async width=>{
    const m = machine(width);
    const { guest } = m.host;
    const clsid = '{70E102B0-5556-11CE-97C0-00AA0055595A}';
    const make = renderersOver(m.host).get(clsid);
    assert.ok(make);
    const renderer = createComObject(clsid, make());
    const input = renderer.state.pins[0];
    const out = m.allocate(16);
    const query = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
        m.invoke(renderer, IID_IBASIC_VIDEO, name, args);
    assert.equal(await query('get_VideoWidth', 0) >>> 0, 0x80004003);
    assert.equal(await query('get_VideoWidth', out) >>> 0, 0x80040209);
    assert.equal(await query('GetVideoSize', out, out + 4) >>> 0, 0x80040209);
    assert.equal(await query('GetVideoPaletteEntries', 0, 2, 0, out) >>> 0, 0x80004003);
    assert.equal(await query('GetVideoPaletteEntries', 0, 2, out, 0) >>> 0, 0x80040209);
    const type = m.mediaType(MEDIATYPE_VIDEO, MEDIASUBTYPE.RGB8, FORMAT_VIDEO_INFO);
    const length = VIDEOINFOHEADER.SIZE + 8;
    const header = m.allocate(length);
    const bitmap = header + VIDEOINFOHEADER.bmiHeader;
    guest.set32(bitmap + B.biSize, B.SIZE);
    guest.set32(bitmap + B.biWidth, 32);
    guest.set32(bitmap + B.biHeight, 24);
    guest.set16(bitmap + B.biPlanes, 1);
    guest.set16(bitmap + B.biBitCount, 8);
    guest.set32(bitmap + B.biClrUsed, 2);
    guest.set32(bitmap + B.SIZE + 4, 0x123456);
    const media = AM_MEDIA_TYPE.at(width);
    guest.setPtr(type + media.pbFormat, header);
    guest.set32(type + media.cbFormat, length);
    const upstream = m.guestObject({ 9: ([, at])=>{ guest.set32(at, 1); return 0; } });
    assert.equal(await m.invoke(input.object, IID_IPIN, 'ReceiveConnection', [upstream, type]), 0);
    assert.equal(await query('GetVideoPaletteEntries', 0, 2, out, 0), 0);
    assert.equal(guest.u32(out), 2);
    assert.equal(await query('GetVideoPaletteEntries', 1, 2, out, out + 4), 0);
    assert.equal(guest.u32(out), 1);
    assert.equal(guest.u32(out + 4), 0x563412);
    assert.equal(await query('SetDestinationPosition', 0, 0, 32, 24), 0);
    assert.equal(await query('IsUsingDefaultDestination'), 1);
    assert.equal(await query('SetDefaultDestinationPosition'), 0);
    assert.equal(await query('IsUsingDefaultDestination'), 0);
    assert.equal(await m.invoke(input.object, IID_IPIN, 'Disconnect'), 0);
    assert.equal(await query('get_BitRate', out) >>> 0, 0x80040209);
    renderer.release();
});

testAtWidths('a video renderer waits for a new frame at each pause and decommits on stop',
    async width=>{
        const m = machine(width);
        const clsid = '{70E102B0-5556-11CE-97C0-00AA0055595A}';
        const make = renderersOver(m.host).get(clsid);
        assert.ok(make);
        const video = createComObject(clsid, make());
        const input = video.state.pins[0];
        const pin = input.object;
        const state = m.allocate(4);
        const call = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
            m.invoke(video, IID_IBASE_FILTER, name, args);
        const sample = m.guestObject({});
        const receive = ()=>m.invoke(pin, IID_IMEM_INPUT_PIN, 'Receive', [sample]);
        input.peer = m.guestObject({});
        let commits = 0;
        const allocator = m.guestObject({
            5: ()=>{ commits++; return 0; },
            6: ()=>{ commits--; return 0; },
        });
        await m.invoke(pin, IID_IMEM_INPUT_PIN, 'NotifyAllocator', [allocator, 0]);
        assert.equal(await receive() >>> 0, 0x80004005);
        assert.equal(await call('Pause'), 1);
        assert.equal(commits, 1);
        const held = receive();
        assert.equal(await call('GetState', 100, state), 0);
        assert.equal(await call('Run', 0, 0), 0);
        assert.equal(await held, 0);
        assert.equal(await call('Pause'), 1);
        assert.equal(await call('GetState', 0, state), 0x40237);
        assert.equal(await call('Run', 0, 0), 0);
        assert.equal(await call('GetState', 0, state), 0x40237);
        assert.equal(await receive(), 0);
        assert.equal(await call('GetState', 0, state), 0);
        assert.equal(await m.invoke(pin, IID_IPIN, 'BeginFlush'), 0);
        assert.equal(await receive() >>> 0, 0x80004005);
        assert.equal(await m.invoke(pin, IID_IPIN, 'EndFlush'), 0);
        assert.equal(await m.invoke(pin, IID_IPIN, 'EndOfStream'), 0);
        assert.equal(await receive() >>> 0, 0x8000ffff);
        assert.equal(await call('Stop'), 0);
        assert.equal(commits, 0);
        video.release();
    });

testAtWidths('a renderer completes at the end of its last timed sample and cancels on flush',
    async width=>{
        const m = machine(width);
        const { guest } = m.host;
        const base = createFilterBase(m.host);
        let due = 0;
        /** @type {() => void} */
        let fire = ()=>assert.fail('expected a timer');
        /** @type {import('./clock.js').ClockHost} */
        const clock = {
            guest, now: ()=>100, setEvent: ()=>{}, releaseSemaphore: ()=>{},
            at: (when, period, fired)=>{
                due = when;
                assert.equal(period, 0);
                fire = fired;
                return { cancel: ()=>{ due = 0; } };
            },
        };
        const make = createRenderers(base, m.host, createPassThru(base, m.host), clock)
            .get(CLSID_DSOUND_RENDER);
        assert.ok(make);
        const renderer = createComObject(CLSID_DSOUND_RENDER, make());
        const input = renderer.state.pins[0];
        input.peer = m.guestObject({});
        const pin = input.object;
        const time = m.guestObject({ 3: ([, at])=>{ guest.set64(at, 1000000); return 0; } });
        const sample = m.guestObject({
            5: ([, start, end])=>{
                guest.set64(start, 0);
                guest.set64(end, 5000000);
                return 0;
            },
            9: ()=>1,
        });
        let complete = 0;
        const sink = m.guestObject({ 3: ([, code])=>{ complete += code; return 0; } });
        const graph = m.guestObject({ 0: ([, , at])=>{ guest.setPtr(at, sink); return 0; } });
        const call = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
            m.invoke(renderer, IID_IBASE_FILTER, name, args);
        await call('JoinFilterGraph', graph, 0);
        await call('SetSyncSource', time);
        assert.equal(await call('Run', 1500000, 0), 0);
        const finish = async()=>{
            assert.equal(await m.invoke(pin, IID_IMEM_INPUT_PIN, 'Receive', [sample]), 0);
            assert.equal(await m.invoke(pin, IID_IPIN, 'EndOfStream'), 0);
            assert.equal(complete, 0);
            assert.equal(due, 650);
        };
        await finish();
        const obsolete = fire;
        assert.equal(await m.invoke(pin, IID_IPIN, 'BeginFlush'), 0);
        assert.equal(due, 0);
        assert.equal(await m.invoke(pin, IID_IPIN, 'EndFlush'), 0);
        await finish();
        obsolete();
        await new Promise(done=>setImmediate(done));
        assert.equal(complete, 0);
        fire();
        await new Promise(done=>setImmediate(done));
        assert.equal(complete, 1);
        await call('Stop');
        renderer.release();
    });
