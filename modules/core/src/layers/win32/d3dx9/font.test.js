/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFonts } from './font.js';
import { createFontPages } from './font-pages.js';
import { createSprites } from './sprite.js';
import { deviceRig } from './device.fixture.js';

const D3DERR_INVALIDCALL = 0x8876086c;
const WORDBREAK = 0x10;
const SINGLELINE = 0x20;
const EXPANDTABS = 0x40;
const NOCLIP = 0x100;
const CALCRECT = 0x400;
const DESC = { height: 12, width: 0, weight: 400, mipLevels: 0, italic: 0, charSet: 1,
    outputPrecision: 0, quality: 0, pitchAndFamily: 0, faceName: 'Tahoma' };

/**
 * A font whose letters are 2x3 blocks fully inked in a cell 5 wide, a space 3 wide, its
 * lines 12 high: read in place, the coverage at an offset into bytes of its own.
 *
 * @param {{ pointerSize?: 4 | 8, desc?: Partial<typeof DESC>, height?: number,
 *     drawn?: (code: number) => boolean }} [options]
 */
async function setup(options = {}){
    const { pointerSize = 4, desc = {}, height = 12, drawn = ()=>true } = options;
    const r = deviceRig({ pointerSize });
    /** @type {[string, ...number[]][]} */
    const gdi = [];
    const host = { ...r.host,
        gdi: (/** @type {string} */ name, /** @type {number[]} */ args)=>{
            gdi.push([name, ...args]);
            return 0x50 + gdi.length;
        },
        fontMetrics: ()=>({ height, ascent: 10, aveCharWidth: 4 }),
        glyph: (/** @type {number} */ code, /** @type {any} */ font,
            /** @type {(glyph: any, arg: any) => any} */ read, /** @type {any} */ arg)=>(
            !drawn(code) ? null : read(code === 32 || code === 0
                ? { advance: 3, left: 0, top: 0, width: 0, height: 0, bytes: new Uint8Array(0),
                    offset: 0 }
                : { advance: 5, left: 1, top: 2, width: 2, height: 3,
                    bytes: Uint8Array.of(1, 200, 200, 200, 200, 200, 200), offset: 1 }, arg)) };
    const sprites = createSprites(host);
    const fonts = createFonts(host, createFontPages(host, sprites));
    const out = r.heap.allocate(pointerSize);
    assert.equal(await r.call({ handler: ([at])=>fonts.create(r.device, ()=>({ ...DESC,
        ...desc }), at) }, [out]), 0);
    const pointer = r.view.getUint32(out, true);
    const object = fonts.objectAt(pointer);
    r.calls.length = 0;
    /** @param {string} name @param {number[]} args */
    const invoke = (name, args = [])=>r.invoke(fonts.font, name, object, args);
    const rectAt = r.heap.allocate(16);
    const textAt = r.heap.allocate(256);
    /**
     * DrawTextW's answer, and the rectangle after it.
     *
     * @param {string} text @param {number[] | null} rect @param {number} format
     * @param {number} [count]
     */
    const drawText = async(text, rect, format, count = -1)=>{
        new Uint16Array(r.memory.buffer, textAt, text.length + 1).set(
            [...`${text}\0`].map(c=>c.charCodeAt(0)));
        new Int32Array(r.memory.buffer, rectAt, 4).set(rect ?? [0, 0, 0, 0]);
        const answer = await invoke('DrawTextW', [0, textAt, count, rect ? rectAt : 0, format,
            0xff00ff00]);
        return { height: answer | 0, rect: [...new Int32Array(r.memory.buffer, rectAt, 4)] };
    };
    /** Each quad drawn: left, top, right, bottom. */
    const quads = ()=>r.calls.filter(c=>c[0] === 'DrawPrimitiveUP').flatMap(([, , count, at])=>
        Array.from({ length: count / 2 }, (_, k)=>[...r.floats(at + k * 144, 2),
            ...r.floats(at + k * 144 + 96, 2)]));
    return { r, gdi, fonts, pointer, invoke, drawText, quads };
}

