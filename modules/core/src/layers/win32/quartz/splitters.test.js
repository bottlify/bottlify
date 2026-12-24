/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { audioSubtype, createParsers, parseAvi, parseWave, videoSubtype } from './splitters.js';
import {
    FORMAT_VIDEO_INFO, FORMAT_WAVE_FORMAT_EX, MEDIATYPE_AUDIO, MEDIATYPE_VIDEO, createFilterBase,
} from './filter.js';
import { createRenderers } from './renderers.js';
import { createPassThru } from './passthru.js';
import { IID_IMEDIA_SEEKING } from './interfaces.js';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';

/** @param {string} id @param {Uint8Array} body */
const chunk = (id, body)=>{
    const padded = new Uint8Array(8 + body.length + (body.length & 1));
    padded.set([...id].map(ch=>ch.charCodeAt(0)), 0);
    new DataView(padded.buffer).setUint32(4, body.length, true);
    padded.set(body, 8);
    return padded;
};
/** @param {string} type @param {Uint8Array[]} parts */
const list = (type, parts)=>chunk('LIST', concat([text(type), ...parts]));
/** @param {string} value */
const text = value=>new Uint8Array([...value].map(ch=>ch.charCodeAt(0)));
/** @param {Uint8Array[]} parts */
const concat = parts=>{
    const whole = new Uint8Array(parts.reduce((sum, part)=>sum + part.length, 0));
    let at = 0;
    for (const part of parts)
    {
        whole.set(part, at);
        at += part.length;
    }
    return whole;
};
/** @param {(view: DataView) => void} fill @param {number} length */
const bytes = (length, fill)=>{
    const out = new Uint8Array(length);
    fill(new DataView(out.buffer));
    return out;
};
/** A file as a reader over its bytes. @param {Uint8Array} file */
const reader = file=>async(/** @type {number} */ offset, /** @type {number} */ length)=>
    file.slice(offset, offset + length);

/** WAVEFORMATEX for 16-bit stereo PCM at 8000 Hz. */
const pcm = bytes(16, view=>{
    view.setUint16(0, 1, true);
    view.setUint16(2, 2, true);
    view.setUint32(4, 8000, true);
    view.setUint32(8, 32000, true);
    view.setUint16(12, 4, true);
    view.setUint16(14, 16, true);
});

test('a WAVE file is one stream of quarter-second packets of whole blocks, timed by its rate',
    async()=>{
        const data = new Uint8Array(32000 + 400);
        const file = concat([text('RIFF'), new Uint8Array(4), text('WAVE'),
            chunk('fmt ', pcm), chunk('data', data)]);
        const parsed = await parseWave(reader(file), file.length);
        assert.ok(parsed);
        assert.equal(parsed.streams.length, 1);
        assert.equal(parsed.streams[0].name, 'output');
        const type = parsed.streams[0].type;
        assert.equal(type.major, MEDIATYPE_AUDIO);
        assert.equal(type.sub, audioSubtype(1));
        assert.equal(type.formatType, FORMAT_WAVE_FORMAT_EX);
        assert.equal(type.format.length, 18, 'a WAVEFORMATEX whole, cbSize zero');
        assert.equal(type.sampleSize, 4, 'a sample is a block');
        assert.equal(parsed.packets.length, 5);
        assert.deepEqual(parsed.packets.map(packet=>packet.length), [8000, 8000, 8000, 8000, 400]);
        assert.equal(parsed.packets[1].start, 2_500_000, 'a quarter of a second in');
        assert.equal(parsed.packets[4].stop, Math.round(32400 * 10_000_000 / 32000));
        assert.equal(parsed.duration, parsed.packets[4].stop);
        assert.equal(parsed.packets[0].offset, file.length - data.length,
            'its bytes are the data chunk\'s');
    });

test('a file that is not a WAVE file is no file to the WAVE Parser', async()=>{
    const file = concat([text('RIFF'), new Uint8Array(4), text('AVI '), chunk('fmt ', pcm)]);
    assert.equal(await parseWave(reader(file), file.length), null);
});

/** An AVI stream header: kind, scale, rate, suggested buffer, sample size. */
/**
 * @param {string} kind @param {number} scale @param {number} rate
 * @param {number} suggested @param {number} [sampleSize]
 */
