/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Every pair of gdi32, its A against its W (`common/text.fixture.js`). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testHold } from '../../cache/testing.fixture.js';
import { bothWidths, gatePairs, sideOf } from '../common/text.fixture.js';
import { createGdiFunctions } from './functions.js';
import { GCP_RESULTS, LOGFONT, TEXTMETRIC, logFontBytes } from './structs.js';

const HWND = 0x10010;
const FACE = 'Courier New';
const LF_FULLFACESIZE = 64;

/**
 * gdi32 at one width, with a display that keeps what is drawn on it.
 *
 * @param {{ wide: boolean, base?: number, pointerSize?: 4 | 8 }} at
 */
const side = at=>sideOf({ ...at, make: guest=>{
    let heap = 0x60000;
    let handle = 4;
    /** @type {Map<number, any>} */
    const handles = new Map();
    /** @type {any[]} */
    const seen = [];
    /** @type {number[]} */
    const errors = [];
    const drawing = new Proxy({}, { get: (_all, name)=>(/** @type {any[]} */ ...args)=>{
        if (name === 'extTextOutA')
        {
            seen.push(args.slice(1));
        }
        return true;
    } });
    const fns = /** @type {Record<string, any>} */ (createGdiFunctions(/** @type {any} */ ({
        hold: testHold,
        guest,
        handles: {
            open: (/** @type {string} */ type, /** @type {any} */ object)=>{
                handles.set(handle += 4, { type, object });
                return handle;
            },
            close: (/** @type {number} */ one)=>handles.delete(one),
        },
        surfaces: {
            allocate: (/** @type {number} */ size)=>{
                const lent = heap;
                heap += (size + 0xfff) & ~0xfff;
                return lent;
            },
            free: ()=>{},
        },
        // As wide as its code, so that two letters are told apart by their widths.
        graphics: { createDrawing: ()=>drawing, surfaceFor: ()=>({ width: 640, height: 480 }),
            textWidth: (/** @type {any} */ _font, /** @type {string} */ text)=>
                Array.from({ length: text.length }, (_, i)=>text.charCodeAt(i) % 97 + 1)
                    .reduce((sum, one)=>sum + one, 0) },
        withHeldFile: async(/** @type {string} */ path)=>{
            seen.push(path);
            return null;
        },
        fullPath: (/** @type {string} */ path)=>path,
        call: async(/** @type {number} */ _entry, /** @type {number[]} */ [font, metric, type])=>{
            const text = at.wide ? guest.W : guest.A;
            const size = LOGFONT.sizeOf(4, text.unit);
            seen.push([text.read(font + LOGFONT.at(4, text.unit).lfFaceName, 32),
                text.read(font + size, LF_FULLFACESIZE),
                text.read(font + size + LF_FULLFACESIZE * text.unit, 32), type,
                guest.i32(metric)]);
            return 1;
        },
        setLastError: (/** @type {number} */ code)=>errors.push(code),
    })).table);
    return { fns, seen, errors, hdc: fns.GetDC.handler([HWND]) };
} });

/** @typedef {ReturnType<typeof side>} Side */

/** A LOGFONT of this width in memory. @param {Side} s @param {string} faceName */
const logFontAt = (s, faceName)=>{
    const at = s.buffer(128);
    s.guest.setBytes(at, logFontBytes({ height: -12, width: 0, escapement: 0, orientation: 0,
        weight: 700, italic: 1, underline: 0, strikeOut: 0, charSet: 1, outPrecision: 0,
        clipPrecision: 0, quality: 0, pitchAndFamily: 0, faceName }, s.text));
    return at;
};
/** What a font's LOGFONT reads back as. @param {Side} s @param {number} font */
const described = (s, font)=>{
    const { SIZE, lfFaceName, lfHeight, lfWeight } = LOGFONT.at(4, s.text.unit);
    const at = s.buffer(128);
    assert.equal(s.call('GetObject', font, 0, 0), SIZE);
    assert.equal(s.call('GetObject', font, SIZE, at), SIZE);
    assert.equal(s.guest.u8(at + SIZE), 0xcd, 'nothing past the structure');
    return [s.text.read(at + lfFaceName, 32), s.guest.i32(at + lfHeight),
        s.guest.i32(at + lfWeight)];
};
/** A face as its field keeps it: 31 units, whole characters. @param {Side} s @param {string} text */
const asFace = (s, text)=>s.text.decode(s.text.encode(text).subarray(0,
    s.text.fit(text, 31) * s.text.unit));