for (const pointerSize of /** @type {const} */ ([4, 8]))
{
    test(`a font's null out-pointers are refused and what it holds is let go (${pointerSize}`
        + ' bytes a pointer)', async()=>{
        const { r, gdi, pointer, invoke, drawText } = await setup({ pointerSize });
        assert.equal(r.objects.get(r.device).refs, 2);
        for (const name of ['GetDevice', 'GetDescA', 'GetDescW'])
        {
            assert.equal(await invoke(name, [0]), D3DERR_INVALIDCALL, name);
        }
        const desc = r.heap.allocate(88);
        assert.equal(await invoke('GetDescW', [desc]), 0);
        assert.equal(r.view.getInt32(desc, true), 12);
        assert.equal(String.fromCharCode(...new Uint16Array(r.memory.buffer, desc + 24, 6)),
            'Tahoma');
        const context = await invoke('GetDC');
        assert.notEqual(context, 0);
        assert.equal(await invoke('GetDC'), context, 'one for the font\'s life');
        await drawText('ab', [0, 0, 100, 100], 0);
        const page = r.objects.get([...r.objects.keys()].find(at=>
            r.objects.get(at).kind === 'texture') ?? 0);
        assert.equal(page.refs, 1);
        assert.equal(await r.method(pointer, 2, []), 0);
        assert.deepEqual([page.refs, r.objects.get(r.device).refs], [0, 1]);
        assert.deepEqual(gdi.slice(-2).map(c=>c[0]), ['DeleteDC', 'DeleteObject']);
    });

    test(`GetGlyphData hands out the glyph's page and its box (${pointerSize} bytes a pointer)`,
        async()=>{
            const { r, invoke } = await setup({ pointerSize,
                drawn: code=>code >= 32 || code === 0 });
            const out = r.heap.allocate(8);
            const box = r.heap.allocate(16);
            const cell = r.heap.allocate(8);
            assert.equal(await invoke('GetGlyphData', [0x61, out, box, cell]), 0);
            const texture = r.objects.get(r.view.getUint32(out, true));
            assert.equal(texture.refs, 2, 'a reference of the caller\'s');
            assert.deepEqual([texture.width, texture.surfaces.length], [256, 5],
                'sixteen characters across, levels down to a glyph of one texel');
            assert.deepEqual([...new Int32Array(r.memory.buffer, box, 4)], [0, 0, 4, 5]);
            assert.deepEqual([...new Int32Array(r.memory.buffer, cell, 2)], [0, 1]);
            const level = (/** @type {number} */ n)=>r.objects.get(texture.surfaces[n]);
            const alpha = (/** @type {number} */ n, /** @type {number} */ x,
                /** @type {number} */ y)=>r.memory[level(n).data + y * level(n).pitch + x * 4 + 3];
            assert.deepEqual([alpha(0, 1, 1), alpha(0, 2, 3), alpha(0, 0, 0)], [200, 200, 0]);
            assert.deepEqual([alpha(1, 0, 0), alpha(1, 1, 1)], [50, 100], 'the mean of four');
            // A space and a control character have no page; one the font lacks has the
            // glyph 0 stands for.
            for (const [code, inked] of [[0x20, false], [3, false], [0, true]])
            {
                assert.equal(await invoke('GetGlyphData', [Number(code), out, box, 0]), 0);
                assert.equal(r.view.getUint32(out, true) !== 0, inked, `glyph ${code}`);
            }
            assert.ok(texture.surfaces.every((/** @type {number} */ at)=>!r.objects.get(at).locked));
        });
}

test('a page is as large as sixteen characters, or as one where that is more', async()=>{
    for (const [height, size, levels, mipLevels = 0] of [[2, 32, 2], [6, 128, 4], [10, 256, 5],
        [72, 256, 8], [250, 256, 9], [258, 512, 10], [12, 256, 1, 1], [12, 256, 5, 9]])
    {
        const { r, invoke } = await setup({ height, desc: { mipLevels } });
        await invoke('PreloadCharacters', [0x61, 0x61]);
        const [, width, , made] = r.calls.find(c=>c[0] === 'CreateTexture') ?? [];
        assert.deepEqual([width, made], [size, levels], `a font ${height} high`);
    }
});

test('PreloadText takes a null string of no characters; a range backwards is empty', async()=>{
    const { r, invoke } = await setup();
    assert.equal(await invoke('PreloadTextA', [0, 0]), 0);
    assert.equal(await invoke('PreloadTextA', [0, -1]), D3DERR_INVALIDCALL);
    assert.equal(await invoke('PreloadTextW', [0, 1]), D3DERR_INVALIDCALL);
    assert.equal(await invoke('PreloadCharacters', [0x62, 0x61]), 0);
    assert.equal(await invoke('PreloadGlyphs', [1, 0]), 0);
    assert.equal(r.calls.length, 0);
});