function strh(kind, scale, rate, suggested, sampleSize = 0){
    const body = bytes(56, view=>{
        view.setUint32(20, scale, true);
        view.setUint32(24, rate, true);
        view.setUint32(36, suggested, true);
        view.setUint32(44, sampleSize, true);
    });
    body.set(text(kind), 0);
    return chunk('strh', body);
};

test('an AVI file\'s streams are its strl lists, its packets its index, each timed by its stream',
    async()=>{
        // A 4x2 RGB24 video at 10 frames a second, and the PCM audio above.
        const bitmap = bytes(40, view=>{
            view.setUint32(0, 40, true);
            view.setInt32(4, 4, true);
            view.setInt32(8, 2, true);
            view.setUint16(12, 1, true);
            view.setUint16(14, 24, true);
            view.setUint32(20, 24, true);
        });
        const hdrl = list('hdrl', [chunk('avih', new Uint8Array(56)),
            list('strl', [strh('vids', 1, 10, 24), chunk('strf', bitmap)]),
            list('strl', [strh('auds', 1, 8000, 3200, 4), chunk('strf', pcm)])]);
        const frame = new Uint8Array(24);
        const sound = new Uint8Array(3200);
        const movi = list('movi', [chunk('00db', frame), chunk('01wb', sound),
            chunk('00db', frame)]);
        const head = concat([text('RIFF'), new Uint8Array(4), text('AVI '), hdrl]);
        const moviStart = head.length + 8;
        // Offsets from the 'movi' tag, as the format has them.
        const index = bytes(48, view=>{
            const entries = [['00db', 0x10, 4, 24], ['01wb', 0, 4 + 32, 3200],
                ['00db', 0, 4 + 32 + 3208, 24]];
            entries.forEach(([id, flags, offset, size], at)=>{
                [.../** @type {string} */ (id)].forEach((ch, n)=>view.setUint8(at * 16 + n, ch.charCodeAt(0)));
                view.setUint32(at * 16 + 4, /** @type {number} */ (flags), true);
                view.setUint32(at * 16 + 8, /** @type {number} */ (offset), true);
                view.setUint32(at * 16 + 12, /** @type {number} */ (size), true);
            });
        });
        const file = concat([head, movi, chunk('idx1', index)]);
        const parsed = await parseAvi(reader(file), file.length);
        assert.ok(parsed);
        assert.deepEqual(parsed.streams.map(stream=>stream.name), ['Stream 00', 'Stream 01']);
        const video = parsed.streams[0].type;
        assert.equal(video.major, MEDIATYPE_VIDEO);
        assert.equal(video.sub, videoSubtype(0, 24));
        assert.equal(video.formatType, FORMAT_VIDEO_INFO);
        assert.equal(new DataView(video.format.buffer).getUint32(0x28, true), 1_000_000,
            'a VIDEOINFOHEADER whose frame time is the stream\'s rate');
        assert.equal(video.temporal, false);
        assert.equal(parsed.streams[1].type.major, MEDIATYPE_AUDIO);
        assert.deepEqual(parsed.packets.map(packet=>[packet.stream, packet.start, packet.stop]),
            [[0, 0, 1_000_000], [1, 0, 1_000_000], [0, 1_000_000, 2_000_000]]);
        assert.equal(parsed.packets[0].offset, moviStart + 4 + 8, 'past the chunk\'s own header');
        assert.equal(parsed.packets[0].sync, true, 'a key frame');
        assert.equal(parsed.duration, 2_000_000);
    });

test('an AVI index and padded headers are consumed without requesting either list whole',
    async()=>{
        const hdrl = list('hdrl', [chunk('JUNK', new Uint8Array(0x20000)),
            list('strl', [strh('auds', 1, 8000, 4), chunk('strf', pcm)])]);
        const head = concat([text('RIFF'), new Uint8Array(4), text('AVI '), hdrl]);
        const count = 0x1001;
        const movi = list('movi', [chunk('00wb', new Uint8Array(4))]);
        const index = bytes(count * 16, view=>{
            for (let entry = 0; entry < count; entry++)
            {
                view.setUint32(entry * 16, 0x62773030, true);
                view.setUint32(entry * 16 + 8, 4, true);
                view.setUint32(entry * 16 + 12, 4, true);
            }
        });
        const file = concat([head, movi, chunk('idx1', index)]);
        const parsed = await parseAvi(async(offset, length)=>{
            assert.ok(length <= 0x10000, 'at most 64 KiB of metadata');
            return file.slice(offset, offset + length);
        }, file.length);
        assert.ok(parsed);
        assert.equal(parsed.packets.length, count);
        assert.equal(parsed.packets[count - 1].offset, head.length + 20);
        assert.equal(parsed.packets[count - 1].start, (count - 1) * 1250);
        const short = file.subarray(0, file.length - 4);
        assert.equal(await parseAvi(reader(short), short.length), null);
    });

