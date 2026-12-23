/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What stands behind IFileOpenDialog and IFileSaveDialog: Show asks a person through the one
 * file dialog, the program's IFileDialogEvents hear of it, and what was chosen is handed out
 * as shell items. The COM tables are in itemdialog.js.
 */

import { extensionFor, filtersOf, splitPath, startOf } from './file-choice.js';

const S_OK = 0;
const E_FAIL = 0x80004005 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_UNEXPECTED = 0x8000ffff | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
/** HRESULT_FROM_WIN32(ERROR_CANCELLED): the dialog left without a choice. */
export const HRESULT_CANCELLED = 0x800704c7 | 0;

const FOS_OVERWRITEPROMPT = 0x00000002;
const FOS_NOCHANGEDIR = 0x00000008;
const FOS_PICKFOLDERS = 0x00000020;
const FOS_NOVALIDATE = 0x00000100;
const FOS_ALLOWMULTISELECT = 0x00000200;
const FOS_PATHMUSTEXIST = 0x00000800;
const FOS_FILEMUSTEXIST = 0x00001000;
const FOS_CREATEPROMPT = 0x00002000;
const FOS_NOREADONLYRETURN = 0x00008000;
const FOS_FORCESHOWHIDDEN = 0x10000000;

/** IUnknown's and IShellItem's slots used here. */
const ADD_REF = 1;
const RELEASE = 2;
const GET_DISPLAY_NAME = 5;
const SIGDN_FILESYSPATH = 0x80058000 | 0;
/** IFileDialogEvents' slots. */
const EVENT = Object.freeze({ fileOk: 3, folderChanging: 4, folderChange: 5, selectionChange: 6,
    typeChange: 8 });

/**
 * @typedef {(object: number, slot: number, args: number[], thread: unknown)
 *     => Promise<number>} Call
 */
/**
 * `items`: the shell's, once its code is here. `callMethod`: a method of the program's object.
 *
 * @typedef {{ guest: import('../common/guest.js').Guest, allocate: (bytes: number) => number,
 *     free: (address: number) => void, files: import('../kernel32/files.js').FileSystem,
 *     callMethod: Call, items: () => ShellItems | Promise<ShellItems>,
 *     dialog: ReturnType<typeof import('./file-dialog.js').createFileDialog> | null,
 *     unattended?: boolean, divergence?: (api: string, detail: string) => void }} ItemHost
 */

/** @typedef {{ item: (path: string) => number, array: (paths: string[]) => number }} ShellItems */

