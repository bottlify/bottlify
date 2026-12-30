/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What keeps a resource of Direct3D 8 or 9 alive, as a gate: the program's references, the
 * device's bindings and the state blocks that captured it (Wine's wined3d holds each for a
 * block), and only the first show in its count. Seeded programs bind, release, record, capture,
 * apply and delete, beside a list of who keeps what; each resource ends the moment nobody does,
 * once.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceRooms } from '../../cache/testing.fixture.js';
import { random } from '../seam/guest-machine.itest.js';
import { createDirect3D8 } from '../d3d8/device.js';
import { D3DFMT, D3DSWAPEFFECT, D3D_OK } from './constants.js';
import { D3DFMT_INDEX, D3DPOOL } from '../d3d8/constants.js';
import { createDirect3D9 } from './device.js';

const POSITION = { Stream: 0, Offset: 0, Type: 2, Method: 0, Usage: 0, UsageIndex: 0 };

/** @param {number} hr */
const ok = hr=>assert.equal(hr, D3D_OK);

/**
 * A device of the version, its calls in one shape: `places` are what it binds, each a kind of
 * resource, how one is made, bound and asked for.
 *
 * @param {8 | 9} version
 */
function deviceOf(version){
    const nine = version === 9;
    /** @type {Map<number, number>} */
    const heap = new Map();
    let next = 0x10000;
    const root = (nine ? createDirect3D9 : createDirect3D8)({ ...deviceRooms(),
        vertexShaderVersion: { major: 2, minor: 0 }, pixelShaderVersion: { major: 2, minor: 0 },
        allocate: (/** @type {number} */ bytes)=>{
            heap.set(next, bytes);
            next += (bytes + 0xfff) & ~0xfff;
            return [...heap.keys()].at(-1) ?? 0;
        },
        free: (/** @type {number} */ at)=>assert.ok(heap.delete(at), 'freed once') });
    /** @type {any} */
    const made = {};
    ok(root.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferWidth: 8,
        backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, made));
    const { device } = made;
    /** @param {(out: any) => number} call */
    const out = call=>{
        const answer = {};
        ok(call(answer));
        return /** @type {any} */ (Object.values(answer)[0]);
    };
    const buffer = ()=>out(to=>device.CreateVertexBuffer(64, 0, 0, D3DPOOL.MANAGED, to));
    const texture = ()=>out(to=>device.CreateTexture(4, 4, 1, 0, D3DFMT.A8R8G8B8,
        D3DPOOL.MANAGED, to));
    /** @param {number} at */
    const stream = at=>({ make: buffer, kind: 'buffer',
        bind: (/** @type {any} */ one)=>nine ? device.SetStreamSource(at, one, 0, 16)
            : device.SetStreamSource(at, one, 16),
        ask: ()=>out(to=>device.GetStreamSource(at, to)) });
    /** @param {number} at */
    const stage = at=>({ make: texture, kind: 'texture',
        bind: (/** @type {any} */ one)=>device.SetTexture(at, one),
        ask: ()=>out(to=>device.GetTexture(at, to)) });
    /** @type {{ kind: string, make: () => any, bind: (one: any) => number, ask: () => any }[]} */
    const places = [stream(0), stream(1), stage(0), stage(1), {
        kind: 'indices',
        make: ()=>out(to=>device.CreateIndexBuffer(64, 0, D3DFMT_INDEX.INDEX16,
            D3DPOOL.MANAGED, to)),
        bind: one=>nine ? device.SetIndices(one) : device.SetIndices(one, 0),
        ask: ()=>out(to=>device.GetIndices(to)) }];
    if (nine)
    {
        places.push({ kind: 'vertex shader',
            make: ()=>out(to=>device.CreateVertexShader([0xfffe0200, 0xffff], to)),
            bind: one=>device.SetVertexShader(one),
            ask: ()=>out(to=>device.GetVertexShader(to)) }, {
            kind: 'pixel shader',
            make: ()=>out(to=>device.CreatePixelShader([0xffff0200, 0xffff], to)),
            bind: one=>device.SetPixelShader(one),
            ask: ()=>out(to=>device.GetPixelShader(to)) }, {
            kind: 'declaration',
            make: ()=>out(to=>device.CreateVertexDeclaration([POSITION], to)),
            bind: one=>device.SetVertexDeclaration(one),
            ask: ()=>out(to=>device.GetVertexDeclaration(to)) });
    }
    return { device, places, heap,
        blocks: {
            all: ()=>out(to=>device.CreateStateBlock(1, to)),
            begin: ()=>ok(device.BeginStateBlock()),
            end: ()=>out(to=>device.EndStateBlock(to)),
            capture: (/** @type {any} */ one)=>ok(nine ? one.Capture()
                : device.CaptureStateBlock(one)),
            apply: (/** @type {any} */ one)=>ok(nine ? one.Apply() : device.ApplyStateBlock(one)),
            delete: (/** @type {any} */ one)=>void (nine ? one.release()
                : ok(device.DeleteStateBlock(one))),
        } };
}

