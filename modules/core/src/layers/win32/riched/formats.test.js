/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createControlProcedures } from '../user32/controls.js';
import { createRichEditControls, sizeAfter } from './richedit.js';
import { linksIn } from './links.js';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';

const WM_USER = 0x0400;
const [WM_SETTEXT, WM_CHAR, WM_SETFONT, WM_UNDO] = [0x000c, 0x0102, 0x0030, 0x0304];
const [EM_SETSEL, EM_GETMODIFY, EM_REPLACESEL, EM_CANUNDO] = [0x00b1, 0x00b8, 0x00c2, 0x00c6];
const [EM_GETCHARFORMAT, EM_SETCHARFORMAT] = [WM_USER + 58, WM_USER + 68];
const [EM_GETPARAFORMAT, EM_SETPARAFORMAT] = [WM_USER + 61, WM_USER + 71];
const [EM_AUTOURLDETECT, EM_SETFONTSIZE] = [WM_USER + 91, WM_USER + 223];
const [SCF_DEFAULT, SCF_SELECTION, SCF_WORD, SCF_ALL] = [0, 1, 2, 4];
const [BOLD, ITALIC, LINK, WEIGHT, FACE, SIZE] = [0x1, 0x2, 0x20, 0x400000, 0x20000000, 0x80000000];
const [CFM_ALL, CFM_ALL2] = [0xf800003f, 0xfeffffff];
const [PFM_STARTINDENT, PFM_ALIGNMENT, PFM_TABSTOPS, PFM_OFFSETINDENT] = [1, 8, 16, 0x80000000];
/** The structures' offsets, as richedit.h lays them out; the face is of either text. */
const CF = { mask: 4, effects: 8, height: 12, face: 26, weight: { 84: 60, 116: 92 } };
const PF = { mask: 4, start: 12, alignment: 24, tabs: 26, tab: 28 };
const [AT, TEXT] = [0x1000, 0x2000];

/** A rich edit over the edit itself. @param {4 | 8} pointerSize @param {number} [style] */
function richEdit(pointerSize, style = 0){
    const memory = new Uint8Array(0x10000);
    const guest = guestOver(memory, pointerSize);
    /** @type {string[]} */
    const said = [];
    const fonts = { 0: 'System', 0x70: 'Tahoma' };
    const host = /** @type {any} */ ({
        guest, invalidate: ()=>{}, send: ()=>0, sysColor: ()=>0, keyDown: ()=>false,
        defWindowProc: ()=>0, focus: ()=>0, clientSize: ()=>({ width: 300, height: 100 }),
        divergence: (/** @type {string} */ api)=>said.push(api),
        contextOn: ()=>({ hdc: 0, rect: { left: 0, top: 0, right: 300, bottom: 100 } }),
        endPaint: ()=>{},
        draw: { measure: ()=>({ width: 8, height: 16, ascent: 13 }), averageWidth: ()=>8,
            describeFont: (/** @type {0 | 0x70} */ font)=>({ faceName: fonts[font], em: 12,
                dpi: 96, weight: 400, italic: 0, underline: 0, strikeOut: 0, charSet: 0,
                pitchAndFamily: 0 }) },
    });
    const { toolkit } = createControlProcedures(host);
    const [{ procedure }] = createRichEditControls(host, toolkit);
    // ES_MULTILINE.
    const record = { hwnd: 0x40, title: '', style: style | 4, children: [] };
    /** @param {number} message @param {number} [wParam] @param {number} [lParam] */
    const send = (message, wParam = 0, lParam = 0)=>procedure(record,
        { hwnd: record.hwnd, message, wParam, lParam });
    /** @param {number} message @param {string} text @param {number} [wParam] */
    const sendText = (message, text, wParam = 0)=>{
        guest.setText(TEXT, text, false, 0x800);
        return send(message, wParam, TEXT);
    };
    /** @param {number} size @param {number} mask @param {number} [effects] */
    const blank = (size, mask, effects = 0)=>{
        memory.fill(0, AT, AT + 256);
        guest.set32(AT, size);
        guest.set32(AT + CF.mask, mask);
        guest.set32(AT + CF.effects, effects);
    };
    /** @param {number} where @param {number} mask @param {number} effects */
    const setEffects = (where, mask, effects)=>{
        blank(84, mask, effects);
        return send(EM_SETCHARFORMAT, where, AT);
    };
    /** What the characters from one to another have. @param {number} from @param {number} to */
    const effectsOf = (from, to)=>{
        send(EM_SETSEL, from, to);
        blank(84, 0);
        send(EM_GETCHARFORMAT, SCF_SELECTION, AT);
        return { mask: guest.u32(AT + CF.mask), effects: guest.u32(AT + CF.effects) };
    };
    /** @param {number} at */
    const linkAt = at=>(effectsOf(at, at + 1).effects & LINK) !== 0;
    return { guest, memory, record, send, sendText, blank, setEffects, effectsOf, linkAt, said };
}

