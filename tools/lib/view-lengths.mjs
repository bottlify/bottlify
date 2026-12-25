/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which places of ours ask a view of a whole memory for its `length`, in a node run this is
 * loaded into (`node --import`) and in every worker of it.
 *
 * V8 13.6 (Node 24) compiles `at < view.length` for a view that was small once and keeps the
 * length as 32 bits: of a byte view from 2 GiB on it is negative, and every place is past the
 * end. `byteLength`, and a number of our own, are right. A view is as long as the bottle, so
 * the places are found in any run, by the longest views of it, not only at 2 GiB.
 *
 * Each is added once a thread to the file `$BOTTLIFY_VIEW_LENGTHS`, as `file:function` a line.
 */

import { appendFileSync } from 'node:fs';

const OUT = process.env.BOTTLIFY_VIEW_LENGTHS;
/** Longer than any array the engine makes; shorter than the smallest bottle's memory. */
const LONG = 0x4000000;
const OURS = /[/\\](modules[/\\](?:core|cork)|cellar)[/\\](?:src|dist)[/\\](.+?):\d+:\d+\)?$/;
const TESTS = /\.(?:test|itest|fixture)\.m?js|[/\\]testing[/\\]/;

if (OUT)
{
    const typed = Object.getPrototypeOf(Uint8Array.prototype);
    const { get } = /** @type {PropertyDescriptor} */ (
        Object.getOwnPropertyDescriptor(typed, 'length'));
    /** @type {Set<string>} */
    const seen = new Set();
    const note = ()=>{
        const frame = String(new Error().stack).split('\n')[3] ?? '';
        const place = OURS.exec(frame);
        if (!place || TESTS.test(frame))
        {
            return;
        }
        const name = /^\s*at (?:async )?(?:Object\.)?(\S+) \(/.exec(frame)?.[1] ?? '';
        const site = `${place[1]}/${place[2]}:${name}`.replaceAll('\\', '/');
        if (!seen.has(site))
        {
            seen.add(site);
            appendFileSync(OUT, `${site}\n`);
        }
    };
    Object.defineProperty(typed, 'length', { configurable: true, get(){
        const length = /** @type {() => number} */ (get).call(this);
        // Two bytes an element at most: dwords are past 32 bits only from 8 GiB on.
        if (length >= LONG && this.BYTES_PER_ELEMENT <= 2)
        {
            note();
        }
        return length;
    } });
}
