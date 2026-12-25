/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The standard picture against Wine's olepicture.c expectations: what
 * OleCreatePictureIndirect wraps, what OleLoadPicture reads out of a stream,
 * the HIMETRIC size at 96 pixels an inch, Render's upright source rectangle,
 * and a handle the picture owns given back with it.
 */

import { trackedRun } from '../../../system/byte-range.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FLAT, block, encode } from '../../media/internal/jpeg.fixture.js';
import { createAdapter } from './objects.js';
import {
    CTL_E_INVALIDPICTURE, IID_IPICTURE, IID_IPICTUREDISP, PICTYPE, createPictureObjects,
} from './picture.js';
import { guestOver } from '../common/guest.fixture.js';
import { liesIn } from '../../../system/buffer-now.js';

const S_OK = 0;
const E_NOINTERFACE = 0x80004002 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const DESC = 0x100;
const OUT = 0x200;
const SCRATCH = 0x300;
const STREAM = 0x400;
const HBITMAP = 0x5000;
const SECTION_BITS = 0x80000;

/**
 * Pictures over fake guest memory, GDI and user32 that record their calls,
 * and a stream whose Read and Write are fake guest methods.
 *
 * @param {Uint8Array} [streamBytes]
 * @param {4 | 8} [width]  the process's: its stream's methods past 4 GiB at 8
 */
function setup(streamBytes = new Uint8Array(0), width = 4, failWrite = false, failMask = false){
    const bytes = new Uint8Array(0x100000);
    const view = new DataView(bytes.buffer);
    let next = 0x20000;
    let lastEnd = 0;
    /** @type {Set<number>} */
    const held = new Set();
    /** @type {any[][]} */
    const calls = [];
    /** @type {any[]} */
    const published = [];
    /** @type {string[]} */
    const said = [];
    let streamAt = 0;
    /** The BITMAPINFO headers sections were made with. @type {Uint8Array[]} */
    const sections = [];
    /** @type {number[]} */
    const written = [];
    // The stream's vtable: QueryInterface, AddRef, Release, Read, Write.
    const guest = guestOver(bytes, width);
    const read = width === 8 ? 0x1_0000_7003 : 0x7003;
    guest.setPtr(STREAM, STREAM + 0x10);
    guest.setPtr(STREAM + 0x10 + 3 * width, read);
    guest.setPtr(STREAM + 0x10 + 4 * width, read + 1);
    const pictures = createPictureObjects({
        guest,
        allocate: size=>{
            const at = next;
            next += (size + 15) & ~15;
            held.add(at);
            lastEnd = at + size;
            return at;
        },
        free: address=>{
            assert.ok(held.delete(address), 'only what was allocated is freed');
        },
        gdi32: (name, args)=>{
            calls.push([name, ...args]);
            if (name === 'GetObjectW')
            {
                assert.equal(args[1], width === 8 ? 32 : 24);
                // BITMAP: bmType, bmWidth 32, bmHeight 16.
                guest.set16(args[2] + 16, 1);
                guest.set16(args[2] + 18, args[0] === HBITMAP + 2 ? 24 : 1);
                view.setInt32(args[2] + 4, 32, true);
                view.setInt32(args[2] + 8, 16, true);
                return args[1];
            }
            if (name === 'GetEnhMetaFileBits')
            {
                if (args[1])
                {
                    bytes.set([1, 2, 3, 4], args[2]);
                }
                return 4;
            }
            if (name === 'GetDIBits')
            {
                if (failMask && args[1] === HBITMAP + 1)
                {
                    throw new Error('mask read failed');
                }
                bytes[args[4]] = args[1] === HBITMAP + 2 ? 0x11 : 0x22;
                return args[3];
            }
            if (name === 'CreateDIBSection')
            {
                // The section's bits, where the caller is told they are.
                assert.ok(args[3] + width <= lastEnd, 'room for the entire bits pointer');
                guest.setPtr(args[3], SECTION_BITS);
                sections.push(bytes.slice(args[1], args[1] + 48));
                return HBITMAP + 2;
            }
            return name === 'CreateDIBitmap' ? HBITMAP + 1 : name === 'CreateCompatibleDC'
                ? 0x77 : 1;
        },
        user32: (name, args)=>{
            calls.push([name, ...args]);
            if (name === 'GetIconInfo')
            {
                const mask = args[1] + (width === 8 ? 16 : 12);
                assert.ok(mask + width * 2 <= lastEnd);
                guest.setIptr(mask, HBITMAP + 1);
                guest.setIptr(mask + width, HBITMAP + 2);
            }
            return name === 'GetDC' ? 0x66 : name === 'GetSystemMetrics' ? 32 : 1;
        },
        publish: (object, id)=>{
            published.push({ object, id });
            return 0x9000 + published.length * 0x10;
        },
        adapt: (state, interfaces, destroy)=>createAdapter(state, interfaces, destroy),
        call: async(entry, args)=>{
            if (entry === read)
            {
                const [, buffer, wanted, readOut] = args;
                assert.equal(readOut % 4, 0);
                const piece = streamBytes.subarray(streamAt, streamAt + wanted);
                bytes.set(piece, buffer);
                streamAt += piece.length;
                view.setUint32(readOut, piece.length, true);
                return S_OK;
            }
            const [, buffer, count] = args;
            assert.equal(entry, read + 1, 'Write');
            calls.push(['Write', buffer, count]);
            if (failWrite)
            {
                throw new Error('Write rejected');
            }
            written.push(...bytes.subarray(buffer, buffer + count));
            return S_OK;
        },
        callerThread: ()=>null,
        divergence: (api, detail)=>said.push(`${api}: ${detail}`),
    });
    /**
     * A method of the last object published, by name, called as the guest would.
     *
     * @param {string} iid @param {string} name @param {number[]} args
     */
    const method = (iid, name, ...args)=>{
        const object = published[published.length - 1].object;
        const entry = object.interfaceFor(iid).methods.find((/** @type {any} */ m)=>m.name === name);
        return entry.invoke(object, args);
    };
    return { pictures, guest, view, bytes, calls, published, method, said, written,
        held, sections };
}