testAtWidths('a font\'s name is as long as its field, in either text', pointerSize=>{
    // Thirty-one letters and the terminator.
    const name = 'Microsoft Sans Serif Condensed X';
    for (const [size, wide] of /** @type {[number, boolean][]} */ ([[60, false], [84, false],
        [92, true], [116, true]]))
    {
        const { guest, send } = richEdit(pointerSize);
        guest.set32(AT, size);
        guest.set32(AT + CF.mask, FACE);
        guest.setText(AT + CF.face, name.slice(0, 31), wide);
        assert.equal(send(EM_SETCHARFORMAT, SCF_ALL, AT), 1, `${size}`);
        guest.setText(AT + CF.face, '', wide);
        send(EM_GETCHARFORMAT, SCF_SELECTION, AT);
        assert.equal(guest.text(AT + CF.face, wide, 64), name.slice(0, 31), `${size}`);
    }
});

testAtWidths('each of the four CHARFORMATs is filled to its size and answered by its mask',
    width=>{
        const { guest, memory, send, blank } = richEdit(width);
        for (const [size, mask, wide] of /** @type {const} */ ([[60, CFM_ALL, false],
            [84, CFM_ALL2, false], [92, CFM_ALL, true], [116, CFM_ALL2, true]]))
        {
            memory.fill(0xcc, AT, AT + 256);
            guest.set32(AT, size);
            assert.equal(send(EM_GETCHARFORMAT, SCF_DEFAULT, AT) >>> 0, mask, `${size}`);
            assert.equal(guest.u32(AT + CF.mask), mask);
            assert.equal(guest.u32(AT + CF.height), 180, '12 pixels at 96 to the inch');
            assert.equal(guest.text(AT + CF.face, wide, 32), 'System');
            assert.equal(guest.u8(AT + size), 0xcc, 'nothing past its size');
            if (size === 84 || size === 116)
            {
                assert.equal(guest.u16(AT + CF.weight[size]), 400);
            }
        }
        blank(61, 0);
        assert.equal(send(EM_GETCHARFORMAT, SCF_DEFAULT, AT), 0, 'no structure is this size');
        assert.equal(guest.u32(AT + CF.mask), 0, 'and it is left alone');
        assert.equal(send(EM_SETCHARFORMAT, SCF_ALL, AT), 0);
    });

testAtWidths('a format set on a selection is that of its characters alone', width=>{
    const { sendText, setEffects, effectsOf, send, said } = richEdit(width);
    sendText(WM_SETTEXT, 'one two three');
    send(EM_SETSEL, 4, 7);
    assert.equal(setEffects(SCF_SELECTION, BOLD, BOLD), 1);
    assert.equal(send(EM_GETMODIFY), -1);
    assert.equal(effectsOf(0, 4).effects & BOLD, 0);
    assert.equal(effectsOf(4, 7).effects & BOLD, BOLD);
    assert.equal(effectsOf(7, 13).effects & BOLD, 0);
    const mixed = effectsOf(3, 5);
    assert.equal(mixed.mask & (BOLD | WEIGHT), 0, 'what they do not agree on is not in the mask');
    assert.equal(mixed.mask & ITALIC, ITALIC);
    assert.equal(mixed.effects & BOLD, BOLD, 'and the last one\'s is told');
    // Inserted before it, the run moves; typed after it, it grows.
    send(EM_SETSEL, 0, 0);
    sendText(EM_REPLACESEL, '>>');
    assert.equal(effectsOf(6, 9).effects & BOLD, BOLD);
    assert.equal(effectsOf(4, 6).effects & BOLD, 0);
    send(EM_SETSEL, 9, 9);
    send(WM_CHAR, 'x'.charCodeAt(0));
    assert.equal(effectsOf(9, 10).effects & BOLD, BOLD);
    // A word by the caret in it.
    send(EM_SETSEL, 12, 12);
    setEffects(SCF_SELECTION | SCF_WORD, ITALIC, ITALIC);
    assert.equal(effectsOf(11, 16).effects & ITALIC, ITALIC);
    assert.equal(effectsOf(10, 11).effects & ITALIC, 0);
    assert.ok(said.includes('EM_SETCHARFORMAT'), 'that it is not drawn is said');
});

