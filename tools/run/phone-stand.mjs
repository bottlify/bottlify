#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A stand a phone is left on: its page plays a queue of runs by itself, tells a line a second of
 * what our engine says it holds, and where the browser closed the tab says after which line. It
 * answers at which megabyte of our own ledger, and at which stage of a load, a phone falls.
 *
 *     node tools/run/phone-stand.mjs QUEUE.json [--bundles bundles] [--port 8099] [--out DIR]
 *         [--fake-gpu]
 *
 * The queue: `{ "runs": [{ "name": "...", "build": "DIR of core.js", "bundle": "doom3",
 * "args": "+map ...", "address": "mode=launcher&cores=1&memory=512", "cork": {}, "app": {},
 * "mount": {}, "seconds": 60, "loadMost": 600, "times": 3, "fresh": false }] }`. `address` is the
 * player's page's (`play/modes.js`, which has the launcher's own options as a mode), a name not
 * known refused; `cork` the translator's settings, `app` createApp's own, `mount` its bundle's,
 * each over the address; `seconds` how long after the level begins, `loadMost` how long it has to
 * come to it; `fresh` the origin's storage emptied first. A folder is from the queue's own.
 *
 * `--fake-gpu`: a card that takes every call and draws nothing (`lib/fake-gpu.mjs`), for a machine
 * with none: a level is reached there, and its speed and the card's memory are nobody's.
 *
 * With `"cork": { "emitRust": true }` a run says what the emitter in Rust took and why it left the
 * rest (`"counted"`: the JavaScript alone by the same clock, the other arm).
 *
 * It listens on this machine only, as every server here: a phone needs https for shared memory, by
 * whatever passes it on. Each run is a file of lines in the folder, `runs.json` how each ended; a
 * stand started again on a folder goes on. One tab at a time: a second one's asking reads as a
 * fall of the first. `left`, by hand or in the background, is no fall and is run again.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, isMain, option } from '../lib/common.mjs';
import { describeEmitters } from '../lib/run-report.mjs';
import { tickScript } from '../lib/thread-ticks.mjs';
import { fakeGpuModule } from '../lib/fake-gpu.mjs';
import { serveStatic } from '../lib/server.mjs';
import { ensureEntry } from './play.mjs';
import { settingsOf } from './play/modes.js';
import { sumOf } from './phone-stand/ledger.js';

const PAGE = fileURLToPath(new URL('./phone-stand/', import.meta.url));
/** The workers whose timers are listened for: the engine's thread, and a program's own. */
const ENGINE = ['engine', 'program.engine', 'process'];
/** Seconds a run has to come to its level, where the queue does not say. */
const LOAD_MOST_S = 600;
/** A run left by hand is tried so many times over in all. */
const LEFT_MOST = 20;

/**
 * @typedef {{ name: string, build: string, bundle: string, args?: string, cork?: any, app?: any,
 *     mount?: any, address?: string, seconds?: number, times?: number,
 *     loadMost?: number, fresh?: boolean }} Asked
 * @typedef {{ asked: number, time: number, end: string | null, last: any, ledger: any,
 *     before?: any, read?: Record<string, number>, emitters?: any, told?: number,
 *     heard?: number, silentMs?: number, hidden?: boolean,
 *     ticks?: Record<string, import('../lib/thread-ticks.mjs').Ticks> }} Run  `end`: null while it
 *     is under way, `last`: its last line, `ledger`: the last it told, `before`: the one before
 *     that, `read`: the files read between the two, `told`: when its last second was, `ticks`: its
 *     threads' timers, as last told, `heard`: when its last line came by this machine's clock,
 *     `silentMs`: from then until the page that fell asked again
 */

/**
 * The queue as it is played: which run is next, and how each ended.
 * @param {Asked[]} asked @param {Run[]} [runs]  of a stand begun before
 */
