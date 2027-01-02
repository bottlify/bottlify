/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * dsetup - the DirectX setup library, as the runtime's own setup leaves it in
 * the system directory.
 *
 * A game's autorun asks it which DirectX the machine has before it decides
 * whether to install one: it loads `dsetup.dll` by name, looks up
 * `DirectXSetupGetVersion` and `DirectXSetupA`, and a library that does not
 * load reads as no DirectX at all -- the installer then refuses, or starts a
 * runtime install, whatever the registry says. The version answered is the
 * one the registry and every DirectX file on this machine carry, 9.0c, and
 * setup has nothing to put down: every interface a runtime installs is one
 * the drawing layer already answers for.
 */

import { DIRECTX_VERSION } from '../advapi32/registry.js';
import { decodeAnsi } from '../kernel32/locale.js';
import { parsePe, rvaToFileOffset } from '../../loader/internal/pe.js';
import { findResource } from '../../loader/internal/resources.js';
import { signed } from '../../../system/signature.js';
import { NO_ROOM } from '../kernel32/vfs.js';
import { asCaller } from '../after-wait.js';

/** DirectXSetup's answer when everything is in place and no restart is needed. */
export const DSETUPERR_SUCCESS = 0;

const ERROR_NOT_ENOUGH_MEMORY = 8;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_RESOURCE_NAME_NOT_FOUND = 1814;

/**
 * The languages a DirectX 9 redistributable's licence is in, by the language
 * id it is asked for -- dsetup32's own table, the two Chinese by their full
 * id and the rest by their primary language -- each its resource's suffix.
 */
const LICENCE_LANGUAGES = new Map([
    [0x804, 'CHS'], [0x404, 'CHT'], [0x05, 'CZE'], [0x13, 'DUT'], [0x09, 'ENG'],
    [0x0c, 'FRN'], [0x07, 'GER'], [0x10, 'ITN'], [0x11, 'JPN'], [0x12, 'KOR'],
    [0x15, 'POL'], [0x16, 'BRZ'], [0x19, 'RUS'], [0x0a, 'SPA'], [0x1d, 'SWE'],
]);

/**
 * The licence text a redistributable's dsetup32.dll carries, as its bytes
 * (`DATA`, `SETUP_AGREEMENT_<language>`), or null when it has none for the
 * language. Language 0 is the system's, English.
 *
 * @param {Uint8Array} library @param {number} language
 * @returns {Uint8Array | null}
 */
function licenceIn(library, language){
    const suffix = language === 0 ? 'ENG'
        : LICENCE_LANGUAGES.get(language) ?? LICENCE_LANGUAGES.get(language & 0x3ff);
    if (!suffix)
    {
        return null;
    }
    try
    {
        const image = parsePe(library, { wide: true });
        const found = findResource(library, image, 'DATA', `SETUP_AGREEMENT_${suffix}`);
        const at = found ? rvaToFileOffset(image, found.rva) : -1;
        return found && at >= 0 ? library.subarray(at, at + found.size) : null;
    }
    catch {
        return null;
    }
}

/**
 * The version as DirectXSetupGetVersion hands it out: the major and minor
 * numbers in one DWORD, high word first, and the release and build in the
 * other, each the decimal number the dotted form spells, as a file version's
 * words are -- `4.09.00.0904` is 0x00040009 and 0x00000388.
 */
const versionWords = (version = DIRECTX_VERSION)=>{
    const [major, minor, release, build] = version.split('.').map(Number);
    return { version: (major << 16 | minor) >>> 0, revision: (release << 16 | build) >>> 0 };
};

/** The default release's words. */
export const DIRECTX_VERSION_WORDS = versionWords();

/**
 * @typedef {Object} DsetupHost
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {import('../common/guest.js').Guest} guest
 * @property {string} [directx]  The version the bottle reports; absent, 9.0c.
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {(code: number) => void} [setLastError]
 * @property {() => string | null} [brought]
 *     Where the program found the dsetup.dll this table is loaded in place of:
 *     its redistributable's dsetup32.dll, beside it, holds the licence.
 * @property {<T>(path: string, use: (bytes: Uint8Array) => T) => T
 *     | typeof import('../kernel32/vfs.js').NO_ROOM | null
 *     | Promise<T | typeof import('../kernel32/vfs.js').NO_ROOM | null>} [withFile]
 *     `use` on a file read into the process (`vfs.js` withFile); null for none
 */

/**
 * @param {DsetupHost} host
 */
