/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A page of the program's that lies away from its home, drawn from and written over at once: no
 * hold is had there (`holdPages`), so it is copied as it is lent, and the program waits for nobody.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory, openMemory } from '@bottlify/cellar';
import * as engine from '../../cork/src/index.js';
import { createCorkHost, loadHostEngine } from './layers/cpu/internal/cork-host.js';
import { testAccount } from './layers/cpu/testing.fixture.js';
import { createPageHolds } from './layers/memory/internal/page-holds.js';
import { NumberList } from './layers/graphics/internal/number-list.js';
import { createLocker } from './layers/graphics/remote/fence.js';
import { createBorrower, createLender, placeLending, placeOf }
    from './layers/graphics/remote/lending.js';
import { DATA, FRAME, RAM, configOf } from './waits-outside.fixture.js';

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`${bits} bits: what is drawn out of a page away from its home, and written over at once,`
        + ' is lent as it was, with no fence', async t=>{
        const run = await createMemory({ memory: { hot: 2 * RAM, window: 2 ** 31 }, threads: 8 });
        const config = configOf(bits);
        await loadHostEngine({ ...config, engine, run });
        const host = createCorkHost({ ...config, cork: { ...config.cork, sliceMs: Infinity },
            engine, memoryBudget: testAccount(), run });
        const { pages } = /** @type {any} */ (run);
        const home = pages.takeHome(pages.homesAt + DATA / FRAME);
        assert.ok(home !== null, 'its home is another\'s');
        pages.placed(home.page);
        assert.equal(host.back(DATA, DATA + 2 * FRAME), true);
        assert.equal(host.corkDiagnostics().runHomes.strays, 1);

        /** @type {string[]} */
        const lost = [];
        const holds = createPageHolds({
            close: (address, length)=>host.holdPages(address, length, true),
            open: (address, length)=>void host.holdPages(address, length, false),
            untested: (address, length)=>host.storesTested(address, length) === false,
            lost: detail=>void lost.push(detail) });
        const table = { frames: host.framesAt(), frameCount: host.frameCount(),
            base: host.ramStart(), entryBytes: 4 };
        const lending = placeLending(run);
        const lender = createLender({ lending, identity: run.identity, ...table, ramAt: table.base,
            lost: detail=>void lost.push(detail) });
        const other = openMemory(run.memory);
        const borrower = createBorrower(lending, (address, length)=>placeOf(
            new Uint8Array(run.memory.buffer), table.frames, 0, address, length,
            table.entryBytes, table.frameCount), other, ()=>{}, table.base);
        t.after(()=>{
            lender.close();
            borrower.close();
            host.dispose?.();
            run.close();
        });
        const locker = createLocker({ lender, pages: { hold: holds.hold } });
        // The page away, both at once, and the one at its home, which is held and not copied.
        for (const [at, length] of [[DATA + 0x100, 0x3000], [DATA + 0xf000, 0x2000],
            [DATA + FRAME, 0x1000]])
        {
            const was = Uint8Array.from({ length }, (_, k)=>k * 7 + (k >> 8) & 0xff);
            holds.writing(at, length);
            host.writePhysical(at, was);
            const lent = new NumberList();
            assert.equal(locker.lendWhole(at, length, 'texels', lent), length, 'nothing to fence');
            lender.sent();
            holds.writing(at, length);
            host.writePhysical(at, new Uint8Array(length).fill(0xee));
            let done = 0;
            for (let k = 0; k < lent.length; k += 3)
            {
                const bytes = new Uint8Array(lent.at(k + 1));
                assert.ok(borrower.lends.copyInto(lent.at(k + 2), bytes));
                assert.deepEqual(bytes, was.subarray(done, done + bytes.length));
                done += bytes.length;
            }
            assert.equal(done, length);
        }
        assert.equal(holds.figures().refused, 0, 'a page away is held as any other');
        assert.deepEqual(lost, []);
    });
}
