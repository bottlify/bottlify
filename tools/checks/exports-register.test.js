/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every function of a 64-bit process's libraries is one the bridge registers. A declaration it
 * refuses - an argument said to be two things at once - stops each program that imports the
 * function as it loads, and no test that calls the handler sees it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HIGH, layerAt } from './check-wide-addresses.mjs';
import { createBridgeModule } from '../../modules/core/src/layers/bridge/module.js';
import { createDispatcher } from '../../modules/core/src/layers/bridge/internal/dispatch.js';
import { argBytesOf } from '../../modules/core/src/system/signature.js';
import { testLog } from '../../modules/core/src/layers/log/testing.fixture.js';
import { ORIGINAL_EXPORT } from '../../modules/core/src/layers/win32/msvcrt/invalid-parameter.js';

test('the bridge registers every function of a 64-bit process\'s libraries', async()=>{
    const { libraries } = await layerAt(HIGH);
    let traps = 0;
    // A signature is read at a function's first call: each entry is made here as that makes it.
    const dispatcher = createDispatcher(/** @type {any} */ ({ cpu: { bits: ()=>64 },
        memory: { writer: ()=>-1 }, parking: {} }));
    const log = await testLog();
    const cpu = { bits: ()=>64, onTrap: ()=>{},
        registerTrap: ()=>({ id: ++traps, address: 0x1000 + traps * 16 }) };
    const bridge = await createBridgeModule().create({}, /** @type {any} */ ({
        requireApi: (/** @type {string} */ name)=>/** @type {any} */ ({ cpu, log,
            kernel: { answerCrossingsBy: ()=>{}, onThreadEnd: ()=>{} } })[name] ?? {},
        provide: ()=>{} }));
    /** @type {string[]} */
    const refused = [];
    let registered = 0;
    for (const [library, table] of Object.entries(libraries))
    {
        for (const [name, entry] of Object.entries(table ?? {}))
        {
            const spec = /** @type {any} */ (entry)?.[ORIGINAL_EXPORT] ?? entry;
            if (typeof spec?.handler !== 'function')
            {
                continue;
            }
            registered++;
            try
            {
                bridge.register(`${library}!${name}`, spec);
                const { convention = 'stdcall', handler } = spec;
                dispatcher.register(registered, { name: `${library}!${name}`, convention, handler,
                    spec,
                    argBytes: argBytesOf(spec, { thiscall: convention === 'thiscall', name }) });
                dispatcher.entry(registered);
            }
            catch (e){
                refused.push(String(/** @type {Error} */ (e).message));
            }
        }
    }
    assert.deepEqual(refused, []);
    assert.ok(registered > 20000, `${registered} functions`);
});
