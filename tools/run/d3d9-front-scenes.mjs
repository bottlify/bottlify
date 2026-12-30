/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** @param {any} device @param {any} guest @param {any} parameters */
export async function frontCases(device, guest, parameters){
    /** @type {any[]} */
    const results=[];
    /** @param {number} hr */
    function ok(hr){ if (hr!==0)
    {
        throw new Error('D3D9 front HRESULT '+(hr>>>0));
    } }
    /** @param {number} w @param {number} h */
    const surface=(w, h, format=21, pool=2)=>{
        /** @type {any} */
        const out={};
        ok(device.CreateOffscreenPlainSurface(w, h, format, pool, out));
        return out.surface;
    };
    const exact=surface(8, 8), small=surface(3, 2), large=surface(10, 9);
    const wrongFormat=surface(8, 8, 22), wrongPool=surface(8, 8, 21, 0);
    /** @param {string} name @param {any} target */
    async function read(name, target, /** @type {any} */ chain=null, index=0){
        /** @type {any} */
        const desc={};
        if (target)
        {
            target.GetDesc(desc);
        }
        const length=target?desc.desc.Width*desc.desc.Height*4:0;
        if (target)
        {
            guest.view(target.base, length).fill(0x5b);
        }
        const hr=
            await (chain?chain.GetFrontBufferData(target):device.GetFrontBufferData(index, target));
        const data=target?guest.snapshot(target.base, length):[];
        results.push({ name, hr: hr>>>0, bytes: [...data] });
    }
    await read('null', null);
    await read('format', wrongFormat);
    await read('pool', wrongPool);
    await read('index', exact, null, 1);
    await read('empty', exact);
    ok(device.Clear(0, null, 1, 0x40990044, 1, 0));
    ok(await device.Present(false));
    await read('not-shown', exact);
    ok(device.Clear(0, null, 1, 0x40990044, 1, 0));
    ok(await device.Present());
    await read('shown', exact);
    await read('clip', small);
    await read('pad', large);
    /** @type {any} */
    const own={};
    ok(device.GetSwapChain(0, own));
    await read('implicit-chain', exact, own.swapChain);
    own.swapChain.release();
    const /** @type {any} */ out={}, /** @type {any} */ back={}, /** @type {any} */ dest={};
    ok(device.CreateAdditionalSwapChain({ ...parameters, windowed: true,
        backBufferWidth: 4, backBufferHeight: 4 }, out));
    const extra=out.swapChain;
    await read('extra-empty', exact, extra);
    ok(device.GetRenderTarget(0, back));
    ok(extra.GetBackBuffer(0, 0, dest));
    ok(device.SetRenderTarget(0, dest.surface));
    ok(device.Clear(0, null, 1, 0x7700aa88, 1, 0));
    ok(device.SetRenderTarget(0, back.surface));
    ok(await extra.Present(false));
    await read('extra-hidden', exact, extra);
    await read('display-after-hidden-extra', exact);
    ok(await extra.Present());
    await read('display-extra', exact);
    await read('extra', exact, extra);
    ok(device.Clear(0, null, 1, 0x2200ff00, 1, 0));
    ok(await device.Present());
    await read('display-restored', exact);
    await read('extra-after-implicit', large, extra);
    for (const obj of [dest.surface, back.surface, extra, exact, small, large, wrongFormat,
        wrongPool])
        obj.release();
    return results;
}
