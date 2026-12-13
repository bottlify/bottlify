import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ID3D11DEVICECONTEXT_SLOTS, ID3D11DEVICE_SLOTS, slotIndex } from './vtables.js';

test('D3D11 device and context retain their ABI slot order', ()=>{
    const device = slotIndex(ID3D11DEVICE_SLOTS);
    const context = slotIndex(ID3D11DEVICECONTEXT_SLOTS);
    assert.equal(device.get('CreateBuffer'), 3);
    assert.equal(device.get('GetFeatureLevel'), 37);
    assert.equal(device.get('GetImmediateContext'), 40);
    assert.equal(context.get('GetDevice'), 3);
    assert.equal(context.get('DrawIndexed'), 12);
    assert.equal(context.get('Map'), 14);
    assert.equal(context.get('ClearRenderTargetView'), 50);
    assert.equal(context.get('ClearDepthStencilView'), 53);
    assert.equal(context.get('Flush'), 111);
    assert.equal(ID3D11DEVICE_SLOTS.length, 40);
    assert.equal(ID3D11DEVICECONTEXT_SLOTS.length, 112);
});

test('D3D11 method declarations contain no duplicate names', ()=>{
    for (const slots of [ID3D11DEVICE_SLOTS, ID3D11DEVICECONTEXT_SLOTS])
    {
        const names = slots.map(([name])=>name);
        assert.equal(new Set(names).size, names.length);
    }
});
