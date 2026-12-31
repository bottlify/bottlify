/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
/** @param {any} d @param {any} guest @param {any} parameters */
export async function retained(d, guest, parameters, packets = false){
    /** @param {number} hr */
    function ok(hr){ if (hr!==0)
    {
        throw new Error('D3D9 HRESULT '+(hr>>>0));
    } }
    const red = 0xffd04422, green = 0xff118844, blue = 0xff003388, gold = 0xffaabb00;
    const /** @type {any} */ dest = {}, /** @type {any} */ extra = {},
        /** @type {any} */ back = {}, /** @type {any} */ aux = {};
    /** @type {any[]} */
    const results = [];
    const w = parameters.backBufferWidth, h = parameters.backBufferHeight;
    ok(d.CreateOffscreenPlainSurface(w, h, 21, 2, dest));
    /** @param {number} color */
    function paint(color){
        if (packets)
        {
            const words = Uint32Array.of(commandSlot('Clear'), 32, 0, 0, 1, color, 0x3f800000, 0);
            if (d.commands(new Uint8Array(words.buffer), [])!==1)
            {
                throw new Error('Clear command');
            }
        }
        else
        {
            ok(d.Clear(0, null, 1, color, 1, 0));
        }
    }
    const show = async(chain = d, shown = true)=>ok(await chain.Present(shown));
    /** @param {string} name @param {number} color @param {any} [chain] */
    async function read(name, color, chain){
        guest.view(dest.surface.base, w*h*4).fill(0x5b);
        const hr =
            await (chain?chain.GetFrontBufferData(dest.surface)
                :d.GetFrontBufferData(0, dest.surface));
        const data = guest.snapshot(dest.surface.base, w*h*4),
            expected = [color&255, color>>8&255, color>>16&255, 255];
        results.push({ name, hr: hr>>>0, expected, bgra: [...data.slice(0, 4)],
            wrong: data.reduce(
                (/** @type {any} */ n, /** @type {number} */ v, /** @type {number} */ i)=>
                    n+(v!==expected[i%4]), 0) });
    }
    paint(red);
    await show();
    paint(green);
    await read('implicit-clear-before-present', red);
    /** @type {any} */
    const own = {};
    ok(d.GetSwapChain(0, own));
    await read('implicit-chain', red, own.swapChain);
    own.swapChain.release();
    await show();
    await read('implicit-after-present', green);
    ok(d.GetRenderTarget(0, back));
    ok(d.CreateAdditionalSwapChain({ ...parameters, windowed: true }, extra));
    const a = extra.swapChain;
    ok(a.GetBackBuffer(0, 0, aux));
    ok(d.SetRenderTarget(0, aux.surface));
    paint(blue);
    await show(a);
    paint(gold);
    await read('extra-early-clear', blue, a);
    await read('display-early-extra', blue);
    await show(a);
    await read('extra-after-present', gold, a);
    ok(d.SetRenderTarget(0, back.surface));
    paint(red);
    await show();
    ok(d.SetRenderTarget(0, aux.surface));
    paint(green);
    await show(a, false);
    paint(blue);
    await read('extra-hidden-early-clear', green, a);
    await read('implicit-after-hidden-extra', red);
    ok(d.SetRenderTarget(0, back.surface));
    ok(d.Clear(1, [{ x1: 0, y1: 0, x2: 3, y2: 3 }], 1, blue, 1, 0));
    await read('partial-clear', red);
    ok(d.ColorFill(back.surface, null, gold));
    await read('fill-after-clear', red);
    await show();
    await read('fill-presented', gold);
    ok(d.StretchRect(aux.surface, null, back.surface, null, 1));
    await read('stretch', gold);
    await show();
    await read('stretch-presented', blue);
    ok(d.ColorFill(back.surface, null, green));
    await read('fill-before-present', blue);
    await show();
    await read('fill-after-present', green);
    const /** @type {any} */ source = {}, /** @type {any} */ write = {};
    ok(d.CreateOffscreenPlainSurface(w, h, parameters.backBufferFormat, 2, source));
    ok(await source.surface.LockRect(write, null, 0));
    guest.setBytes(write.pBits, new Uint8Array(new Uint32Array(w*h).fill(red).buffer));
    ok(source.surface.UnlockRect());
    ok(d.UpdateSurface(source.surface, null, back.surface, null));
    await read('update-before-present', green);
    await show();
    await read('update-presented', red);
    const points = Float32Array.of(0, 0, .25, 1, 0, 0, 16, .25, 1, 0, 16, 0, .25, 1, 0);
    const colors = new Uint32Array(points.buffer);
    colors[4] = colors[9] = colors[14] = blue;
    ok(d.SetRenderState(22, 1));
    ok(d.SetRenderState(137, 0));
    ok(d.SetFVF(0x44));
    ok(d.BeginScene());
    ok(d.DrawPrimitiveUP(4, 1, new Uint8Array(points.buffer), 20));
    ok(d.EndScene());
    await read('draw-before-present', red);
    await show();
    await read('draw-presented', blue);
    // Previous JS rendering also aliases a hidden presentation of
    // the same chain after it was shown. Test the D3D display contract
    // independently and keep the raw JS output in the report.
    ok(d.SetRenderTarget(0, aux.surface));
    paint(red);
    await show(a);
    paint(green);
    await show(a, false);
    await read('hidden-chain-own', green, a);
    await read('hidden-chain-previous-display', red);
    paint(gold);
    await read('hidden-chain-after-write', green, a);
    await read('hidden-display-after-write', red);
    await show(a);
    await read('shown-again', gold);
    ok(d.SetRenderTarget(0, back.surface));
    paint(blue);
    await show();
    for (const obj of [source.surface, aux.surface, back.surface, a]) obj.release();
    await read('released-extra', blue);
    paint(gold);
    await show(d, false);
    await read('implicit-hidden-previous-display', blue);
    dest.surface.release();
    return results;
}
