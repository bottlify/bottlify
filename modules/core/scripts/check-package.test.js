/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The publish gate with the prebuilt binaries optional: a `dist/` that leaves
 * out the video decoder passes; when a binary is present it is still held to a
 * size floor, and a missing file the package actually promises still fails.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    chunkProblems, closureProblems, packageProblems, sourceClosure,
} from './check-package.mjs';

const manifest = {
    exports: {
        '.': './dist/core.js',
        './engine.worker.js': './dist/engine.worker.js',
        './worklet.js': './dist/worklet.js',
        './video-decoder.wasm': './dist/vendor/video-decoder.wasm',
        './package.json': './package.json',
    },
};

/** The files every build has, without any optional vendor binary. */
const core = [
    { path: 'dist/core.js', size: 4096 },
    { path: 'dist/engine.worker.js', size: 4096 },
    { path: 'dist/worklet.js', size: 4096 },
    { path: 'dist/vendor/manifest.json', size: 64 },
    { path: 'dist/cork/index-rust.js', size: 4096 },
    { path: 'dist/cork/translator-rust.worker.js', size: 4096 },
    { path: 'dist/cork/ahead.worker.js', size: 4096 },
    { path: 'dist/cork/cork-emit-rust-0123ABCD.wasm', size: 900 * 1024 },
    { path: 'dist/cork/cork-emit-rust64-0123ABCD.wasm', size: 900 * 1024 },
    { path: 'package.json', size: 64 },
    { path: 'LICENSE', size: 64 },
    { path: 'THIRD-PARTY-NOTICES.md', size: 64 },
];

test('a dist without the optional binaries passes', ()=>{
    assert.deepEqual(packageProblems(core, manifest), []);
});

test('a dist without the emitter in Rust, or with a stub of it, fails', ()=>{
    for (const build of ['cork-emit-rust', 'cork-emit-rust64'])
    {
        const name = `dist/cork/${build}-0123ABCD.wasm`;
        const others = core.filter(({ path })=>path !== name);
        for (const files of [others, [...others, { path: name, size: 1024 }]])
        {
            assert.deepEqual(packageProblems(files, manifest),
                [`dist/cork/${build}-*.wasm: not in the tarball, or too small`]);
        }
    }
});

test('a dist with the emitter in JavaScript fails', ()=>{
    assert.deepEqual(packageProblems([...core, { path: 'dist/cork/index.js', size: 4096 }], manifest),
        ['dist/cork/index.js: brings the emitter in JavaScript, which no run of a package has']);
});

test('a binary present is held to the size floor', ()=>{
    const files = [...core, { path: 'dist/vendor/video-decoder.wasm', size: 1024 }];
    const problems = packageProblems(files, manifest);
    assert.ok(problems.some(problem=>problem.includes('dist/vendor/video-decoder.wasm')),
        JSON.stringify(problems));
});

test('a full-size binary passes', ()=>{
    const files = [...core, { path: 'dist/vendor/video-decoder.wasm', size: 300 * 1024 }];
    assert.deepEqual(packageProblems(files, manifest), []);
});

test('a file the package promises and is not optional still fails', ()=>{
    const files = core.filter(file=>file.path !== 'dist/worklet.js');
    const problems = packageProblems(files, manifest);
    assert.ok(problems.some(problem=>problem.includes('dist/worklet.js')),
        JSON.stringify(problems));
});

test('a package without its translator fails', ()=>{
    const files = core.filter(file=>!file.path.startsWith('dist/cork/'));
    const problems = packageProblems(files, manifest);
    assert.ok(problems.some(problem=>problem.includes('dist/cork/index-rust.js')),
        JSON.stringify(problems));
});

test('a source entry needs every module it imports packed, and no type a comment names', ()=>{
    const sources = {
        'src/entry.js': [
            '/** @param {import(\'./types.js\').T} t */',
            "import { a } from './a.js';",
            "export { b } from './dir/b.js';",
            "const later = ()=>import('./lazy.js');",
        ].join('\n'),
        // A worker started beside itself is a module of the package too.
        'src/a.js': "import './side.js';\nnew Worker(new URL('./a.worker.js', import.meta.url));",
        'src/dir/b.js': "import { c } from '../c.js';",
        'src/side.js': '', 'src/c.js': '', 'src/lazy.js': '', 'src/a.worker.js': '',
    };
    /** @param {string} path */
    const read = path=>/** @type {Record<string, string>} */ (sources)[path];
    assert.deepEqual(sourceClosure(['src/entry.js'], read), ['src/a.js', 'src/a.worker.js',
        'src/c.js', 'src/dir/b.js', 'src/entry.js', 'src/lazy.js', 'src/side.js']);
    const entry = { exports: { '.': './dist/core.js', './entry': './src/entry.js' } };
    const files = ['src/entry.js', 'src/a.js', 'src/a.worker.js', 'src/side.js', 'src/dir/b.js',
        'src/lazy.js'].map(path=>({ path }));
    assert.deepEqual(closureProblems(files, entry, read),
        ['src/c.js: imported by a source entry, not in the tarball']);
});

test('a chunk a built module names is packed, and one nothing names is an old build\'s', ()=>{
    const built = {
        'dist/engine.worker.js': 'import{a}from"./core-chunk-AAAAAAAA.js";a();',
        'dist/core-chunk-AAAAAAAA.js': 'var a=()=>import("./core-inguest.x86-BBBBBBBB.js");',
        'dist/core-inguest.x86-BBBBBBBB.js': '',
        'dist/cork/index.js': 'import"./cork-chunk-CCCCCCCC.js";',
        'dist/cork/cork-chunk-CCCCCCCC.js': 'new URL("./cork-emit-rust-EEEEEEEE.wasm",u)',
        'dist/cork/cork-emit-rust-EEEEEEEE.wasm': '',
    };
    /** @param {string} path */
    const read = path=>/** @type {Record<string, string>} */ (built)[path] ?? '';
    const files = Object.keys(built).map(path=>({ path }));
    assert.deepEqual(chunkProblems(files, read), []);
    assert.deepEqual(chunkProblems(files.filter(({ path })=>!/BBBB|CCCC|EEEE/.test(path)), read), [
        'dist/core-inguest.x86-BBBBBBBB.js: named by dist/core-chunk-AAAAAAAA.js, '
            + 'not in the tarball',
        'dist/cork/cork-chunk-CCCCCCCC.js: named by dist/cork/index.js, not in the tarball',
    ]);
    assert.deepEqual(chunkProblems([...files, { path: 'dist/core-chunk-DDDDDDDD.js' }], read),
        ['dist/core-chunk-DDDDDDDD.js: a chunk no built module names']);
    assert.deepEqual(chunkProblems(files.filter(({ path })=>!/EEEE/.test(path)), read),
        ['dist/cork/cork-emit-rust-EEEEEEEE.wasm: named by dist/cork/cork-chunk-CCCCCCCC.js, '
            + 'not in the tarball']);
    assert.deepEqual(chunkProblems([...files,
        { path: 'dist/cork/cork-emit-rust-FFFFFFFF.wasm' }], read),
    ['dist/cork/cork-emit-rust-FFFFFFFF.wasm: a chunk no built module names']);
});
