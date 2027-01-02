/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The shlwapi exports a program reaches by number: the shell's own helpers
 * that shlwapi.h never declared -- shared memory handed between processes, a
 * small growable array, a DISPPARAMS packed from varargs, a window's style
 * bits, a date and time as Explorer prints them, the shell's registry keys and
 * a worker window. Each is built on the libraries beside it (kernel32,
 * user32, advapi32), called with guest memory as a program would call them,
 * so a handle, a window or a key here is the same object the program sees
 * through those libraries.
 */

import { encodeAnsi } from '../kernel32/locale.js';
import { GUID_NULL, parseGuid } from '../../../system/guid.js';
import { asCaller } from '../after-wait.js';
import { answered, wholeAddress } from '../common/pointers.js';
import { DISPPARAMS, VARIANT } from '../common/variant.js';
import { utf16z } from '../common/utf16.js';
import { variadic } from '../msvcrt/cdecl.js';
import { slotWordsOf } from '../msvcrt/format.js';
import { signed } from '../../../system/signature.js';
import { WNDCLASSA, struct, write } from '../../../system/layout.js';

/**
 * Each is [ordinal, name]: the number a program imports the function by.
 *
 * @type {readonly (readonly [number, string])[]}
 */
export const SHLWAPI_NAMED_ORDINALS = Object.freeze([
    [1, 'ParseURLA'], [2, 'ParseURLW'], [7, 'SHAllocShared'], [8, 'SHLockShared'],
    [9, 'SHUnlockShared'], [10, 'SHFreeShared'],
    [11, 'SHMapHandle'], [12, 'SHCreateMemStream'], [14, 'GetAcceptLanguagesA'],
    [15, 'GetAcceptLanguagesW'],
    [345, 'SHAnsiToAnsi'], [346, 'SHUnicodeToUnicode'], [399, 'StrCpyNXA'], [400, 'StrCpyNXW'],
    [455, 'PathIsValidCharA'], [456, 'PathIsValidCharW'],
    [165, 'SHSetWindowBits'], [167, 'SHSetParentHwnd'], [198, 'SHSearchMapInt'],
    [208, 'FDSA_Initialize'], [209, 'FDSA_Destroy'], [210, 'FDSA_InsertItem'],
    [211, 'FDSA_DeleteItem'], [257, 'SHCreateWorkerWindowA'], [269, 'GUIDFromStringA'],
    [282, 'SHPackDispParams'], [294, 'SHGetIniStringW'], [295, 'SHSetIniStringW'],
    [353, 'SHFormatDateTimeA'], [354, 'SHFormatDateTimeW'], [476, 'SHGetObjectCompatFlags'],
    [168, 'ConnectToConnectionPoint'], [175, 'IUnknown_GetClassID'],
    [283, 'IConnectionPoint_InvokeWithCancel'], [284, 'IConnectionPoint_SimpleInvoke'],
    [484, 'IUnknown_QueryServiceExec'], [496, 'SHPropertyBag_ReadLONG'],
    [514, 'IUnknown_ProfferService'], [491, 'SHGetShellKey'], [516, 'SKGetValueW'],
    [517, 'SKSetValueW'], [518, 'SKDeleteValueW'],
    [519, 'SKAllocValueW'],
    [29, 'IsCharSpaceW'], [30, 'IsCharBlankW'], [31, 'IsCharPunctW'], [32, 'IsCharCntrlW'],
    [33, 'IsCharDigitW'], [34, 'IsCharXDigitW'], [35, 'GetStringType3ExW'],
    [151, 'StrCmpNCA'], [152, 'StrCmpNCW'], [153, 'StrCmpNICA'], [154, 'StrCmpNICW'],
    [155, 'StrCmpCA'], [156, 'StrCmpCW'], [157, 'StrCmpICA'], [158, 'StrCmpICW'],
    [162, 'SHTruncateString'], [203, 'SHStripMneumonicA'], [225, 'SHStripMneumonicW'],
    [205, 'SHGetValueGoodBootA'], [206, 'SHGetValueGoodBootW'], [216, 'SHAnsiToUnicodeCP'],
    [218, 'SHUnicodeToAnsiCP'], [270, 'GUIDFromStringW'], [280, 'SHRegGetIntW'],
    [343, 'SHRegGetCLSIDKeyA'], [344, 'SHRegGetCLSIDKeyW'], [364, 'DoesStringRoundTripA'],
    [365, 'DoesStringRoundTripW'],
    [3, 'PathFileExistsDefExtA'], [4, 'PathFileExistsDefExtW'], [5, 'PathFindOnPathExA'],
    [6, 'PathFindOnPathExW'], [170, 'PathSkipLeadingSlashesA'],
    [445, 'PathFileExistsAndAttributesA'], [446, 'PathFileExistsAndAttributesW'],
    [448, 'FixSlashesAndColonW'], [462, 'UrlFixupW'],
    [177, 'SHLoadMenuPopup'], [178, 'SHPropagateMessage'], [179, 'SHMenuIndexFromID'],
    [180, 'SHRemoveAllSubMenus'], [181, 'SHEnableMenuItem'], [182, 'SHCheckMenuItem'],
    [183, 'SHRegisterClassA'], [192, 'SHGetMenuFromID'], [193, 'SHGetCurColorRes'],
    [197, 'SHFillRectClr'], [204, 'SHIsChildOrSelf'], [222, 'SHGlobalCounterCreate'],
    [223, 'SHGlobalCounterGetValue'], [224, 'SHGlobalCounterIncrement'],
    [237, 'SHRegisterClassW'], [238, 'SHUnregisterClassesA'], [239, 'SHUnregisterClassesW'],
    [240, 'SHDefWindowProc'], [250, 'GetPerfTime'], [276, 'WhichPlatform'],
    [342, 'SHInterlockedCompareExchange'], [377, 'MLLoadLibraryA'], [378, 'MLLoadLibraryW'],
    [405, 'MLBuildResURLA'], [406, 'MLBuildResURLW'], [413, 'SHGetMachineInfo'],
    [418, 'MLFreeLibrary'], [422, 'SHGlobalCounterCreateNamedA'],
    [423, 'SHGlobalCounterCreateNamedW'], [424, 'SHGlobalCounterDecrement'],
    [429, 'MLIsMLHInstance'], [432, 'SHSendMessageBroadcastA'],
    [433, 'SHSendMessageBroadcastW'], [437, 'IsOS'], [461, 'SHGetAppCompatFlags'],
    [542, 'GetUIVersion'], [549, 'SHCoCreateInstanceAC'],
]);

const S_OK = 0;
const E_FAIL = 0x80004005 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
/** HRESULT_FROM_WIN32(ERROR_INSUFFICIENT_BUFFER). */
const E_NOT_SUFFICIENT_BUFFER = 0x8007007a | 0;

const ERROR_SUCCESS = 0;

const INVALID_HANDLE_VALUE = 0xffffffff;
const PAGE_READWRITE = 0x04;
const FILE_MAP_ALL_ACCESS = 0x000f001f;
const PROCESS_DUP_HANDLE = 0x0040;
const DUPLICATE_CLOSE_SOURCE = 0x1;
const DUPLICATE_SAME_ACCESS = 0x2;
const LMEM_ZEROINIT = 0x40;

