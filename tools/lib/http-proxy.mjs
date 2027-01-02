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

import { join } from 'node:path';
import { REPO_ROOT } from './common.mjs';

/** Where a run's page finds the proxy, and the module that asks it. */
const AT = '/program-http';
const MODULE = { prefix: '/program-http-module/', file: 'fetch-http.js',
    root: join(REPO_ROOT, 'docs', 'core', 'examples') };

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

/**
 * The servers `--http HOST[,HOST]` names, more than once if need be: `launcher.example.com`, or
 * `*.example.com` for every one under it. Null where the command line has no `--http`.
 *
 * @param {string[]} argv
 */
export function httpHosts(argv){
    const hosts = argv.flatMap((arg, at)=>(arg === '--http' ? (argv[at + 1] ?? '').split(',') : []))
        .map(host=>host.trim().toLowerCase());
    if (hosts.some(host=>!/^(\*\.)?[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)*$/.test(host)))
    {
        throw new Error('--http names the servers a program may ask: HOST or *.HOST, by commas');
    }
    return hosts.length > 0 ? hosts : null;
}

/**
 * What a run's server and page need for a program to reach `hosts`: `serveStatic`'s `take` and
 * folder, and `win32.http`. A server that is not named is refused and told of once, as what a
 * launcher asks is found by running it.
 *
 * @param {string[]} hosts @param {(line: string) => void} [tell]
 */
export function programHttp(hosts, tell = console.log){
    /** @type {Set<string>} */
    const refused = new Set();
    const allows = (/** @type {URL} */ { hostname })=>{
        const named = hosts.some(host=>(host.startsWith('*.') ? hostname.endsWith(host.slice(1))
            : hostname === host));
        if (!named && !refused.has(hostname))
        {
            refused.add(hostname);
            tell(`[http] refused ${hostname}: --http ${hostname} lets the program ask it`);
        }
        return named;
    };
    return { take: httpProxy({ at: AT, allows }),
        extra: { prefix: MODULE.prefix, root: MODULE.root },
        http: (/** @type {string} */ page)=>({ proxy: AT,
            module: new URL(`${MODULE.prefix}${MODULE.file}`, page).href }) };
}
