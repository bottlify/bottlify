/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { libraries, serveStatic, shippedScript } from './server.mjs';

test('a source that imports a library core depends on by its name is served with a path the '
    + 'server answers, and that path serves the library', async()=>{
    const root = mkdtempSync(join(tmpdir(), 'server-'));
    writeFileSync(join(root, 'a.js'), 'import { openRing } from \'@bottlify/cellar\';\n'
        + 'export const m = await import("@bottlify/cellar");\nexport { openRing };\n'
        + 'export * as advanced from \'@bottlify/cellar/advanced\';\n');
    const server = await serveStatic({ sandboxDir: root, srcDir: root });
    try
    {
        const base = `http://127.0.0.1:${server.port}`;
        const text = await (await fetch(`${base}/src/a.js`)).text();
        assert.doesNotMatch(text, /['"]@bottlify\/cellar(\/[^'"]*)?['"]/, 'no bare name left');
        const paths = [...text.matchAll(/['"](\/[^'"]+)['"]/g)].map(match=>match[1]);
        assert.equal(paths.length, 3, 'every import points at a path, a declared subpath too');
        // The library's second entry (`exports` './advanced'), served as the first is.
        const advanced = await fetch(`${base}${paths[2]}`);
        assert.equal(advanced.status, 200);
        assert.match(await advanced.text(), /export/, 'the library\'s advanced entry');
        const library = await fetch(`${base}${paths[0]}`);
        assert.equal(library.status, 200);
        assert.match(library.headers.get('content-type') ?? '', /javascript/);
        assert.match(await library.text(), /export/, 'the library\'s entry');
        // A file the library imports relatively is served from beside it.
        const ring = await fetch(new URL('./ring.js', `${base}${paths[0]}`));
        assert.equal(ring.status, 200);
    }
    finally
    {
        await server.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test('every library core or cork depends on is served, each once', ()=>{
    const named = ['core', 'cork'].flatMap(one=>Object.keys(JSON.parse(readFileSync(
        new URL(`../../modules/${one}/package.json`, import.meta.url), 'utf8')).dependencies ?? {}));
    const served = libraries().map(one=>one.name);
    assert.deepEqual([...new Set(served)].sort(), [...new Set(named)].sort());
    assert.equal(served.length, new Set(served).size, 'no route twice');
});

test('what a run hands over in pieces is one file, begun empty, whole up to its last piece',
    async()=>{
        const root = mkdtempSync(join(tmpdir(), 'server-'));
        const file = join(root, 'pieces.gz');
        writeFileSync(file, 'of the run before');
        const server = await serveStatic({ sandboxDir: root, srcDir: root,
            receive: [{ path: '/__receive/pieces', file, pieces: true }] });
        try
        {
            assert.equal(readFileSync(file).length, 0);
            const pieces = [1, 2, 3].map(byte=>new Uint8Array(100000 * byte).fill(byte));
            for (const [k, piece] of pieces.entries())
            {
                const answer = await fetch(`http://127.0.0.1:${server.port}/__receive/pieces`,
                    { method: 'POST', body: piece });
                assert.equal(answer.status, 200);
                assert.deepEqual(gunzipSync(readFileSync(file)),
                    Buffer.concat(pieces.slice(0, k + 1)), 'written before the answer');
            }
            // Its folder gone: a write that fails is not answered as made.
            rmSync(root, { recursive: true, force: true });
            const refused = await fetch(`http://127.0.0.1:${server.port}/__receive/pieces`,
                { method: 'POST', body: pieces[0] });
            assert.equal(refused.status, 500);
        }
        finally
        {
            await server.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

test('a script as shipped keeps none of the instruments a bundle leaves out', ()=>{
    // By the name the build folds away: another there, and this one would leave them all in.
    const build = readFileSync(new URL('../../modules/core/scripts/build.mjs', import.meta.url),
        'utf8');
    const [, name] = /** @type {RegExpExecArray} */ (/DIAGNOSTICS_OFF = .*\{ '([^']+)': 'false' \}/
        .exec(build));
    const guarded = `if (${name} !== false && ready) { note(); }`;
    assert.equal(shippedScript('/src/a.js', guarded), 'if (false !== false && ready) { note(); }');
});
