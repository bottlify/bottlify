/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { createTransforms } from './transforms.js';
import { FORMAT_VIDEO_INFO, MEDIATYPE_VIDEO, createFilterBase } from './filter.js';
import { ICDECOMPRESSEX } from '../msvfw32/structs.js';
import { videoSubtype } from './splitters.js';
import { createPassThru } from './passthru.js';
import { createComObject } from '../ole32/objects.js';
import { mediaTypes } from '../common/media-type.js';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';

/** @param {number} width @param {number} height @param {number} bits
 * @param {number} size @param {number} [compression] */
function video(width, height, bits, size, compression = 0){
    const format = new Uint8Array(88);
    const view = new DataView(format.buffer);
    view.setUint32(40, 400_000, true);
    view.setUint32(48, 40, true);
    view.setUint32(52, width, true);
    view.setUint32(56, height, true);
    view.setUint16(62, bits, true);
    view.setUint32(64, compression, true);
    view.setUint32(68, size, true);
    return { major: MEDIATYPE_VIDEO, sub: videoSubtype(compression, bits), format,
        formatType: FORMAT_VIDEO_INFO, fixed: true, temporal: false, sampleSize: size };
}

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
        let sync = true;
        let frameResult = 0;
        let losses = 0;
        let refuseBegin = 0;
        let delivery = 0;
        let preroll = false;
        let discontinuity = false;
        let flags = 0;
        let signalled = 0;
        const heap = /** @type {any} */ ({ allocate });
        /** @type {{ given: any, actual: number, received: number }} */
        const sink = { given: null, actual: -1, received: 0 };
        const host = /** @type {any} */ ({ guest, allocate, free: ()=>{},
            currentThread: ()=>null, publish: ()=>1, createInstance: ()=>0,
            /** @param {string} _api @param {string} _why @param {string} severity */
            divergence: (_api, _why, severity)=>{
                assert.equal(severity, 'loss');
                losses++;
            },
            callGuest: async(/** @type {number} */ entry, /** @type {any[]} */ args)=>{
                const name = `${((entry - 0x10000) >> 8).toString(16)}.${entry & 0xff}`;
                switch (name)
                {
                    case '300.7':
                        guest.setPtr(args[1], output);
                        return 0;
                    case '400.6':
                        sink.received++;
                        return delivery;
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
                    case '100.7': return sync ? 0 : 1;
                    case '100.9': return preroll ? 0 : 1;
                    case '100.15': return discontinuity ? 0 : 1;
                    case '200.16':
                        signalled = args[1];
                        return 0;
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
                if (message === 0x400c && refuseBegin)
                {
                    refuseBegin--;
                    return -2;
                }
                // ICM_DECOMPRESS_QUERY, of anything but an 8-bit image.
                return message === 0x400b && guest.u16(out + 14) === 8 ? -2 : 0;
            },
            /** @param {number[]} args */
            decompress: async(...args)=>{
                flags = args[1];
                const [source, , header, bits] = args.slice(2);
                told.push([13, image(source), image(header)]);
                if (frameResult)
                {
                    return frameResult;
                }
                guest.fill(bits, 0x6f, image(header));
                return 0;
            } });
        const [[clsid, define]] = createTransforms(base, host, icm, createPassThru(base, host));
        const filter = /** @type {any} */ (createComObject(clsid,
            /** @type {() => any} */ (define)()));
        const [from, to] = filter.state.pins;
        /** @param {number} bits @param {number} size @param {number} sampleSize */
        const typed = (bits, size, sampleSize)=>({ ...video(8, 8, bits, size), sampleSize });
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
        const current = base.createMediaType(to.type);
        assert.deepEqual(base.readMediaType(current).format, given.format,
            'the connection\'s type from now on');
        base.deleteMediaType(current);
        sink.given = null;
        assert.equal(await deliver(), 0);
        assert.deepEqual([sink.actual, told], [222, [[13, 200, 222]]], 'and kept');
        sink.given = typed(8, 64, 64);
        assert.equal(await deliver(), 0x8004022a, 'VFW_E_TYPE_NOT_ACCEPTED');
        assert.deepEqual([sink.received, told], [3, [[11, 128, 64]]]);
        sink.given = null;
        assert.equal(await deliver(), 0, 'the codec stands as it was');
        assert.equal(sink.actual, 222);
        preroll = true;
        assert.equal(await deliver(), 0);
        assert.equal(flags, 0x20000000);
        assert.equal(sink.received, 4, 'preroll advances the decoder alone');
        preroll = false;
        discontinuity = true;
        sync = false;
        assert.equal(await deliver(), 0);
        discontinuity = false;
        assert.equal(await deliver(), 0);
        assert.equal(sink.received, 4, 'wait for a key frame after the gap');
        sync = true;
        assert.equal(await deliver(), 0);
        assert.equal(sink.received, 5);
        assert.equal(signalled, 0, 'the key frame itself has no discontinuity');
        discontinuity = true;
        assert.equal(await deliver(), 0);
        assert.equal(signalled, 1);
        discontinuity = false;
        assert.equal(await deliver(), 0);
        assert.equal(signalled, 0);

        const received = sink.received;
        frameResult = -100;
        assert.equal(await deliver(), 0, 'a damaged frame does not stop the source');
        assert.equal(losses, 1);
        assert.equal(sink.received, received);
        frameResult = 0;
        sync = false;
        assert.equal(await deliver(), 0);
        assert.deepEqual(told, [], 'the lost reference cannot decode a delta');
        sync = true;
        assert.equal(await deliver(), 0);
        assert.equal(sink.received, received + 1);
        frameResult = -3;
        assert.equal(await deliver(), 0x8007000e, 'out of memory');
        frameResult = 1;
        assert.equal(await deliver(), 0, 'ICERR_DONTDRAW');
        assert.equal(losses, 1);
        frameResult = 0;
        delivery = 1;
        assert.equal(await deliver(), 1, 'a refusal downstream still stops delivery');
        delivery = 0;

        sink.given = first;
        refuseBegin = 1;
        assert.equal(await deliver(), 0x80004005);
        assert.deepEqual(told, [[11, 128, 256], [14, 0, 0], [12, 128, 256], [12, 128, 222]]);
        sink.given = null;
        assert.equal(await deliver(), 0);
        assert.deepEqual(told, [[13, 200, 222]]);
        sink.given = first;
        refuseBegin = 2;
        assert.equal(await deliver(), 0x80004005);
        sink.given = null;
        assert.equal(await deliver(), 0);
        assert.deepEqual(told, [[12, 128, 222], [13, 200, 222]],
            'a failed recovery must retry BEGIN before decoding');
    });