test('a bitmap is wrapped at its size in HIMETRIC, and drawn upright from the source'
    + ' rectangle a program names', async()=>{
    const { pictures, view, calls, published, method, held } = setup();
    view.setUint32(DESC, 16, true);
    view.setInt32(DESC + 4, PICTYPE.BITMAP, true);
    view.setUint32(DESC + 8, HBITMAP, true);
    assert.equal(pictures.create(DESC, IID_IPICTURE, true, OUT), S_OK);
    assert.equal(view.getUint32(OUT, true), published.length * 0x10 + 0x9000);
    method(IID_IPICTURE, 'get_Type', SCRATCH);
    assert.equal(view.getInt16(SCRATCH, true), PICTYPE.BITMAP);
    method(IID_IPICTURE, 'get_Handle', SCRATCH);
    assert.equal(view.getUint32(SCRATCH, true), HBITMAP);
    method(IID_IPICTURE, 'get_Width', SCRATCH);
    const width = view.getInt32(SCRATCH, true);
    method(IID_IPICTURE, 'get_Height', SCRATCH);
    const height = view.getInt32(SCRATCH, true);
    assert.deepEqual([width, height], [847, 423], '32 by 16 pixels at 96 an inch');
    calls.length = 0;
    assert.equal(await method(IID_IPICTURE, 'Render', 0x55, 10, 20, 64, 32, 0, height, width,
        -height, 0), S_OK);
    assert.deepEqual(calls.find(call=>call[0] === 'StretchBlt'),
        ['StretchBlt', 0x55, 10, 20, 64, 32, 0x77, 0, 0, 32, 16, 0x00cc0020],
        'the whole bitmap, top row first');
    assert.equal(method(IID_IPICTURE, 'Render', 0x55, 10, 20, 0, 32, 0, height, width, -height,
        0), E_INVALIDARG);
    calls.length = 0;
    published[published.length - 1].object.release();
    assert.deepEqual(calls, [['DeleteObject', HBITMAP]], 'an owned handle goes with it');
    assert.equal(held.size, 0);
});

