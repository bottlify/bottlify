/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { struct } from '../../../system/layout.js';
import { wholeAddress } from '../common/pointers.js';

/**
 * netapi32's NetBIOS, tapi32 and SensApi -- the libraries a program links to
 * ask about network adapters, modems and connectivity, on a machine that has
 * none of them.
 *
 * A game of this era links all three for its online and modem modes and asks
 * them once at start-up; a library missing from the system stops it loading at
 * all. Each answers what a real machine without that hardware answers: NetBIOS
 * enumerates no adapters and refuses every other command with "invalid adapter
 * number", TAPI initialises with no line devices and refuses any device or line
 * it is given, and the network is not alive. Declared so each call pops what it
 * was pushed.
 */

/** NCB's fields before its reserve, which nb30.h sizes by the width. */
const NCB_HEAD = /** @type {const} */ ([['ncb_command', 'u8'], ['ncb_retcode', 'u8'], ['ncb_lsn', 'u8'],
    ['ncb_num', 'u8'], ['ncb_buffer', 'ptr'], ['ncb_length', 'u16'], ['ncb_callname', 'u8', 16],
    ['ncb_name', 'u8', 16], ['ncb_rto', 'u8'], ['ncb_sto', 'u8'], ['ncb_post', 'ptr'],
    ['ncb_lana_num', 'u8'], ['ncb_cmd_cplt', 'u8']]);
/** NCB at each width: its reserve 10 bytes at 32 bits and 18 at 64, then the event. */
const NCB = {
    4: struct([...NCB_HEAD, ['ncb_reserve', 'u8', 10], ['ncb_event', 'handle']]),
    8: struct([...NCB_HEAD, ['ncb_reserve', 'u8', 18], ['ncb_event', 'handle']]),
};
const ERROR_INVALID_PARAMETER = 87;
const NCBENUM = 0x37;
const ASYNCH = 0x80;
const NRC_GOODRET = 0x00;
const NRC_BUFLEN = 0x01;
const NRC_BRIDGE = 0x23;

const LINEERR_BADDEVICEID = 0x80000002;
const LINEERR_INVALAPPHANDLE = 0x80000015;
const LINEERR_INVALCALLHANDLE = 0x80000018;
const LINEERR_INVALLINEHANDLE = 0x8000002b;
const LINEERR_INVALPOINTER = 0x80000035;

/**
 * @typedef {Object} OfflineHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} [setLastError]
 */

/** @param {OfflineHost} host */
export function createNetbiosFunctions(host){
    return {
        /**
         * NCBENUM lists the adapters: a LANA_ENUM whose count is 0. Every
         * other command names an adapter, and none is there. The answer goes
         * into the NCB's return and completion codes as well, which is where
         * a caller polling an asynchronous command reads it.
         */
        Netbios: {
            sig: 'UCHAR Netbios(PNCB pncb)',
            /** @param {number[]} args */
            handler: ([ncb])=>{
                const { guest } = host;
                if (ncb === 0)
                {
                    return NRC_BRIDGE;
                }
                const N = NCB[guest.pointerSize].at(guest.pointerSize);
                const command = guest.u8(ncb + N.ncb_command) & ~ASYNCH;
                let code = NRC_BRIDGE;
                if (command === NCBENUM)
                {
                    const buffer = guest.ptr(ncb + N.ncb_buffer);
                    code = buffer && guest.u16(ncb + N.ncb_length) ? NRC_GOODRET : NRC_BUFLEN;
                    if (code === NRC_GOODRET)
                    {
                        guest.set8(buffer, 0);
                    }
                }
                guest.set8(ncb + N.ncb_retcode, code);
                guest.set8(ncb + N.ncb_cmd_cplt, code);
                return code;
            },
        },
    };
}

