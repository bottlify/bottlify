/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createServer } from 'node:http';
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pieceFile } from './piece-file.mjs';

/**
 * Tiny static file server for the probe pages and the core sources.
 */

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json',
    '.css': 'text/css',
    '.wasm': 'application/wasm',
    '.bin': 'application/octet-stream',
    '.map': 'application/json',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
};

/** The packages whose sources are served and import libraries by name: core, and cork,
 * which core loads by URL. */
const SERVED_PACKAGES = ['core', 'cork'];

/**
 * The libraries the served packages import by name (their `dependencies`),
 * each as a route of this server and the path its entry is served at. The browser resolves no
 * bare name, and the sources are served as they are, unbundled: a module that
 * names a library is served with the name replaced by that path, and the
 * library's own files, which import one another relatively, from its route.
 * A worker takes no import map, so the name is replaced in the text.
 *
 * @returns {{ prefix: string, root: string, name: string, entry: string,
 *     entries: { name: string, entry: string }[] }[]}  one route a library, and
 *     each name a source imports it by, its main entry first
 */
export function libraries(){
    const names = new Set(SERVED_PACKAGES.flatMap(one=>Object.keys(JSON.parse(readFileSync(
        fileURLToPath(new URL(`../../modules/${one}/package.json`, import.meta.url)), 'utf8'))
        .dependencies ?? {})));
    return [...names].flatMap(name=>{
        let entry;
        try {
            entry = fileURLToPath(import.meta.resolve(name));
        } catch {
            return [];
        }
        let root = dirname(entry);
        while (!existsSync(join(root, 'package.json')) && dirname(root) !== root)
        {
            root = dirname(root);
        }
        const prefix = `/packages/${name}/`;
        // Every entry the library declares (`exports`: its `.` and subpaths such
        // as `./advanced`), each a name a source may import.
        const declared = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).exports;
        const subpaths = declared && typeof declared === 'object' && !Array.isArray(declared)
            ? Object.keys(declared).filter(key=>key.startsWith('./') && !key.includes('*'))
            : [];
        const entries = [name, ...subpaths.map(subpath=>`${name}${subpath.slice(1)}`)]
            .map(full=>({ name: full, entry: prefix + relative(root,
                fileURLToPath(import.meta.resolve(full))).split('\\').join('/') }));
        return [{ prefix, root, name, entry: entries[0].entry, entries }];
    });
}

/** What webkit.mjs has each worker of a build begin with. */
export const BEFORE_WORKERS = 'import \'/sandbox/before.js\';';

/**
 * `code` with every import of a library by its name pointed at the library's
 * served entry.
 *
 * @param {string} code @param {ReturnType<typeof libraries>} [served]
 */
export function pointedAtLibraries(code, served = libraries()){
    let out = code;
    for (const { name, entry } of served.flatMap(library=>library.entries))
    {
        if (out.includes(name))
        {
            const quoted = name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
            const by = `(\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\bimport\\s+)(['"])${quoted}\\2`;
            out = out.replace(new RegExp(by, 'g'), `$1$2${entry}$2`);
        }
    }
    return out;
}

/** @param {import('node:http').IncomingMessage} request */
async function textOf(request){
    /** @type {Buffer[]} */
    const parts = [];
    for await (const part of request)
    {
        parts.push(part);
    }
    return Buffer.concat(parts).toString();
}

/**
 * @typedef {Object} StaticServer
 * @property {number} port
 * @property {() => Promise<void>} close
 */

/**
 * Serves `sandboxDir` under /sandbox/ and `srcDir` under /src/, plus any extra
 * prefix a caller names.
 *
 * Every response is streamed and every file is range-addressable, because one
 * of the things served this way is a game bundle: a gigabyte that must never be
 * read whole to answer a request for one block of it.
 *
 * @param {Object} roots
 * @param {string} roots.sandboxDir
 * @param {string} roots.srcDir
 * @param {{ prefix: string, root: string }[]} [roots.extra]
 * @param {boolean} [roots.coi]
 *        Cross-Origin-Opener-Policy/Cross-Origin-Embedder-Policy on every
 *        response, so the page comes up `crossOriginIsolated` and
 *        `SharedArrayBuffer` exists -- what the shared-table audio backend
 *        and its worklet need, which this server does not offer by default
 *        because the game bundle route often serves another origin's ranges
 *        that would need `Cross-Origin-Resource-Policy` of their own.
 * @param {number} [roots.port]
 *        Fixed rather than the default random one, for the one case a random
 *        port breaks: a warm OPFS store is scoped to the origin, and
 *        `127.0.0.1:<port>` is a different origin every time the port moves --
 *        so a store meant to survive between separate runs of this tool needs
 *        the same port each time, in the same persistent browser profile.
 * @param {{ path: string, file: string, pieces?: boolean }[]} [roots.receive]
 *        Paths a page may POST bytes to, each written whole to its file before
 *        the answer: what a run hands back that is too large for an answer
 *        over the protocol. With `pieces` each POST is the next piece of the
 *        file, which begins empty with the server (`pieceFile`): what a run hands
 *        over as it is made (a graphics capture is hundreds of megabytes).
 * @param {(pathname: string, code: string) => string} [roots.script]
 *        What a script is served as, given its text: for a harness that puts something of its
 *        own into a worker before the worker's first message.
 * @param {(url: URL, body: string | null) => { json: unknown } | { file: string } | null}
 *     [roots.answer]  Asked before any route, with the text of a POST: what a tool's own server
 *     says at an address, or the file it has there.
 * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) =>
 *     boolean} [roots.take]  Asked before all of them: whether it answers this request itself.
 * @returns {Promise<StaticServer>}
 */