/** @param {ItemHost} host */
export function createItemDialogs(host){
    const { guest, files } = host;
    /** The folder a file was last chosen in. */
    let last = '';

    /**
     * The path of an item of the program's, or null for one that is no file's.
     *
     * @param {number} item  An IShellItem. @param {unknown} thread
     */
    const pathOf = async(item, thread)=>{
        const out = host.allocate(8);
        try
        {
            guest.fill(out, 0, 8);
            const answer = await host.callMethod(item, GET_DISPLAY_NAME, [SIGDN_FILESYSPATH, out],
                thread);
            const text = guest.ptr(out);
            if ((answer | 0) < 0 || text === 0)
            {
                return null;
            }
            const path = guest.wstr(text, 0x10000);
            host.free(text);
            return path;
        }
        finally
        {
            host.free(out);
        }
    };

    /** An item of a path into `out`. @param {string | undefined} path @param {number} out */
    const answerItem = async(path, out)=>{
        if (out === 0)
        {
            return E_INVALIDARG;
        }
        const pointer = path === undefined ? 0 : (await host.items()).item(path);
        guest.setPtr(out, pointer);
        return path === undefined ? E_FAIL : pointer === 0 ? E_OUTOFMEMORY : S_OK;
    };

    return {
        /** Advise's reference on a sink: the program lets go of its own. */
        hold: (/** @type {number} */ sink, /** @type {unknown} */ thread)=>
            host.callMethod(sink, ADD_REF, [], thread).then(()=>S_OK),
        /** Unadvise's end of it. */
        letGo: (/** @type {number} */ sink, /** @type {unknown} */ thread)=>
            host.callMethod(sink, RELEASE, [], thread).then(()=>S_OK),

        /**
         * A folder the program names, kept under `key` of the dialog's state.
         *
         * @param {any} state @param {'folder' | 'defaultFolder'} key @param {number} item
         * @param {unknown} thread
         */
        async keepFolder(state, key, item, thread){
            const path = item === 0 ? null : await pathOf(item, thread);
            state[key] = path ?? '';
            if (key === 'folder' && path !== null)
            {
                await state.standing?.show(path);
            }
            return S_OK;
        },

        /** SetSaveAsItem: where it is and its name. @param {any} state @param {number} item @param {unknown} thread */
        async saveAs(state, item, thread){
            const path = await pathOf(item, thread);
            if (path !== null)
            {
                [state.folder, state.fileName] = splitPath(path);
            }
            return S_OK;
        },

        /** GetFolder: the one shown, or to be shown. @param {any} state @param {number} out */
        folder: (state, out)=>answerItem(state.standing?.folder()
            || state.folder || state.defaultFolder || undefined, out),

        /** GetCurrentSelection: what is chosen in the list. @param {any} state @param {number} out */
        selection: (state, out)=>answerItem(state.standing?.picked()[0], out),

        /** GetResult: the one file chosen. @param {any} state @param {number} out */
        result: (state, out)=>(out === 0 ? E_INVALIDARG
            // Nothing chosen, or several, leaves the pointer as it was.
            : state.results?.length === 1 ? answerItem(state.results[0], out) : E_UNEXPECTED),

        /** An array of paths into `out`. @param {string[] | null} paths @param {number} out */
        async array(paths, out){
            const pointer = paths?.length ? (await host.items()).array(paths) : 0;
            guest.setPtr(out, pointer);
            return pointer === 0 ? E_FAIL : S_OK;
        },

        /**
         * Show.
         *
         * @param {any} state  The dialog's, as itemdialog.js makes it. @param {number} owner
         * @param {() => number} self  Its own IFileDialog, lent to an event.
         * @param {unknown} thread @returns {Promise<number>}
         */
        async show(state, owner, self, thread){
            const api = `${state.save ? 'IFileSaveDialog' : 'IFileOpenDialog'}::Show`;
            if (host.unattended || !host.dialog)
            {
                host.divergence?.(api, `nobody to choose a file: cancelled ("${state.title}")`);
                return HRESULT_CANCELLED;
            }
            if (state.controls.size > 0)
            {
                host.divergence?.(api, 'the controls the program added are not shown');
            }
            /** @param {number} bit */
            const has = bit=>(state.options & bit) !== 0;
            /**
             * An event told to every sink; the first answer that is not S_OK.
             *
             * @param {number} slot @param {() => Promise<number[]>} [more]
             */
            const tell = async(slot, more = async()=>[])=>{
                for (const sink of [...state.sinks.values()])
                {
                    // The dialog is lent to the event; an item made for it is let go of.
                    const made = await more();
                    const answer = await host.callMethod(sink, slot, [self(), ...made], thread)
                        | 0;
                    for (const item of made.filter(pointer=>pointer !== 0))
                    {
                        await host.callMethod(item, RELEASE, [], thread);
                    }
                    if (answer !== S_OK)
                    {
                        return answer;
                    }
                }
                return S_OK;
            };
            const current = files.currentDirectory();
            const filters = filtersOf((state.types ?? []).flatMap(
                (/** @type {{ name: string, spec: string }} */ { name, spec })=>[name, spec]));
            const start = startOf(files, { name: '', directory: state.folder || last
                || state.defaultFolder });
            state.results = null;
            const chosen = await host.dialog({
                thread,
                kind: has(FOS_PICKFOLDERS) ? 'folder' : state.save ? 'save' : 'open',
                owner, title: state.title, okLabel: state.okLabel, nameLabel: state.nameLabel,
                folder: start.folder, name: state.fileName ?? '',
                filters, filter: Math.max(0, Math.min(state.typeIndex, filters.length) - 1),
                extensionOf: patterns=>extensionFor(state.extension.replace(/^\./, ''), patterns),
                multiple: has(FOS_ALLOWMULTISELECT), pathMustExist: has(FOS_PATHMUSTEXIST),
                fileMustExist: has(FOS_FILEMUSTEXIST) && !state.save,
                createPrompt: has(FOS_CREATEPROMPT), overwritePrompt: has(FOS_OVERWRITEPROMPT),
                writable: has(FOS_NOREADONLYRETURN), anyName: has(FOS_NOVALIDATE),
                showHidden: has(FOS_FORCESHOWHIDDEN), readOnly: null,
                told: {
                    opened: dialog=>{
                        state.standing = dialog;
                    },
                    moved: async()=>{
                        // The program's refusal of a folder comes before it is entered on Windows.
                        await tell(EVENT.folderChanging, async()=>[
                            (await host.items()).item(state.standing.folder())]);
                        await tell(EVENT.folderChange);
                    },
                    picked: ()=>tell(EVENT.selectionChange),
                    typed: ()=>{
                        state.typeIndex = state.standing.filter() + 1;
                        return tell(EVENT.typeChange);
                    },
                    accept: async({ paths })=>{
                        state.results = paths;
                        state.fileName = splitPath(paths[0])[1];
                        const kept = await tell(EVENT.fileOk) === S_OK;
                        state.results = kept ? paths : null;
                        return kept;
                    },
                },
            });
            state.standing = null;
            if (chosen === null || chosen === 'not made')
            {
                state.results = null;
                return chosen === null ? HRESULT_CANCELLED : E_FAIL;
            }
            state.typeIndex = chosen.filter === null || filters.length === 0 ? state.typeIndex
                : chosen.filter + 1;
            [last] = splitPath(chosen.paths[0]);
            files.setCurrentDirectory(has(FOS_NOCHANGEDIR) ? current : last);
            return S_OK;
        },
    };
}
