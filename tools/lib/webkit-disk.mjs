/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A disk for a page in WebKitGTK, whose build answers `createSyncAccessHandle` with "Backend does
 * not support this operation": a file's synchronous handle over synchronous requests to a server
 * of the tool's, which keeps a real file. Without one a full bottle has nowhere to put its pages,
 * and a run measures that and not the program.
 *
 * It is slow: some 1.3 ms for 4 KB and 3.1 ms for 256 KB, where Chrome's own files take 0.002 and
 * 0.03 on the same machine. Memory is measured with it, speed is not.
 */

import { closeSync, fstatSync, ftruncateSync, mkdirSync, openSync, readSync, writeSync }
    from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

/**
 * @param {string} directory  made here
 * @returns {Promise<{ port: number, used: { reads: number, writes: number, readBytes: number,
 *     wroteBytes: number }, close(): Promise<void> }>}
 */
export async function openDisk(directory){
    mkdirSync(directory);
    /** @type {Map<string, number>} */
    const files = new Map();
    const used = { reads: 0, writes: 0, readBytes: 0, wroteBytes: 0 };
    const fileOf = (/** @type {string} */ name)=>{
        const file = files.get(name)
            // Made here at its first use, as the page made it in the origin's folder.
            ?? openSync(join(directory, encodeURIComponent(name)), 'w+');
        files.set(name, file);
        return file;
    };
    const server = createServer(async(req, res)=>{
        const { searchParams: asked } = new URL(req.url ?? '/', 'http://disk');
        const file = fileOf(asked.get('file') ?? '');
        const at = Number(asked.get('at'));
        // The page is isolated, and this is another origin.
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        if (asked.get('do') === 'read')
        {
            const bytes = Buffer.alloc(Number(asked.get('length')));
            const got = readSync(file, bytes, 0, bytes.length, at);
            used.reads++;
            used.readBytes += got;
            res.end(bytes.subarray(0, got));
            return;
        }
        if (asked.get('do') === 'write')
        {
            const parts = [];
            for await (const part of req)
            {
                parts.push(part);
            }
            const bytes = Buffer.concat(parts);
            writeSync(file, bytes, 0, bytes.length, at);
            used.writes++;
            used.wroteBytes += bytes.length;
        }
        else if (asked.get('do') === 'truncate')
        {
            ftruncateSync(file, at);
        }
        res.end(String(fstatSync(file).size));
    });
    await new Promise(done=>server.listen(0, '127.0.0.1', ()=>done(undefined)));
    return {
        port: /** @type {import('node:net').AddressInfo} */ (server.address()).port,
        used,
        async close(){
            server.closeAllConnections();
            await new Promise(done=>server.close(done));
            files.forEach(file=>closeSync(file));
        },
    };
}

/**
 * Runs in a worker before its own code. A handle knows its name and not its folder, so the
 * folders are noted as they are walked; one posted from another thread goes by its name alone.
 *
 * @param {number} port
 */
function placeDisk(port){
    const { FileSystemDirectoryHandle: Folder, FileSystemFileHandle: File, StorageManager: Storage }
        = /** @type {any} */ (globalThis);
    /** @type {WeakMap<object, string>} */
    const places = new WeakMap();
    const root = Storage.prototype.getDirectory;
    Storage.prototype.getDirectory = async function(){
        const folder = await root.call(this);
        places.set(folder, '');
        return folder;
    };
    for (const way of ['getFileHandle', 'getDirectoryHandle'])
    {
        const get = Folder.prototype[way];
        /** @param {string} name @param {any} options */
        Folder.prototype[way] = async function(name, options){
            const handle = await get.call(this, name, options);
            places.set(handle, `${places.get(this) ?? '?'}/${name}`);
            return handle;
        };
    }
    /** @param {string} what @param {string} file @param {number} at @param {number} length
     * @param {Uint8Array} [body] @returns {Uint8Array} */
    const ask = (what, file, at, length, body)=>{
        const request = new XMLHttpRequest();
        request.open(body ? 'POST' : 'GET', `http://127.0.0.1:${port}/?do=${what}&file=${
            encodeURIComponent(file)}&at=${at}&length=${length}`, false);
        request.responseType = 'arraybuffer';
        request.send(/** @type {any} */ (body ?? null));
        return new Uint8Array(request.response);
    };
    // A real handle makes no buffer: what a request made is given back at once and not left to
    // the collector, or a load leaves a gigabyte of the tool's own in the memory it measures.
    const giveBack = (/** @type {Uint8Array} */ bytes)=>{
        /** @type {any} */ (bytes.buffer).transfer(0);
    };
    const bytesOf = (/** @type {any} */ view)=>(ArrayBuffer.isView(view)
        ? new Uint8Array(view.buffer, view.byteOffset, view.byteLength) : new Uint8Array(view));
    File.prototype.createSyncAccessHandle = async function(){
        const file = places.get(this) ?? `?/${this.name}`;
        return {
            read(/** @type {any} */ into, { at = 0 } = {}){
                const got = ask('read', file, at, into.byteLength);
                const { length } = got;
                bytesOf(into).set(got);
                giveBack(got);
                return length;
            },
            write(/** @type {any} */ from, { at = 0 } = {}){
                // A request takes no view of a shared memory.
                const bytes = bytesOf(from).slice();
                const { length } = bytes;
                ask('write', file, at, 0, bytes);
                giveBack(bytes);
                return length;
            },
            truncate(/** @type {number} */ size){
                ask('truncate', file, size, 0);
            },
            getSize: ()=>Number(new TextDecoder().decode(ask('size', file, 0, 0))),
            flush(){},
            close(){},
        };
    };
}

/** What a worker runs before its own code to have the disk at `port`. @param {number} port */
export const diskScript = port=>`(${placeDisk})(${port});`;
