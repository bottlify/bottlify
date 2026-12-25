/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { bufferPort } from './port.js';
import { testRun } from './byte-run.fixture.js';
import { editRecords, writeRecords, stageRecords } from './records.js';
import { liesIn } from './buffer-now.js';

test('a producer sees the destination itself, only a straddling record uses run memory', ()=>{
    const bytes = new Uint8Array(100).fill(255);
    const port = { ...bufferPort(bytes), run: testRun };
    /** @type {number[][]} */
    const made = [];
    port.writeInto = (address, length, make)=>{
        let offset = 0;
        for (const end of [17, 18, 19, length])
        {
            make(bytes.subarray(address + offset, address + end), offset);
            offset = end;
        }
    };
    writeRecords(port, 3, 80, (part, offset)=>{
        assert.equal(part.buffer, offset === 16 ? testRun.memory.buffer : bytes.buffer);
        if (offset !== 16)
        {
            assert.equal(part.byteOffset, 3 + offset);
        }
        made.push([offset, part.length]);
        for (let i = 0; i < part.length; i++)
        {
            part[i] = offset + i;
        }
    }, 8);
    assert.deepEqual(made, [[0, 16], [16, 8], [24, 56]]);
    assert.deepEqual(Array.from(bytes.subarray(2, 84)), [255,
        ...Array.from({ length: 80 }, (_, i)=>i), 255]);
});

test('overlapping producers use run storage and release on a producer failure', ()=>{
    const bytes = Uint8Array.of(1, 2, 3, 4, 5);
    let held = 0;
    const run = { ...testRun, place: (/** @type {number} */ size)=>{
        const at = testRun.place(size);
        held++;
        return at;
    }, give: (/** @type {number} */ at)=>{
        held--;
        testRun.give(at);
    } };
    const guest = { ...bufferPort(bytes), run };
    stageRecords(guest, 1, 4, part=>{
        assert.ok(liesIn(part, testRun.memory));
        part.set(bytes.subarray(0, 4));
    });
    assert.deepEqual([...bytes], [1, 1, 2, 3, 4]);
    assert.throws(()=>stageRecords(guest, 1, 4, ()=>{ throw new Error('stop'); }), /stop/);
    assert.equal(held, 0);
});

test('edits preserve even a record split over three frames and use only one run record', ()=>{
    const data = Uint8Array.from({ length: 32 }, (_, i)=>i);
    const guest = { ...bufferPort(data), run: testRun };
    guest.foldBytes = (at, length, take, state)=>{
        let offset = 0;
        for (const end of [9, 10, 19, at + length])
        {
            if (end > at + offset && end <= at + length)
            {
                state = take(state, offset, data.subarray(at + offset, end));
                offset = end - at;
            }
        }
        return state;
    };
    editRecords(guest, 0, data.length, (part, at)=>{
        assert.equal(part.buffer, at === 8 || at === 16 ? testRun.memory.buffer : data.buffer);
        assert.equal(part.length % 8, 0);
        for (let i = 0; i < part.length; i++)
        {
            assert.equal(part[i], at + i);
            part[i] ^= 255;
        }
    }, 8);
    assert.deepEqual([...data], Array.from({ length: 32 }, (_, i)=>255 - i));
});
