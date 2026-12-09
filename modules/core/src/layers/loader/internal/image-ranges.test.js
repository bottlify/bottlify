/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate between the two ways an image is mapped: laid out whole (`mapImage`)
 * and made a range at a time from its file (`imageRanges`, what a frame backed
 * by the file is filled with). Every image the tests carry, at its own base and
 * moved, made in frames in any order and in ranges whose edges cut fixups.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { parsePe } from './pe.js';
import { imageRanges, imageSource, mapImage } from './image.js';

/**
 * A file in bytes of the test's own, read by offset.
 *
 * @param {Uint8Array} file @returns {import('./image.js').FileReader}
 */
const bytesReader = file=>({
    length: file.length,
    read: (offset, into)=>{
        const piece = file.subarray(Math.min(offset, file.length), offset + into.length);
        into.set(piece);
        into.fill(0, piece.length);
        return true;
    },
});

/** A seeded generator, so a failure names a case that comes back. @param {number} seed */
const random = seed=>()=>{
    seed = (seed * 1103515245 + 12345) >>> 0;
    return seed / 2 ** 32;
};

/**
 * An image of several frames with a dense relocation directory - the fixtures are a
 * page or two with hardly a fixup: sections of any size, BSS, raw data past the
 * virtual size, a flat image aligned below a page, and fixups at every page's and
 * frame's edge, both widths.
 *
 * @param {number} seed
 */
function syntheticImage(seed){
    const next = random(seed);
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    const bits = seed % 2 === 0 ? 32 : 64;
    const flat = seed % 5 === 4;
    const sectionAlignment = flat ? 0x200 : 0x1000;
    const headers = 0x400;
    const optionalSize = bits === 64 ? 0xf0 : 0xe0;
    /** @type {{ va: number, vs: number, raw: number, rawSize: number }[]} */
    const sections = [];
    let va = flat ? headers : 0x1000;
    let raw = headers;
    for (let k = 0; k < 3 + pick(3); k++)
    {
        const vs = 0x800 + pick(0x30000);
        const bss = !flat && pick(5) === 0;
        const stored = flat ? vs : vs + pick(0x3000) - 0x1000;
        const rawSize = bss ? 0 : Math.ceil(stored / 0x200) * 0x200;
        sections.push({ va, vs: flat ? rawSize : vs, raw: bss ? 0 : raw, rawSize });
        raw += rawSize;
        va = Math.ceil((va + (flat ? rawSize : vs)) / sectionAlignment) * sectionAlignment;
        if (flat)
        {
            va = raw;
        }
    }
    const imageEnd = va;
    /** Relocation blocks, then the section that holds them. @type {number[]} */
    const reloc = [];
    for (let page = 0; page < imageEnd; page += 0x1000)
    {
        if (pick(3) === 0)
        {
            continue;
        }
        const entries = [];
        for (let k = 0; k < 1 + pick(24); k++)
        {
            const wide = bits === 64 && pick(4) !== 0;
            const edge = [0xffe, 0xffc, 0xffd, 0xff9][pick(4)];
            const offset = pick(3) === 0 ? edge : pick(0x1000);
            if (page + offset + 8 <= imageEnd)
            {
                entries.push((wide ? 10 : 3) << 12 | offset);
            }
        }
        if (entries.length % 2 === 1)
        {
            entries.push(0);
        }
        reloc.push(page, 8 + entries.length * 2, ...entries);
    }
    const relocBytes = new Uint8Array(reloc.length * 4);
    const relocView = new DataView(relocBytes.buffer);
    let at = 0;
    for (let k = 0; k < reloc.length;)
    {
        relocView.setUint32(at, reloc[k], true);
        relocView.setUint32(at + 4, reloc[k + 1], true);
        const count = (reloc[k + 1] - 8) / 2;
        for (let e = 0; e < count; e++)
        {
            relocView.setUint16(at + 8 + e * 2, reloc[k + 2 + e], true);
        }
        at += reloc[k + 1];
        k += 2 + count;
    }
    const relocSize = at;
    const relocRaw = Math.ceil(relocSize / 0x200) * 0x200;
    const relocVa = imageEnd;
    sections.push({ va: relocVa, vs: relocSize, raw, rawSize: relocRaw });
    const size = Math.ceil((relocVa + Math.max(relocSize, 1)) / sectionAlignment)
        * sectionAlignment;
    const file = new Uint8Array(raw + relocRaw);
    for (let k = headers; k < raw; k++)
    {
        file[k] = pick(256);
    }
    file.set(relocBytes.subarray(0, relocSize), raw);
    const view = new DataView(file.buffer);
    view.setUint16(0, 0x5a4d, true);
    view.setUint32(0x3c, 0x80, true);
    view.setUint32(0x80, 0x4550, true);
    view.setUint16(0x84, bits === 64 ? 0x8664 : 0x14c, true);
    view.setUint16(0x86, sections.length, true);
    view.setUint16(0x94, optionalSize, true);
    view.setUint16(0x96, bits === 64 ? 0x22 : 0x102, true);
    const optional = 0x98;
    view.setUint16(optional, bits === 64 ? 0x20b : 0x10b, true);
    view.setUint32(optional + 16, sections[0].va, true);
    if (bits === 64)
    {
        view.setBigUint64(optional + 24, 0x140000000n, true);
    }
    else
    {
        view.setUint32(optional + 28, 0x400000, true);
    }
    view.setUint32(optional + 32, sectionAlignment, true);
    view.setUint32(optional + 36, 0x200, true);
    view.setUint32(optional + 56, size, true);
    view.setUint32(optional + 60, headers, true);
    const tail = bits === 64 ? 16 : 0;
    view.setUint32(optional + 92 + tail, 16, true);
    view.setUint32(optional + 96 + tail + 5 * 8, relocVa, true);
    view.setUint32(optional + 96 + tail + 5 * 8 + 4, relocSize, true);
    sections.forEach(({ va: address, vs, raw: offset, rawSize }, k)=>{
        const entry = optional + optionalSize + k * 40;
        view.setUint32(entry + 8, vs, true);
        view.setUint32(entry + 12, address, true);
        view.setUint32(entry + 16, rawSize, true);
        view.setUint32(entry + 20, offset, true);
        view.setUint32(entry + 36, 0x40000040 | (k === 0 ? 0x20000000 : 0x80000000), true);
    });
    return { name: `synthetic ${seed} (${bits}-bit${flat ? ', flat' : ''})`, file };
}

