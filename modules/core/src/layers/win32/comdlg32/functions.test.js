/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCommonDialogFunctions } from './functions.js';
import { guestOver } from '../common/guest.fixture.js';
import { argBytesOf } from '../../../system/signature.js';

test('a run with nobody at it has its file dialogs cancelled, and each says so', ()=>{
    // FALSE with an extended error of zero is a dialog left without choosing, which every
    // caller handles; a structure of neither size the process's width has is a fault.
    const AT = 0x10;
    for (const [pointerSize, sizes, wrong] of /** @type {[4 | 8, number[], number][]} */ (
        [[4, [76, 88], 136], [8, [136, 152], 88]]))
    {
        /** @type {string[]} */
        const said = [];
        const guest = guestOver(new Uint8Array(0x200), pointerSize);
        const dialogs = /** @type {any} */ (createCommonDialogFunctions({ guest, unattended: true,
            divergence: (api, detail)=>said.push(`${api}: ${detail}`) }));
        for (const kind of ['Open', 'Save'])
        {
            for (const spelling of ['A', 'W'])
            {
                const { handler } = dialogs[`Get${kind}FileName${spelling}`];
                for (const size of sizes)
                {
                    guest.set32(AT, size);
                    assert.equal(handler([AT]), 0);
                    assert.equal(dialogs.CommDlgExtendedError.handler([]), 0, `size ${size}`);
                    assert.match(said.pop() ?? '', RegExp(`^Get${kind}FileName: nobody`));
                }
                guest.set32(AT, wrong);
                assert.equal(handler([AT]), 0);
                assert.equal(dialogs.CommDlgExtendedError.handler([]), 1, 'CDERR_STRUCTSIZE');
                assert.equal(handler([0]), 0);
                assert.equal(dialogs.CommDlgExtendedError.handler([]), 2, 'CDERR_INITIALIZATION');
                assert.deepEqual(said, []);
            }
        }
    }
});

test('GetFileTitleA is the name out of the path, or the room it needs, or a refusal', ()=>{
    const memory = new Uint8Array(0x200);
    /** @param {number} at @param {string} text */
    const put = (at, text)=>{
        memory.set(new TextEncoder().encode(`${text}\0`), at);
        return at;
    };
    const fns = createCommonDialogFunctions({
        guest: guestOver(memory),
    });
    assert.equal(fns.GetFileTitleA.handler([put(0x10, 'C:\\Games\\Title\\title.exe'), 0x100, 32]),
        0);
    assert.equal(String.fromCharCode(...memory.subarray(0x100, 0x109)), 'title.exe');
    assert.equal(fns.GetFileTitleA.handler([0x10, 0x100, 4]), 10,
        'the room needed, terminator included');
    assert.equal(fns.GetFileTitleA.handler([put(0x10, 'C:\\Games\\'), 0x100, 32]), -1);
    assert.equal(fns.GetFileTitleA.handler([put(0x10, '*.exe'), 0x100, 32]), -1);
    assert.equal(argBytesOf(fns.GetFileTitleA), 12);
});

test('GetFileTitleA gives the name back in the bytes the path had', ()=>{
    // The memory layer reads the path as Windows-1252, where 0x80 is the euro
    // sign, 0x99 the trade mark and 0x97 an em dash; the title is written in
    // the same page.
    const memory = new Uint8Array(0x200);
    const fns = createCommonDialogFunctions({
        guest: guestOver(memory),
    });
    memory.set([0x43, 0x3a, 0x5c, 0x80, 0x5c, 0x99, 0x97, 0xe9, 0], 0x10);
    assert.equal(fns.GetFileTitleA.handler([0x10, 0x100, 32]), 0);
    assert.deepEqual([...memory.subarray(0x100, 0x104)], [0x99, 0x97, 0xe9, 0]);
});

/**
 * The dialogs over a memory a structure is laid out in, with the owner
 * windows that exist and what was said about what is refused.
 *
 * @param {number[]} [windows]
 */
