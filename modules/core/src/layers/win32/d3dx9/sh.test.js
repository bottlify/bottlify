/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { basisAt, createSphericalHarmonics, multiplied, rotated, rotatedZ } from './sh.js';
import { deviceRig } from './device.fixture.js';
import { random } from '../../../../scripts/guest-code/equivalence.mjs';

const D3DERR_INVALIDCALL = 0x8876086c;
const bits = (/** @type {number} */ x)=>new Uint32Array(Float32Array.of(x).buffer)[0];

/** @param {number[]} got @param {number[]} expected @param {number} [within] @param {string} [what] */
function near(got, expected, within = 1e-5, what = ''){
    assert.equal(got.length, expected.length, what);
    got.forEach((x, i)=>assert.ok(Math.abs(x - expected[i]) <= within * Math.max(1,
        Math.abs(expected[i])), `${what} [${i}]: ${x}, expected ${expected[i]}`));
}

/** A direction on the sphere. @param {() => number} next */
function direction(next){
    const [x, y, z] = Array.from({ length: 3 }, ()=>next() % 2000 / 1000 - 0.9995);
    const length = Math.hypot(x, y, z);
    return [x / length, y / length, z / length];
}

/** @param {number} order @param {number[]} f @param {number[]} d */
const valueAt = (order, f, d)=>basisAt(order, d).reduce((sum, y, i)=>sum + y * f[i], 0);

/**
 * The sphere's integral by even steps in z and about it.
 *
 * @param {(d: number[]) => number} f @param {number} [steps]
 */
function integral(f, steps = 600){
    const turns = 24;
    let sum = 0;
    for (let i = 0; i < steps; i++)
    {
        const z = (2 * i + 1) / steps - 1;
        const r = Math.sqrt(1 - z * z);
        for (let k = 0; k < turns; k++)
        {
            const phi = Math.PI * (2 * k + 1) / turns;
            sum += f([r * Math.cos(phi), r * Math.sin(phi), z]);
        }
    }
    return sum * 4 * Math.PI / steps / turns;
}

test('the basis is the real one with the sign of (-1)^m, each function of length one', ()=>{
    const [x, y, z] = [0.48, 0.6, 0.64];
    const k = (/** @type {number} */ n)=>Math.sqrt(n / Math.PI);
    near(basisAt(3, [x, y, z]), [k(1) / 2, -k(3) * y / 2, k(3) * z / 2, -k(3) * x / 2,
        k(15) * x * y / 2, -k(15) * y * z / 2, k(5) * (3 * z * z - 1) / 4, -k(15) * x * z / 2,
        k(15) * (x * x - y * y) / 4], 1e-12);
    for (const [i, j] of [[35, 35], [30, 30], [20, 20], [17, 17], [35, 25], [30, 12], [2, 12]])
    {
        near([integral(d=>basisAt(6, d)[i] * basisAt(6, d)[j])], [i === j ? 1 : 0], 1e-3,
            `${i} by ${j}`);
    }
});

test('a product is the two functions multiplied and kept to the order', ()=>{
    const next = random(5);
    for (const order of [2, 3, 4])
    {
        const [a, b] = [0, 1].map(()=>Array.from({ length: order * order }, ()=>
            next() % 200 / 100 - 1));
        const product = multiplied(order, a, b);
        near(product, Array.from(product, (_, k)=>integral(d=>valueAt(order, a, d)
            * valueAt(order, b, d) * basisAt(order, d)[k])), 2e-3, `order ${order}`);
        // By a constant of one, whose only coefficient is the sphere's root.
        near(multiplied(order, a, [Math.sqrt(4 * Math.PI), ...new Array(order * order - 1)
            .fill(0)]), a, 1e-9);
    }
});

test('a rotation carries the value along a direction to the direction turned', ()=>{
    const next = random(6);
    const [c, s] = [Math.cos(0.7), Math.sin(0.7)];
    const [p, q] = [Math.cos(-1.9), Math.sin(-1.9)];
    // About x, then about y, for a row vector.
    const m = [p, 0, -q, 0, s * q, c, s * p, 0, c * q, -s, c * p, 0, 0, 0, 0, 1];
    const f = Array.from({ length: 36 }, ()=>next() % 200 / 100 - 1);
    const turned = rotated(6, m, f);
    for (let i = 0; i < 20; i++)
    {
        const d = direction(next);
        const to = [0, 1, 2].map(column=>d[0] * m[column] + d[1] * m[4 + column]
            + d[2] * m[8 + column]);
        near([valueAt(6, turned, to)], [valueAt(6, f, d)], 1e-9);
    }
    const about = [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    near(rotatedZ(6, 0.7, f), rotated(6, about, f), 1e-9);
});

/** @param {4 | 8} [pointerSize] */
function setup(pointerSize = 4){
    const r = deviceRig({ pointerSize });
    const sh = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        createSphericalHarmonics(r.host));
    const floatsAt = (/** @type {number[]} */ ...values)=>{
        const at = r.heap.allocate(values.length * 4);
        r.putFloats(at, values);
        return at;
    };
    const room = ()=>floatsAt(...new Array(49).fill(7));
    return { r, sh, floatsAt, room };
}

