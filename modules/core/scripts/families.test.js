/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A family's files run as its sources do: each module once in a worker, whichever file asks for
 * it, after what it imports; what one worker alone starts is not started by another.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildFamily } from './families.mjs';

/** What each module says as it runs is what is looked at. */
const SOURCES = {
    // The page has the least: its modules are the workers' first layer.
    'page.js': `import './before.js'; globalThis.said.push('page');
        export const program = ()=>import('./order.js');`,
    'first.worker.js': `import './order.js'; import { count } from './state.js';
        import './first-only.js'; count.n++; globalThis.said.push('first ' + count.n);
        export const later = ()=>import('./library.js');
        export const known = ()=>import('./state.js');`,
    'second.worker.js': `import './order.js'; import { count } from './state.js';
        count.n++; globalThis.said.push('second ' + count.n);`,
    'meter.js': 'export const measure = ()=>"a measurement";',
    'order.js': 'import "./before.js"; import "./meter.js"; globalThis.said.push("order");',
    'before.js': 'globalThis.said.push("before");',
    'first-only.js': 'globalThis.said.push("first only");',
    'state.js': `export * from './names.js'; export const count = { n: 0 };
        export default function named(){ return count.n; }`,
    'names.js': 'export const { a, b: [b] } = { a: 1, b: [2] }; export class Named {}',
    // A library that asks the worker's own modules for what it shares, and has one of its own.
    'library.js': `import named, { count, a, b, Named } from './state.js';
        import './shared.js'; import { measure } from './meter.js'; if (false) measure();
        count.n++; globalThis.said.push(['library', named(), a, b, Named.name].join(' '));
        export const next = ()=>import('./other.js');`,
    'other.js': `import './shared.js'; import * as state from './state.js';
        globalThis.said.push('other ' + state.count.n);`,
    'shared.js': 'globalThis.said.push("shared");',
};

test('each module runs once, where and when its source would', async()=>{
    const dir = await mkdtemp(join(tmpdir(), 'family-'));
    try
    {
        await Promise.all(Object.entries(SOURCES).map(([file, text])=>
            writeFile(join(dir, file), text)));
        const files = await buildFamily({ name: 'core', options: { bundle: true, format: 'esm',
            minifySyntax: true }, layers: { page: [join(dir, 'page.js')],
            both: ['first.worker.js', 'second.worker.js'].map(file=>join(dir, file)) } });
        assert.ok([...files.values()].every(text=>!text.includes('a measurement')),
            'a name a file only mentions keeps no code');
        const out = await mkdtemp(join(dir, 'out-'));
        await writeFile(join(out, 'package.json'), '{ "type": "module" }');
        await Promise.all([...files].map(([file, text])=>writeFile(join(out, file), text)));
        for (const layer of ['page', 'both'])
        {
            assert.equal([...files.keys()].filter(file=>
                new RegExp(`^core-${layer}-[A-Z0-9]{8}\\.js$`).test(file)).length, 1, layer);
        }
        /** @type {string[]} */
        const said = /** @type {any} */ (globalThis).said = [];
        const first = await import(pathToFileURL(join(out, 'first.worker.js')).href);
        assert.deepEqual(said, ['before', 'order', 'first only', 'first 1']);
        const library = await first.later();
        assert.deepEqual(said.splice(0).slice(4), ['shared', 'library 2 1 2 Named'],
            'it counts on the worker\'s own count');
        await library.next();
        assert.deepEqual(said.splice(0), ['other 2'], 'and what two libraries share runs once');
        assert.equal((await first.known()).count.n, 2, 'a lazy import of what is here is the same');
        const page = await import(pathToFileURL(join(out, 'page.js')).href);
        assert.deepEqual(said.splice(0), ['page'], 'on the layer that is there already');
        await page.program();
        assert.deepEqual(said, [], 'and what it asks of a later layer is that layer');
        const second = (/** @type {string} */ file)=>[...files.get(file)?.matchAll(
            /["']\.\/([^"']+)["']/g) ?? []].map(([, one])=>one);
        assert.ok(second('second.worker.js').every(file=>!files.get(file)?.includes('first only')),
            'the second worker does not load the first\'s own');
    }
    finally
    {
        delete (/** @type {any} */ (globalThis)).said;
        await rm(dir, { recursive: true, force: true });
    }
});