testAtWidths('undo takes the formats back with the text, and a format alone', width=>{
    const { record, sendText, setEffects, effectsOf, send } = richEdit(width);
    sendText(WM_SETTEXT, 'one two');
    assert.equal(send(EM_CANUNDO), 0);
    send(EM_SETSEL, 0, 3);
    setEffects(SCF_SELECTION, BOLD, BOLD);
    assert.equal(send(EM_CANUNDO), 1);
    send(EM_SETSEL, 0, 5);
    sendText(EM_REPLACESEL, 'z', 1);
    assert.equal(record.title, 'zwo');
    send(WM_UNDO);
    assert.equal(record.title, 'one two');
    assert.equal(effectsOf(0, 3).effects & BOLD, BOLD);
    assert.equal(effectsOf(3, 7).effects & BOLD, 0);
    send(EM_SETSEL, 0, 7);
    setEffects(SCF_SELECTION, ITALIC, ITALIC);
    send(WM_UNDO);
    assert.equal(effectsOf(0, 7).effects & ITALIC, 0);
    assert.equal(effectsOf(0, 3).effects & BOLD, BOLD);
});

testAtWidths('a format set on no text waits for the typing, until the caret moves', width=>{
    const { sendText, setEffects, effectsOf, send } = richEdit(width);
    for (const moved of [false, true])
    {
        sendText(WM_SETTEXT, 'wine');
        send(EM_SETSEL, 2, 2);
        setEffects(SCF_SELECTION, BOLD, BOLD);
        setEffects(SCF_SELECTION, ITALIC, ITALIC);
        assert.equal(send(EM_GETMODIFY), 0);
        send(EM_SETSEL, moved ? 3 : 2, moved ? 3 : 2);
        send(EM_SETSEL, 2, 2);
        sendText(EM_REPLACESEL, 'new');
        assert.equal(effectsOf(2, 5).effects & (BOLD | ITALIC), moved ? 0 : BOLD | ITALIC);
        assert.equal(effectsOf(5, 7).effects & (BOLD | ITALIC), 0);
    }
});

testAtWidths('the control\'s own format is its font\'s, and that of the text given no other',
    width=>{
        const { guest, sendText, setEffects, send, blank } = richEdit(width);
        const face = (/** @type {number} */ where)=>{
            blank(84, 0);
            send(EM_GETCHARFORMAT, where, AT);
            return guest.text(AT + CF.face, false, 32);
        };
        sendText(WM_SETTEXT, 'text');
        send(EM_SETSEL, 0, 2);
        setEffects(SCF_SELECTION, BOLD, BOLD);
        send(WM_SETFONT, 0x70);
        assert.equal(face(SCF_DEFAULT), 'Tahoma');
        assert.equal(face(SCF_SELECTION), 'System', 'a run of its own keeps its face');
        send(EM_SETSEL, 2, 4);
        assert.equal(face(SCF_SELECTION), 'Tahoma');
        blank(84, FACE);
        guest.setText(AT + CF.face, 'Arial', false, 32);
        assert.equal(send(EM_SETCHARFORMAT, SCF_DEFAULT, AT), 1);
        assert.equal(face(SCF_SELECTION), 'Arial');
        assert.equal(send(EM_GETMODIFY), -1, 'as the bold left it');
    });