export function createDsetupFunctions(host){
    const words = versionWords(host.directx);
    const unlisted = ()=>{
        host.divergence?.('DirectXRegisterApplication',
            'there is no DirectPlay lobby list to change');
        return 1;
    };
    /**
     * Installs the runtime from the redistributable at the path. What it would
     * copy is no newer than what is here, so it copies nothing and says the
     * install succeeded without a restart, which is what a caller that
     * installs whenever it is unsure goes on from.
     */
    const setup = {
        argBytes: 12,
        handler: ()=>DSETUPERR_SUCCESS,
    };

    /** @param {number} code */
    const fail = code=>{
        host.setLastError?.(code);
        return 0;
    };

    /**
     * The licence of the redistributable the program brought, which a game's
     * autorun shows in a window of its own before it installs. Asked with no
     * room, the characters it needs, its terminator counted; with room, the
     * text and that count; with too little, 0 and ERROR_INVALID_PARAMETER --
     * dsetup32's own answers. The text is the copy's: this table only stands
     * in for the library that would have read it.
     *
     * @param {string} sig @param {boolean} wide
     */
    const licence = (sig, wide)=>({
        sig,
        /** @param {number[]} args */
        handler: async([buffer, room, language])=>{
            const as = asCaller(host);
            const to = buffer;
            const capacity = room >>> 0;
            if (to !== 0 && capacity !== 0)
            {
                host.guest.setText(to, '', wide);
            }
            const copy = host.brought?.() ?? null;
            // The library read into the process, as LoadLibraryEx reads it for
            // its resource; the licence's own copy kept, the library let go.
            const bytes = copy === null ? null
                : await host.withFile?.(copy.replace(/[^\\/]*$/, 'dsetup32.dll'),
                    library=>licenceIn(library, language & 0xffff)?.slice() ?? null) ?? null;
            if (bytes === NO_ROOM)
            {
                return as(()=>fail(ERROR_NOT_ENOUGH_MEMORY));
            }
            if (!bytes)
            {
                return as(()=>fail(ERROR_RESOURCE_NAME_NOT_FOUND));
            }
            const text = wide ? decodeAnsi(bytes) : '';
            const needed = (wide ? text.length : bytes.length) + 1;
            if (capacity === 0)
            {
                return needed;
            }
            if (capacity < needed || to === 0)
            {
                return as(()=>fail(ERROR_INVALID_PARAMETER));
            }
            if (wide)
            {
                host.guest.writeWide(to, text);
            }
            else
            {
                // The licence's own bytes, already in its code page.
                host.guest.setBytes(to, bytes);
                host.guest.set8(to + bytes.length, 0);
            }
            return needed;
        },
    });

    return {
        /**
         * TRUE, with the installed version in whichever of the two the caller
         * passed; either may be NULL when that half is not wanted.
         */
        DirectXSetupGetVersion: {
            sig: 'INT DirectXSetupGetVersion(DWORD *pdwVersion, DWORD *pdwMinorVersion)',
            /** @param {number[]} args */
            handler: ([version, revision])=>{
                if (version !== 0)
                {
                    host.guest.set32(version, words.version);
                }
                if (revision !== 0)
                {
                    host.guest.set32(revision, words.revision);
                }
                return 1;
            },
        },

        DirectXSetupA: signed(
            'INT DirectXSetupA(HWND hWnd, LPSTR lpszRootPath, '
                + 'DWORD dwFlags)',
            setup),
        DirectXSetupW: signed(
            'INT DirectXSetupW(HWND hWnd, LPWSTR lpszRootPath, '
                + 'DWORD dwFlags)',
            setup),
        DirectXSetupGetEULAA: licence('UINT DirectXSetupGetEULAA(LPSTR lpszEULA, UINT cchEULA, '
            + 'WORD LangID)', false),
        DirectXSetupGetEULAW: licence('UINT DirectXSetupGetEULAW(LPWSTR lpszEULA, UINT cchEULA, '
            + 'WORD LangID)', true),

        // The rest of what a program that brought its own copy may look up:
        // this one is loaded in its place, and an export it lacks would be a
        // failure the copy never had.

        /** Nothing installs, so nothing reports. */
        DirectXSetupSetCallback: {
            sig: 'INT DirectXSetupSetCallback(DSETUP_CALLBACK Callback)',
            handler: ()=>0,
        },
        DirectXSetupIsJapan: { sig: 'BOOL DirectXSetupIsJapan(void)', handler: ()=>0 },
        DirectXSetupIsJapanNec: { sig: 'BOOL DirectXSetupIsJapanNec(void)', handler: ()=>0 },
        /**
         * A display or sound driver from the redistributable: the devices here
         * are the engine's, so there is none to put down.
         */
        DirectXDeviceDriverSetupA: {
            sig: 'INT DirectXDeviceDriverSetupA(HWND, '
                + 'LPSTR driverClass, LPSTR driverPath, LPDWORD version)',
            handler: ()=>DSETUPERR_SUCCESS,
        },
        DirectXDeviceDriverSetupW: {
            sig: 'INT DirectXDeviceDriverSetupW(HWND, '
                + 'LPSTR driverClass, LPSTR driverPath, LPDWORD version)',
            handler: ()=>DSETUPERR_SUCCESS,
        },
        /**
         * A game's entry in the DirectPlay lobby's list, which nothing here
         * reads: answered as done, and said.
         */
        DirectXRegisterApplicationA: {
            sig: 'BOOL DirectXRegisterApplicationA(HWND, '
                + 'LPDIRECTXREGISTERAPPA)',
            handler: ()=>unlisted(),
        },
        DirectXRegisterApplicationW: {
            sig: 'BOOL DirectXRegisterApplicationW(HWND, '
                + 'LPDIRECTXREGISTERAPPA)',
            handler: ()=>unlisted(),
        },
        DirectXUnRegisterApplication: {
            sig: 'BOOL DirectXUnRegisterApplication(HWND, LPGUID)',
            handler: ()=>unlisted(),
        },
    };
}
