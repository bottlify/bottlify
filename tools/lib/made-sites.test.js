/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countInto, counted } from './made-sites.mjs';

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
        countInto(made.counts);
        const { run } = await import(`data:text/javascript,${encodeURIComponent(text)}`);
        assert.deepEqual(run(3), plain.run(3));
        /** @type {Record<string, number>} */
        const by = {};
        made.sites.forEach(({ owner, kind }, at)=>{
            by[`${owner} ${kind}`] = (by[`${owner} ${kind}`] ?? 0) + made.counts[at];
        });
        // Lists: three of `of`, three of the map's, `a` and the answer. Objects: three, and one.
        assert.deepEqual(by, { 'list list': 1, 'run new One': 1, 'run object': 4, 'run list': 8,
            'run string': 3, 'run closure': 4, 'push room': 17, 'run room': 0, 'run .map()': 1 });
    });

test('a list grows as it is pushed onto past its room, and anew once it is set to no length',
    async()=>{
        const source = `const KEPT = [], own = { length: 3, push(){ return 'own'; } };
            export function fill(n){
                KEPT.length = own.length = 0;
                for (let i = 0; i < n; i++)
                {
                    (KEPT ?? []).push(i);
                }
                return [KEPT.push(), KEPT.at(-1), own.push(1), own.length, own.none?.a.push(2)];
            }
            export function drain(){ while (KEPT.length > 0) KEPT.pop(); return KEPT.push(1, 2); }`;
        /** @type {import('./made-sites.mjs').Made} */
        const made = { sites: [], counts: [] };
        const text = counted(source, 'one.js', made);
        countInto(made.counts);
        const { fill, drain } = await import(`data:text/javascript,${encodeURIComponent(text)}`);
        const room = ()=>made.sites.reduce((sum, { kind }, at)=>
            sum + (kind === 'room' ? made.counts.splice(at, 1, 0)[0] : 0), 0);
        assert.deepEqual(fill(18), [18, 17, 'own', 0, undefined]);
        // 1 + 0 + 16, then 18 + 9 + 16.
        assert.equal(room(), 17 + 43);
        // Emptied an element at a time, a list keeps its room.
        assert.equal(drain(), 2);
        assert.equal(room(), 0);
        fill(18);
        assert.equal(room(), 17 + 43, 'given up with its length, and taken again');
        const at = made.sites.findIndex(({ kind })=>kind === 'emptied');
        assert.equal(made.counts[at], 1, 'once with something in it');
    });

test('what no expression says is made is counted: iterators, rest parameters, engine copies',
    async()=>{
        const source = `function most(...given){ return Math.max(...given); }
            const own = { slice(){ return 0; }, from(){ return 0; } };
            export function run(list){
                let sum = 0, a = 0, b = 0;
                for (const one of list) { sum += one; }
                for (let i = 0; i < list.length; i++) { sum += list[i]; }
                const [first] = list;
                [a, b] = list;
                const { length } = list;
                return [sum, first, a, b, length, most(1, 2), list.slice(1).join(), own.slice(),
                    list?.at(0), list.none?.slice(0), own.from(), Array.from(list)];
            }`;
        /** @type {import('./made-sites.mjs').Made} */
        const made = { sites: [], counts: [] };
        const text = counted(source, 'one.js', made);
        const plain = await import(`data:text/javascript,${encodeURIComponent(source)}`);
        countInto(made.counts);
        const { run } = await import(`data:text/javascript,${encodeURIComponent(text)}`);
        assert.deepEqual(run([1, 2, 3]), plain.run([1, 2, 3]));
        /** @type {Record<string, number>} */
        const by = {};
        made.sites.forEach(({ owner, kind }, at)=>{
            by[`${owner} ${kind}`] = (by[`${owner} ${kind}`] ?? 0) + made.counts[at];
        });
        // A module's own method of an engine's name is counted with them.
        assert.deepEqual(by, { 'most rest': 1, 'most iterator': 1, 'run iterator': 3,
            'run .slice()': 2, 'run .join()': 1, 'run .from()': 1, 'run list': 1 });
    });
