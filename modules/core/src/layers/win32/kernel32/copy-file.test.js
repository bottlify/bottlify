/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * CopyFile by the volume alone (`copyWithin`) against the same copy by reads and writes, which a
 * CopyFileEx with a flag to cancel it makes: what is in the copy, its attributes, its time and the
 * error, over files there and not, longer and shorter, kept and read-only, of nothing and of more
 * than the volume copies at once.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testPageFile } from '../../../process/page-file.fixture.js';
import { filesystemModule } from '../../filesystem/module.js';
import { createHandleTable } from '../../kernel/internal/handles.js';
import { logHost } from '../../log/testing.fixture.js';
import { NO_HEAP, guestOver } from '../common/guest.fixture.js';
import { createFileFunctions } from './files.js';
import { createVolume } from './vfs.js';

const [FROM, TO, CANCEL] = [0x100, 0x200, 0x300];
const SIZES = [0, 1, 4096, 70_001, (1 << 20) + 5, 3 << 20];
const [READ_ONLY, HIDDEN] = [1, 2];

async function world(){
    const pageFile = await testPageFile({ budget: 32 << 20, segmentBytes: 4 << 20, disk: false });
    const fs = await filesystemModule.create({ pageFile }, await logHost());
    const bytes = new Uint8Array(0x1000);
    const volume = /** @type {any} */ (createVolume(fs, /** @type {any} */ (null)));
    const said = { error: 0, within: 0 };
    const { copyWithin } = volume;
    volume.copyWithin = (/** @type {any[]} */ ...args)=>{
        const done = copyWithin.apply(volume, args);
        said.within += done ? 1 : 0;
        return done;
    };
    const calls = /** @type {any} */ (createFileFunctions(/** @type {any} */ ({
        guest: guestOver(bytes), heap: NO_HEAP, files: volume, handles: createHandleTable(),
        setLastError(/** @type {number} */ error){
            said.error = error;
        } })));
    const name = (/** @type {number} */ at, /** @type {string} */ text)=>{
        bytes.fill(0, at, at + 0x80);
        [...text].forEach((c, i)=>{
            bytes[at + i] = c.charCodeAt(0);
        });
        return at;
    };
    /** @param {string} path @param {number} size @param {number} salt */
    const put = (path, size, salt)=>{
        const file = fs.open(path, { write: true, disposition: 'create-always' });
        fs.write(file, Uint8Array.from({ length: size }, (_, i)=>(i * 31 >> 3) + salt + i));
        fs.close(file);
        fs.setModified(path, 1_700_000_000_000 + size);
    };
    const holds = (/** @type {string} */ path)=>{
        const file = fs.stat(path) && fs.open(path);
        const held = file && Buffer.from(fs.read(file, 4 << 20)).toString('latin1');
        file && fs.close(file);
        const { size, attributes, modified } = fs.stat(path) ?? {};
        return { held, size, attributes, modified };
    };
    return { fs, calls, name, put, holds, said };
}

test('a copy the volume makes is the one its reads and writes make', async()=>{
    const { fs, calls, name, put, holds, said } = await world();
    let copies = 0;
    for (const size of SIZES)
    {
        for (const there of [null, 0, 9, 5000, 2 << 20])
        {
            for (const [mine, its] of [[0, 0], [HIDDEN, 0], [0, HIDDEN], [READ_ONLY, 0],
                [0, READ_ONLY]])
            {
                const from = 'C:\\from.bin';
                put(from, size, 7);
                fs.setAttributes(from, mine || null);
                const [one, other] = ['C:\\one.bin', 'C:\\other.bin'].map((to, road)=>{
                    fs.stat(to) && fs.deleteFile(to);
                    there !== null && put(to, there, 99);
                    there !== null && fs.setAttributes(to, its || null);
                    said.error = 123;
                    const { within } = said;
                    const answer = road === 0 ? calls.CopyFileA.handler([name(FROM, from),
                        name(TO, to), 0]) : calls.CopyFileExA.handler([name(FROM, from),
                        name(TO, to), 0, 0, CANCEL, 0]);
                    assert.equal(said.within - within, road === 0 && answer === 1 ? 1 : 0,
                        'each by its own road');
                    copies += answer;
                    return { answer, error: said.error, ...holds(to) };
                });
                assert.deepEqual(one, other, `${size} over ${there}, ${mine} over ${its}`);
                fs.setAttributes(from, null);
            }
        }
    }
    assert.ok(copies > 200, `${copies} copies`);
});

test('what the volume cannot copy whole is read and written, from its start', async()=>{
    const { fs, calls, name, put, holds } = await world();
    put('C:\\from.bin', 3 << 20, 1);
    put('C:\\to.bin', 40, 2);
    const tree = fs.open('C:\\from.bin').tree;
    const { write } = tree;
    let writes = 0;
    tree.write = (/** @type {any[]} */ ...args)=>{
        if (++writes === 2)
        {
            throw Object.assign(new Error('full'), { code: 'DISK_FULL' });
        }
        return write.apply(tree, args);
    };
    assert.equal(calls.CopyFileA.handler([name(FROM, 'C:\\from.bin'),
        name(TO, 'C:\\to.bin'), 0]), 1);
    assert.ok(writes > 2);
    assert.equal(holds('C:\\to.bin').held, holds('C:\\from.bin').held);
});
