#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails on a new exported function that does not tell what it answers when there is no
 * memory for the call. The bridge answers a refusal as Windows does (`refuse` in
 * bridge/internal/dispatch.js): by the type of the result its `sig` writes, or by the
 * spec's `noRoom` where the type does not tell (a LONG, a DWORD, an int). A function with
 * neither answers 0, which may read as success, and the call is a loss.
 *
 * Every library is made, at both widths, and what it registers is asked. What is there
 * today is the baseline (`no-room-baseline.json`), a count a library, so the check passes
 * now and a new one fails it; the baseline only shrinks.
 *
 * What it cannot see: a COM method, whose table is made when an object of it is, and
 * whether a function that is refused half way has changed something already.
 *
 *     node tools/checks/check-no-room.mjs [--write] [--list [LIBRARY]]
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { isMain } from '../lib/common.mjs';
import { noRoomFor } from '../../modules/core/src/system/signature.js';

const BASELINE = new URL('./no-room-baseline.json', import.meta.url);

/**
 * The functions that do not tell, by library: a hook or a forwarding call answers nothing
 * of its own, and a stub of the engine's (`<name>`) is told by the function it stands for.
 *
 * @param {Iterable<{ name: string, sig?: string, noRoom?: number, hook?: boolean,
 *     forwards?: boolean }>} functions
 * @returns {Map<string, string[]>}
 */
export function untold(functions){
    /** @type {Map<string, string[]>} */
    const found = new Map();
    for (const fn of functions)
    {
        const at = fn.name.indexOf('!');
        if (at < 0 || fn.hook || fn.forwards || noRoomFor(fn) !== null)
        {
            continue;
        }
        const library = fn.name.slice(0, at);
        found.set(library, [...found.get(library) ?? [], fn.name.slice(at + 1)]);
    }
    return found;
}

/**
 * What is wrong against the baseline: a library with more than it had, or with fewer,
 * which the baseline is then to say.
 *
 * @param {Map<string, string[]>} found @param {Record<string, number>} baseline
 * @returns {string[]}
 */
export function against(found, baseline){
    return [...new Set([...found.keys(), ...Object.keys(baseline)])].sort().flatMap(library=>{
        const [now, was] = [found.get(library)?.length ?? 0, baseline[library] ?? 0];
        return now === was ? [] : [now > was
            ? `${library}: ${now} functions do not tell what they answer for want of memory, ${was}`
                + ' allowed - write the result\'s type in `sig`, or `noRoom`'
            : `${library}: ${now}, fewer than the ${was} allowed - run with --write`];
    });
}

/** Every function the libraries register, at both widths, the last of a name kept. */
async function registered(){
    const { createDispatcher } = await import(
        '../../modules/core/src/layers/bridge/internal/dispatch.js');
    const { measured } = await import('../../modules/core/scripts/build-library-sizes.mjs');
    const dispatcher = Object.getPrototypeOf(createDispatcher(/** @type {any} */ ({
        cpu: { bits: ()=>32 }, memory: {}, parking: {}, suspend: ()=>{} })));
    const { place } = dispatcher;
    /** @type {Map<string, any>} */
    const seen = new Map();
    dispatcher.place = function(/** @type {number} */ id, /** @type {any[]} */ ...placed){
        // What a function declares is on its spec until its first call (`declare`).
        place.call(this, id, ...placed);
        const fn = this.lookup(id);
        seen.set(fn.name, { ...fn, ...fn.spec, name: fn.name });
    };
    await measured(32, 'win7');
    await measured(64, 'win7');
    return seen;
}

if (isMain(import.meta.url))
{
    const seen = await registered();
    const found = untold(seen.values());
    const total = [...found.values()].reduce((sum, names)=>sum + names.length, 0);
    const list = process.argv.indexOf('--list');
    if (seen.size < 10_000)
    {
        console.error(`no room: only ${seen.size} functions were registered: not measured`);
        process.exit(1);
    }
    if (list > 0)
    {
        const only = process.argv[list + 1];
        for (const [library, names] of found)
        {
            console.log(only && only !== library ? '' : `${library}: ${names.join(' ')}`);
        }
        process.exit(0);
    }
    if (process.argv.includes('--write'))
    {
        writeFileSync(BASELINE, `${JSON.stringify(Object.fromEntries([...found]
            .map(([library, names])=>[library, names.length]).sort()), null, 1)}\n`);
    }
    const wrong = against(found, JSON.parse(readFileSync(BASELINE, 'utf8')));
    console[wrong.length ? 'error' : 'log'](wrong.length ? wrong.join('\n')
        : `no room: ${total} of ${seen.size} functions do not tell their answer, none new`);
    process.exit(wrong.length ? 1 : 0);
}
