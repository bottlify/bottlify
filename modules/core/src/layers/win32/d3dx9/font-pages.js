/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { DEVICE, TEXTURE, UNKNOWN_RELEASE, createDeviceCalls } from './device.js';
import { SPRITE } from './sprite.js';

/**
 * ID3DXFont's part that is Direct3D 9's: a page is a managed texture, written where it is locked,
 * and its glyphs are drawn through ID3DXSprite.
 */

const D3D_OK = 0;
const D3DFMT_A8R8G8B8 = 21;
const D3DPOOL_MANAGED = 1;

/**
 * @param {import('./font.js').FontHost} host
 * @param {ReturnType<typeof import('./sprite.js').createSprites>} sprites
 * @returns {import('./font.js').FontPages}
 */
export function createFontPages(host, sprites){
    const { lockedRect, method, methodStep } = createDeviceCalls(host);
    const { guest } = host;
    return {
        texture: 'LPDIRECT3DTEXTURE9', sprite: 'LPD3DXSPRITE', color: 'D3DCOLOR',
        // The pages are in the managed pool, which a reset keeps.
        methods: [
            { sig: 'HRESULT OnLostDevice()', name: 'OnLostDevice', invoke: ()=>D3D_OK },
            { sig: 'HRESULT OnResetDevice()', name: 'OnResetDevice', invoke: ()=>D3D_OK },
        ],
        *make(state, page, size, levels, scratch, thread){
            guest.setPtr(scratch, 0);
            const made = yield* methodStep(thread, state.device, DEVICE.CreateTexture,
                [size, size, levels, 0, D3DFMT_A8R8G8B8, D3DPOOL_MANAGED, scratch, 0]);
            page.texture = made === D3D_OK ? guest.ptr(scratch) : 0;
            return made;
        },
        *lock(page, level, scratch, thread){
            const answer = yield* methodStep(thread, page.texture, TEXTURE.LockRect,
                [level, scratch, 0, 0]);
            return answer === D3D_OK ? lockedRect(scratch) : answer;
        },
        unlock: (page, level, thread)=>methodStep(thread, page.texture, TEXTURE.UnlockRect,
            [level]),
        view: page=>page.texture,
        *draw(state, spriteAt, placed, [color], thread){
            const own = spriteAt === 0 ? null : sprites.stateAt(spriteAt);
            if (spriteAt !== 0 && !own)
            {
                host.divergence?.('ID3DXFont::DrawText', 'a sprite that is not D3DX\'s own: drawn '
                    + 'with the font\'s');
            }
            const target = own ?? sprites.detached(state.device);
            if (!own)
            {
                yield* sprites.start(target, SPRITE.ALPHABLEND, thread);
            }
            for (const { page, source, at } of placed)
            {
                target.queue.push({ texture: page.texture, source, center: [0, 0, 0],
                    position: [...at, 0], color: color >>> 0, transform: target.transform });
            }
            for (const page of new Set(placed.map(one=>one.page)))
            {
                yield* sprites.hold(target, page.texture, thread);
            }
            return own ? D3D_OK : yield* sprites.finish(target, thread);
        },
        letGo: async(state, thread)=>{
            for (const { texture } of state.pages)
            {
                if (texture !== 0)
                {
                    await method(thread, texture, UNKNOWN_RELEASE, []);
                }
            }
        },
    };
}
