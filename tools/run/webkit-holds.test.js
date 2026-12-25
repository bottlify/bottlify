/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildLedger, namesOf, readLedger } from './webkit-holds.mjs';

const MB = 1048576;
const missing = process.platform !== 'linux' || process.arch !== 'x64' ? 'x64 Linux alone'
    : ['gcc', 'llvm-symbolizer', 'readelf'].find(tool=>spawnSync(tool, ['--version']).error);

/** What it holds is known: 40 MB in pieces of 200 bytes, half as much let go of again, 10 pieces
 * of 1,000,000 bytes and as many by a second thread, one of 3 MB grown from one byte, and a
 * record like one of a code's. */
const PROGRAM = `
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#define APART __attribute__((noinline))
static void *held[400000];
APART void small(void){ for (int i = 0; i < 200000; i++) { held[i] = malloc(200);
    free(malloc(200)); } }
APART void large(int to){ for (int i = 0; i < 10; i++) held[to + i] = calloc(1, 1000000); }
static void *second(void *to){ large(300010); return to; }
APART void grown(void){ held[300020] = realloc(malloc(1), 3 << 20); }
APART void letGo(void){ for (int i = 0; i < 100; i++) free(malloc(1000000)); }
APART void *_ZN3JSC22ExecutableMemoryHandle10createImplEm(void){ unsigned *record = malloc(16);
    record[1] = 4096; return record; }
int main(void){ pthread_t other; small(); large(300000); grown(); letGo();
    pthread_create(&other, 0, second, 0); pthread_join(other, 0);
    held[300030] = _ZN3JSC22ExecutableMemoryHandle10createImplEm();
    write(1, "ready", 5); pause(); return 0; }
`;

test('every live allocation is told with the function that made it, and none let go of',
    { skip: missing ? `not run: ${missing}` : false }, async t=>{
        const home = mkdtempSync(join(tmpdir(), 'webkit-holds-'));
        t.after(()=>rmSync(home, { recursive: true }));
        writeFileSync(join(home, 'known.c'), PROGRAM);
        execFileSync('gcc', ['-O1', '-g', '-fno-omit-frame-pointer', '-fno-builtin', '-rdynamic',
            '-pthread', '-o', join(home, 'known'), join(home, 'known.c')]);
        const child = spawn(join(home, 'known'), [], { stdio: ['ignore', 'pipe', 'inherit'],
            env: { ...process.env, LD_PRELOAD: buildLedger(home), MALLOC_LEDGER: home,
                MALLOC_LEDGER_ONLY: 'known' } });
        t.after(()=>child.kill('SIGKILL'));
        await once(child.stdout, 'data');
        const { exact, stacks, code } = readLedger(readFileSync(join(home, `ledger-${child.pid}`)));
        const names = namesOf([...stacks, ...code].flatMap(({ at })=>at),
            readFileSync(`/proc/${child.pid}/smaps`, 'utf8'), null);
        const of = (/** @type {string} */ maker)=>stacks.filter(({ at })=>at.some(address=>
            names.get(address)?.some(name=>name.startsWith(`${maker} `))));
        const by = (/** @type {string} */ maker)=>
            of(maker).reduce((sum, { bytes })=>sum + bytes, 0);

        assert.equal(by('large'), 20_000_000);
        assert.deepEqual(of('large').map(({ bytes })=>bytes), [10_000_000, 10_000_000]);
        assert.deepEqual(of('large').map(({ thread })=>thread === child.pid).sort(),
            [false, true], 'each thread\'s apart');
        assert.ok(stacks.every(({ bytes, born })=>born.length === 1 && born[0] === bytes),
            'all in the first half minute');
        assert.equal(by('grown'), 3 * MB);
        assert.equal(by('letGo'), 0);
        // Drawn: 610 rows stand for 40 million bytes, 4 % a deviation.
        assert.ok(Math.abs(by('small') / 40_000_000 - 1) < 0.2, `${by('small')} of 40000000`);
        // malloc gives 8 bytes more to each piece of 200, and the libc holds a little itself.
        assert.ok(exact > 63_000_000 && exact < 66_000_000, `${exact}`);
        assert.equal(code.length, 1, 'a record of machine code, whatever its size');
    });

test('a file that is no ledger, or one that was full, gives no figure', ()=>{
    assert.throws(()=>readLedger(Buffer.alloc(200)), /no ledger/);
    const full = Buffer.alloc(200);
    full.writeBigUInt64LE(0x3152474445474c4dn, 0);
    full.writeBigUInt64LE(5n, 9 * 8);
    assert.throws(()=>readLedger(full), /full: 5 allocations/);
});

test('without the symbols it says so and fails, and gives no figure', ()=>{
    const { stdout, stderr, status } = spawnSync(process.execPath,
        [fileURLToPath(new URL('./webkit-holds.mjs', import.meta.url)), 'any', '--symbols',
            tmpdir()], { encoding: 'utf8' });
    assert.equal(status, 1);
    assert.match(stderr, /^not measured: .*build-id/);
    assert.equal(stdout, '');
});