test('NULL is an uninitialised picture; an interface it has not is refused', ()=>{
    const { pictures, view, method } = setup();
    assert.equal(pictures.create(0, IID_IPICTUREDISP, false, OUT), S_OK);
    const result = new Uint8Array(view.buffer, SCRATCH, 17);
    result.fill(0xcc);
    method(IID_IPICTUREDISP, 'Invoke', 3, 0, 0, 2, 0, SCRATCH, 0, 0);
    assert.deepEqual([...result.subarray(2, 8)], Array(6).fill(0));
    assert.deepEqual([...result.subarray(12)], [0, 0, 0, 0, 0xcc]);
    assert.deepEqual([view.getUint16(SCRATCH, true), view.getInt32(SCRATCH + 8, true)],
        [2, PICTYPE.UNINITIALIZED], 'Type through the dispinterface: a VT_I2');
    assert.equal(pictures.create(0, '{00000001-0000-0000-C000-000000000046}', false, OUT),
        E_NOINTERFACE);
    assert.equal(view.getUint32(OUT, true), 0);
});

/** A 2 by 1 BMP, 24 bits a pixel, rows padded to 8 bytes. */
function bmp(){
    const file = new Uint8Array(62);
    const view = new DataView(file.buffer);
    file.set([0x42, 0x4d]);
    view.setUint32(2, file.length, true);
    view.setUint32(10, 54, true);
    view.setUint32(14, 40, true);
    view.setInt32(18, 2, true);
    view.setInt32(22, 1, true);
    view.setUint16(26, 1, true);
    view.setUint16(28, 24, true);
    return file;
}

test('GIF sections use indexed bottom-up rows with zeroed unused bits and RGBQUADs', ()=>{
    for (const [size, depth] of [[0, 1], [1, 4], [4, 8]])
    {
        const palette = new Uint8Array((2 << size) * 3);
        palette.set([1, 2, 3, 4, 5, 6]);
        // Two 1-pixel rows, indices 0 and 1 (clear, 0, 1, end).
        const gif = Uint8Array.of(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 2, 0,
            0x80 | size, 0, 0, ...palette, 0x2c, 0, 0, 0, 0, 1, 0, 2, 0, 0,
            2, 2, 0x44, 0x0a, 0, 0x3b);
        const { pictures, sections, bytes, held } = setup(undefined, 8);
        bytes.fill(0xcc, SECTION_BITS, SECTION_BITS + 9);
        assert.equal(pictures.fromFile(gif, IID_IPICTURE, OUT), S_OK);
        assert.equal(sections[0][14], depth);
        assert.deepEqual([...sections[0].subarray(40)], [3, 2, 1, 0, 6, 5, 4, 0]);
        assert.deepEqual([...bytes.subarray(SECTION_BITS, SECTION_BITS + 9)],
            [1 << (8 - depth), 0, 0, 0, 0, 0, 0, 0, 0xcc]);
        assert.equal(held.size, 0);
    }
});

test('a split GIF keeps its palette in the source file after decoding', ()=>{
    const gif = Uint8Array.of(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 2, 0,
        0x80, 0, 0, 1, 2, 3, 4, 5, 6, 0x2c, 0, 0, 0, 0, 1, 0, 2, 0, 0,
        2, 2, 0x44, 0x0a, 0, 0x3b);
    const { guest, pictures, sections, bytes } = setup();
    const base = 0x18000;
    bytes.set(gif, base + 8);
    guest.contiguous = ()=>null;
    const snapshot = guest.snapshot;
    /** @type {Uint8Array | undefined} */
    let codec;
    guest.snapshot = (at, count, into)=>{
        const result = snapshot(at, count, into);
        if (count === gif.length)
        {
            codec = result;
        }
        return result;
    };
    const made = guest.writeInto;
    guest.writeInto = (at, count, make, unit)=>{
        codec?.fill(0);
        made(at, count, make, unit);
    };
    assert.equal(pictures.fromHeap(base, gif.length, IID_IPICTURE, OUT), S_OK);
    assert.deepEqual([...sections[0].subarray(40)], [3, 2, 1, 0, 6, 5, 4, 0]);
});

