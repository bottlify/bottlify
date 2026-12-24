/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertFrame, createColorSpaceConverter, layoutOf, rgbType,
    writeConverted } from './colorspace.js';
import { FORMAT_VIDEO_INFO, MEDIATYPE_VIDEO, createFilterBase } from './filter.js';
import { createMemoryAllocator } from './allocator.js';
import { IID_IMEM_ALLOCATOR, IID_IMEM_INPUT_PIN } from './interfaces.js';
import { createPassThru } from './passthru.js';
import { createComObject } from '../ole32/objects.js';
import { mediaTypes } from '../common/media-type.js';
import { guestOver, splitGuestOver, testAtWidths } from '../common/guest.fixture.js';
import { liesIn } from '../../../system/buffer-now.js';

const RGB8 = '{E436EB7A-524F-11CE-9F53-0020AF0BA770}';
const RGB565 = '{E436EB7B-524F-11CE-9F53-0020AF0BA770}';
const RGB555 = '{E436EB7C-524F-11CE-9F53-0020AF0BA770}';
const RGB24 = '{E436EB7D-524F-11CE-9F53-0020AF0BA770}';
const ARGB32 = '{773C9AC0-3274-11D0-B724-00AA006C1A01}';

/**
 * A VIDEOINFOHEADER type over a BITMAPINFOHEADER and what follows it.
 *
 * @param {string} sub @param {number} width @param {number} height @param {number} bits
 * @param {{ compression?: number, extra?: number[] }} [more]
 */
const video = (sub, width, height, bits, more = {})=>{
    const extra = more.extra ?? [];
    const format = new Uint8Array(0x30 + 40 + extra.length * 4);
    const view = new DataView(format.buffer);
    view.setUint32(0x30, 40, true);
    view.setInt32(0x34, width, true);
    view.setInt32(0x38, height, true);
    view.setUint16(0x3c, 1, true);
    view.setUint16(0x3e, bits, true);
    view.setUint32(0x40, more.compression ?? 0, true);
    extra.forEach((word, index)=>view.setUint32(0x58 + index * 4, word, true));
    return { major: MEDIATYPE_VIDEO, sub, fixed: true, temporal: false, sampleSize: 0,
        formatType: FORMAT_VIDEO_INFO, format };
};

test('the subtype names the kind, and the header must agree with it', ()=>{
    assert.equal(layoutOf(video(RGB565, 4, 2, 16))?.kind, '565', 'RGB565 over BI_RGB');
    assert.equal(layoutOf(video(RGB565, 4, 2, 16, { compression: 3,
        extra: [0xf800, 0x7e0, 0x1f] }))?.kind, '565', 'and over BI_BITFIELDS');
    assert.equal(layoutOf(video(RGB555, 4, 2, 16))?.kind, '555');
    assert.equal(layoutOf(video(ARGB32, 4, 2, 32))?.kind, '32', 'ARGB32 is drawn as 32-bit');
    assert.equal(layoutOf(video(RGB24, 4, 2, 32)), null, 'a depth the subtype does not have');
    assert.equal(layoutOf(video(RGB24, 4, 2, 24, { compression: 3 })), null,
        'and 24-bit has no masks');
    const layout = layoutOf(video(RGB24, 3, -2, 24));
    assert.deepEqual([layout?.topDown, layout?.height, layout?.stride], [true, 2, 12],
        'a negative height is top-down; a row is padded to four bytes');
});

test('a frame converts between the kinds, through the palette for 8-bit', ()=>{
    const from = /** @type {any} */ (layoutOf(video(RGB8, 2, 1, 8, { extra: [0x00ff0000, 0x000000ff] })));
    const to = /** @type {any} */ (layoutOf(video(RGB24, 2, 1, 24)));
    assert.deepEqual([...convertFrame(new Uint8Array([1, 0, 0, 0]), from, to).subarray(0, 6)],
        [0xff, 0, 0, 0, 0, 0xff], 'index 1 blue, index 0 red, as B, G, R');
    const wide = /** @type {any} */ (layoutOf(video(RGB565, 1, 1, 16)));
    const white = convertFrame(new Uint8Array([0xff, 0xff, 0, 0]), wide,
        /** @type {any} */ (layoutOf(video(ARGB32, 1, 1, 32))));
    assert.deepEqual([...white], [0xff, 0xff, 0xff, 0], 'five and six bits widen to eight');
    const back = convertFrame(new Uint8Array([0x10, 0x20, 0x30, 0]), to,
        /** @type {any} */ (layoutOf(video(RGB555, 1, 1, 16))));
    assert.equal(back[0] | back[1] << 8, (0x30 >>> 3) << 10 | (0x20 >>> 3) << 5 | 0x10 >>> 3);
});

