/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The server's side of `docs/core/examples/fetch-http.js`: a program's request, which the page
 * posts to its own origin, made here, where no CORS is, and what came back said whole. A redirect
 * is handed on as it is: the library the program asked follows it, or the program does.
 */

const HOP = new Set(['connection', 'content-length', 'host', 'keep-alive', 'transfer-encoding',
    'upgrade']);
/** What fetch has undone of the body it hands over. */
const UNDONE = new Set(['content-encoding', 'content-length', 'transfer-encoding']);

/** @param {Headers | Record<string, string>} headers @param {Set<string>} without */
const kept = (headers, without)=>Object.fromEntries((headers instanceof Headers ? [...headers]
    : Object.entries(headers)).filter(([name])=>!without.has(name.toLowerCase())));

/**
 * @param {{ at: string, allows: (url: URL) => boolean }} how  `at`: its path; `allows`: whether a
 *     server may be asked, which has no default: one that asks any is open to everyone
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) =>
 *     boolean}  `serveStatic`'s `take`
 */
export const httpProxy = ({ at, allows })=>(req, res)=>{
    if (req.method !== 'POST' || req.url !== at)
    {
        return false;
    }
    (async()=>{
        /** @type {Buffer[]} */
        const parts = [];
        for await (const part of req)
        {
            parts.push(part);
        }
        const { method, url, headers } = JSON.parse(
            decodeURIComponent(String(req.headers['x-program-request'])));
        if (!allows(new URL(url)))
        {
            res.writeHead(403).end();
            return;
        }
        const answer = await fetch(url, { method, headers: kept(headers, HOP), redirect: 'manual',
            body: parts.length > 0 ? Buffer.concat(parts) : undefined });
        const body = Buffer.from(await answer.arrayBuffer());
        res.writeHead(200, { 'Content-Type': 'application/octet-stream',
            'X-Program-Response': encodeURIComponent(JSON.stringify({ status: answer.status,
                statusText: answer.statusText, headers: kept(answer.headers, UNDONE) })) })
            .end(body);
    })().catch(()=>res.headersSent ? res.destroy() : res.writeHead(502).end());
    return true;
};