test('JPEG samples become bottom-up BGR across bands with clean padding', ()=>{
    const width = 257;
    const height = 89;
    const components = [0, 0, 80].map((dc, channel)=>({ h: 1, v: 1,
        blocks: Array.from({ length: 33 * 12 }, (_, i)=>
            block(dc + (channel === 0 && i < 33 ? 80 : 0))) }));
    const file = encode({ width, height, components, quant: FLAT });
    const { pictures, sections, bytes, held } = setup(undefined, 8);
    const stride = 772;
    bytes.fill(0xcc, SECTION_BITS, SECTION_BITS + height * stride + 1);
    assert.equal(pictures.fromFile(file, IID_IPICTURE, OUT), S_OK);
    assert.equal(sections[0][14], 24);
    for (let y = 0; y < height; y++)
    {
        const last = SECTION_BITS + (height - y) * stride - 4;
        const grey = y < 8 ? 138 : 128;
        assert.deepEqual([...bytes.subarray(last, last + 4)], [grey, grey - 7, grey + 14, 0]);
        assert.equal(bytes[last - 2], grey - 7);
    }
    assert.equal(bytes[SECTION_BITS + height * stride], 0xcc);
    assert.equal(held.size, 0);
});

test('JPEG with four channels applies the black component before writing BGR', ()=>{
    const components = [10, 20, 30, 40].map(dc=>({ h: 1, v: 1, blocks: [block(dc * 8)] }));
    const file = encode({ width: 8, height: 8, quant: FLAT, components });
    const { pictures, bytes } = setup();
    assert.equal(pictures.fromFile(file, IID_IPICTURE, OUT), S_OK);
    assert.deepEqual([...bytes.subarray(SECTION_BITS, SECTION_BITS + 3)], [104, 98, 91]);
});

test('RLE uses the same block for both headers and preserves its compressed input', ()=>{
    const file = new Uint8Array(71);
    file.set(bmp());
    const full = new DataView(file.buffer);
    full.setUint32(2, file.length, true);
    full.setUint32(10, 62, true);
    const header = new DataView(file.buffer, 14);
    header.setUint32(32, 2, true);
    header.setUint16(14, 8, true);
    header.setUint32(16, 1, true);
    header.setUint32(20, 8, true);
    file.set([2, 1, 0, 0, 0, 1], 62);
    const { pictures, sections, calls, bytes, held } = setup(undefined, 8);
    assert.equal(pictures.fromFile(file, IID_IPICTURE, OUT), S_OK);
    const create = calls.find(([name])=>name === 'CreateDIBSection');
    const copy = calls.find(([name])=>name === 'SetDIBits');
    assert.ok(create && copy);
    assert.equal(create[2], copy[6]);
    assert.equal(create[4] % 8, 0);
    assert.deepEqual([...sections[0].subarray(16, 24)], Array(8).fill(0));
    assert.deepEqual(bytes.subarray(copy[6], copy[6] + 57), file.subarray(14));
    assert.equal(held.size, 0);
});

test('a BMP in a stream is a DIB section of its own format, and saved as it came', async()=>{
    const file = bmp();
    file.set([1, 2, 3, 4, 5, 6], 54);
    const { pictures, view, bytes, calls, method, written, held, sections,
        published, guest } = setup(file);
    guest.contiguous = ()=>null;
    guest.snapshot = ()=>assert.fail('an uncompressed bitmap needs no codec placement');
    assert.equal(await pictures.load(STREAM, 0, IID_IPICTURE, OUT), S_OK);
    assert.ok(!calls.some(call=>call[0] === 'CreateDIBitmap'), 'no bitmap of the screen\'s format');
    assert.deepEqual([...sections[0].subarray(0, 40)], [...file.subarray(14, 54)],
        'the file\'s own BITMAPINFOHEADER');
    assert.deepEqual([...bytes.subarray(SECTION_BITS, SECTION_BITS + 8)], [...file.subarray(54)],
        'and its bits');
    method(IID_IPICTURE, 'get_Handle', SCRATCH);
    assert.equal(view.getUint32(SCRATCH, true), HBITMAP + 2);
    method(IID_IPICTURE, 'get_Width', SCRATCH);
    assert.equal(view.getInt32(SCRATCH, true), 53, '2 pixels');
    assert.equal(await method(IID_IPICTURE, 'SaveAsFile', STREAM, 1, SCRATCH), S_OK);
    assert.deepEqual(written, [...file]);
    assert.equal(view.getUint32(SCRATCH, true), file.length);
    assert.equal(held.size, 1, 'the original is the live guest block');
    const original = published[0].object.state.source;
    assert.equal(calls.find(([name])=>name === 'Write')?.[1], original.start);
    published[0].object.release();
    assert.equal(held.size, 0);
});