test('a bottom-up frame into a top-down one is turned over', ()=>{
    const from = /** @type {any} */ (layoutOf(video(RGB24, 1, 2, 24)));
    const to = /** @type {any} */ (layoutOf(video(RGB24, 1, -2, 24)));
    const out = convertFrame(new Uint8Array([1, 2, 3, 0, 4, 5, 6, 0]), from, to);
    assert.deepEqual([...out], [4, 5, 6, 0, 1, 2, 3, 0]);
});

test('an output type keeps the input\'s size and order, and RGB565 carries its masks', ()=>{
    const input = video(RGB24, 5, -3, 24);
    const guest = guestOver(new Uint8Array(0x1000));
    const base = createFilterBase(/** @type {any} */ ({ guest, allocate: ()=>0x400 }));
    const proposal = rgbType(guest, /** @type {any} */ (layoutOf(input)), RGB565, input);
    assert.ok(base.writeMediaType(0x100, proposal));
    const type = base.readMediaType(0x100);
    const layout = layoutOf(type);
    assert.deepEqual([type.sub, layout?.kind, layout?.width, layout?.height, layout?.topDown],
        [RGB565, '565', 5, 3, true]);
    assert.equal(type.format.length, 0x30 + 40 + 12);
    assert.equal(type.sampleSize, 12 * 3, 'rows of ten bytes padded to twelve');
});

test('the colour converter writes into a guest sample across split pixels and inverted rows', ()=>{
    const memory = new Uint8Array(0x60000).fill(0xdd);
    const source = 0xfff;
    const guest = splitGuestOver(memory, 4, [source + 1, source + 2, source + 5, 0x10000]);
    const destination = 0x30004;
    const width = 1031;
    const height = 22;
    const from = /** @type {any} */ (layoutOf(video(RGB24, width, height, 24)));
    const to = /** @type {any} */ (layoutOf(video(ARGB32, width, -height, 32)));
    const bytes = from.stride * height;
    const input = Uint8Array.from({ length: bytes }, (_, i)=>i * 13 + 19);
    const expected = convertFrame(input, from, to);
    let freed = 0;
    const host = { guest, allocate: ()=>0x48000, free: ()=>freed++ };
    memory.set(input, source);
    const put = guest.setBytes;
    let published = 0;
    guest.setBytes = (at, data)=>{
        assert.ok(liesIn(data, guest.run?.memory));
        assert.ok(data.length <= 65536 && data.length % to.stride === 0);
        published += data.length;
        put(at, data);
    };
    assert.equal(writeConverted(host, source, bytes, destination, from, to), 0);
    assert.deepEqual(memory.subarray(destination, destination + expected.length), expected);
    assert.equal(published, expected.length);
    assert.equal(freed, 0, 'disjoint buffers need no temporary guest storage');
    assert.equal(writeConverted(host, source, bytes, source, from, to), 0);
    assert.deepEqual(memory.subarray(source, source + expected.length), expected);
    assert.equal(freed, 1, 'overlap preserves the unread rows and returns the temporary');
    assert.equal(writeConverted({ ...host, allocate: ()=>0 }, source, bytes, source, from, to),
        0x8007000e | 0);
    assert.deepEqual(memory.subarray(source, source + expected.length), expected);
});

test('RGB555 becomes RGB565 at the same address without a temporary', ()=>{
    const memory = new Uint8Array(64).fill(0xdd);
    const guest = guestOver(memory);
    const from = layoutOf(video(RGB555, 3, 1, 16));
    const to = layoutOf(video(RGB565, 3, 1, 16));
    assert.ok(from && to);
    guest.setBytes = ()=>assert.fail('staged sample');
    memory.set([0, 0x7c, 0xe0, 3, 31, 0], 1);
    const host = { guest, allocate: ()=>assert.fail('temporary'), free: ()=>{} };
    assert.equal(writeConverted(host, 1, 6, 1, from, to), 0);
    assert.deepEqual([...memory.subarray(0, 10)], [0xdd, 0, 0xf8, 0xe0, 7, 31, 0, 0, 0, 0xdd]);
});

