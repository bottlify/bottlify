/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Several threads save at once in a bottle their program fills (`test/fixtures/src/saves.c`,
 * `texts.c`), each by a call of its own: what one's room is made of another wants too. None is
 * refused while the disk has room, and every byte read back is the one written.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';

const RAM = 128 << 20;
const QUOTA = 2 ** 32;
/** The files a program reads back, each a line. */
const FILES = { saves: 4, texts: 6 };

for (const { program, wide, fill, cores, flatSpace } of /** @type {const} */ ([
    { program: 'saves', wide: '', fill: 140, cores: 1, flatSpace: false },
    { program: 'saves', wide: '64', fill: 140, cores: 1, flatSpace: true },
    { program: 'saves', wide: '', fill: 118, cores: 3, flatSpace: true },
    { program: 'texts', wide: '', fill: 140, cores: 1, flatSpace: true },
    { program: 'texts', wide: '64', fill: 118, cores: 3, flatSpace: false },
]))
{
    test(`${program}${wide}: ${fill} MiB held in a bottle of 128, ${cores} executor(s), its memory`
        + ` ${flatSpace ? 'flat' : 'by the frame table'}: all that several threads save is whole`,
    { timeout: 240_000 }, async t=>{
        const disk = fakeOpfs({ quota: QUOTA });
        Object.defineProperty(navigator, 'storage', { configurable: true,
            value: { estimate: async()=>({ quota: QUOTA, usage: disk.used() }) } });
        t.after(()=>Reflect.deleteProperty(navigator, 'storage'));
        const app = await createApp({ executable: new Uint8Array(await readFile(new URL(
            `../test/fixtures/${program}${wide}.exe`, import.meta.url))),
        commandLine: `${program}.exe ${fill}`, memorySize: RAM, cpu: { cores },
        exitNotice: false, cork: { config: { flatSpace } }, pageFile: { root: disk.root } });
        t.after(()=>app.dispose());
        /** @type {string[]} */
        const lost = [];
        app.on('loss', (/** @type {any} */ { api, detail })=>{
            if (api !== 'cork' && api !== 'cpu')
            {
                lost.push(`${api}: ${detail}`);
            }
        });
        let said = '';
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>{
            said += text;
        });
        assert.equal(await app.run({ timeoutMs: 200_000 }), 0);
        assert.deepEqual(lost, []);
        assert.match(said, /writes refused 0 /);
        assert.equal(said.match(/wrong 0 0/g)?.length, FILES[program], said);
        assert.match(said, /wrong pages 0;/);
    });
}
