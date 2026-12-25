/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The serial port calls, on a machine with no serial port.
 *
 * Each of them is a request to the driver of the device the handle names --
 * a control code the serial driver answers -- and no handle here names one:
 * there is no COM device to open, so a handle a program holds is a file, a
 * pipe, an event or nothing. Windows answers such a request by what the
 * handle is: a file system does not handle the serial control codes and says
 * ERROR_INVALID_FUNCTION, as DeviceIoControl does here for any code; anything
 * that is not a file object -- a stale handle, an event, a console -- is
 * ERROR_INVALID_HANDLE. Every call fails, FALSE, through the shared refusals,
 * so a run says once which serial calls a program made.
 *
 * BuildCommDCB needs no port: it reads a control string into a DCB
 * (`comm-dcb.js`).
 */

import { createRefusals } from '../common/refusal.js';
import { applyCommSettings, parseCommString } from './comm-dcb.js';
import { wholeAddress } from '../common/pointers.js';
import { partsOf } from '../../../system/signature.js';

const ERROR_INVALID_FUNCTION = 1;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_INVALID_PARAMETER = 87;
/** How far a control string is read: whole. */
const WHOLE_STRING = 32767;
const ERROR_INVALID_HANDLE = 6;

/** The handle kinds that are file objects, which a driver below them refuses. */
const FILE_OBJECTS = new Set(['file', 'directory', 'pipe', 'pipe-read', 'pipe-write']);

/**
 * Every serial call: the ones a program sets a
 * port up with, the ones it reads its state with, and the line controls.
 */
const SERIAL_CALLS = Object.freeze([
    'BOOL GetCommState(HANDLE hFile, LPDCB lpDCB)',
    'BOOL SetCommState(HANDLE hFile, LPDCB lpDCB)',
    'BOOL SetupComm(HANDLE hFile, DWORD dwInQueue, DWORD dwOutQueue)',
    'BOOL PurgeComm(HANDLE hFile, DWORD dwFlags)',
    'BOOL WaitCommEvent(HANDLE hFile, LPDWORD lpEvtMask, LPOVERLAPPED lpOverlapped)',
    'BOOL ClearCommError(HANDLE hFile, LPDWORD lpErrors, LPCOMSTAT lpStat)',
    'BOOL EscapeCommFunction(HANDLE hFile, DWORD dwFunc)',
    'BOOL GetCommConfig(HANDLE hCommDev, LPCOMMCONFIG lpCC, LPDWORD lpdwSize)',
    'BOOL SetCommConfig(HANDLE hCommDev, LPCOMMCONFIG lpCC, DWORD dwSize)',
    'BOOL GetCommMask(HANDLE hFile, LPDWORD lpEvtMask)',
    'BOOL SetCommMask(HANDLE hFile, DWORD dwEvtMask)',
    'BOOL GetCommTimeouts(HANDLE hFile, LPCOMMTIMEOUTS lpCommTimeouts)',
    'BOOL SetCommTimeouts(HANDLE hFile, LPCOMMTIMEOUTS lpCommTimeouts)',
    'BOOL GetCommModemStatus(HANDLE hFile, LPDWORD lpModemStat)',
    'BOOL GetCommProperties(HANDLE hFile, LPCOMMPROP lpCommProp)',
    'BOOL SetCommBreak(HANDLE hFile)',
    'BOOL ClearCommBreak(HANDLE hFile)',
    'BOOL TransmitCommChar(HANDLE hFile, char cChar)',
]);

/**
 * The calls that name a port rather than hold a handle to one: no port by
 * any name is here, so each fails as for a port that does not exist,
 * ERROR_FILE_NOT_FOUND as CreateFile gives for one.
 */