export function standQueue(asked, runs = []){
    /** A run that began and told no end: the tab was closed on it. */
    const settle = (/** @type {number} */ now)=>{
        const open = runs.at(-1);
        if (open?.end === null)
        {
            // One in the background is closed by the phone for reasons of its own.
            open.end = open.hidden ? 'left' : 'fallen';
            open.silentMs = now - (open.heard ?? now);
        }
    };
    /** What is still to be played, the first of it. */
    const due = ()=>{
        if (runs.filter(({ end })=>end === 'left').length >= LEFT_MOST)
        {
            return null;
        }
        for (const [index, { times = 1 }] of asked.entries())
        {
            const played = runs.filter(run=>run.asked === index && run.end !== 'left').length;
            if (played < times)
            {
                return { index, time: played + 1 };
            }
        }
        return null;
    };
    return {
        runs,
        /** The page asks: what was under way is over, and this is next. */
        next(now = Date.now()){
            settle(now);
            const one = due();
            if (one === null)
            {
                return { run: null, said: describeRuns(asked, runs) };
            }
            return { seconds: 60, times: 1, loadMost: LOAD_MOST_S, ...asked[one.index],
                run: runs.length, build: one.index, time: one.time };
        },
        /**
         * A line of a run; false where it is of none that is under way.
         * @param {number} run @param {any} line @param {number} [now]
         */
        line(run, line, now = Date.now()){
            if (run === runs.length && line.begin)
            {
                runs.push({ asked: line.begin.build, time: line.begin.time, end: null, last: line,
                    ledger: null, heard: now });
                return true;
            }
            const of = runs[run];
            if (!of || of.end !== null)
            {
                return false;
            }
            of.last = line;
            of.heard = now;
            if (line.ledger)
            {
                Object.assign(of, { before: of.ledger, ledger: line.ledger, read: line.read });
            }
            of.told = line.second ? line.t : of.told;
            of.ticks = line.ticks ?? of.ticks;
            of.emitters = line.emitters ?? of.emitters;
            of.hidden = line.visible === undefined ? of.hidden : !line.visible;
            of.end = line.end ?? null;
            return true;
        },
    };
}

const MB = 1048576;
/** @param {number | undefined} bytes */
const mb = bytes=>(bytes === undefined ? '-' : (bytes / MB).toFixed(0));

/** What a run told it holds, in megabytes. @param {any} ledger */
const describeLedger = ledger=>(ledger ? `told ${mb(sumOf(ledger))} MB: memory ${
    mb(ledger.committed)} (cache ${mb(ledger['machine cache'])}), modules ${
    mb(ledger.moduleBytes)}, card's buffers ${mb(ledger.buffers)} and textures ${
    mb(ledger.textures)}${'card staging' in ledger
    ? `, staging ${mb(ledger['card staging'])}` : ''}` : 'told nothing it holds');

/** Files named of a run's last second. */
const READ_NAMED = 3;
/** What a run that fell did in the last second it told. @param {Run} run */
function describeLastSecond({ before, ledger, read = {} }){
    if (!before)
    {
        return '';
    }
    const more = (/** @type {string} */ name)=>(ledger[name] ?? 0) - (before[name] ?? 0);
    const files = Object.entries(read).sort((a, b)=>b[1] - a[1]).slice(0, READ_NAMED)
        .map(([path, bytes])=>`${path} ${(bytes / MB).toFixed(1)} MB`);
    const grown = ((sumOf(ledger) - sumOf(before)) / MB).toFixed(1);
    return `; its last second: ${files.length > 0 ? `read ${files.join(', ')}` : 'no file read'}, ${
        more('regions')} regions more, ${more('modules')} modules, told ${grown} MB more`;
}

/** The longest silence of each thread's timers. @param {Run['ticks']} ticks */
const describeTicks = (ticks = {})=>(Object.keys(ticks).length === 0 ? ''
    : `; timers silent at the longest: ${Object.entries(ticks).map(([name, { longestMs }])=>
        `${name} ${(longestMs / 1000).toFixed(1)} s`).join(', ')}`);

/** Past how long before a run's last word its last second is an old one, ms. */
const OLD_MS = 3000;
/** Said where the figures of a run are not of its end. @param {Run} run */
const describeAge = ({ told = Infinity, last })=>(last.t - told > OLD_MS
    ? `; ITS SECONDS STOPPED COMING ${((last.t - told) / 1000).toFixed(0)} s BEFORE,`
        + ' the figures are of then' : '');

/** A run a line. @param {Asked[]} asked @param {Run[]} runs */
export const describeRuns = (asked, runs)=>runs.map(run=>{
    const { asked: index, time, end, last, ledger } = run;
    const why = last.why ? ` (${last.why.split('\n')[0].slice(0, 160)})` : '';
    return `${asked[index].name} ${time}: ${end ?? 'under way'}, ${last.stage} at ${
        (last.t / 1000).toFixed(0)} s${why}; ${describeLedger(ledger)}${describeAge(run)}${
        describeTicks(run.ticks)}${
        end === 'fallen' ? `${describeLastSecond(run)}; the page was back ${
            ((run.silentMs ?? 0) / 1000).toFixed(1)} s after its last line` : ''}${
        describeEmitters(run).map(line=>`\n    ${line}`).join('')}`;
}).join('\n');

