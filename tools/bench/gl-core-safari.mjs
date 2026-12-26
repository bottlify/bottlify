/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { build } from 'esbuild';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

/**
 * Serve a single capture on loopback, with no directory listing, no CORS and no cache.
 * Each run has a fresh worker. The server inflates concatenated gzip members in order.
 * @param {string} file @param {number} port
 */
export async function safari(file, port){
    const entry = fileURLToPath(new URL('./gl-core-worker.mjs', import.meta.url));
    const worker = await build({ entryPoints: [entry], platform: 'browser', bundle: true,
        format: 'esm', write: false, external: ['node:*'], target: 'safari18' });
    const base = '/' + randomUUID() + '/';
    const server = createServer((request, response)=>{
        response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
        response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        response.setHeader('Cache-Control', 'no-store');
        if (request.url === base)
        {
            response.writeHead(200, { 'Content-Type': 'text/html' });
            response.end(`<!doctype html><title>OpenGL · A</title><p>OpenGL · A</p><script>
                window.run = mode => {
                    window.answer = null;
                    const worker = new Worker('play.js', {type:'module'});
                    const finish = answer => {
                        window.answer = answer;
                        worker.terminate();
                    };
                    worker.onmessage = event => finish(event.data);
                    worker.onerror = event => finish({error:event.message || 'worker error'});
                    worker.postMessage(mode);
                };
            </script>`);
        }
        else if (request.url === base + 'play.js')
        {
            response.writeHead(200, { 'Content-Type': 'text/javascript' });
            response.end(worker.outputFiles[0].contents);
        }
        else if (request.url === base + 'capture')
        {
            pipeline(createReadStream(file), createGunzip({ chunkSize: 1 << 20 }), response)
                .catch(()=>response.destroy());
        }
        else
        {
            response.writeHead(404).end();
        }
    });
    /** @param {string} path @param {any} [body] */
    const command = async(path, body)=>{
        const reply = await fetch(`http://127.0.0.1:${port}/session${path}`, {
            method: body ? 'POST' : 'DELETE', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const { value } = /** @type {any} */ (await reply.json());
        if (!reply.ok)
        {
            throw new Error(value.message);
        }
        return value;
    };
    const { sessionId, capabilities } = await command('', { capabilities: {
        alwaysMatch: { browserName: 'safari' },
    } });
    const id = '/' + sessionId;
    const close = async()=>{
        server.close();
        server.closeAllConnections();
        await command(id);
    };
    try
    {
        await new Promise((resolve, reject)=>{
            server.once('error', reject).listen(0, '127.0.0.1', ()=>resolve(null));
        });
        const address = /** @type {import('node:net').AddressInfo} */ (server.address());
        await command(id + '/url', { url: `http://127.0.0.1:${address.port}${base}` });
        return { version: capabilities.browserVersion, close,
            run: async(/** @type {string} */ mode)=>{
                const path = id + '/execute/sync';
                await command(path, { script: 'window.run(arguments[0])', args: [mode] });
                for (let i = 0; i < 1200; i++)
                {
                    await wait(250);
                    const reply = await command(path, { script: 'return window.answer', args: [] });
                    if (reply?.error)
                    {
                        throw new Error(reply.error);
                    }
                    if (reply?.result)
                    {
                        return reply.result;
                    }
                }
                throw new Error('Safari replay timed out');
            } };
    }
    catch (e){
        await close();
        throw e;
    }
}
