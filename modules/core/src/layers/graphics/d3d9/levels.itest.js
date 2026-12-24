/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A texture's levels answer the same whether the program ever asked for their surfaces: the
 * same seeded calls on two textures alike, one with every surface asked for and held first.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3DFMT, D3DPOOL, D3D_OK } from './constants.js';
import { createReferenceCount, createTexture } from './resources.js';

const D3DUSAGE_DYNAMIC = 0x200;
/** D3DLOCK: none, DISCARD, NOOVERWRITE, READONLY, NO_DIRTY_UPDATE. */
const FLAGS = [0, 0x2000, 0x1000, 0x10, 0x8000];

/** @param {number} seed */
const dice = seed=>{
    let state = Math.imul(seed, 2654435761) >>> 0 || 1;
    return (/** @type {number} */ below)=>{
        state ^= state << 13;
        state >>>= 0;
        state ^= state >>> 17;
        state ^= state << 5;
        state >>>= 0;
        return state % below;
    };
};

/** @param {any} how */
const textureOf = how=>{
    let next = 0x10000;
    /** @type {number[]} */
    const freed = [];
    const texture = /** @type {any} */ (createTexture({ ...how, count: ()=>createReferenceCount(),
        allocate: (/** @type {number} */ bytes)=>{
            const at = next;
            next += bytes + 15 & ~15;
            return at;
        },
        free: (/** @type {number} */ at)=>freed.push(at) }));
    let contexts = 0;
    const gdi = { createSurfaceDc: ()=>++contexts, deleteSurfaceDc(){} };
    /** @param {number} face @param {number} level @returns {any} */
    const surfaceOf = (face, level)=>{
        /** @type {{ surface?: any }} */
        const out = {};
        assert.equal(how.cube ? texture.GetCubeMapSurface(face, level, out)
            : texture.GetSurfaceLevel(level, out), D3D_OK);
        return out.surface;
    };
    return { texture, freed, gdi, surfaceOf };
};

test('levels whose surfaces nobody asked for answer as those whose surfaces are held', ()=>{
    for (let seed = 1; seed <= 600; seed++)
    {
        const roll = dice(seed);
        const some = (/** @type {number} */ of)=>roll(of) === 0;
        const how = { width: 32, height: some(2) ? 32 : 16, levels: 1 + roll(4),
            format: [D3DFMT.A8R8G8B8, D3DFMT.R5G6B5, D3DFMT.DXT1, D3DFMT.ATI1][roll(4)],
            pool: [D3DPOOL.DEFAULT, D3DPOOL.MANAGED, D3DPOOL.SYSTEMMEM, D3DPOOL.SCRATCH][roll(4)],
            usage: some(2) ? D3DUSAGE_DYNAMIC : 0, cube: some(3),
            rejectsMalformedRects: some(2), strictFaces: some(2), faceForgivesUnlock: some(2) };
        how.height = how.cube ? how.width : how.height;
        const [bare, asked] = [textureOf(how), textureOf(how)];
        const faces = how.cube ? 6 : 1;
        for (let at = 0; at < faces * how.levels; at++)
        {
            asked.surfaceOf(Math.floor(at / how.levels), at % how.levels);
        }
        const place = ()=>[roll(how.cube ? 7 : 1), roll(how.levels + 1)];
        const rect = ()=>{
            const edge = ()=>roll(10) * 4 - (some(6) ? 3 : 0);
            return some(3) ? null : { left: edge(), top: edge(), right: edge(), bottom: edge() };
        };
        /** @type {[string, (one: ReturnType<typeof textureOf>) => any][]} */
        const steps = Array.from({ length: 60 }, ()=>{
            const [face, level] = place();
            const inside = { face: face % faces, level: level % how.levels };
            const area = rect();
            const flags = FLAGS[roll(FLAGS.length)];
            const lockWith = (/** @type {(out: any) => any} */ make)=>{
                const out = { pBits: 7, Pitch: 7 };
                return [make(out), out];
            };
            /** @type {[string, (one: ReturnType<typeof textureOf>) => any][]} */
            const kinds = [
                ['lock', ({ texture })=>lockWith(out=>(how.cube
                    ? texture.LockCubeRect(face, level, out, area, flags)
                    : texture.LockRect(level, out, area, flags)))],
                ['unlock', ({ texture })=>(how.cube ? texture.UnlockCubeRect(face, level)
                    : texture.UnlockRect(level))],
                ['lock its surface', ({ surfaceOf })=>{
                    const surface = surfaceOf(inside.face, inside.level);
                    const answer = lockWith(out=>surface.LockRect(out, area, flags));
                    surface.release();
                    return [answer, surface.locked];
                }],
                ['unlock its surface', ({ surfaceOf })=>{
                    const surface = surfaceOf(inside.face, inside.level);
                    const answer = surface.UnlockRect();
                    surface.release();
                    return [answer, surface.locked, surface.base, surface.pitch];
                }],
                ['draw on its surface', ({ surfaceOf, gdi })=>{
                    const surface = surfaceOf(inside.face, inside.level);
                    /** @type {{ dc?: number }} */
                    const out = {};
                    const got = surface.GetDC(gdi, out);
                    surface.release();
                    return [got, got === D3D_OK ? surface.ReleaseDC(out.dc, gdi) : null];
                }],
                ['copy into its surface', ({ surfaceOf })=>{
                    const surface = surfaceOf(inside.face, inside.level);
                    surface.noteWritten(area);
                    surface.release();
                }],
                ['dirty', ({ texture })=>texture.AddDirtyRect(area, face)],
                ['take the dirty region', ({ texture })=>texture.takeDirtyRegion(inside.face)],
            ];
            return kinds[[0, 0, 0, 1, 1, 1, 2, 3, 4, 5, 6, 7][roll(12)]];
        });
        steps.forEach(([name, step], at)=>assert.deepEqual(step(bare), step(asked),
            `seed ${seed}, step ${at}: ${name}`));
        assert.equal(bare.texture.release(), 0);
        assert.equal(bare.freed.length, 1, `seed ${seed}: the storage goes back once`);
    }
});

test('a level is one surface, of its texture, and outlives the program\'s hold on it', ()=>{
    const { texture, freed, surfaceOf } = textureOf({ width: 8, height: 8, levels: 2,
        format: D3DFMT.A8R8G8B8, pool: D3DPOOL.MANAGED, usage: 0 });
    // Wine's d3d9 test_surface_get_container and test_refcount.
    assert.equal(texture.LockRect(1, {}, null, 0), D3D_OK);
    const surface = surfaceOf(0, 1);
    assert.equal(surface.locked, true, 'locked through the texture before it was asked for');
    assert.equal(surfaceOf(0, 1), surface);
    assert.equal(surface.container, texture);
    assert.equal(texture.refCount, 3);
    assert.equal(surface.UnlockRect(), D3D_OK);
    assert.equal(texture.LockRect(1, {}, null, 0), D3D_OK, 'let go of by its surface');
    assert.equal(texture.UnlockRect(1), D3D_OK);
    assert.equal(texture.LockRect(1, {}, null, FLAGS[3]), D3D_OK);
    assert.equal(texture.UnlockRect(1), D3D_OK);
    assert.equal(surface.lockFlags, FLAGS[3], 'the last lock\'s, for an unlock that owes none');
    texture.release();
    assert.equal(texture.release(), 1);
    assert.equal(surface.LockRect({}, null, 0), D3D_OK, 'the surface alone holds both');
    assert.equal(surface.UnlockRect(), D3D_OK);
    assert.equal(freed.length, 0);
    assert.equal(surface.release(), 0);
    assert.equal(freed.length, 1);
});