const PORT_CALLS = Object.freeze([
    'BOOL GetDefaultCommConfigA(LPCSTR lpszName, LPCOMMCONFIG lpCC, LPDWORD lpdwSize)',
    'BOOL GetDefaultCommConfigW(LPCWSTR lpszName, LPCOMMCONFIG lpCC, LPDWORD lpdwSize)',
    'BOOL SetDefaultCommConfigA(LPCSTR lpszName, LPCOMMCONFIG lpCC, DWORD dwSize)',
    'BOOL SetDefaultCommConfigW(LPCWSTR lpszName, LPCOMMCONFIG lpCC, DWORD dwSize)',
    'BOOL CommConfigDialogA(LPCSTR lpszName, HWND hWnd, LPCOMMCONFIG lpCC)',
    'BOOL CommConfigDialogW(LPCWSTR lpszName, HWND hWnd, LPCOMMCONFIG lpCC)',
]);

/**
 * @typedef {Object} CommHost
 * @property {{ typeOf?: (handle: number) => string | undefined | null }} handles
 * @property {(code: number) => void} setLastError
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {import('../common/guest.js').Guest} guest
 */

/**
 * @param {CommHost} host
 */
export function createCommFunctions(host){
    const { guest } = host;
    const refuse = createRefusals({ setLastError: host.setLastError, divergence: host.divergence });

    /** @param {number} handle */
    const kindOf = handle=>{
        try
        {
            return host.handles.typeOf?.(handle >>> 0) ?? null;
        }
        catch (e){
            void e;
            return null;
        }
    };

    const why = 'there is no serial port on this machine';
    const byName = PORT_CALLS.map(sig=>[partsOf(sig).name,
        refuse(sig, { lastError: ERROR_FILE_NOT_FOUND, why })]);

    /**
     * BuildCommDCB and BuildCommDCBAndTimeouts in either width: a string
     * Windows refuses changes nothing and is ERROR_INVALID_PARAMETER; one it
     * takes leaves the last error alone.
     *
     * @param {string} sig
     * @param {boolean} wide @param {boolean} withTimeouts
     */
    const buildDcb = (sig, wide, withTimeouts)=>({
        sig,
        /** @param {number[]} args */
        handler: ([text, dcb, timeouts])=>{
            const settings = (text >>> 0) === 0 ? null
                : parseCommString(guest.text(wholeAddress(text), wide,
                    WHOLE_STRING * (wide ? 2 : 1)));
            if (settings === null)
            {
                host.setLastError(ERROR_INVALID_PARAMETER);
                return 0;
            }
            applyCommSettings(settings, guest, wholeAddress(dcb),
                withTimeouts ? wholeAddress(timeouts) : 0);
            return 1;
        },
    });
    const builders = [
        ['BuildCommDCBA', buildDcb('BOOL BuildCommDCBA(LPCSTR lpDef, LPDCB lpDCB)', false, false)],
        ['BuildCommDCBW', buildDcb('BOOL BuildCommDCBW(LPCWSTR lpDef, LPDCB lpDCB)', true, false)],
        ['BuildCommDCBAndTimeoutsA', buildDcb('BOOL BuildCommDCBAndTimeoutsA(LPCSTR lpDef, '
            + 'LPDCB lpDCB, LPCOMMTIMEOUTS lpCommTimeouts)', false, true)],
        ['BuildCommDCBAndTimeoutsW', buildDcb('BOOL BuildCommDCBAndTimeoutsW(LPCWSTR lpDef, '
            + 'LPDCB lpDCB, LPCOMMTIMEOUTS lpCommTimeouts)', true, true)],
    ];

    const handled = SERIAL_CALLS.map(sig=>{
        const refusal = refuse(sig, { why });
        return [partsOf(sig).name, {
            ...refusal,
            /** @param {number[]} args */
            handler: ([handle])=>{
                const kind = kindOf(handle);
                host.setLastError(kind !== null && FILE_OBJECTS.has(kind)
                    ? ERROR_INVALID_FUNCTION : ERROR_INVALID_HANDLE);
                return refusal.handler();
            },
        }];
    });

    return Object.fromEntries([...builders, ...byName, ...handled]);
}