export async function serveStatic({
    sandboxDir, srcDir, extra = [], coi = false, port = 0, receive = [],
    script = (_pathname, code)=>code, answer = ()=>null, take = ()=>false,
})
{
    const served = libraries();
    const routes = [
        { prefix: '/sandbox/', root: sandboxDir },
        { prefix: '/src/', root: srcDir },
        ...served,
        ...extra,
    ];
    const pieces = new Map(receive.filter(one=>one.pieces)
        .map(one=>[one.path, pieceFile(one.file)]));

    const server = createServer(async(req, res)=>{
        if (coi)
        {
            res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
            res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
        }
        // Lets a page or worker served here run the JS sampler (`sampleJs`);
        // asked for by nothing else, so it changes nothing for a run without it.
        res.setHeader('Document-Policy', 'js-profiling');
        if (take(req, res))
        {
            return;
        }
        const url = new URL(req.url ?? '/', 'http://localhost');
        const add = req.method === 'POST' ? pieces.get(url.pathname) : undefined;
        if (add)
        {
            /** @type {Buffer[]} */
            const parts = [];
            try
            {
                for await (const part of req)
                {
                    parts.push(part);
                }
                add(Buffer.concat(parts));
                res.writeHead(200).end();
            }
            catch (e){
                res.writeHead(500).end(String(e));
            }
            return;
        }
        const into = req.method === 'POST' ? receive.find(one=>one.path === url.pathname)
            : undefined;
        if (into)
        {
            const out = createWriteStream(into.file);
            let bytes = 0;
            req.on('data', (/** @type {Buffer} */ chunk)=>{
                bytes += chunk.length;
            });
            req.pipe(out);
            out.on('finish', ()=>res.writeHead(200, { 'Content-Type': 'application/json' })
                .end(JSON.stringify({ bytes })));
            out.on('error', error=>res.writeHead(500).end(String(error)));
            return;
        }
        const own = answer(url, req.method === 'POST' ? await textOf(req) : null);
        if (own && 'json' in own)
        {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
                .end(JSON.stringify(own.json));
            return;
        }
        const route = own ? { prefix: url.pathname, root: dirname(own.file) }
            : routes.find(entry=>url.pathname.startsWith(entry.prefix));
        if (!route)
        {
            res.writeHead(404).end();
            return;
        }
        let rel = own ? basename(own.file) : url.pathname.slice(route.prefix.length);
        if (!rel || rel.endsWith('/'))
        {
            rel += 'index.html';
        }

        const abs = resolve(route.root, '.', rel);
        if (!abs.startsWith(resolve(route.root)))
        {
            res.writeHead(403).end();
            return;
        }
        /** @type {import("node:fs").Stats} */
        let stats;
        try {
            stats = await stat(abs);
        } catch {
            res.writeHead(404).end();
            return;
        }
        if (!stats.isFile())
        {
            res.writeHead(404).end();
            return;
        }

        const type = MIME[extname(abs)] ?? 'application/octet-stream';
        const asked = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
        if (!asked && type.startsWith('text/javascript'))
        {
            const code = Buffer.from(script(url.pathname,
                pointedAtLibraries(await readFile(abs, 'utf8'), served)));
            res.writeHead(200, { 'Content-Type': type, 'Content-Length': code.length });
            res.end(code);
            return;
        }
        if (!asked)
        {
            res.writeHead(200, {
                'Content-Type': type,
                'Content-Length': stats.size,
                'Accept-Ranges': 'bytes',
            });
            createReadStream(abs).pipe(res);
            return;
        }

        const start = Number(asked[1]);
        const end = Math.min(
            asked[2] === '' ? stats.size - 1 : Number(asked[2]), stats.size - 1);
        if (start > end)
        {
            res.writeHead(416, { 'Content-Range': `bytes */${stats.size}` }).end();
            return;
        }
        res.writeHead(206, {
            'Content-Type': type,
            'Content-Length': end - start + 1,
            'Content-Range': `bytes ${start}-${end}/${stats.size}`,
            'Accept-Ranges': 'bytes',
        });
        createReadStream(abs, { start, end }).pipe(res);
    });

    const boundPort = await new Promise(resolvePort=>{
        server.listen(port, '127.0.0.1', ()=>resolvePort(server.address().port));
    });

    return {
        port: boundPort,
        // The browser's renderers outlive the process that was killed and keep
        // their keep-alive sockets open, and close() waits for every one of
        // them: measured at four minutes after a report that took two. The
        // sockets are dropped first, so closing takes as long as closing.
        close: ()=>new Promise(resolveClose=>{
            server.closeAllConnections();
            server.close(()=>resolveClose());
        }),
    };
}
