/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The Vista file dialogs with every address past 4 GiB: no method cuts one or takes it for null.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { processAt, wrongAddresses } from '../../graphics/seam/wide.fixture.js';
import { guestOf, methodsOf, oleEnv, programOf, slotOf } from '../ole32/wide-ole.fixture.js';
import { registerFileDialogClasses } from './itemdialog.js';

/** @typedef {import('../../graphics/seam/wide.fixture.js').WideProcess} WideProcess */
/** @typedef {(process: any, pointer: number, part: (word: number) => number) => unknown} Before */
/** @typedef {(process: any, pointer: number, part: (word: number) => number) => Promise<void>} Later */

const PAST_4_GIB = 2 ** 32 + 0x20000000;
const ABOVE_2_GIB = 0x90000000;
const CLSID_OPEN = '{DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7}';
const CLSID_SAVE = '{C0B4E2F3-BA21-4773-8DBA-335EC946EB8B}';
const IID = { OPEN: '{D57C7288-D4AD-4768-BE02-9D969532D960}',
    SAVE: '{84BCCD23-5FDE-4CDB-AEA4-AF64B83D78AB}',
    SECOND: '{61744FC7-85B5-4791-A9B0-272276309B13}',
    CUSTOMIZE: '{E6FDD21A-163F-4975-9C8C-A69F1BA37034}',
    BROWSER: '{C8AD25A1-3294-41EE-8165-71174BD01C57}',
    EVENTS: '{361BBDC7-E6EE-4E13-BE58-58E2240C810F}',
    WINDOW: '{00000114-0000-0000-C000-000000000046}',
    SITE: '{FC4801A3-2BA9-11CF-A229-00AA003D7352}',
    SERVICES: '{6D5140C1-7436-11CE-8034-00AA006009FA}' };
const FRAME_BROWSER = '{000214F1-0000-0000-C000-000000000046}';

/** One of a dialog's interfaces. @param {string} iid @param {string} [clsid] */
const dialog = (iid, clsid = CLSID_OPEN)=>(/** @type {WideProcess} */ process)=>{
    const { ole } = oleEnv(process);
    if (!ole.registry.isRegistered(CLSID_OPEN))
    {
        const { guest, call: callGuest } = programOf(process);
        registerFileDialogClasses(ole.registry, { guest, allocate: ole.heap.allocate,
            publish: ole.publish, callMethod: (object, slot, args)=>
                callGuest(guest.method(object, slot), [object, ...args]) });
    }
    return ole.publish(ole.registry.create(clsid), iid);
};
const call = async(/** @type {any} */ process, /** @type {number} */ on,
    /** @type {string} */ name, /** @type {number[]} */ ...args)=>
    assert.equal(await process.call(on, slotOf(process, on, name), args) | 0, 0, name);
/** A control of the kind made first, with one item chosen in it. @type {Later} */
const box = async(process, on)=>{
    await call(process, on, 'AddComboBox', 1);
    await call(process, on, 'AddControlItem', 1, 1, 0);
    await call(process, on, 'SetSelectedControlItem', 1, 1);
};
/** A name in the program's memory, kept as the file's. @type {Later} */
const named = async(process, on)=>{
    const at = process.allocateFar(16);
    guestOf(process).writeWide(at, 'a.txt');
    await call(process, on, 'SetFileName', at);
};
const files = { given: { SetFileTypes: [[1, null]] }, before: { GetFileName: named } };

const interfaceOf = (/** @type {string} */ called, /** @type {(process: any) => any} */ make,
    /** @type {import('../ole32/wide-ole.fixture.js').Calls} */ more = {})=>
    methodsOf(processAt(8, PAST_4_GIB), called, make, more);
