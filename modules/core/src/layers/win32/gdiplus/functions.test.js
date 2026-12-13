import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGdiplusFunctions } from './functions.js';

test('GdiplusStartup takes versions 1 and 2, hands out a token, and checks its arguments', ()=>{
    const memory = new Uint8Array(0x100);
    const view = new DataView(memory.buffer);
    const fns = createGdiplusFunctions({
        readMemory: (at, n)=>memory.subarray(at, at + n),
        writeMemory: (at, bytes)=>memory.set(bytes, at),
    });
    const TOKEN = 0x10, INPUT = 0x20, OUTPUT = 0x40;
    view.setUint32(INPUT, 1, true);
    assert.equal(fns.GdiplusStartup.handler([TOKEN, INPUT, 0]), 0);
    assert.notEqual(view.getUint32(TOKEN, true), 0);
    view.setUint32(INPUT, 3, true);
    assert.equal(fns.GdiplusStartup.handler([TOKEN, INPUT, 0]), 17, 'an unknown version');
    view.setUint32(INPUT, 2, true);
    view.setUint32(INPUT + 8, 1, true);
    assert.equal(fns.GdiplusStartup.handler([TOKEN, INPUT, 0]), 2, 'suppressing needs an output');
    view.setUint32(OUTPUT, 0xdeadbeef, true);
    assert.equal(fns.GdiplusStartup.handler([TOKEN, INPUT, OUTPUT]), 0);
    assert.equal(view.getUint32(OUTPUT, true), 0, 'no hooks to call');
    assert.equal(fns.GdiplusStartup.handler([0, INPUT, OUTPUT]), 2);
    fns.GdiplusShutdown.handler();
});