test('streamed colour transforms match contiguous input for short samples in every RGB layout',
    ()=>{
        const memory = new Uint8Array(0x4000);
        const guest = guestOver(memory);
        const host = { guest, allocate: ()=>0, free: ()=>{} };
        const source = 0xfff;
        const destination = 0x2100;
        const layouts = [video(RGB8, 3, 2, 8, { extra: [0x00ff22cc, 0x0000ff00] }),
            video(RGB555, 3, 2, 16), video(RGB565, 3, 2, 16),
            video(RGB24, 3, 2, 24), video(ARGB32, 3, 2, 32)].map(layoutOf);
        for (const from of layouts)
        {
            assert.ok(from);
            for (const to of layouts.slice(1))
            {
                assert.ok(to);
                for (let length = 0; length <= from.stride * from.height; length++)
                {
                    const bytes = Uint8Array.from({ length }, (_, i)=>i * 73 + 1);
                    memory.set(bytes, source);
                    const expected = convertFrame(bytes, from, to);
                    memory.fill(0xdd, destination, destination + expected.length);
                    assert.equal(writeConverted(host, source, length, destination, from, to), 0);
                    assert.deepEqual(memory.subarray(destination, destination + expected.length),
                        expected);
                }
            }
        }
    });

/** IMediaSample's slots the converter and its sink's allocator are called by. */
const SLOT = { Release: 2, GetPointer: 3, GetSize: 4, GetTime: 5, IsSyncPoint: 7, Receive: 6,
    GetBuffer: 7, GetActualDataLength: 11, SetActualDataLength: 12, GetMediaType: 13,
    IsDiscontinuity: 15, GetMediaTime: 17 };

