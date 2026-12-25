/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { Worker } from 'node:worker_threads';
import { diskScript } from './webkit-disk.mjs';

const DISK = fileURLToPath(new URL('./webkit-disk.mjs', import.meta.url));

/** The buffers the requests for bytes were given and gave. @type {ArrayBuffer[]} */
const buffers = [];

/** A request that blocks, as a worker's does, by a process that makes it. */
class BlockingRequest {
    open(/** @type {string} */ method, /** @type {string} */ url){
        Object.assign(this, { method, url });
    }
    send(/** @type {Uint8Array | null} */ body){
        const { method, url } = /** @type {any} */ (this);
        const { stdout, status } = spawnSync(process.execPath, ['--input-type=module', '-e',
            `const parts = []; for await (const part of process.stdin) parts.push(part);
            const answer = await fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)},
                ...${body !== null} ? { body: Buffer.concat(parts) } : {} });
            process.stdout.write(Buffer.from(await answer.arrayBuffer()));`],
        { input: body ?? '' });
        assert.equal(status, 0);
        const { buffer } = new Uint8Array(stdout);
        /** @type {any} */ (this).response = buffer;
        if (/do=(read|write)&/.test(url))
        {
            buffers.push(body === null ? buffer : /** @type {ArrayBuffer} */ (body.buffer));
        }
    }
}

test('a file\'s synchronous handle writes, reads and cuts a real file, by its folder', async t=>{
    const home = mkdtempSync(join(tmpdir(), 'webkit-disk-'));
    // On a thread of its own: this one is held by each request.
    const server = new Worker(`import(${JSON.stringify(DISK)}).then(async({ openDisk })=>
        require('node:worker_threads').parentPort.postMessage(
            (await openDisk(${JSON.stringify(join(home, 'disk'))})).port));`, { eval: true });
    t.after(async()=>{
        await server.terminate();
        rmSync(home, { recursive: true });
    });
    const port = await new Promise(done=>server.once('message', done));
    class FileSystemFileHandle {
        constructor(/** @type {string} */ name){
            this.name = name;
        }
    }
    class FileSystemDirectoryHandle {
        async getFileHandle(/** @type {string} */ name){
            return new FileSystemFileHandle(name);
        }
        async getDirectoryHandle(){
            return new FileSystemDirectoryHandle();
        }
    }
    class StorageManager {
        async getDirectory(){
            return new FileSystemDirectoryHandle();
        }
    }
    vm.runInNewContext(diskScript(port), { FileSystemFileHandle, FileSystemDirectoryHandle,
        StorageManager, XMLHttpRequest: BlockingRequest, TextDecoder, ArrayBuffer, Uint8Array,
        encodeURIComponent });
    const root = /** @type {any} */ (await new StorageManager().getDirectory());
    const open = async(/** @type {any} */ folder)=>
        (await folder.getFileHandle('x', { create: true })).createSyncAccessHandle();
    const file = await open(root);
    const other = await open(await root.getDirectoryHandle('sub'));

    const shared = new Uint8Array(new SharedArrayBuffer(8), 2, 4);
    shared.set([1, 2, 3, 4]);
    assert.equal(file.write(shared, { at: 3 }), 4);
    assert.equal(other.write(new Uint8Array([9])), 1);
    assert.equal(file.getSize(), 7);
    const into = new Uint8Array(10);
    assert.equal(file.read(into, { at: 4 }), 3, 'as far as the file goes');
    assert.deepEqual([...into.subarray(0, 4)], [2, 3, 4, 0]);
    assert.equal(shared.byteLength, 4, 'what is written stays its owner\'s');
    assert.deepEqual(buffers.map(buffer=>buffer.byteLength), [0, 0, 0],
        'no buffer of the disk\'s own is left to the collector it is there to measure');
    file.truncate(5);
    assert.equal(file.getSize(), 5);
    assert.deepEqual([...readFileSync(join(home, 'disk', '%2Fx'))], [0, 0, 0, 1, 2]);
    assert.deepEqual([...readFileSync(join(home, 'disk', '%2Fsub%2Fx'))], [9]);
});
