/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFilterBase, GUID_NULL, MEDIATYPE_STREAM } from './filter.js';
import { IID_IASYNC_READER, IID_IFILE_SOURCE_FILTER, MEDIASUBTYPE, createFileSource,
    streamSubtype } from './filesource.js';
import { createComObject } from '../ole32/objects.js';
import { AM_MEDIA_TYPE } from '../common/media-type.js';
import { formatGuid } from '../../../system/guid.js';
import { guestOver } from '../common/guest.fixture.js';

const IID_IBASE_FILTER = '{56A86895-0AD4-11CE-B03A-0020AF0BA770}';
const IID_IPIN = '{56A86891-0AD4-11CE-B03A-0020AF0BA770}';
const IID_IENUM = { pins: '{56A86892-0AD4-11CE-B03A-0020AF0BA770}',
    types: '{89C31040-846B-11CE-97D3-00AA0055595A}' };

/** @param {string} text */
const bytes = text=>Uint8Array.from(text, ch=>ch.charCodeAt(0));

test('a stream is named by its first bytes, as Windows\' check bytes name it', ()=>{
    const riff = (/** @type {string} */ form)=>bytes(`RIFF\0\0\0\0${form}`);
    assert.equal(streamSubtype(riff('AVI ')), MEDIASUBTYPE.AVI);
    assert.equal(streamSubtype(riff('WAVE')), MEDIASUBTYPE.WAVE);
    assert.equal(streamSubtype(Uint8Array.of(0, 0, 1, 0xba, 0x21)), MEDIASUBTYPE.MPEG1_SYSTEM);
    assert.equal(streamSubtype(Uint8Array.of(0, 0, 1, 0xba, 0x44)), MEDIASUBTYPE.MPEG2_PROGRAM);
    assert.equal(streamSubtype(Uint8Array.of(0, 0, 1, 0xb3)), MEDIASUBTYPE.MPEG1_VIDEO);
    assert.equal(streamSubtype(Uint8Array.of(0xff, 0xfb, 0x90)), MEDIASUBTYPE.MPEG1_AUDIO);
    assert.equal(streamSubtype(bytes('MThd')), MEDIASUBTYPE.MIDI);
    assert.equal(streamSubtype(bytes('hello')), GUID_NULL);
});

/** A flat memory and objects called by method name, with a file of the volume. */
function machine(size = 1 << 16){
    const memory = new Uint8Array(size);
    let next = 0x100;
    /** @type {any[]} */
    const published = [];
    const view = new DataView(memory.buffer);
    /** @type {import('./filter.js').FilterHost} */
    const host = {
        guest: guestOver(memory),
        allocate: n=>{
            const at = next;
            next += n + 15 & ~15;
            return at;
        },
        free: ()=>{},
        callGuest: async()=>0,
        currentThread: ()=>null,
        publish: (object, iid)=>{
            published.push([object, iid]);
            return published.length;
        },
        createInstance: ()=>0,
    };
    const file = bytes('RIFF\0\0\0\0AVI LIST and the rest of a film');
    const base = createFilterBase(host);
    const define = createFileSource(base, host, {
        open: async path=>(path === 'C:\\film.avi' ? {
            size: file.length,
            read: async(offset, length)=>file.slice(offset, offset + length),
            close: ()=>{},
        } : null),
    });
    const filter = createComObject('{E436EBB5-524F-11CE-9F53-0020AF0BA770}', define());
    /** @param {any} object @param {string} iid @param {string} name @param {number[]} args */
    const invoke = (object, iid, name, args = [])=>object.interfaceFor(iid).methods
        .find((/** @type {any} */ m)=>m.name === name).invoke(object, args);
    /** @param {number} pointer */
    const objectAt = pointer=>published[pointer - 1][0];
    /** @param {string} text */
    const wide = text=>{
        const at = host.allocate(text.length * 2 + 2);
        [...text].forEach((ch, i)=>view.setUint16(at + i * 2, ch.charCodeAt(0), true));
        return at;
    };
    return { host, view, memory, filter, invoke, objectAt, wide };
}