test('an AVI file with no index is walked through its movi list', async()=>{
    const bitmap = bytes(40, view=>{
        view.setUint32(0, 40, true);
        view.setUint16(14, 32, true);
    });
    const hdrl = list('hdrl', [list('strl', [strh('vids', 1, 25, 0), chunk('strf', bitmap)])]);
    const movi = list('movi', [chunk('00dc', new Uint8Array(5)), chunk('00dc', new Uint8Array(7))]);
    const file = concat([text('RIFF'), new Uint8Array(4), text('AVI '), hdrl, movi]);
    const parsed = await parseAvi(reader(file), file.length);
    assert.ok(parsed);
    assert.deepEqual(parsed.packets.map(packet=>packet.length), [5, 7]);
    assert.equal(parsed.streams[0].largest, 7, 'the allocator is asked for the largest packet');
});

test('the subtypes are the format tag and the FOURCC in the base GUID, RGB by depth', ()=>{
    assert.equal(audioSubtype(0x55), '{00000055-0000-0010-8000-00AA00389B71}');
    assert.equal(videoSubtype(0x30323449, 12), '{30323449-0000-0010-8000-00AA00389B71}');
    assert.equal(videoSubtype(0, 24), '{E436EB7D-524F-11CE-9F53-0020AF0BA770}');
});

test('the splitter reads into the allocator sample and never delivers a partial packet', async()=>{
    const guest = guestOver(new Uint8Array(0x4000));
    const readerAt = 0x100;
    const allocator = 0x110;
    const sample = 0x120;
    const input = 0x130;
    const peer = 0x140;
    const destination = 0x1000;
    for (const self of [readerAt, allocator, sample, input, peer])
    {
        guest.setPtr(self, 0x200);
    }
    for (let slot = 0; slot < 18; slot++)
    {
        guest.setPtr(0x200 + 4 * slot, slot);
    }
    let largest = 0;
    let releases = 0;
    let delivered = 0;
    let actual = 0;
    let capacity = 128;
    /** @type {number[][]} */
    const pulls = [];
    /** @type {import('./filter.js').FilterHost} */
    const host = {
        guest,
        allocate(length){
            largest = Math.max(largest, length);
            return 0x800;
        },
        free: ()=>{},
        currentThread: ()=>null,
        publish: ()=>0,
        createInstance: ()=>0,
        callGuest: async(slot, [self, a, b, count, buffer])=>{
            if (self === allocator && slot === 7)
            {
                guest.setPtr(a, sample);
            }
            if (self === sample)
            {
                switch (slot)
                {
                    case 2: releases++; break;
                    case 3: guest.setPtr(a, destination); break;
                    case 4: return capacity;
                    case 12: actual = a; break;
                }
            }
            if (self === readerAt)
            {
                pulls.push([slot, a, b, count, buffer]);
                return pulls.length === 2 ? 1 : 0;
            }
            if (self === input && slot === 6)
            {
                delivered++;
            }
            return 0;
        },
    };
    const base = createFilterBase(host);
    /** @type {import('./filter.js').FilterSpec[]} */
    const specs = [];
    createParsers({ ...base, defineFilter(spec){
        specs.push(spec);
        return base.defineFilter(spec);
    } }, host);
    const packets = [0, 1, 2].map(n=>({ offset: 0x1_0000_0000 + n * 128, stream: 0,
        length: 128, start: n, stop: n + 1, sync: true }));
    /** @type {any} */
    const filter = {
        state2: { file: { packets, streams: [{}] }, reader: readerAt,
            current: 0, stop: 3, rate: 1 },
        pins: [{ spec: { direction: 'output' }, peer, memInput: input, allocator }],
    };
    await specs[0].changed?.(filter, 0, 1);
    await filter.state2.loop;
    assert.deepEqual(pulls, [[7, 0, 1, 128, destination], [7, 128, 1, 128, destination]]);
    assert.equal(delivered, 1);
    assert.equal(actual, 128);
    assert.equal(releases, 2);
    assert.equal(largest, 24, 'only the allocator scratch area');
    await specs[0].changed?.(filter, 1, 0);
    capacity = 64;
    await specs[0].changed?.(filter, 0, 1);
    await filter.state2.loop;
    assert.equal(pulls.length, 2, 'never write past the allocator capacity');
    assert.equal(releases, 3);
    assert.equal(delivered, 1);
});

