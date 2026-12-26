/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocaleObjects } from './locale-objects.js';
import { EINVAL } from './globals.js';
import { guestWindow } from './guest-window.fixture.js';
import { createMultiBytePage } from './mbcs.js';
import { namedLocale } from './locale-names.js';
import { carriedPages } from '../kernel32/locale.js';
import { CT_CTYPE1, stringTypes } from '../kernel32/string-types.js';
import { runTables } from '../common/run-tables.js';
import { roomy } from '../../cache/testing.fixture.js';

const BASE = 0x140000000;
const tables = runTables(roomy.api.space('tables', { idle: 'stay' }));
const pageOf = carriedPages(tables);
const typesOf = stringTypes(tables);
const classesOf = (/** @type {string} */ text)=>
    /** @type {Uint16Array} */ (typesOf(CT_CTYPE1, text));
const EILSEQ = 42;
const ERANGE = 34;
const STRUNCATE = 80;

for (const { width, universal, at } of /** @type {const} */ ([
    // Where the headers' inline functions read: the table of classes and the longest character.
    { width: 4, universal: false, at: { classes: 200, longest: 172 } },
    { width: 8, universal: false, at: { classes: 320, longest: 268 } },
    { width: 4, universal: true, at: { classes: 0, longest: 4 } },
    { width: 8, universal: true, at: { classes: 0, longest: 8 } }]))
{
    test(`a _locale_t, ${width * 8} bits, ${universal ? 'universal' : '2005'}`, ()=>{
        const base = width === 8 ? BASE : 0;
        const guest = guestWindow(new Uint8Array(0x4000), { base, pointerSize: width });
        let next = 0x100;
        /** @type {number[]} */
        const freed = [];
        /** @type {number[]} */
        const errno = [];
        /** @type {string[]} */
        const said = [];
        const page = createMultiBytePage();
        const table = createLocaleObjects({ guest, errno: code=>void errno.push(code),
            allocate: bytes=>{
                const block = base + next;
                next += (bytes + 15) & ~15;
                return block;
            },
            free: address=>void freed.push(address),
            said: (_api, detail)=>void said.push(detail), pageOf, classesOf,
            plain: name=>()=>{
                throw new Error(name);
            },
            classes: ()=>base + 0x40, conventions: ()=>base + 0x80, page }, universal);
        const name = base + 0x3000;
        guest.writeWide(name, 'C');

        const [first, second] = [table._get_current_locale.handler([]),
            table._wcreate_locale.handler([0, name])];
        const info = guest.ptr(first);
        assert.equal(guest.ptr(second), info, 'one description, the C locale\'s');
        assert.equal(guest.ptr(info + at.classes), base + 0x40);
        assert.equal(guest.u32(info + at.longest), 1);
        assert.equal(table._free_locale.handler([first]), 0);
        assert.deepEqual(freed, [first]);

        page.select(932);
        const japanese = guest.ptr(table._get_current_locale.handler([]) + width);
        assert.notEqual(japanese, guest.ptr(second + width), 'an older object keeps its page');
        assert.equal(guest.u32(japanese + 4), 932);

        guest.writeAnsi(name, 'Klingon');
        assert.equal(table._create_locale.handler([0, name]), 0);
        assert.deepEqual(said, ['there is no locale "Klingon", or no page of its']);
        assert.equal(table._create_locale.handler([6, name]), 0);
        assert.equal(table._create_locale.handler([0, 0]), 0);
        assert.deepEqual(errno, [EINVAL, EINVAL]);
    });
}

test('a locale is named by its language, country and page, as a program writes them', ()=>{
    const said = (/** @type {string} */ asked, tags = false)=>
        namedLocale(asked, pageOf, tags)?.name;
    assert.equal(said('Japanese_Japan.932'), 'Japanese_Japan.932');
    assert.equal(said('.932'), 'English_United States.932', 'a page alone: the machine\'s');
    assert.equal(said('german'), 'German_Germany.1252');
    assert.equal(said('DEU'), 'German_Germany.1252');
    assert.equal(said('German_Austria'), 'German_Austria.1252');
    assert.equal(said('polish.OCP'), undefined, 'page 852 is none of ours');
    assert.equal(said('us'), 'English_United States.1252');
    assert.equal(said('Korean_Korea.949')?.endsWith('.949'), true);
    assert.equal(said('de-DE'), undefined, 'a tag is no name to the older runtimes');
    assert.equal(said('de-DE', true), 'de-DE');
    for (const none of ['Japanese_Japan.3000', 'German_Japan', 'Klingon', '.', '_', '_Japan'])
    {
        assert.equal(said(none), undefined, none);
    }
});

