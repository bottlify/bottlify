/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { painted } from './fixtures.test.js';

const [WIDTH, HEIGHT] = [32, 16];
const [SRCCOPY, SRCINVERT, PATCOPY, DSTINVERT] = [0x00cc0020, 0x00660046, 0x00f00021, 0x00550009];
const ETO_OPAQUE = 2;

/** A machine and a context over a surface of its own, as Direct3D asks for one. @param {boolean} target */
const machine = target=>{
    const made = painted(WIDTH, HEIGHT);
    const { gdi, fns, at, bytes, section } = made;
    const other = section(WIDTH, HEIGHT);
    other.fill(0x00123456);
    made.fill(0x00ffeedd);
    const open = ()=>gdi.createSurfaceDc({ width: WIDTH, height: HEIGHT, pitch: WIDTH * 4,
        bitCount: 32, bits: at, format: 'x8r8g8b8', target });
    const TEXT = 0x300;
    bytes.set([65, 66], TEXT);
    /** @param {number} left @param {number} top @param {number} right @param {number} bottom */
    const rect = (left, top, right, bottom)=>{
        [left, top, right, bottom].forEach((value, index)=>
            made.view.setInt32(0x340 + index * 4, value, true));
        return 0x340;
    };
    /** What a program draws, by name. @type {Record<string, (dc: number) => any>} */
    const calls = {
        copyIn: dc=>fns.BitBlt.handler([dc, 0, 0, 8, 4, other.dc, 0, 0, SRCCOPY]),
        invertIn: dc=>fns.BitBlt.handler([dc, 0, 0, 8, 4, other.dc, 0, 0, SRCINVERT]),
        invert: dc=>fns.PatBlt.handler([dc, 1, 1, 4, 4, DSTINVERT]),
        pattern: dc=>fns.PatBlt.handler([dc, 0, 0, WIDTH, HEIGHT, PATCOPY]),
        copyOut: dc=>fns.BitBlt.handler([other.dc, 0, 0, 8, 4, dc, 0, 0, SRCCOPY]),
        text: dc=>fns.TextOutA.handler([dc, 1, 1, TEXT, 2]),
        boxedText: dc=>fns.ExtTextOutA.handler([dc, 1, 1, ETO_OPAQUE, rect(0, 0, 32, 16), TEXT, 2,
            0]),
        pixel: dc=>fns.GetPixel.handler([dc, 3, 3]),
        state: dc=>fns.SetTextColor.handler([dc, 0xff]),
    };
    /** One context, drawn on and given back. @param {string[]} names */
    const drawn = names=>{
        const dc = open();
        assert.ok(dc);
        const answers = names.map(name=>calls[name](dc));
        gdi.deleteSurfaceDc(dc);
        return answers;
    };
    return { ...made, other, drawn, bytesNow: ()=>Buffer.from(bytes).toString('base64') };
};

const PROGRAMS = [[], ['state'], ['copyIn'], ['pattern', 'text', 'invert'], ['boxedText'],
    ['text', 'copyIn'], ['copyOut'], ['invertIn', 'pixel'], ['copyIn', 'pixel', 'text']];

test('a render target\'s context counted is drawn on as one that is not', ()=>{
    for (const program of PROGRAMS)
    {
        const [counted, plain] = [machine(true), machine(false)];
        assert.deepEqual(counted.drawn(program), plain.drawn(program), program.join());
        assert.equal(counted.bytesNow(), plain.bytesNow(), program.join());
        assert.equal(plain.gdi.targetDraws(), null, 'and one of no target is not counted');
    }
});

test('what was drawn on render targets\' contexts is told by whether it needs the pixels under it',
    ()=>{
    /** @param {string[]} program */
        const said = program=>{
            const one = machine(true);
            one.drawn(program);
            return /** @type {any} */ (one.gdi.targetDraws());
        };
        assert.equal(said([]).untouched, 1);
        assert.equal(said(['state']).untouched, 1, 'a colour set draws nothing');
        assert.deepEqual(said(['copyIn']), { contexts: 1, untouched: 0, spared: 1, firstNeeds: {},
            covered: { bitBlt: 1 }, needs: {}, surfaceBytes: WIDTH * HEIGHT * 4,
            writtenBytes: 8 * 4 * 4, boxless: 0 });
        assert.equal(said(['pattern', 'text', 'invert']).spared, 1, 'over what was filled');
        assert.equal(said(['boxedText']).spared, 1);
        assert.deepEqual(said(['text', 'copyIn', 'invert']).firstNeeds, { text: 1 });
        assert.deepEqual(said(['invertIn', 'pixel']).needs, { bitBlt: 1, getPixel: 1 });
        assert.deepEqual(said(['copyOut']).firstNeeds, { 'a copy out of it': 1 });
        assert.equal(said(['copyIn', 'pixel']).spared, 0);
    });
