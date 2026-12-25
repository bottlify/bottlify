/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A static control that shows a picture loads it itself as it is made, out of the module it is
 * made for: by its title's name, or by the number a title says behind an 0xFFFF (0xFF in ANSI),
 * whoever makes it - CreateWindowEx in either spelling or a dialog's template.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMessageQueue } from './messages.js';
import { createWindowFunctions } from './windows.js';
import { guestOver } from '../common/guest.fixture.js';
import { testDirectory } from './directory.fixture.js';

const [RT_CURSOR_GROUP, RT_ICON_GROUP, RT_BITMAP, RT_DIALOG] = [12, 14, 2, 5];
const [SS_LEFT, SS_ICON, SS_BITMAP, SS_REALSIZEIMAGE] = [0, 0x03, 0x0e, 0x0800];
const [IMAGE_BITMAP, IMAGE_ICON] = [0, 1];
const STM_GETIMAGE = 0x173;
const [WS_CHILD, WS_POPUP] = [0x40000000, 0x80000000];
const IDI_QUESTION = 32514;
/** Where the fixture's module says each resource's bytes are. */
const RVA = 0x100;
const DIALOG_RVA = 0x800;

/** @param {4 | 8} width */
function setup(width){
    const base = width === 8 ? 2 ** 32 : 0;
    const module = base + 0x400000;
    const guest = guestOver(new Uint8Array(0x410000), width, [], 0, base);
    /** @type {Map<number, any>} */
    const opened = new Map();
    let [next, heap] = [0x10004, base + 0x20000];
    const resources = new Set([`${RT_BITMAP}:101`, `${RT_BITMAP}:BANNER`, `${RT_ICON_GROUP}:102`,
        `${RT_ICON_GROUP}:LOGO`, `${RT_CURSOR_GROUP}:103`, `${RT_DIALOG}:7`]);
    const open = (/** @type {string} */ kind, /** @type {any} */ object)=>{
        next += 4;
        opened.set(next, { kind, ...object });
        return next;
    };
    const fns = /** @type {any} */ (createWindowFunctions(/** @type {any} */ ({
        guest,
        directory: testDirectory(),
        handles: { open, close: ()=>true },
        queue: createMessageQueue(),
        dispatch: ()=>0,
        allocate: (/** @type {number} */ bytes)=>{
            heap += bytes + 15 & ~15;
            return heap - (bytes + 15 & ~15);
        },
        release: ()=>{},
        callerThread: ()=>'the caller',
        park: ()=>({ parked: true }),
        idle: ()=>new Promise(()=>{}),
        /** @param {number} instance @param {number} type @param {number | string} name */
        findResource: (instance, type, name)=>{
            const key = `${type}:${typeof name === 'string' ? name.toUpperCase() : name}`;
            return instance === module && resources.has(key)
                ? { rva: type === RT_DIALOG ? DIALOG_RVA : RVA, size: 0x40, codePage: 0,
                    language: 0 } : null;
        },
        moduleBase: (/** @type {number} */ instance)=>(instance === module ? module : 0),
        bitmapFromDib: (/** @type {number} */ info)=>open('bitmap', { info }),
    })));
    // Past the first 64 KiB, below which a name is an atom.
    const [CLASS, NAME] = [base + 0x11000, base + 0x11100];
    const parent = (()=>{
        guest.writeAnsi(CLASS, 'Static');
        return fns.CreateWindowExA.handler(
            [0, CLASS, 0, WS_POPUP, 0, 0, 200, 200, 0, 0, module, 0]);
    })();
    /** @param {'A' | 'W'} spelling @param {number | string} title @param {number} style */
    const make = (spelling, title, style, instance = module)=>{
        const wide = spelling === 'W';
        guest.setText(CLASS, 'Static', wide);
        if (typeof title === 'string')
        {
            guest.setText(NAME, title, wide);
        }
        else if (wide)
        {
            [0xffff, title, 0].forEach((unit, at)=>guest.set16(NAME + at * 2, unit));
        }
        else
        {
            guest.setBytes(NAME, Uint8Array.of(0xff, title & 0xff, title >>> 8, 0));
        }
        return fns[`CreateWindowEx${spelling}`].handler(
            [0, CLASS, NAME, WS_CHILD | style, 5, 5, 100, 100, parent, 9, instance, 0]);
    };
    /** What the control shows, as what was opened; its handle for a system's icon. */
    const shown = (/** @type {number} */ hwnd, type = IMAGE_BITMAP)=>{
        const image = fns.SendMessageW.handler([hwnd, STM_GETIMAGE, type, 0]);
        return opened.get(image) ?? image;
    };
    return { base, module, guest, fns, make, shown, opened };
}