function dialogsOver(windows = [0x100]){
    const memory = new Uint8Array(0x400);
    /** @type {string[]} */
    const said = [];
    const fns = /** @type {any} */ (createCommonDialogFunctions({
        guest: guestOver(memory),
        isWindow: hwnd=>windows.includes(hwnd),
        divergence: (api, detail)=>said.push(`${api}: ${detail}`),
    }));
    /** @param {number} at @param {number[]} values */
    const put32 = (at, values)=>memory.set(new Uint8Array(new Uint32Array(values).buffer), at);
    /** @param {number} at @param {number} value */
    const put16 = (at, value)=>memory.set([value & 0xff, value >>> 8], at);
    const error = ()=>fns.CommDlgExtendedError.handler([]);
    return { memory, fns, put32, put16, error, said };
}

const CDERR_STRUCTSIZE = 0x0001;
const CDERR_INITIALIZATION = 0x0002;
const CDERR_NOHINSTANCE = 0x0004;
const CDERR_DIALOGFAILURE = 0xffff;
const PDERR_NODEFAULTPRN = 0x1008;
const PDERR_RETDEFFAILURE = 0x1009;
const FRERR_BUFFERLENGTHZERO = 0x4001;
const RECORD = 0x10;

test('the colour and font pickers are cancelled, after their structure is checked', ()=>{
    const m = dialogsOver();
    for (const [name, size] of /** @type {[string, number][]} */ ([['ChooseColorA', 36],
        ['ChooseColorW', 36], ['ChooseFontA', 60], ['ChooseFontW', 60]]))
    {
        m.put32(RECORD, [size]);
        assert.equal(m.fns[name].handler([RECORD]), 0, name);
        assert.equal(m.error(), 0, `${name}: cancelled, which is no fault`);
        m.put32(RECORD, [size + 4]);
        assert.equal(m.fns[name].handler([RECORD]), 0);
        assert.equal(m.error(), CDERR_STRUCTSIZE, name);
        assert.equal(m.fns[name].handler([0]), 0);
        assert.equal(m.error(), CDERR_INITIALIZATION, `${name}: no structure`);
        assert.equal(argBytesOf(m.fns[name]), 4);
    }
});

test('PrintDlg and PageSetupDlg find no printer, and the default asked with settings is refused',
    ()=>{
        const m = dialogsOver();
        const PD_RETURNDEFAULT = 0x0400;
        for (const [name, size, flags, devMode] of /** @type {[string, number, number, number][]} */ ([
            ['PrintDlgA', 66, 20, 8], ['PrintDlgW', 66, 20, 8],
            ['PageSetupDlgA', 84, 16, 8], ['PageSetupDlgW', 84, 16, 8]]))
        {
            m.memory.fill(0);
            m.put32(RECORD, [size, 0x100]);
            assert.equal(m.fns[name].handler([RECORD]), 0, name);
            assert.equal(m.error(), PDERR_NODEFAULTPRN, `${name}: no printer installed`);
            m.put32(RECORD + flags, [PD_RETURNDEFAULT]);
            assert.equal(m.fns[name].handler([RECORD]), 0);
            assert.equal(m.error(), PDERR_NODEFAULTPRN, `${name}: no default to return`);
            m.put32(RECORD + devMode, [0x55]);
            assert.equal(m.fns[name].handler([RECORD]), 0);
            assert.equal(m.error(), PDERR_RETDEFFAILURE, `${name}: settings handed in`);
            m.put32(RECORD, [size - 2]);
            m.fns[name].handler([RECORD]);
            assert.equal(m.error(), CDERR_STRUCTSIZE, name);
            m.fns[name].handler([0]);
            assert.equal(m.error(), CDERR_INITIALIZATION, name);
        }
        assert.equal(m.said.filter(line=>line.startsWith('PrintDlgA:')).length, 1, 'said once');
    });

test('PrintDlgEx answers an HRESULT: the argument, the owner, the pages, then no printer', ()=>{
    const m = dialogsOver();
    const E_INVALIDARG = 0x80070057;
    const E_HANDLE = 0x80070006;
    const E_FAIL = 0x80004005;
    for (const name of ['PrintDlgExA', 'PrintDlgExW'])
    {
        m.memory.fill(0);
        assert.equal(m.fns[name].handler([0]), E_INVALIDARG);
        m.put32(RECORD, [66, 0x100]);
        assert.equal(m.fns[name].handler([RECORD]), E_INVALIDARG, 'the wrong size');
        m.put32(RECORD, [84, 0x999]);
        assert.equal(m.fns[name].handler([RECORD]), E_HANDLE, 'an owner that is no window');
        m.put32(RECORD, [84, 0x100]);
        assert.equal(m.fns[name].handler([RECORD]), E_INVALIDARG, 'page 0 of no property pages');
        m.put32(RECORD + 76, [0xffffffff]);
        assert.equal(m.fns[name].handler([RECORD]), E_INVALIDARG, 'no room for page ranges');
        m.put32(RECORD + 36, [1, 0x300]);
        assert.equal(m.fns[name].handler([RECORD]), E_FAIL, 'ranges with room for them');
        m.put32(RECORD + 36, [0, 0]);
        m.put32(RECORD + 20, [0x0008]);
        assert.equal(m.fns[name].handler([RECORD]), E_FAIL, 'PD_NOPAGENUMS: none to hand in');
        assert.equal(m.error(), PDERR_NODEFAULTPRN);
    }
});

