/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { HRESULT_CANCELLED, createItemDialogs } from './item-dialog.js';

const [S_OK, S_FALSE, E_UNEXPECTED] = [0, 1, 0x8000ffff | 0];
const [OUT, TEXT, SELF, SINK, PROGRAMS] = [0x100, 0x200, 0x5000, 0x6000, 0x7000];
const [ADD_REF, RELEASE, GET_DISPLAY_NAME] = [1, 2, 5];
const [FILE_OK, FOLDER_CHANGING, FOLDER_CHANGE, TYPE_CHANGE] = [3, 4, 5, 8];
const FOS_PICKFOLDERS = 0x20;
const THREAD = { name: 'the caller' };

/**
 * The item dialogs over a dialog that `person` answers, the program's objects noting each
 * call made of them.
 *
 * @param {(asked: any) => Promise<any>} person @param {(slot: number) => number} [answer]
 */
function machine(person, answer = ()=>S_OK){
    const guest = guestOver(new Uint8Array(0x1000), 8);
    /** @type {any[][]} */
    const called = [];
    /** The shell's items, by pointer. @type {Map<number, string | string[]>} */
    const items = new Map();
    const made = (/** @type {string | string[]} */ of)=>{
        const at = 0x1_0000_0000 + items.size * 16;
        items.set(at, of);
        return at;
    };
    let current = 'C:\\Start';
    const dialogs = createItemDialogs(/** @type {any} */ ({ guest, allocate: ()=>0x40, free: ()=>{},
        callMethod: async(/** @type {number} */ object, /** @type {number} */ slot,
            /** @type {number[]} */ args, /** @type {unknown} */ thread)=>
        {
            assert.equal(thread, THREAD, 'each call is the caller\'s');
            if (object === PROGRAMS && slot === GET_DISPLAY_NAME)
            {
                guest.setText(TEXT, 'C:\\Chosen', true);
                guest.setPtr(args[1], TEXT);
                return S_OK;
            }
            called.push([object, slot, ...args]);
            return answer(slot);
        },
        items: async()=>({ item: made, array: made }), dialog: person,
        files: { currentDirectory: ()=>current,
            setCurrentDirectory: (/** @type {string} */ path)=>{
                current = path;
            }, stat: ()=>({ exists: true, isDirectory: true }) } }));
    const state = { save: true, types: [{ name: 'Text', spec: '*.txt' }, { name: 'All',
        spec: '*.*' }], typeIndex: 1, options: 0, fileName: 'a', title: 'T', okLabel: '',
    nameLabel: '', extension: 'txt', sinks: new Map([[1, SINK]]), controls: new Map(),
    folder: '', defaultFolder: '', results: null, standing: /** @type {any} */ (null) };
    return { guest, called, items, state, dialogs, current: ()=>current,
        show: ()=>dialogs.show(state, 0, ()=>SELF, THREAD) };
}

const CHOSEN = { paths: ['C:\\Chosen\\new.txt'], filter: 1, patterns: ['*.*'], readOnly: false };

test('Show asks a person, the sinks hear of it, and the file chosen is an item', async()=>{
    /** @type {any} */
    let asked = null;
    const m = machine(async given=>{
        asked = given;
        given.told.opened({ folder: ()=>'C:\\Chosen', filter: ()=>1, picked: ()=>[] });
        await given.told.moved();
        await given.told.typed();
        assert.equal(await given.told.accept(CHOSEN), true);
        return CHOSEN;
    });
    assert.equal(await m.dialogs.result(m.state, OUT), E_UNEXPECTED, 'nothing before');
    assert.equal(await m.dialogs.keepFolder(m.state, 'folder', PROGRAMS, THREAD), S_OK);
    assert.equal(await m.show(), S_OK);
    assert.deepEqual([asked.kind, asked.folder, asked.name, asked.filter, asked.title],
        ['save', 'C:\\Chosen', 'a', 0, 'T']);
    assert.equal(asked.extensionOf(['*.*']), 'txt');
    const [folder] = m.items.keys();
    assert.deepEqual(m.called, [[SINK, FOLDER_CHANGING, SELF, folder], [folder, RELEASE],
        [SINK, FOLDER_CHANGE, SELF], [SINK, TYPE_CHANGE, SELF], [SINK, FILE_OK, SELF]],
    'the item made for an event is let go of, the dialog lent to it is not');
    assert.equal(await m.dialogs.result(m.state, OUT), S_OK);
    assert.equal(m.items.get(m.guest.ptr(OUT)), CHOSEN.paths[0]);
    assert.deepEqual([m.state.fileName, m.state.typeIndex, m.current()],
        ['new.txt', 2, 'C:\\Chosen']);
});

test('a sink that refuses the file keeps the dialog up, and Cancel leaves no result', async()=>{
    const m = machine(async given=>{
        assert.equal(await given.told.accept(CHOSEN), false);
        return null;
    }, slot=>(slot === FILE_OK ? S_FALSE : S_OK));
    assert.equal(await m.show(), HRESULT_CANCELLED);
    assert.equal(await m.dialogs.result(m.state, OUT), E_UNEXPECTED);
    assert.equal(m.current(), 'C:\\Start', 'nor a directory');
});

test('several files are an array, and folders are picked where the options say so', async()=>{
    const paths = ['C:\\a', 'C:\\b'];
    const m = machine(async given=>{
        assert.equal(given.kind, 'folder');
        return { ...CHOSEN, paths };
    });
    m.state.options = FOS_PICKFOLDERS;
    await m.show();
    m.state.results = /** @type {any} */ (paths);
    assert.equal(await m.dialogs.result(m.state, OUT), E_UNEXPECTED, 'no one item');
    assert.equal(await m.dialogs.array(paths, OUT), S_OK);
    assert.deepEqual(m.items.get(m.guest.ptr(OUT)), paths);
});

test('a sink is held from Advise to Unadvise', async()=>{
    const m = machine(async()=>null);
    await m.dialogs.hold(SINK, THREAD);
    await m.dialogs.letGo(SINK, THREAD);
    assert.deepEqual(m.called, [[SINK, ADD_REF], [SINK, RELEASE]]);
});