testAtWidths('a sample given with another type is written in its size, order, place', async width=>{
    // Wine's quartz colorconv.c (test_sink_dynamic_format_change): the sink's allocator hands
    // out samples carrying a type of another size, the picture at the top left of each.
    const guest = guestOver(new Uint8Array(1 << 16), width);
    let next = 0x8000;
    const allocate = (/** @type {number} */ bytes)=>{
        next += bytes + 15 & ~15;
        return next - (bytes + 15 & ~15);
    };
    const [input, output, allocator, peer] = [0x100, 0x200, 0x300, 0x400];
    for (const object of [input, output, allocator, peer])
    {
        guest.setPtr(object, object + 0x10);
        for (let slot = 0; slot < 20 && width * slot < 0xf0; slot++)
        {
            guest.setPtr(object + 0x10 + slot * width, 0x10000 + object * 0x100 + slot);
        }
    }
    const data = { [input]: 0x1000, [output]: 0x2000 };
    /** @type {{ size: number, type: any, asked: number, actual: number, received: number }} */
    const sink = { size: 0, type: null, asked: 0, actual: -1, received: 0 };
    /** @type {ReturnType<typeof video> | null} */
    let change = null;
    const freed = new Set();
    const free = (/** @type {number} */ at)=>freed.add(at);
    let supplied = 0;
    const host = /** @type {any} */ ({ guest, allocate, free, currentThread: ()=>null,
        publish: ()=>1, createInstance: ()=>0,
        callGuest: async(/** @type {number} */ entry, /** @type {number[]} */ args)=>{
            const object = (entry - 0x10000) >>> 8;
            const slot = entry & 0xff;
            if (object === allocator)
            {
                assert.equal(slot, SLOT.GetBuffer);
                guest.setPtr(args[1], output);
                return 0;
            }
            if (object === peer)
            {
                assert.equal(slot, SLOT.Receive);
                sink.received++;
                return 0;
            }
            switch (slot)
            {
                case SLOT.GetPointer:
                    guest.setPtr(args[1], data[object]);
                    return 0;
                case SLOT.GetSize:
                    return sink.size;
                case SLOT.GetActualDataLength:
                    return 2 * 8;
                case SLOT.SetActualDataLength:
                    sink.actual = args[1];
                    return 0;
                case SLOT.GetMediaType:
                    if (object === input)
                    {
                        guest.setPtr(args[1], change ? base.createMediaType(change) : 0);
                        return change ? 0 : 1;
                    }
                    assert.equal(object, output);
                    sink.asked++;
                    guest.setPtr(args[1], 0);
                    if (!sink.type)
                    {
                        return 1;
                    }
                    supplied = allocate(0x60);
                    guest.setPtr(args[1], supplied);
                    mediaTypes(guest, /** @type {any} */ ({ allocate }))
                        .write(guest.ptr(args[1]), sink.type);
                    return 0;
                default:
                    return slot === SLOT.GetTime || slot === SLOT.GetMediaTime ? -1 : 0;
            }
        } });
    const base = createFilterBase(host);
    const [[clsid, define]] = createColorSpaceConverter(base, host, createPassThru(base, host));
    const [from, to] = createComObject(clsid, /** @type {() => any} */ (define)()).state.pins;
    const pixel = (/** @type {number} */ at)=>guest.u32(data[output] + at * 4) & 0xffffff;
    // Two rows of two RGB24 pixels, each its row and column; bottom-up, then top-down.
    for (const height of [2, -2])
    {
        for (let row = 0; row < 2; row++)
        {
            const line = data[input] + (height > 0 ? 1 - row : row) * 8;
            for (let column = 0; column < 2; column++)
            {
                guest.set8(line + column * 3, 0x10 * (row + 1) + column);
            }
        }
        assert.equal(await from.spec.connected(from, video(RGB24, 2, height, 24)), 0);
        assert.equal(await to.spec.connected(to, video(ARGB32, 2, height, 32)), 0);
        Object.assign(to, { peer, memInput: peer, allocator });
        for (const [w, h] of [[3, 4], [3, -4], [1, 1], [1, -1], [2, 2], [2, -2]])
        {
            const cells = w * Math.abs(h);
            Object.assign(sink, { size: cells * 4, type: video(ARGB32, w, h, 32), asked: 0,
                received: 0 });
            guest.fill(data[output], 0xcc, 0x100);
            const what = `${height} into ${w}x${h}`;
            assert.equal(await from.spec.receive(from, input), 0, what);
            assert.deepEqual([sink.asked, sink.received, sink.actual], [1, 1, cells * 4], what);
            for (let row = 0; row < Math.abs(h); row++)
            {
                for (let column = 0; column < w; column++)
                {
                    const at = (h > 0 ? h - 1 - row : row) * w + column;
                    assert.equal(pixel(at), row < 2 && column < 2 ? 0x10 * (row + 1) + column : 0,
                        `${what}: ${row}, ${column}`);
                }
            }
            assert.equal(guest.u32(data[output] + cells * 4), 0xcccccccc, 'and no further');
            // The next sample says nothing of its type: it is still the last one told.
            Object.assign(sink, { type: null });
            assert.equal(await from.spec.receive(from, input), 0, what);
            assert.equal(sink.actual, cells * 4);
        }
        const previous = to.dynamic;
        change = video(RGB24, 2, -height, 24);
        Object.assign(sink, { type: video(ARGB32, 2, -2, 32), size: 16 });
        for (let run = 0; run < 2; run++)
        {
            assert.equal(await from.spec.receive(from, input), 0);
            assert.equal(pixel(0), 0x20, 'a new input orientation lasts beyond its sample');
            change = null;
        }
        assert.ok(freed.has(previous));
        const active = from.dynamic;
        assert.ok(active && !freed.has(active));
        Object.assign(sink, { type: video(RGB8, 2, 2, 8), received: 0 });
        assert.equal(await from.spec.receive(from, input) >>> 0, 0x8004022a, 'a type not made');
        assert.equal(sink.received, 0);
        assert.ok(freed.has(supplied));
        await base.dropConnection(from);
        assert.ok(freed.has(active));
    }
});

test('the RGB subtype supplies a missing depth even for a top-down DIB', ()=>{
    const type = video(RGB24, 5, -2, 0);
    const layout = layoutOf(type);
    assert.ok(layout);
    assert.equal(layout.kind, '24');
    assert.equal(layout.stride, 16);
    assert.equal(layout.topDown, true);
    assert.equal(layoutOf(video(RGB24, 5, 2, 32)), null);
});

test('indexed video reads only the palette entries the format contains', ()=>{
    const type = video(RGB8, 2, 1, 8, { extra: [0xff112233] });
    const from = layoutOf(type);
    const to = layoutOf(video(RGB24, 2, 1, 24));
    assert.ok(from && to);
    new DataView(type.format.buffer).setUint32(0x58, 0xff123456, true);
    const result = convertFrame(new Uint8Array([0, 1, 0, 0]), from, to);
    assert.deepEqual([...result], [0x56, 0x34, 0x12, 0, 0, 0, 0, 0]);
});

