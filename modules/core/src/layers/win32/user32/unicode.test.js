/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeAnsi } from '../kernel32/locale.js';
import { convertCharacter, textAs, translated } from './unicode.js';
import { paramsOf, recordAnswer, wholeAnswer } from '../common/pointers.js';
import { guestOver } from '../common/guest.fixture.js';

const WM_CREATE = 0x0001;
const WM_SETTEXT = 0x000c;
const WM_GETTEXT = 0x000d;
const WM_GETTEXTLENGTH = 0x000e;
const WM_CHAR = 0x0102;
const WM_USER = 0x0400;

/** Guest memory with a bump heap that remembers what is still lent. */
function memory(){
    const bytes = new Uint8Array(0x20000);
    let next = 0x8000;
    /** @type {Set<number>} */
    const lent = new Set();
    return {
        bytes,
        lent,
        /** The handlers' guest, over the same bytes. */
        guest: guestOver(bytes),
        /** @param {number} address @param {number} length */
        readMemory: (address, length)=>bytes.slice(address, address + length),
        /** @param {number} address @param {Uint8Array} data */
        writeMemory: (address, data)=>bytes.set(data, address),
        /** @param {number} address @param {number} limit */
        readCString(address, limit){
            let end = address;
            while (bytes[end] !== 0 && end - address < limit)
            {
                end++;
            }
            return decodeAnsi(bytes.subarray(address, end));
        },
        /** @param {number} size */
        allocate(size){
            const address = next;
            next += (size + 15) & ~15;
            lent.add(address);
            return address;
        },
        /** @param {number} address */
        release: address=>{
            lent.delete(address);
        },
    };
}

test('a failed initialization returns the guest text buffer before propagating the fault', ()=>{
    const m = memory();
    m.guest.fill = ()=>{ throw new Error('write fault'); };
    assert.throws(()=>translated(m, { hwnd: 1, message: WM_GETTEXT, wParam: 8, lParam: 0x100,
        unicode: false }, true, ()=>1), /write fault/);
    assert.equal(m.lent.size, 0);
});

test('a wide string and an ANSI one are stored as the guest stores them', ()=>{
    const m = memory();
    assert.deepEqual([...textAs(m.guest, true).encode('A€', true)], [0x41, 0, 0xac, 0x20, 0, 0]);
    // The euro sign is 0x80 in the ANSI page.
    assert.deepEqual([...textAs(m.guest, false).encode('A€', true)], [0x41, 0x80, 0]);
    m.writeMemory(0x100, textAs(m.guest, true).encode('wide text', true));
    assert.equal(textAs(m.guest, true).read(0x100), 'wide text');
    assert.equal(textAs(m.guest, true).read(0x100, 4), 'wide');
});

test('a wide string ending just short of the end of its memory is read without reading past it',
    ()=>{
        // Past the end lies another allocation, or nothing: memory refuses a read
        // that runs into it, as the memory layer refuses one past a region's end.
        const m = memory();
        const end = m.bytes.length;
        // The guest is over the test's bytes alone: a read past their end faults.
        for (const at of [end - 8 - 20, end - 9 - 20])
        {
            m.writeMemory(at, textAs(m.guest, true).encode('wide text', true));
            assert.equal(textAs(m.guest, true).read(at), 'wide text', `at 0x${at.toString(16)}`);
        }
    });

test('text written into a buffer is cut to its room, terminator counted', ()=>{
    const m = memory();
    assert.equal(textAs(m.guest, true).write(0x200, 'abcdef', 4), 3);
    assert.equal(textAs(m.guest, true).read(0x200), 'abc');
    assert.equal(textAs(m.guest, false).write(0x300, 'abcdef', 0), 0);
    assert.equal(m.bytes[0x300], 0);
});

test('a character code crosses as the page maps it', ()=>{
    const { A, W } = memory().guest;
    assert.equal(convertCharacter(0x80, A, W), 0x20ac);
    assert.equal(convertCharacter(0x20ac, W, A), 0x80);
    assert.equal(convertCharacter(0x41, A, W), 0x41);
    // A character the page has no byte for.
    assert.equal(convertCharacter(0x4e2d, W, A), 0x3f);
});

test('a message to a procedure of its own encoding crosses as it came', ()=>{
    const m = memory();
    const message = { hwnd: 1, message: WM_SETTEXT, wParam: 0, lParam: 0x100, unicode: true };
    /** @type {any[]} */
    const seen = [];
    translated(m, message, true, got=>{
        seen.push(got);
        return 7;
    });
    assert.equal(seen[0], message);
});

