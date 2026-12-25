/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * winspool - the print spooler, of which this machine has none.
 *
 * A program built on an application framework imports these whether or not it
 * ever prints, and the library has to be there for it to load at all. A
 * machine with no printer installed answers the same way a real one does:
 * there is no printer by that name, so nothing opens and nothing has
 * properties. Each is declared so it pops what it was pushed.
 *
 * Four families follow from that one fact. A listing succeeds and lists
 * nothing. A call on a printer, job or form handle is handed a handle no call
 * here ever gave out. A call naming a printer, monitor, driver or print
 * processor names one that does not exist. And a change to the spooler's own
 * setup -- adding a printer, a driver, a monitor -- is refused as it is for a
 * user who may not make it. What exists without any printer, the spooler's
 * directories, is answered for real.
 */

import { partsOf, signed } from '../../../system/signature.js';

/** ERROR_INVALID_PRINTER_NAME: what opening a printer that is not there says. */
const ERROR_INVALID_PRINTER_NAME = 1801;
const ERROR_SUCCESS = 0;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_ACCESS_DENIED = 5;
const ERROR_INVALID_HANDLE = 6;
const ERROR_NOT_ENOUGH_MEMORY = 8;
const ERROR_NOT_SUPPORTED = 50;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_INVALID_LEVEL = 124;
const ERROR_CANCELLED = 1223;
const RPC_S_SERVER_UNAVAILABLE = 1722;
const RPC_X_NULL_REF_POINTER = 1780;
const ERROR_INVALID_USER_BUFFER = 1784;
const ERROR_UNKNOWN_PRINTER_DRIVER = 1797;
const ERROR_UNKNOWN_PRINTPROCESSOR = 1798;
const ERROR_INVALID_ENVIRONMENT = 1805;
const ERROR_UNKNOWN_PRINT_MONITOR = 3000;

const TRUE = 1;
const FALSE = 0;

/**
 * The printing environments by name, case-insensitive, and the directory each
 * keeps its files under. An absent or empty one is this machine's own.
 */
const ENVIRONMENTS = new Map([
    ['windows nt x86', 'W32X86'],
    ['windows 4.0', 'WIN40'],
    ['windows x64', 'x64'],
    ['windows ia64', 'IA64'],
]);
const OWN_ENVIRONMENT = 'W32X86';

/** Where the spooler keeps drivers and print processors, under the Windows directory. */
const DRIVER_ROOT = 'C:\\WINDOWS\\system32\\spool\\DRIVERS\\';
const PROCESSOR_ROOT = 'C:\\WINDOWS\\system32\\spool\\PRTPROCS\\';

/**
 * @typedef {Object} SpoolerHost
 * @property {(code: number) => void} [setLastError]
 * @property {import('../common/guest.js').Guest} guest
 */

/**
 * @param {SpoolerHost} host
 * @returns {Record<string, { sig: string, handler: (...args: any[]) => any }>}
 */
