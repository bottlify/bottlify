/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A setting nobody has, or a value of another kind, is said as the run begins, once: a run was
 * measured for the Rust emitter on a branch without it, and nothing told that it was not asked.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];
/** @param {string} text */
const ascii = text=>[...text].map(character=>character.charCodeAt(0)).concat(0);

const child = ()=>buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] },
    code: ({ iat })=>[0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess'))] });
/** Starts it, waits for it and exits: a run of two processes. */
const parent = ()=>buildExe({
    imports: { 'KERNEL32.dll': ['CreateProcessA', 'WaitForSingleObject', 'ExitProcess'] },
    data: { command: ascii('C:\\App\\child.exe'), startup: [...u32(68), ...new Array(64).fill(0)],
        info: new Array(16).fill(0) },
    codeSize: 0x80,
    code: ({ iat, at })=>[0x68, ...u32(at('info')), 0x68, ...u32(at('startup')),
        0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x68, ...u32(at('command')), 0x6a, 0,
        0xff, 0x15, ...u32(iat('CreateProcessA')), 0x6a, 0xff, 0xff, 0x35, ...u32(at('info')),
        0xff, 0x15, ...u32(iat('WaitForSingleObject')),
        0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess'))],
});

/** What a run of these options says of them. @param {any} options */
async function said(options){
    const app = await createApp({ executable: parent(), imagePath: 'C:\\App\\parent.exe',
        concurrency: 2, storage: { load: async()=>({ files: [
            { path: 'C:\\App\\child.exe', bytes: child() }] }) }, ...options });
    /** @type {string[]} */
    const heard = [];
    app.on('divergence', (/** @type {any} */ { api, detail })=>{
        api === 'createApp' && heard.push(detail);
    });
    try
    {
        assert.equal(await app.run({ timeoutMs: 60_000 }), 0, 'and the run goes on');
    }
    finally
    {
        await app.dispose();
    }
    return heard;
}

test('a setting of no name here or of another kind is said once a run, wherever it is given',
    { timeout: 120_000 }, async()=>{
        assert.deepEqual(await said({ maxFsp: 60, traceStrings: 'yes', cpu: { core: 1 },
            graphics: { raster: false },
            cork: { config: { emitRst: 'alone', timings: 1, sliceMs: null } } }), [
            'maxFsp is no setting this engine has',
            'traceStrings is "yes", where it takes boolean',
            'cpu.core is no setting this engine has',
            'cork.config.emitRst is no setting this engine has',
            'cork.config.timings is 1, where it takes boolean',
            'cork.config.sliceMs is null, where it takes number']);
    });

test('and of what is right nothing is said', { timeout: 120_000 }, async()=>{
    assert.deepEqual(await said({ maxFps: 60, cpu: { cores: 2 }, graphics: { raster: false },
        cork: { config: { timings: true, sliceMs: Infinity, leaveOut: ['fpu'] } } }), []);
});
