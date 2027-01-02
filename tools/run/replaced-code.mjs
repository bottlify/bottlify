#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a WebKit holds of wasm, by two pages with nothing of ours, each opened both of its ways.
 *
 * `code`: does it keep wasm code that better code took the place of? As the last compiler's code
 * of a function comes, every thread of the page holds the first compiler's until that thread's
 * own next collection (WasmCallee.cpp, `reportToVMsForDestruction`), so one that never collects
 * keeps it all, of modules long gone too. A page with nothing of ours makes 48 modules hot and
 * lets go of each: alone, and with a worker asleep beside. The machine code left is the answer.
 *
 * `records`: does its interpreter keep a record of each constant? Eight million instructions,
 * compiled and never run, that read a local or are a constant, of one length. 2.52.6 keeps five
 * bytes for a constant and none for a local; another WebKit was seen to keep neither.
 *
 *     node tools/run/replaced-code.mjs [code | records] [--runs 1]     WebKitGTK here, both ways
 *     node tools/run/replaced-code.mjs --serve [--port 8123]     for a Safari: it says what to read
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

/** The same of the records, whose arms are 38 MB apart where a constant has one.
 * @param {number} locals @param {number} constants */
export const recordsOf = (locals, constants)=>(constants - locals > 20
    ? 'a constant has a record' : 'a constant has no record');

/** Each page: its folder, its two ways, what is read of its process, and what that says. */
const PAGES = {
    code: { folder: 'replaced-code', arms: ['alone', 'beside'], verdict: verdictOf,
        what: 'machine code', read: (/** @type {any} */ { regions })=>regions.code,
        onMac: 'vmmap --summary PID | grep -i jit',
        number: 'resident MB of the JIT\'s code, beside against alone' },
    records: { folder: 'wasm-records', arms: ['locals', 'constants'], verdict: recordsOf,
        what: 'private memory', read: (/** @type {any} */ { pid })=>1024 * Number(
            /^Private_Dirty:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))?.[1]),
        onMac: 'footprint PID | grep -i footprint',
        number: 'the footprint\'s MB, constants less locals' },
};
/** @typedef {typeof PAGES[keyof typeof PAGES]} Page */

/** @param {Page} page @param {number} [port] */
const serve = ({ folder }, port = 0)=>serveStatic({ coi: true, port,
    sandboxDir: join(REPO_ROOT, 'tools/run', folder), srcDir: join(REPO_ROOT, 'modules/core/src') });

/** What is read of a page's process once it is done, in MB. @param {Page} page @param {string} arm */
async function heldBy(page, arm){
    const home = mkdtempSync(join(tmpdir(), 'webkit-'));
    const server = await serve(page);
    const at = `http://127.0.0.1:${server.port}/sandbox/index.html#${arm}`;
    const tab = await openPage(at, home, false);
    try
    {
        await sleep(SECONDS * 1000);
        const now = tab.read();
        if (now.pid === 0)
        {
            throw new Error(`no page: ${tab.log.slice(-3).join(' | ')}`);
        }
        return page.read(now) / MB;
    }
    finally
    {
        await tab.close();
        await server.close();
        rmSync(home, { recursive: true, force: true });
    }
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const page = PAGES[argv[0] === 'records' ? 'records' : 'code'];
    if (argv.includes('--serve'))
    {
        const { port } = await serve(page, number(argv, '--port', 8123));
        const [one, other] = page.arms.map(arm=>`http://localhost:${port}/sandbox/index.html#${arm}`);
        console.log(`In Safari, a tab of its own each: ${one}, then ${other}. Once its title says`
            + ' done, find the tab\'s process in Activity Monitor and run\n'
            + `    ${page.onMac}\nThe one number: ${page.number}.`);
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
            const held = [];
            for (const arm of page.arms)
            {
                held.push(await heldBy(page, arm));
            }
            console.log(`${page.what} at the end, MB: ${held[0].toFixed(1)} ${page.arms[0]}, ${
                held[1].toFixed(1)} ${page.arms[1]}: ${page.verdict(held[0], held[1])}`);
        }
    }
}
