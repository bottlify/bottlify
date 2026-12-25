#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Does a WebKit keep wasm code that better code took the place of? As the last compiler's code
 * of a function comes, every thread of the page holds the first compiler's until that thread's
 * own next collection (WasmCallee.cpp, `reportToVMsForDestruction`), so one that never collects
 * keeps it all, of modules long gone too. A page with nothing of ours makes 48 modules hot and
 * lets go of each: alone, and with a worker asleep beside. The machine code left is the answer.
 *
 *     node tools/run/replaced-code.mjs [--runs 1]     WebKitGTK here, both ways
 *     node tools/run/replaced-code.mjs --serve [--port 8123]     for a Safari: it says what to read
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { REPO_ROOT, isMain, number } from '../lib/common.mjs';
import { serveStatic } from '../lib/server.mjs';
import { BROWSERS, openPage } from './webkit.mjs';

const MB = 1048576;
/** The page is done well before, on a slow machine too. */
const SECONDS = 60;

/** What the arms' figures say, in MB: a kept code is megabytes, the rest of a page's is not.
 * @param {number} alone @param {number} beside */
export const verdictOf = (alone, beside)=>(beside > 3 * Math.max(alone, 1)
    ? 'replaced code is kept while a thread sleeps' : alone > 3
        ? 'code is kept with no thread asleep: not this cause' : 'replaced code is let go of');

/** @param {number} [port] */
const serve = (port = 0)=>serveStatic({ sandboxDir: join(REPO_ROOT, 'tools/run/replaced-code'),
    srcDir: join(REPO_ROOT, 'modules/core/src'), coi: true, port });

/** The machine code resident once the page has let go of all, in MB. @param {string} arm */
async function codeOf(arm){
    const home = mkdtempSync(join(tmpdir(), 'webkit-'));
    const server = await serve();
    const at = `http://127.0.0.1:${server.port}/sandbox/index.html#${arm}`;
    const page = await openPage(at, home, false);
    try
    {
        await sleep(SECONDS * 1000);
        const { pid, regions } = page.read();
        if (pid === 0)
        {
            throw new Error(`no page: ${page.log.slice(-3).join(' | ')}`);
        }
        return regions.code / MB;
    }
    finally
    {
        await page.close();
        await server.close();
        rmSync(home, { recursive: true, force: true });
    }
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    if (argv.includes('--serve'))
    {
        const { port } = await serve(number(argv, '--port', 8123));
        const at = `http://localhost:${port}/sandbox/index.html`;
        console.log(`In Safari, a tab of its own each: ${at}#alone, then ${at}#beside. Once`
            + ' its title says done, find the tab\'s process in Activity Monitor and run\n'
            + '    vmmap --summary PID | grep -i jit\n'
            + 'The one number: resident MB of the JIT\'s code, beside against alone.');
    }
    else if (!existsSync(BROWSERS.webkit))
    {
        console.error('not measured: no WebKitGTK here (tools/run/webkit.mjs says how to have one)');
        process.exitCode = 1;
    }
    else
    {
        for (let run = 0; run < (number(argv, '--runs', 1) ?? 1); run++)
        {
            const alone = await codeOf('alone');
            const beside = await codeOf('beside');
            console.log(`machine code at the end, MB: ${alone.toFixed(1)} alone, ${
                beside.toFixed(1)} with a worker asleep: ${verdictOf(alone, beside)}`);
        }
    }
}