for (const width of /** @type {const} */ ([4, 8]))
{
    for (const spelling of /** @type {const} */ (['A', 'W']))
    {
        test(`a static made by CreateWindowEx${spelling} loads its picture, ${width * 8}-bit`, ()=>{
            const { module, make, shown, opened } = setup(width);
            for (const title of [101, 'Banner'])
            {
                assert.deepEqual(shown(make(spelling, title, SS_BITMAP)),
                    { kind: 'bitmap', info: module + RVA }, `bitmap ${title}`);
            }
            for (const [title, key] of /** @type {const} */ ([[102, 102], ['logo', 'logo']]))
            {
                assert.deepEqual(shown(make(spelling, title, SS_ICON), IMAGE_ICON),
                    { kind: 'icon', instance: module, name: key }, `icon ${title}`);
            }
            assert.deepEqual(shown(make(spelling, 103, SS_ICON), IMAGE_ICON),
                { kind: 'cursor', instance: module, name: 103 }, 'a cursor where no icon has it');
            assert.equal(shown(make(spelling, 103, SS_ICON | SS_REALSIZEIMAGE), IMAGE_ICON), 0,
                'an icon alone at its real size');
            for (const instance of [0, module])
            {
                assert.equal(shown(make(spelling, IDI_QUESTION, SS_ICON, instance), IMAGE_ICON),
                    IDI_QUESTION, 'the system\'s icon where the module has none');
            }

            const before = opened.size;
            assert.equal(shown(make(spelling, 101, SS_BITMAP, 0)), 0, 'no module, no bitmap');
            assert.equal(shown(make(spelling, 999, SS_BITMAP)), 0, 'not in the module');
            assert.equal(shown(make(spelling, '', SS_BITMAP)), 0, 'no name');
            assert.equal(shown(make(spelling, 'Banner', SS_LEFT)), 0, 'a static of text');
            assert.equal(opened.size, before, 'nothing loaded for them');
        });
    }

    test(`a dialog's statics load by its template's titles, ${width * 8}-bit`, ()=>{
        const { module, guest, fns, shown } = setup(width);
        /** @type {number[]} */
        const words = [];
        const put = (/** @type {number[]} */ ...values)=>words.push(...values);
        const text = (/** @type {string} */ value)=>put(...[...value]
            .map(char=>char.charCodeAt(0)), 0);
        const items = /** @type {const} */ ([[11, SS_BITMAP, 101], [12, SS_BITMAP, 'Banner'],
            [13, SS_ICON, 102], [14, SS_ICON, 103], [15, SS_ICON, IDI_QUESTION],
            [16, SS_LEFT, 'Words']]);
        put(0, 0, 0, 0, items.length, 0, 0, 90, 90, 0, 0, 0);
        for (const [id, style, title] of items)
        {
            put(...words.length % 2 === 0 ? [] : [0]);
            put(style, 0, 0, 0, 0, 0, 10, 10, id, 0xffff, 0x82);
            if (typeof title === 'string')
            {
                text(title);
            }
            else
            {
                put(0xffff, title);
            }
            put(0);
        }
        words.forEach((word, at)=>guest.set16(module + DIALOG_RVA + at * 2, word));
        const dialog = fns.CreateDialogParamW.handler([module, 7, 0, 0x402000, 0]);
        assert.notEqual(dialog, 0);
        const item = (/** @type {number} */ id, type = IMAGE_ICON)=>
            shown(fns.GetDlgItem.handler([dialog, id]), type);
        const bitmap = { kind: 'bitmap', info: module + RVA };
        assert.deepEqual([item(11, IMAGE_BITMAP), item(12, IMAGE_BITMAP)], [bitmap, bitmap]);
        assert.deepEqual(item(13), { kind: 'icon', instance: module, name: 102 });
        assert.deepEqual(item(14), { kind: 'cursor', instance: module, name: 103 });
        assert.equal(item(15), IDI_QUESTION);
        assert.equal(item(16, IMAGE_BITMAP), 0);
    });
}