/** @param {OfflineHost} host */
export function createTelephonyFunctions(host){
    /** The application handles lineInitialize gave and lineShutdown has not taken back. */
    const apps = new Set();
    let nextApp = 0x7a900004;

    /** @param {string} sig @param {number} error */
    const refuse = (sig, error)=>({ sig, handler: ()=>error });
    /** @param {string} sig */
    const device = sig=>({
        sig,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [app])=>apps.has(app >>> 0)
            ? LINEERR_BADDEVICEID : LINEERR_INVALAPPHANDLE,
    });

    return {
        lineInitialize: {
            sig: 'LONG lineInitialize(LPHLINEAPP lphLineApp, HINSTANCE hInstance, '
                + 'LINECALLBACK lpfnCallback, LPCSTR lpszAppName, LPDWORD lpdwNumDevs)',
            /** @param {number[]} args */
            handler: ([out, , , , count])=>{
                if (!out || !count)
                {
                    return LINEERR_INVALPOINTER;
                }
                const app = nextApp;
                nextApp += 4;
                apps.add(app);
                host.guest.set32(out, app);
                host.guest.set32(count, 0);
                return 0;
            },
        },
        lineShutdown: {
            sig: 'LONG lineShutdown(HLINEAPP hLineApp)',
            /** @param {number[]} args */
            handler: ([app])=>apps.delete(app >>> 0) ? 0 : LINEERR_INVALAPPHANDLE,
        },
        lineNegotiateAPIVersion: device('LONG lineNegotiateAPIVersion(HLINEAPP hLineApp, '
            + 'DWORD dwDeviceID, DWORD dwAPILowVersion, DWORD dwAPIHighVersion, '
            + 'LPDWORD lpdwAPIVersion, LPLINEEXTENSIONID lpExtensionID)'),
        lineGetDevCaps: device('LONG lineGetDevCaps(HLINEAPP hLineApp, DWORD dwDeviceID, '
            + 'DWORD dwAPIVersion, DWORD dwExtVersion, LPLINEDEVCAPS lpLineDevCaps)'),
        lineOpen: device('LONG lineOpen(HLINEAPP hLineApp, DWORD dwDeviceID, LPHLINE lphLine, '
            + 'DWORD dwAPIVersion, DWORD dwExtVersion, DWORD_PTR dwCallbackInstance, '
            + 'DWORD dwPrivileges, DWORD dwMediaModes, LPLINECALLPARAMS const lpCallParams)'),
        /** No line was ever opened. */
        lineClose: refuse('LONG lineClose(HLINE hLine)', LINEERR_INVALLINEHANDLE),
        lineMakeCall: refuse('LONG lineMakeCall(HLINE hLine, LPHCALL lphCall, '
            + 'LPCSTR lpszDestAddress, DWORD dwCountryCode, LPLINECALLPARAMS const lpCallParams)',
        LINEERR_INVALLINEHANDLE),
        lineGetID: refuse('LONG lineGetID(HLINE hLine, DWORD dwAddressID, HCALL hCall, '
            + 'DWORD dwSelect, LPVARSTRING lpDeviceID, LPCSTR lpszDeviceClass)',
        LINEERR_INVALLINEHANDLE),
        lineAnswer: refuse('LONG lineAnswer(HCALL hCall, LPCSTR lpsUserUserInfo, DWORD dwSize)',
            LINEERR_INVALCALLHANDLE),
    };
}

/**
 * wtsapi32's session notifications: a window asks to be told of a session
 * being connected, locked or switched. The one session here never changes,
 * so the registration is kept and no WM_WTSSESSION_CHANGE ever comes.
 */
export function createSessionNotificationFunctions(){
    return {
        WTSRegisterSessionNotification: {
            sig: 'BOOL WTSRegisterSessionNotification(HWND hWnd, '
                + 'DWORD dwFlags)',
            handler: ()=>1,
        },
        WTSUnRegisterSessionNotification: {
            sig: 'BOOL WTSUnRegisterSessionNotification(HWND hWnd)',
            handler: ()=>1,
        },
    };
}

/** @param {OfflineHost} host */
export function createSensFunctions(host){
    /** @param {string} sig */
    const unreachable = sig=>({
        sig,
        /** @param {number[]} args */
        handler: ([destination])=>{
            host.setLastError?.(wholeAddress(destination) === 0 ? ERROR_INVALID_PARAMETER : 0);
            return 0;
        },
    });
    return {
        /**
         * FALSE with a last error of 0 is the documented answer for "no
         * connectivity", as opposed to a failure to find out.
         */
        IsNetworkAlive: {
            sig: 'BOOL IsNetworkAlive(LPDWORD lpdwFlags)',
            handler: ()=>{
                host.setLastError?.(0);
                return 0;
            },
        },

        IsDestinationReachableA: unreachable(
            'BOOL IsDestinationReachableA(LPCSTR lpszDestination, LPQOCINFO lpQOCInfo)'),
        IsDestinationReachableW: unreachable(
            'BOOL IsDestinationReachableW(LPCWSTR lpszDestination, LPQOCINFO lpQOCInfo)'),
    };
}