test('Find and Replace check their structure, then refuse to make a window', ()=>{
    const m = dialogsOver();
    const FR_ENABLETEMPLATE = 0x0020;
    for (const name of ['FindTextA', 'FindTextW', 'ReplaceTextA', 'ReplaceTextW'])
    {
        const replace = name.startsWith('Replace');
        m.memory.fill(0);
        assert.equal(m.fns[name].handler([0]), 0);
        assert.equal(m.error(), CDERR_INITIALIZATION, name);
        m.put32(RECORD, [36]);
        m.fns[name].handler([RECORD]);
        assert.equal(m.error(), CDERR_STRUCTSIZE, name);
        m.put32(RECORD, [40, 0x999]);
        m.fns[name].handler([RECORD]);
        assert.equal(m.error(), CDERR_DIALOGFAILURE, `${name}: no owner window`);
        m.put32(RECORD, [40, 0x100, 0, 0, 0x200, 0]);
        m.fns[name].handler([RECORD]);
        assert.equal(m.error(), FRERR_BUFFERLENGTHZERO, `${name}: a buffer of no length`);
        m.put16(RECORD + 24, 80);
        if (replace)
        {
            m.fns[name].handler([RECORD]);
            assert.equal(m.error(), FRERR_BUFFERLENGTHZERO, `${name}: nothing to replace with`);
            m.put32(RECORD + 20, [0x280]);
        }
        m.put32(RECORD + 12, [FR_ENABLETEMPLATE]);
        m.fns[name].handler([RECORD]);
        assert.equal(m.error(), CDERR_NOHINSTANCE, `${name}: a template with no instance`);
        m.put32(RECORD + 12, [0]);
        assert.equal(m.fns[name].handler([RECORD]), 0, `${name}: no window`);
        assert.equal(m.error(), CDERR_DIALOGFAILURE, `${name}: the dialog could not be made`);
        assert.equal(argBytesOf(m.fns[name]), 4);
    }
    assert.equal(m.said.length, 4, 'each said once');
});

test('GetFileTitleW is GetFileTitleA in UTF-16', ()=>{
    const m = dialogsOver();
    /** @param {string} text */
    const wide = text=>new Uint8Array(Uint16Array.from(`${text}\0`, c=>c.charCodeAt(0)).buffer);
    m.memory.set(wide('C:\\Saves\\slot€.sav'), 0x40);
    assert.equal(m.fns.GetFileTitleW.handler([0x40, 0x200, 32]), 0);
    assert.deepEqual([...m.memory.subarray(0x200, 0x200 + 20)], [...wide('slot€.sav')]);
    assert.equal(m.fns.GetFileTitleW.handler([0x40, 0x200, 4]), 10, 'the room it needs');
    m.memory.set(wide('C:\\Saves\\'), 0x40);
    assert.equal(m.fns.GetFileTitleW.handler([0x40, 0x200, 32]), -1);
    assert.equal(m.fns.GetFileTitleW.handler([0, 0x200, 32]), -1);
    assert.equal(argBytesOf(m.fns.GetFileTitleW), 12);
});

test('GetFileTitleW reads a path that ends just short of the end of its memory', ()=>{
    // Past the end lies another allocation, or nothing: memory refuses a read
    // that runs into it, as the memory layer refuses one past a region's end.
    const memory = new Uint8Array(0x400);
    const end = memory.length;
    const fns = /** @type {any} */ (createCommonDialogFunctions({
        guest: guestOver(memory),
    }));
    const path = new Uint8Array(Uint16Array.from('C:\\slot.sav\0', c=>c.charCodeAt(0)).buffer);
    const at = end - 8 - path.length;
    memory.set(path, at);
    assert.equal(fns.GetFileTitleW.handler([at, 0x100, 32]), 0);
    assert.equal(new TextDecoder('utf-16le').decode(memory.subarray(0x100, 0x100 + 16)),
        'slot.sav');
});

