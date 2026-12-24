/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The compiled modules kept for the runtimes sharing a store: those no runtime
 * took for an age go, their bytes given back to what paid for them, so code a
 * runtime let go is not held alive here.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSharedModules } from './shared-modules.js';
import { SETTINGS } from './settings.js';

/** The smallest module wasm compiles. */
const module = ()=>new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));

test('a kept module no runtime took for the age goes, one taken lately stays', ()=>{
    let paid = 0;
    const charge = { take: (/** @type {number} */ n)=>{ paid += n; return true; },
        give: (/** @type {number} */ n)=>{ paid -= n; } };
    const shared = createSharedModules(1 << 20, charge);
    shared.set('a', module(), 100, 0);
    shared.set('b', module(), 200, 10);
    shared.set('c', module(), 300, 20);
    // b taken at 50: used later than c.
    assert.ok(shared.get('b', 50));
    shared.sweep(80, 60);
    assert.equal(shared.get('a', 80), undefined, 'set at 0, untaken for 80');
    assert.ok(shared.get('c', 80) === undefined, 'set at 20, untaken for 60');
    assert.ok(shared.get('b', 80), 'taken at 50');
    assert.equal(shared.stats().bytes, 200);
    assert.equal(paid, 200, 'what went is given back');
});

test('the keeping never holds the room another holder needs: the oldest go for it, and for the'
    + ' newest kept', ()=>{
    // A machine of 600 bytes the keeping paid all of: in Doom 3's demo under 2 GiB it held
    // 1.36 GB of the account and the game's heap blocks were refused.
    const limit = 600;
    let paid = 0;
    const charge = { take: (/** @type {number} */ n)=>{
        if (paid + n > limit)
        {
            return false;
        }
        paid += n;
        return true;
    }, give: (/** @type {number} */ n)=>{ paid -= n; } };
    const shared = createSharedModules(1 << 20, charge);
    shared.set('a', module(), 200, 0);
    shared.set('b', module(), 200, 10);
    shared.set('c', module(), 200, 20);
    assert.equal(paid, 600, 'the machine full');
    assert.ok(shared.set('d', module(), 200, 30), 'the newest kept');
    assert.equal(shared.get('a', 30), undefined, 'for the oldest');
    assert.equal(paid, 600);
    // Another holder wants 300: the keeping lets go until it fits.
    assert.equal(shared.shrink(()=>limit - paid >= 300), true);
    assert.deepEqual([shared.get('b', 40), shared.get('c', 40)], [undefined, undefined]);
    assert.ok(shared.get('d', 40), 'and keeps what it can');
    assert.equal(shared.shrink(()=>limit - paid >= 1000), false, 'more than it holds: said');
    assert.equal(paid, 0);
    assert.ok(!shared.set('e', module(), 700, 50), 'past the machine: not kept');
});

test('a keeping no runtime sweeps (the run\'s, its processes in workers) lets go what no one took'
    + ' for as long as a quiet region stays, as modules come', ()=>{
    // Doom 3's demo under 2 GiB, its process in a worker: the run's keeping stood at its cap,
    // 66 MB of wasm and 0.9 GB of the account, swept by nothing.
    let paid = 0;
    const charge = { take: (/** @type {number} */ n)=>{ paid += n; return true; },
        give: (/** @type {number} */ n)=>{ paid -= n; } };
    const shared = createSharedModules(1 << 20, charge);
    const cold = SETTINGS.quietWindows.value * SETTINGS.enteredMs.value;
    shared.set('a', module(), 100, 0);
    shared.set('b', module(), 100, cold / 2);
    shared.set('c', module(), 100, cold + 1);
    assert.equal(shared.get('a', cold + 1), undefined, 'untaken that long: gone');
    assert.ok(shared.get('b', cold + 1), 'younger: kept');
    assert.equal(paid, 200);
});

test('active code remains charged through age, cap pressure and external shrink', ()=>{
    let paid = 0;
    const shared = createSharedModules(300, { take: n=>{
        paid += n;
        return true;
    }, give: n=>{ paid -= n; } });
    const first = module();
    assert.ok(shared.set('a', first, 200));
    assert.ok(shared.set('b', module(), 100));
    assert.equal(shared.retain('a', module()), false, 'a stale compiled object cannot claim it');
    assert.ok(shared.retain('a', first));
    assert.ok(shared.retain('a', first));
    assert.equal(shared.stats().activeBytes, 200);
    assert.equal(shared.set('c', module(), 200), false);
    shared.sweep(100, 1);
    assert.equal(paid, 200);
    shared.release('a', 101);
    assert.equal(shared.shrink(()=>!paid), false);
    assert.equal(shared.get('a')?.module, first);
    shared.release('a', 102);
    assert.equal(shared.stats().activeBytes, 0);
    assert.equal(shared.shrink(()=>!paid), true);
    assert.equal(paid, 0);
    assert.equal(shared.retain('a', first), false, 'the evicted code needs a new charge');
});

test('relinked code stays charged until its last user leaves, then goes at once', ()=>{
    let paid = 0;
    const shared = createSharedModules(300, { take: n=>{
        paid += n;
        return true;
    }, give: n=>{ paid -= n; } });
    const old = module();
    assert.ok(shared.set('old', old, 200));
    assert.ok(shared.retain('old', old));
    assert.ok(shared.retain('old', old));
    shared.retire('old');
    shared.release('old', 1);
    assert.equal(paid, 200);
    assert.equal(shared.get('old')?.module, old);
    shared.release('old', 2);
    assert.equal(paid, 0);
    assert.equal(shared.get('old'), undefined);
    assert.equal(shared.stats().dropped, 1);
});
