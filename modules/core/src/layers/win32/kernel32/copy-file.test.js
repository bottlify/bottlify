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
import { createSharing } from '../../filesystem/internal/handles.js';
import { remoteVolume, volumeHandlers } from '../../filesystem/internal/volume-link.js';
import { createFilesystemModule } from '../../filesystem/module.js';
import { createHandleTable } from '../../kernel/internal/handles.js';
import { logHost } from '../../log/testing.fixture.js';
import { NO_HEAP, guestOver } from '../common/guest.fixture.js';
import { createFileFunctions } from './files.js';
import { createVolume } from './vfs.js';
import { Walked } from '../../../system/walked.js';

const [FROM, TO, CANCEL] = [0x100, 0x200, 0x300];
const SIZES = [0, 1, 4096, 70_001, (1 << 20) + 5, 3 << 20];
const [READ_ONLY, HIDDEN] = [1, 2];

/** A process's file calls over a volume of so many bytes with no disk under it. `across`: another
 * process's, in a worker of its own, which asks the first's thread for all it does with a file.
 * @param {number} [budget] @param {boolean} [across] */
async function world(budget = 32 << 20, across = false){
    const pageFile = await testPageFile({ budget, segmentBytes: 1 << 20, disk: false });
    const shared = /** @type {any} */ ({ drives: new Map(), volumes: new Map(),
        writables: new Map(), watchers: new Walked(), sharing: createSharing(), pageFile });
    const system = await createFilesystemModule().create({ volume: shared }, await logHost());
    const { volume: answers } = /** @type {any} */ (volumeHandlers(shared));
    const fs = !across ? system : await createFilesystemModule().create({ volume: /** @type {any} */ (
        remoteVolume((method, args)=>answers[method](...args))) }, await logHost());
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
    return { fs, calls, name, put, holds, said, pageFile, bytes };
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
    const { tree } = /** @type {any} */ (fs.open('C:\\from.bin'));
    tree.copyWithin = ()=>false;
    assert.equal(calls.CopyFileA.handler([name(FROM, 'C:\\from.bin'),
        name(TO, 'C:\\to.bin'), 0]), 1);
    assert.equal(holds('C:\\to.bin').held, holds('C:\\from.bin').held);
});

for (const across of [false, true])
{
    test(`a first write to a copy that finds the disk full is refused, and both files stand${
        across ? ', from another process' : ''}`, async()=>{
        const { calls, name, put, holds, said, pageFile, bytes, fs } = await world(5 << 20, across);
        put('C:\\from.bin', 2 << 20, 3);
        // Seven more of them take no room.
        const copies = Array.from({ length: 7 }, (_, k)=>`C:\\copy${k}.bin`);
        for (const to of copies)
        {
            assert.equal(calls.CopyFileA.handler([name(FROM, 'C:\\from.bin'), name(TO, to), 0]), 1);
        }
        assert.equal(pageFile.diagnostics().sharedBytes, 7 * 2 << 20);
        // The rest of it another's.
        let filled = 0;
        for (let k = 0; k < 9; k++, filled++)
        {
            try
            {
                put(`C:\\fill${k}.bin`, 1 << 20, k);
            }
            catch (e){
                assert.equal(/** @type {any} */ (e).code, 'DISK_FULL');
                break;
            }
        }
        assert.ok(filled > 0 && filled < 9, `${filled} fit`);
        const was = holds('C:\\from.bin').held;
        const [GENERIC_WRITE, OPEN_EXISTING, DISK_FULL, INTO, COUNT] = [0x40000000, 3, 112, 0x400,
            0x500];
        for (const path of [copies[0], 'C:\\from.bin'])
        {
            const handle = calls.CreateFileA.handler([name(TO, path), GENERIC_WRITE, 3, 0,
                OPEN_EXISTING, 0, 0]);
            const write = ()=>{
                bytes.fill(0xaa, INTO, INTO + 16);
                calls.SetFilePointer.handler([handle, 5000, 0, 0]);
                return calls.WriteFile.handler([handle, INTO, 16, COUNT, 0]);
            };
            assert.equal(await write(), 0);
            assert.equal(said.error, DISK_FULL, `${path}: as a full disk`);
            calls.CloseHandle.handler([handle]);
            assert.ok(holds('C:\\from.bin').held === was, 'its source');
            copies.forEach(copy=>assert.ok(holds(copy).held === was, copy));
        }
        // With room it is written, and no other with it.
        for (let k = 0; k < filled; k++)
        {
            fs.deleteFile(`C:\\fill${k}.bin`);
        }
        const handle = calls.CreateFileA.handler([name(TO, copies[0]), GENERIC_WRITE, 3, 0,
            OPEN_EXISTING, 0, 0]);
        calls.SetFilePointer.handler([handle, 5000, 0, 0]);
        assert.equal(await calls.WriteFile.handler([handle, INTO, 16, COUNT, 0]), 1);
        calls.CloseHandle.handler([handle]);
        const now = `${was.slice(0, 5000)}${'\xaa'.repeat(16)}${was.slice(5016)}`;
        assert.ok(holds(copies[0]).held === now, 'the copy written');
        assert.ok([...copies.slice(1), 'C:\\from.bin'].every(path=>holds(path).held === was));
        // One after another, those left still whole: a holder lost by a refusal shows here.
        const left = [...copies, 'C:\\from.bin'];
        while (left.length > 0)
        {
            fs.deleteFile(/** @type {string} */ (left.shift()));
            assert.ok(left.every(path=>holds(path).held === was), `${left.length} left`);
        }
        const { keptPieces, workingPieces } = pageFile.diagnostics();
        assert.equal(keptPieces + workingPieces, 0, 'each piece gone with the last that held it');
    });
}