/** @param {4 | 8} width @param {number} bits @param {number} [size]
 * @param {number[]} [lengths] */
async function aviOutput(width, bits, size = 0, lengths = [16]){
    const bitmap = bytes(40, view=>{
        view.setUint32(0, 40, true);
        view.setInt32(4, 2, true);
        view.setInt32(8, 2, true);
        view.setUint16(12, 1, true);
        view.setUint16(14, bits, true);
    });
    const hdrl = list('hdrl', [list('strl', [strh('vids', 1, 25, 16, size),
        chunk('strf', bitmap)])]);
    const file = concat([text('RIFF'), new Uint8Array(4), text('AVI '), hdrl,
        list('movi', lengths.map((n, i)=>chunk('00db', new Uint8Array(n).fill(i + 1))))]);
    const guest = guestOver(new Uint8Array(0x4000), width);
    const [readerAt, table] = [0x100, 0x200];
    guest.setPtr(readerAt, table);
    for (const slot of [0, 7, 8])
    {
        guest.setPtr(table + slot * width, slot);
    }
    /** @type {import('./filter.js').FilterHost} */
    const host = {
        guest, currentThread: ()=>null, publish: ()=>0, createInstance: ()=>0,
        allocate: ()=>0x800, free: ()=>{},
        callGuest: async(slot, args)=>{
            if (slot === 0)
            {
                guest.setPtr(args[2], readerAt);
            }
            else if (slot === 8)
            {
                guest.set64(args[1], file.length);
            }
            else
            {
                const offset = Number(args[1]);
                guest.setBytes(args[args.length - 1], file.subarray(offset,
                    offset + args[args.length - 2]));
            }
            return 0;
        },
    };
    const base = createFilterBase(host);
    const parsers = createParsers(base, host);
    const define = parsers.get('{1B544C20-FD0B-11CE-8C63-00AA0044B51E}');
    assert.ok(define);
    const filter = /** @type {any} */ (define().state);
    const input = filter.pins[0];
    assert.equal(await input.spec.connected(input, null, readerAt), 0);
    return { base, host, guest, pin: filter.pins[0] };
}

testAtWidths('AVI video separates its sample size from its allocator size', async width=>{
    const { pin } = await aviOutput(width, 32);
    const types = pin.spec.types(pin);
    assert.equal(types.length, 2);
    assert.equal(types[0].sub, '{773C9AC0-3274-11D0-B724-00AA006C1A01}');
    assert.equal(types[1].sub, videoSubtype(0, 32));
    assert.equal(pin.spec.allocator.size, 16);
    for (const type of types)
    {
        assert.equal(type.fixed, false);
        assert.equal(type.sampleSize, 1);
        assert.ok(pin.spec.accepts(pin, type));
    }
    const { pin: fixed } = await aviOutput(width, 24, 12);
    const [type] = fixed.spec.types(fixed);
    assert.equal(type.fixed, true);
    assert.equal(type.sampleSize, 12);
});