/** @param {Uint8Array} image @param {number} times @returns {Uint8Array} */
const savedHeaders = (image, times)=>{
    const saved = new Uint8Array(8 * times + image.length);
    const view = new DataView(saved.buffer);
    for (let at = 0; at < 8 * times; at += 8)
    {
        view.setUint32(at, 0x0000746c, true);
        view.setUint32(at + 4, image.length, true);
    }
    saved.set(image, 8 * times);
    return saved;
};

test('headers one after another are read past to the last, whose size says how much is the'
    + ' picture, whatever size the caller gave', async()=>{
    const file = bmp();
    const { pictures, sections } = setup(savedHeaders(file, 3));
    assert.equal(await pictures.load(STREAM, 8, IID_IPICTURE, OUT), S_OK);
    assert.equal(sections.length, 1, 'the BMP after three headers');
});

test('an odd picture size crossing a read block preserves its first and last bytes', async()=>{
    const file = new Uint8Array(0x10013);
    file.set(bmp());
    file[file.length - 1] = 0x7d;
    const { pictures, method, written } = setup(file);
    assert.equal(await pictures.load(STREAM, file.length, IID_IPICTURE, OUT), S_OK);
    const persist = '{00000109-0000-0000-C000-000000000046}';
    assert.equal(await method(persist, 'Save', STREAM, 1), S_OK);
    assert.deepEqual(written, [...savedHeaders(file, 1)]);
});

test('a picture takes an owned read but never keeps unrelated file bytes', ()=>{
    const file = bmp();
    const { pictures, published, guest } = setup();
    const run = guest.run;
    delete guest.run;
    assert.equal(pictures.fromFile(file, IID_IPICTURE, OUT, true), S_OK);
    assert.equal(published[0].object.state.original, file);
    guest.run = run;
    const wrapped = savedHeaders(file, 1);
    assert.equal(pictures.fromFile(wrapped, IID_IPICTURE, OUT, true), S_OK);
    const retained = published[1].object.state.original;
    assert.notEqual(retained.buffer, wrapped.buffer);
    assert.deepEqual(retained, file);
    for (const entry of published)
    {
        entry.object.release();
    }
});

test('a picture owns the file it saves when the caller supplied a Buffer view', async()=>{
    const file = bmp();
    const storage = Buffer.alloc(file.length + 2);
    const borrowed = storage.subarray(1, 1 + file.length);
    borrowed.set(file);
    const { pictures, method, written } = setup();
    assert.equal(pictures.fromFile(borrowed, IID_IPICTURE, OUT), S_OK);
    storage.fill(0);
    assert.equal(await method(IID_IPICTURE, 'SaveAsFile', STREAM, 1, SCRATCH), S_OK);
    assert.deepEqual(written, [...file]);
});

test('a rejected picture Write releases its header and data block', async()=>{
    const file = bmp();
    const { pictures, method, held } = setup(file, 4, true);
    assert.equal(await pictures.load(STREAM, file.length, IID_IPICTURE, OUT), S_OK);
    const before = new Set(held);
    const persist = '{00000109-0000-0000-C000-000000000046}';
    await assert.rejects(method(persist, 'Save', STREAM, 1), /Write rejected/);
    assert.deepEqual(held, before);
});

