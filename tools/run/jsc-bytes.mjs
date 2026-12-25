#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How many bytes a call leaves for the collector of JavaScriptCore, Safari's engine, by the
 * engine's own log of its collections (`JSC_logGC`), on Bun. What it makes of a thing is not
 * V8's: a list spread into a call is made again there and is nothing in Chrome, and a fraction
 * is no object. MODULE exports the functions to compare, each handed its turn. Bun is no
 * dependency of ours: the caller says where it is, and without it nothing is measured.
 *
 *     node tools/run/jsc-bytes.mjs --bun PATH MODULE [--calls 1000000]
 */

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain, number, option } from '../lib/common.mjs';

const RUN = fileURLToPath(new URL('./jsc-bytes-run.mjs', import.meta.url));

/**
 * The bytes between two marks of the engine's log: each collection says what was allocated
 * since the one before (`ca=`), the last one, asked for, what was left.
 *
 * @param {string} log @param {number} calls
 * @returns {{ name: string, bytes: number, collections: number }[]}  bytes a call; the
 *     collections beside the one asked for
 */
export function bytesOf(log, calls){
    /** @type {{ name: string, bytes: number, collections: number }[]} */
    const measured = [];
    let open = false;
    for (const line of log.split('\n'))
    {
        const from = /^FROM (.*)$/.exec(line);
        if (from)
        {
            measured.push({ name: from[1], bytes: 0, collections: -1 });
            open = true;
        }
        open &&= line !== 'UNTIL';
        const cycle = open && / ca=([0-9.]+)kb/.exec(line);
        if (cycle)
        {
            const one = measured[measured.length - 1];
            one.bytes += Number(cycle[1]) * 1024 / calls;
            one.collections++;
        }
    }
    const [object, nothing] = measured;
    if (!(object?.bytes > 16) || !(nothing?.bytes < 1))
    {
        throw new Error(`not measured: an object made a call read as ${object?.bytes} bytes and`
            + ` a call that makes none as ${nothing?.bytes}`);
    }
    return measured;
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const bun = option(argv, '--bun');
    const calls = number(argv, '--calls', 1_000_000);
    const module = argv.find((arg, at)=>!arg.startsWith('--') && !argv[at - 1]?.startsWith('--'));
    const run = bun && module ? spawnSync(bun, [RUN, resolve(module), String(calls)],
        { encoding: 'utf8', maxBuffer: 1 << 30,
            env: { ...process.env, BUN_JSC_logGC: '1' } }) : null;
    if (!run || run.status !== 0)
    {
        console.error(run ? `not measured: ${run.error ?? run.stderr.slice(-600)}`
            : 'not measured: say --bun PATH and a module whose functions are to be called');
        process.exit(1);
    }
    for (const { name, bytes, collections } of bytesOf(run.stderr, calls))
    {
        console.log(`${bytes.toFixed(1).padStart(8)} bytes a call, ${
            String(collections).padStart(5)} collections  ${name}`);
    }
}
