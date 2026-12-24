/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The bytes the functions of one file made, for a path whose other files, fakes among them, make
 * garbage of their own. V8 books what a function makes on the one it was compiled into, so a
 * small function's garbage goes to its caller's file: 97% of it did in one measure, and a test
 * read nothing whatever the code made. Loaded, this turns that off for the whole process, before
 * the code under test is compiled, and each measure proves it: garbage made on purpose in a
 * third file has to be booked there. What a built-in makes is its caller's.
 *
 * A fraction handed to a function not taken in is a number on the heap, so this may read more
 * than the code makes in a run, never less. `allocation.fixture.js` measures all of it as it runs.
 */

import { Session } from 'node:inspector/promises';
import { setFlagsFromString } from 'node:v8';
import { makeOne } from './allocation-control.fixture.js';
import { profiledWindows } from './allocation.fixture.js';

setFlagsFromString('--no-turbo-inlining');
setFlagsFromString('--no-maglev-inlining');

/** The control's calls in a window: some 100 KB of garbage. */
const CONTROLS = 2000;
const held = { made: /** @type {number[] | null} */ (null) };
const control = ()=>{
    for (let k = 0; k < CONTROLS; k++)
    {
        makeOne(held, k);
    }
};
for (let k = 0; k < 50; k++)
{
    control();
}

/**
 * How many windows are measured unless told otherwise, up to the first with nothing made: on a
 * loaded machine code is compiled late, and makes in the first what it never makes again.
 */
const WINDOWS = 12;

/**
 * The bytes made in the functions of the files whose URL holds one of `files`, the least of
 * `windows` measures (`WINDOWS`). Throws where the control's garbage was not booked on its own
 * file, or where `work` calls nothing of one of `files`.
 *
 * @param {string | readonly string[]} files  such as `opengl/matrix.js`, or
 *     `/opengl/` for a folder
 * @param {() => unknown} work  awaited where it answers a promise
 * @param {{ windows?: number, interval?: number, idle?: readonly string[],
 *     named?: readonly string[] }} [options]
 *     `idle`: those of `files` that `work` is to call nothing of; `named`: the functions to
 *     count, in place of all of them
 * @returns {Promise<number>}
 */
export async function bytesMadeIn(files, work, options = {}){
    const { idle = [], named = null, windows = WINDOWS,
        ...others } = options;
    const profiled = { ...others, windows };
    const wanted = [files].flat();
    let least = Infinity;
    await profiledWindows(async()=>{
        await work();
        control();
    }, profiled, (/** @type {any} */ head)=>{
        let bytes = 0;
        let controlled = 0;
        let strayed = 0;
        /**
         * @param {any} node @param {string} url  of the nearest function that has one: what
         *     V8's own make for it, as `Float64Array` in code not optimised yet, is its
         * @param {string} by  that function's name
         */
        const walk = (node, url, by)=>{
            const { url: own, functionName } = node.callFrame;
            const at = own || url;
            const name = own ? functionName : by;
            bytes += isOf(at, wanted) && (named?.includes(name) ?? true) ? node.selfSize : 0;
            controlled += at.endsWith('/allocation-control.fixture.js') ? node.selfSize : 0;
            strayed += functionName === 'control' ? node.selfSize : 0;
            node.children.forEach((/** @type {any} */ child)=>walk(child, at, name));
        };
        walk(head, '', '');
        if (controlled < CONTROLS * 16 || strayed > controlled / 2)
        {
            throw new Error(`the measure cannot tell files apart: of garbage made on purpose it`
                + ` booked ${controlled} bytes on its file and ${strayed} on its caller's`);
        }
        least = Math.min(least, bytes);
        return bytes;
    });
    // After the measure: asking what ran throws the compiled code away.
    const ran = await ranBy(work);
    for (const file of wanted)
    {
        if (!idle.includes(file) && !ran.some(({ url })=>isOf(url, [file])))
        {
            throw new Error(`nothing of ${file} ran: its garbage was not measured`
                + ' (`idle` names a file the path no longer calls)');
        }
    }
    for (const name of named ?? [])
    {
        if (!ran.some(one=>one.name === name && isOf(one.url, wanted)))
        {
            throw new Error(`${name} did not run: its garbage was not measured`);
        }
    }
    return least;
}

/**
 * Whether a file is the code one of `files` names: never a test's or a fixture's own.
 *
 * @param {string} url @param {readonly string[]} files
 */
const isOf = (url, files)=>!/\.(i?test|fixture)\.js$/.test(url)
    && files.some(file=>url.includes(file));

/** The functions `work` calls, each with its file. @param {() => unknown} work */
async function ranBy(work){
    const session = new Session();
    session.connect();
    try
    {
        await session.post('Profiler.enable');
        await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
        await work();
        const { result } = await session.post('Profiler.takePreciseCoverage');
        return result.flatMap((/** @type {any} */ { url, functions })=>functions.filter(
            (/** @type {any} */ one)=>one.functionName !== '' && one.ranges[0].count > 0)
            .map((/** @type {any} */ one)=>({ url: /** @type {string} */ (url),
                name: /** @type {string} */ (one.functionName) })));
    }
    finally
    {
        session.disconnect();
    }
}
