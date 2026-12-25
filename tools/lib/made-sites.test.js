/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { counted } from './made-sites.mjs';

test('each place counts what it makes, nested ones apart, and the code answers as it did',
    async()=>{
        /** @type {import('./made-sites.mjs').Made} */
        const made = { sites: [], counts: [] };
        const source = `const TOP = { once: [1] };
            function tag(parts, by){ return parts[0] + by; }
            class One { list = []; get own(){ return this.list; } push(x){ this.list.push(x); } }
            export function run(n){
                const one = new One();
                for (let i = 0; i < n; i++)
                {
                    one.push({ i, of: [i, \`\${i}!\`], twice: ()=>i * 2, plain(){ return i; } });
                }
                const { a = [], ...rest } = { b: 1 };
                return [one.own.map(({ i, of, twice, plain })=>[i, of, twice(), plain()]), a, rest,
                    tag\`t\${n}\`, TOP.once.length];
            }`;
        const plain = await import(`data:text/javascript,${encodeURIComponent(source)}`);
        const text = counted(source, 'one.js', made);
        /** @type {any} */ (globalThis).__madeSites = made.counts;
        const { run } = await import(`data:text/javascript,${encodeURIComponent(text)}`);
        assert.deepEqual(run(3), plain.run(3));
        /** @type {Record<string, number>} */
        const by = {};
        made.sites.forEach(({ owner, kind }, at)=>{
            by[`${owner} ${kind}`] = (by[`${owner} ${kind}`] ?? 0) + made.counts[at];
        });
        // Lists: three of `of`, three of the map's, `a` and the answer. Objects: three, and one.
        assert.deepEqual(by, { 'list list': 1, 'run new One': 1, 'run object': 4, 'run list': 8,
            'run string': 3, 'run closure': 4 });
    });
