/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * check-out-before-park.mjs's reading of one file: which writes ahead of a
 * park it counts, and which it leaves. The sweep over the layers is the check
 * itself (`npm run check:boundaries`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writesBeforePark } from './check-out-before-park.mjs';

test('an out written, then the thread parked, is found - the GetOverlappedResult shape', ()=>{
    const code = [
        'GetOverlappedResult: {',
        '    handler: ([file, overlapped, transferred, wait])=>{',
        '        if (pending)',
        '        {',
        '            guest.set32(transferred, 0);',
        '            kernel.block(thread, \'io\');',
        '            return host.park();',
        '        }',
        '        return 1;',
        '    },',
        '},',
    ].join('\n');
    assert.deepEqual(writesBeforePark(code).map(one=>[one.write, one.park]),
        [[5, 6], [5, 7]]);
});

test('a write in another branch, another handler or a closure is not ahead of the park', ()=>{
    const code = [
        'A: { handler: ([out])=>{',
        '    if (now)',
        '    {',
        '        guest.set32(out, 1);',
        '        return 1;',
        '    }',
        '    return host.park();',
        '} },',
        'B: { handler: ([out])=>{',
        '    guest.set32(out, 2);',
        '    return 1;',
        '} },',
        'C: { handler: ([out])=>{',
        '    kernel.whenResumed(thread, answer=>{',
        '        guest.set32(out, 3);',
        '        return answer;',
        '    });',
        '    return host.park();',
        '} },',
    ].join('\n');
    assert.deepEqual(writesBeforePark(code), []);
});

test('a write that is meant says why, and the park after the last write is not a finding', ()=>{
    const code = [
        'D: { handler: ([out])=>{',
        '    guest.set32(out, 0); // before-park: the call\'s own bookkeeping',
        '    return host.park();',
        '} },',
        'E: { handler: ([out])=>{',
        '    return host.park();',
        '} },',
    ].join('\n');
    assert.deepEqual(writesBeforePark(code), []);
});
