/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Shell.Application (shldisp.h): the folders of the volume, what is in them and
 * where their shortcuts lead, as a script or a setup reads them, and a program
 * started by name. What Explorer's own windows are asked for is declared and refused.
 */

import { createAutomation, refusal } from '../common/automation.js';
import { decodeShellLink, writeShellLink } from '../common/shell-link.js';
import { VT_BSTR, VT_EMPTY, VT_ERROR } from '../oleaut32/vartypes.js';
import { wholeAddress } from '../../../system/address.js';
import {
    CONTROL_PANEL, MY_COMPUTER, SFGAO_FOLDER, SHCONTF_FOLDERS, SHCONTF_NONFOLDERS,
    createNamespaceItems, parentOf,
} from './namespace.js';

export const CLSID_SHELL = '{13709620-C279-11CE-A49E-444553540000}';

const IID = Object.freeze({
    shell: '{A4C6892C-3BA9-11D2-9DEA-00C04FB16162}',
    folder: '{A7AE5F64-C4D7-4D7F-9307-4D24EE54B841}',
    items: '{EAA7C309-BBEC-49D5-821D-64D966CB667F}',
    item: '{EDC817AA-92B8-11D1-B075-00C04FC33AA5}',
    link: '{317EE249-F12E-11D2-B1E4-00C04F8EEB3E}',
});
/** The interfaces each of those begins with, whose names answer it too. */
const EARLIER = Object.freeze({
    shell: ['{D8F015C0-C278-11CE-A49E-444553540000}'],
    folder: ['{F0D2D8EF-3890-11D2-BF8B-00C04FB93661}', '{BBCBDE60-C3FF-11CE-8350-444553540000}'],
    items: ['{C94F0AD0-F363-11D2-A327-00C04F8EEC7F}', '{744129E0-CBE5-11CE-8350-444553540000}'],
    item: ['{FAC32C80-CBE4-11CE-8350-444553540000}'],
    link: ['{88A05C00-F000-11CE-8350-444553540000}'],
});

const E_NOTIMPL = 0x80004001 | 0;
const E_ACCESSDENIED = 0x80070005 | 0;
const SW_SHOWNORMAL = 1;
const DISPID_NEWENUM = -4;
/** ShellSpecialFolderConstants' folders that are none of the volume's. */
const VIRTUAL_FOLDERS = new Map([
    [0x03, CONTROL_PANEL], [0x04, '::{2227A280-3AEA-1069-A2DE-08002B30309D}'],
    [0x0a, '::{645FF040-5081-101B-9F08-00AA002F954E}'], [0x11, MY_COMPUTER],
    [0x12, '::{208D2C60-3AEA-1069-A2D7-08002B30309D}'],
]);
/** Those of them the namespace has nothing in, by what a person sees. */
const EMPTY_FOLDERS = new Map([
    ['::{2227A280-3AEA-1069-A2DE-08002B30309D}', 'Printers and Faxes'],
    ['::{645FF040-5081-101B-9F08-00AA002F954E}', 'Recycle Bin'],
    ['::{208D2C60-3AEA-1069-A2D7-08002B30309D}', 'My Network Places'],
]);
/** The file types whose extension the shell never shows. */
const NEVER_SHOWN = /\.(?:lnk|url|pif)$/i;

/** @typedef {import('./namespace.js').NamespaceItem} NamespaceItem */
/** @typedef {import('../common/automation.js').Given} Given */
/** @template S @typedef {import('../common/automation.js').Member<S>} Member */
/** @typedef {{ text: string, application: any }} FolderState  `application`: its own Shell. */
/** @typedef {{ folder: any, items: NamespaceItem[] }} ItemsState  `folder`: the object listed. */
/** @typedef {{ folder: any, text: string }} ItemState */
/** @typedef {{ folder: any, path: string, fields: import('../common/shell-link.js').ShellLink }}
 *     LinkState */

/**
 * Members with the DISPIDs their type library gives them: 0x60020000 and on, by
 * their place in the interface that first has them, but for those with one of their own.
 *
 * @param {number} depth  2 for an interface of IDispatch's, one more for each it is past that.
 * @param {(Omit<Member<any>, 'id'> & { id?: number })[]} members
 * @returns {Member<any>[]}
 */
const numbered = (depth, members)=>{
    let place = 0;
    return members.map(member=>{
        const id = 0x60000000 + depth * 0x10000 + place;
        place += member.put === undefined ? 1 : 2;
        return { id, ...member };
    });
};

/** @typedef {import('./namespace.js').NamespaceVolume & import('../common/shell-link.js').LinkVolume
 *     & { open: Function, read: Function, close: Function }} ShellVolume */
