#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a tab of Safari holds, from an empty page to a game's level: the player page and the
 * engine's build (`npm run build` first) served from this checkout, each point opened in the
 * browser, a person at the keyboard pressing Start and Enter, and macOS asked for the footprint
 * of the page's process. No browser but Safari says what JavaScriptCore keeps of our modules'
 * text, of a memory nobody touched and of translated code.
 *
 *     node tools/run/safari-memory.mjs [<bundle-id>] [--bundles bundles] [--memory 512]
 *         [--browser Safari] [--out tools/run/reports] [--port 8090]
 *
 * macOS alone. Without a bundle the points stop before the game. The page's process is the
 * largest of the browser's, so no other tab may be open. What `footprint` and `vmmap` said is
 * kept whole beside the table. A point not read says so, and is no zero.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { REPO_ROOT, isMain, number, option } from '../lib/common.mjs';
import { STILL } from '../fixtures/still-programs.mjs';
import { ensureEntry, servePlayer } from './play.mjs';

const MIB = 1048576;
/**
 * `option` with a fallback always given.
 *
 * @param {string[]} argv @param {string} name @param {string} fallback
 */
const said = (argv, name, fallback)=>option(argv, name, fallback) ?? fallback;
const UNITS = { B: 1, KB: 1024, MB: MIB, GB: 1024 * MIB };
/** Reads of a point, and the seconds between: a tab still settling shows in their spread. */
const READS = 3;
const APART_S = 5;

/** @param {string} size  as `footprint` writes one, `120 MB` @returns {number} bytes */
const bytesOf = size=>{
    const [, value, unit] = /** @type {string[]} */ (/([\d.]+) ?([KMG]?B)/.exec(size));
    return Number(value) * UNITS[/** @type {keyof typeof UNITS} */ (unit)];
};

/**
 * The footprint of a process and its largest kinds of memory, by what `footprint` printed; null
 * where it printed none.
 *
 * @param {string} text
 * @returns {{ total: number, kinds: { name: string, dirty: number }[] } | null}
 */
export function footprintOf(text){
    const total = /Footprint: ([\d.]+ ?[KMG]?B)/.exec(text);
    if (!total)
    {
        return null;
    }
    const kinds = [...text.matchAll(
        /^\s*([\d.]+ [KMG]?B)\s+[\d.]+ [KMG]?B\s+[\d.]+ [KMG]?B\s+\d+\s+(\S.*?)\s*$/gm)]
        .map(([, dirty, name])=>({ name, dirty: bytesOf(dirty) }))
        .filter(({ name })=>name !== 'TOTAL').sort((a, b)=>b.dirty - a.dirty);
    return { total: bytesOf(total[1]), kinds };
}

/**
 * The page's process and the GPU's, by a list of processes (`ps -axo pid=,rss=,comm=`): the
 * largest of the browser's pages, one kept ready with nothing in it being small.
 *
 * @param {string} list @returns {{ page: number | null, gpu: number | null }}
 */