const HKEY_CURRENT_USER = 0x80000001;
const HKEY_LOCAL_MACHINE = 0x80000002;
const KEY_READ = 0x20019;
const KEY_ALL_ACCESS = 0xf003f;

const GWL_STYLE = -16;
const WS_POPUP = 0x80000000;
const WS_CHILD = 0x40000000;
const WS_EX_WINDOWEDGE = 0x00000100;
const GWLP_WNDPROC = -4;
const IDC_ARROW = 32512;

const LOCALE_USER_DEFAULT = 0x0400;
const LOCALE_SISO639LANGNAME = 0x59;
const LOCALE_SISO3166CTRYNAME = 0x5a;
const DATE_SHORTDATE = 0x1;
const DATE_LONGDATE = 0x2;
const TIME_NOSECONDS = 0x2;

/** SHFormatDateTime's flags (shlwapi.h FDTF_*). */
const FDTF_SHORTTIME = 0x1;
const FDTF_SHORTDATE = 0x2;
const FDTF_LONGDATE = 0x4;
const FDTF_LONGTIME = 0x8;
const FDTF_DEFAULT = FDTF_SHORTDATE | FDTF_SHORTTIME;

/** VARIANT's types whose value is two words on the stack and in the variant. */
const VT_EMPTY = 0;
const VT_I4 = 3;
const WIDE_VARIANTS = new Set([5, 6, 7, 20, 21]);
/** Those whose value is a dword at either width: the integers to 32 bits, a float, a BOOL, an
 * error, and the empty type, packed as an integer. */
const DWORD_VARIANTS = new Set([0, 1, 2, 3, 4, 10, 11, 16, 17, 18, 19, 22, 23]);
/** The most varargs SHPackDispParams reads: pairs of type and value, each two words wide. */
const PACK_MOST = 16;

/** FDSA_info: the items in it, the array, its room, the growth step, an item's size, flags. */
const FDSA_INFO = struct([['count', 'u32'], ['mem', 'ptr'], ['room', 'u32'], ['inc', 'u8'],
    ['size', 'u8'], ['flags', 'u8']]);
/** FDSA_info.flags: the array is one shlwapi allocated, not the caller's. */
const FDSA_FLAG_OWN = 0x1;

/** SHGetShellKey's flags: the root in the low nibble, the key above it. */
const SHKEY_Root_HKCU = 0x1;
const SHKEY_Root_HKLM = 0x2;
const SHELL_KEYS = Object.freeze({
    0x00: 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer',
    0x10: 'Software\\Microsoft\\Windows\\Shell',
    0x20: 'Software\\Microsoft\\Windows\\ShellNoRoam',
    0x30: 'Software\\Classes',
});

const COMPAT_OBJECTS = 'Software\\Microsoft\\Windows\\CurrentVersion\\ShellCompatibility\\Objects';
/** The value names SHGetObjectCompatFlags reads under an object's key, and the bit each sets. */
const COMPAT_FLAGS = Object.freeze({
    OTNEEDSSFCACHE: 0x1, NO_WEBVIEW: 0x2, UNBINDABLE: 0x4, PINDLL: 0x8,
    NEEDSFILESYSANCESTOR: 0x10, NOTAFILESYSTEM: 0x20, CTXMENU_NOVERBS: 0x40,
    CTXMENU_LIMITEDQI: 0x80, COCREATESHELLFOLDERONLY: 0x100, NEEDSSTORAGEANCESTOR: 0x200,
    NOLEGACYWEBVIEW: 0x400, CTXMENU_XPQCMFLAGS: 0x1000, NOIPROPERTYSTORE: 0x2000,
});

const E_NOTIMPL = 0x80004001 | 0;
const DISP_E_BADVARTYPE = 0x80020008 | 0;
const DISPATCH_METHOD = 0x1;
const VT_BYREF = 0x4000;

/** The interfaces the COM helpers ask an object for, in the order they are laid out in scratch. */
const IIDS = Object.freeze({
    null: GUID_NULL,
    serviceProvider: '{6D5140C1-7436-11CE-8034-00AA006009FA}',
    commandTarget: '{B722BCCB-4E68-101B-A2BC-00AA00404770}',
    profferService: '{CB728B20-F786-11CE-92AD-00AA00A74CD0}',
    persist: '{0000010C-0000-0000-C000-000000000046}',
    persistFolder: '{000214EA-0000-0000-C000-000000000046}',
    container: '{B196B284-BAB4-101A-B69C-00AA00341D07}',
    dispatch: '{00020400-0000-0000-C000-000000000046}',
});
const IID_ORDER = /** @type {(keyof typeof IIDS)[]} */ (Object.keys(IIDS));

/** Each method's place in its interface's vtable, IUnknown's three first. */
const SLOT = Object.freeze({
    QueryInterface: 0, Release: 2,
    QueryService: 3, Exec: 4, ProfferService: 3, RevokeService: 4, GetClassID: 3,
    FindConnectionPoint: 4, Advise: 5, Unadvise: 6, EnumConnections: 7, Next: 3,
    Invoke: 6, Read: 3,
});

const ACCEPT_LANGUAGE_KEY = 'Software\\Microsoft\\Internet Explorer\\International';


/**
 * @typedef {Record<string, { handler: (args: number[]) => any }>} Exports
 *
 * @typedef {ReturnType<typeof asCaller>} Caller  Whose call a step goes on with.
 *
 * @typedef {Object} OrdinalHost
 * @property {() => any} [callerThread]  With `answering`, the bridge's.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} [allocate]
 * @property {(address: number) => void} [free]
 * @property {(code: number) => void} [setLastError]
 * @property {(library: string) => Exports | undefined} [library]
 * @property {(steps: Generator<{ entry: number, args: number[] }, number, number>) => any} [drive]
 *           Runs a handler's calls into the guest one after another: the COM
 *           helpers call methods of the program's own objects.
 */

/**
 * @param {OrdinalHost} host
 * @returns {Record<string, { argBytes?: number, sig?: string, convention?: 'cdecl', returns?:
 *     string,
 *     handler: (args: number[]) => any }>}
 */
