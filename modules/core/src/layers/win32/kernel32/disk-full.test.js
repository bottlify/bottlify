/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A volume whose page file the run's cache has no more room to hold: every
 * write the program makes is answered as Windows answers a full disk
 * (ERROR_DISK_FULL, STATUS_DISK_FULL), and nothing of a refused write lands.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NO_HEAP, guestOver } from '../common/guest.fixture.js';
import { testPageFile } from '../../../process/page-file.fixture.js';
import { filesystemModule } from '../../filesystem/module.js';
import { createVolume } from './vfs.js';
import { createFileFunctions } from './files.js';
import { createHandleTable } from '../../kernel/internal/handles.js';
import { logHost } from '../../log/testing.fixture.js';

const INVALID_HANDLE_VALUE = 0xffffffff;
const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const CREATE_ALWAYS = 2;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_DISK_FULL = 112;
const STATUS_DISK_FULL = 0xc000007f;
const HFILE_ERROR = 0xffffffff;

const NAME = 0x100;
const NAME2 = 0x200;
const COUNT = 0x300;
const BLOCK = 0x400;
const BUFFER = 0x1000;
const CHUNK = 0x10000;

async function setup(){
    // Three segments of a mebibyte, no disk: room for two pieces held.
    const pageFile = await testPageFile({ budget: 3 << 20, segmentBytes: 1 << 20, disk: false });
    const fs = await filesystemModule.create({ pageFile }, await logHost());
    fs.createDirectory('C:\\Game');
    const bytes = new Uint8Array(BUFFER + CHUNK);
    /** @type {number[]} */
    const errors = [];
    const files = /** @type {any} */ (createVolume(fs, null));
    const fns = /** @type {Record<string, any>} */ (/** @type {unknown} */ (createFileFunctions({
        guest: guestOver(bytes),
        heap: NO_HEAP,
        files,
        setLastErrorFor: (_thread, code)=>{
            errors.push(code);
        },
        setLastError: code=>{
            errors.push(code);
        },
        writeConsole: ()=>{},
        handles: createHandleTable(),
    })));
    /** @param {number} at @param {string} text */
    const put = (at, text)=>{
        bytes.set(Uint8Array.from(text, character=>character.charCodeAt(0)), at);
        bytes[at + text.length] = 0;
    };
    /** @param {number} at */
    const dword = at=>(bytes[at] | bytes[at + 1] << 8 | bytes[at + 2] << 16
        | bytes[at + 3] << 24) >>> 0;
    /** @param {string} path */
    const create = path=>{
        put(NAME, path);
        const handle = fns.CreateFileA.handler([NAME, GENERIC_READ | GENERIC_WRITE, 3, 0,
            CREATE_ALWAYS, 0x80, 0]);
        assert.notEqual(handle, INVALID_HANDLE_VALUE, path);
        return handle;
    };
    /** Writes chunks through `write` until one is refused: the chunks that landed. @param {(n: number) => boolean} write */
    const fill = write=>{
        for (let n = 0; n < 256; n++)
        {
            bytes.fill(n + 1, BUFFER, BUFFER + CHUNK);
            if (!write(n))
            {
                return n;
            }
        }
        throw new Error('the disk never filled');
    };
    /** @param {string} path */
    const size = path=>fs.stat(path)?.size;
    return { fs, files, fns, bytes, errors, put, dword, create, fill, size };
}

test('WriteFile on a full disk is FALSE with ERROR_DISK_FULL, nothing written and the pointer '
    + 'where it was', async()=>{
    const { fns, errors, dword, create, fill, size } = await setup();
    const handle = create('C:\\Game\\big.bin');
    const landed = fill(()=>fns.WriteFile.handler([handle, BUFFER, CHUNK, COUNT, 0]) === 1);
    assert.ok(landed > 0, `${landed} chunks before the disk was full`);
    assert.equal(errors.at(-1), ERROR_DISK_FULL);
    assert.equal(dword(COUNT), 0, 'nothing written');
    assert.equal(size('C:\\Game\\big.bin'), landed * CHUNK, 'the file as before the write');
    // The pointer did not move: the next write that fits lands at the end.
    assert.equal(fns.WriteFile.handler([handle, BUFFER, 0, COUNT, 0]), 1);
    assert.equal(size('C:\\Game\\big.bin'), landed * CHUNK);
    await filesystemModule.dispose();
});