test('a saved picture with nothing in it is an empty picture', async()=>{
    const { pictures, view, method } = setup(savedHeaders(new Uint8Array(0), 1));
    assert.equal(await pictures.load(STREAM, 0, IID_IPICTURE, OUT), S_OK);
    method(IID_IPICTURE, 'get_Type', SCRATCH);
    assert.equal(view.getInt16(SCRATCH, true), PICTYPE.NONE);
});

test('in a 64-bit process a stream\'s Read and Write are its methods at a slot of eight, whole',
    async()=>{
        const IID_IPERSISTSTREAM = '{00000109-0000-0000-C000-000000000046}';
        const saved = savedHeaders(new Uint8Array(0), 1);
        const { pictures, view, method, written } = setup(saved, 8);
        assert.equal(await pictures.load(STREAM, 0, IID_IPICTURE, OUT), S_OK);
        method(IID_IPICTURE, 'get_Type', SCRATCH);
        assert.equal(view.getInt16(SCRATCH, true), PICTYPE.NONE);
        assert.equal(await method(IID_IPERSISTSTREAM, 'Save', STREAM, 1), S_OK);
        assert.deepEqual(written, [...saved]);
    });

test('a GIF is an indexed DIB section as deep as its colour table needs', async()=>{
    // 1 by 1, a two-entry global table (black, white), the one pixel index 1.
    const gif = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 1, 0, 1, 0, 0x80, 0, 0,
        0, 0, 0, 0xff, 0xff, 0xff, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4c, 0x01, 0, 0x3b]);
    const { pictures, bytes, sections } = setup(gif);
    assert.equal(await pictures.load(STREAM, 0, IID_IPICTURE, OUT), S_OK);
    const header = new DataView(sections[0].buffer);
    assert.deepEqual([header.getUint16(14, true), header.getUint32(32, true)], [1, 2],
        'one bit a pixel, two colours');
    assert.deepEqual([...sections[0].subarray(40, 48)], [0, 0, 0, 0, 0xff, 0xff, 0xff, 0],
        'the table as RGBQUADs');
    assert.equal(bytes[SECTION_BITS], 0x80, 'the pixel is index 1, the row\'s top bit');
});

test('IPersistStream saves a picture after its header and loads one back; GetSizeMax counts'
    + ' both', async()=>{
    const IID_IPERSISTSTREAM = '{00000109-0000-0000-C000-000000000046}';
    const file = bmp();
    const { pictures, view, method, written, sections } = setup(savedHeaders(file, 1));
    assert.equal(await pictures.load(STREAM, 0, IID_IPICTURE, OUT), S_OK);
    assert.equal(method(IID_IPERSISTSTREAM, 'GetSizeMax', SCRATCH), S_OK);
    assert.equal(view.getUint32(SCRATCH, true), 8 + file.length);
    assert.equal(method(IID_IPERSISTSTREAM, 'GetSizeMax', 0), E_INVALIDARG);
    assert.equal(await method(IID_IPERSISTSTREAM, 'Save', STREAM, 1), S_OK);
    assert.deepEqual(written, [...savedHeaders(file, 1)]);
    method(IID_IPERSISTSTREAM, 'GetClassID', SCRATCH);
    assert.equal(view.getUint32(SCRATCH, true), 0x0be35204, 'CLSID_StdPicture');
    assert.equal(sections.length, 1);
});

test('SaveAsFile writes colour and mask from both widths of ICONINFO', async()=>{
    for (const width of /** @type {const} */ ([4, 8]))
    {
        const { pictures, view, method, written, calls, held } = setup(undefined, width);
        view.setUint32(DESC, 16, true);
        view.setInt32(DESC + 4, PICTYPE.ICON, true);
        view.setUint32(DESC + 8, 0x7788, true);
        assert.equal(pictures.create(DESC, IID_IPICTURE, false, OUT), S_OK);
        assert.equal(await method(IID_IPICTURE, 'SaveAsFile', STREAM, 1, SCRATCH), S_OK);
        assert.deepEqual(written.slice(0, 9), [0, 0, 1, 0, 1, 0, 32, 16, 0]);
        const write = calls.find(([name])=>name === 'Write');
        assert.ok(write);
        assert.deepEqual(calls.filter(([op])=>op === 'GetDIBits').map(c=>c[5]),
            [write[1] + 62, write[1] + 62 + 32 * 16 * 3]);
        assert.equal(written[22 + 8], 32);
        assert.equal(written[22 + 40], 0x11);
        assert.equal(written[22 + 40 + 32 * 16 * 3], 0x22);
        assert.equal(written.length, 22 + 40 + 32 * 16 * 3 + 4 * 16);
        assert.equal(view.getUint32(SCRATCH, true), written.length);
        assert.deepEqual(calls.filter(([op])=>op === 'DeleteObject').map(c=>c[1]),
            [HBITMAP + 1, HBITMAP + 2]);
        assert.equal(held.size, 0);
    }
});