testAtWidths('AVI proposes standard formats before the codec choice and queries on acceptance',
    async width=>{
        const guest = guestOver(new Uint8Array(0x4000), width);
        let next = 0x100;
        const live = new Set();
        let limit = Infinity;
        const host = /** @type {any} */ ({ guest,
            free: (/** @type {number} */ at)=>assert.ok(live.delete(at)),
            allocate: (/** @type {number} */ size)=>{
                if (live.size >= limit)
                {
                    return 0;
                }
                live.add(next);
                next += size;
                return next - size;
            } });
        const base = createFilterBase(host);
        let requests = 0;
        const icm = /** @type {import('./filter.js').IcmHost} */ ({
            locate: ()=>1, close: ()=>0, decompress: ()=>0,
            send: (_hic, message, input, out)=>{
                if (message === 0x400a)
                {
                    if (!out)
                    {
                        return 40;
                    }
                    requests++;
                    guest.copy(out, input, 40);
                    return 0;
                }
                return guest.u32(out + 16) === 0 && guest.u16(out + 14) === 24 ? 0 : -2;
            },
        });
        const [[clsid, define]] = createTransforms(base, host, icm, createPassThru(base, host));
        const filter = /** @type {any} */ (createComObject(clsid, define()));
        const [from, to] = filter.state.pins;
        const input = video(11, 6, 12, 96, 0x30323449);
        const rgb = video(11, 6, 24, 216);
        assert.equal(await from.spec.accepts(from, { ...input, sub: rgb.sub }), false);
        assert.equal(await from.spec.connected(from, input), 0);
        assert.equal(requests, 0, 'the codec chooses at enumeration');
        const types = await to.spec.types(to);
        assert.equal(requests, 1);
        assert.equal(to.spec.allocator({ type: { ...rgb, sampleSize: 999 } }).size, 999);
        assert.equal(to.spec.allocator({ type: { ...rgb, fixed: false } }).size, 0);
        assert.equal(types.length, 9);
        assert.equal(types[8].sub, input.sub);
        assert.equal(await to.spec.accepts(to, types[0]), false);
        assert.equal(await to.spec.accepts(to, types[4]), true);
        const padded = base.createMediaType(types[4]);
        assert.deepEqual(base.readMediaType(padded), rgb, 'padded rows and source frame time');
        base.deleteMediaType(padded);
        const at = base.createMediaType(types[5]);
        const masks = base.readMediaType(at);
        assert.equal(masks.sub, '{E436EB7B-524F-11CE-9F53-0020AF0BA770}');
        assert.equal(masks.sampleSize, 144);
        assert.equal(masks.format.length, 100);
        const view = new DataView(masks.format.buffer, masks.format.byteOffset);
        assert.deepEqual([88, 92, 96].map(offset=>view.getUint32(offset, true)),
            [0xf800, 0x7e0, 0x1f]);
        base.deleteMediaType(at);
        limit = live.size + 1;
        assert.equal(base.createMediaType(types[4]), 0, 'no room for the format block');
        await from.spec.disconnected(from);
        assert.equal(live.size, 0);
    });