const FIXTURES = new URL('../../../../test/fixtures/', import.meta.url);
const images = [...readdirSync(FIXTURES).filter(name=>/\.(exe|dll)$/i.test(name))
    .map(name=>({ name, file: new Uint8Array(readFileSync(new URL(name, FIXTURES))) })),
...Array.from({ length: 20 }, (_, seed)=>syntheticImage(seed + 1))];

/** @param {import('./pe.js').PeImage} image */
const basesOf = image=>[image.imageBase, image.imageBase + 0x130000,
    ...image.bits === 64 ? [image.imageBase + 2 ** 33] : []];

test('an image made a frame at a time, in any order, is the image laid out whole', ()=>{
    assert.ok(images.length >= 20, 'the fixtures are found');
    let moved = 0;
    for (const { name, file } of images)
    {
        const image = parsePe(file, { wide: true });
        for (const base of basesOf(image))
        {
            /** @type {Uint8Array} */
            let whole;
            try
            {
                whole = mapImage(file, base, { wide: true }).bytes;
            }
            catch {
                // Refused whole, refused in ranges too.
                const made = ()=>imageRanges(bytesReader(file), image, base)(0, new Uint8Array(16));
                assert.throws(made, `${name} at 0x${base.toString(16)}`);
                continue;
            }
            moved += base === image.imageBase ? 0 : 1;
            const range = imageRanges(bytesReader(file), image, base);
            const frames = Math.ceil(whole.length / 0x10000);
            const next = random(frames);
            const order = [...Array(frames).keys()].sort(()=>next() - 0.5);
            for (const frame of order)
            {
                const out = new Uint8Array(0x10000).fill(0xcc);
                range(frame * 0x10000, out);
                const expected = new Uint8Array(0x10000);
                expected.set(whole.subarray(frame * 0x10000, (frame + 1) * 0x10000));
                assert.deepEqual(out, expected,
                    `${name} at 0x${base.toString(16)}, frame ${frame}`);
            }
        }
    }
    assert.ok(moved >= 20, 'images are moved, not only mapped at their base');
});