test('a light facing a white diffuse surface lights it by its colour, however it is cut off', ()=>{
    const { r, sh, floatsAt, room } = setup();
    const d = [0.48, 0.6, 0.64];
    // A diffuse surface's answer to each band, over pi.
    const surface = [1, 2 / 3, 1 / 4, 0, -1 / 24, 0];
    for (let order = 2; order <= 6; order++)
    {
        const outs = [room(), room(), 0];
        assert.equal(sh.D3DXSHEvalDirectionalLight.handler([order, floatsAt(...d), bits(1),
            bits(0.5), bits(9), ...outs]), 0);
        const red = r.floats(outs[0], 49);
        const lit = basisAt(order, d).reduce((sum, y, i)=>sum + red[i] * y
            * surface[Math.floor(Math.sqrt(i))], 0);
        near([lit], [1]);
        near(r.floats(outs[1], order * order), red.slice(0, order * order).map(x=>x / 2));
        assert.ok(red.slice(order * order).every(x=>x === 7), 'nothing past the order');
        // A cone of no width is the same light; one over the whole sphere is even.
        const cone = [room(), 0, 0];
        sh.D3DXSHEvalConeLight.handler([order, floatsAt(...d), bits(0), bits(1), 0, 0, ...cone]);
        near(r.floats(cone[0], order * order), red.slice(0, order * order));
        sh.D3DXSHEvalConeLight.handler([order, floatsAt(...d), bits(Math.PI), bits(1), 0, 0,
            ...cone]);
        near(r.floats(cone[0], order * order), [Math.sqrt(4 * Math.PI),
            ...new Array(order * order - 1).fill(0)]);
    }
    for (const order of [0, 1, 7])
    {
        const out = room();
        assert.equal(sh.D3DXSHEvalDirectionalLight.handler([order, floatsAt(...d), bits(1), 0, 0,
            out, 0, 0]), 0);
        assert.equal(r.floats(out, 1)[0], 7, `order ${order}`);
    }
});

test('a cone is a cap of even light, and a sphere seen from afar is one at its size', ()=>{
    const { r, sh, floatsAt, room } = setup();
    const axis = [0, 0, 1];
    const [cone, ball] = [room(), room()];
    const angle = 0.6;
    sh.D3DXSHEvalConeLight.handler([5, floatsAt(...axis), bits(angle), bits(1), 0, 0, cone, 0, 0]);
    const cap = Array.from({ length: 25 }, (_, i)=>integral(d=>(d[2] > Math.cos(angle)
        ? basisAt(5, d)[i] : 0), 2000));
    near(r.floats(cone, 25), cap.map(x=>x / Math.sin(angle) ** 2), 5e-3);
    sh.D3DXSHEvalSphericalLight.handler([5, floatsAt(0, 0, 10), bits(10 * Math.sin(angle)), bits(1),
        0, 0, ball, 0, 0]);
    near(r.floats(ball, 25), cap, 5e-3);
});

test('a hemisphere light is the mean of its two colours and a slope between them', ()=>{
    const { r, sh, floatsAt, room } = setup();
    const outs = [room(), 0, room()];
    const colour = (/** @type {number[]} */ ...c)=>c.map(bits);
    assert.equal(sh.D3DXSHEvalHemisphereLight.handler([3, floatsAt(0, 0, 1),
        ...colour(3, 1, 1, 1), ...colour(1, 1, 1, 1), ...outs]), 0);
    near(r.floats(outs[0], 10), [6 * Math.sqrt(Math.PI), 0, 2 * Math.PI * Math.sqrt(3 / Math.PI) / 2,
        0, 0, 0, 0, 0, 0, 7]);
    near(r.floats(outs[2], 4), [3 * Math.sqrt(Math.PI), 0, 0, 0]);
});

for (const pointerSize of /** @type {const} */ ([4, 8]))
{
    test(`a cube map is projected by what each texel covers (${pointerSize} bytes a pointer)`,
        async()=>{
            const { r, sh, room } = setup(pointerSize);
            const cube = r.cubeTexture(8, 1, 0, 21, 1);
            const faces = r.objects.get(cube).faces.map((/** @type {number[]} */ [at])=>
                r.objects.get(at));
            // Green everywhere, red on +Z alone, no blue.
            faces.forEach((/** @type {any} */ face, /** @type {number} */ i)=>{
                for (let t = 0; t < 64; t++)
                {
                    r.view.setUint32(face.data + t * 4, i === 4 ? 0xffffff00 : 0xff00ff00, true);
                }
            });
            const outs = [room(), room(), room()];
            const project = (/** @type {number[]} */ ...args)=>r.call(/** @type {any} */ (
                sh.D3DXSHProjectCubeMap), args);
            assert.equal(await project(3, cube, ...outs), 0);
            const whole = Math.sqrt(4 * Math.PI);
            near(r.floats(outs[1], 9), [whole, 0, 0, 0, 0, 0, 0, 0, 0], 2e-3);
            near(r.floats(outs[2], 9), new Array(9).fill(0));
            const red = r.floats(outs[0], 9);
            near([red[0], red[1], red[3]], [whole / 6, 0, 0], 2e-3);
            assert.ok(red[2] > 0.8 && red[6] > 0, 'toward +z');
            assert.ok(faces.every((/** @type {any} */ face)=>!face.locked));
            assert.equal(await project(2, cube, outs[0], 0, 0), 0);
            for (const args of [[1, cube, ...outs], [7, cube, ...outs], [2, 0, ...outs],
                [2, cube, 0, outs[1], outs[2]]])
            {
                assert.equal(await project(...args), D3DERR_INVALIDCALL);
            }
            assert.equal(await project(2, r.texture(8, 8, 1, 0, 21, 1), ...outs),
                D3DERR_INVALIDCALL, 'no cube');
        });
}