/** @param {string} base */
const fontNamed = base=>(/** @type {Side} */ s, /** @type {string} */ text)=>{
    const font = s.call(base, logFontAt(s, text));
    const [face, ...rest] = described(s, font);
    assert.equal(face, asFace(s, text));
    return [rest, s.call(base, 0)];
};

/** @param {string} base @param {(s: Side) => number[]} args */
const enumerated = (base, args)=>async(/** @type {Side} */ s)=>{
    const answer = await s.call(base, ...args(s));
    assert.deepEqual(s.seen.map(one=>one.slice(0, 3)), [[FACE, FACE, 'Regular']]);
    return [answer, s.seen];
};

/** A text read by count, drawn whole. @param {Side} s @param {string} text @param {number} [dx] */
const drawnText = (s, text, dx = 0)=>{
    assert.equal(s.call('ExtTextOut', s.hdc, 5, 6, 0, 0, s.put(`${text}more`),
        s.text.length(text), dx), 1);
    const [x, y, options, rect, drawn, advances] = s.seen.at(-1);
    assert.equal(drawn, s.kept(text));
    return [x, y, options, rect, advances];
};

/** An extent call's SIZE. @param {string} base */
const extent = base=>(/** @type {Side} */ s, /** @type {string} */ raw)=>{
    const text = pageText(s, raw);
    const at = s.dwords([0, 0]);
    assert.equal(s.call(base, s.hdc, s.put(`${text}more`), s.text.length(text), at), 1);
    return [s.guest.i32(at), s.guest.i32(at + 4)];
};
/** A text both widths hold. @param {Side} s @param {string} text */
const pageText = (s, text)=>s.guest.A.decode(s.guest.A.encode(text));

/** @param {string} base @param {number} dwords  a record's */
const widths = (base, dwords)=>(/** @type {Side} */ s, /** @type {string} */ text)=>
    Array.from(pageText(s, text), one=>{
        const [code, second] = s.guest.A.encode(one);
        if (second !== undefined)
        {
            return null;
        }
        const at = s.dwords(new Array(dwords + 1).fill(0x5a5a5a5a));
        const asked = s.wide ? one.charCodeAt(0) : code;
        assert.equal(s.call(base, s.hdc, asked, asked, at), 1);
        assert.equal(s.guest.u32(at + dwords * 4), 0x5a5a5a5a);
        return Array.from({ length: dwords }, (_, i)=>s.guest.u32(at + i * 4));
    });

/** @param {string} base @param {number[]} [rest] */
const byFile = (base, rest = [])=>async(/** @type {Side} */ s, /** @type {string} */ text)=>{
    const answer = await s.call(base, s.put(`C:\\f${text}`), ...rest);
    assert.deepEqual(s.seen, base.startsWith('Add') ? [s.kept(`C:\\f${text}`)] : []);
    return answer;
};
/** A metafile on disk is not written. @param {string} base @param {(file: number) => number[]} args */
const refusedFile = (base, args)=>(/** @type {Side} */ s, /** @type {string} */ text)=>[
    s.call(base, ...args(s.put(text))), s.errors];
/** @param {string} base */
const context = base=>(/** @type {Side} */ s, /** @type {string} */ text)=>[
    s.call(base, s.put('DISPLAY'), 0, 0, 0) !== 0,
    s.call(base, 0, s.put('\\\\.\\DISPLAY1'), 0, 0) !== 0,
    s.call(base, s.put(`n${text}`), 0, 0, 0)];