testAtWidths('the converter offers six layouts and can produce each of them', async width=>{
    const guest = guestOver(new Uint8Array(0x4000), width);
    const host = /** @type {import('./filter.js').FilterHost} */ ({
        guest, currentThread: ()=>null, allocate: ()=>0x1000, free: ()=>{},
        callGuest: async()=>0, createInstance: ()=>0, publish: ()=>1,
    });
    const base = createFilterBase(host);
    const [[clsid, define]] = createColorSpaceConverter(base, host, createPassThru(base, host));
    const [input, output] = createComObject(clsid, /** @type {() => any} */ (define)()).state.pins;
    const short = video(RGB8, 5, -3, 8, { extra: [0] });
    new DataView(short.format.buffer).setUint32(0x50, 2, true);
    assert.equal(await input.spec.connected(input, short) >>> 0, 0x80040200);
    const type = video(RGB24, 5, -3, 24);
    assert.equal(await input.spec.connected(input, type), 0);
    const offers = await output.spec.types(output);
    assert.equal(offers.length, 6);
    const subtypes = [ARGB32, '{E436EB7E-524F-11CE-9F53-0020AF0BA770}',
        RGB24, RGB565, RGB555, RGB8];
    const sizes = [88, 88, 88, 100, 100, 1112];
    for (const [i, proposal] of offers.entries())
    {
        assert.ok(output.spec.accepts(output, proposal));
        const at = 0x200;
        assert.ok(base.writeMediaType(at, proposal));
        const made = base.readMediaType(at);
        assert.equal(made.sub, subtypes[i]);
        assert.equal(made.format.length, sizes[i]);
        assert.ok(output.spec.accepts(output, made));
        const layout = layoutOf(made);
        assert.ok(layout);
        assert.equal(layout.stride * layout.height, made.sampleSize);
        assert.equal(layout.topDown, true);
        if (made.sub === RGB8)
        {
            const from = layoutOf(type);
            assert.ok(from);
            const rgb = new Uint8Array([0x33, 0x66, 0x99]);
            const indices = convertFrame(rgb, from, layout);
            const restored = convertFrame(indices, layout, from);
            assert.deepEqual(restored.subarray(0, 3), rgb);
        }
    }
});

testAtWidths('the input allocator reserves the output until the input sample returns',
    async width=>{
        const guest = guestOver(new Uint8Array(0x8000), width);
        const [allocator, sample, props, result] = [0x100, 0x200, 0x300, 0x400];
        let fail = true;
        guest.setPtr(allocator, 0x500);
        guest.setPtr(sample, 0x600);
        guest.setPtr(0x500 + width * 7, 7);
        guest.setPtr(0x600 + width * 13, 13);
        guest.setPtr(0x600 + width * 2, 2);
        let next = 0x1000;
        /** @type {Map<number, any>} */
        const objects = new Map();
        /** @type {number[]} */
        const calls = [];
        /** @type {import('./filter.js').FilterHost} */
        const host = {
            guest, currentThread: ()=>null, free: ()=>{},
            allocate: n=>{
                const at = next;
                next += n + 16;
                return at;
            },
            publish: object=>{
                const at = 0x800 + objects.size * 16;
                objects.set(at, object);
                return at;
            },
            createInstance: (clsid, iid)=>host.publish(
                createComObject(clsid, createMemoryAllocator(host)()), iid),
            callGuest: async(slot, args)=>{
                calls.push(slot);
                if (slot === 7)
                {
                    if (fail)
                    {
                        return 0x80004005;
                    }
                    guest.setPtr(args[1], sample);
                }
                return slot === 13 ? 1 : 0;
            },
        };
        const base = createFilterBase(host);
        const [[clsid, define]] = createColorSpaceConverter(base, host, createPassThru(base, host));
        const filter = createComObject(clsid, /** @type {() => any} */ (define)()).state;
        const [input, output] = filter.pins;
        assert.equal(await input.spec.connected(input, video(RGB24, 2, 2, 24)), 0);
        assert.equal(await output.spec.connected(output, video(ARGB32, 2, 2, 32)), 0);
        Object.assign(output, { peer: 1, memInput: 2, allocator });
        const methods = input.object.interfaceFor(IID_IMEM_INPUT_PIN).methods;
        const get = methods.find((/** @type {any} */ m)=>m.name === 'GetAllocator');
        assert.equal(await get.invoke(input.object, [result]), 0);
        const pool = objects.get(guest.ptr(result));
        /** @param {string} name @param {number[]} args */
        const call = (name, ...args)=>pool.interfaceFor(IID_IMEM_ALLOCATOR).methods
            .find((/** @type {any} */ m)=>m.name === name).invoke(pool, args);
        guest.set32(props, 1);
        guest.set32(props + 4, 16);
        guest.set32(props + 8, 1);
        assert.equal(await call('SetProperties', props, props + 16), 0);
        assert.equal(await call('Commit'), 0);
        assert.equal(await call('GetBuffer', result, 0, 0, 0) >>> 0, 0x80004005);
        assert.equal(guest.ptr(result), 0);
        fail = false;
        calls.length = 0;
        assert.equal(await call('GetBuffer', result, 0, 0, 1), 0);
        assert.deepEqual(calls, [7, 13]);
        const inputSample = objects.get(guest.ptr(result));
        await inputSample.lastRelease();
        assert.equal(inputSample.release(), 0);
        assert.deepEqual(calls, [7, 13, 2]);
        assert.equal(await call('Decommit'), 0);
    });