test('File Source has its pin once a file is loaded, offering the stream\'s type and then any',
    async()=>{
        const m = machine();
        const out = m.host.allocate(8);
        // Before Load: no file, no pin, and that is not an error.
        assert.equal(await m.invoke(m.filter, IID_IFILE_SOURCE_FILTER, 'GetCurFile', [out, 0]), 0);
        assert.equal(m.view.getUint32(out, true), 0);
        await m.invoke(m.filter, IID_IBASE_FILTER, 'EnumPins', [out]);
        const fetched = m.host.allocate(4);
        assert.equal(await m.invoke(m.objectAt(m.view.getUint32(out, true)), IID_IENUM.pins, 'Next',
            [1, out + 4, fetched]), 1, 'S_FALSE: no pin yet');

        assert.equal(await m.invoke(m.filter, IID_IFILE_SOURCE_FILTER, 'Load',
            [m.wide('C:\\nowhere.avi'), 0]), 0x80070002 | 0);
        assert.equal(await m.invoke(m.filter, IID_IFILE_SOURCE_FILTER, 'Load',
            [m.wide('C:\\film.avi'), 0]), 0);
        assert.equal(await m.invoke(m.filter, IID_IFILE_SOURCE_FILTER, 'Load',
            [m.wide('C:\\film.avi'), 0]), 0x8000ffff | 0, 'one file a filter');

        assert.equal(await m.invoke(m.filter, IID_IBASE_FILTER, 'FindPin',
            [m.wide('Output'), out]), 0);
        const pin = m.objectAt(m.view.getUint32(out, true));
        assert.equal(await m.invoke(pin, IID_IPIN, 'EnumMediaTypes', [out]), 0);
        const types = m.objectAt(m.view.getUint32(out, true));
        /** @type {string[]} */
        const seen = [];
        while (await m.invoke(types, IID_IENUM.types, 'Next', [1, out + 4, 0]) === 0)
        {
            const at = m.view.getUint32(out + 4, true);
            seen.push(`${formatGuid(m.memory.slice(at, at + 16))} ${
                formatGuid(m.memory.slice(at + 16, at + 32))}`);
        }
        assert.deepEqual(seen, [`${MEDIATYPE_STREAM} ${MEDIASUBTYPE.AVI}`,
            `${MEDIATYPE_STREAM} ${GUID_NULL}`]);

        const { guest } = m.host;
        const layout = AM_MEDIA_TYPE.at(guest.pointerSize);
        const type = m.host.allocate(layout.SIZE);
        guest.setGuid(type + layout.majortype, MEDIATYPE_STREAM);
        assert.equal(await m.invoke(pin, IID_IPIN, 'QueryAccept', [type]), 1,
            'the generic stream offer still needs a concrete subtype');
        guest.setGuid(type + layout.subtype, MEDIASUBTYPE.WAVE);
        assert.equal(await m.invoke(pin, IID_IPIN, 'QueryAccept', [type]), 0,
            'a parser can supply another stream subtype');
        guest.setGuid(type + layout.subtype, MEDIASUBTYPE.AVI);
        assert.equal(await m.invoke(pin, IID_IPIN, 'QueryAccept', [type]), 0);

        const buffer = m.host.allocate(64);
        assert.equal(await m.invoke(pin, IID_IASYNC_READER, 'SyncRead', [8, 0, 4, buffer]), 0);
        assert.equal(String.fromCharCode(...m.memory.slice(buffer, buffer + 4)), 'AVI ');
        assert.equal(await m.invoke(pin, IID_IASYNC_READER, 'SyncRead', [30, 0, 40, buffer]), 1,
            'S_FALSE: the file ended first');
        const total = m.host.allocate(16);
        assert.equal(await m.invoke(pin, IID_IASYNC_READER, 'Length', [total, total + 8]), 0);
        assert.equal(m.view.getUint32(total, true), 39, 'its whole length');
    });