/** @param {8 | 9} version @param {number} seed */
function program(version, seed){
    const { device, places, heap, blocks } = deviceOf(version);
    const { below, pick } = random(seed);
    /** @type {{ object: any, kind: string, refs: number, name: string }[]} */
    const made = [];
    /** What the device binds, by place. @type {(typeof made[0] | null)[]} */
    const bound = places.map(()=>null);
    /** A block: what it holds, by place, those it has. @type {{ block: any, holds: Map<number, typeof made[0] | null> }[]} */
    const kept = [];
    /** @type {string[]} */
    const said = [];
    let applied = 0;
    const one = (/** @type {number} */ place)=>{
        const known = made.filter(({ kind, refs })=>kind === places[place].kind && refs > 0);
        if (known.length > 0 && below(3) > 0)
        {
            return pick(known);
        }
        const fresh = { object: places[place].make(), kind: places[place].kind, refs: 1,
            name: `${places[place].kind} ${made.length}` };
        made.push(fresh);
        return fresh;
    };
    /** @param {(typeof made[0] | null)[]} into */
    const bind = into=>{
        const place = below(places.length);
        const next = below(4) === 0 ? null : one(place);
        ok(places[place].bind(next?.object ?? null));
        said.push(`${place}=${next?.name ?? 'none'}`);
        into[place] = next;
    };
    const steps = {
        bind: ()=>bind(bound),
        release(){
            const held = made.filter(({ refs })=>refs > 0);
            if (held.length > 0)
            {
                const gone = pick(held);
                said.push(`release ${gone.name}`);
                assert.equal(gone.object.release(), --gone.refs, said.join(', '));
            }
        },
        ask(){
            const place = below(places.length);
            const answer = places[place].ask();
            said.push(`ask ${place}`);
            assert.equal(answer, bound[place]?.object ?? null, said.join(', '));
            bound[place] && bound[place].refs++;
        },
        record(){
            blocks.begin();
            /** @type {(typeof made[0] | null)[]} */
            const into = [];
            said.push('begin');
            for (let time = below(4); time >= 0; time--)
            {
                bind(into);
            }
            said.push('end');
            // By forEach, which passes over the places not set.
            /** @type {Map<number, typeof made[0] | null>} */
            const holds = new Map();
            into.forEach((held, place)=>holds.set(place, held));
            kept.push({ block: blocks.end(), holds });
        },
        all(){
            said.push('all');
            kept.push({ block: blocks.all(), holds: new Map(bound.entries()) });
        },
        capture(){
            if (kept.length > 0)
            {
                const { block, holds } = pick(kept);
                said.push(`capture ${kept.findIndex(({ block: other })=>other === block)}`);
                blocks.capture(block);
                [...holds.keys()].forEach(place=>holds.set(place, bound[place]));
            }
        },
        apply(){
            if (kept.length > 0)
            {
                const { block, holds } = pick(kept);
                said.push(`apply ${kept.findIndex(({ block: other })=>other === block)}`);
                blocks.apply(block);
                applied++;
                holds.forEach((held, place)=>{
                    // A block that holds no declaration leaves the device's (Wine's
                    // test_vertex_declaration_stateblock).
                    if (held !== null || places[place].kind !== 'declaration')
                    {
                        bound[place] = held;
                    }
                });
            }
        },
        delete(){
            if (kept.length > 0)
            {
                const at = below(kept.length);
                said.push(`delete ${at}`);
                blocks.delete(kept.splice(at, 1)[0].block);
            }
        },
    };
    const same = ()=>{
        for (const { object, refs, name, ...rest } of made)
        {
            const it = made.find(other=>other.object === object);
            const lives = refs > 0 || bound.includes(it ?? null)
                || kept.some(({ holds })=>[...holds.values()].includes(it ?? null));
            assert.deepEqual([object.refCount, object.destroyed], [refs, !lives],
                `version ${version}, seed ${seed}: ${name} of ${rest.kind} after ${
                    said.join(', ')}`);
        }
    };
    for (let step = 0; step < 60; step++)
    {
        pick([steps.bind, steps.bind, steps.bind, steps.release, steps.release, steps.ask,
            steps.record, steps.all, steps.capture, steps.apply, steps.apply, steps.delete])();
        same();
    }
    // The device's end takes what it binds and what its blocks hold.
    made.forEach(({ object, refs })=>{
        for (let left = refs; left > 0; left--)
        {
            object.release();
        }
    });
    version === 9 && kept.splice(0).forEach(({ block })=>blocks.delete(block));
    assert.equal(device.release(), 0);
    assert.deepEqual(made.filter(({ object })=>!object.destroyed).map(({ name })=>name), [],
        `version ${version}, seed ${seed}: over`);
    assert.equal(heap.size, 0, 'and its memory');
    return applied;
}

for (const version of /** @type {const} */ ([8, 9]))
{
    test(`Direct3D ${version}: a resource lives while the program, the device or a state block`
        + ' keeps it', ()=>{
        let applied = 0;
        for (let seed = 1; seed <= 200; seed++)
        {
            applied += program(version, seed);
        }
        assert.ok(applied > 500, `${applied} blocks applied`);
    });
}
