/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHandovers } from './handovers.js';

test('a thread that goes to another executor moved, alone where nobody else could run', ()=>{
    const handovers = createHandovers(new Float64Array(1));
    const thread = { lastOn: -1 };
    handovers.begins(thread, 0, 0, 1);
    handovers.begins(thread, 0, 0, 1);
    assert.equal(handovers.diagnostics().moved, 0, 'its first is no move, nor one where it was');
    handovers.begins(thread, 1, 0, 1);
    handovers.begins(thread, 0, 1, 1);
    handovers.begins(thread, 1, 0, 2);
    const { moved, movedAlone } = handovers.diagnostics();
    assert.deepEqual({ moved, movedAlone }, { moved: 3, movedAlone: 1 });
});

test('work is handed over where a slice begins elsewhere and nothing runs beside it', ()=>{
    const wall = new Float64Array(1);
    const handovers = createHandovers(wall);
    const [producer, consumer] = [{ lastOn: -1 }, { lastOn: -1 }];
    /** @param {{ lastOn: number }} thread @param {number} index @param {number} from
     * @param {number} to @param {number} [running] */
    function slice(thread, index, from, to, running = 0){
        wall[0] = from;
        handovers.begins(thread, index, running, 1);
        wall[0] = to;
        handovers.ends();
    }
    slice(producer, 0, 0, 10);
    slice(consumer, 1, 10.5, 20);
    slice(producer, 0, 21, 30);
    slice(producer, 0, 31, 40);
    assert.deepEqual(handovers.diagnostics(),
        { moved: 0, movedAlone: 0, handed: 2, handedMs: 1.5 });
    slice(consumer, 1, 40, 50, 1);
    assert.equal(handovers.diagnostics().handed, 2, 'beside another they work together');
});