for (const { width, universal } of /** @type {const} */ ([{ width: 4, universal: false },
    { width: 8, universal: false }, { width: 4, universal: true }, { width: 8, universal: true }]))
{
    test(`a named _locale_t is its page's, ${width * 8} bits, ${universal ? 'universal' : '2005'}`,
        ()=>{
            const base = width === 8 ? BASE : 0;
            const guest = guestWindow(new Uint8Array(0x8000), { base, pointerSize: width });
            let next = 0x400;
            /** @type {number[]} */
            const errno = [];
            /** @type {string[]} */
            const said = [];
            const table = createLocaleObjects({ guest, errno: code=>void errno.push(code),
                allocate: bytes=>{
                    const block = base + next;
                    next += bytes + 15 & ~15;
                    return block;
                },
                free: ()=>{}, said: (_api, detail)=>void said.push(detail), pageOf, classesOf,
                plain: ()=>()=>-7, classes: ()=>base + 0x40, conventions: ()=>base + 0x80,
                page: createMultiBytePage() }, universal);
            const text = base + 0x7000;
            const out = base + 0x7100;
            const count = base + 0x7200;
            const named = (/** @type {string} */ name, category = 0)=>{
                guest.writeAnsi(text, name);
                return table._create_locale.handler([category, text]);
            };
            const at = universal ? { classes: 0, longest: width, page: width + 4 }
                : { classes: width === 8 ? 320 : 200, longest: width === 8 ? 268 : 172, page: 4 };
            const japanese = named('Japanese_Japan.932');
            const german = named('German');
            assert.equal(said.length, 2, 'what is the C locale\'s still is said');
            const [j, g] = [guest.ptr(japanese), guest.ptr(german)];
            assert.deepEqual([guest.u32(j + at.page), guest.u32(j + at.longest)], [932, 2]);
            assert.deepEqual([guest.u32(g + at.page), guest.u32(g + at.longest)], [1252, 1]);
            const classOf = (/** @type {number} */ info, /** @type {number} */ byte)=>
                guest.u16(guest.ptr(info + at.classes) + byte * 2);
            assert.equal(classOf(j, 0x81), 0x8000, 'a lead byte');
            assert.equal(classOf(g, 0xe4), 0x102, 'a letter, lower');
            assert.equal(classOf(g, -1), 0, 'EOF is of no class');
            assert.equal(guest.u32(guest.ptr(german + width) + 4), 1252, 'its multibyte page');
            assert.equal(table.___mb_cur_max_l_func.handler([japanese]), 2);
            assert.equal(guest.ptr(named('German')), g, 'one description a name');
            assert.equal(guest.u32(guest.ptr(named('German', 4)) + at.page), 0,
                'numbers alone are not of the page');

            guest.writeWide(text, '\u65e5a');
            assert.equal(table._wcstombs_l.handler([out, text, 8, japanese]), 3);
            assert.deepEqual([0, 1, 2, 3].map(index=>guest.u8(out + index)), [0x93, 0xfa, 0x61, 0]);
            assert.equal(table._wcstombs_l.handler([out, text, 1, japanese]), 0, 'no half of one');
            assert.equal(table._wcstombs_l.handler([out, text, 8, german]), -1);
            assert.equal(errno.pop(), EILSEQ);
            assert.equal(table._wcstombs_l.handler([out, text, 8, 0]), -7, 'none is the C one');
            assert.equal(table._wcstombs_s_l.handler([count, out, 2, text, 0xffffffff, japanese]),
                STRUNCATE);
            assert.equal(guest.u32(count), 1, 'cut before the character it would halve');
            assert.equal(table._wcstombs_s_l.handler([count, out, 3, text, 8, japanese]), ERANGE);
            // Wine's msvcrt:string: with no buffer too.
            assert.equal(table._wcstombs_s_l.handler([count, 0, 0, text, 1, german]), EILSEQ);
            assert.equal(guest.u32(count), 0);

            guest.setBytes(text, Uint8Array.of(0x93, 0xfa, 0x61, 0));
            assert.equal(table._mbstowcs_l.handler([out, text, 8, japanese]), 2);
            assert.deepEqual([guest.u16(out), guest.u16(out + 2), guest.u16(out + 4)],
                [0x65e5, 0x61, 0]);
            assert.equal(table._mbstowcs_s_l.handler([count, out, 8, text, 1, japanese]), 0);
            assert.deepEqual([guest.u32(count), guest.u16(out + 2)], [2, 0]);
        });
}