test('WM_SETTEXT from a wide caller reaches an ANSI procedure as ANSI text, lent', ()=>{
    const m = memory();
    m.writeMemory(0x100, textAs(m.guest, true).encode('Café', true));
    let read = '';
    const answer = translated(m, { hwnd: 1, message: WM_SETTEXT, wParam: 0, lParam: 0x100,
        unicode: true }, false, got=>{
        assert.equal(got.unicode, false);
        read = m.readCString(got.lParam, 100);
        return 1;
    });
    assert.equal(answer, 1);
    assert.equal(read, 'Café');
    assert.equal(m.lent.size, 0);
});

test('WM_GETTEXT answers the wide caller in its own buffer, in characters', ()=>{
    const m = memory();
    const answer = translated(m, { hwnd: 1, message: WM_GETTEXT, wParam: 5, lParam: 0x400,
        unicode: true }, false, got=>{
        // The ANSI procedure fills the lent buffer as it would the caller's.
        return textAs(m.guest, false).write(got.lParam, 'Title bar', got.wParam);
    });
    assert.equal(answer, 4);
    assert.equal(textAs(m.guest, true).read(0x400), 'Titl');
    assert.equal(m.lent.size, 0);
});

test('WM_GETTEXT copies back only as many characters as the procedure answers', ()=>{
    // dialog.c test_aw_conversion_dlgproc: a dialog procedure that filled
    // the buffer and answered through DWLP_MSGRESULT (0) leaves the caller
    // an empty text, its buffer past the terminator untouched.
    const m = memory();
    m.writeMemory(0x400, new Uint8Array(8).fill(0x41));
    const answer = translated(m, { hwnd: 1, message: WM_GETTEXT, wParam: 8, lParam: 0x400 },
        true, got=>{
            textAs(m.guest, true).write(got.lParam, 'WndText', got.wParam);
            return 0;
        });
    assert.equal(answer, 0);
    assert.deepEqual([...m.bytes.subarray(0x400, 0x402)], [0, 0x41]);
    assert.equal(m.lent.size, 0);
});

test('a wide procedure\'s text is measured for an ANSI caller by the text itself', async()=>{
    // msg.c test_message_conversion: the length is of the converted text, whatever number the
    // procedure answers to WM_GETTEXTLENGTH.
    const m = memory();
    /** @type {number[]} */
    const asked = [];
    const answer = translated(m, { hwnd: 1, message: WM_GETTEXTLENGTH, wParam: 0, lParam: 0 },
        true, async got=>{
            asked.push(got.message);
            return got.message === WM_GETTEXTLENGTH ? 10 + 37
                : textAs(m.guest, true).write(got.lParam, 'dummy text', got.wParam);
        });
    assert.equal(await answer, 10);
    assert.deepEqual(asked, [WM_GETTEXTLENGTH, WM_GETTEXT]);
    assert.equal(m.lent.size, 0);
    assert.equal(translated(m, { hwnd: 1, message: WM_GETTEXTLENGTH, wParam: 0, lParam: 0,
        unicode: true }, false, ()=>12), 12, 'and the other way is the procedure\'s answer');
});

test('a broadcast\'s section and a file to add cross converted, as a path does', ()=>{
    // dialog.c test_aw_conversion_dlgproc: WM_WININICHANGE, WM_DEVMODECHANGE
    // and LB_ADDFILE carry a string in lParam like LB_DIR.
    const m = memory();
    m.writeMemory(0x100, textAs(m.guest, true).encode('intl', true));
    for (const kind of [0x001a, 0x001b, 0x0196])
    {
        let read = '';
        translated(m, { hwnd: 1, message: kind, wParam: 0, lParam: 0x100, unicode: true },
            false, got=>{
                read = m.readCString(got.lParam, 100);
                return 0;
            });
        assert.equal(read, 'intl', `message 0x${kind.toString(16)}`);
    }
});

