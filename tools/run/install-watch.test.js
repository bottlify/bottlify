/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What install-watch says of a run whose machine cannot hold what its setup writes. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { programOf } from '../fixtures/file-programs.mjs';

/** @typedef {import('../fixtures/file-programs.mjs').Step} Step */

const MIB = 1 << 20;

/** A program that writes `megabytes` to one file. @param {number} megabytes */
const writes = megabytes=>programOf(32, [
    { call: 'VirtualAlloc', with: [0, MIB, 0x3000, 4], into: 'bytes' },
    { call: 'CreateFileA', with: [{ text: 'C:\\setup.tmp' }, 0x40000000, 0, 0, 2, 0, 0],
        into: 'file' },
    ...Array.from({ length: megabytes }, ()=>/** @type {Step} */ ({ call: 'WriteFile',
        with: [{ of: 'file' }, { of: 'bytes' }, MIB, { to: 'done' }, 0] }))]);

test('a setup larger than its machine is told what gives it room, once, and no other',
    { timeout: 120_000 }, ()=>{
        const root = mkdtempSync(join(tmpdir(), 'install-watch-'));
        try
        {
            /** @param {number} megabytes */
            const run = megabytes=>{
                const file = join(root, `setup${megabytes}.exe`);
                writeFileSync(file, writes(megabytes));
                return spawnSync(process.execPath, [fileURLToPath(new URL('./install-watch.mjs',
                    import.meta.url)), file, '--machine', '96', '--minutes', '1'],
                { encoding: 'utf8' }).stdout;
            };
            const full = run(160);
            assert.match(full, / loss \{.*"code":"DISK_FULL"/, full.slice(-2000));
            assert.equal(full.match(/NO ROOM for what the program writes/g)?.length, 1);
            assert.match(full, /give the run more with --machine MB, .* \(now 96\)/);
            const fits = run(4);
            assert.match(fits, /run -> 0/, fits.slice(-2000));
            assert.doesNotMatch(fits, /NO ROOM/);
        }
        finally
        {
            rmSync(root, { recursive: true, force: true });
        }
    });
