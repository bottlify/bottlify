/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * `typeid` of a null pointer in a program of each Visual C++: thrown out of the
 * library it imports, and what ends a program that catches nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, widthProgram } from '../../../../../../tools/fixtures/width-program.mjs';

const CXX_EXCEPTION = 0xe06d7363;

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const library of ['msvcrt.dll', 'MSVCR90.dll', 'MSVCR120.dll', 'VCRUNTIME140.dll'])
    {
        test(`${library} throws bad_typeid of null, ${bits}-bit`, async()=>{
            const executable = widthProgram(bits, {
                imports: { 'KERNEL32.dll': ['ExitProcess'], [library]: ['__RTtypeid'] },
            }, w=>{
                w.call('__RTtypeid', [0]);
                w.call('ExitProcess', [7]);
            });
            assert.equal((await run(executable, /^$/)).code >>> 0, CXX_EXCEPTION);
        });
    }
}