test('an edit\'s replacement text and the line it copies out cross converted', ()=>{
    // A self-extractor wrote each line of its log into a wide rich edit with
    // EM_REPLACESEL; the edit read the wide text as ANSI and showed the
    // first letter of each line.
    const EM_REPLACESEL = 0x00c2;
    const EM_GETLINE = 0x00c4;
    const m = memory();
    m.writeMemory(0x100, textAs(m.guest, true).encode('Extracting Data', true));
    let read = '';
    translated(m, { hwnd: 1, message: EM_REPLACESEL, wParam: 0, lParam: 0x100, unicode: true },
        false, got=>{
            read = m.readCString(got.lParam, 100);
            return 0;
        });
    assert.equal(read, 'Extracting Data');

    // The wide caller's buffer holds four characters; the ANSI procedure is
    // handed room for its own and writes the line unterminated.
    m.writeMemory(0x400, Uint8Array.of(4, 0, 0xee, 0xee, 0xee, 0xee, 0xee, 0xee, 0x77, 0x77));
    const answer = translated(m, { hwnd: 1, message: EM_GETLINE, wParam: 0, lParam: 0x400,
        unicode: true }, false, got=>{
        const room = m.bytes[got.lParam] | m.bytes[got.lParam + 1] << 8;
        const text = 'Café au lait'.slice(0, room);
        m.writeMemory(got.lParam, textAs(m.guest, false).encode(text));
        return text.length;
    });
    assert.equal(answer, 4);
    assert.equal(textAs(m.guest, true).read(0x400, 4), 'Café');
    assert.deepEqual([...m.bytes.subarray(0x408, 0x40a)], [0x77, 0x77], 'nothing past its room');
    assert.equal(m.lent.size, 0);
});

test('WM_GETTEXT from an ANSI caller of a wide procedure, answered after a wait', async()=>{
    const m = memory();
    const answer = translated(m, { hwnd: 1, message: WM_GETTEXT, wParam: 16, lParam: 0x400 },
        true, async got=>textAs(m.guest, true).write(got.lParam, '€5', got.wParam));
    assert.equal(await answer, 2);
    assert.deepEqual([...m.bytes.subarray(0x400, 0x403)], [0x80, 0x35, 0]);
    assert.equal(m.lent.size, 0);
});

test('WM_CREATE carries a copy of the structure with its strings converted, an atom kept', ()=>{
    const m = memory();
    const view = new DataView(m.bytes.buffer);
    view.setUint32(0x500 + 0, 0x1234, true);
    view.setUint32(0x500 + 36, 0x600, true);
    view.setUint32(0x500 + 40, 0xc123, true);
    view.setUint32(0x500 + 44, 0x200, true);
    m.writeMemory(0x600, textAs(m.guest, true).encode('Window', true));
    translated(m, { hwnd: 1, message: WM_CREATE, wParam: 0, lParam: 0x500, unicode: true }, false,
        got=>{
            assert.notEqual(got.lParam, 0x500);
            assert.equal(view.getUint32(got.lParam, true), 0x1234);
            assert.equal(m.readCString(view.getUint32(got.lParam + 36, true), 100), 'Window');
            assert.equal(view.getUint32(got.lParam + 40, true), 0xc123);
            assert.equal(view.getUint32(got.lParam + 44, true), 0x200);
            return 0;
        });
    assert.equal(m.lent.size, 0);
});

test('an MDI child\'s WM_CREATE carries its MDICREATESTRUCT converted too', ()=>{
    const m = memory();
    const view = new DataView(m.bytes.buffer);
    // The CREATESTRUCT: lpCreateParams at 0x700, the name, an atom class, WS_EX_MDICHILD.
    view.setUint32(0x500 + 0, 0x700, true);
    view.setUint32(0x500 + 36, 0x600, true);
    view.setUint32(0x500 + 40, 0xc123, true);
    view.setUint32(0x500 + 44, 0x40, true);
    m.writeMemory(0x600, textAs(m.guest, true).encode('Child', true));
    // The MDICREATESTRUCT: an atom class, a wide title, the rest as asked.
    [0xc123, 0x7c0, 0x400000, 0x80000000, 0x80000000, 0x80000000, 0x80000000, 0, 0x1234]
        .forEach((value, at)=>view.setUint32(0x700 + at * 4, value >>> 0, true));
    m.writeMemory(0x7c0, textAs(m.guest, true).encode('Child', true));
    translated(m, { hwnd: 1, message: WM_CREATE, wParam: 0, lParam: 0x500, unicode: true }, false,
        got=>{
            const mdi = view.getUint32(got.lParam, true);
            assert.notEqual(mdi, 0x700, 'a copy');
            assert.equal(view.getUint32(mdi, true), 0xc123, 'an atom kept');
            assert.notEqual(view.getUint32(mdi + 4, true), 0x7c0);
            assert.equal(m.readCString(view.getUint32(mdi + 4, true), 100), 'Child');
            assert.equal(view.getUint32(mdi + 12, true), 0x80000000);
            assert.equal(view.getUint32(mdi + 32, true), 0x1234);
            return 0;
        });
    assert.equal(m.lent.size, 0);
});

