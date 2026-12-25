/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { once } from 'node:events';
import { createServer } from 'node:http';

/**
 * A server of `bytes` by ranges, which answers each as `state.how` says: `whole`, `refused`,
 * `cut` short, or `silent` after its first half.
 *
 * @param {Uint8Array} bytes
 */
export async function served(bytes){
    /** @type {{ how: string }} */
    const state = { how: 'whole' };
    const server = createServer((request, response)=>{
        const [, from, to] = /** @type {RegExpExecArray} */ (
            /bytes=(\d+)-(\d+)/.exec(String(request.headers.range)));
        const body = Buffer.from(bytes.subarray(Number(from), Number(to) + 1));
        const { how } = state;
        if (how === 'refused')
        {
            response.writeHead(500).end();
            return;
        }
        response.writeHead(206, { etag: '"one"', 'content-range': `bytes ${from}-${to}/${
            bytes.length}`, ...how === 'cut' ? {} : { 'content-length': body.length } });
        const half = body.length >> 1;
        response.write(body.subarray(0, half));
        if (how === 'silent')
        {
            return;
        }
        setTimeout(()=>response.end(how === 'cut' ? undefined : body.subarray(half)), 2);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    return { state, url: `http://127.0.0.1:${port}/a.btl`, close(){
        server.closeAllConnections();
        server.close();
    } };
}