/** @type {Record<string, (s: Side, text: string) => any>} */
const CASES = {
    TextOut: (s, text)=>{
        assert.equal(s.call('TextOut', s.hdc, 1, 2, s.put(`${text}more`), s.text.length(text)), 1);
        assert.equal(s.seen[0][4], s.kept(text));
        return s.seen[0].slice(0, 4);
    },
    ExtTextOut: (s, raw)=>{
        const text = pageText(s, raw);
        // Two units of one character have an advance each, and the character both.
        const dx = s.dwords(Array.from(text, one=>(s.text.length(one) === 2 ? [3, 4] : [7]))
            .flat().concat(0));
        assert.deepEqual(drawnText(s, text, dx)[4] ?? [], Array.from(text, ()=>7));
        return drawnText(s, text);
    },
    CreateFont: (s, text)=>described(s, s.call('CreateFont', -12, 0, 0, 0, 700, 1, 0, 0, 1, 0, 0,
        0, 0, s.put(text))).map((one, i)=>(i === 0 ? one === asFace(s, text) : one)),
    CreateFontIndirect: fontNamed('CreateFontIndirect'),
    CreateFontIndirectEx: fontNamed('CreateFontIndirectEx'),
    GetObject: (s, text)=>described(s, s.call('CreateFontIndirect', logFontAt(s, text))).slice(1),
    EnumFontFamiliesEx: enumerated('EnumFontFamiliesEx', s=>[s.hdc, logFontAt(s, FACE), 1, 0, 0]),
    EnumFontFamilies: enumerated('EnumFontFamilies', s=>[s.hdc, s.put(FACE), 1, 0]),
    EnumFonts: enumerated('EnumFonts', s=>[s.hdc, s.put(FACE), 1, 0]),

    AddFontResource: byFile('AddFontResource'),
    AddFontResourceEx: byFile('AddFontResourceEx', [0x10, 0]),
    RemoveFontResource: byFile('RemoveFontResource'),
    RemoveFontResourceEx: byFile('RemoveFontResourceEx', [0x10, 0]),

    GetICMProfile: s=>{
        const size = s.dwords([0]);
        assert.equal(s.call('GetICMProfile', s.hdc, size, 0), 0);
        const needed = s.guest.u32(size);
        const at = s.buffer(needed);
        const answer = s.call('GetICMProfile', s.hdc, size, at);
        assert.equal(s.holds(at, s.text.read(at), needed), needed - 1);
        return [needed, answer, s.text.read(at), s.errors];
    },
    EnumICMProfiles: s=>s.call('EnumICMProfiles', s.hdc, 0, 0),
    SetICMProfile: (s, text)=>s.call('SetICMProfile', s.hdc, s.put(text)),

    GetTextMetrics: s=>{
        const layout = TEXTMETRIC.at(4, s.text.unit);
        const at = s.buffer(80);
        const answer = s.call('GetTextMetrics', s.hdc, at);
        assert.equal(s.guest.u8(at + layout.SIZE), 0xcd);
        return [answer, ...['tmHeight', 'tmAveCharWidth', 'tmWeight'].map(name=>
            s.guest.i32(at + layout[name])), ...['tmItalic', 'tmPitchAndFamily', 'tmCharSet']
            .map(name=>s.guest.u8(at + layout[name]))];
    },
    // The W form counts the terminator of what it wrote, and only then: its declared difference.
    GetTextFace: s=>{
        const text = FACE;
        s.fns.SelectObject.handler([s.hdc, s.call('CreateFontIndirect', logFontAt(s, text))]);
        assert.equal(s.call('GetTextFace', s.hdc, 0, 0), s.text.length(text) + 1);
        for (const room of [0, 1, 2, s.text.length(text), s.text.length(text) + 1, 40])
        {
            const at = s.buffer(room);
            const units = s.call('GetTextFace', s.hdc, room, at);
            assert.equal(units, s.holds(at, text, room) + (s.wide && room > 0 ? 1 : 0));
        }
        return s.call('GetTextFace', 0, 40, s.buffer(40));
    },
    GetTextExtentPoint32: extent('GetTextExtentPoint32'),
    GetTextExtentPoint: extent('GetTextExtentPoint'),
    GetTextExtentExPoint: (s, raw)=>{
        const text = pageText(s, raw);
        const count = s.text.length(text);
        const [fit, dx, size] = [s.dwords([0]), s.dwords(new Array(count + 1).fill(0)),
            s.dwords([0, 0])];
        assert.equal(s.call('GetTextExtentExPoint', s.hdc, s.put(text), count, 1e6, fit, dx,
            size), 1);
        assert.equal(s.guest.u32(fit), count);
        let unit = 0;
        const extents = Array.from(text, one=>s.guest.i32(dx + ((unit += s.text.length(one)) - 1)
            * 4));
        return [extents, s.guest.i32(size), s.guest.i32(size + 4)];
    },
    GetCharWidth32: widths('GetCharWidth32', 1),
    GetCharWidth: widths('GetCharWidth', 1),
    GetCharWidthFloat: widths('GetCharWidthFloat', 1),
    GetCharABCWidths: widths('GetCharABCWidths', 3),
    GetCharABCWidthsFloat: widths('GetCharABCWidthsFloat', 3),
    GetGlyphIndices: (s, raw)=>{
        const text = pageText(s, raw);
        const at = s.buffer(200);
        const count = s.call('GetGlyphIndices', s.hdc, s.put(text), s.text.length(text), at, 1);
        return Array.from({ length: count }, (_, i)=>s.guest.u16(at + i * 2));
    },
    GetGlyphOutline: (s, raw)=>Array.from(pageText(s, raw), one=>{
        const [low, high] = s.text.encode(one);
        const at = s.dwords(new Array(6).fill(0));
        const answer = s.call('GetGlyphOutline', s.hdc, s.wide ? one.charCodeAt(0)
            : low | (high ?? 0) << 8, 0, at, 0, 0, at);
        return [answer, s.guest.u32(at)];
    }),
    GetCharacterPlacement: (s, raw)=>{
        const text = pageText(s, raw);
        const count = s.text.length(text);
        const out = s.buffer(count + 1);
        const results = s.record(GCP_RESULTS.at(s.guest.pointerSize),
            { lStructSize: GCP_RESULTS.sizeOf(s.guest.pointerSize), lpOutString: out,
                nGlyphs: count });
        const answer = s.call('GetCharacterPlacement', s.hdc, s.put(text), count, 0, results, 0);
        assert.equal(s.text.counted(out, count), text);
        return answer;
    },
    GetOutlineTextMetrics: s=>s.call('GetOutlineTextMetrics', s.hdc, 0, 0),

    CreateMetaFile: refusedFile('CreateMetaFile', file=>[file]),
    CopyMetaFile: refusedFile('CopyMetaFile', file=>[0, file]),
    CopyEnhMetaFile: refusedFile('CopyEnhMetaFile', file=>[0, file]),
    // The description is read back in UTF-16 whichever width it came in.
    CreateEnhMetaFile: (s, raw)=>{
        const text = pageText(s, raw) || 'n';
        const at = s.buffer(200);
        const name = s.text.length(text);
        s.text.write(at, text);
        s.text.write(at + (name + 1) * s.text.unit, 'picture\0');
        const recording = s.call('CreateEnhMetaFile', 0, 0, 0, at);
        const file = s.fns.CloseEnhMetaFile.handler([recording]);
        const size = s.fns.GetEnhMetaFileBits.handler([file, 0, 0]);
        const bits = s.buffer(size);
        s.fns.GetEnhMetaFileBits.handler([file, size, bits]);
        const [count, offset] = [s.guest.u32(bits + 60), s.guest.u32(bits + 64)];
        assert.equal(s.guest.W.counted(bits + offset, count), `${text}\0picture\0\0`);
        return size;
    },
    StartDoc: s=>s.call('StartDoc', s.hdc, 0),
    CreateDC: context('CreateDC'),
    CreateIC: context('CreateIC'),
    ResetDC: s=>s.call('ResetDC', s.hdc, 0) === s.hdc,
};

gatePairs(side, CASES, 39);

test('a picture records the text of either width as it draws it', ()=>bothWidths(side,
    (s, raw)=>{
        const text = pageText(s, raw);
        const recording = s.call('CreateEnhMetaFile', 0, 0, 0, 0);
        s.call('TextOut', recording, 3, 4, s.put(text), s.text.length(text));
        const file = s.fns.CloseEnhMetaFile.handler([recording]);
        s.seen.length = 0;
        s.fns.PlayEnhMetaFile.handler([s.hdc, file, s.dwords([0, 0, 100, 100])]);
        assert.deepEqual(s.seen.map(one=>one[4]).join(''), text);
        return s.seen.length;
    }));