test('WM_CREATE writes all four MDI strings into the lent block, including empty titles', ()=>{
    const m = memory();
    const view = new DataView(m.bytes.buffer);
    m.bytes.fill(0xcc, 0x8000, 0x9000);
    view.setUint32(0x500, 0x700, true);
    view.setUint32(0x500 + 36, 0x600, true);
    view.setUint32(0x500 + 40, 0x10100, true);
    view.setUint32(0x500 + 44, 0x40, true);
    view.setUint32(0x700, 0x10200, true);
    view.setUint32(0x704, 0x10300, true);
    m.writeMemory(0x10100, textAs(m.guest, false).encode('Class', true));
    m.writeMemory(0x10200, textAs(m.guest, false).encode('Child', true));
    m.writeMemory(0x10300, textAs(m.guest, false).encode('€', true));
    translated(m, { hwnd: 1, message: WM_CREATE, wParam: 0, lParam: 0x500, unicode: false }, true,
        got=>{
            const child = view.getUint32(got.lParam, true);
            const title = view.getUint32(got.lParam + 36, true);
            assert.equal(title, got.lParam + 48);
            assert.equal(textAs(m.guest, true).read(title), '');
            assert.equal(textAs(m.guest, true).read(view.getUint32(got.lParam + 40, true)),
                'Class');
            assert.equal(textAs(m.guest, true).read(view.getUint32(child, true)), 'Child');
            assert.equal(textAs(m.guest, true).read(view.getUint32(child + 4, true)), '€');
            return 0;
        });
    assert.equal(view.getUint32(0x500, true), 0x700);
    assert.equal(view.getUint32(0x700, true), 0x10200);
    assert.equal(m.lent.size, 0);
});

test('a character message is converted, any other message is not', ()=>{
    const m = memory();
    /** @type {any[]} */
    const seen = [];
    translated(m, { hwnd: 1, message: WM_CHAR, wParam: 0x20ac, lParam: 3, unicode: true }, false,
        got=>seen.push(got));
    translated(m, { hwnd: 1, message: WM_USER, wParam: 0x20ac, lParam: 0x100 }, true,
        got=>seen.push(got));
    assert.deepEqual(seen.map(got=>[got.wParam, got.lParam, got.unicode]),
        [[0x80, 3, false], [0x20ac, 0x100, true]]);
});

test('without a heap a text to set fails, and a creation is still told', ()=>{
    const m = memory();
    const bare = { ...m, allocate: undefined };
    let called = 0;
    assert.equal(translated(bare, { hwnd: 1, message: WM_SETTEXT, wParam: 0, lParam: 0x100,
        unicode: true }, false, ()=>++called), 0);
    assert.equal(called, 0);
    translated(bare, { hwnd: 1, message: WM_CREATE, wParam: 0, lParam: 0x500, unicode: true },
        false, got=>{
            called++;
            assert.equal(got.lParam, 0x500);
            return 0;
        });
    assert.equal(called, 1);
});

test('a list or combo box\'s item string crosses converted where the box keeps strings', ()=>{
    const CB_ADDSTRING = 0x0143;
    const LB_FINDSTRING = 0x018f;
    const CB_GETLBTEXT = 0x0148;
    const CB_GETLBTEXTLEN = 0x0149;
    const LBS_OWNERDRAWFIXED = 0x0010;
    const CBS_DROPDOWNLIST = 0x0003;
    const m = memory();
    m.writeMemory(0x100, textAs(m.guest, true).encode('English', true));
    /** @type {string[]} */
    const read = [];
    const add = translated(m, { hwnd: 1, message: CB_ADDSTRING, wParam: 0, lParam: 0x100,
        unicode: true }, false, ansi=>{
        read.push(m.readCString(ansi.lParam, 64));
        return 0;
    }, CBS_DROPDOWNLIST);
    assert.equal(add, 0);
    assert.deepEqual(read, ['English'], 'the ANSI procedure reads the item, not its first letter');
    assert.equal(m.lent.size, 0, 'and the copy is given back');

    /** @type {number[]} */
    const data = [];
    translated(m, { hwnd: 1, message: LB_FINDSTRING, wParam: 0, lParam: 0x1234, unicode: true },
        false, ansi=>data.push(ansi.lParam), LBS_OWNERDRAWFIXED);
    assert.deepEqual(data, [0x1234], 'an owner-drawn box keeps data, which crosses as it came');

    // CB_GETLBTEXT from a wide caller: the length asked first, the item fetched
    // in ANSI into a buffer that long and written back wide.
    /** @type {number[]} */
    const asked = [];
    const got = translated(m, { hwnd: 1, message: CB_GETLBTEXT, wParam: 0, lParam: 0x400,
        unicode: true }, false, ansi=>{
        asked.push(ansi.message);
        if (ansi.message === CB_GETLBTEXTLEN)
        {
            return 7;
        }
        m.writeMemory(ansi.lParam, textAs(m.guest, false).encode('English', true));
        return 7;
    }, CBS_DROPDOWNLIST);
    assert.equal(got, 7);
    assert.deepEqual(asked, [CB_GETLBTEXTLEN, CB_GETLBTEXT]);
    assert.equal(textAs(m.guest, true).read(0x400), 'English');
});