test('NtWriteFile on a full disk answers STATUS_DISK_FULL in its status block', async()=>{
    const { fns, dword, create, fill, size } = await setup();
    const handle = create('C:\\Game\\big.bin');
    const natives = fns.CreateFileW.natives;
    /** @type {number[]} */
    const answers = [];
    const landed = fill(()=>{
        const answer = natives.NtWriteFile.handler([handle, 0, 0, 0, BLOCK, BUFFER, CHUNK, 0, 0])
            >>> 0;
        answers.push(answer);
        return answer === 0;
    });
    assert.equal(answers.at(-1), STATUS_DISK_FULL);
    assert.deepEqual([dword(BLOCK), dword(BLOCK + 4)], [STATUS_DISK_FULL, 0]);
    assert.equal(size('C:\\Game\\big.bin'), landed * CHUNK);
    await filesystemModule.dispose();
});

test('_lwrite on a full disk is HFILE_ERROR with ERROR_DISK_FULL', async()=>{
    const { fns, errors, create, fill } = await setup();
    const handle = create('C:\\Game\\big.bin');
    let answer = 0;
    fill(()=>{
        answer = fns._lwrite.handler([handle, BUFFER, CHUNK]) >>> 0;
        return answer === CHUNK;
    });
    assert.equal(answer, HFILE_ERROR);
    assert.equal(errors.at(-1), ERROR_DISK_FULL);
    await filesystemModule.dispose();
});

test('a copy by its bytes onto a full disk is refused, no part of it left; one that shares is not',
    async()=>{
        const { fs, fns, errors, put, create, fill } = await setup();
        const handle = create('C:\\Game\\big.bin');
        fill(()=>fns.WriteFile.handler([handle, BUFFER, CHUNK, COUNT, 0]) === 1);
        put(NAME, 'C:\\Game\\big.bin');
        // The same bytes need no room, till one of the two is written.
        put(NAME2, 'C:\\Game\\shared.bin');
        assert.equal(fns.CopyFileA.handler([NAME, NAME2, 0]), 1);
        const { size } = /** @type {any} */ (fs.stat('C:\\Game\\big.bin'));
        assert.equal(fs.stat('C:\\Game\\shared.bin')?.size, size);
        // One that may be cancelled goes by its bytes.
        const cancel = BLOCK;
        put(NAME2, 'C:\\Game\\copy.bin');
        assert.equal(fns.CopyFileExA.handler([NAME, NAME2, 0, 0, cancel, 0]), 0);
        assert.equal(errors.at(-1), ERROR_DISK_FULL);
        assert.equal(fs.stat('C:\\Game\\copy.bin'), null, 'the part copied is gone');
        put(NAME, 'C:\\Game\\copy.bin');
        assert.equal(fns.GetFileAttributesA.handler([NAME]), INVALID_HANDLE_VALUE);
        assert.equal(errors.at(-1), ERROR_FILE_NOT_FOUND);
        await filesystemModule.dispose();
    });

test('a volume that refuses after fetching reports the same error to the caller', async()=>{
    const { files, fns, errors, dword, create } = await setup();
    const handle = create('C:\\Game\\parked.bin');
    errors.length = 0;
    const full = Object.assign(new Error('full'), { code: 'DISK_FULL' });
    files.writeOrFetch = ()=>Promise.reject(full);
    assert.equal(await fns.WriteFile.handler([handle, BUFFER, 8, COUNT, 0]), 0);
    assert.equal(errors.at(-1), ERROR_DISK_FULL);
    assert.equal(dword(COUNT), 0);
    assert.equal(await fns._lwrite.handler([handle, BUFFER, 8]), HFILE_ERROR);
    assert.equal(errors.at(-1), ERROR_DISK_FULL);
    const nt = fns.CreateFileW.natives;
    assert.equal(await nt.NtWriteFile.handler([handle, 0, 0, 0, BLOCK, BUFFER, 8, 0, 0]),
        STATUS_DISK_FULL);
    assert.deepEqual([dword(BLOCK), dword(BLOCK + 4)], [STATUS_DISK_FULL, 0]);
    files.truncateOrFetch = ()=>Promise.reject(full);
    assert.equal(await fns.SetEndOfFile.handler([handle]), 0);
    assert.equal(errors.at(-1), ERROR_DISK_FULL);
    files.truncateOrFetch = ()=>{
        throw full;
    };
    assert.equal(fns.SetEndOfFile.handler([handle]), 0);
    assert.equal(errors.at(-1), ERROR_DISK_FULL);
    assert.equal(errors.length, 4);
    await filesystemModule.dispose();
});