testAtWidths('AVI seeking converts at the stream rate and keeps requested limits', async width=>{
    const { guest, pin } = await aviOutput(width, 24);
    const [time, frame, sample, other, start, stop] = [0x300, 0x310, 0x320, 0x330, 0x340, 0x350];
    const output = pin.object;
    const methods = output.interfaceFor(IID_IMEDIA_SEEKING).methods;
    /** @param {string} name @param {number[]} args */
    const seek = async(name, ...args)=>await methods.find((/** @type {any} */ entry)=>
        entry.name === name).invoke(output, args) >>> 0;
    guest.setGuid(time, '{7B785574-8C82-11CF-BC0C-00AA00AC74F6}');
    guest.setGuid(frame, '{7B785570-8C82-11CF-BC0C-00AA00AC74F6}');
    guest.setGuid(sample, '{7B785572-8C82-11CF-BC0C-00AA00AC74F6}');
    assert.equal(await seek('GetCapabilities', start), 0);
    assert.equal(guest.u32(start), 0x37);
    guest.set32(start, 0);
    assert.equal(await seek('CheckCapabilities', start), 0x80004005);
    assert.equal(await seek('GetPreroll', start), 0x80004001);
    assert.equal(await seek('SetTimeFormat', other), 0x80070057);
    assert.equal(await seek('ConvertTimeFormat', start, time, 1, 0x200000, time), 0);
    assert.equal(guest.i64(start), 0x20000000000001n);
    assert.equal(await seek('SetTimeFormat', frame), 0);
    assert.equal(await seek('ConvertTimeFormat', start, 0, 799999, 0, time), 0);
    assert.equal(guest.i64(start), 1n);
    assert.equal(await seek('ConvertTimeFormat', start, time, 2, 0, sample), 0);
    assert.equal(guest.i64(start), 800000n);
    assert.equal(await seek('ConvertTimeFormat', start, frame, 2, 0, sample), 0x80070057);
    assert.equal(guest.i64(start), 800000n);
    guest.set64(start, 3);
    guest.set64(stop, 2);
    assert.equal(await seek('SetPositions', start, 1, stop, 3), 0);
    assert.equal(await seek('SetTimeFormat', time), 0);
    assert.equal(await seek('GetPositions', start, stop), 0);
    assert.equal(guest.i64(start), 1200000n);
    assert.equal(guest.i64(stop), 2000000n);
    assert.equal(await seek('GetDuration', stop), 0);
    assert.equal(guest.i64(stop), 400000n);
});

testAtWidths('the AVI splitter reaches the last picture after empty and short RGB chunks',
    async width=>{
        const { base, host, guest, pin } = await aviOutput(width, 24, 0, [16, 0, 3, 16]);
        const clsid = '{70E102B0-5556-11CE-97C0-00AA0055595A}';
        const define = createRenderers(base, host, createPassThru(base, host)).get(clsid);
        assert.ok(define);
        const renderer = /** @type {any} */ (define().state);
        const input = renderer.pins[0];
        const [allocator, sample, sink, buffer] = [0x110, 0x120, 0x130, 0x1000];
        for (const self of [allocator, sample, sink])
        {
            guest.setPtr(self, 0x400);
        }
        for (let slot = 0; slot < 18; slot++)
        {
            guest.setPtr(0x400 + width * slot, slot);
        }
        pin.allocator = allocator;
        pin.memInput = pin.peer = input.peer = sink;
        assert.equal(await input.spec.connected(input, pin.spec.types(pin)[0]), 0);
        const read = host.callGuest;
        let length = 0;
        let ended = false;
        /** @type {number[]} */
        const received = [];
        host.callGuest = async(slot, args, thread)=>{
            const [self, at] = args;
            if (self === allocator && slot === 7)
            {
                guest.setPtr(at, sample);
            }
            else if (self === sample)
            {
                switch (slot)
                {
                    case 3: guest.setPtr(at, buffer); break;
                    case 4: return 16;
                    case 11: return length;
                    case 12: length = at; break;
                }
            }
            else if (self === sink && slot === 6)
            {
                const hr = await input.spec.receive(input, at, thread);
                received.push(length && guest.u8(buffer));
                return hr;
            }
            else if (self === sink && slot === 14)
            {
                ended = true;
            }
            else if (self === 0x100)
            {
                return read(slot, args, thread);
            }
            return 0;
        };
        await base.changeState(renderer, base.STATE_RUNNING);
        await base.changeState(pin.filter, base.STATE_RUNNING);
        await pin.filter.state2.loop;
        assert.deepEqual(received, [1, 0, 3, 4]);
        assert.equal(renderer.state2.drawn, 2);
        assert.equal(renderer.state2.dropped, 1);
        assert.equal(ended, true);
        await base.changeState(pin.filter, base.STATE_STOPPED);
        await base.changeState(renderer, base.STATE_STOPPED);
    });