// What Windows answers for a font of these advances (Wine's d3dx9 core test measured them).
const BOX = [10, 10, 50, 50];
const MEASURED = /** @type {[string, number[] | null, number, number][]} */ ([
    ['test', BOX, 0, 12], ['', BOX, 0, 0], ['test', null, 0, 12], ['a\na', null, 0, 24],
    ['a\r\na', BOX, 0, 24], ['a\ra', BOX, 0, 12], ['a\na', BOX, SINGLELINE, 12],
    ['a\naaaaa aaaa', BOX, WORDBREAK, 36], ['a\naaaaa aaaa', BOX, WORDBREAK | SINGLELINE, 12],
    ['1\n2\n3\n4\n5\n6', BOX, 0, 48], ['1\n2\n3\n4\n5\n6', BOX, NOCLIP, 72],
    ['\t\t\t\t\t\t\t\t\t\t', BOX, WORDBREAK, 0], ['\t\t\ta', BOX, WORDBREAK, 12],
    ['\taaaaaaaaaa', BOX, WORDBREAK, 24], ['\taaaaaaaaaa', BOX, EXPANDTABS | WORDBREAK, 36],
    ['\taaa\taaa\taaa', BOX, EXPANDTABS | WORDBREAK, 48],
    ['\t\t\t\t\t\t\t\t\t\t', BOX, EXPANDTABS | WORDBREAK, 60],
    ['a\ta', BOX, EXPANDTABS | WORDBREAK, 12], ['a\ta\ta', BOX, EXPANDTABS | WORDBREAK, 24],
    ['aaaaaaaaaaaaaaaaaaaa', BOX, WORDBREAK, 36],
    [`a${' '.repeat(24)}a`, BOX, WORDBREAK, 36], [`aaaa${' '.repeat(14)}aaaa`, BOX, WORDBREAK, 36],
    ['aaaa\naaaa', BOX, 8, 40], ['aaaa\naaaa', BOX, 4, 32],
]);

test('DrawText answers the height to the end of the text, its lines broken as Windows breaks'
    + ' them', async()=>{
    const { drawText } = await setup();
    for (const [text, rect, format, height] of MEASURED)
    {
        assert.equal((await drawText(text, rect, format)).height, height,
            `${JSON.stringify(text)}, format 0x${format.toString(16)}`);
    }
    assert.equal((await drawText('test', BOX, 0, 0)).height, 0, 'no characters');
    assert.equal((await drawText('test', BOX, 0, -2)).height, 12, 'any negative count');
});

test('DT_CALCRECT moves every side of the rectangle to the text, and draws nothing', async()=>{
    const { r, drawText } = await setup();
    for (const [text, rect, format, height, expected] of
        /** @type {[string, number[], number, number, number[]][]} */ ([
            ['aaaa\naaaa', BOX, 0, 24, [10, 10, 30, 34]],
            ['aaaa aaaa', BOX, WORDBREAK, 24, [10, 10, 30, 34]],
            ['aaaa aaaa', [10, 10, -30, 50], WORDBREAK, 12, [10, 10, 53, 22]],
            ['aaaa\naaaa', BOX, 8, 40, [10, 26, 30, 50]],
            ['aaaa\naaaa', [10, 10, 50, -30], 8, -40, [10, -54, 30, -30]],
            ['aaaa aaaa', [10, 10, -30, 50], 4 | WORDBREAK, 26, [10, 24, 53, 36]],
            ['aaaa\naaaa', BOX, 2, 24, [30, 10, 50, 34]],
            ['aaaa aaaa', [10, 10, -30, 50], 1 | WORDBREAK, 12, [-31, 10, 12, 22]],
            ['aaaa\naaaa', BOX, 1 | 4, 32, [20, 18, 40, 42]],
        ]))
    {
        const made = await drawText(text, rect, format | CALCRECT);
        assert.deepEqual([made.height, made.rect], [height, expected],
            `${JSON.stringify(text)} in ${rect}, format 0x${format.toString(16)}`);
    }
    assert.equal(r.calls.length, 0);
});

test('a glyph outside the rectangle is cut at its edge, or drawn whole with DT_NOCLIP',
    async()=>{
        const { r, drawText, quads } = await setup();
        // Ink 1 to 3 across in each 5 wide cell, 2 to 5 down.
        await drawText('aaa', [0, 0, 7, 4], 0);
        assert.deepEqual(quads(), [[1, 2, 3, 4], [6, 2, 7, 4]]);
        r.calls.length = 0;
        await drawText('aaa', [0, 0, 7, 4], NOCLIP);
        assert.deepEqual(quads(), [[1, 2, 3, 5], [6, 2, 8, 5], [11, 2, 13, 5]]);
    });

test('text to its NUL ending just short of the end of its memory is read without reading past it',
    async()=>{
        const { r, invoke } = await setup();
        const end = r.memory.length;
        const ansi = end - 8 - 6;
        r.memory.set([...'ab cd\0'].map(c=>c.charCodeAt(0)), ansi);
        assert.equal(await invoke('DrawTextA', [0, ansi, -1, 0, CALCRECT, 0xffffffff]), 12);
        const wide = end - 8 - 12;
        r.memory.set(new Uint8Array(Uint16Array.from('ab cd\0', c=>c.charCodeAt(0)).buffer), wide);
        assert.equal(await invoke('DrawTextW', [0, wide, -1, 0, CALCRECT, 0xffffffff]), 12);
    });