test('File Source streams short reads straight into the sample and reports their actual size',
    async()=>{
        const m = machine();
        const { guest } = m.host;
        const out = m.host.allocate(8);
        await m.invoke(m.filter, IID_IFILE_SOURCE_FILTER, 'Load', [m.wide('C:\\film.avi'), 0]);
        await m.invoke(m.filter, IID_IBASE_FILTER, 'FindPin', [m.wide('Output'), out]);
        const pin = m.objectAt(guest.ptr(out));
        /** @type {import('./filesource.js').OpenFile} */
        const file = m.filter.state.state2.file;
        file.read = async()=>assert.fail('readInto available');
        file.readInto = async(offset, count, put)=>{
            assert.equal(offset, 3);
            assert.equal(count, Math.min(7, file.size - offset));
            put(Uint8Array.of(9, 8), 0);
            await Promise.resolve();
            put(Uint8Array.of(7, 6), 2);
            return 4;
        };
        const target = m.host.allocate(8);
        m.memory.fill(0xcc, target, target + 8);
        assert.equal(await m.invoke(pin, IID_IASYNC_READER, 'SyncRead', [3, 0, 7, target]), 1);
        assert.deepEqual([...m.memory.subarray(target, target + 5)], [9, 8, 7, 6, 0xcc]);
        const sample = m.host.allocate(4);
        const methods = m.host.allocate(13 * 4);
        guest.setPtr(sample, methods);
        for (const slot of [1, 2, 3, 4, 5, 12])
        {
            guest.setPtr(methods + slot * 4, slot);
        }
        let actual = -1;
        let capacity = 8;
        let start = 3;
        let refs = 0;
        m.host.callGuest = async(slot, [, first, second])=>{
            switch (slot)
            {
                case 3: guest.setPtr(first, target); break;
                case 4: return capacity;
                case 1: refs++; break;
                case 2: refs--; break;
                case 5:
                    guest.set64(first, start * 10000000);
                    guest.set64(second, (start + 7) * 10000000);
                    break;
                case 12: actual = first; break;
                default: assert.fail('unexpected sample method');
            }
            return 0;
        };
        m.memory.fill(0xcc, target, target + 8);
        assert.equal(await m.invoke(pin, IID_IASYNC_READER, 'SyncReadAligned', [sample]), 1);
        assert.equal(actual, 4);
        assert.deepEqual([...m.memory.subarray(target, target + 5)], [9, 8, 7, 6, 0xcc]);
        start = file.size + 1;
        assert.equal(await m.invoke(pin, IID_IASYNC_READER, 'Request', [sample, 17]) >>> 0,
            0x80070026, 'there is no read to wait for');
        assert.equal(refs, 0);
        assert.equal(await m.invoke(pin, IID_IASYNC_READER, 'WaitForNext', [0, out, out + 4])
            >>> 0, 0x8004022e);
        assert.equal(await m.invoke(pin, IID_IASYNC_READER, 'SyncReadAligned', [sample]), 0);
        assert.equal(actual, 0);
        start = 3;
        const size = file.size;
        file.size = 7;
        assert.equal(await m.invoke(pin, IID_IASYNC_READER, 'Request', [sample, 42]), 0);
        assert.equal(refs, 1);
        assert.equal(await m.invoke(pin, IID_IASYNC_READER, 'WaitForNext', [0, out, out + 4]), 0);
        assert.equal(guest.ptr(out), sample);
        assert.equal(guest.ptr(out + 4), 42);
        assert.equal(actual, 4);
        assert.equal(refs, 0);
        file.size = size;
        capacity = 3;
        m.memory.fill(0xcc, target, target + 8);
        assert.equal(await m.invoke(pin, IID_IASYNC_READER, 'SyncReadAligned', [sample]),
            0x8004020d | 0);
        assert.equal(m.memory[target], 0xcc);
        assert.equal(await m.invoke(pin, IID_IASYNC_READER, 'SyncRead', [0, -1, 7, target]),
            0x80070057 | 0);
    });

test('a legacy File Source reader caps each request and also respects a short read', async()=>{
    const m = machine(1 << 18);
    const out = m.host.allocate(8);
    await m.invoke(m.filter, IID_IFILE_SOURCE_FILTER, 'Load', [m.wide('C:\\film.avi'), 0]);
    await m.invoke(m.filter, IID_IBASE_FILTER, 'FindPin', [m.wide('Output'), out]);
    const pin = m.objectAt(m.host.guest.ptr(out));
    /** @type {import('./filesource.js').OpenFile} */
    const file = m.filter.state.state2.file;
    file.size = 0x20000;
    file.read = async(offset, count)=>{
        assert.ok(count <= 0x10000);
        return new Uint8Array(offset === 0 ? count : 5).fill(offset === 0 ? 1 : 2);
    };
    const target = m.host.allocate(file.size);
    assert.equal(await m.invoke(pin, IID_IASYNC_READER, 'SyncRead', [0, 0, file.size, target]), 1);
    assert.deepEqual([...m.memory.subarray(target + 0xffff, target + 0x10006)],
        [1, 2, 2, 2, 2, 2, 0]);
});

test('a timed-out reader leaves the next sample for the first live wait', async()=>{
    const m = machine();
    const out = m.host.allocate(24);
    await m.invoke(m.filter, IID_IFILE_SOURCE_FILTER, 'Load', [m.wide('C:\\film.avi'), 0]);
    await m.invoke(m.filter, IID_IBASE_FILTER, 'FindPin', [m.wide('Output'), out]);
    const pin = m.objectAt(m.view.getUint32(out, true));
    /** @param {number} ms @param {number} at */
    const wait = (ms, at)=>m.invoke(pin, IID_IASYNC_READER, 'WaitForNext', [ms, at, at + 4]);
    assert.equal(await wait(1, out), 0x8004022e | 0);
    const first = wait(0xffffffff, out);
    const second = wait(0xffffffff, out + 8);
    const sample = m.host.allocate(8);
    assert.equal(await m.invoke(pin, IID_IASYNC_READER, 'Request', [sample, 42]), 0);
    await new Promise(done=>setImmediate(done));
    assert.equal(m.view.getUint32(out, true), sample);
    assert.equal(m.view.getUint32(out + 4, true), 42);
    assert.equal(await first, 0);
    assert.equal(await m.invoke(pin, IID_IASYNC_READER, 'BeginFlush'), 0);
    assert.equal(await second, 0x80040227 | 0);
    assert.equal(m.filter.state.state2.waiting.length, 0);
});