test('WM_CREATE converts an entire high MDI creation in guest memory in both directions', ()=>{
    const base = 2 ** 32;
    const bytes = new Uint8Array(0x20000);
    const guest = guestOver(bytes, 8, [], 0, base);
    guest.snapshot = ()=>assert.fail('the source is already in guest memory');
    const lent = base + 0x8000;
    let releases = 0;
    const host = { guest, pointerSize: 8, allocate: ()=>lent, release: ()=>{ releases++; } };
    for (const wide of [true, false])
    {
        const child = base + 0x100;
        const name = base + 0x200;
        const cls = base + 0x300;
        guest.setPtr(base, child);
        guest.setPtr(base + 56, name);
        guest.setPtr(base + 64, cls);
        guest.set32(base + 72, 0x40);
        guest.setPtr(child, 0xc123);
        guest.setPtr(child + 8, name);
        guest.set64(child + 48, 0xabcdef0123456789n);
        guest.setText(name, 'Title', wide);
        guest.setText(cls, 'Class', wide);
        const message = { hwnd: 1, message: WM_CREATE, wParam: 0, lParam: 0,
            wide: { l: BigInt(base) }, unicode: wide };
        assert.equal(translated(host, message, !wide, got=>{
            assert.equal(got.lParam, lent);
            assert.equal(paramsOf(got)[1], BigInt(lent));
            const mdi = guest.ptr(lent);
            assert.ok(mdi > lent && mdi % 8 === 0);
            assert.equal(guest.ptr(mdi), 0xc123);
            assert.equal(guest.u64(mdi + 48), 0xabcdef0123456789n);
            assert.equal(textAs(host.guest, !wide).read(guest.ptr(mdi + 8)), 'Title');
            assert.equal(textAs(host.guest, !wide).read(guest.ptr(lent + 56)), 'Title');
            assert.equal(textAs(host.guest, !wide).read(guest.ptr(lent + 64)), 'Class');
            return 7;
        }), 7);
        assert.equal(guest.ptr(base), child);
        assert.equal(guest.ptr(base + 56), name);
    }
    assert.equal(releases, 2);
});

test('a high text pointer with low word zero stays live through the awaited procedure', async()=>{
    const base = 2 ** 32;
    const guest = guestOver(new Uint8Array(0x10000), 8, [], 0, base);
    guest.writeWide(base, 'test');
    let live = true;
    const host = { guest, allocate: ()=>base + 0x100, release: ()=>{ live = false; } };
    const msg = { hwnd: 1, message: WM_SETTEXT, wParam: 0, lParam: base, unicode: true };
    const answer = translated(host, msg, false, async got=>{
        await Promise.resolve();
        assert.equal(live, true);
        assert.equal(guest.cstr(got.lParam), 'test');
        assert.equal(paramsOf(got)[1], BigInt(got.lParam));
        throw new Error('procedure failed');
    });
    await assert.rejects(Promise.resolve(answer), /procedure failed/);
    assert.equal(live, false);
});

test('a generated x64 LPARAM above 2 GiB is an address and leaves the sender its answer', ()=>{
    const base = 0x90000000;
    const guest = guestOver(new Uint8Array(0x10000), 8, [], 0, base);
    guest.writeWide(base, 'test');
    const address = base + 0x100;
    const host = { guest, allocate: ()=>address, release: ()=>{} };
    /** @type {(import('../common/pointers.js').WideParams | undefined)[]} */
    const senders = [undefined, {}, { w: 0x1_00000008n, l: BigInt(base) }];
    for (const wide of senders)
    {
        const msg = { hwnd: 1, message: WM_SETTEXT, wParam: 8, lParam: base, unicode: true, wide };
        assert.equal(translated(host, msg, false, got=>{
            const [w, l] = paramsOf(got);
            assert.equal(l, BigInt(address));
            assert.equal(w, wide?.w ?? 8);
            assert.equal(guest.cstr(got.lParam), 'test');
            assert.ok(got.wide);
            recordAnswer(got.wide, 0x1_00000007n);
            return 7;
        }), 7);
        assert.equal(wholeAnswer(7, wide), wide ? 0x1_00000007n : 7);
        assert.equal(paramsOf(msg)[1], wide?.l ?? (base | 0));
    }
});
