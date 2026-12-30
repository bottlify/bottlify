/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resources } from '../../modules/core/src/layers/graphics/d3d9-core/live/resources.mjs';
import { machine,
    PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { D3DFMT, D3DPOOL } from '../../modules/core/src/layers/graphics/d3d9/constants.js';

for (const volume of [false, true])
{
    test('UpdateTexture keeps an already sampled ' + (volume ? 'volume' : '2D texture') + ' fresh',
        ()=>{
            const { services } = machine({});
            const root =
                createDirect3D9({ ...services, backend: undefined, renderedElsewhere: true });
            /** @type {any} */
            const out = {};
            assert.equal(root.CreateDevice(PARAMETERS, out), 0);
            const device = out.device;
            /** @type {any[]} */
            const invalidated = [];
            const probe = {
                setDefaultSurfaces(){},
                createTexture(){},
                createVolumeTexture(){},
                /** @param {any} id @param {any} layout @param {any} moves */
                invalidateMoves(id, layout, moves){
                    assert.equal(layout.length, 2);
                    assert.equal(moves.length, 1);
                    assert.equal(moves[0].to, layout[0]);
                    assert.equal(moves[0].toPitch, layout[1]);
                    invalidated.push([id, 0, 0]);
                },
                /** @param {any} id @param {any} level */
                invalidateTexture(id, level, face = 0){ invalidated.push([id, level, face]); },
            };
            const store = resources(device, services.guest, probe, {});
            /** @param {any} pool */
            const make = pool=>{
            /** @type {any} */
                const result = {};
                const code = volume
                    ? device.CreateVolumeTexture(8, 8, 4, 1, 0, D3DFMT.A8R8G8B8, pool, result)
                    : device.CreateTexture(8, 8, 1, 0, D3DFMT.A8R8G8B8, pool, result);
                assert.equal(code, 0);
                return result.texture;
            };
            const source = make(D3DPOOL.SYSTEMMEM), target = make(D3DPOOL.DEFAULT);
            const id = store.identify(target);
            for (const byte of [17, 93])
            {
            /** @type {any} */
                const lock = {};
                assert.equal(volume ? source.LockBox(0, lock) : source.LockRect(0, lock), 0);
                services.guest.view(lock.pBits, 4).fill(byte);
                assert.equal(volume ? source.UnlockBox(0) : source.UnlockRect(0), 0);
                assert.equal(device.UpdateTexture(source, target), 0);
                assert.equal(store.readTexture(id, 0)?.bytes[0], byte);
                assert.deepEqual(invalidated.splice(0), [[id, 0, 0]]);
                assert.equal(device.UpdateTexture(source, target), 0);
                assert.equal(invalidated.length, 0);
            }
        });
}
