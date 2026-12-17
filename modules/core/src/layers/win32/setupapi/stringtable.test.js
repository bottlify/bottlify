/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { createStringTableFunctions } from './stringtable.js';

function build(){
    const bytes = new Uint8Array(0x40000);
    const view = new DataView(bytes.buffer);
    let heap = 0x10000;
    const host = {
        guest: guestOver(bytes),
        allocate: (/** @type {number} */ size)=>{
            const at = heap;
            heap += (size + 15) & ~15;
            return at;
        },
        free: (/** @type {number} */ address)=>void address,
    };
    const fns = /** @type {Record<string, any>} */ (createStringTableFunctions(host));
    let argAt = 0x100;
    /** @param {string} text */
    const wstr = text=>{
        const at = argAt;
        [...text, '\0'].forEach((c, index)=>view.setUint16(at + index * 2, c.charCodeAt(0), true));
        argAt += text.length * 2 + 16;
        return at;
    };
    return { fns, view, wstr, host };
}

test('a string table finds a string by its case, or its case aside, and keeps its first id',
    ()=>{
        // Wine's setupapi stringtable tests.
        const { fns, wstr, host } = build();
        const table = fns.StringTableInitialize.handler([]);
        const id = fns.StringTableAddString.handler([table, wstr('string'), 0]);
        assert.equal(fns.StringTableAddString.handler([table, wstr('String'), 0]), id,
            'the same string, case aside');
        const sensitive = fns.StringTableAddString.handler([table, wstr('String'), 1]);
        assert.notEqual(sensitive, id, 'case compared: another string');
        assert.equal(fns.StringTableLookUpString.handler([table, wstr('String'), 1]), sensitive);
        assert.equal(fns.StringTableLookUpString.handler([table, wstr('foo'), 0]), 0xffffffff);
        assert.equal(host.guest.wstr(fns.StringTableStringFromId.handler([table, id])),
            'string', 'the string is in the table\'s own data');
        assert.equal(fns.pSetupStringTableAddString, fns.StringTableAddString,
            'under its later name too');
        const copy = fns.StringTableDuplicate.handler([table]);
        assert.equal(fns.StringTableLookUpString.handler([copy, wstr('STRING'), 0]), id,
            'a duplicate has the same ids');
    });

test('a table is laid out as Windows lays it out, and a string\'s extra data is its first',
    ()=>{
        const { fns, view, wstr } = build();
        const table = fns.StringTableInitializeEx.handler([4, 0]);
        assert.equal(view.getUint32(table + 4, true), 509 * 4, 'after the buckets');
        assert.equal(view.getUint32(table + 20, true), 4, 'the extra data each string carries');
        assert.equal(view.getUint32(table + 24, true), 0x409, 'the thread\'s locale');
        const extra = 0x200;
        view.setUint32(extra, 10, true);
        const id = fns.StringTableAddStringEx.handler([table, wstr('string'), 0, extra, 4]);
        view.setUint32(extra, 11, true);
        assert.equal(fns.StringTableAddStringEx.handler([table, wstr('string'), 0, extra, 4]), id);
        const out = 0x300;
        assert.equal(fns.StringTableGetExtraData.handler([table, id, out, 4]), 1);
        assert.equal(view.getUint32(out, true), 10, 'the data it was added with');
        assert.equal(fns.StringTableGetExtraData.handler([table, id, out, 8]), 0,
            'more than it carries');
        view.setUint32(out, 0x55555555, true);
        fns.StringTableLookUpStringEx.handler([table, wstr('string'), 0, out, 2]);
        assert.equal(view.getUint32(out, true), 0x5555000a, 'as much as asked for');
    });

test('case variants, offsets and aliased extra data survive growth in guest memory', ()=>{
    const { host, fns, wstr, view } = build();
    const table = fns.StringTableInitializeEx.handler([1024, 0]);
    const old = host.guest.u32(table);
    host.free = at=>{
        if (at === old)
        {
            host.guest.fill(old, 0xcc, 0x1000);
        }
    };
    view.setUint32(0x700, 0x44332211, true);
    const first = fns.StringTableAddStringEx.handler([table, wstr('AbC'), 1, 0x700, 4]);
    const extra = old + first + 4 + 8;
    const second = fns.StringTableAddStringEx.handler([table, wstr('ABC'), 1, extra, 2]);
    assert.notEqual(host.guest.u32(table), old);
    assert.notEqual(first, second);
    assert.equal(fns.StringTableLookUpString.handler([table, wstr('abc'), 0]), first);
    assert.equal(fns.StringTableLookUpString.handler([table, wstr('ABC'), 1]), second);
    assert.equal(fns.StringTableStringFromId.handler([table, first + 2]), 0);
    assert.equal(fns.StringTableStringFromId.handler([table, 0xffffffff]), 0);
    assert.equal(fns.StringTableGetExtraData.handler([table, second, 0x800, 4]), 1);
    assert.equal(view.getUint32(0x800, true), 0x2211);
    const copy = fns.StringTableDuplicate.handler([table]);
    fns.StringTableDestroy.handler([table]);
    assert.equal(fns.StringTableStringFromId.handler([table, first]), 0);
    assert.equal(fns.StringTableLookUpString.handler([copy, wstr('ABC'), 0]), first);
    assert.equal(fns.StringTableGetExtraData.handler([copy, first, 0x800, 4]), 1);
    assert.equal(view.getUint32(0x800, true), 0x44332211);
});

test('a refused data allocation returns the handle storage', ()=>{
    const { host, fns } = build();
    let calls = 0;
    let freed = 0;
    host.allocate = ()=>++calls === 1 ? 0x1200 : 0;
    host.free = at=>{ freed = at; };
    assert.equal(fns.StringTableInitialize.handler([]), 0);
    assert.equal(freed, 0x1200);
});