test('GetSizeMax needs no bitmap bits, and failing to write a generated ICO frees it', async()=>{
    const persist = '{00000109-0000-0000-C000-000000000046}';
    const { pictures, view, method, calls, held } = setup(undefined, 8, true);
    view.setUint32(DESC, 16, true);
    view.setInt32(DESC + 4, PICTYPE.ICON, true);
    view.setUint32(DESC + 8, 0x7788, true);
    assert.equal(pictures.create(DESC, IID_IPICTURE, false, OUT), S_OK);
    assert.equal(method(persist, 'GetSizeMax', SCRATCH), S_OK);
    const size = view.getUint32(SCRATCH, true);
    assert.equal(size, 8 + 22 + 40 + 32 * 16 * 3 + 4 * 16);
    assert.ok(!calls.some(([op])=>op === 'GetDIBits'));
    assert.equal(held.size, 0);
    await assert.rejects(method(persist, 'Save', STREAM, 1), /Write rejected/);
    const write = calls.find(([op])=>op === 'Write');
    assert.ok(write);
    assert.equal(write[2], size);
    assert.equal(view.getUint32(write[1] + 4, true), size - 8);
    assert.equal(held.size, 0);
});

test('an exception reading the mask releases the DC, handles and pending stream block', ()=>{
    const { pictures, view, method, calls, held } = setup(undefined, 4, false, true);
    view.setUint32(DESC, 16, true);
    view.setInt32(DESC + 4, PICTYPE.ICON, true);
    view.setUint32(DESC + 8, 0x7788, true);
    assert.equal(pictures.create(DESC, IID_IPICTURE, false, OUT), S_OK);
    assert.throws(()=>method(IID_IPICTURE, 'SaveAsFile', STREAM, 1, SCRATCH), /mask read/);
    assert.equal(calls.filter(([op])=>op === 'ReleaseDC').length, 1);
    assert.equal(calls.filter(([op])=>op === 'DeleteObject').length, 2);
    assert.ok(!calls.some(([op])=>op === 'Write'));
    assert.equal(held.size, 0);
});

test('the EMF records are read directly into the block sent to Write', async()=>{
    const { pictures, view, method, calls, held, written } = setup();
    view.setUint32(DESC, 16, true);
    view.setInt32(DESC + 4, PICTYPE.ENHMETAFILE, true);
    view.setUint32(DESC + 8, 0x7788, true);
    assert.equal(pictures.create(DESC, IID_IPICTURE, false, OUT), S_OK);
    assert.equal(await method(IID_IPICTURE, 'SaveAsFile', STREAM, 1, SCRATCH), S_OK);
    const read = calls.find(([name, , count])=>name === 'GetEnhMetaFileBits' && count);
    const write = calls.find(([name])=>name === 'Write');
    assert.ok(read && write);
    assert.equal(read[3], write[1]);
    assert.deepEqual(written, [1, 2, 3, 4]);
    assert.equal(held.size, 0);
});

