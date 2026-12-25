/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { Session } from 'node:inspector/promises';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { calledIn, hotOf } from './hot-functions.mjs';

test('each form of function is counted under its own name, as V8 counts it', async()=>{
    const root = await mkdtemp(join(tmpdir(), 'hot-'));
    const folder = join(root, 'modules', 'core', 'src');
    const session = new Session();
    try
    {
        await mkdir(folder, { recursive: true });
        await writeFile(join(root, 'package.json'), '{ "type": "module" }');
        await writeFile(join(folder, 'forms.js'), `
            function declared(n){ return n + 1; }
            const arrow = n=>n + 1;
            const table = { method(n){ return n + 1; }, property: n=>n + 1,
                get got(){ return 1; }, async later(n){ return n; } };
            class Kept { own(n){ return n + 1; } static fixed(n){ return n + 1; } }
            const never = ()=>0;
            export const run = ()=>{
                const kept = new Kept();
                for (let i = 0; i < 1000; i++)
                {
                    declared(i); arrow(i); table.method(i); table.property(i); table.got;
                    table.later(i); kept.own(i); Kept.fixed(i); [i].forEach(one=>one + 1);
                }
                return never;
            };`);
        session.connect();
        await session.post('Profiler.enable');
        await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
        const { run } = await import(pathToFileURL(join(folder, 'forms.js')).href);
        run();
        const { result } = await session.post('Profiler.takePreciseCoverage');
        const text = await readFile(join(folder, 'forms.js'), 'utf8');
        const called = calledIn(result.filter(({ url })=>url.endsWith('/forms.js')), 2, ()=>text);
        const hot = hotOf(called, 500);
        assert.deepEqual(Object.values(hot).map(Object.keys), [['(anonymous) in run', 'arrow',
            'declared', 'fixed', 'own', 'table.got', 'table.later', 'table.method',
            'table.property']], 'and neither `run`, nor `never`');
        assert.ok(Object.values(hot).flatMap(Object.values).every(rate=>rate === 500));
        assert.deepEqual(hotOf(called, 501), {}, 'a thousand calls in 2 s are 500 a second');
    }
    finally
    {
        session.disconnect();
        await rm(root, { recursive: true, force: true });
    }
});
