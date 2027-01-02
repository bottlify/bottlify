/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program with more objects and more shader code than the crate has rows and pages for at first:
 * the tables are laid out anew larger (`larger`, `grow`), and no number, count, binding, shader or
 * storage is another than it was.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { D3DPOOL, D3DRTYPE } from '../d3d9/constants.js';
import { IDIRECT3DDEVICE9_SLOTS } from '../d3d9/interfaces.js';
import { world } from './memory.fixture.js';

const D = Object.fromEntries(IDIRECT3DDEVICE9_SLOTS.map(([name], k)=>[name, k + 3]));
const TEXT = 1024;
const FRAME = TEXT + 4 * 1024;
const OBJECTS = 20_000;
/** A buffer's storage, one after another in a place of their own. */
const STORAGE = 16;
const CREATE_VERTEX_BUFFER = 26;
/** A pixel shader of so many words, `mark` in each of its constants' numbers.
 * @param {number} mark @param {number} defs */
const shaderOf = (mark, defs)=>[0xffff0200,
    ...Array.from({ length: defs }, (_, k)=>[0x05000051, 0xa00f0000 | k, mark, k, 0, 0]).flat(),
    0x0000ffff];

for (const wide of [false, true])
{
    test(`${wide ? 64 : 32} bits: ${OBJECTS} objects and the shaders among them stay what they were`
        + ' as the tables grow', async t=>{
        const on = await world(wide, { devices: 2, blocks: 4 }, FRAME);
        t.after(on.close);
        const { engine, frame, run } = on;
        const at = frame.byteOffset;
        const view = new DataView(frame.buffer, at, FRAME);
        const place = (/** @type {number} */ offset)=>
            /** @type {[number, number]} */ ([(at + offset) >>> 0, Math.floor((at + offset) / 2 ** 32)]);
        const [lo, hi] = place(8);
        const out = (/** @type {number} */ k = 0)=>view.getUint32(8 + 4 * k, true);
        const places = run.figures().places.runBytes;
        const stores = run.place(OBJECTS * STORAGE);
        /** A buffer over a storage, which no other may share a byte of. @param {number} k */
        const buffer = (k, offset = 0)=>engine.makeResource(id, CREATE_VERTEX_BUFFER, STORAGE, 1, 1,
            1, 0, 0, D3DPOOL.DEFAULT, 0, (stores + k * STORAGE + offset) >>> 0,
            Math.floor((stores + k * STORAGE + offset) / 2 ** 32), STORAGE, lo, hi);
        assert.equal(engine.create(9, 0, 64, lo, hi, 32, 24), 0);
        const id = out();
        const next = random(7);
        /** @type {{ number: number, kind: string, mark: number, defs: number, refs: number }[]} */
        const live = [];
        const numbers = new Set();
        /** @param {number} k */
        const make = k=>{
            let one = { number: 0, kind: 'texture', mark: 0, defs: 0, refs: 1 };
            if (k % 10 === 3)
            {
                one = { ...one, kind: 'shader', mark: k, defs: 1 + k % 30 };
                const words = shaderOf(one.mark, one.defs);
                words.forEach((word, n)=>view.setUint32(TEXT + 4 * n, word, true));
                assert.equal(engine.device(id, D.CreatePixelShader, words.length, lo, hi,
                    ...place(TEXT), words.length * 4), 0);
            }
            else
            {
                assert.equal(k % 2 ? engine.resource(id, D3DRTYPE.TEXTURE, D3DPOOL.MANAGED, lo, hi)
                    : buffer(k), 0, `object ${k}`);
                one.kind = k % 2 ? 'texture' : 'buffer';
            }
            one.number = out();
            assert.ok(!numbers.has(one.number), 'a number of its own');
            numbers.add(one.number);
            live.push(one);
        };
        /** @param {typeof live[number]} one */
        const looked = ({ number, kind, mark, defs, refs })=>{
            assert.equal(engine.counts(id, number, lo, hi), 0);
            assert.equal(out(), refs, `${kind}'s count`);
            if (kind === 'shader')
            {
                const words = shaderOf(mark, defs);
                // GetFunction: its bytes, by the size the caller says it has.
                view.setUint32(8, words.length * 4, true);
                assert.equal(engine.object(id, number, 4, lo, hi, 4, ...place(TEXT),
                    words.length * 4), 0, 'its function');
                assert.deepEqual(words.map((_, n)=>view.getUint32(TEXT + 4 * n, true)),
                    words.map(word=>word >>> 0));
            }
        };
        for (let k = 0; k < OBJECTS; k++)
        {
            make(k);
            if (k === 11)
            {
                assert.equal(engine.device(id, D.SetTexture, 0, live[1].number), 0);
                assert.equal(engine.device(id, D.SetPixelShader, live[3].number), 0);
            }
            if (next() < 0.1)
            {
                const one = live[Math.floor(next() * live.length)];
                engine.object(id, one.number, 1);
                one.refs++;
            }
            if (next() < 0.02)
            {
                looked(live[Math.floor(next() * live.length)]);
            }
        }
        live.forEach(looked);
        for (let k = 0; k < OBJECTS - 2; k += 998)
        {
            assert.notEqual(buffer(k), 0, `storage ${k} is somebody's`);
            assert.notEqual(buffer(k, 8), 0, 'and every byte of it');
        }
        assert.equal(engine.device(id, D.GetTexture, 0, 0, 0, lo, hi), 0);
        assert.equal(out(), live[1].number, 'what was bound before is bound');
        engine.object(id, out(), 2);
        assert.equal(engine.device(id, D.GetPixelShader, 0, 0, 0, lo, hi), 0);
        assert.equal(out(), live[3].number);
        engine.object(id, out(), 2);
        // Let go of, their rows are had again, by numbers nobody had.
        for (const { number, refs } of live.splice(0))
        {
            for (let k = 0; k < refs; k++)
            {
                engine.object(id, number, 2);
            }
        }
        const grown = run.figures().places.runBytes;
        for (let k = 0; k < OBJECTS; k++)
        {
            make(k);
        }
        live.forEach(looked);
        assert.equal(run.figures().places.runBytes, grown, 'and the tables are large enough');
        engine.dispose();
        run.give(stores);
        assert.ok(run.figures().places.runBytes <= places, 'every table given back');
    });
}
