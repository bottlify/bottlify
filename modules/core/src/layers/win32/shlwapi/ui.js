/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The shell's helpers over menus, windows, counters and the machine: each is
 * a few of user32's, gdi32's, kernel32's or ole32's own calls, made with the
 * caller's handles, so what the program reads back through those libraries is
 * what these did.
 */

import { passedOn, wholeAddress } from '../common/pointers.js';
import { signedAll } from '../../../system/signature.js';

const MF_BYPOSITION = 0x400;
const MF_ENABLED = 0x0;
const MF_GRAYED = 0x1;
const MF_CHECKED = 0x8;
const MF_UNCHECKED = 0x0;
const MIIM_SUBMENU = 0x4;
const MENUITEMINFO_SIZE = 48;
const GW_HWNDNEXT = 2;
const GW_CHILD = 5;
const ETO_OPAQUE = 0x2;
const BITSPIXEL = 12;
const PLANES = 14;
const HWND_BROADCAST = 0xffff;
const SMTO_ABORTIFHUNG = 0x2;
const WAIT_OBJECT_0 = 0;
const SEMAPHORE_MOST = 0x7fffffff;
const E_FAIL = 0x80004005 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const S_OK = 0;
/** WhichPlatform's answer for a shell integrated with the browser, every NT from 2000. */
const PLATFORM_INTEGRATED = 3;

/**
 * IsOS's questions a workstation says yes to, by the versions that do:
 * NT always, 2000 and later from 2000, a Professional (OS_PROFESSIONAL, and
 * OS_WIN2000PRO, which the documentation sends to it) from 2000. NT 4 and
 * later and XP and later are yes on XP and no from Vista on, where the
 * documentation has both always FALSE (decisions.md A262). The rest -
 * Windows 9x's, the servers', terminal and embedded editions, Home, a domain,
 * WOW64 - are no here.
 *
 * @type {ReadonlyMap<number, [number, number]>}  OS_* -> [from, before], each
 *     major * 0x100 + minor
 */
const OS_YES = new Map([[1, [0x400, Infinity]], [3, [0x400, 0x600]], [7, [0x500, Infinity]],
    [8, [0x500, Infinity]], [18, [0x501, 0x600]], [20, [0x500, Infinity]]]);

/**
 * @typedef {Object} UiHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} [allocate]
 * @property {(address: number) => void} [free]
 * @property {(library: string) => Record<string, { handler: (args: number[]) => any }> | undefined}
 *     [library]
 * @property {(library: string, use: (exports: any) => any) => any} [arrived]  One a call
 *     may wait for
 */

/**
 * @param {UiHost} host
 * @param {{ A: import('./text.js').Width, W: import('./text.js').Width }} widths
 */