test('a range whose edge cuts a fixup reads it as the whole image does', ()=>{
    for (const { name, file } of images)
    {
        const image = parsePe(file, { wide: true });
        const base = basesOf(image).at(-1) ?? 0;
        let whole;
        try
        {
            whole = mapImage(file, base, { wide: true }).bytes;
        }
        catch {
            continue;
        }
        const range = imageRanges(bytesReader(file), image, base);
        const next = random(whole.length);
        for (let k = 0; k < 64; k++)
        {
            const at = Math.floor(next() * whole.length);
            const out = new Uint8Array(1 + Math.floor(next() * 7));
            range(at, out);
            const expected = new Uint8Array(out.length);
            expected.set(whole.subarray(at, at + out.length));
            assert.deepEqual(out, expected,
                `${name}: ${out.length} bytes at rva 0x${at.toString(16)}`);
        }
    }
});

test('a frame of an image reads only its own part of the file', ()=>{
    const { name, file } = images
        .map(each=>({ ...each, image: parsePe(each.file, { wide: true }) }))
        .filter(({ image })=>image.sizeOfImage > 0x20000)
        .sort((a, b)=>b.image.sizeOfImage - a.image.sizeOfImage)[0];
    const image = parsePe(file, { wide: true });
    /** @type {[number, number][]} */
    const reads = [];
    const reader = bytesReader(file);
    const range = imageRanges({ length: file.length, read: (offset, into)=>{
        reads.push([offset, into.length]);
        return reader.read(offset, into);
    } }, image, image.imageBase + 0x10000 * 0x13);
    reads.length = 0;
    const frame = Math.floor(image.sizeOfImage / 0x10000 / 2);
    range(frame * 0x10000, new Uint8Array(0x10000));
    // What the frame holds, the relocation blocks and the header's word naming the
    // optional header: nothing else of the file.
    const directory = image.directories[5];
    const fileOf = (/** @type {number} */ rva)=>{
        const section = image.sections.find(each=>rva >= each.virtualAddress
            && rva < each.virtualAddress + Math.max(each.virtualSize, each.rawSize));
        return section ? section.rawOffset + rva - section.virtualAddress : rva;
    };
    const allowed = [[fileOf(frame * 0x10000) - 8, fileOf(frame * 0x10000) + 0x10000 + 8],
        [fileOf(directory.address), fileOf(directory.address) + directory.size], [0, 0x400]];
    for (const [offset, length] of reads)
    {
        assert.ok(allowed.some(([from, to])=>offset >= from && offset + length <= to),
            `${name}: frame ${frame} read ${length} bytes at 0x${offset.toString(16)}`);
    }
    assert.ok(reads.length > 0);
});

// The frames' source over an image: each frame's fill is the laid-out image's frame, at 32
// and 64 bits, at its base and moved; a fill whose file bytes are not here answers 'later'
// and the same fill once they are reads right.
test('an image\'s source fills its frames as the image laid out whole, later where its bytes'
    + ' are on their way', ()=>{
    for (const bits of [32, 64])
    {
        const { name, file } = images.find(each=>parsePe(each.file, { wide: true }).bits === bits
            && parsePe(each.file, { wide: true }).sizeOfImage > 0x20000) ?? assert.fail(`${bits}`);
        const image = parsePe(file, { wide: true });
        const base = basesOf(image).at(-1) ?? 0;
        const whole = mapImage(file, base, { wide: true }).bytes;
        const reader = bytesReader(file);
        let away = false;
        let waited = 0;
        const source = imageSource({ length: file.length,
            read: (offset, into)=>(offset < 0x400 || !away) && reader.read(offset, into),
            wait: ()=>{
                waited++;
                away = false;
                return true;
            } }, image, base);
        // The relocations were read as it was made: past the headers, nothing is here.
        away = true;
        const first = base / 0x10000;
        const frame = first + 1;
        const out = new Uint8Array(0x10000);
        assert.equal(source.fill(frame, out), 'later', `${name}: its bytes on their way`);
        assert.equal(source.wait(), true);
        assert.equal(waited, 1);
        for (let at = first; at < first + Math.ceil(whole.length / 0x10000); at++)
        {
            assert.equal(source.fill(at, out), true);
            const expected = new Uint8Array(0x10000);
            expected.set(whole.subarray((at - first) * 0x10000, (at - first + 1) * 0x10000));
            assert.deepEqual(out, expected, `${name} (${bits}-bit), frame ${at - first}`);
        }
        const last = first + Math.ceil(whole.length / 0x10000) - 1;
        assert.equal(source.writable(last), whole.length % 0x10000 !== 0,
            'the frame the image shares with what follows it is the program\'s');
        assert.equal(image.sections.some(each=>each.writable), [...Array(last - first + 1)
            .keys()].some(k=>source.writable(first + k)), 'a writable section\'s frames');
    }
});