/** @param {string[]} argv */
async function main(argv){
    if (!argv[0] || argv[0].startsWith('--'))
    {
        throw new Error('phone-stand.mjs QUEUE.json [--bundles DIR] [--port 8099] [--out DIR]');
    }
    const from = resolve(argv[0]);
    /** @type {Asked[]} */
    const asked = JSON.parse(readFileSync(from, 'utf8')).runs;
    const bundles = resolve(option(argv, '--bundles', '') || join(REPO_ROOT, 'bundles'));
    const out = resolve(option(argv, '--out', '')
        || `${from.replace(/\.json$/, '')}-runs`);
    const builds = asked.map(({ build })=>resolve(dirname(from), build));
    for (const [index, { name, bundle, address = '', app = {} }] of asked.entries())
    {
        // One not known is refused here, with nobody at the phone to see it.
        settingsOf(new URLSearchParams(address));
        if (app.cork)
        {
            throw new Error(`${name}: the translator's settings go into "cork", not "app"`);
        }
        if (!existsSync(join(builds[index], 'core.js')))
        {
            throw new Error(`${name}: no core.js in ${builds[index]}`);
        }
        await ensureEntry(join(bundles, bundle));
    }
    mkdirSync(out, { recursive: true });
    const kept = join(out, 'runs.json');
    const queue = standQueue(asked, existsSync(kept) ? JSON.parse(readFileSync(kept, 'utf8')) : []);
    /** Tells the runs that ended since. */
    let told = queue.runs.filter(({ end })=>end !== null).length;
    const save = ()=>{
        writeFileSync(kept, JSON.stringify(queue.runs, null, 1));
        for (; queue.runs[told] && queue.runs[told].end !== null; told++)
        {
            appendFileSync(fileOf(told), `${JSON.stringify({ ended: queue.runs[told].end })}\n`);
            console.log(describeRuns(asked, [queue.runs[told]]));
        }
    };
    /** @param {number} run */
    const fileOf = run=>join(out, `${String(run).padStart(3, '0')}-${
        asked[queue.runs[run].asked].name.replace(/[^\w.-]+/g, '-')}.jsonl`);
    const before = argv.includes('--fake-gpu') ? join(out, 'fake-gpu.js') : null;
    before && writeFileSync(before, await fakeGpuModule());
    const server = await serveStatic({ sandboxDir: PAGE,
        script(path, code){
            const [, worker] = /^\/build\/\d+\/([\w.]+)\.worker\.js$/.exec(path) ?? [];
            return !worker ? code : `${before ? 'import \'/fake-gpu.js\';' : ''}${
                ENGINE.includes(worker) ? tickScript(worker) : ''}${code}`;
        },
        srcDir: join(REPO_ROOT, 'modules', 'core', 'src'), coi: true,
        port: Number(option(argv, '--port', '8099')),
        extra: [{ prefix: '/bundles/', root: bundles },
            // The page's scripts import one another where they lie in the tree.
            ...['tools', 'modules'].map(one=>
                ({ prefix: `/${one}/`, root: join(REPO_ROOT, one) })),
            ...builds.map((root, index)=>({ prefix: `/build/${index}/`, root }))],
        answer({ pathname }, body){
            if (body !== null && pathname === '/next')
            {
                const next = queue.next();
                save();
                return { json: next };
            }
            const [, run] = /^\/line\/(\d+)$/.exec(pathname) ?? [];
            if (body !== null && run)
            {
                const line = JSON.parse(body);
                const taken = queue.line(Number(run), line);
                if (taken)
                {
                    appendFileSync(fileOf(Number(run)), `${body}\n`);
                    (line.begin || line.end) && save();
                }
                return { json: { taken } };
            }
            if (before && pathname === '/fake-gpu.js')
            {
                return { file: before };
            }
            return /^\/(?:run\/\d+)?$/.test(pathname) ? { file: join(PAGE, 'index.html') } : null;
        } });
    console.log(`${asked.reduce((sum, { times = 1 })=>sum + times, 0)} runs, ${
        told} there already, into ${out}\nopen http://localhost:${server.port}/ (${
        basename(from)})`);
}

if (isMain(import.meta.url))
{
    await main(process.argv.slice(2));
}
