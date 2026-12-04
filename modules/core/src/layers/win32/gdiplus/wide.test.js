/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GDI+ in a 64-bit process whose memory lies past 4 GiB: every pointer it
 * reads or hands out is eight bytes and whole, where an address cut to its
 * low dword reaches nothing and a handle written as a dword leaves the upper
 * one as it was.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gdiplusMachine } from './machine.fixture.js';
import { encodePng } from '../user32/png.fixture.js';

const Ok = 0;
const ARGB32 = 0x26200a;
const HIGH = 2 ** 32;

/** @param {Record<string, any>} [more] */
const wide = (more = {})=>gdiplusMachine(more, { pointerSize: 8, at: HIGH });

/**
 * A slot for a pointer-sized out, its upper dword planted with ones a dword
 * write would leave.
 *
 * @param {ReturnType<typeof gdiplusMachine>} m
 */
const out = m=>{
    const at = m.slot(8);
    m.guest.set32(at + 4, 0xffffffff);
    return at;
};

test('in a 64-bit process the DIB section\'s pixels and the handles answered are whole', ()=>{
    /** @type {ReturnType<typeof gdiplusMachine>} */
    let m;
    let bits = 0;
    /** @param {string} name @param {number[]} args */
    const gdi32 = (name, args)=>{
        if (name === 'CreateDIBSection')
        {
            m.guest.setPtr(args[3], bits);
            return 0x77;
        }
        return name === 'CreateCompatibleDC' ? 0x55 : name === 'CreateRectRgn' ? 0x99 : 1;
    };
    m = wide({ gdi32 });
    bits = m.slot(16);
    const bitmap = m.make('GdipCreateBitmapFromScan0', [1, 1, 0, ARGB32, 0]);
    assert.equal(m.call('GdipBitmapSetPixel', [bitmap, 0, 0, 0xff102030]), Ok);
    const hbm = out(m);
    assert.equal(m.call('GdipCreateHBITMAPFromBitmap', [bitmap, hbm, 0]), Ok);
    assert.equal(m.guest.ptr(hbm), 0x77, 'HBITMAP, eight bytes');
    assert.deepEqual([...m.guest.snapshot(bits, 4)], [0x30, 0x20, 0x10, 0xff],
        'the pixels where the section\'s pointer says, past 4 GiB');

    const graphics = m.make('GdipGetImageGraphicsContext', [bitmap]);
    const hdc = out(m);
    assert.equal(m.call('GdipGetDC', [graphics, hdc]), Ok);
    assert.equal(m.guest.ptr(hdc), 0x55, 'HDC, eight bytes');
    assert.equal(m.call('GdipReleaseDC', [graphics, 0x55]), Ok);

    const region = m.make('GdipCreateRegionRectI', [m.dwords([0, 0, 4, 4])]);
    const hrgn = out(m);
    assert.equal(m.call('GdipGetRegionHRgn', [region, graphics, hrgn]), Ok);
    assert.equal(m.guest.ptr(hrgn), 0x99, 'HRGN, eight bytes');
});

test('in a 64-bit process an image is read from an IStream through its eight-byte vtable',
    async()=>{
        const png = encodePng({ width: 1, height: 1, read: ()=>0x00ff00 });
        const READ = 0x7000_1234_5000;
        /** @type {number[][]} */
        const calls = [];
        const m = wide({
            callGuest: async(/** @type {number} */ entry, /** @type {number[]} */ args)=>{
                calls.push([entry, args[0]]);
                const [, into, room, got] = args;
                const given = calls.length === 1 ? png.subarray(0, room) : new Uint8Array(0);
                m.guest.setBytes(into, given);
                m.guest.set32(got, given.length);
                return 0;
            },
        });
        // The stream: its vtable pointer, and Read in slot 3.
        const vtable = m.slot(8 * 4);
        m.guest.setPtr(vtable + 3 * 8, READ);
        const stream = m.slot(8);
        m.guest.setPtr(stream, vtable);
        const image = out(m);
        // Decoded where the stream put it: the image is never taken out to the host.
        const { snapshot } = m.guest;
        m.guest.snapshot = ()=>assert.fail('the stream taken out to the host');
        assert.equal(await m.call('GdipCreateBitmapFromStream', [stream, image]), Ok);
        m.guest.snapshot = snapshot;
        assert.deepEqual(calls[0], [READ, stream], 'IStream::Read, whole, on the stream whole');
        const width = m.slot(4);
        m.call('GdipGetImageWidth', [m.guest.ptr(image), width]);
        assert.equal(m.u32(width), 1);
    });

test('in a 64-bit process the codecs\' strings and the families listed are whole pointers', ()=>{
    const m = wide();
    const count = m.slot(4);
    const size = m.slot(4);
    assert.equal(m.call('GdipGetImageDecodersSize', [count, size]), Ok);
    const codecs = m.slot(m.u32(size));
    assert.equal(m.call('GdipGetImageDecoders', [m.u32(count), m.u32(size), codecs]), Ok);
    // ImageCodecInfo: two GUIDs, then CodecName's pointer.
    const name = m.guest.ptr(codecs + 32);
    assert.ok(name > codecs && name < codecs + m.u32(size), 'in the caller\'s buffer');
    assert.match(m.guest.wstr(name), /^Built-in \w+ Codec$/);

    const collection = m.make('GdipNewInstalledFontCollection', []);
    const families = m.slot(8 * 2);
    m.guest.set32(families + 4, 0xffffffff);
    m.guest.set32(families + 12, 0xffffffff);
    const found = m.slot(4);
    assert.equal(m.call('GdipGetFontCollectionFamilyList', [collection, 2, families, found]), Ok);
    assert.equal(m.u32(found), 2);
    const [first, second] = [m.guest.ptr(families), m.guest.ptr(families + 8)];
    assert.ok(first !== 0 && second !== 0 && first !== second, 'two families at eight bytes each');
    const named = m.slot(64);
    assert.equal(m.call('GdipGetFamilyName', [second, named, 0]), Ok);
    assert.notEqual(m.guest.wstr(named), '');
});