testAtWidths('a cropped AVI frame uses the extended codec contract throughout', async width=>{
    const guest = guestOver(new Uint8Array(0x10000), width);
    let next = 0x1000;
    const host = /** @type {any} */ ({ guest, currentThread: ()=>null, free: ()=>{},
        allocate: (/** @type {number} */ size)=>(next += size) - size });
    const base = createFilterBase(host);
    const X = ICDECOMPRESSEX.at(width);
    /** @type {number[]} */
    const calls = [];
    const icm = /** @type {import('./filter.js').IcmHost} */ ({
        locate: ()=>1, close: ()=>0, decompress: ()=>assert.fail('whole image'),
        send: (_hic, message, at, size)=>{
            calls.push(message);
            if (message === 0x403f)
            {
                return 0;
            }
            assert.equal(size, X.SIZE);
            assert.deepEqual([X.xSrc, X.ySrc, X.dxSrc, X.dySrc, X.xDst, X.yDst, X.dxDst, X.dyDst]
                .map(offset=>guest.i32(at + offset)), [1, 2, 6, 3, 0, 0, 12, 6]);
            assert.equal(guest.u32(guest.ptr(at + X.lpbiSrc) + 4), 8);
            assert.equal(guest.u32(guest.ptr(at + X.lpbiDst) + 4), 12);
            if (message === 0x403e)
            {
                assert.equal(guest.ptr(at + X.lpSrc), 0x900);
                assert.equal(guest.ptr(at + X.lpDst), 0xa00);
            }
            return 0;
        },
    });
    const [[clsid, define]] = createTransforms(base, host, icm, createPassThru(base, host));
    const filter = /** @type {any} */ (createComObject(clsid, define()));
    const [from, to] = filter.state.pins;
    const target = video(12, 6, 24, 216);
    const view = new DataView(target.format.buffer);
    [1, 2, 7, 5, 0, 0, 12, 6].forEach((value, i)=>view.setInt32(i * 4, value, true));
    assert.equal(await from.spec.connected(from, video(8, 8, 16, 128)), 0);
    assert.equal(await to.spec.connected(to, target), 0);
    Object.assign(to, { type: target, peer: 1 });
    assert.equal(await base.changeState(filter.state, base.STATE_PAUSED), 0);
    base.call = async(_sample, slot, args)=>{
        if (slot === 3)
        {
            assert.ok(args);
            guest.setPtr(Number(args[0]), 0x900);
        }
        return slot === 11 ? 128 : slot === 3 || slot === 7 ? 0 : 1;
    };
    base.deliver = async(_pin, sample)=>sample.write?.(0xa00, 216) ?? -1;
    assert.equal(await from.spec.receive(from, 1), 0);
    await base.changeState(filter.state, base.STATE_STOPPED);
    assert.deepEqual(calls, [0x403d, 0x403c, 0x403e, 0x403f]);
    await to.spec.disconnected(to);
    await from.spec.disconnected(from);
});