export function createSpoolerFunctions(host){
    /** @param {number} code @returns {number} FALSE, so a handler can return it directly */
    const fail = code=>{
        host.setLastError?.(code);
        return FALSE;
    };

    const { guest } = host;

    /**
     * A string argument, at most 1024 units of it; a null pointer is the
     * empty string, which is what every call here takes it to mean.
     *
     * @param {number} pointer @param {boolean} wide
     */
    const nameAt = (pointer, wide)=>(pointer === 0 ? ''
        : guest.text(pointer, wide, wide ? 2048 : 1024));

    /**
     * The directory name of a printing environment, or null for one there is
     * no such thing as.
     *
     * @param {number} pointer @param {boolean} wide
     */
    const environmentOf = (pointer, wide)=>{
        const name = nameAt(pointer, wide);
        if (name === '')
        {
            return OWN_ENVIRONMENT;
        }
        return ENVIRONMENTS.get(name.toLowerCase()) ?? null;
    };

    /**
     * A listing of what the spooler has, which is nothing: none needed and
     * none returned, and the last error cleared, as on a machine with no
     * printer. A level the listing does not have is refused first.
     *
     * @param {string} sig
     * @param {number[]} levels
     * @param {number} levelAt     The argument that is the level.
     * @param {number} neededAt    The argument that points at pcbNeeded.
     * @param {number} [environmentAt]  The argument naming an environment, if any.
     * @param {boolean} [wide]
     */
    const listing = (sig, levels, levelAt, neededAt, environmentAt, wide = false)=>({
        sig,
        /** @param {number[]} args */
        handler: args=>{
            if (environmentAt !== undefined && environmentOf(args[environmentAt], wide) === null)
            {
                return fail(ERROR_INVALID_ENVIRONMENT);
            }
            if (!levels.includes(args[levelAt] >>> 0))
            {
                return fail(ERROR_INVALID_LEVEL);
            }
            const needed = args[neededAt];
            const returned = args[neededAt + 1];
            if (!needed || !returned)
            {
                return fail(RPC_X_NULL_REF_POINTER);
            }
            guest.set32(needed, 0);
            guest.set32(returned, 0);
            host.setLastError?.(ERROR_SUCCESS);
            return TRUE;
        },
    });

    /**
     * The calls on a printer, job, form or change-notification handle, none of
     * which exists. Each answers FALSE - StartDocPrinter's failure is 0 too -
     * or, of those that answer with their error, the error itself.
     *
     * @param {string[]} signatures @param {boolean} [errorIsAnswer]
     */
    const onHandles = (signatures, errorIsAnswer = false)=>{
        const handler = ()=>{
            host.setLastError?.(ERROR_INVALID_HANDLE);
            return errorIsAnswer ? ERROR_INVALID_HANDLE : FALSE;
        };
        const noRoom = errorIsAnswer ? ERROR_NOT_ENOUGH_MEMORY : FALSE;
        return Object.fromEntries(signatures.map(sig=>[partsOf(sig).name,
            { sig, noRoom, handler }]));
    };

    /**
     * A call naming a printer, of which there is none by any name.
     *
     * @param {string} sig @param {number} [answer]
     */
    const noPrinter = (sig, answer = FALSE)=>({
        sig,
        handler: ()=>{
            host.setLastError?.(ERROR_INVALID_PRINTER_NAME);
            return answer;
        },
    });

    const noDefaultPrinter = {
        sig: 'BOOL GetDefaultPrinter(LPWSTR pszBuffer, LPDWORD pcchBuffer)',
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [, count])=>{
            if (!count)
            {
                return fail(ERROR_INVALID_PARAMETER);
            }
            guest.set32(count, 0);
            return fail(ERROR_FILE_NOT_FOUND);
        },
    };

    /**
     * An installation the user may not make: a level the structure does not
     * have, then a missing structure, then no permission.
     *
     * @param {string} sig @param {number[]} levels
     */
    const install = (sig, levels)=>({
        sig,
        /** @param {number[]} args */
        handler: ([, level, info])=>{
            if (!levels.includes(level >>> 0))
            {
                return fail(ERROR_INVALID_LEVEL);
            }
            return fail(!info ? ERROR_INVALID_PARAMETER : ERROR_ACCESS_DENIED);
        },
    });

    /**
     * A port named for a monitor to add, configure or delete it. No monitor
     * is installed, so no port name is one a monitor answers for; Windows XP
     * says the operation is not supported.
     */
    const portCall = {
        /** @param {number[]} args */
        handler: ([, , name])=>fail(!name ? RPC_X_NULL_REF_POINTER
            : ERROR_NOT_SUPPORTED),
    };

    /**
     * A removal of something named in an environment: the environment must
     * be one, and then the thing named is not there.
     *
     * @param {string} sig @param {number} missing
     */
    const removal = (sig, missing)=>({
        sig,
        /** @param {number[]} args */
        handler: ([, environment])=>fail(environmentOf(environment, true) === null
            ? ERROR_INVALID_ENVIRONMENT : missing),
    });

    /**
     * GetPrinterDriverDirectory and GetPrintProcessorDirectory: where the
     * spooler keeps its files, which it has with or without a printer. The
     * size is in bytes, terminator included, on success and failure alike.
     *
     * @param {string} sig
     * @param {string} root @param {boolean} wide
     */
    const directory = (sig, root, wide)=>({
        sig,
        /** @param {number[]} args */
        handler: ([server, environment, level, buffer, size, needed])=>{
            const name = nameAt(server, wide);
            if (name !== '')
            {
                // Another machine's spooler is behind a network this one has not.
                return fail(RPC_S_SERVER_UNAVAILABLE);
            }
            const folder = environmentOf(environment, wide);
            if (folder === null)
            {
                return fail(ERROR_INVALID_ENVIRONMENT);
            }
            if ((level >>> 0) !== 1)
            {
                return fail(ERROR_INVALID_LEVEL);
            }
            if (!needed)
            {
                return fail(RPC_X_NULL_REF_POINTER);
            }
            const path = root + folder;
            const length = (path.length + 1) * (wide ? 2 : 1);
            guest.set32(needed, length);
            if ((size >>> 0) < length)
            {
                return fail(ERROR_INSUFFICIENT_BUFFER);
            }
            if (!buffer)
            {
                return fail(ERROR_INVALID_USER_BUFFER);
            }
            guest.setText(buffer, path, wide);
            return TRUE;
        },
    });

    /** A monitor needs a name, and then there is none by it. */
    const deleteMonitor = {
        sig: 'BOOL DeleteMonitorW(LPWSTR pName, LPWSTR pEnvironment, LPWSTR pMonitorName)',
        /** @param {number[]} args */
        handler: ([, , name])=>fail(nameAt(name, true) === ''
            ? ERROR_INVALID_PARAMETER : ERROR_UNKNOWN_PRINT_MONITOR),
    };

    /** -1 is its failure. */
    const deviceCapabilities = noPrinter('int DeviceCapabilities(LPCSTR pDevice, LPCSTR pPort, '
        + 'WORD fwCapability, LPSTR pOutput, const DEVMODEA *pDevMode)', -1);

    return {
        /**
         * There is no default printer: FALSE, ERROR_FILE_NOT_FOUND as the
         * documentation says, and no characters needed. A missing count is
         * ERROR_INVALID_PARAMETER first.
         */
        GetDefaultPrinterW: noDefaultPrinter,
        /** GetDefaultPrinterW */
        GetDefaultPrinterA: noDefaultPrinter,
        /**
         * No printer by any name to make the default, and NULL (the first
         * printer there is) finds none either.
         */
        SetDefaultPrinterW: noPrinter('BOOL SetDefaultPrinterW(LPCWSTR pszPrinter)'),
        /** SetDefaultPrinterW */
        SetDefaultPrinterA: noPrinter('BOOL SetDefaultPrinterA(LPCSTR)'),

        OpenPrinterA: noPrinter('BOOL OpenPrinterA(LPSTR pPrinterName, LPHANDLE phPrinter, '
            + 'LPPRINTER_DEFAULTSA)'),
        /** OpenPrinterA */
        OpenPrinterW: noPrinter('BOOL OpenPrinterW(LPWSTR, LPHANDLE, LPPRINTER_DEFAULTSW)'),

        /** Negative is the documented failure, since zero and above are sizes. */
        DocumentPropertiesA: {
            sig: 'LONG DocumentPropertiesA(HWND, HANDLE hPrinter, '
                + 'LPSTR pDeviceName, PDEVMODEA out, PDEVMODEA in, '
                + 'DWORD fMode)',
            handler: ()=>-1,
        },
        DocumentPropertiesW: {
            sig: 'LONG DocumentPropertiesW(HWND, HANDLE hPrinter, '
                + 'LPSTR pDeviceName, PDEVMODEA out, PDEVMODEA in, '
                + 'DWORD fMode)',
            handler: ()=>-1,
        },

        /** DocumentProperties with its dialog, and the same negative failure. */
        AdvancedDocumentPropertiesW: {
            sig: 'LONG AdvancedDocumentPropertiesW(HWND, HANDLE hPrinter, LPWSTR pDeviceName, '
                + 'PDEVMODEW pDevModeOutput, PDEVMODEW pDevModeInput)',
            handler: ()=>{
                host.setLastError?.(ERROR_INVALID_HANDLE);
                return -1;
            },
        },

        EnumPrintersA: listing('BOOL EnumPrinters(DWORD Flags, LPTSTR Name, DWORD Level, LPBYTE, '
            + 'DWORD cbBuf, LPDWORD pcbNeeded, LPDWORD pcReturned)', [1, 2, 4, 5], 2, 5),
        EnumPrintersW: listing('BOOL EnumPrintersW(DWORD Flags, LPTSTR Name, DWORD Level, LPBYTE, '
            + 'DWORD cbBuf, LPDWORD pcbNeeded, LPDWORD pcReturned)', [1, 2, 4, 5], 2, 5),

        /** Nothing to print to, so no port to list: none needed, none returned. */
        EnumPortsA: listing('BOOL EnumPorts(LPTSTR pName, DWORD Level, LPBYTE pPort, DWORD cbBuf, '
            + 'LPDWORD pcbNeeded, LPDWORD pcReturned)', [1, 2], 1, 4),
        EnumPortsW: listing('BOOL EnumPortsW(LPTSTR pName, DWORD Level, LPBYTE pPort, '
            + 'DWORD cbBuf, LPDWORD pcbNeeded, LPDWORD pcReturned)', [1, 2], 1, 4),

        EnumMonitorsW: listing('BOOL EnumMonitorsW(LPWSTR pName, DWORD Level, LPBYTE, DWORD, '
            + 'LPDWORD, LPDWORD)', [1, 2], 1, 4),

        EnumPrintProcessorsW: listing('BOOL EnumPrintProcessorsW(LPWSTR pName, '
            + 'LPWSTR pEnvironment, DWORD Level, LPBYTE, DWORD, LPDWORD pcbNeeded, '
            + 'LPDWORD pcReturned)', [1], 2, 5, 1, true),

        EnumPrinterDriversW: listing('BOOL EnumPrinterDriversW(LPWSTR pName, LPWSTR pEnvironment, '
            + 'DWORD Level, LPBYTE, DWORD, LPDWORD pcbNeeded, '
            + 'LPDWORD pcReturned)', [1, 2, 3, 4, 5, 6, 8], 2, 5, 1, true),

        /** Of a print processor, and there is none to name. */
        EnumPrintProcessorDatatypesW: {
            sig: 'BOOL EnumPrintProcessorDatatypesW(LPWSTR pName, LPWSTR pPrintProcessorName, '
                + 'DWORD Level, LPBYTE, DWORD, LPDWORD, LPDWORD)',
            /** @param {number[]} args */
            handler: ([, , level])=>fail((level >>> 0) !== 1 ? ERROR_INVALID_LEVEL
                : ERROR_UNKNOWN_PRINTPROCESSOR),
        },

        ...onHandles([
            'BOOL ClosePrinter(HANDLE hPrinter)',
            'BOOL GetPrinterW(HANDLE hPrinter, DWORD Level, LPBYTE, DWORD, LPDWORD)',
            'BOOL SetPrinterW(HANDLE hPrinter, DWORD Level, LPBYTE, DWORD Command)',
            'BOOL DeletePrinter(HANDLE hPrinter)',
            'BOOL ResetPrinterW(HANDLE hPrinter, LPPRINTER_DEFAULTSW)',
            'BOOL AbortPrinter(HANDLE hPrinter)',
            'DWORD StartDocPrinterW(HANDLE hPrinter, DWORD Level, LPBYTE pDocInfo)',
            'BOOL EndDocPrinter(HANDLE hPrinter)',
            'BOOL StartPagePrinter(HANDLE hPrinter)',
            'BOOL EndPagePrinter(HANDLE hPrinter)',
            'BOOL WritePrinter(HANDLE hPrinter, LPVOID pBuf, DWORD cbBuf, LPDWORD pcWritten)',
            'BOOL ReadPrinter(HANDLE hPrinter, LPVOID pBuf, DWORD cbBuf, LPDWORD pNoBytesRead)',
            'BOOL GetPrinterDriverW(HANDLE hPrinter, LPWSTR pEnvironment, DWORD Level, '
                + 'LPBYTE pDriverInfo, DWORD cbBuf, LPDWORD pcbNeeded)',
            'BOOL FindClosePrinterChangeNotification(HANDLE hChange)',
            'BOOL AddJobW(HANDLE hPrinter, DWORD Level, LPBYTE, DWORD, LPDWORD)',
            'BOOL ScheduleJob(HANDLE hPrinter, DWORD dwJobID)',
            'BOOL GetJobA(HANDLE hPrinter, DWORD JobId, DWORD Level, LPBYTE pJob, DWORD cbBuf, '
                + 'LPDWORD pcbNeeded)',
            'BOOL GetJobW(HANDLE hPrinter, DWORD JobId, DWORD Level, LPBYTE pJob, DWORD cbBuf, '
                + 'LPDWORD pcbNeeded)',
            'BOOL SetJobW(HANDLE hPrinter, DWORD JobId, DWORD Level, LPBYTE, DWORD Command)',
            'BOOL EnumJobsW(HANDLE hPrinter, DWORD FirstJob, DWORD NoJobs, DWORD Level, '
                + 'LPBYTE pJob, DWORD cbBuf, LPDWORD pcbNeeded, LPDWORD pcReturned)',
            'BOOL AddFormW(HANDLE hPrinter, DWORD Level, LPBYTE pForm)',
            'BOOL DeleteFormW(HANDLE hPrinter, LPWSTR pFormName)',
            'BOOL GetFormW(HANDLE hPrinter, LPWSTR pFormName, DWORD Level, LPBYTE, DWORD, LPDWORD)',
            'BOOL SetFormW(HANDLE hPrinter, LPWSTR pFormName, DWORD Level, LPBYTE pForm)',
            'BOOL EnumFormsW(HANDLE hPrinter, DWORD Level, LPBYTE, DWORD, LPDWORD, LPDWORD)',
        ]),
        // The printer-data calls answer with their error, not with a BOOL.
        ...onHandles([
            'DWORD GetPrinterDataW(HANDLE, LPWSTR pValueName, LPDWORD pType, LPBYTE, DWORD nSize, '
                + 'LPDWORD pcbNeeded)',
            'DWORD GetPrinterDataExW(HANDLE hPrinter, LPCWSTR pKeyName, LPCWSTR pValueName, '
                + 'LPDWORD pType, LPBYTE pData, DWORD nSize, LPDWORD pcbNeeded)',
            'DWORD SetPrinterDataW(HANDLE, LPWSTR pValueName, DWORD Type, LPBYTE, DWORD)',
            'DWORD SetPrinterDataExW(HANDLE, LPCWSTR, LPCWSTR, DWORD Type, LPBYTE, DWORD)',
            'DWORD DeletePrinterDataExW(HANDLE, LPCWSTR pKeyName, LPCWSTR pValueName)',
            'DWORD EnumPrinterDataW(HANDLE hPrinter, DWORD dwIndex, LPWSTR pValueName, '
                + 'DWORD cbValueName, LPDWORD pcbValueName, LPDWORD pType, LPBYTE pData, '
                + 'DWORD cbData, LPDWORD pcbData)',
            'DWORD EnumPrinterDataExW(HANDLE, LPCWSTR pKeyName, LPBYTE, DWORD, LPDWORD, LPDWORD)',
            'DWORD EnumPrinterKeyW(HANDLE, LPCWSTR pKeyName, LPWSTR, DWORD, LPDWORD)',
        ], true),

        /** No printer, here or shared */
        AddPrinterConnectionW: noPrinter('BOOL AddPrinterConnectionW(LPWSTR pName)'),
        DeletePrinterConnectionW: noPrinter('BOOL DeletePrinterConnectionW(LPWSTR pName)'),

        DeviceCapabilities: deviceCapabilities,
        DeviceCapabilitiesA: deviceCapabilities,
        DeviceCapabilitiesW: deviceCapabilities,

        /**
         * The old driver entry, failing as
         *   DocumentProperties does.
         */
        ExtDeviceMode: noPrinter('LONG ExtDeviceMode(HWND, HANDLE hInst, '
            + 'LPDEVMODEA pDevModeOutput, LPSTR pDeviceName, LPSTR pPort, '
            + 'LPDEVMODEA pDevModeInput, LPSTR pProfile, DWORD fMode)', -1),

        /**
         * The browse dialog has no one to choose in it and no network to
         * browse: closed without a printer.
         */
        ConnectToPrinterDlg: {
            sig: 'HANDLE ConnectToPrinterDlg(HWND hwnd, DWORD Flags)',
            handler: ()=>{
                host.setLastError?.(ERROR_CANCELLED);
                return 0;
            },
        },

        /** The spooler is as ready as it will be */
        SpoolerInit: { sig: 'BOOL SpoolerInit(void)', handler: ()=>TRUE },

        /** A null handle */
        AddPrinterW: install('HANDLE AddPrinterW(LPWSTR pName, DWORD Level, '
            + 'LPBYTE pPrinter)', [2]),
        AddPrinterDriverW: install('BOOL AddPrinterDriverW(LPWSTR pName, DWORD Level, '
            + 'LPBYTE pDriverInfo)', [2, 3, 4, 6]),
        AddPrinterDriverExW: install('BOOL AddPrinterDriverExW(LPWSTR, DWORD Level, LPBYTE, '
            + 'DWORD dwFileCopyFlags)', [2, 3, 4, 6]),
        AddMonitorW: install('BOOL AddMonitorW(LPWSTR pName, DWORD Level, LPBYTE pMonitors)', [2]),
        AddPrintProvidorW: install('BOOL AddPrintProvidorW(LPWSTR pName, DWORD Level, '
            + 'LPBYTE pProvidorInfo)', [1, 2]),
        AddPrintProcessorW: {
            sig: 'BOOL AddPrintProcessorW(LPWSTR pName, LPWSTR pEnvironment, LPWSTR pPathName, '
                + 'LPWSTR pPrintProcessorName)',
            /** @param {number[]} args */
            handler: ([, environment])=>fail(environmentOf(environment, true) === null
                ? ERROR_INVALID_ENVIRONMENT : ERROR_ACCESS_DENIED),
        },
        DeletePrintProvidorW: removal('BOOL DeletePrintProvidorW(LPWSTR pName, '
            + 'LPWSTR pEnvironment, LPWSTR pPrintProvidorName)', ERROR_ACCESS_DENIED),

        AddPortW: signed('BOOL AddPortW(LPWSTR pName, HWND hWnd, LPWSTR pMonitorName)', portCall),
        ConfigurePortW: signed(
            'BOOL ConfigurePortW(LPWSTR pName, HWND hWnd, '
                + 'LPWSTR pPortName)',
            portCall),
        DeletePortW: signed(
            'BOOL DeletePortW(LPWSTR pName, HWND hWnd, LPWSTR pPortName)',
            portCall),

        DeleteMonitorW: deleteMonitor,
        DeletePrinterDriverW: removal('BOOL DeletePrinterDriverW(LPWSTR pName, '
            + 'LPWSTR pEnvironment, LPWSTR pDriverName)', ERROR_UNKNOWN_PRINTER_DRIVER),
        DeletePrinterDriverExW: removal('BOOL DeletePrinterDriverExW(LPWSTR pName, '
            + 'LPWSTR pEnvironment, LPWSTR pDriverName, DWORD dwDeleteFlag, '
            + 'DWORD dwVersionFlag)', ERROR_UNKNOWN_PRINTER_DRIVER),
        DeletePrintProcessorW: removal('BOOL DeletePrintProcessorW(LPWSTR pName, '
            + 'LPWSTR pEnvironment, LPWSTR pPrintProcessorName)', ERROR_UNKNOWN_PRINTPROCESSOR),

        GetPrinterDriverDirectoryA: directory('BOOL GetPrinterDriverDirectory(LPTSTR pName, '
            + 'LPTSTR pEnvironment, DWORD Level, LPBYTE pDriverDirectory, DWORD cbBuf, '
            + 'LPDWORD pcbNeeded)', DRIVER_ROOT, false),
        GetPrinterDriverDirectoryW: directory('BOOL GetPrinterDriverDirectoryW(LPTSTR pName, '
            + 'LPTSTR pEnvironment, DWORD Level, LPBYTE pDriverDirectory, DWORD cbBuf, '
            + 'LPDWORD pcbNeeded)', DRIVER_ROOT, true),
        /** The same shape */
        GetPrintProcessorDirectoryA: directory('BOOL GetPrintProcessorDirectoryA(LPSTR pName, '
            + 'LPSTR pEnvironment, DWORD Level, LPBYTE pPrintProcessorInfo, DWORD cbBuf, '
            + 'LPDWORD pcbNeeded)', PROCESSOR_ROOT, false),
        GetPrintProcessorDirectoryW: directory('BOOL GetPrintProcessorDirectoryW(LPWSTR pName, '
            + 'LPWSTR pEnvironment, DWORD Level, LPBYTE pPrintProcessorInfo, DWORD cbBuf, '
            + 'LPDWORD pcbNeeded)', PROCESSOR_ROOT, true),
    };
}