export function createUiFunctions(host, { A, W }){
    const { guest } = host;
    /** Another library for a call that may wait for it. */
    const arrived = host.arrived ?? ((/** @type {string} */ name,
        /** @type {(exports: any) => any} */ use)=>use(host.library?.(name)));
    /**
     * One of another library's calls, or null without it.
     *
     * @param {string} library @param {string} name @param {number[]} args
     * @returns {any}
     */
    const call = (library, name, args)=>{
        const entry = host.library?.(library)?.[name];
        return entry ? entry.handler(args) : null;
    };
    /** @param {string} name @param {number[]} args @returns {number} */
    const user32 = (name, args)=>/** @type {number} */ (call('USER32.dll', name, args) ?? 0);
    /** @param {string} name @param {number[]} args @returns {number} */
    const kernel32 = (name, args)=>/** @type {number} */ (call('KERNEL32.dll', name, args) ?? 0);

    /**
     * Scratch memory for one call's out parameters, freed after.
     *
     * @template T
     * @param {number} size @param {(at: number) => T} body @param {T} without
     * @returns {T}
     */
    const scratch = (size, body, without)=>{
        const at = host.allocate?.(size) ?? 0;
        if (!at)
        {
            return without;
        }
        try
        {
            return body(at);
        }
        finally
        {
            host.free?.(at);
        }
    };

    /** The position of the menu item with that command id, or -1. @param {number[]} args */
    const positionOf = ([menu, id])=>{
        const count = user32('GetMenuItemCount', [menu]) | 0;
        for (let at = 0; at < count; at++)
        {
            if ((user32('GetMenuItemID', [menu, at]) >>> 0) === (id >>> 0))
            {
                return at;
            }
        }
        return -1;
    };

    /**
     * The counter's value, by a semaphore's count: released by one to read
     * it, and taken back.
     *
     * @param {number} handle
     */
    const counterValue = handle=>scratch(4, at=>{
        guest.set32(at, 0);
        if (!kernel32('ReleaseSemaphore', [handle, 1, at]))
        {
            return 0;
        }
        kernel32('WaitForSingleObject', [handle, 0]);
        return guest.u32(at);
    }, 0);

    /**
     * SHGlobalCounterCreateNamed for either width: a semaphore of that name
     * holding the initial count, made or opened.
     *
     * @param {import('./text.js').Width} width @param {string | null} name
     * @param {number} initial
     */
    const createCounter = (width, name, initial)=>scratch(((name?.length ?? 0) + 16) * 2, at=>{
        if (name !== null)
        {
            guest.setBytes(at, W.sz(`shell.${name}`));
        }
        return kernel32('CreateSemaphoreW', [0, initial >>> 0, SEMAPHORE_MOST,
            name === null ? 0 : at]);
    }, 0);

    /**
     * SHPropagateMessage's walk: every window beneath, children before their
     * own children, as EnumChildWindows walks them.
     *
     * @param {number} parent @param {(hwnd: number) => void} each
     */
    const eachDescendant = (parent, each)=>{
        for (let child = user32('GetWindow', [parent, GW_CHILD]); child !== 0;
            child = user32('GetWindow', [child, GW_HWNDNEXT]))
        {
            each(child);
            eachDescendant(child, each);
        }
    };

    return {
        /** The position of the item with that command id, or -1. */
        GetMenuPosFromID: {
            sig: 'INT GetMenuPosFromID(HMENU hMenu, UINT wID)',
            handler: positionOf,
        },
        SHMenuIndexFromID: {
            sig: 'UINT SHMenuIndexFromID(HMENU hMenu, UINT uID)',
            handler: positionOf,
        },

        /**
         * Every item that opens a submenu deleted with its submenu; the count
         * the menu had is answered.
         */
        SHRemoveAllSubMenus: {
            sig: 'DWORD SHRemoveAllSubMenus(HMENU hMenu)',
            /** @param {number[]} args */
            handler: ([menu])=>{
                const count = user32('GetMenuItemCount', [menu]) | 0;
                for (let at = count - 1; at >= 0; at--)
                {
                    if (user32('GetSubMenu', [menu, at]) !== 0)
                    {
                        user32('DeleteMenu', [menu, at, MF_BYPOSITION]);
                    }
                }
                return count;
            },
        },

        SHEnableMenuItem: {
            sig: 'UINT SHEnableMenuItem(HMENU hMenu, UINT wItemID, BOOL bEnable)',
            /** @param {number[]} args */
            handler: ([menu, id, enable])=>user32('EnableMenuItem', [menu, id,
                (enable | 0) !== 0 ? MF_ENABLED : MF_GRAYED]),
        },

        SHCheckMenuItem: {
            sig: 'DWORD SHCheckMenuItem(HMENU hMenu, UINT uID, BOOL bCheck)',
            /** @param {number[]} args */
            handler: ([menu, id, check])=>user32('CheckMenuItem', [menu, id,
                (check | 0) !== 0 ? MF_CHECKED : MF_UNCHECKED]),
        },

        /** The submenu the item with that command id opens, or NULL. */
        SHGetMenuFromID: {
            sig: 'HMENU SHGetMenuFromID(HMENU hMenu, UINT uID)',
            /** @param {number[]} args */
            handler: ([menu, id])=>scratch(MENUITEMINFO_SIZE, at=>{
                guest.fill(at, 0, MENUITEMINFO_SIZE);
                guest.set32(at, MENUITEMINFO_SIZE);
                guest.set32(at + 4, MIIM_SUBMENU);
                return user32('GetMenuItemInfoW', [menu, id, 0, at])
                    ? guest.u32(at + 20) : 0;
            }, 0),
        },

        /**
         * TRUE when the menu resource loads; its first popup is taken out of
         * it and the menu destroyed, as Windows does.
         */
        SHLoadMenuPopup: {
            sig: 'BOOL SHLoadMenuPopup(HINSTANCE hInst, LPCWSTR szName)',
            /** @param {number[]} args */
            handler: ([instance, name])=>{
                const menu = user32('LoadMenuW', [instance, name]);
                if (menu === 0)
                {
                    return 0;
                }
                if (user32('GetSubMenu', [menu, 0]) !== 0)
                {
                    user32('RemoveMenu', [menu, 0, MF_BYPOSITION]);
                }
                user32('DestroyMenu', [menu]);
                return 1;
            },
        },

        /**
         * FALSE when the child is the parent or beneath it, TRUE otherwise -
         * the sense Windows answers in.
         */
        SHIsChildOrSelf: {
            sig: 'BOOL SHIsChildOrSelf(HWND hParent, HWND hChild)',
            /** @param {number[]} args */
            handler: ([parent, child])=>((parent >>> 0) !== 0 && ((parent >>> 0) === (child >>> 0)
                || user32('IsChild', [parent, child]) !== 0) ? 0 : 1),
        },

        /**
         * The message sent, or posted, to every window beneath, in the
         * encoding each window's procedure reads.
         */
        SHPropagateMessage: {
            sig: 'void SHPropagateMessage(HWND hWnd, UINT uiMsgId, WPARAM wParam, LPARAM lParam, '
                + 'BOOL bSend)',
            /** @param {number[]} args */
            handler: ([window, message, wParam, lParam, send])=>{
                eachDescendant(window, child=>{
                    const wide = user32('IsWindowUnicode', [child]) !== 0;
                    const name = `${(send | 0) !== 0 ? 'SendMessage' : 'PostMessage'}${wide ? 'W'
                        : 'A'}`;
                    user32(name, [child, message, wParam, lParam]);
                });
                return 0;
            },
        },

        /** DefWindowProc in the encoding the window's procedure reads. */
        SHDefWindowProc: {
            sig: 'LRESULT SHDefWindowProc(HWND hWnd, UINT uMessage, WPARAM wParam, LPARAM lParam)',
            /** @param {number[]} args */
            handler: args=>user32(user32('IsWindowUnicode', [args[0]]) !== 0 ? 'DefWindowProcW'
                : 'DefWindowProcA', args),
        },

        /**
         * The rectangle filled with the colour as ExtTextOut's opaque
         * background, the context's own colour put back; that colour answered.
         */
        SHFillRectClr: {
            sig: 'COLORREF SHFillRectClr(HDC hDC, LPCRECT pRect, COLORREF cRef)',
            /** @param {number[]} args */
            handler: ([hdc, rect, colour])=>{
                const before = /** @type {number} */ (call('GDI32.dll', 'SetBkColor',
                    [hdc, colour]) ?? 0);
                call('GDI32.dll', 'ExtTextOutW', [hdc, 0, 0, ETO_OPAQUE, rect, 0, 0, 0]);
                call('GDI32.dll', 'SetBkColor', [hdc, before]);
                return wholeAddress(before);
            },
        },

        /** The screen's bits a pixel. */
        SHGetCurColorRes: {
            sig: 'DWORD SHGetCurColorRes(void)',
            handler: ()=>{
                const hdc = user32('GetDC', [0]);
                const bits = /** @type {number} */ (call('GDI32.dll', 'GetDeviceCaps',
                    [hdc, BITSPIXEL]) ?? 0) * /** @type {number} */ (call('GDI32.dll',
                    'GetDeviceCaps', [hdc, PLANES]) ?? 0);
                user32('ReleaseDC', [0, hdc]);
                return bits;
            },
        },

        /** The message to every top-level window, one that hangs passed over. */
        ...signedAll(
            'DWORD SHSendMessageBroadcastA(UINT uMsg, WPARAM wParam, LPARAM lParam)',
            ['A', 'W'].reduce((all, suffix)=>({ ...all, [`SHSendMessageBroadcast${suffix}`]: {
                argBytes: 12,
                /** @param {number[]} args */
                handler: (/** @type {number[]} */ args)=>scratch(8, at=>{
                // A DWORD_PTR the call writes: eight bytes in a 64-bit process.
                    guest.fill(at, 0, 8);
                    user32(`SendMessageTimeout${suffix}`, passedOn([HWND_BROADCAST, 0, 0, 0,
                        SMTO_ABORTIFHUNG, 15000, at], args, { 1: 0, 2: 1, 3: 2 }));
                    return guest.u32(at);
                }, 0),
            } }), {})),

        /** The class registered unless the instance has it already. */
        ...signedAll(
            'ATOM SHRegisterClassA(WNDCLASSA *wndclass)',
            ['A', 'W'].reduce((all, suffix)=>({ ...all,
                [`SHRegisterClass${suffix}`]: {
                    argBytes: 4,
                    /** @param {number[]} args */
                    handler: (/** @type {number[]} */ [wndclass])=>{
                        if ((wndclass >>> 0) === 0)
                        {
                            return 0;
                        }
                        // WNDCLASS: hInstance at 16, lpszClassName at 36.
                        const known = scratch(48, at=>user32(`GetClassInfo${suffix}`,
                            [guest.u32(wndclass + 16), guest.u32(wndclass + 36), at]), 0);
                        return known !== 0 ? 1 : user32(`RegisterClass${suffix}`, [wndclass]);
                    },
                } }), {})),

        ...signedAll(
            'void SHUnregisterClassesA(HINSTANCE hInst, LPCSTR *lppClasses, '
                + 'INT iCount)',
            ['A', 'W'].reduce((all, suffix)=>({ ...all, [`SHUnregisterClasses${suffix}`]: {
                argBytes: 12,
                /** @param {number[]} args */
                handler: (/** @type {number[]} */ [instance, list, count])=>{
                    if ((list >>> 0) === 0)
                    {
                        return 0;
                    }
                    for (let at = 0; at < (count | 0); at++)
                    {
                        user32(`UnregisterClass${suffix}`, [guest.ptr(wholeAddress(list)
                        + at * guest.pointerSize), instance]);
                    }
                    return 0;
                },
            } }), {})),

        /** A shell integrated with the browser. */
        WhichPlatform: { sig: 'DWORD WhichPlatform(void)', handler: ()=>PLATFORM_INTEGRATED },

        /** The major version of the shell, shell32's DllGetVersion's. */
        GetUIVersion: {
            sig: 'DWORD GetUIVersion(void)',
            handler: ()=>arrived('SHELL32.dll', (/** @type {any} */ shell32)=>scratch(20, at=>{
                guest.fill(at, 0, 20);
                guest.set32(at, 20);
                shell32?.DllGetVersion?.handler([at]);
                return guest.u32(at + 4);
            }, 0)),
        },

        /**
         * The questions an NT workstation of the machine's version says yes
         * to (`OS_YES`).
         */
        IsOS: {
            sig: 'BOOL IsOS(DWORD feature)',
            /** @param {number[]} args */
            handler: ([feature])=>{
                const span = OS_YES.get(feature >>> 0);
                if (span === undefined)
                {
                    return 0;
                }
                const version = kernel32('GetVersion', []) >>> 0;
                const running = (version & 0xff) * 0x100 + (version >>> 8 & 0xff);
                return running >= span[0] && running < span[1] ? 1 : 0;
            },
        },

        /** A counter named by the GUID. */
        SHGlobalCounterCreate: {
            sig: 'HANDLE SHGlobalCounterCreate(REFGUID guid)',
            /** @param {number[]} args */
            handler: ([guid])=>{
                if ((guid >>> 0) === 0)
                {
                    return 0;
                }
                const hex = guest.foldBytes(guid, 16, counterHex, '');
                return createCounter(W, hex, 0);
            },
        },

        SHGlobalCounterCreateNamedA: {
            sig: 'HANDLE SHGlobalCounterCreateNamedA(LPCSTR lpszName, DWORD iInitial)',
            /** @param {number[]} args */
            handler: ([name, initial])=>createCounter(A, A.read(name), initial),
        },
        SHGlobalCounterCreateNamedW: {
            sig: 'HANDLE SHGlobalCounterCreateNamedW(LPCSTR lpszName, DWORD iInitial)',
            /** @param {number[]} args */
            handler: ([name, initial])=>createCounter(W, W.read(name), initial),
        },

        SHGlobalCounterGetValue: {
            sig: 'LONG SHGlobalCounterGetValue(HANDLE hSem)',
            /** @param {number[]} args */
            handler: ([handle])=>counterValue(handle),
        },

        /** The count after. */
        SHGlobalCounterIncrement: {
            sig: 'LONG SHGlobalCounterIncrement(HANDLE hSem)',
            /** @param {number[]} args */
            handler: ([handle])=>scratch(4, at=>{
                guest.set32(at, 0);
                kernel32('ReleaseSemaphore', [handle, 1, at]);
                return guest.u32(at) + 1;
            }, 0),
        },

        /** The count after, held at 0. */
        SHGlobalCounterDecrement: {
            sig: 'DWORD SHGlobalCounterDecrement(HANDLE hSem)',
            /** @param {number[]} args */
            handler: ([handle])=>(kernel32('WaitForSingleObject', [handle, 0]) === WAIT_OBJECT_0
                ? counterValue(handle) : 0),
        },

        /**
         * The pointer replaced when it is the one compared; the one it was
         * answered either way.
         */
        SHInterlockedCompareExchange: {
            sig: 'PVOID SHInterlockedCompareExchange(PVOID *dest, PVOID xchg, PVOID compare)',
            /** @param {number[]} args */
            handler: ([destination, exchange, compare])=>{
                if (wholeAddress(destination) === 0)
                {
                    return 0;
                }
                const before = guest.ptr(destination);
                if (before === wholeAddress(compare))
                {
                    guest.setPtr(destination, wholeAddress(exchange));
                }
                return before;
            },
        },

        /** Milliseconds since the machine started. */
        GetPerfTime: {
            sig: 'DWORD GetPerfTime(void)',
            handler: ()=>kernel32('GetTickCount', []) >>> 0,
        },

        /** No compatibility flags for any program. */
        SHGetAppCompatFlags: { sig: 'DWORD SHGetAppCompatFlags(DWORD dwUnknown)', handler: ()=>0 },

        /** Not a docked laptop. */
        SHGetMachineInfo: { sig: 'DWORD SHGetMachineInfo(DWORD dwFlags)', handler: ()=>0 },

        SHCoCreateInstanceAC: {
            sig: 'HRESULT SHCoCreateInstanceAC(REFCLSID rclsid, LPUNKNOWN pUnkOuter, '
                + 'DWORD dwClsContext, REFIID iid, LPVOID *ppv)',
            /** @param {number[]} args */
            handler: args=>call('ole32.dll', 'CoCreateInstance', args) ?? E_FAIL,
        },

        /** The resource library loaded by its name, as LoadLibrary finds it. */
        MLLoadLibraryA: {
            sig: 'HMODULE MLLoadLibraryA(LPCSTR new_mod, HMODULE inst_hwnd, DWORD dwCrossCodePage)',
            /** @param {number[]} args */
            handler: ([name])=>call('KERNEL32.dll', 'LoadLibraryA', [name]) ?? 0,
        },
        MLLoadLibraryW: {
            sig: 'HMODULE MLLoadLibraryW(LPCSTR new_mod, HMODULE inst_hwnd, DWORD dwCrossCodePage)',
            /** @param {number[]} args */
            handler: ([name])=>call('KERNEL32.dll', 'LoadLibraryW', [name]) ?? 0,
        },
        MLFreeLibrary: {
            sig: 'BOOL MLFreeLibrary(HMODULE hModule)',
            /** @param {number[]} args */
            handler: args=>call('KERNEL32.dll', 'FreeLibrary', args) ?? 0,
        },
        /** No instance is a language library here. */
        MLIsMLHInstance: { sig: 'BOOL MLIsMLHInstance(HINSTANCE hInst)', handler: ()=>0 },

        /** "res://", the library's path and "/", then the resource's name. */
        ...signedAll(
            'HRESULT MLBuildResURLA(LPCSTR lpszLibName, HMODULE hMod, '
                + 'DWORD dwFlags, LPCSTR lpszRes, LPSTR lpszDest, DWORD dwDestLen)',
            [['A', A], ['W', W]].reduce((all, [suffix, width])=>({ ...all,
                [`MLBuildResURL${suffix}`]: {
                    argBytes: 24,
                    /** @param {number[]} args */
                    handler: (/** @type {number[]} */ [library, module, , resource, out, room])=>{
                        const w = /** @type {import('./text.js').Width} */ (width);
                        const name = w.read(resource);
                        if (name === null || (out >>> 0) === 0 || (room >>> 0) === 0)
                        {
                            return E_INVALIDARG;
                        }
                        const handle = (module >>> 0) !== 0 ? wholeAddress(module)
                            : kernel32(`GetModuleHandle${suffix}`, [library]);
                        const path = handle === 0 ? null : scratch(520, at=>{
                            const length = kernel32('GetModuleFileNameW', [handle, at, 260]);
                            return length > 0 ? W.read(at) : null;
                        }, null);
                        if (path === null)
                        {
                            return E_INVALIDARG;
                        }
                        const url = `res://${path}/${name}`;
                        if (url.length >= (room >>> 0))
                        {
                            return E_INVALIDARG;
                        }
                        guest.setBytes(out, w.sz(url));
                        return S_OK;
                    },
                } }), {})),
    };
}

/** @param {string} text @param {number} offset @param {Uint8Array} bytes */
function counterHex(text, offset, bytes){
    for (let i = 0; i < bytes.length; i++)
    {
        text += bytes[i].toString(16).padStart(2, '0');
    }
    return text;
}