const INTERFACES = [
    interfaceOf('IFileOpenDialog', dialog(IID.OPEN), files),
    interfaceOf('IFileSaveDialog', dialog(IID.SAVE, CLSID_SAVE), files),
    interfaceOf('IFileDialog2', dialog(IID.SECOND), files),
    interfaceOf('IFileDialogCustomize', dialog(IID.CUSTOMIZE), { before: {
        GetControlState: box, GetEditBoxText: box, GetCheckButtonState: box,
        GetControlItemState: box, GetSelectedControlItem: box, SetControlLabel: box,
        SetEditBoxText: box, SetControlItemText: box,
        AddControlItem: (process, on)=>call(process, on, 'AddComboBox', 1) } }),
    interfaceOf('ICommDlgBrowser3', dialog(IID.BROWSER), {
        only: ['GetViewFlags', 'GetCurrentFilter'], given: { GetCurrentFilter: [[null, 8]] } }),
    interfaceOf('IOleWindow', dialog(IID.WINDOW)),
    interfaceOf('IObjectWithSite', dialog(IID.SITE), { before: {
        GetSite: (process, on)=>call(process, on, 'SetSite', process.allocateFar(8)) } }),
    interfaceOf('IServiceProvider', dialog(IID.SERVICES), { before: {
        QueryService: (process, _, part)=>{
            guestOf(process).setGuid(part(0), FRAME_BROWSER);
            guestOf(process).setGuid(part(1), IID.EVENTS);
        } } }),
];
/** Arguments no method reads, and why. @type {Record<string, string>} */
const UNREAD = Object.fromEntries([
    ...['IFileOpenDialog', 'IFileSaveDialog', 'IFileDialog2'].flatMap(one=>
        ['SetDefaultFolder psi', 'SetFolder psi', 'AddPlace psi', 'GetResult ppsi',
            'SetFilter pFilter', 'Advise pfde'].map(argument=>[`${one}.${argument}`,
            'nobody is shown the dialog: a folder, a filter and a listener are taken, no more'])),
    ...['SetSaveAsItem psi', 'SetProperties pStore', 'SetCollectedProperties pList',
        'ApplyProperties psi', 'ApplyProperties pStore', 'ApplyProperties pSink'].map(argument=>
        [`IFileSaveDialog.${argument}`, 'nothing is saved, so no property is written']),
    ...['SetCancelButtonLabel pszLabel', 'SetNavigationRoot psi'].map(argument=>
        [`IFileDialog2.${argument}`, 'nobody is shown the dialog']),
]);

test('no method of the file dialogs cuts an address past 4 GiB, or takes one for null', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 8,
        PAST_4_GIB)).wrong, []);
});

test('the site a dialog is given is held, handed back, and let go of with the dialog', async()=>{
    for (const [width, base] of /** @type {[4 | 8, number][]} */ ([[4, ABOVE_2_GIB],
        [8, PAST_4_GIB]]))
    {
        const process = processAt(width, base);
        const guest = guestOf(process);
        const held = dialog(IID.SITE)(process);
        const [iid, out, site] = [16, 8, 8].map(process.allocateFar);
        const getSite = async()=>await process.call(held, slotOf(process, held, 'GetSite'),
            [iid, out]) | 0;
        assert.equal(await getSite(), 0x80004005 | 0, 'E_FAIL: none yet');
        await call(process, held, 'SetSite', site);
        assert.equal(await getSite(), 0);
        assert.equal(guest.ptr(out), site);
        await call(process, held, 'SetSite', 0);
        assert.equal(await getSite(), 0x80004005 | 0);
        assert.equal(guest.ptr(out), 0);
        // The last Release lets go of a site still held, before the dialog is gone.
        await call(process, held, 'SetSite', site);
        process.seen.clear();
        assert.equal(await process.call(held, 2, []) | 0, 0);
        assert.ok(process.seen.has(site));
        process.end();
    }
});

test('IFileDialog2\'s own methods stand after all of IFileDialog\'s, SetFilter the last', ()=>{
    const process = processAt(8, PAST_4_GIB);
    const second = dialog(IID.SECOND)(process);
    // shobjidl.h: IUnknown's three, Show, IFileDialog's twenty-three, IFileDialog2's two.
    assert.deepEqual(['Show', 'SetFilter', 'SetCancelButtonLabel', 'SetNavigationRoot']
        .map(name=>slotOf(process, second, name)), [3, 26, 27, 28]);
    process.end();
});

test('a 32-bit program\'s pointers above 2 GiB are its own', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 4,
        ABOVE_2_GIB)).wrong, []);
});
