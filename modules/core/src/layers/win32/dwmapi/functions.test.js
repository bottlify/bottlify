import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DWM_E_COMPOSITIONDISABLED, createDwmapiFunctions } from './functions.js';

test('dwmapi answers as Windows does with composition off', ()=>{
    const memory = new Uint8Array(16).fill(0xa5);
    const fns = createDwmapiFunctions({ writeMemory: (at, bytes)=>memory.set(bytes, at) });
    assert.equal(fns.DwmIsCompositionEnabled.handler([4]), 0);
    assert.deepEqual([...memory.subarray(4, 8)], [0, 0, 0, 0], 'FALSE');
    assert.equal(fns.DwmIsCompositionEnabled.handler([0]), 0x80070057);
    assert.equal(fns.DwmGetCompositionTimingInfo.handler(), DWM_E_COMPOSITIONDISABLED);
    assert.equal(fns.DwmFlush.handler(), DWM_E_COMPOSITIONDISABLED);
    assert.equal(fns.DwmEnableComposition.handler([0]), 0);
    assert.equal(fns.DwmEnableComposition.handler([1]), DWM_E_COMPOSITIONDISABLED);
});