testAtWidths('a negotiated palette keeps exact nearest colours until replaced', width=>{
    const memory = new Uint8Array(2 << 20);
    const guest = guestOver(memory, width);
    let next = 0x10000;
    let limit = memory.length;
    const live = new Set();
    const host = /** @type {any} */ ({ guest,
        allocate: (/** @type {number} */ size)=>{
            if (next + size > limit)
            {
                return 0;
            }
            live.add(next);
            next += size;
            return next - size;
        },
        free: (/** @type {number} */ at)=>assert.ok(live.delete(at)),
    });
    const base = createFilterBase(host);
    const [[clsid, define]] = createColorSpaceConverter(base, host, createPassThru(base, host));
    const filter = createComObject(clsid, /** @type {() => any} */ (define)());
    const [input, output] = filter.state.pins;
    const source = video(RGB24, 256, 16, 24);
    assert.equal(input.spec.connected(input, source), 0);
    const from = layoutOf(source);
    assert.ok(from);
    const bytes = memory.subarray(0x1000, 0x4000);
    let seed = 1;
    for (let i = 0; i < bytes.length; i++)
    {
        seed = Math.imul(seed, 1103515245) + 12345 | 0;
        bytes[i] = seed >>> 16;
    }
    bytes.set([26, 26, 26, 229, 229, 229, 64, 64, 64]);
    const made = output.spec.types(output).at(-1);
    const at = base.createMediaType(made);
    assert.ok(at);
    const cube = base.readMediaType(at);
    base.deleteMediaType(at);
    const connect = (/** @type {any} */ type)=>{
        const reference = layoutOf(type);
        assert.ok(reference);
        const expected = convertFrame(bytes, from, reference);
        assert.equal(output.spec.connected(output, type), 0);
        const layout = filter.state.state2.to;
        assert.equal(writeConverted(host, 0x1000, bytes.length, 0x5000, from, layout), 0);
        assert.deepEqual(memory.subarray(0x5000, 0x6000), expected);
        return layout;
    };
    assert.equal(connect(cube).palette, null, 'the negotiated cube uses its formula');
    assert.equal(live.size, 0);
    const colors = Array.from({ length: 256 }, (_, i)=>Math.imul(i, 2654435761) >>> 8);
    const custom = video(RGB8, 256, 16, 8, { extra: colors });
    const indexed = connect(custom);
    assert.equal(live.size, 1, 'one search table for the connection');
    limit = 0;
    assert.equal(output.spec.connected(output, custom) >>> 0, 0x8007000e);
    assert.equal(filter.state.state2.to, indexed);
    assert.equal(live.size, 1);
    connect(cube);
    assert.equal(live.size, 0, 'a format change releases the old search table');
    limit = memory.length;
    connect(custom);
    output.spec.disconnected(output);
    assert.equal(live.size, 0);
    connect(video(RGB8, 256, 16, 8, { extra: colors.fill(0x808080) }));
    filter.release();
    assert.equal(live.size, 0);
});