export function processesOf(list){
    const all = list.split('\n').map(line=>/^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
        .filter(found=>found !== null)
        .map(([, pid, rss, name])=>({ pid: Number(pid), rss: Number(rss), name }));
    const largest = (/** @type {string} */ kind)=>all.filter(({ name })=>name.endsWith(kind))
        .sort((a, b)=>b.rss - a.rss)[0]?.pid ?? null;
    return { page: largest('com.apple.WebKit.WebContent'), gpu: largest('com.apple.WebKit.GPU') };
}

/**
 * A point's line: the page at the median of its reads and their spread, its largest kinds.
 *
 * @param {string} name
 * @param {{ page: ReturnType<typeof footprintOf>, gpu: ReturnType<typeof footprintOf> }[]} reads
 */
export function lineOf(name, reads){
    const mib = (/** @type {number} */ bytes)=>(bytes / MIB).toFixed(0);
    const pages = reads.flatMap(({ page })=>page ?? []).sort((a, b)=>a.total - b.total);
    if (pages.length === 0)
    {
        return `${name}: not measured`;
    }
    const middle = pages[pages.length >> 1];
    const gpus = reads.flatMap(({ gpu })=>gpu?.total ?? []).sort((a, b)=>a - b);
    return `${name}: the page ${mib(middle.total)} MB (${mib(pages[0].total)} to ${
        mib(pages[pages.length - 1].total)} in ${pages.length} reads); GPU process ${
        gpus.length > 0 ? `${mib(gpus[gpus.length >> 1])} MB` : 'not measured'}; largest: ${
        middle.kinds.slice(0, 8).map(kind=>`${kind.name} ${mib(kind.dirty)}`).join(', ')
            || 'not told'}`;
}

/** @param {string} program @param {string[]} args  its output, or why it had none */
const ask = (program, args)=>{
    try
    {
        return execFileSync(program, args, { encoding: 'utf8', maxBuffer: 1 << 28,
            stdio: ['ignore', 'pipe', 'pipe'] });
    }
    catch (e){
        return `not measured: ${program} ${args.join(' ')}: ${
            /** @type {any} */ (e).stderr || /** @type {Error} */ (e).message}`;
    }
};

const seconds = (/** @type {number} */ s)=>new Promise(done=>setTimeout(done, s * 1000));

if (isMain(import.meta.url))
{
    if (process.platform !== 'darwin')
    {
        console.error('safari-memory: Safari and footprint are on macOS alone: not measured');
        process.exit(1);
    }
    if (!existsSync(join(REPO_ROOT, 'modules', 'core', 'dist', 'core.js')))
    {
        console.error('safari-memory: no build: run npm run build first');
        process.exit(1);
    }
    const args = process.argv.slice(2);
    const game = args[0] && !args[0].startsWith('--') ? args[0] : null;
    const memory = number(args, '--memory', 512);
    const browser = said(args, '--browser', 'Safari');
    const out = join(resolve(said(args, '--out',
        join(REPO_ROOT, 'tools', 'run', 'reports'))),
    `safari-memory-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    mkdirSync(out, { recursive: true });

    // The small program and the game side by side: one server for both.
    const work = mkdtempSync(join(tmpdir(), 'safari-memory-'));
    const files = join(work, 'files');
    mkdirSync(files);
    writeFileSync(join(files, 'still.exe'), STILL.gl.program());
    const bundles = join(work, 'bundles');
    execFileSync(process.execPath, [join(REPO_ROOT, 'tools', 'bundles', 'make-btl.mjs'), 'pack',
        files, 'small', '--entry=still.exe'], { stdio: ['ignore', 'ignore', 'inherit'],
        env: { ...process.env, BOTTLIFY_BUNDLES: bundles } });
    await ensureEntry(join(bundles, 'small'));
    if (game !== null)
    {
        symlinkSync(join(resolve(said(args, '--bundles', join(REPO_ROOT, 'bundles'))), game),
            join(bundles, game));
        await ensureEntry(join(bundles, game));
    }
    const server = await servePlayer({ bundles, port: number(args, '--port', 8090) });
    const at = (/** @type {string} */ id, /** @type {number} */ mb)=>
        `http://127.0.0.1:${server.port}/?bottle=${encodeURIComponent(id)}&cores=1&memory=${mb}`;
    /** @type {[string, string | null, string][]}  a name, a page to open, what to do */
    const points = [
        ['a page without the engine', `http://127.0.0.1:${server.port}/modes.js`,
            'touch nothing'],
        ['the player, not started', at('small', memory), 'do NOT press Start'],
        [`a small program, ${memory} MB`, null, 'press Start, wait for a dark blue picture'],
        ['a small program, 2048 MB', at('small', 2048),
            'press Start, wait for a dark blue picture'],
        ...game === null ? [] : /** @type {[string, string | null, string][]} */ ([
            [`the game's menu, ${memory} MB`, at(game, memory), 'press Start, wait for the menu'],
            ['the game two minutes into a level', null, 'load a level, play for two minutes'],
        ]),
    ];
    const keys = createInterface({ input: process.stdin, output: process.stdout });
    console.log(`${browser} ${ask('defaults', ['read', `/Applications/${browser}.app/Contents/Info`,
        'CFBundleShortVersionString']).trim()}; ${ask('sw_vers', ['-productVersion']).trim()}; ${
        ask('sysctl', ['-n', 'machdep.cpu.brand_string', 'hw.memsize']).trim()
            .replace('\n', ', ')}`);
    console.log('Close every other tab and window of the browser first.');
    const lines = [];
    for (const [name, page, todo] of points)
    {
        if (page !== null)
        {
            await keys.question(`\n${name}: close the last tab, press Enter to open the next `);
            ask('open', ['-a', browser, page]);
        }
        await keys.question(`${name}: ${todo}; then press Enter `);
        await seconds(APART_S);
        const reads = [];
        for (let read = 0; read < READS; read++)
        {
            const { page: pid, gpu } = processesOf(ask('ps', ['-axo', 'pid=,rss=,comm=']));
            const texts = [pid, gpu].map(one=>(one === null ? 'no such process'
                : ask('footprint', [String(one)])));
            const base = join(out, `${lines.length}-${read}`);
            writeFileSync(`${base}-page.txt`, texts[0]);
            writeFileSync(`${base}-gpu.txt`, texts[1]);
            if (read === READS - 1 && pid !== null)
            {
                writeFileSync(`${base}-vmmap.txt`, ask('vmmap', ['-summary', String(pid)]));
            }
            reads.push({ page: footprintOf(texts[0]), gpu: footprintOf(texts[1]) });
            await seconds(read < READS - 1 ? APART_S : 0);
        }
        lines.push(lineOf(name, reads));
        console.log(lines[lines.length - 1]);
        writeFileSync(join(out, 'summary.txt'), `${lines.join('\n')}\n`);
    }
    keys.close();
    server.close?.();
    console.log(`\nAll of it: ${out}`);
    if (lines.some(line=>line.endsWith('not measured')))
    {
        console.log('A point was not measured: its files say why; footprint may want sudo.');
        process.exitCode = 1;
    }
}
