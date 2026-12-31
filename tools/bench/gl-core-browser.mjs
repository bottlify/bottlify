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
import { SourceMap } from 'node:module';

/**
 * Serve a single capture on loopback, with no directory listing, no CORS and no cache.
 * Each run has a fresh worker. The server inflates concatenated gzip members in order.
 * @param {string} file @param {boolean} chrome @param {boolean} [diagnostics]
 */
export async function serveReplay(file, chrome, diagnostics = true){
    const entry = fileURLToPath(new URL('./gl-core-worker.mjs', import.meta.url));
    const worker = await build({ entryPoints: [entry], platform: 'browser', bundle: true,
        format: 'esm', write: false, external: ['node:*'], target: 'safari18',
        define: diagnostics ? {} : { 'import.meta.BOTTLIFY_DIAGNOSTICS': 'false' },
        outfile: 'play.js', sourcemap: chrome ? 'external' : false, sourcesContent: false });
    const script = worker.outputFiles?.find(one=>one.path.endsWith('play.js'));
    const map = worker.outputFiles?.find(one=>one.path.endsWith('play.js.map'));
    if (!script || (chrome && !map))
    {
        throw new Error('incomplete replay bundle');
    }
    const source = map && new SourceMap(JSON.parse(map.text));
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
                    let wake;
                    window.next = () => window.answer || new Promise(resolve => wake = resolve);
                    const tell = answer => {
                        window.answer = answer;
                        wake?.(answer);
                        wake = null;
                    };
                    const finish = answer => {
                        tell(answer);
                        worker.terminate();
                    };
                    worker.onmessage = ({ data }) => {
                        if (data.phase) {
                            tell(data);
                            window.resume = () => {
                                window.answer = null;
                                worker.postMessage('resume');
                            };
                        } else {
                            window.resume = null;
                            finish(data);
                        }
                    };
                    worker.onerror = event => finish({error:event.message || 'worker error'});
                    worker.postMessage(mode);
                };
            </script>`);
        }
        else if (request.url === base + 'play.js')
        {
            response.writeHead(200, { 'Content-Type': 'text/javascript' });
            response.end(script.contents);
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
    const close = ()=>{
        server.close();
        server.closeAllConnections();
    };
    try
    {
        await new Promise((resolve, reject)=>{
            server.once('error', reject).listen(0, '127.0.0.1', ()=>resolve(null));
        });
        const address = /** @type {import('node:net').AddressInfo} */ (server.address());
        return { url: `http://127.0.0.1:${address.port}${base}`, close, source };
    }
    catch (e){
        close();
        throw e;
    }
}
