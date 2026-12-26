/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate between an image laid out whole the plain way (`layOutWhole`)
 * and made a range at a time from its file (`imageRanges`, what a frame backed
 * by the file is filled with). Every image the tests carry, at its own base and
 * moved, made in frames in any order and in ranges whose edges cut fixups.
 */

import { laidRanges } from '../../../system/laid-image.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { parsePe } from './pe.js';
import { imageRanges, imageSource, mapImage } from './image.js';
import { random, syntheticImage } from './synthetic-image.fixture.js';
import { layOutWhole } from './lay-out-whole.fixture.js';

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


const FIXTURES = new URL('../../../../test/fixtures/', import.meta.url);
const images = [...readdirSync(FIXTURES).filter(name=>/\.(exe|dll)$/i.test(name))
    .map(name=>({ name, file: new Uint8Array(readFileSync(new URL(name, FIXTURES))) })),
...Array.from({ length: 20 }, (_, seed)=>syntheticImage(seed + 1))];

/** Those of more than two frames whose room is mostly their file's: a program's empty megabyte
 * reads nothing, and is laid out with no byte of it here. */
const large = images.map(each=>({ ...each, image: parsePe(each.file, { wide: true }) }))
    .filter(({ file, image })=>image.sizeOfImage > 0x20000 && file.length > image.sizeOfImage / 2);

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
                whole = layOutWhole(file, base);
            }
            catch {
                // Refused whole, refused in ranges too.
                const made = ()=>imageRanges(bytesReader(file), image, base)(0, new Uint8Array(16));
                assert.throws(made, `${name} at 0x${base.toString(16)}`);
                assert.throws(()=>mapImage(file, base, { wide: true }), name);
                continue;
            }
            moved += base === image.imageBase ? 0 : 1;
            assert.deepEqual(mapImage(file, base, { wide: true }).bytes, whole,
                `${name} at 0x${base.toString(16)}: mapped as written`);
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
            whole = layOutWhole(file, base);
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
    const { name, file } = [...large]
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
    assert.deepEqual(new Set(large.map(({ image })=>image.bits)), new Set([32, 64]));
    assert.ok(large.some(({ image })=>image.sections.some(each=>each.writable)));
    for (const { name, file, image } of large)
    {
        const { bits } = image;
        const base = basesOf(image).at(-1) ?? 0;
        const whole = layOutWhole(file, base);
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
        // The program's own: a frame a writable section lies in, every one of an image laid flat,
        // and the last where the image shares it with what follows.
        const last = first + Math.ceil(whole.length / 0x10000) - 1;
        for (let at = first; at <= last; at++)
        {
            const from = at * 0x10000 - base;
            const written = image.sectionAlignment < 0x1000
                || image.sections.some(({ writable, virtualAddress, virtualSize, rawSize })=>
                    writable && virtualAddress < from + 0x10000
                        && virtualAddress + (virtualSize || rawSize) > from);
            assert.equal(source.writable(at),
                written || (at === last && whole.length % 0x10000 !== 0),
                `${name} (${bits}-bit): whether frame ${at - first} is the program's`);
        }
    }
});

// An executor makes the source of an image the process mapped when it first faults a
// frame of it, and the image's relocations may be cold in the run's cache then: the
// source is made, its fills answer 'later' and `wait` brings them back, as for any
// other byte of the image; it threw, and the executor's worker failed.
test('an image\'s source made while its relocations are on their way fills later, once they'
    + ' come', ()=>{
    for (const bits of [32, 64])
    {
        const { name, file } = images.find(each=>parsePe(each.file, { wide: true }).bits === bits
            && parsePe(each.file, { wide: true }).sizeOfImage > 0x20000
            && parsePe(each.file, { wide: true }).directories[5]?.size > 0)
            ?? assert.fail(`${bits}`);
        const image = parsePe(file, { wide: true });
        const base = basesOf(image).at(-1) ?? 0;
        const whole = layOutWhole(file, base);
        const reader = bytesReader(file);
        let away = true;
        let waited = 0;
        const source = imageSource({ length: file.length,
            read: (offset, into)=>(offset < 0x400 || !away) && reader.read(offset, into),
            wait: ()=>{
                waited++;
                away = false;
                return true;
            } }, image, base);
        const first = base / 0x10000;
        const out = new Uint8Array(0x10000);
        assert.equal(source.fill(first, out), 'later', `${name}: its relocations on their way`);
        assert.equal(source.wait(), true);
        assert.equal(waited, 1);
        for (let at = first; at < first + Math.ceil(whole.length / 0x10000); at++)
        {
            assert.equal(source.fill(at, out), true);
            const expected = new Uint8Array(0x10000);
            expected.set(whole.subarray((at - first) * 0x10000, (at - first + 1) * 0x10000));
            assert.deepEqual(out, expected, `${name} (${bits}-bit), frame ${at - first}`);
        }
    }
});

test('relocations use the destination bytes and one bounded table window', ()=>{
    const file = new Uint8Array(0x5000);
    const words = new DataView(file.buffer);
    const directory = 0x2000;
    const count = 3000;
    const length = 8 + count * 2;
    words.setUint32(directory, 0x1000, true);
    words.setUint32(directory + 4, length, true);
    for (let k = 0; k < count; k++)
    {
        words.setUint16(directory + 8 + k * 2, 0x3008, true);
    }
    const scratch = new Set();
    let repeated = 0;
    const range = laidRanges({
        length: file.length,
        read(at, into){
            if (at >= directory)
            {
                assert.ok(into.length <= 0x1000);
                scratch.add(into.buffer);
            }
            if (at === 0x1008)
            {
                repeated++;
            }
            into.set(file.subarray(at, at + into.length));
            return true;
        },
    }, { base: 0x400000, delta: 4, size: file.length, imageBaseAt: -1, width: 4,
        runs: [[0, 0, file.length]], relocations: { address: directory, size: length },
        writable: [] });
    const output = new Uint8Array(0x1000);
    assert.ok(range(0x1000, output));
    assert.equal(new DataView(output.buffer).getUint32(8, true), count * 4);
    assert.equal(repeated, 0, 'every complete word came from the mapping');
    assert.equal(scratch.size, 1, 'validation and relocation reuse one table window');
});
