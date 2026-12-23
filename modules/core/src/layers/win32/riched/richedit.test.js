/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RICHEDIT_CLASSES, createRichEditControls, rtfToText } from './richedit.js';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';

const WM_USER = 0x0400;
const EM_EXGETSEL = WM_USER + 52;
const EM_EXSETSEL = WM_USER + 55;
const EM_SETBKGNDCOLOR = WM_USER + 67;
const EM_STREAMIN = WM_USER + 73;
const EM_GETTEXTRANGE = WM_USER + 75;
const SF_TEXT = 1;
const SF_RTF = 2;
const SFF_SELECTION = 0x8000;

/** EDITSTREAM's and TEXTRANGE's offsets, packed by 4: a 64-bit pointer is not aligned by 8. */
const EDITSTREAM = { 4: { error: 4, callback: 8 }, 8: { error: 8, callback: 12 } };
const TEXTRANGE_TEXT = 8;

/** @param {string} text */
const latin1 = text=>Uint8Array.from([...text].map(character=>character.charCodeAt(0)));

test('RTF lookahead stays in the input and decodes escaped and literal ANSI bytes alike', ()=>{
    const data = latin1("{\\rtf1 \\'80\x80\\par last\\");
    assert.equal(rtfToText({ length: data.length, read: index=>{
        assert.ok(index >= 0 && index < data.length);
        return data[index];
    } }), '€€\r\nlast');
});

test('an RTF document is read as its text, its tables and properties read past', ()=>{
    const rtf = latin1('{\\rtf1\\ansi\\ansicpg1252\\deff0'
        + '{\\fonttbl{\\f0\\fswiss\\fcharset0 Arial;}}'
        + '{\\colortbl ;\\red0\\green0\\blue255;}\r\n{\\*\\generator Msftedit 5.41;}'
        + '\\viewkind4\\uc1\\pard\\b\\f0\\fs20 STEAM\\b0  SUBSCRIBER AGREEMENT\\par\r\n'
        + '\\par\r\ncaf\\\'e9 \\u8212?dash \\{brace\\}\\tab x\\line y'
        + '{\\pict\\wmetafile8 0102030405}\\~z}');
    assert.equal(rtfToText(rtf),
        'STEAM SUBSCRIBER AGREEMENT\r\n\r\ncaf\u00e9 \u2014dash {brace}\tx\r\ny\u00a0z');
});

test('a \\u is followed by as many characters for an older reader as \\uc says', ()=>{
    assert.equal(rtfToText(latin1('{\\rtf1\\uc2 a\\u1060\\\'d4\\\'d5b{\\uc0 \\u1061c}\\u1062??d}')),
        'a\u0424b\u0425c\u0426d');
    assert.equal(rtfToText(latin1('{\\rtf1 x\\u-3913?y}')), 'x\uf0b7y',
        'a negative number is the character it is short for');
});

/**
 * A rich edit over a guest memory of its own, its procedure the edit's for
 * everything it does not answer itself, and a program's stream callback that
 * hands over `source` a few bytes at a time.
 *
 * @param {Uint8Array} source @param {number} [step] @param {4 | 8} [pointerSize]
 */
function richEdit(source, step = 7, pointerSize = 4){
    const memory = new Uint8Array(0x10000);
    let heap = 0x8000;
    let offered = 0;
    /** @type {number[]} */
    const allocated = [];
    /** @type {number[]} */
    const released = [];
    /** @type {any[]} */
    const toEdit = [];
    /** @type {number[][]} */
    const sent = [];
    /** @type {WeakMap<object, any>} */
    const states = new WeakMap();
    const view = new DataView(memory.buffer);
    const CALLBACK = 0x401000;
    // The stream's bytes are read where the callback put them, never taken out.
    const guest = Object.assign(guestOver(memory, pointerSize), {
        snapshot: ()=>assert.fail('the stream taken out to the host'),
    });
    const host = /** @type {any} */ ({
        guest,
        allocate: (/** @type {number} */ bytes)=>{
            const at = heap;
            heap += bytes;
            allocated.push(at);
            return at;
        },
        release: (/** @type {number} */ at)=>released.push(at),
        call: (/** @type {number} */ entry, /** @type {number[]} */ [cookie, buffer, room, count])=>{
            assert.equal(entry, CALLBACK);
            assert.equal(cookie, 0x1234, 'the program\'s own cookie');
            const chunk = source.subarray(offered, offered + Math.min(room, step));
            memory.set(chunk, buffer);
            view.setUint32(count, chunk.length, true);
            offered += chunk.length;
            return Promise.resolve(0);
        },
        invalidate: ()=>{},
        /** @param {number[]} args */
        send: (...args)=>{
            sent.push(args.slice(0, 4));
            return 0;
        },
        sysColor: (/** @type {number} */ index)=>(index === 5 ? 0xffffff : 0),
    });
    const toolkit = {
        stateOf: (/** @type {object} */ record)=>{
            if (!states.has(record))
            {
                states.set(record, {});
            }
            return states.get(record);
        },
        editProc: (/** @type {any} */ record, /** @type {any} */ message)=>{
            toEdit.push(message);
            if (message.message === 0x00b1)
            {
                toolkit.stateOf(record).selStart = message.wParam;
                toolkit.stateOf(record).selEnd = message.lParam;
            }
            return 0;
        },
    };
    const definitions = createRichEditControls(host, toolkit);
    const record = { hwnd: 0x40, title: '' };
    const STREAM = 0x100;
    guest.setPtr(STREAM, 0x1234);
    guest.setPtr(STREAM + EDITSTREAM[pointerSize].callback, CALLBACK);
    /** @param {number} message @param {number} wParam @param {number} lParam */
    const send = (message, wParam, lParam, className = 'RichEdit')=>definitions
        .find(each=>each.name === className)?.procedure(record,
            { hwnd: record.hwnd, message, wParam, lParam });
    return { definitions, record, send, memory, view, STREAM, allocated, released, toEdit, toolkit,
        sent };
}

