/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTransforms, rgbHeader, videoInfo } from './transforms.js';
import { FORMAT_VIDEO_INFO, MEDIATYPE_VIDEO, createFilterBase } from './filter.js';
import { createPassThru } from './passthru.js';
import { createComObject } from '../ole32/objects.js';
import { mediaTypes } from '../common/media-type.js';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';

test('an RGB header\'s rows are padded to four bytes, and its image is every row', ()=>{
    const header = new DataView(rgbHeader(3, 2, 24).buffer);
    assert.equal(header.getUint32(0, true), 40);
    assert.equal(header.getInt32(4, true), 3);
    assert.equal(header.getInt32(8, true), 2);
    assert.equal(header.getUint16(14, true), 24);
    assert.equal(header.getUint32(16, true), 0, 'BI_RGB');
    assert.equal(header.getUint32(20, true), 12 * 2, 'nine bytes a row, padded to twelve');
});

test('a decompressed type keeps the source\'s rectangles and frame time over the new header', ()=>{
    const like = new Uint8Array(0x30 + 40);
    new DataView(like.buffer).setUint32(0x28, 400_000, true);
    const type = videoInfo(rgbHeader(4, 4, 32), like);
    assert.equal(type.major, MEDIATYPE_VIDEO);
    assert.equal(type.sub, '{E436EB7E-524F-11CE-9F53-0020AF0BA770}', 'RGB32');
    assert.equal(type.formatType, FORMAT_VIDEO_INFO);
    assert.equal(type.fixed, true);
    assert.equal(type.temporal, false);
    assert.equal(type.sampleSize, 64);
    assert.equal(new DataView(type.format.buffer).getUint32(0x28, true), 400_000);
});

testAtWidths('a frame is decompressed in the type its sample was given, the codec begun anew',
    async width=>{
        // Wine's quartz avidec.c, "Test dynamic format change": the sink's allocator gives its
        // sample a type of 222 bytes a frame, lSampleSize zero, and the connection has it after.
        const guest = guestOver(new Uint8Array(1 << 16), width);
        let next = 0x8000;
        const allocate = (/** @type {number} */ bytes)=>(next += bytes + 15 & ~15)
            - (bytes + 15 & ~15);
        const [input, output, allocator, peer] = [0x100, 0x200, 0x300, 0x400];
        for (const object of [input, output, allocator, peer])
        {
            guest.setPtr(object, object + 0x10);
            for (let slot = 0; slot < 19; slot++)
            {
                guest.setPtr(object + 0x10 + slot * width, 0x10000 + object * 0x100 + slot);
            }
        }
        const heap = /** @type {any} */ ({ allocate });
        /** @type {{ given: any, actual: number, received: number }} */
        const sink = { given: null, actual: -1, received: 0 };
        const host = /** @type {any} */ ({ guest, allocate, free: ()=>{},
            currentThread: ()=>null, publish: ()=>1, createInstance: ()=>0,
            callGuest: async(/** @type {number} */ entry, /** @type {any[]} */ args)=>{
                const name = `${((entry - 0x10000) >> 8).toString(16)}.${entry & 0xff}`;
                switch (name)
                {
                    case '300.7':
                        guest.setPtr(args[1], output);
                        return 0;
                    case '400.6':
                        sink.received++;
                        return 0;
                    case '100.3':
                    case '200.3':
                        guest.setPtr(args[1], name === '100.3' ? 0x1000 : 0x2000);
                        return 0;
                    case '200.4':
                        return 321;
                    case '200.12':
                        sink.actual = args[1];
                        return 0;
                    case '100.11':
                        return 200;
                    case '100.5':
                        return -1;
                    case '200.13':
                        guest.setPtr(args[1], 0);
                        if (!sink.given)
                        {
                            return 1;
                        }
                        guest.setPtr(args[1], allocate(0x60));
                        mediaTypes(guest, heap).write(guest.ptr(args[1]), sink.given);
                        return 0;
                    default:
                        return 0;
                }
            } });
        const base = createFilterBase(host);
        /** What the codec was told: a message, and the sizes of the input's and output's images. */
        /** @type {number[][]} */
        const told = [];
        const image = (/** @type {number} */ header)=>(header ? guest.u32(header + 20) : 0);
        const icm = /** @type {any} */ ({ locate: async()=>7, close: async()=>0,
            /**
             * @param {number} _hic @param {number} message @param {number} source
             * @param {number} out
             */
            send: async(_hic, message, source, out)=>{
                told.push([message - 0x4000, image(source), image(out)]);
                // ICM_DECOMPRESS_QUERY, of anything but an 8-bit image.
                return message === 0x400b && guest.u16(out + 14) === 8 ? -2 : 0;
            },
            /** @param {number[]} args */
            decompress: async(...args)=>{
                const [source, , header, bits] = args.slice(2);
                told.push([13, image(source), image(header)]);
                guest.fill(bits, 0x6f, image(header));
                return 0;
            } });
        const [[clsid, define]] = createTransforms(base, host, icm, createPassThru(base, host));
        const filter = /** @type {any} */ (createComObject(clsid,
            /** @type {() => any} */ (define)()));
        const [from, to] = filter.state.pins;
        /** @param {number} bits @param {number} size @param {number} sampleSize */
        const typed = (bits, size, sampleSize)=>{
            const header = rgbHeader(8, 8, bits);
            new DataView(header.buffer).setUint32(20, size, true);
            return { ...videoInfo(header, new Uint8Array(0x30)), sampleSize };
        };
        assert.equal(await from.spec.connected(from, typed(16, 128, 128)), 0);
        const first = typed(32, 256, 256);
        assert.equal(await to.spec.connected(to, first), 0);
        Object.assign(to, { peer, memInput: peer, allocator, type: first });
        assert.equal(await filter.interfaceFor('{56A86895-0AD4-11CE-B03A-0020AF0BA770}').methods
            .find((/** @type {any} */ method)=>method.name === 'Pause').invoke(filter, []), 0);
        const deliver = async()=>{
            guest.fill(0x2000, 0, 0x200);
            told.length = 0;
            return await from.spec.receive(from, input) >>> 0;
        };

        assert.equal(await deliver(), 0);
        assert.deepEqual([sink.actual, told], [256, [[13, 200, 256]]], 'the connection\'s');
        const given = typed(32, 222, 0);
        sink.given = given;
        assert.equal(await deliver(), 0);
        assert.deepEqual(told, [[11, 128, 222], [14, 0, 0], [12, 128, 222], [13, 200, 222]],
            'asked, ended, begun anew, then the frame: its length in its call alone');
        assert.deepEqual([sink.actual, sink.received], [222, 2]);
        assert.deepEqual([guest.u8(0x2000 + 221), guest.u8(0x2000 + 222)], [0x6f, 0]);
        assert.deepEqual(to.type.format, given.format, 'the connection\'s type from now on');
        sink.given = null;
        assert.equal(await deliver(), 0);
        assert.deepEqual([sink.actual, told], [222, [[13, 200, 222]]], 'and kept');
        sink.given = typed(8, 64, 64);
        assert.equal(await deliver(), 0x8004022a, 'VFW_E_TYPE_NOT_ACCEPTED');
        assert.deepEqual([sink.received, told], [3, [[11, 128, 64]]]);
        sink.given = null;
        assert.equal(await deliver(), 0, 'the codec stands as it was');
        assert.equal(sink.actual, 222);
    });
