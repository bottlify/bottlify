/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { COMPRESSION, CabinetError, decodeFolder, readCabinet } from './cabinet.js';
import { buildCabinet } from './cabinet.fixture.js';
import { NoRoom } from '@bottlify/cellar';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { extractCabinet, fileSource } from './stream.js';
import { liesIn } from '../../../system/buffer-now.js';

/** @param {number} length @param {number} seed */
const pattern = (length, seed)=>Uint8Array.from({ length }, (_, at)=>(at * 7 + seed) % 251);

/**
 * Three files across two MSZIP blocks of one folder, and a stored folder of
 * its own: what is cut out by streaming must be what decoding whole gives.
 */
const sample = ()=>{
    const stream = pattern(32768 + 5000, 1);
    const first = stream.subarray(0, 32768);
    const second = stream.subarray(32768);
    const stored = pattern(300, 9);
    return buildCabinet({
        folders: [
            { compression: COMPRESSION.MSZIP, blocks: [
                { packed: Uint8Array.from([0x43, 0x4b, ...deflateRawSync(first)]), size: 32768 },
                { packed: Uint8Array.from([0x43, 0x4b, ...deflateRawSync(second,
                    { dictionary: first })]), size: 5000 },
            ] },
            { compression: COMPRESSION.NONE, blocks: [{ packed: stored, size: 300 }] },
        ],
        files: [
            { name: 'a.bin', size: 30000, offset: 0, folder: 0 },
            { name: 'b.bin', size: 7768, offset: 30000, folder: 0 },
            { name: 'c.bin', size: 300, offset: 0, folder: 1 },
        ],
    });
};

test('files are cut out of their folders as the blocks decode, as decoding whole gives them',
    async()=>{
        const bytes = sample();
        const cabinet = readCabinet(bytes);
        const whole = [decodeFolder(cabinet, 0), decodeFolder(cabinet, 1)];
        /** @type {Map<string, Uint8Array>} */
        const out = new Map();
        /** @type {[number, number][]} */
        const reads = [];
        await extractCabinet({ size: bytes.length, read: (offset, length)=>{
            reads.push([offset, length]);
            return bytes.subarray(offset, offset + length);
        } }, file=>{
            const target = new Uint8Array(file.size);
            return {
                write: (offset, data)=>{
                    target.set(data, offset);
                },
                close: ()=>{
                    out.set(file.name, target);
                },
            };
        });
        assert.deepEqual(out.get('a.bin'), whole[0].subarray(0, 30000));
        assert.deepEqual(out.get('b.bin'), whole[0].subarray(30000, 37768));
        assert.deepEqual(out.get('c.bin'), whole[1]);
        assert.ok(reads.length <= 4, 'the head, then a batch per folder');
    });

test('a file the sink declines is not written, and a folder nobody wants is not read', async()=>{
    const bytes = sample();
    /** @type {string[]} */
    const written = [];
    /** @type {number[]} */
    const reads = [];
    await extractCabinet({ size: bytes.length, read: (offset, length)=>{
        reads.push(offset);
        return bytes.subarray(offset, offset + length);
    } }, file=>(file.name === 'c.bin' ? {
        write: ()=>{
            written.push(file.name);
        },
        close: ()=>{},
    } : null), { eager: true });
    assert.deepEqual(written, ['c.bin']);
    assert.ok(!reads.some(offset=>offset > 0 && offset < readCabinet(bytes).folders[1].dataOffset),
        'the first folder\'s blocks were never read');
});

test('a corrupt block is the cabinet\'s error, not a short file', async()=>{
    const bytes = sample();
    const cabinet = readCabinet(bytes);
    bytes[cabinet.folders[1].dataOffset + 8] ^= 0xff;
    await assert.rejects(extractCabinet({ size: bytes.length,
        read: (offset, length)=>bytes.subarray(offset, offset + length) },
    ()=>({ write: ()=>{}, close: ()=>{} })), CabinetError);
});

