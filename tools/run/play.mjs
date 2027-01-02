/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Plays a bottle in the browser from this checkout, with nothing else set up:
 * serves the player page (`tools/run/play/index.html`), the engine's build
 * (`modules/core/dist`, `npm run build` first) at /bottlify/, and the bottles
 * at /bundles/ -- every file answering HTTP Range, every response
 * cross-origin isolated (the engine needs shared memory). A bottle without its
 * program's image beside it has it extracted first (`make-btl.mjs extract`).
 *
 *   node tools/run/play.mjs <bundle-id> [--bundles bundles] [--port 8080] [--http HOST[,HOST]]
 *
 * `--http`: the servers the program's WinINet and WinHTTP may ask, `*.HOST` for all under one; with
 * none it has no such network. Then open the address it prints. What it serves is what a page on
 * any static host needs: the same three paths.
 */

import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBundle } from '../lib/btl.mjs';
import { serveStatic } from '../lib/server.mjs';
import { isMain } from '../lib/common.mjs';
import { httpHosts, programHttp } from '../lib/http-proxy.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PAGE = join(ROOT, 'tools', 'run', 'play');
const DIST = join(ROOT, 'modules', 'core', 'dist');

/**
 * The program's image at `<bottle>/entry`, out of the bundle by the manifest's
 * `entry`, unless it is there already.
 *
 * @param {string} directory
 */
export async function ensureEntry(directory){
    const out = join(directory, 'entry');
    if (existsSync(out))
    {
        return out;
    }
    const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
    if (typeof manifest.entry !== 'string' || manifest.entry === '')
    {
        throw new Error(`${directory}: the manifest names no entry`);
    }
    const bundle = await openBundle(join(directory, 'bundle.btl'));
    try
    {
        await writeFile(out, await bundle.read(manifest.entry.replace(/\//g, '\\')));
    }
    finally
    {
        await bundle.close();
    }
    return out;
}

/**
 * @param {{ bundles: string, port?: number, http?: string[] | null }} options
 *     `http`: the servers the program may ask, by the page's `?http=1`
 */
export function servePlayer({ bundles, port = 0, http = null }){
    const asks = http && programHttp(http);
    return serveStatic({
        sandboxDir: PAGE, srcDir: PAGE, coi: true, port,
        ...asks ? { take: asks.take } : {},
        extra: [
            ...asks ? [asks.extra] : [],
            { prefix: '/bottlify/', root: DIST },
            { prefix: '/bundles/', root: bundles },
            { prefix: '/', root: PAGE },
        ],
    });
}

if (isMain(import.meta.url))
{
    const args = process.argv.slice(2);
    /** @param {string} name @param {string} fallback */
    const option = (name, fallback)=>{
        const at = args.indexOf(`--${name}`);
        return at >= 0 ? args[at + 1] : fallback;
    };
    const id = args.find((arg, at)=>!arg.startsWith('--')
        && !['--bundles', '--port', '--http'].includes(args[at - 1]));
    if (!id)
    {
        console.error('usage: node tools/run/play.mjs <bundle-id> [--bundles bundles] [--port 8080]'
            + ' [--http HOST[,HOST]]');
        process.exit(2);
    }
    if (!existsSync(join(DIST, 'core.js')))
    {
        console.error(`${DIST} has no build: run npm run build first`);
        process.exit(1);
    }
    const bundles = resolve(option('bundles', join(ROOT, 'bundles')));
    await ensureEntry(join(bundles, id));
    const http = httpHosts(args);
    const server = await servePlayer({ bundles, http, port: Number(option('port', '8080')) });
    console.log(`http://127.0.0.1:${server.port}/?bottle=${encodeURIComponent(id)}${
        http ? '&http=1' : ''}`);
}