testAtWidths('EM_STREAMIN reads the stream through its callback, RTF as its text', async width=>{
    const rtf = latin1('{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}Read me.\\par Then agree.}');
    const { definitions, record, send, view, STREAM, allocated, released } = richEdit(rtf, 7,
        width);
    assert.deepEqual(definitions.map(each=>each.name), RICHEDIT_CLASSES);
    assert.equal(await send(EM_STREAMIN, SF_RTF, STREAM), 'Read me.\r\nThen agree.'.length);
    assert.equal(record.title, 'Read me.\r\nThen agree.');
    assert.equal(view.getUint32(STREAM + EDITSTREAM[width].error, true), 0, 'no error');
    assert.deepEqual([...released].sort(), [...allocated].sort(),
        'every block it lent the callback is given back');

    const RANGE = 0x200;
    const TEXT = 0x300;
    view.setUint32(RANGE, 2, true);
    view.setUint32(RANGE + 4, 7, true);
    view.setUint32(RANGE + TEXTRANGE_TEXT, TEXT, true);
    assert.equal(send(EM_GETTEXTRANGE, 0, RANGE), 5);
    assert.equal(new TextDecoder().decode(new Uint8Array(view.buffer, TEXT, 6)), 'ad me\0');
    assert.equal(send(EM_GETTEXTRANGE, 0, RANGE, 'RichEdit20W'), 5);
    assert.equal(new TextDecoder('utf-16le').decode(new Uint8Array(view.buffer, TEXT, 12)),
        'ad me\0', 'a Unicode class answers in UTF-16');
});

test('EM_STREAMIN with SFF_SELECTION puts plain text where the selection is', async()=>{
    const { record, send, view, STREAM } = richEdit(latin1('NEW'), 2);
    record.title = 'old text';
    const RANGE = 0x200;
    view.setUint32(RANGE, 4, true);
    view.setUint32(RANGE + 4, 8, true);
    assert.equal(await send(EM_EXSETSEL, 0, RANGE), 8);
    assert.equal(await send(EM_STREAMIN, SF_TEXT | SFF_SELECTION, STREAM), 3);
    assert.equal(record.title, 'old NEW');
    send(EM_EXGETSEL, 0, RANGE);
    assert.deepEqual([view.getUint32(RANGE, true), view.getUint32(RANGE + 4, true)], [7, 7]);
});

test('a rich edit paints in its own background, which EM_SETBKGNDCOLOR sets', ()=>{
    const { record, send, toolkit, toEdit } = richEdit(new Uint8Array(0));
    send(0x000f, 0, 0);
    assert.equal(toEdit.at(-1).message, 0x000f, 'painted by the edit');
    assert.equal(toolkit.stateOf(record).richBackground, 0xffffff, 'in the window colour');
    assert.equal(send(EM_SETBKGNDCOLOR, 0, 0x00336699), 0xffffff);
    assert.equal(toolkit.stateOf(record).richBackground, 0x00336699);
    assert.equal(send(EM_SETBKGNDCOLOR, 1, 0), 0x00336699);
    assert.equal(toolkit.stateOf(record).richBackground, 0xffffff, 'and the system\'s again');
});

test('with ENM_UPDATE the parent hears EN_UPDATE before each paint, and not without', ()=>{
    // An installer's licence page asks for ENM_UPDATE and reads the box's
    // scroll bar on EN_UPDATE; never told, it kept "I accept" disabled.
    const { record, send, toEdit, sent: told } = richEdit(new Uint8Array(0));
    Object.assign(record, { parent: 0x20, id: 0x5dc });
    send(0x000f, 0, 0);
    assert.equal(told.length, 0, 'no mask, nothing said');
    assert.equal(send(0x0400 + 69, 0, 2), 0, 'EM_SETEVENTMASK answers the old mask');
    send(0x000f, 0, 0);
    assert.deepEqual(told, [[0x20, 0x0111, (0x0400 << 16 | 0x5dc) >>> 0, 0x40]]);
    assert.equal(toEdit.at(-1).message, 0x000f, 'and then painted');
});

test('EM_SETTEXTEX puts a licence in, UTF-16 or ANSI, RTF read as its text', ()=>{
    // An installer hands its licence over this way; unanswered, the box
    // stayed empty and its "I accept" page had nothing to accept.
    const { record, send, memory, view } = richEdit(new Uint8Array(0));
    const SET = 0x200;
    const TEXT = 0x300;
    const rtf = '{\\rtf1\\ansi TOMB RAIDER\\par LICENCE}';
    Array.from(rtf).forEach((ch, at)=>view.setUint16(TEXT + at * 2, ch.charCodeAt(0), true));
    view.setUint16(TEXT + rtf.length * 2, 0, true);
    view.setUint32(SET, 0, true);
    view.setUint32(SET + 4, 1200, true);
    assert.equal(send(0x0400 + 97, SET, TEXT), 1);
    assert.equal(record.title, 'TOMB RAIDER\r\nLICENCE');

    memory.set([0x21, 0], TEXT);
    view.setUint32(SET, 2, true);
    view.setUint32(SET + 4, 0, true);
    send(0x00b1, 0, 0);
    assert.equal(send(0x0400 + 97, SET, TEXT), 1);
    assert.equal(record.title, '!TOMB RAIDER\r\nLICENCE', 'ST_SELECTION: at the caret');
});
