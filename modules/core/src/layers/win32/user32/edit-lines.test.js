/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditLines } from './edit-lines.js';

/** @param {EditLines} lines */
const said = lines=>lines.starts.map((start, index)=>[start, lines.textOf(index)]);

test('lines end at each kind of break, at the last space that fits, and inside a long word', ()=>{
    const width = ()=>1;
    assert.deepEqual(said(new EditLines().layOut('', 5, width)), [[0, '']]);
    assert.deepEqual(said(new EditLines().layOut('a\r\nb\rc\n', 0, null)),
        [[0, 'a'], [3, 'b'], [5, 'c'], [7, '']]);
    assert.deepEqual(said(new EditLines().layOut('ab cd efghijk', 5, width)),
        [[0, 'ab cd '], [6, 'efghi'], [11, 'jk']]);
    const lines = new EditLines().layOut('ab\r\ncd', 0, null);
    assert.deepEqual([0, 2, 3, 4, 9].map(at=>lines.lineAt(at)), [0, 0, 0, 1, 1]);
});

test('lines kept through any edits are those the text alone has', ()=>{
    let seed = 7;
    const next = (/** @type {number} */ below)=>{
        seed = Math.imul(seed, 1664525) + 1013904223 | 0;
        return (seed >>> 8) % below;
    };
    const width = (/** @type {string} */ one)=>one.charCodeAt(0) % 3 + 1;
    const alphabet = 'ab  cdefg\r\n\r\nh';
    const piece = ()=>Array.from({ length: next(12) },
        ()=>alphabet[next(alphabet.length)]).join('');
    const kept = new EditLines();
    let text = '';
    let room = 9;
    for (let i = 0; i < 4000; i++)
    {
        const at = next(4) === 0 ? next(text.length + 1) : text.length;
        text = next(200) === 0 ? '' : next(2) === 0 ? kept.append(text, piece())
            : text.slice(0, at) + piece() + text.slice(at + next(3));
        room = next(100) === 0 ? next(12) : room;
        kept.layOut(text, room, width);
        const fresh = new EditLines().layOut(text, room, width);
        assert.deepEqual(said(kept), said(fresh), JSON.stringify(text.slice(-40)));
        // The caret's line, as a walk over the lines finds it.
        const caret = next(text.length + 1);
        const walked = fresh.starts.findIndex((start, line)=>caret >= start
            && caret <= fresh.ends[line]);
        assert.equal(kept.lineEndingPast(caret), walked < 0 ? fresh.length - 1 : walked);
    }
});

test('a line appended is measured alone, however long the text before it', ()=>{
    const lines = new EditLines();
    let measured = 0;
    const width = ()=>{
        measured++;
        return 1;
    };
    let text = '';
    const line = `${'word '.repeat(12)}\r\n`;
    for (let i = 0; i < 400; i++)
    {
        text += line;
        measured = 0;
        lines.layOut(text, 40, width);
        // The line before it too: its break may have been the half of one.
        assert.ok(measured <= 4 * line.length, `${measured} characters at line ${i}`);
        measured = 0;
        lines.layOut(text, 40, width);
        assert.equal(measured, 0, 'asked again, nothing is');
    }
    lines.forget();
    lines.layOut(text, 40, width);
    assert.ok(measured > text.length / 2, 'another font measures all of it');
});

test('a tail cut off the text is read as the text is, a long paragraph never cut', ()=>{
    const width = ()=>1;
    const kept = new EditLines();
    let text = '';
    for (let i = 0; i < 400; i++)
    {
        text = kept.append(text, i % 50 < 40 ? `${'word '.repeat(i % 9)}${i}\r\n`
            : 'a paragraph that goes on and on '.repeat(20));
        kept.layOut(text, i % 100 === 99 ? 30 : 40, width);
        assert.deepEqual(said(kept), said(new EditLines().layOut(text, kept.room, width)));
        assert.ok(kept.tailAt <= kept.paragraph && kept.text === text);
    }
    assert.ok(kept.tailAt > 0);
});
