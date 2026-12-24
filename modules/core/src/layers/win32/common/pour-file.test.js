/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pourFile, storeAt } from './pour-file.js';

/** A volume whose one file takes `room` bytes, then refuses, or takes what fits. */
function volume(room = Infinity, short = false){
    /** @type {number[]} */
    const held = [];
    /** @type {string[]} */
    const told = [];
    return { held, told, files: {
        /** @param {any} _node @param {number} at @param {Uint8Array} bytes */
        write: (_node, at, bytes)=>{
            const fits = Math.min(bytes.length, room - at);
            if (fits < bytes.length && !short)
            {
                throw Object.assign(new Error('full'), { code: 'DISK_FULL' });
            }
            bytes.subarray(0, fits).forEach((byte, i)=>{
                held[at + i] = byte;
            });
            return fits;
        },
        close: ()=>void told.push('close'),
        remove: (/** @type {string} */ path)=>told.push(`remove ${path}`) > 0,
    } };
}

const PIECES = [[1, 2], [3], [4, 5, 6]].map(piece=>Uint8Array.from(piece));

for (const late of [false, true])
{
    /** @param {(take: (bytes: Uint8Array) => void) => any} each */
    const pouring = each=>(late ? async(/** @type {any} */ take)=>{
        await Promise.resolve();
        return each(take);
    } : each);
    const how = late ? 'on their way' : 'at hand';

    test(`pieces ${how} are written one after another and the file closed`, async()=>{
        const { held, told, files } = volume();
        const poured = pourFile(files, {}, pouring(take=>{
            PIECES.forEach(take);
            return 'read';
        }), 'C:\\a');
        assert.equal(poured instanceof Promise, late, 'at once where nothing is waited for');
        assert.deepEqual(await poured, { written: 6, error: 0, read: 'read' });
        assert.deepEqual(held, [1, 2, 3, 4, 5, 6]);
        assert.deepEqual(told, ['close']);
    });

    test(`the first refusal stops the read of pieces ${how}, and says which it was`, async()=>{
        for (const [room, short, written, error] of /** @type {const} */ (
            [[3, false, 3, 112], [3, true, 3, 112], [4, true, 3, 29], [0, false, 0, 112]]))
        {
            const { told, files } = volume(room, short);
            let handed = 0;
            const poured = await pourFile(files, {}, pouring(take=>PIECES.forEach(piece=>{
                handed++;
                take(piece);
            })), 'C:\\a');
            assert.deepEqual(poured, { written, error, read: null });
            assert.equal(handed, room === 0 ? 1 : 3);
            assert.deepEqual(told, ['close', 'remove C:\\a'], 'no part of it left');
        }
        const { told, files } = volume(0);
        await pourFile(files, {}, pouring(take=>PIECES.forEach(take)));
        assert.deepEqual(told, ['close'], 'kept where no name to remove was given');
    });

    test(`a read of pieces ${how} that fails closes the file and is the caller's`, async()=>{
        const { told, files } = volume();
        await assert.rejects(async()=>pourFile(files, {}, pouring(take=>{
            take(PIECES[0]);
            throw new Error('device');
        }), 'C:\\a'), /device/);
        assert.deepEqual(told, ['close', 'remove C:\\a']);
    });
}

test('a write is Windows\' code: none, the disk full, or part of it taken', ()=>{
    assert.equal(storeAt(volume().files, {}, 0, PIECES[2]), 0);
    assert.equal(storeAt(volume(0).files, {}, 0, PIECES[2]), 112);
    assert.equal(storeAt(volume(2, true).files, {}, 0, PIECES[2]), 29);
    assert.equal(storeAt(volume(0).files, {}, 0, new Uint8Array(0)), 0, 'nothing to write');
});