test('lazily, a file is asked for as the output reaches it and closed once it has all of it',
    async()=>{
        const bytes = sample();
        /** @type {string[]} */
        const events = [];
        await extractCabinet({ size: bytes.length,
            read: (offset, length)=>bytes.subarray(offset, offset + length) }, file=>{
            events.push(`open ${file.name}`);
            return {
                write: ()=>{},
                close: ()=>{
                    events.push(`close ${file.name}`);
                },
            };
        });
        assert.deepEqual(events, ['open a.bin', 'close a.bin', 'open b.bin', 'close b.bin',
            'open c.bin', 'close c.bin'], 'one file at a time, in the order of the folder');
    });

test('bytes that are not a cabinet are refused after their first read', async()=>{
    /** @type {number[]} */
    const reads = [];
    await assert.rejects(extractCabinet({ size: 5_000_000, read: (offset, length)=>{
        reads.push(length);
        return new Uint8Array(length);
    } }, ()=>null), CabinetError);
    assert.deepEqual(reads, [64 * 1024], 'one read of the head, and no more');
});

test('LZX folders are decoded in one range of the process\'s memory, given back however it ends',
    async()=>{
        // One uncompressed LZX block of four bytes, as `cabinet.test.js` lays it out.
        const packed = (/** @type {number[]} */ ...payload)=>Uint8Array.from([
            0x00, 0x30, 0x40, 0x00, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, ...payload]);
        const bytes = buildCabinet({
            folders: [15, 21].map(bits=>({ compression: COMPRESSION.LZX | (bits << 8),
                blocks: [{ packed: packed(bits, 2, 3, 4), size: 4 }] })),
            files: [0, 1].map(folder=>({ name: `${folder}`, size: 4, offset: 0, folder })),
        });
        const source = { size: bytes.length, read: (/** @type {number} */ offset,
            /** @type {number} */ length)=>bytes.subarray(offset, offset + length) };
        const run = await trackedRun();
        /** @type {number[][]} */
        const out = [];
        /** @param {number} _at @param {Uint8Array} part */
        const write = (_at, part)=>{
            assert.ok(liesIn(part, run.memory), 'handed where it was decoded');
            assert.equal(run.count(), 1);
            out.push([...part]);
        };
        const sink = ()=>({ close: ()=>{}, write });
        await extractCabinet(source, sink, { run });
        assert.deepEqual(out, [[15, 2, 3, 4], [21, 2, 3, 4]]);
        assert.equal(run.count(), 0);

        const { folders } = readCabinet(bytes);
        bytes[folders[1].dataOffset + 9] ^= 0xff;
        await assert.rejects(extractCabinet(source, sink, { run }), CabinetError);
        assert.equal(run.count(), 0);
        await assert.rejects(extractCabinet(source, sink, { run: { ...run, place(){
            throw new NoRoom('test', 1, 'held');
        } } }), NoRoom);
        run.close();
    });

test('a cabinet on the volume is read into one range, its directory kept past it', async()=>{
    const bytes = sample();
    const run = await trackedRun();
    /**
     * In two parts, the first handed again as after a miss.
     *
     * @param {any} _node @param {number} offset @param {number} length @param {any} put
     */
    const readInto = async(_node, offset, length, put)=>{
        const part = bytes.subarray(offset, offset + length);
        put(part.subarray(0, 100), 0);
        await Promise.resolve();
        put(part.subarray(0, 100), 0);
        put(part.subarray(100), 100);
        return part.length;
    };
    const source = fileSource({ readInto }, {}, bytes.length, run);
    let size = 0;
    await extractCabinet(source, ()=>({ close: ()=>{}, write: (_at, part)=>{
        size += part.length;
    } }), { run });
    assert.equal(size, 30000 + 7768 + 300);
    assert.equal(run.count(), 1, 'the packed bytes alone');
    source.release();
    assert.equal(run.count(), 0);
    run.close();
});
