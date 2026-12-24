/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesAFrame, grown } from './high-address-gate.mjs';

const REPORT = `
  cpu profile of http://127.0.0.1:1/sandbox/test/page/game/worker.js: busy 100% of 8000 ms
  frames presented in the window: 100, 80 ms a frame
  allocated in the window, sampled:
    4500000 bytes, 500000 a second, 45000 a frame; 300 samples
  cpu profile of http://127.0.0.1:1/sandbox/test/page/game/fake-graphics.worker.js?features=: busy 9%
    1300000 bytes, 130000 a second, 13000 a frame; 90 samples
  cpu profile of http://127.0.0.1:1/cork/src/runtime/translator.worker.js: busy 1% of 8000 ms
    100 bytes, 10 a second, 1 a frame; 1 samples`;

test('the gate reads each thread\'s bytes a frame, and a report without one is no pass', ()=>{
    assert.deepEqual(bytesAFrame(REPORT), { engine: 45000, 'graphics worker': 13000 });
    assert.throws(()=>bytesAFrame(REPORT.replace('13000 a frame', '')), /not measured.*graphics/);
    assert.throws(()=>bytesAFrame(''), /not measured/);
});

test('a thread fails where its bytes grow with the address, and not by a run\'s spread', ()=>{
    const low = { engine: 65000, 'graphics worker': 13000 };
    assert.deepEqual(grown(low, { engine: 1136000, 'graphics worker': 14000 }), ['engine']);
    assert.deepEqual(grown(low, { engine: 90000, 'graphics worker': 30000 }), []);
    assert.deepEqual(grown(low, { engine: 60000, 'graphics worker': 45000 }), ['graphics worker']);
});
