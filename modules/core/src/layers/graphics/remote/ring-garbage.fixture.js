/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a ring bench (`tools/bench/*-ring-draws.mjs`) says a frame leaves for the collector, for
 * the gates: the totals of a run as it is, and the sites of one with nothing compiled into its
 * caller, since a small function's garbage is booked on that otherwise and its site reads none.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/** What `tools/lib/side-allocations.mjs` says of a run whose sites it could tell apart. */
const SITES_TOLD = 'sites: each booked on the function that allocated';

/**
 * A bench's words, the engine's code in it as a player has it (`tools/lib/shipped-form.mjs`).
 * @param {string} bench @param {readonly string[]} args @param {readonly string[]} [node]
 */
const saidBy = (bench, args, node = [])=>execFileSync(process.execPath, ['--import',
    new URL('../lib/shipped-form.mjs', pathToFileURL(bench)).href, ...node, bench, ...args],
{ encoding: 'utf8' });

/**
 * The KB a frame each side made, and the draws, submits and passes of it the device had, where the
 * bench says.
 *
 * @param {string} bench @param {readonly string[]} args
 */
export function garbageOf(bench, args){
    const out = saidBy(bench, [...args, '--sites', '0']);
    const total = /allocated a frame, sampled: engine (\d+) KB, worker (\d+) KB/.exec(out);
    assert.ok(total, `the bench said what each side allocated:\n${out.slice(-2000)}`);
    const sent = /the device had ([\d.]+) submits and ([\d.]+) passes a frame/.exec(out);
    return { engine: Number(total[1]), worker: Number(total[2]),
        drawn: Number(/the device drew (\d+) a frame/.exec(out)?.[1] ?? 0),
        ...sent ? { submits: Number(sent[1]), passes: Number(sent[2]) } : {} };
}

/**
 * Each site that made garbage in a frame, with its side and KB. A run whose sites cannot be
 * told from their callers fails.
 *
 * @param {string} bench @param {readonly string[]} args @param {readonly string[]} [node]  more of
 *     node's own words: how far its compilers go
 * @returns {{ side: string, site: string, kb: number }[]}
 */
export function garbageSitesOf(bench, args, node = []){
    const out = saidBy(bench, [...args, '--sites', '1000'],
        ['--no-turbo-inlining', '--no-maglev-inlining', ...node]);
    assert.ok(out.includes(`\n${SITES_TOLD}\n`), `the sites were told apart:\n${out.slice(-2000)}`);
    const sites = [...out.matchAll(/^ {2}(engine|worker) +(\d+) KB {2}(.+)$/gm)]
        .map(([, side, kb, site])=>({ side, site, kb: Number(kb) }));
    for (const side of ['engine', 'worker'])
    {
        assert.ok(sites.some(one=>one.side === side), `the bench listed the ${side}'s sites`);
    }
    return sites;
}