/**
 * `folderOf`: where a CSIDL's folder is, null for none; `execute`: ShellExecuteW.
 *
 * @typedef {import('../common/automation.js').AutomationHost & { volume: ShellVolume,
 *     registry: { registerClass: (clsid: string, factory: () => any) => void,
 *         create: (clsid: string) => any },
 *     folderOf: (csidl: number) => string | null,
 *     execute: (args: number[], thread?: unknown) => any }} ShellAutomationHost
 */

/** @param {ShellAutomationHost} host */
export function registerShellAutomation(host){
    const { volume, com } = host;
    const automation = createAutomation(host);
    const names = createNamespaceItems(volume, ()=>host.folderOf(0x05));

    /**
     * What is at a place, null for nothing and for a name the volume refuses.
     *
     * @param {string} text @returns {NamespaceItem | null}
     */
    const itemAt = text=>{
        const virtual = EMPTY_FOLDERS.get(text);
        if (virtual !== undefined)
        {
            return { text, name: virtual, attributes: SFGAO_FOLDER };
        }
        try
        {
            return names.itemFor(text);
        }
        catch (e){
            if (e && typeof e === 'object' && 'code' in e)
            {
                return null;
            }
            throw e;
        }
    };
    const isFolder = (/** @type {NamespaceItem | null} */ found)=>found !== null
        && (found.attributes & SFGAO_FOLDER) !== 0;
    /** An item below a folder by a name with no `.` or `..` in it. */
    const below = (/** @type {string} */ folder, /** @type {any} */ name)=>(!name
        || folder.startsWith('::') || /^[\\/]|:|(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(name) ? null
        : itemAt(names.join(folder, String(name).replace(/\//g, '\\'))));

    /** A file whole, null where it cannot be opened. */
    const read = async(/** @type {string} */ path)=>{
        const node = volume.open(path, { read: true, shareRead: true, shareWrite: true });
        if (!node)
        {
            return null;
        }
        try
        {
            return await volume.read(node, 0, /** @type {any} */ (volume.stat(path))?.size ?? 0);
        }
        finally
        {
            volume.close(node);
        }
    };
    /** ShellExecuteW, an empty argument none. @param {string[]} given @param {number} show */
    const execute = async(given, show)=>{
        const texts = given.map(text=>{
            const at = text === '' ? 0 : wholeAddress(com.allocate(2 * text.length + 2));
            if (at !== 0)
            {
                com.guest.W.write(at, text);
            }
            return at;
        });
        try
        {
            await host.execute([0, ...texts, show], com.callerThread?.());
        }
        finally
        {
            texts.filter(Boolean).forEach(at=>com.free(at));
        }
    };

    /** Another object kept while this one is. */
    const keeping = (/** @type {any} */ object)=>{
        object.addRef();
        return ()=>void object.release();
    };
    /** @type {Pick<Member<any>, 'name' | 'type'>} */
    const application = { name: 'Application', type: 'object' };
    /** @type {Pick<Member<any>, 'name' | 'type'>} */
    const parent = { name: 'Parent', type: 'object' };
    /** A folder's own Shell, one for as long as it is there, and what is in it answers with. */
    const applicationOf = (/** @type {any} */ object)=>{
        object.state.application ??= host.registry.create(CLSID_SHELL);
        return shell.refer(object.state.application);
    };

    const folderAt = (/** @type {string} */ text)=>{
        /** @type {FolderState} */
        const state = { text, application: null };
        return folder.hand(state, ()=>state.application?.release());
    };
    const itemOf = (/** @type {any} */ object, /** @type {string} */ text)=>
        item.hand({ folder: object, text }, keeping(object));

    /** @type {any} */
    const shell = automation.dual('IShellDispatch2', IID.shell, [...numbered(2, [
        { ...application, get: (_state, object)=>shell.refer(object) },
        { ...parent, get: (_state, object)=>shell.refer(object) },
        { name: 'NameSpace', takes: ['value'], gives: 'object',
            /** A path whole, or a ShellSpecialFolderConstants. */
            call: (_state, /** @type {Given} */ { value })=>{
                const text = typeof value === 'number'
                    ? VIRTUAL_FOLDERS.get(value) ?? host.folderOf(value)
                    : typeof value === 'string' && /^(?:[a-z]:[\\/]|::)/i.test(value)
                        ? names.parsingName(value).replace(/\//g, '\\')
                            .replace(/(?<!:)\\+$/, '') : null;
                return text !== null && isFolder(itemAt(text)) ? folderAt(text) : 0;
            } },
        { name: 'BrowseForFolder', takes: ['long', 'text', 'long', 'value'], optional: 1,
            gives: 'object' },
        { name: 'Windows', gives: 'object' },
        { name: 'Open', takes: ['value'] }, { name: 'Explore', takes: ['value'] },
        ...['MinimizeAll', 'UndoMinimizeALL', 'FileRun', 'CascadeWindows', 'TileVertically',
            'TileHorizontally', 'ShutdownWindows', 'Suspend', 'EjectPC', 'SetTime',
            'TrayProperties', 'Help', 'FindFiles', 'FindComputer', 'RefreshMenu']
            .map(name=>({ name })),
        { name: 'ControlPanelItem', takes: ['text'] },
    ]), ...numbered(3, [
        { name: 'IsRestricted', takes: ['text', 'text'], gives: 'long' },
        { name: 'ShellExecute', takes: ['text', 'value', 'value', 'value', 'value'], optional: 4,
            call: async(_state, file, /** @type {Given[]} */ ...given)=>{
                const [args, folderName, verb] = given.map(({ vt, value })=>(vt === VT_BSTR
                    ? value : ''));
                const show = given[3].value;
                await execute([verb, file ?? '', args, folderName],
                    typeof show === 'number' ? show : SW_SHOWNORMAL);
            } },
        { name: 'FindPrinter', takes: ['text', 'text', 'text'], optional: 3 },
        { name: 'GetSystemInformation', takes: ['text', 'variant'] },
        { name: 'ServiceStart', takes: ['text', 'value', 'variant'] },
        { name: 'ServiceStop', takes: ['text', 'value', 'variant'] },
        { name: 'IsServiceRunning', takes: ['text', 'variant'] },
        { name: 'CanStartStopService', takes: ['text', 'variant'] },
        { name: 'ShowBrowserBar', takes: ['text', 'value', 'variant'] },
    ])], EARLIER.shell);

    /** @type {any} */
    const folder = automation.dual('Folder3', IID.folder, [...numbered(2, [
        { id: 0, name: 'Title', type: 'text', get: ({ text })=>itemAt(text)?.name ?? '' },
        { ...application, get: (_state, object)=>applicationOf(object) },
        { ...parent, get: ()=>{ throw refusal(E_NOTIMPL); } },
        { name: 'ParentFolder', type: 'object', get: ({ text })=>{
            const above = parentOf(text);
            return above ? folderAt(above) : 0;
        } },
        { name: 'Items', gives: 'object', call: ({ text }, object)=>items.hand({ folder: object,
            items: EMPTY_FOLDERS.has(text) || !itemAt(text) ? []
                : names.childrenOf(text, SHCONTF_FOLDERS | SHCONTF_NONFOLDERS) },
        keeping(object)) },
        { name: 'ParseName', takes: ['text'], gives: 'object', call: ({ text }, name, object)=>{
            const found = below(text, name);
            return found ? itemOf(object, found.text) : 0;
        } },
        { name: 'NewFolder', takes: ['text', 'value'], optional: 1 },
        { name: 'MoveHere', takes: ['value', 'value'], optional: 1 },
        { name: 'CopyHere', takes: ['value', 'value'], optional: 1 },
        { name: 'GetDetailsOf', takes: ['value', 'long'], gives: 'text' },
    ]), ...numbered(3, [
        { name: 'Self', type: 'object', get: ({ text }, object)=>itemOf(object, text) },
        { name: 'OfflineStatus', type: 'long' }, { name: 'Synchronize' },
        { id: 1, name: 'HaveToShowWebViewBarricade', type: 'flag', get: ()=>false },
        { name: 'DismissedWebViewBarricade' },
    ]), { id: 2, name: 'ShowWebViewBarricade', type: 'flag', get: ()=>false, put: null },
    ], EARLIER.folder);

    /** What was in the folder when it was asked, while the folder is there. */
    const listed = (/** @type {ItemsState} */ { folder: object, items: found })=>
        (itemAt(object.state.text) ? found : []);
    /** @type {any} */
    const items = automation.dual('FolderItems3', IID.items, [...numbered(2, [
        { name: 'Count', type: 'long', get: state=>listed(state).length },
        { ...application, get: ({ folder: object })=>applicationOf(object) },
        { ...parent, get: ()=>{ throw refusal(E_NOTIMPL); } },
        { name: 'Item', takes: ['value'], optional: 1, gives: 'object',
            /** By its place, or by its name as it is now; the folder itself for none. */
            call: (state, /** @type {Given} */ { vt, value })=>{
                const { folder: object } = state;
                if (vt === VT_ERROR)
                {
                    return itemOf(object, object.state.text);
                }
                if (vt === VT_EMPTY || typeof value !== 'number' && typeof value !== 'string')
                {
                    throw refusal(E_NOTIMPL);
                }
                const found = typeof value === 'number' ? listed(state)[value]
                    : below(object.state.text, value);
                return found ? itemOf(object, found.text) : 0;
            } },
        { id: DISPID_NEWENUM, name: '_NewEnum', gives: 'unknown', call: state=>
            automation.enumerate(listed(state).map(({ text })=>()=>itemOf(state.folder, text))) },
    ]), ...numbered(3, [{ name: 'InvokeVerbEx', takes: ['value', 'value'], optional: 2 }]),
    ...numbered(4, [{ name: 'Filter', takes: ['long', 'text'] },
        { id: 0, name: 'Verbs', type: 'object' }])], EARLIER.items);

    const isLink = (/** @type {ItemState} */ { text })=>/\.lnk$/i.test(text)
        && !isFolder(itemAt(text));
    /** @type {any} */
    const item = automation.dual('FolderItem2', IID.item, [...numbered(2, [
        { ...application, get: ({ folder: object })=>applicationOf(object) },
        { ...parent, get: ({ folder: object })=>folder.refer(object) },
        { id: 0, name: 'Name', type: 'text', put: null, get: ({ text })=>
            (itemAt(text)?.name ?? text.split('\\').pop() ?? '').replace(NEVER_SHOWN, '') },
        { name: 'Path', type: 'text', get: ({ text })=>text },
        { name: 'GetLink', type: 'object', get: async state=>{
            const bytes = isLink(state) ? await read(state.text) : null;
            const fields = bytes ? decodeShellLink(bytes) : null;
            if (!fields)
            {
                throw refusal(E_NOTIMPL);
            }
            return link.hand({ folder: state.folder, path: state.text, fields },
                keeping(state.folder));
        } },
        { name: 'GetFolder', type: 'object', get: ({ text })=>{
            if (!isFolder(itemAt(text)))
            {
                throw refusal(E_NOTIMPL);
            }
            return folderAt(text);
        } },
        { name: 'IsLink', type: 'flag', get: isLink },
        { name: 'IsFolder', type: 'flag', get: ({ text })=>isFolder(itemAt(text)) },
        { name: 'IsFileSystem', type: 'flag', get: ({ text })=>!text.startsWith('::') },
        { name: 'IsBrowsable', type: 'flag', get: ()=>false },
        { name: 'ModifyDate', type: 'date', put: null },
        { name: 'Size', type: 'long', get: ({ text })=>(text.startsWith('::') ? 0
            : /** @type {any} */ (volume.stat(text))?.size ?? 0) },
        { name: 'Type', type: 'text' }, { name: 'Verbs', gives: 'object' },
        { name: 'InvokeVerb', takes: ['value'], optional: 1 },
    ]), ...numbered(3, [{ name: 'InvokeVerbEx', takes: ['value', 'value'], optional: 2 },
        { name: 'ExtendedProperty', takes: ['text', 'variant'] }])], EARLIER.item);

    /** A field of the shortcut, kept until it is saved. */
    const field = (/** @type {string} */ name, /** @type {'text' | 'long'} */ type,
        /** @type {string} */ key)=>({ name, type,
        get: (/** @type {any} */ { fields })=>fields[key],
        put: (/** @type {any} */ { fields }, /** @type {any} */ value)=>{
            fields[key] = value ?? '';
        } });
    /** @type {any} */
    const link = automation.dual('IShellLinkDual2', IID.link, [...numbered(2, [
        field('Path', 'text', 'target'), field('Description', 'text', 'description'),
        field('WorkingDirectory', 'text', 'workingDirectory'),
        field('Arguments', 'text', 'arguments'), field('Hotkey', 'long', 'hotkey'),
        field('ShowCommand', 'long', 'showCommand'),
        { name: 'Resolve', takes: ['long'] },
        { name: 'GetIconLocation', takes: ['unknown'], gives: 'long' },
        { name: 'SetIconLocation', takes: ['text', 'long'], call: ({ fields }, path, index)=>{
            fields.iconLocation = path ?? '';
            fields.iconIndex = index;
        } },
        { name: 'Save', takes: ['value'], optional: 1,
            call: ({ path, fields }, /** @type {Given} */ { value })=>{
                // The id list and the blocks are of what the link named as it was read.
                if (!writeShellLink(volume, typeof value === 'string' ? value : path, {
                    ...fields, idList: null, blocks: [] }))
                {
                    throw refusal(E_ACCESSDENIED);
                }
            } },
    ]), ...numbered(3, [{ name: 'Target', type: 'object',
        get: ({ folder: object, fields })=>(fields.target && itemAt(fields.target)
            ? itemOf(object, fields.target) : 0) }])], EARLIER.link);

    host.registry.registerClass(CLSID_SHELL, ()=>({ interfaces: [shell.descriptor], state: {} }));
}
