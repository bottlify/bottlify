/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An unwind's calls into the program made in the slice it began in, and made a
 * scheduler turn each: one program (`unwound.cpp`) writes down what it sees of
 * every one, and the two write the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

/** Four frames' objects, innermost first, each after what `between` says of one unwound. */
const down = (/** @type {string} */ between)=>
    [0, 1, 2].map(depth=>`~${depth} ${between}`).join('') + '~3 ';
/**
 * What the program sees. Wine 9.0's runtime, given each part of it alone, writes the same at 64
 * bits but for three. The order qsort compares in (q) is an algorithm's. Of a longjmp (l) and of a
 * throw (t) that leave a destructor it goes round for good: those two are by the rules alone, the
 * frames left unwound once, and std::terminate ([except.ctor]). Its 32-bit one differs in these, in
 * H0 and in the longjmps of H1 and I1. Run on no Windows.
 */
const SEEN = [
    `A0 ${down('')}c5`,
    // A destructor that throws and catches of its own, one the system calls back in,
    // one that waits for a thread that throws, one longer than a slice.
    `B0 ${down('~7 i3 ')}c5`,
    `C0 ${down('q3 q3 q1 s1 ')}c5`,
    `D0 ${down('w0 ~8 o6 w1 ')}c5`,
    `E0 ${down('p0 ')}c5`,
    // Rethrown: the block's own object goes before the outer block runs.
    '~1 c5 ~2 r5',
    // The first raise is gone on from by the outer filter; for the second both are asked
    // before the first __finally runs.
    'f1 f2 g0 f1 f2 y0 y1 y2 y3 e1',
    // Each destructor leaves by longjmp, which unwinds the frames left.
    `G0 ${down('l0 ')}j4`,
    // A __finally the unwind runs raises: the handler of the first is asked about the second,
    // and only the __finally outside runs then. A filter that raises: the search goes up again
    // from the fault. By longjmp the same frames are unwound.
    'H0 f1 y0 y1 f2 y2 e2 I0 f3 f2 y3 e2',
    'H1 f1 y0 y1 y2 j6 I1 f3 y3 j6',
    'f4 e4',
    `F0 ${down('')}c5`,
    // A throw may not leave a destructor an unwind runs: the terminate handler is called.
    'K0 ~0 t0 T0',
].join(' ');

for (const [name, driveGuestCalls] of /** @type {[string, boolean][]} */ ([['unwound', true],
    ['unwound', false], ['unwound64', true], ['unwound64', false]]))
{
    test(`an unwind's order and what its destructors see, its calls ${
        driveGuestCalls ? 'in place' : 'a turn each'} (${name})`, { timeout: 120000 }, async t=>{
        const app = await createApp({ driveGuestCalls, executable: new Uint8Array(
            await readFile(new URL(`../test/fixtures/${name}.exe`, import.meta.url))) });
        t.after(()=>app.dispose());
        let seen = '';
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>{
            seen += text;
        });
        assert.equal(await app.run({ timeoutMs: 60000 }), 0, seen);
        assert.equal(seen.trim(), SEEN);
        const bridge = app.diagnostics().find((/** @type {any} */ entry)=>entry.name === 'bridge');
        // It ends in its terminate handler: the two throws still stand, and at 32 bits the three
        // calls of a frame's handler between them. One more is a call left waiting.
        assert.equal(bridge?.metrics?.suspended, name === 'unwound64' ? 2 : 5);
        assert.equal(bridge?.metrics?.driveSteps > 50, driveGuestCalls,
            'the path it says it took');
    });
}