export function createOrdinalFunctions(host){
    const { guest } = host;
    const FDSA = FDSA_INFO.at(guest.pointerSize);
    const CLASS = WNDCLASSA.at(guest.pointerSize);
    /** What sets a window's pointer-sized word. */
    const SET_LONG = guest.pointerSize === 8 ? 'SetWindowLongPtrA' : 'SetWindowLongA';
    /**
     * Another library's function, called with the arguments a program would
     * pass; what it answers, which an asynchronous one answers later.
     *
     * @param {Caller} as @param {string} library @param {string} name @param {number[]} args
     */
    const call = async(as, library, name, args)=>{
        const target = host.library?.(library)?.[name];
        if (!target)
        {
            throw new Error(`shlwapi: ${library}!${name} is not there to build on`);
        }
        return answered(/** @type {number} */ (await as(()=>target.handler(args))));
    };
    /** @param {Caller} as @param {string} name @param {number[]} args */
    const kernel32 = (as, name, args)=>call(as, 'KERNEL32.dll', name, args);
    /** @param {Caller} as @param {string} name @param {number[]} args */
    const user32 = (as, name, args)=>call(as, 'USER32.dll', name, args);
    /** @param {Caller} as @param {string} name @param {number[]} args */
    const advapi32 = async(as, name, args)=>(await call(as, 'ADVAPI32.dll', name, args)) >>> 0;

    /**
     * A block of guest memory for the length of `body`, holding `bytes`
     * first when they are given.
     *
     * @template T
     * @param {number | Uint8Array} what  Its size, or what it starts with.
     * @param {(address: number) => Promise<T>} body
     * @returns {Promise<T>}
     */
    const scratch = async(what, body)=>{
        const size = typeof what === 'number' ? what : what.length;
        const address = host.allocate?.(Math.max(size, 4)) ?? 0;
        if (!address)
        {
            throw new Error('shlwapi: no memory for a call\'s scratch');
        }
        try
        {
            guest.setBytes(address, typeof what === 'number' ? new Uint8Array(size) : what);
            return await body(address);
        }
        finally
        {
            host.free?.(address);
        }
    };

    /**
     * A handle of another process brought into this one, or this one's own
     * handle when the process is this one.
     *
     * @param {Caller} as @param {number} handle @param {number} from
     * @param {number} to @param {number} access
     * @param {number} options
     */
    const duplicate = async(as, handle, from, to, access, options)=>{
        const self = (await kernel32(as, 'GetCurrentProcessId', [])) >>> 0;
        /** @param {number} id */
        const open = async id=>((id >>> 0) === self ? kernel32(as, 'GetCurrentProcess', [])
            : kernel32(as, 'OpenProcess', [PROCESS_DUP_HANDLE, 0, id]));
        const source = await open(from);
        const target = await open(to);
        try
        {
            if (!source || !target)
            {
                return 0;
            }
            return await scratch(guest.pointerSize, async out=>((await kernel32(as,
                'DuplicateHandle', [source, handle, target, out, access, 0,
                    options | (access === 0 ? DUPLICATE_SAME_ACCESS : 0)]))
                ? guest.u32(out) : 0));
        }
        finally
        {
            for (const [id, handleOf] of [[from, source], [to, target]])
            {
                if ((id >>> 0) !== self && handleOf)
                {
                    await kernel32(as, 'CloseHandle', [handleOf]);
                }
            }
        }
    };
    /** @param {Caller} as @param {number} process */
    const isSelf = async(as, process)=>
        (process >>> 0) === (await kernel32(as, 'GetCurrentProcessId', [])) >>> 0;

    /**
     * An item's place in an FDSA, and its bytes there.
     *
     * @param {number} info
     */
    const fdsa = info=>{
        const at = wholeAddress(info);
        return {
            count: guest.u32(at + FDSA.count), mem: guest.ptr(at + FDSA.mem),
            room: guest.u32(at + FDSA.room), inc: guest.u8(at + FDSA.inc),
            size: guest.u8(at + FDSA.size), flags: guest.u8(at + FDSA.flags),
        };
    };

    /**
     * A shell key: the root the flags name, the key under it, and the subkey
     * the caller names under that; null for no root or no such key.
     *
     * @param {Caller} as @param {number} flags @param {number} subKey  A wide string, or null.
     * @param {boolean} create
     */
    const shellKey = async(as, flags, subKey, create)=>{
        const root = (flags & 0xf) === SHKEY_Root_HKCU ? HKEY_CURRENT_USER
            : (flags & 0xf) === SHKEY_Root_HKLM ? HKEY_LOCAL_MACHINE : 0;
        const base = SHELL_KEYS[/** @type {0 | 16 | 32 | 48} */ (flags & 0xf0)];
        if (!root || base === undefined)
        {
            return 0;
        }
        const name = guest.optionalText(subKey, true, 0x10000);
        const path = name ? `${base}\\${name}` : base;
        return scratch(utf16z(path).length + 4, async at=>{
            guest.writeWide(at + 4, path);
            const status = create
                ? await advapi32(as, 'RegCreateKeyExW',
                    [root, at + 4, 0, 0, 0, KEY_ALL_ACCESS, 0, at, 0])
                : await advapi32(as, 'RegOpenKeyExW', [root, at + 4, 0, KEY_ALL_ACCESS, at]);
            if (status !== ERROR_SUCCESS)
            {
                as(()=>host.setLastError?.(status));
                return 0;
            }
            return guest.u32(at);
        });
    };
    /** @param {number} status */
    const fromWin32 = status=>(status === 0 ? S_OK : ((status & 0xffff) | 0x80070000) | 0);

    /**
     * A date and time as Explorer prints them: the local date the flags ask
     * for, then the time, a space between (Wine's test_SHFormatDateTimeA).
     *
     * @param {Caller} as @param {number} fileTime @param {number} flagsAt
     */
    const formatDateTime = async(as, fileTime, flagsAt)=>{
        const flags = (flagsAt >>> 0) === 0 ? FDTF_DEFAULT : guest.u32(flagsAt);
        return scratch(8 + 16 + 2 * 128, async at=>{
            if (!await kernel32(as, 'FileTimeToLocalFileTime', [fileTime, at])
                || !await kernel32(as, 'FileTimeToSystemTime', [at, at + 8]))
            {
                return null;
            }
            const text = at + 24;
            const parts = [];
            const dateFlags = (flags & FDTF_LONGDATE) !== 0 ? DATE_LONGDATE
                : (flags & FDTF_SHORTDATE) !== 0 ? DATE_SHORTDATE : 0;
            if (dateFlags !== 0 && await kernel32(as, 'GetDateFormatW',
                [LOCALE_USER_DEFAULT, dateFlags, at + 8, 0, text, 128]))
            {
                parts.push(guest.optionalText(text, true, 0x10000) ?? '');
            }
            if ((flags & (FDTF_LONGTIME | FDTF_SHORTTIME)) !== 0
                && await kernel32(as, 'GetTimeFormatW',
                    [LOCALE_USER_DEFAULT, (flags & FDTF_LONGTIME) !== 0 ? 0 : TIME_NOSECONDS,
                        at + 8, 0, text, 128]))
            {
                parts.push(guest.optionalText(text, true, 0x10000) ?? '');
            }
            return parts.join(' ');
        });
    };
    /** @param {boolean} wide */
    const shFormatDateTime = wide=>({
        /** @param {number[]} args */
        handler: async([fileTime, flags, buffer, room])=>{
            const as = asCaller(host);
            if ((buffer >>> 0) === 0 || (room | 0) <= 0 || (fileTime >>> 0) === 0)
            {
                return 0;
            }
            const text = await formatDateTime(as, fileTime, flags);
            if (text === null)
            {
                return 0;
            }
            const cut = text.slice(0, (room | 0) - 1);
            guest.setBytes(buffer, wide ? utf16z(cut) : encodeAnsi(`${cut}\0`));
            return cut.length + 1;
        },
    });

    /** The language the user's locale names, as an Accept-Language entry: "en-US".
     * @param {Caller} as */
    const defaultLanguage = as=>scratch(32, async at=>{
        const language = await kernel32(as, 'GetLocaleInfoA',
            [LOCALE_USER_DEFAULT, LOCALE_SISO639LANGNAME, at, 16]);
        const country = await kernel32(as, 'GetLocaleInfoA',
            [LOCALE_USER_DEFAULT, LOCALE_SISO3166CTRYNAME, at + 16, 16]);
        return language ? guest.cstr(at, 16) + (country ? `-${guest.cstr(at + 16, 16)}`
            : '') : 'en';
    });

    /**
     * GetAcceptLanguages for either width: the user's AcceptLanguage value
     * under Internet Explorer's International key, or the locale's language
     * when there is none. A buffer too small is E_NOT_SUFFICIENT_BUFFER with
     * nothing counted, as Windows 7 answers; a null buffer is the length the
     * text needs (Wine's test_GetAcceptLanguagesA).
     *
     * @param {boolean} wide
     */
    const getAcceptLanguages = wide=>({
        /** @param {number[]} args */
        handler: async([buffer, countAt])=>{
            const as = asCaller(host);
            if ((countAt >>> 0) === 0)
            {
                return E_INVALIDARG;
            }
            const room = guest.u32(countAt);
            if ((buffer >>> 0) !== 0 && room === 0)
            {
                return E_INVALIDARG;
            }
            const stored = await scratch(2 * ACCEPT_LANGUAGE_KEY.length + 8 + 0x400, async at=>{
                const key = encodeAnsi(`${ACCEPT_LANGUAGE_KEY}\0`);
                guest.setBytes(at + 8, key);
                if (await advapi32(as, 'RegOpenKeyExA',
                    [HKEY_CURRENT_USER, at + 8, 0, KEY_READ, at])
                    !== ERROR_SUCCESS)
                {
                    return null;
                }
                const handle = guest.u32(at);
                const name = at + 8 + key.length;
                guest.setBytes(name, encodeAnsi('AcceptLanguage\0'));
                const data = name + 16;
                guest.set32(at + 4, 0x3f0);
                const status = await advapi32(as, 'RegQueryValueExA',
                    [handle, name, 0, 0, data, at + 4]);
                await advapi32(as, 'RegCloseKey', [handle]);
                return status === ERROR_SUCCESS ? guest.cstr(data, 0x3f0) : null;
            });
            const text = stored ?? await defaultLanguage(as);
            if ((buffer >>> 0) === 0)
            {
                guest.set32(countAt, text.length);
                return S_OK;
            }
            if (text.length >= room)
            {
                guest.set32(countAt, 0);
                return E_NOT_SUFFICIENT_BUFFER;
            }
            guest.setBytes(buffer, wide ? utf16z(text) : encodeAnsi(`${text}\0`));
            guest.set32(countAt, text.length);
            return S_OK;
        },
    });

    /**
     * A COM method of a guest object, called from a handler's steps; what it
     * answered.
     *
     * @param {number} object @param {number} slot @param {number[]} args
     * @returns {Generator<{ entry: number, args: number[] }, number, number>}
     */
    function* method(object, slot, ...args){
        return yield { entry: guest.method(object, slot), args: [object, ...args] };
    }
    /** @param {number} object @param {number} iid @param {number} out */
    const queryInterface = (object, iid, out)=>method(object, SLOT.QueryInterface, iid, out);
    /** @param {number} object */
    const release = object=>method(object, SLOT.Release);

    /**
     * Steps over scratch that holds the interfaces' IIDs and room for the
     * pointers the calls hand back, eight bytes each, freed when the steps end. Without a way
     * to call the guest, nothing of the program's is called: E_NOTIMPL, as
     * Windows 8 answers the helpers that are not there.
     *
     * @param {(iid: (name: keyof typeof IIDS) => number, out: number) =>
     *     Generator<{ entry: number, args: number[] }, number, number>} body
     */
    const withObjects = body=>{
        if (!host.drive || !host.allocate)
        {
            return E_NOTIMPL;
        }
        const room = IID_ORDER.length * 16 + 64;
        const block = host.allocate(room);
        if (!block)
        {
            return E_OUTOFMEMORY;
        }
        const bytes = new Uint8Array(room);
        IID_ORDER.forEach((name, index)=>bytes.set(/** @type {Uint8Array} */ (
            parseGuid(IIDS[name])), index * 16));
        guest.setBytes(block, bytes);
        const iid = (/** @type {keyof typeof IIDS} */ name)=>block + IID_ORDER.indexOf(name) * 16;
        const out = block + IID_ORDER.length * 16;
        function* steps(){
            try
            {
                return yield* body(iid, out);
            }
            finally
            {
                host.free?.(block);
            }
        }
        return host.drive(steps());
    };

    /**
     * Calls IDispatch::Invoke on every sink a connection point lists, each
     * with the same arguments; S_OK when it has called them all.
     *
     * @param {number} point @param {number} dispId @param {number} params
     */
    const invokeSinks = (point, dispId, params)=>withObjects(function* (iid, out){
        if (wholeAddress(point) === 0)
        {
            return E_INVALIDARG;
        }
        // An empty DISPPARAMS for none: Invoke is never handed NULL.
        const args = wholeAddress(params) || out + 32;
        if (args === out + 32)
        {
            guest.fill(args, 0, DISPPARAMS.at(guest.pointerSize).SIZE);
        }
        if ((yield* method(point, SLOT.EnumConnections, out)) < 0)
        {
            return S_OK;
        }
        const enumerator = guest.ptr(out);
        try
        {
            for (;;)
            {
                guest.fill(out + 16, 0, 16);
                if ((yield* method(enumerator, SLOT.Next, 1, out + 16, out + 24)) !== S_OK)
                {
                    break;
                }
                const sink = guest.ptr(out + 16);
                if (sink === 0)
                {
                    continue;
                }
                guest.setPtr(out + 8, 0);
                if ((yield* queryInterface(sink, iid('dispatch'), out + 8)) >= 0
                    && guest.ptr(out + 8))
                {
                    const dispatch = guest.ptr(out + 8);
                    yield* method(dispatch, SLOT.Invoke, dispId, iid('null'), 0, DISPATCH_METHOD,
                        args, 0, 0, 0);
                    yield* release(dispatch);
                }
                yield* release(sink);
            }
        }
        finally
        {
            yield* release(enumerator);
        }
        return S_OK;
    });

    return {
        /**
         * The sink advised on, or unadvised from, the container's point for
         * the interface; the point handed back when asked for, else released.
         */
        ConnectToConnectionPoint: {
            sig: 'HRESULT ConnectToConnectionPoint(IUnknown *lpUnkSink, REFIID riid, '
                + 'BOOL fConnect, IUnknown *lpUnknown, LPDWORD lpCookie, '
                + 'IConnectionPoint **lppCP)',
            /** @param {number[]} args */
            handler: ([sink, riid, connect, unknown, cookie, pointOut])=>{
                if (wholeAddress(pointOut) !== 0)
                {
                    guest.setPtr(pointOut, 0);
                }
                if (wholeAddress(unknown) === 0)
                {
                    return E_FAIL;
                }
                return withObjects(function* (iid, out){
                    let status = yield* queryInterface(unknown, iid('container'), out);
                    if (status < 0)
                    {
                        return status;
                    }
                    const container = guest.ptr(out);
                    status = yield* method(container, SLOT.FindConnectionPoint, riid, out + 8);
                    yield* release(container);
                    if (status < 0)
                    {
                        return status;
                    }
                    const point = guest.ptr(out + 8);
                    status = (connect | 0) !== 0
                        ? yield* method(point, SLOT.Advise, sink, cookie)
                        : yield* method(point, SLOT.Unadvise,
                            wholeAddress(cookie) === 0 ? 0 : guest.u32(cookie));
                    if (status < 0 || wholeAddress(pointOut) === 0)
                    {
                        yield* release(point);
                    }
                    else
                    {
                        guest.setPtr(pointOut, point);
                    }
                    return status;
                });
            },
        },

        IConnectionPoint_SimpleInvoke: {
            sig: 'HRESULT IConnectionPoint_SimpleInvoke(IConnectionPoint *iCP, DISPID dispId, '
                + 'DISPPARAMS *dispParams)',
            /** @param {number[]} args */
            handler: ([point, dispId, params])=>invokeSinks(point, dispId, params),
        },

        IConnectionPoint_InvokeWithCancel: {
            sig: 'HRESULT IConnectionPoint_InvokeWithCancel(IConnectionPoint *iCP, '
                + 'DISPID dispId, DISPPARAMS *dispParams, DWORD unknown1, DWORD unknown2)',
            /** @param {number[]} args */
            handler: ([point, dispId, params])=>invokeSinks(point, dispId, params),
        },

        /**
         * The object's service provider asked for the service's command
         * target, and its Exec called with the rest.
         */
        IUnknown_QueryServiceExec: {
            sig: 'HRESULT IUnknown_QueryServiceExec(IUnknown *lpUnknown, REFIID service, '
                + 'const GUID *group, DWORD cmdId, DWORD cmdOpt, VARIANT *pIn, VARIANT *pOut)',
            /** @param {number[]} args */
            handler: ([unknown, service, group, command, options, input, output])=>{
                if (wholeAddress(unknown) === 0)
                {
                    return E_FAIL;
                }
                return withObjects(function* (iid, out){
                    let status = yield* queryInterface(unknown, iid('serviceProvider'), out);
                    if (status < 0)
                    {
                        return status;
                    }
                    const provider = guest.ptr(out);
                    status = yield* method(provider, SLOT.QueryService, service,
                        iid('commandTarget'), out + 8);
                    yield* release(provider);
                    if (status < 0)
                    {
                        return status;
                    }
                    const target = guest.ptr(out + 8);
                    status = yield* method(target, SLOT.Exec, group, command, options, input,
                        output);
                    yield* release(target);
                    return status;
                });
            },
        },

        /**
         * The service offered through the object's IProfferService, or, for
         * no service, the one the cookie names revoked and the cookie cleared.
         */
        IUnknown_ProfferService: {
            sig: 'HRESULT IUnknown_ProfferService(IUnknown *lpUnknown, REFGUID service, '
                + 'IServiceProvider *pService, DWORD *pCookie)',
            /** @param {number[]} args */
            handler: ([unknown, service, provided, cookie])=>{
                if (wholeAddress(unknown) === 0)
                {
                    return E_FAIL;
                }
                return withObjects(function* (iid, out){
                    let status = yield* queryInterface(unknown, iid('serviceProvider'), out);
                    if (status < 0)
                    {
                        return status;
                    }
                    const provider = guest.ptr(out);
                    status = yield* method(provider, SLOT.QueryService, iid('profferService'),
                        iid('profferService'), out + 8);
                    yield* release(provider);
                    if (status < 0)
                    {
                        return status;
                    }
                    const proffer = guest.ptr(out + 8);
                    if (wholeAddress(provided) !== 0)
                    {
                        status = yield* method(proffer, SLOT.ProfferService, service, provided,
                            cookie);
                    }
                    else
                    {
                        status = yield* method(proffer, SLOT.RevokeService,
                            wholeAddress(cookie) === 0 ? 0 : guest.u32(cookie));
                        if (wholeAddress(cookie) !== 0)
                        {
                            guest.set32(cookie, 0);
                        }
                    }
                    yield* release(proffer);
                    return status;
                });
            },
        },

        /**
         * IPersist's GetClassID, or IPersistFolder's; a null object is
         * E_FAIL with CLSID_NULL written.
         */
        IUnknown_GetClassID: {
            sig: 'HRESULT IUnknown_GetClassID(IUnknown *lpUnknown, CLSID *clsid)',
            /** @param {number[]} args */
            handler: ([unknown, clsid])=>{
                if (wholeAddress(unknown) === 0)
                {
                    if (wholeAddress(clsid) !== 0)
                    {
                        guest.fill(clsid, 0, 16);
                    }
                    return E_FAIL;
                }
                return withObjects(function* (iid, out){
                    for (const name of /** @type {const} */ (['persist', 'persistFolder']))
                    {
                        if ((yield* queryInterface(unknown, iid(name), out)) >= 0)
                        {
                            const persist = guest.ptr(out);
                            const status = yield* method(persist, SLOT.GetClassID, clsid);
                            yield* release(persist);
                            return status;
                        }
                    }
                    return E_FAIL;
                });
            },
        },

        /**
         * The bag's value asked for as VT_I4 and taken only when it is one:
         * anything else is DISP_E_BADVARTYPE, the value left alone.
         */
        SHPropertyBag_ReadLONG: {
            sig: 'HRESULT SHPropertyBag_ReadLONG(IPropertyBag *ppb, LPCWSTR pszPropName, '
                + 'LPLONG pValue)',
            /** @param {number[]} args */
            handler: ([bag, name, value])=>{
                if (wholeAddress(bag) === 0 || wholeAddress(name) === 0
                    || wholeAddress(value) === 0)
                {
                    return E_INVALIDARG;
                }
                return withObjects(function* (iid, out){
                    guest.fill(out, 0, VARIANT.at(guest.pointerSize).SIZE);
                    guest.set16(out, VT_I4);
                    const status = yield* method(bag, SLOT.Read, name, out, 0);
                    if (status < 0)
                    {
                        return status;
                    }
                    const type = guest.u16(out);
                    if (type !== VT_I4 || (type & VT_BYREF) !== 0)
                    {
                        return DISP_E_BADVARTYPE;
                    }
                    guest.set32(value, guest.u32(out + 8));
                    return S_OK;
                });
            },
        },

        /**
         * A mapping of the size, holding the data when there is some, as a
         * handle the process named owns.
         */
        SHAllocShared: {
            sig: 'HANDLE SHAllocShared(LPCVOID lpvData, DWORD dwSize, DWORD dwProcId)',
            /** @param {number[]} args */
            handler: async([data, size, process])=>{
                const as = asCaller(host);
                const mapping = await kernel32(as, 'CreateFileMappingA',
                    [INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0, Math.max(size >>> 0, 1), 0]);
                if (!mapping)
                {
                    return 0;
                }
                if (wholeAddress(data) !== 0 && (size >>> 0) !== 0)
                {
                    const view = (await kernel32(as, 'MapViewOfFile',
                        [mapping, FILE_MAP_ALL_ACCESS, 0, 0, 0])) >>> 0;
                    if (view)
                    {
                        guest.copy(view, wholeAddress(data), size >>> 0);
                        await kernel32(as, 'UnmapViewOfFile', [view]);
                    }
                }
                if (await isSelf(as, process))
                {
                    return wholeAddress(mapping);
                }
                const self = await kernel32(as, 'GetCurrentProcessId', []);
                return (await duplicate(as, mapping, self, process, 0,
                    DUPLICATE_CLOSE_SOURCE)) >>> 0;
            },
        },

        /** A view of it here. */
        SHLockShared: {
            sig: 'PVOID SHLockShared(HANDLE hShared, DWORD dwProcId)',
            /** @param {number[]} args */
            handler: async([shared, process])=>{
                const as = asCaller(host);
                if ((shared >>> 0) === 0)
                {
                    return 0;
                }
                if (await isSelf(as, process))
                {
                    return (await kernel32(as, 'MapViewOfFile',
                        [shared, FILE_MAP_ALL_ACCESS, 0, 0, 0]))
                        >>> 0;
                }
                const self = await kernel32(as, 'GetCurrentProcessId', []);
                const local = await duplicate(as, shared, process, self, 0, 0);
                if (!local)
                {
                    return 0;
                }
                const view = await kernel32(as, 'MapViewOfFile',
                    [local, FILE_MAP_ALL_ACCESS, 0, 0, 0]);
                await kernel32(as, 'CloseHandle', [local]);
                return wholeAddress(view);
            },
        },

        SHUnlockShared: {
            sig: 'BOOL SHUnlockShared(LPVOID lpView)',
            /** @param {number[]} args */
            handler: async([view])=>((await kernel32(asCaller(host), 'UnmapViewOfFile', [view]))
                ? 1 : 0),
        },

        /**
         * A null handle is TRUE with the last error left alone (Wine's
         * test_alloc_shared).
         */
        SHFreeShared: {
            sig: 'BOOL SHFreeShared(HANDLE hShared, DWORD dwProcId)',
            /** @param {number[]} args */
            handler: async([shared, process])=>{
                const as = asCaller(host);
                if ((shared >>> 0) === 0)
                {
                    return 1;
                }
                if (await isSelf(as, process))
                {
                    return (await kernel32(as, 'CloseHandle', [shared])) ? 1 : 0;
                }
                const self = await kernel32(as, 'GetCurrentProcessId', []);
                const local = await duplicate(as, shared, process, self, 0, DUPLICATE_CLOSE_SOURCE);
                return local && await kernel32(as, 'CloseHandle', [local]) ? 1 : 0;
            },
        },

        SHMapHandle: {
            sig: 'HANDLE SHMapHandle(HANDLE hShared, DWORD dwSrcProcId, DWORD dwDstProcId, '
                + 'DWORD dwAccess, DWORD dwOptions)',
            /** @param {number[]} args */
            handler: async([shared, from, to, access, options])=>((shared >>> 0) === 0 ? 0
                : (await duplicate(asCaller(host), shared, from, to, access >>> 0,
                    options >>> 0)) >>> 0),
        },

        GetAcceptLanguagesA: signed(
            'HRESULT GetAcceptLanguagesA(LPSTR pszLanguages, '
                + 'DWORD *pcchLanguages)',
            getAcceptLanguages(false)),
        GetAcceptLanguagesW: signed(
            'HRESULT GetAcceptLanguagesW(LPSTR pszLanguages, '
                + 'DWORD *pcchLanguages)',
            getAcceptLanguages(true)),

        /**
         * The bits of the mask set to the flags' and the rest kept; the long
         * as it was, and 0 with GetWindowLong's error for no window.
         */
        SHSetWindowBits: {
            sig: 'LONG SHSetWindowBits(HWND hwnd, INT offset, UINT mask, UINT flags)',
            /** @param {number[]} args */
            handler: async([hwnd, offset, mask, flags])=>{
                const as = asCaller(host);
                const old = (await user32(as, 'GetWindowLongA', [hwnd, offset])) >>> 0;
                const next = ((old & ~mask) | (flags & mask)) >>> 0;
                if (next !== old)
                {
                    await user32(as, 'SetWindowLongA', [hwnd, offset, next]);
                }
                return old;
            },
        },

        /**
         * The window made the parent's child, or a popup of its own for no
         * parent, its style following; a window already a child of its
         * parent is answered with the parent SetParent leaves it with, the
         * other changes with NULL (Wine's test_SHSetParentHwnd).
         */
        SHSetParentHwnd: {
            sig: 'HWND SHSetParentHwnd(HWND hWnd, HWND hWndParent)',
            /** @param {number[]} args */
            handler: async([hwnd, parent])=>{
                const as = asCaller(host);
                if ((hwnd >>> 0) === 0)
                {
                    return 0;
                }
                const style = (await user32(as, 'GetWindowLongA', [hwnd, GWL_STYLE])) >>> 0;
                const kind = style & (WS_CHILD | WS_POPUP);
                if ((parent >>> 0) === 0)
                {
                    if ((style & WS_CHILD) !== 0)
                    {
                        await user32(as, 'SetWindowLongA', [hwnd, GWL_STYLE,
                            ((style & ~(WS_CHILD | WS_POPUP)) | WS_POPUP) >>> 0]);
                    }
                    await user32(as, 'SetParent', [hwnd, 0]);
                    return 0;
                }
                if (kind !== WS_CHILD)
                {
                    await user32(as, 'SetWindowLongA', [hwnd, GWL_STYLE,
                        ((style & ~(WS_CHILD | WS_POPUP)) | WS_CHILD) >>> 0]);
                    await user32(as, 'SetParent', [hwnd, parent]);
                    return 0;
                }
                return (await user32(as, 'SetParent', [hwnd, parent])) >>> 0;
            },
        },

        /** The value beside the first key that matches, or -1. */
        SHSearchMapInt: {
            sig: 'int SHSearchMapInt(const int *lpKeys, const int *lpValues, int iLen, int iKey)',
            /** @param {number[]} args */
            handler: ([keys, values, length, key])=>{
                if (wholeAddress(keys) === 0 || wholeAddress(values) === 0)
                {
                    return -1;
                }
                // Read as the arrays they are: one past what is mapped faults
                // at once, as Windows' walk would when it got there.
                const count = Math.max(0, length | 0);
                for (let at = 0; at < count; at++)
                {
                    if (guest.i32(wholeAddress(keys) + at * 4) === (key | 0))
                    {
                        return guest.u32(values + at * 4) | 0;
                    }
                }
                return -1;
            },
        },

        /** An array over the caller's block; a growth step of 0 is 1. */
        FDSA_Initialize: {
            sig: 'BOOL FDSA_Initialize(DWORD block_size, DWORD inc, FDSA_info *info, void *mem, '
                + 'DWORD init_blocks)',
            /** @param {number[]} args */
            handler: ([size, inc, info, mem, blocks])=>{
                if (wholeAddress(info) === 0)
                {
                    return 0;
                }
                guest.set32(info + FDSA.count, 0);
                guest.setPtr(info + FDSA.mem, mem);
                guest.set32(info + FDSA.room, blocks);
                guest.set8(info + FDSA.inc, (inc & 0xff) || 1);
                guest.set8(info + FDSA.size, size & 0xff);
                guest.set8(info + FDSA.flags, 0);
                return 1;
            },
        },

        /**
         * FALSE when the array was one shlwapi grew into, which it frees;
         * TRUE when it is still the caller's (Wine's test_fdsa).
         */
        FDSA_Destroy: {
            sig: 'BOOL FDSA_Destroy(FDSA_info *info)',
            /** @param {number[]} args */
            handler: async([info])=>{
                const as = asCaller(host);
                const state = fdsa(info);
                if ((state.flags & FDSA_FLAG_OWN) !== 0)
                {
                    await kernel32(as, 'LocalFree', [state.mem]);
                    return 0;
                }
                return 1;
            },
        },

        /**
         * The item put at `where`, the end for anything past it, the array
         * grown by the step into a block of shlwapi's own when it is full;
         * the place it went.
         */
        FDSA_InsertItem: {
            sig: 'DWORD FDSA_InsertItem(FDSA_info *info, DWORD where, const void *block)',
            /** @param {number[]} args */
            handler: async([info, where, block])=>{
                const as = asCaller(host);
                const state = fdsa(info);
                const at = Math.min(where >>> 0, state.count);
                let mem = state.mem;
                if (state.count >= state.room)
                {
                    const room = state.room + state.inc;
                    const grown = wholeAddress(await kernel32(as, 'LocalAlloc',
                        [LMEM_ZEROINIT, room * state.size]));
                    if (!grown)
                    {
                        return -1;
                    }
                    guest.copy(grown, mem, state.count * state.size);
                    if ((state.flags & FDSA_FLAG_OWN) !== 0)
                    {
                        await kernel32(as, 'LocalFree', [mem]);
                    }
                    mem = grown;
                    guest.setPtr(info + FDSA.mem, mem);
                    guest.set32(info + FDSA.room, room);
                    guest.set8(info + FDSA.flags, state.flags | FDSA_FLAG_OWN);
                }
                guest.copy(mem + (at + 1) * state.size, mem + at * state.size,
                    (state.count - at) * state.size);
                guest.copy(mem + at * state.size, wholeAddress(block), state.size);
                guest.set32(info + FDSA.count, state.count + 1);
                return at;
            },
        },

        /** FALSE past the last item. */
        FDSA_DeleteItem: {
            sig: 'BOOL FDSA_DeleteItem(FDSA_info *info, DWORD where)',
            /** @param {number[]} args */
            handler: ([info, where])=>{
                const state = fdsa(info);
                if ((where >>> 0) >= state.count)
                {
                    return 0;
                }
                const at = wholeAddress(where);
                guest.copy(state.mem + at * state.size, state.mem + (at + 1) * state.size,
                    (state.count - at - 1) * state.size);
                guest.set32(info + FDSA.count, state.count - 1);
                return 1;
            },
        },

        /**
         * A window of the "WorkerA" class shlwapi registers once, one pointer
         * of extra bytes holding `wnd_extra`, and the window procedure the
         * caller gives in place of DefWindowProc's.
         */
        SHCreateWorkerWindowA: {
            sig: 'HWND SHCreateWorkerWindowA(WNDPROC wndProc, HWND hWndParent, DWORD dwExStyle, '
                + 'DWORD dwStyle, HMENU hMenu, LONG_PTR wnd_extra)',
            /** @param {number[]} args */
            handler: ([procedure, parent, exStyle, style, menu, extra])=>{
                const as = asCaller(host);
                // The class, its name after it, and a library's or a procedure's name.
                const name = CLASS.SIZE;
                const text = name + 8;
                return scratch(text + 32, async at=>{
                    guest.setBytes(at + name, encodeAnsi('WorkerA\0'));
                    guest.setBytes(at + text, encodeAnsi('shlwapi.dll\0'));
                    const instance = await kernel32(as, 'GetModuleHandleA', [at + text]);
                    if (!await user32(as, 'GetClassInfoA', [instance, at + name, at]))
                    {
                        // The class's procedure is user32's own export, as the
                        // program's GetProcAddress finds it.
                        guest.setBytes(at + text, encodeAnsi('user32.dll\0'));
                        guest.setBytes(at + text + 16, encodeAnsi('DefWindowProcA\0'));
                        const procedureAddress = await kernel32(as, 'GetProcAddress',
                            [await kernel32(as, 'GetModuleHandleA', [at + text]), at + text + 16]);
                        if (!procedureAddress)
                        {
                            return 0;
                        }
                        guest.fill(at, 0, CLASS.SIZE);
                        guest.setPtr(at + CLASS.lpfnWndProc, wholeAddress(procedureAddress));
                        guest.set32(at + CLASS.cbWndExtra, guest.pointerSize);
                        guest.setPtr(at + CLASS.hInstance, wholeAddress(instance));
                        write(guest, at, CLASS, 'hCursor', await user32(as, 'LoadCursorA',
                            [0, IDC_ARROW]));
                        guest.setPtr(at + CLASS.lpszClassName, at + name);
                        await user32(as, 'RegisterClassA', [at]);
                    }
                    const hwnd = (await user32(as, 'CreateWindowExA', [exStyle | WS_EX_WINDOWEDGE,
                        at + name, 0, style, 0, 0, 0, 0, parent, menu, instance, 0])) >>> 0;
                    if (hwnd)
                    {
                        await user32(as, SET_LONG, [hwnd, 0, extra]);
                        if (wholeAddress(procedure) !== 0)
                        {
                            await user32(as, SET_LONG, [hwnd, GWLP_WNDPROC, procedure]);
                        }
                    }
                    return hwnd;
                });
            },
        },

        GUIDFromStringA: {
            sig: 'BOOL GUIDFromStringA(LPCSTR idstr, CLSID *id)',
            /** @param {number[]} args */
            handler: ([text, guid])=>{
                const bytes = wholeAddress(text) === 0 ? null
                    : parseGuid(guest.cstr(text, 64));
                if (bytes === null || wholeAddress(guid) === 0)
                {
                    return 0;
                }
                guest.setBytes(guid, bytes);
                return 1;
            },
        },

        GUIDFromStringW: {
            sig: 'BOOL GUIDFromStringW(LPCWSTR idstr, CLSID *id)',
            /** @param {number[]} args */
            handler: ([text, guid])=>{
                const bytes = wholeAddress(text) === 0 ? null
                    : parseGuid(guest.wstr(text, 64 * 2));
                if (bytes === null || wholeAddress(guid) === 0)
                {
                    return 0;
                }
                guest.setBytes(guid, bytes);
                return 1;
            },
        },

        /**
         * The variadic pairs of type and value put in the variants last
         * first, as IDispatch::Invoke takes them; an empty type is a 4-byte
         * integer, which is how Windows packs one (Wine's
         * test_SHPackDispParams).
         */
        SHPackDispParams: variadic(
            'HRESULT WINAPIV SHPackDispParams(DISPPARAMS *params, VARIANTARG *args, UINT cnt, ...)',
            ([params, variants, count], rest)=>{
                if (wholeAddress(params) === 0)
                {
                    return E_INVALIDARG;
                }
                const slots = rest.slots();
                const words = slotWordsOf(slots);
                const total = Math.min(count >>> 0, PACK_MOST);
                let next = 0;
                const variant = VARIANT.at(guest.pointerSize);
                const base = wholeAddress(variants);
                for (let at = 0; at < total; at++)
                {
                    const type = slots[next] & 0xffff;
                    next += words;
                    const to = base + (total - 1 - at) * variant.SIZE;
                    guest.set64(to, type === VT_EMPTY ? VT_I4 : type);
                    guest.set32(to + variant.value, slots[next] ?? 0);
                    // Eight bytes: a double, or in a 64-bit process an address.
                    if (WIDE_VARIANTS.has(type) || (words === 2 && !DWORD_VARIANTS.has(type)))
                    {
                        guest.set32(to + variant.value + 4, slots[next + 1] ?? 0);
                    }
                    next += WIDE_VARIANTS.has(type) ? 2 : words;
                }
                const head = DISPPARAMS.at(guest.pointerSize);
                const to = wholeAddress(params);
                guest.fill(to, 0, head.SIZE);
                guest.setPtr(to + head.rgvarg, total ? base : 0);
                guest.set32(to + head.cArgs, total);
                return S_OK;
            }, PACK_MOST * 3),

        /**
         * GetPrivateProfileString with an empty default; the length of the
         * first string it gave (Wine's test_SHGetIniString: the key list of
         * a section is counted to its first key).
         */
        SHGetIniStringW: {
            sig: 'DWORD SHGetIniStringW(LPCWSTR appName, LPCWSTR keyName, LPWSTR out, '
                + 'DWORD outLen, LPCWSTR filename)',
            /** @param {number[]} args */
            handler: ([app, key, out, room, file])=>{
                if ((room >>> 0) === 0 || wholeAddress(out) === 0)
                {
                    return 0;
                }
                const as = asCaller(host);
                return scratch(2, async empty=>{
                    await kernel32(as, 'GetPrivateProfileStringW',
                        [app, key, empty, out, room, file]);
                    return (guest.optionalText(out, true, 0x10000) ?? '').length;
                });
            },
        },

        SHSetIniStringW: {
            sig: 'BOOL SHSetIniStringW(LPCWSTR appName, LPCWSTR keyName, LPCWSTR str, '
                + 'LPCWSTR filename)',
            /** @param {number[]} args */
            handler: async([app, key, value, file])=>
                ((await kernel32(asCaller(host), 'WritePrivateProfileStringW',
                    [app, key, value, file])) ? 1 : 0),
        },

        SHFormatDateTimeA: signed(
            'INT SHFormatDateTimeA(const FILETIME *, DWORD *flags, '
                + 'LPSTR buf, UINT size)',
            shFormatDateTime(false)),
        SHFormatDateTimeW: signed(
            'INT SHFormatDateTimeW(const FILETIME *, DWORD *flags, '
                + 'LPSTR buf, UINT size)',
            shFormatDateTime(true)),

        /**
         * The bits named by the values under the object's key in the shell's
         * compatibility list; 0 for an object with none, and for no CLSID.
         */
        SHGetObjectCompatFlags: {
            sig: 'DWORD SHGetObjectCompatFlags(IUnknown *pUnk, const CLSID *clsid)',
            /** @param {number[]} args */
            handler: async([, clsid])=>{
                const as = asCaller(host);
                if (wholeAddress(clsid) === 0)
                {
                    return 0;
                }
                const name = guest.guid(clsid);
                const path = encodeAnsi(`${COMPAT_OBJECTS}\\${name}\0`);
                return scratch(path.length + 80, async at=>{
                    guest.setBytes(at + 80, path);
                    if (await advapi32(as, 'RegOpenKeyExA',
                        [HKEY_LOCAL_MACHINE, at + 80, 0, KEY_READ, at])
                        !== ERROR_SUCCESS)
                    {
                        return 0;
                    }
                    const key = guest.u32(at);
                    let flags = 0;
                    for (let index = 0; ; index++)
                    {
                        guest.set32(at + 4, 64);
                        if (await advapi32(as, 'RegEnumValueA',
                            [key, index, at + 8, at + 4, 0, 0, 0, 0])
                            !== ERROR_SUCCESS)
                        {
                            break;
                        }
                        flags |= COMPAT_FLAGS[/** @type {keyof typeof COMPAT_FLAGS} */ (
                            guest.cstr(at + 8, 64))] ?? 0;
                    }
                    await advapi32(as, 'RegCloseKey', [key]);
                    return flags >>> 0;
                });
            },
        },

        /**
         * The key the flags name under HKCU or HKLM, a subkey of it when one
         * is named, created when asked; NULL for no root (Vista on).
         */
        SHGetShellKey: {
            sig: 'HKEY SHGetShellKey(DWORD flags, LPCWSTR sub_key, BOOL create)',
            /** @param {number[]} args */
            handler: async([flags, subKey, create])=>(await shellKey(asCaller(host), flags, subKey,
                create !== 0)) >>> 0,
        },

        SKGetValueW: {
            sig: 'HRESULT SKGetValueW(DWORD flags, LPCWSTR subkey, LPCWSTR value, DWORD *type, '
                + 'void *data, DWORD *count)',
            /** @param {number[]} args */
            handler: async([flags, subKey, value, type, data, count])=>{
                const as = asCaller(host);
                const key = await shellKey(as, flags, subKey, false);
                if (!key)
                {
                    return fromWin32(2);
                }
                const status = await advapi32(as, 'RegQueryValueExW',
                    [key, value, 0, type, data, count]);
                await advapi32(as, 'RegCloseKey', [key]);
                return fromWin32(status);
            },
        },

        SKSetValueW: {
            sig: 'HRESULT SKSetValueW(DWORD flags, LPCWSTR subkey, LPCWSTR value, DWORD type, '
                + 'void *data, DWORD count)',
            /** @param {number[]} args */
            handler: async([flags, subKey, value, type, data, count])=>{
                const as = asCaller(host);
                const key = await shellKey(as, flags, subKey, true);
                if (!key)
                {
                    return E_FAIL;
                }
                const status = await advapi32(as, 'RegSetValueExW',
                    [key, value, 0, type, data, count]);
                await advapi32(as, 'RegCloseKey', [key]);
                return fromWin32(status);
            },
        },

        SKDeleteValueW: {
            sig: 'HRESULT SKDeleteValueW(DWORD flags, LPCWSTR subkey, LPCWSTR value)',
            /** @param {number[]} args */
            handler: async([flags, subKey, value])=>{
                const as = asCaller(host);
                const key = await shellKey(as, flags, subKey, false);
                if (!key)
                {
                    return fromWin32(2);
                }
                const status = await advapi32(as, 'RegDeleteValueW', [key, value]);
                await advapi32(as, 'RegCloseKey', [key]);
                return fromWin32(status);
            },
        },

        /** The value in a block of LocalAlloc's the caller frees. */
        SKAllocValueW: {
            sig: 'HRESULT SKAllocValueW(DWORD flags, LPCWSTR subkey, LPCWSTR value, DWORD *type, '
                + 'void **data, DWORD *count)',
            /** @param {number[]} args */
            handler: async([flags, subKey, value, type, dataOut, count])=>{
                const as = asCaller(host);
                if (wholeAddress(dataOut) === 0)
                {
                    return E_INVALIDARG;
                }
                const key = await shellKey(as, flags, subKey, false);
                if (!key)
                {
                    return fromWin32(2);
                }
                try
                {
                    return await scratch(4, async size=>{
                        let status = await advapi32(as, 'RegQueryValueExW',
                            [key, value, 0, type, 0, size]);
                        if (status !== ERROR_SUCCESS)
                        {
                            return fromWin32(status);
                        }
                        const length = guest.u32(size);
                        const block = (await kernel32(as, 'LocalAlloc',
                            [LMEM_ZEROINIT, length + 2])) >>> 0;
                        if (!block)
                        {
                            return E_OUTOFMEMORY;
                        }
                        status = await advapi32(as, 'RegQueryValueExW',
                            [key, value, 0, type, block, size]);
                        if (status !== ERROR_SUCCESS)
                        {
                            await kernel32(as, 'LocalFree', [block]);
                            return fromWin32(status);
                        }
                        guest.setPtr(dataOut, block);
                        if (wholeAddress(count) !== 0)
                        {
                            guest.set32(count, guest.u32(size));
                        }
                        return S_OK;
                    });
                }
                finally
                {
                    await advapi32(as, 'RegCloseKey', [key]);
                }
            },
        },
    };
}