test('a 64-bit program\'s dialog structures are read where commdlg.h has their fields', ()=>{
    const guest = guestOver(new Uint8Array(0x400), 8);
    const fns = /** @type {any} */ (createCommonDialogFunctions({ guest,
        isWindow: hwnd=>hwnd === 0x100 }));
    const AT = 0x40;
    /** The dialog's answer and its extended error, over fields by offset: dwords, then pointers.
     * @param {string} name @param {number} size @param {[number, number][]} dwords
     * @param {[number, number][]} pointers */
    const asked = (name, size, dwords, pointers)=>{
        guest.fill(AT, 0, 0x100);
        guest.set32(AT, size);
        dwords.forEach(([at, value])=>guest.set32(AT + at, value));
        pointers.forEach(([at, value])=>guest.setPtr(AT + at, value));
        const answer = fns[name].handler([AT]) >>> 0;
        return [answer, fns.CommDlgExtendedError.handler([])];
    };
    const RETURNDEFAULT = 0x0400;
    for (const spelling of ['A', 'W'])
    {
        assert.deepEqual(asked(`ChooseColor${spelling}`, 72, [], []), [0, 0]);
        assert.deepEqual(asked(`ChooseFont${spelling}`, 104, [], []), [0, 0]);
        assert.deepEqual(asked(`ChooseFont${spelling}`, 60, [], []), [0, CDERR_STRUCTSIZE]);
        for (const [name, size, flags] of /** @type {[string, number, number][]} */ (
            [['PrintDlg', 120, 40], ['PageSetupDlg', 128, 32]]))
        {
            const handler = `${name}${spelling}`;
            assert.deepEqual(asked(handler, size, [[flags, RETURNDEFAULT]], [[8, 0x100]]),
                [0, PDERR_NODEFAULTPRN]);
            // A handle whose low half is zero is one all the same.
            assert.deepEqual(asked(handler, size, [[flags, RETURNDEFAULT]], [[16, 2 ** 32]]),
                [0, PDERR_RETDEFFAILURE], 'hDevMode');
            assert.deepEqual(asked(handler, size, [[flags, RETURNDEFAULT]], [[24, 0x55]]),
                [0, PDERR_RETDEFFAILURE], 'hDevNames');
        }
        /** @type {[number, number][]} */
        const find = [[8, 0x100], [32, 2 ** 32]];
        assert.deepEqual(asked(`FindText${spelling}`, 80, [[48, 80]], find),
            [0, CDERR_DIALOGFAILURE], 'nothing wrong with it: no window is made');
        assert.deepEqual(asked(`FindText${spelling}`, 80, [[24, 0x20], [48, 80]], find),
            [0, CDERR_NOHINSTANCE], 'FR_ENABLETEMPLATE and no hInstance');
        assert.deepEqual(asked(`ReplaceText${spelling}`, 80, [[48, 80]], find),
            [0, FRERR_BUFFERLENGTHZERO], 'no lpstrReplaceWith');
        assert.deepEqual(asked(`ReplaceText${spelling}`, 80, [[48, 80]], [...find, [40, 0x200]]),
            [0, CDERR_DIALOGFAILURE]);
        const [E_INVALIDARG, E_FAIL] = [0x80070057, 0x80004005];
        /** @type {[number, number][]} */
        const general = [[128, 0xffffffff], [56, 1]]; // nStartPage, nMaxPageRanges
        assert.equal(asked(`PrintDlgEx${spelling}`, 136, general, [[8, 0x100]])[0], E_INVALIDARG,
            'no lpPageRanges');
        assert.equal(asked(`PrintDlgEx${spelling}`, 136, general,
            [[8, 0x100], [64, 2 ** 32]])[0], E_FAIL, 'nothing wrong with it: no printer');
        assert.equal(asked(`PrintDlgEx${spelling}`, 136, [[128, 1], [112, 2], [40, 8]],
            [[8, 0x100]])[0], E_FAIL, 'the second of nPropertyPages, PD_NOPAGENUMS');
    }
});