test('a picture made from a bitmap is written as a file only when a copy is asked for',
    async()=>{
        const { pictures, view, method, written } = setup();
        view.setUint32(DESC, 16, true);
        view.setInt32(DESC + 4, PICTYPE.BITMAP, true);
        view.setUint32(DESC + 8, HBITMAP, true);
        assert.equal(pictures.create(DESC, IID_IPICTURE, false, OUT), S_OK);
        view.setInt32(SCRATCH, -1, true);
        assert.equal(await method(IID_IPICTURE, 'SaveAsFile', STREAM, 0, SCRATCH),
            0x80004005 | 0, 'no file of its own: E_FAIL');
        assert.equal(view.getInt32(SCRATCH, true), -1, 'and no size');
        assert.equal(await method(IID_IPICTURE, 'SaveAsFile', STREAM, 1, SCRATCH), S_OK);
        assert.deepEqual(written.slice(0, 2), [0x42, 0x4d], 'a BMP');
        assert.equal(view.getUint32(SCRATCH, true), written.length);
    });

test('a saved StdPicture\'s "lt" header is read past; bytes of no picture are refused, said',
    async()=>{
        const file = bmp();
        const saved = new Uint8Array(8 + file.length);
        const view = new DataView(saved.buffer);
        view.setUint32(0, 0x0000746c, true);
        view.setUint32(4, file.length, true);
        saved.set(file, 8);
        assert.equal(await setup(saved).pictures.load(STREAM, 0, IID_IPICTURE, OUT), S_OK);
        const junk = setup(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
        assert.equal(await junk.pictures.load(STREAM, 0, IID_IPICTURE, OUT),
            CTL_E_INVALIDPICTURE);
        assert.match(junk.said.join('\n'), /OleLoadPicture: 8 bytes/);
    });

test('a picture trims exclusive stream capacity and borrows shared files only during load', ()=>{
    const file = bmp();
    for (const storage of [new Uint8Array(file.length + 4096),
        new Uint8Array(new SharedArrayBuffer(file.length))])
    {
        const { pictures, published, guest } = setup();
        if (storage.buffer instanceof ArrayBuffer)
        {
            // Standalone streams may hand over their exclusive backing.
            delete guest.run;
        }
        storage.set(file);
        assert.equal(pictures.fromFile(storage.subarray(0, file.length), IID_IPICTURE, OUT, true),
            S_OK);
        const retained = published[0].object.state.original;
        assert.equal(retained.byteLength, file.length);
        if (storage.buffer instanceof SharedArrayBuffer)
        {
            // A shared input needs an exact placement in the run. The
            // backing buffer contains all the run's other allocations too.
            assert.ok(liesIn(retained, guest.run?.memory));
            assert.equal(published[0].object.state.source.bytes.length, file.length);
            assert.notEqual(retained.buffer, storage.buffer);
            storage.fill(0);
        }
        else
        {
            assert.equal(retained.buffer.byteLength, file.length);
            assert.equal(storage.byteLength, 0);
        }
        assert.deepEqual(retained, file);
        published[0].object.release();
    }
});

test('IPicture owns one run range and returns it on reload, failure and Release', async()=>{
    const run = await trackedRun();
    const file = bmp();
    const fx = setup(savedHeaders(file, 2));
    fx.guest.run = run;
    assert.equal(fx.pictures.fromFile(file, IID_IPICTURE, OUT, true), S_OK);
    const object = fx.published[0].object;
    assert.ok(liesIn(object.state.original, run.memory));
    assert.equal(run.count(), 1);
    const persist = '{00000109-0000-0000-C000-000000000046}';
    assert.equal(await fx.method(persist, 'Load', STREAM), S_OK);
    assert.equal(run.count(), 0, 'reload retired the borrowed file snapshot');
    assert.equal(fx.held.size, 1);
    const source = object.state.source;
    assert.deepEqual([...fx.guest.view(source.start, source.used)], [...file]);
    await fx.method(persist, 'Save', STREAM, 1);
    assert.equal(fx.calls.find(([name])=>name === 'Write')?.[1], source.start - 8);
    object.release();
    assert.equal(fx.held.size, 0);
    assert.equal(run.count(), 0);
    const bad = setup(new Uint8Array(17));
    bad.guest.run = run;
    assert.equal(await bad.pictures.load(STREAM, 0, IID_IPICTURE, OUT), CTL_E_INVALIDPICTURE);
    assert.equal(bad.held.size, 0);
    run.close();
});