testAtWidths('EM_SETPARAFORMAT is for whole paragraphs, and a clean control has its style\'s',
    width=>{
        const { guest, record, sendText, send, blank } = richEdit(width, 1);
        /** @param {number} at @param {number} [to] */
        const paragraph = (at, to = at)=>{
            send(EM_SETSEL, at, to);
            blank(188, 0xffffffff);
            const mask = send(EM_GETPARAFORMAT, 0, AT) >>> 0;
            return { mask, alignment: guest.u16(AT + PF.alignment),
                start: guest.i32(AT + PF.start), tabs: guest.i16(AT + PF.tabs),
                tab: guest.i32(AT + PF.tab) };
        };
        sendText(WM_SETTEXT, 'one\r\ntwo\r\nthree');
        assert.equal(paragraph(0).alignment, 3, 'ES_CENTER');
        send(EM_SETSEL, 6, 7);
        blank(188, PFM_ALIGNMENT | PFM_STARTINDENT | PFM_TABSTOPS);
        guest.set16(AT + PF.alignment, 2);
        guest.set32(AT + PF.start, 300);
        guest.set16(AT + PF.tabs, 40);
        guest.set32(AT + PF.tab, 720);
        assert.equal(send(EM_SETPARAFORMAT, 0, AT), 1);
        assert.equal(send(EM_GETMODIFY), 0);
        assert.equal(paragraph(3).alignment, 3);
        assert.deepEqual(paragraph(8), { ...paragraph(5), alignment: 2, start: 300, tabs: 32,
            tab: 720 });
        assert.equal(paragraph(10).alignment, 3);
        const both = paragraph(0, 6);
        assert.equal(both.mask & PFM_ALIGNMENT, 0);
        assert.equal(both.alignment, 3, 'the first paragraph\'s');
        send(EM_SETSEL, 6, 6);
        blank(156, PFM_OFFSETINDENT);
        guest.set32(AT + PF.start, -100);
        send(EM_SETPARAFORMAT, 0, AT);
        assert.equal(paragraph(6).start, 200, 'an indent moved, not set');
        send(EM_SETSEL, 0, -1);
        blank(188, PFM_ALIGNMENT);
        guest.set16(AT + PF.alignment, 2);
        send(EM_SETPARAFORMAT, 0, AT);
        assert.equal(paragraph(10).alignment, 2);
        send(EM_SETSEL, 0, -1);
        sendText(EM_REPLACESEL, '');
        assert.equal(record.title, '');
        assert.equal(paragraph(0).alignment, 3);
    });

testAtWidths('EM_AUTOURLDETECT makes links of the text as it changes', width=>{
    const { sendText, send, linkAt, record } = richEdit(width);
    sendText(WM_SETTEXT, 'www.a.org');
    assert.equal(linkAt(0), false);
    assert.equal(send(EM_AUTOURLDETECT, 1), 0);
    assert.equal(send(EM_AUTOURLDETECT, 8) >>> 0, 0x80070057);
    assert.equal(linkAt(0), false, 'only a text changed after it is looked at');
    sendText(WM_SETTEXT, 'see (http://a.org/b).');
    assert.deepEqual([4, 5, 18, 19, 20].map(linkAt), [false, true, true, false, false]);
    // Broken by a space typed in it, and whole again once that is gone.
    send(EM_SETSEL, 7, 7);
    send(WM_CHAR, ' '.charCodeAt(0));
    assert.deepEqual([5, 6, 8, 12].map(linkAt), [false, false, false, false]);
    send(EM_SETSEL, 7, 8);
    sendText(EM_REPLACESEL, '');
    assert.equal(record.title, 'see (http://a.org/b).');
    assert.deepEqual([4, 5, 18, 19].map(linkAt), [false, true, true, false]);
});

test('a link starts at a word or a mark, and ends before the marks that end it', ()=>{
    const found = (/** @type {string} */ text)=>linksIn(text, 0, text.length)
        .map(({ from, to })=>text.slice(from, to));
    assert.deepEqual(found('at www.a.org, or MAILTO:me@b.c!'), ['www.a.org', 'MAILTO:me@b.c']);
    assert.deepEqual(found('http://a.org/x?y=(z)-w.'), ['http://a.org/x?y=(z)-w']);
    assert.deepEqual(found('/www.a.org a_news:b http: www. xwww.a'), []);
    assert.deepEqual(found('---ftp://1.2--- "telnet:x"'), ['ftp://1.2', 'telnet:x']);
});

testAtWidths('EM_SETFONTSIZE grows each size there is to the next of its steps', width=>{
    const { guest, sendText, send, blank } = richEdit(width);
    const [CFM_SIZE, twips] = [SIZE, 20];
    sendText(WM_SETTEXT, 'abcd');
    send(EM_SETSEL, 0, 2);
    blank(60, CFM_SIZE);
    guest.set32(AT + CF.height, 28 * twips);
    send(EM_SETCHARFORMAT, SCF_SELECTION, AT);
    send(EM_SETSEL, 0, 4);
    assert.equal(send(EM_SETFONTSIZE, 1), 1);
    const sizes = [0, 2].map(at=>{
        send(EM_SETSEL, at, at + 1);
        send(EM_GETCHARFORMAT, SCF_SELECTION, AT);
        return guest.u32(AT + CF.height) / twips;
    });
    assert.deepEqual(sizes, [36, 10]);
    for (const [size, points, expected] of [[12, 1, 14], [16, 3, 20], [36, 1, 48], [72, 1, 80],
        [100, 25, 130], [120, -35, 80], [72, -42, 28], [28, -16, 12], [1, -111, 1],
        [1, 10086, 1638], [8.5, 0, 8.5]])
    {
        assert.equal(sizeAfter(size, points), expected, `${size} and ${points}`);
    }
});
