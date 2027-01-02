/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { openedRights } from './kernel32/access.js';
import { compileSpace } from './d3dx9/compile-space.js';
import { createConsoleFunctions } from './kernel32/console.js';
import { processInformationLayout, startupInfoLayout } from './kernel32/startup-info.js';
import { WAIT_IN_GUEST, createThreadingFunctions, listProcesses } from './kernel32/threading.js';
import { createFiberFunctions } from './kernel32/fibers.js';
import { createFiberLocalStorage } from './kernel32/fls.js';
import { createNamedObjects, createRemoteNamedObjects } from './kernel32/named-objects.js';
import { createRunRegistry, directxOf } from './run-registry.js';
import { createDebugFunctions } from './kernel32/debug.js';
import { DEBUG_EVENT, attachEvents, createDebuggerFunctions } from './kernel32/debug-events.js';
import {
    ALIGNMENT_64, GLOBAL_MEMORY, GUARD_PAGES, IMAGE_MAPPED, PAGE_STATE, PLACEHOLDERS,
    CODE, PROCESS_ALLOCATE, REGION, STACKS, TABLES, createHeapAllocator, createHeapFunctions,
} from './kernel32/heap.js';
import { createProcessFunctions, createThreadState, PERFORMANCE_FREQUENCY }
    from './kernel32/process.js';
import { SKIP_THREAD_ATTACH, blockLayouts } from './kernel32/teb.js';
import { createModuleFunctions } from './kernel32/modules.js';
import { CLOSE_HANDLE, createFileFunctions, searchDirectories, withSystemLibraries }
    from './kernel32/files.js';
import { createRichEditControls } from './riched/richedit.js';
import { CHANGE_WORDS } from '../../system/change-kinds.js';
import { loadGuestCode } from '../../system/guest-code.js';
import { Walked } from '../../system/walked.js';
import { createLazyLibraries } from './lazy-libraries.js';
import { D3DX10_VERSIONS, D3DX11_VERSIONS, D3DX9_VERSIONS, LIBRARY_CODE } from './library-code.js';
import { WAIT_WITH_INPUT, createSyncFunctions } from './kernel32/sync.js';
import { createCodeArena } from './kernel32/code-arena.js';
import { createHeapHanded } from './kernel32/heap-handed.js';
import { createFileReads } from './kernel32/file-reads.js';
import { createFileRows, watchWriters } from './kernel32/file-rows.js';
import { createHandleTablePlace } from './kernel32/handle-table.js';
import { createGuestRefusals } from './kernel32/guest-refusals.js';
import { createGuestHeap } from './kernel32/guest-heap.js';
import { guestHeld } from './kernel32/guest-held.js';
import { createCriticalSections } from './kernel32/critical.js';
import { CRITICAL_SECTION } from './kernel32/lock-code.js';
import { createLocaleFunctions, decodeAnsi, encodeAnsi } from './kernel32/locale.js';
import { createGuest } from './common/guest.js';
import { hasNvapi, videoCard } from './devices.js';
import { guestEntry } from './msvcrt/guest-code.js';
import * as kernel32InGuest from './kernel32/inguest.js';
import { COMPILED as KERNEL32_COMPILED } from './kernel32/inguest.calls.js';
import {
    ENVIRONMENT_NOW, EXPAND_ENVIRONMENT, SET_ENVIRONMENT,
    createEnvironmentFunctions, createUserenvFunctions,
    defaultEnvironment, sessionEnvironment, variablesOfWidth,
} from './kernel32/environment.js';
import { createThreadPool } from './kernel32/pool.js';
import { createRefusedOpens } from './kernel32/refused-opens.js';
import { DEBUG_ATTACH, DEBUG_BREAK, loadedModules, serveCall } from './kernel32/cross-process.js';
import { VIRTUAL_MEMORY, accessibleSpan } from './kernel32/process-memory.js';
import { CURRENT_PROCESS, createProcessTarget } from './kernel32/process-target.js';
import {
    WINDOWS_10_2004, reportedVersion, windowsNumber, windowsVersion,
} from './kernel32/versions.js';
import { createSystemFunctions, imageBits } from './kernel32/system.js';
import { wow64View } from './kernel32/wow64-files.js';
import { wow64Hive } from './advapi32/wow64-registry.js';
import { createActivationContexts } from './kernel32/actctx.js';
import { PROCESSOR, createProcessors } from './kernel32/processor.js';
import {
    createSpawner, createSpawnFunctions, hasChildProcess, writeThroughProtection,
} from './kernel32/spawn.js';
import { createAtomFunctions } from './kernel32/atoms.js';
import { createSeh } from './kernel32/seh.js';
import { createUnwinder } from './kernel32/unwind.js';
import { createSeh64 } from './kernel32/seh64.js';
import { GUEST_EXCEPTION, accessRefused } from './common/raise.js';
import { createEntryPointCaller, createGuardedCaller } from './kernel32/dllentry.js';
import { createThreadCalls, DLL_THREAD_DETACH } from './kernel32/thread-calls.js';
import { createCrtSeh } from './msvcrt/seh.js';
import { createCxxExceptions, TRANSLATOR_OF, UNIVERSAL_EH } from './msvcrt/eh.js';
import { createCxxExceptions64 } from './msvcrt/eh64.js';
import { createApcs } from './kernel32/apc.js';
import { afterWait, asCaller } from './after-wait.js';
import { createResourceFunctions } from './kernel32/resources.js';
import { createProfileFunctions } from './kernel32/profile.js';
import { createDriveFunctions } from './kernel32/drives.js';
import { createMappingFunctions } from './kernel32/mapping.js';
import { createMailslots } from './kernel32/mailslots.js';
import { PIPE_CLIENT, createNamedPipes, dropUnclaimed } from './kernel32/pipes.js';
import { createIoCompletionPorts } from './kernel32/iocp.js';
import { createFileTimeFunctions, msToFileTime } from './kernel32/filetime.js';
import { createConsoleIoFunctions } from './kernel32/consoleio.js';
import { createVolume, readIntoHeap, withFile, withHeldFile } from './kernel32/vfs.js';
import { saveFile } from './common/save-file.js';
import { createMsvcrtFunctions } from './msvcrt/functions.js';
import { HandlePipe, NullDevice, nullFile } from './msvcrt/own-nodes.js';
import { createCrtdllFunctions } from './msvcrt/crtdll.js';
import { createMsvcr80Functions } from './msvcrt/msvcr80.js';
import { createCallsHanded } from './msvcrt/calls-handed.js';
import { sequenceOf } from './msvcrt/thread-words.js';
import { createMsvcp80Functions } from './msvcrt/msvcp80.js';
import { createMsvcr120Functions } from './msvcrt/msvcr120.js';
import { createMsvcp60Functions } from './msvcrt/msvcp60.js';
import { createUcrtbaseFunctions } from './msvcrt/ucrtbase.js';
import { addSecondNames, MSVCRT_SECOND_NAMES } from './msvcrt/second-names.js';
import { UNIVERSAL_CXX } from './msvcrt/classes.js';
import { createWindowFunctions } from './user32/windows.js';
import { GET_MODULE_HANDLE_EX_FROM_ADDRESS } from './ntdll/loader.js';
import { createWindowDirectory } from './user32/directory.js';
import { createMessageQueue } from './user32/messages.js';
import { KEY_OF_HANDLE, createRegistryFunctions } from './advapi32/functions.js';
import { KEY_SECURITY, RECORD_SECURITY } from './advapi32/named-security.js';
import {
    ADMINISTRATORS_SID, DESCRIPTOR_RIGHTS, PRIVILEGE_STATE, RECORD_OBJECT_SECURITY, accountNamed,
    createTokenFunctions, isTokenMember,
} from './advapi32/tokens.js';
import { SERVICE_BY_NAME, SERVICE_SECURITY, createServiceFunctions } from './advapi32/services.js';
import { userLayouts, writeWindowClass } from './user32/structs.js';
import { createCryptoFunctions } from './advapi32/crypto.js';
import {
    HKEY_CLASSES_ROOT, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE,
    MACHINE_ENVIRONMENT, REG_BINARY, REG_EXPAND_SZ, REG_SZ,
} from './advapi32/registry.js';
import { folderByCsidl, shellFolderDirectories, shellFolders } from './common/known-folders.js';
import { createGdiFunctions } from './gdi32/functions.js';
import { createSteamStart } from './steamclient/steam-start.js';
import { STEAM_PATH, announceSteamClient, steamClientDll, steamLaunchEnvironment }
    from './steamclient/client.js';
import { createSocketRegistry } from './wsock32/sockets.js';
import { createLoopbackAdapter } from './wsock32/loopback.js';
import { createWinmmFunctions, WINMM_ORDINALS } from './winmm/functions.js';
import { createWaveNotifier } from './winmm/notify.js';
import { createNoticeThread } from './winmm/thread.js';
import { createCallLater } from './common/call-later.js';
import { createTimerService } from './winmm/timers.js';
import { COMMON_CONTROL_CLASSES } from './comctl32/classes.js';
import { registerShellLinkClasses } from './shell32/shelllink.js';
import { registerDragDropHelperClass } from './shell32/dragdrop.js';
import { ITEMS_OF_PATHS } from './shell32/shellitem.js';
import { registerTaskbarListClass } from './shell32/taskbar.js';
import { ITEM_DIALOGS, registerFileDialogClasses } from './comdlg32/itemdialog.js';
import { registerInternetShortcutClass } from './shell32/internet-shortcut.js';
import { registerMsxmlClasses } from './msxml/dom.js';
import { browserClasses } from './ieframe/classes.js';
import { formatToString } from './msvcrt/format.js';
import { createProgramFunctions } from './programs/functions.js';
import { TYPE_LIBRARIES } from './oleaut32/builtins.js';
import { SERVE_CUSTOM_ACTIONS } from './msi/serve.js';
import { PROGRAMS_LIBRARY, systemProgramAt, systemProgramImage } from './programs/table.js';
import { createEventLogFunctions } from './advapi32/eventlog.js';
import { COMPUTER_NAME } from './kernel32/drives.js';
import { USER_NAME } from './advapi32/functions.js';
import { createClassTable } from './ole32/remote.js';
import { createNtdllFunctions } from './ntdll/functions.js';
import { longFloatResults } from './msvcrt/float.js';
import { COM_DIAGNOSTICS, createComRegistry } from './ole32/objects.js';
import { createTaskAllocator } from './ole32/allocator.js';
import { powerInformation } from './power/information.js';
import { processBytes } from '../../system/byte-range.js';
import { checkedSpan } from '../../system/byte-source.js';
import { parseGuid } from '../../system/guid.js';
import { PRIMARY_MONITOR } from './user32/system.js';
import { createDpiFunctions, createDpiState } from './user32/dpi.js';
import { refreshOf } from './user32/display.js';

/** RT_MESSAGETABLE, and MESSAGE_RESOURCE_ENTRY's flag for UTF-16 text. */
const RT_MESSAGETABLE = 11;
const MESSAGE_RESOURCE_UNICODE = 0x0001;
/** GetLocaleInfo's LCID for the user's own locale. */
const LOCALE_USER_DEFAULT = 0x0400;
/** HeapAlloc's flag for a block that starts zeroed. */
const HEAP_ZERO_MEMORY = 0x8;

/**
 * A MESSAGE_RESOURCE_ENTRY's text: its length (the header's four bytes
 * included), its flags (UTF-16 or the ANSI code page), up to its terminator.
 *
 * @param {import('./common/guest.js').Guest} guest @param {number} entry
 */
function messageEntryText(guest, entry){
    const wide = (guest.u16(entry + 2) & MESSAGE_RESOURCE_UNICODE) !== 0;
    return guest.text(entry + 4, wide, Math.max(0, guest.u16(entry) - 4));
}
import { SHARED_RESOURCE_HANDLE } from './ntdll/query.js';
import { paramsOf, recordAnswer, wholeAddress } from './common/pointers.js';
import { createEventSignals } from './event-signals.js';
import { safeArrayLayout } from './common/safearray.js';
import { utf16z } from './common/utf16.js';
import { runTables } from './common/run-tables.js';
import { fromBase64 } from '../../system/base64.js';
import { utf16le, utf8 } from '../../system/text.js';
import { partsOf, signed } from '../../system/signature.js';
import { paired } from './common/text.js';
import { dueAfter } from '../../system/guest-time.js';

/**
 * The locale functions with MultiByteToWideChar and WideCharToMultiByte
 * answered in the guest over ASCII (`kernel32/inguest.js`), their handlers in
 * `kernel32/locale.js` taking everything else through a trap the code jumps to.
 *
 * @param {Record<string, any>} table
 * @param {import('./msvcrt/guest-code.js').GuestHost} memory
 */
export function conversionsInGuest(table, memory){
    return {
        ...table,
        MultiByteToWideChar: signed(
            'int MultiByteToWideChar(UINT CodePage, DWORD dwFlags, '
                + 'LPCCH lpMultiByteStr, int cbMultiByte, LPWSTR lpWideCharStr, int cchWideChar)',
            guestEntry(kernel32InGuest.MultiByteToWideChar,
                KERNEL32_COMPILED.MultiByteToWideChar, memory, table.MultiByteToWideChar)),
        WideCharToMultiByte: signed(
            'int WideCharToMultiByte(UINT CodePage, DWORD dwFlags, '
                + 'LPCWCH lpWideCharStr, int cchWideChar, LPSTR lpMultiByteStr, int cbMultiByte, '
                + 'LPCCH lpDefaultChar, LPBOOL lpUsedDefaultChar)',
            guestEntry(kernel32InGuest.WideCharToMultiByte,
                KERNEL32_COMPILED.WideCharToMultiByte, memory, table.WideCharToMultiByte)),
    };
}

/**
 * win32 - the API surface the guest was compiled against.
 *
 * Grouped by the library that exports it, because that grouping is a fact about
 * the guest rather than a filing convention: an import descriptor names a DLL,
 * `GetProcAddress` is asked about one module at a time, and a synthesised module
 * has to know exactly which functions it exports.
 *
 * Nothing here registers anything or knows how a guest call arrives. The module
 * hands out tables; whoever assembles the process binds them to the bridge.
 */

/**
 * The libraries whose undecorated exports are cdecl: the C runtime and its
 * versioned and debug siblings, `crtdll`, and the universal runtime under its
 * own name and its API sets'.
 *
 * Every other library Windows ships exports stdcall, and its undecorated names
 * say nothing about how many bytes the callee pops. That is what a stub
 * standing in for an export nobody wrote has to know: a cdecl caller cleans
 * up after itself and the stub may return; a stdcall caller expects the
 * callee to, and a stub that guesses leaves the stack short by the argument
 * bytes, which surfaces as a fault several calls later. Declared here, beside
 * the tables, because it is a fact about the library and not about any one
 * name in it.
 */
const CDECL_LIBRARIES =
    /^(msvcrt|msvcr\d+d?|msvcp\d+d?|crtdll|ucrtbase|vcruntime\d+(_1)?|api-ms-win-crt-[a-z0-9-]+|cabinet)\.dll$/i;

/**
 * The runtimes built over msvcrt's table, msvcrt first: whichever of them a
 * program loaded holds the variables the runtime's state lives in -- a program
 * of the universal runtime loads ucrtbase and never msvcrt, and its standard
 * streams were records at address zero.
 */
const CRT_IMAGES = ['msvcrt.dll', 'ucrtbase.dll', 'MSVCR80.dll', 'MSVCR90.dll', 'MSVCR120.dll',
    'MSVCR71.dll', 'CRTDLL.dll'];

/**
 * The runtimes that export each 64-bit language handler the dispatcher reads
 * the tables of itself (`kernel32/seh64.js`): the C handler, the C++ frame
 * handlers of `__CxxFrameHandler3`'s tables -- under their older names too --
 * and vcruntime140_1's of the compressed ones.
 *
 * @type {[string, string[]][]}
 */
const C_HANDLERS = [
    ['msvcrt.dll', ['__C_specific_handler']], ['ntdll.dll', ['__C_specific_handler']],
    ['VCRUNTIME140.dll', ['__C_specific_handler']],
];
/** @type {[string, string[]][]} */
const CXX_HANDLERS3 = [
    ['msvcrt.dll', ['__CxxFrameHandler', '__CxxFrameHandler2', '__CxxFrameHandler3']],
    ['MSVCR80.dll', ['__CxxFrameHandler', '__CxxFrameHandler2', '__CxxFrameHandler3']],
    ['MSVCR90.dll', ['__CxxFrameHandler', '__CxxFrameHandler2', '__CxxFrameHandler3']],
    ['MSVCR120.dll', ['__CxxFrameHandler', '__CxxFrameHandler2', '__CxxFrameHandler3']],
    ['VCRUNTIME140.dll', ['__CxxFrameHandler', '__CxxFrameHandler2', '__CxxFrameHandler3']],
];
/** @type {[string, string[]][]} */
const CXX_HANDLERS4 = [['VCRUNTIME140_1.dll', ['__CxxFrameHandler4']]];

/**
 * What vcruntime140 exports of the runtime msvcrt already has: the exception
 * machinery and the memory and string routines the compiler calls. Its own
 * 64-bit language handler, `__CxxFrameHandler4`, is vcruntime140_1's.
 */
const VCRUNTIME_EXPORTS = [
    '_CxxThrowException', '__CxxFrameHandler', '__CxxFrameHandler2', '__CxxFrameHandler3',
    '__C_specific_handler', '_except_handler3', '_except_handler4_common',
    '__uncaught_exception', '_purecall', '_setjmp3', '__intrinsic_setjmp', '__intrinsic_setjmpex',
    'longjmp', 'memchr', 'memcmp', 'memcpy',
    'memmove', 'memset', 'strchr', 'strrchr', 'strstr', 'wcschr', 'wcsrchr', 'wcsstr',
];

/**
 * A C runtime and the C++ library over it. `kept`: the engine's C runtime answers whatever the
 * bottle has. `apart`: a file of the C++ library alone stands over the engine's C runtime.
 *
 * @typedef {{ c: string, cxx: string, kept?: boolean, apart?: boolean }} RuntimePair
 */

/**
 * The Visual C++ runtimes a setup installs and the engine has tables of: whose serves a process
 * is asked once (`runtimesOf`). 2005's C runtime stays the engine's, its calls being guest code
 * (decision A330). A C++ library's file alone stands over ours but for 2013's, which imports 63
 * names ours does not have.
 *
 * @type {readonly RuntimePair[]}
 */
const RUNTIME_PAIRS = Object.freeze([
    { c: 'MSVCR71.dll', cxx: 'MSVCP71.dll', apart: true },
    { c: 'MSVCR80.dll', cxx: 'MSVCP80.dll', kept: true, apart: true },
    { c: 'MSVCR90.dll', cxx: 'MSVCP90.dll', apart: true },
    { c: 'MSVCR120.dll', cxx: 'MSVCP120.dll' },
    { c: 'VCRUNTIME140.dll', cxx: 'MSVCP140.dll', kept: true, apart: true },
]);

const HANDLE_FLAG_INHERIT = 0x1;
/** The reason a DllMain is called with when its library is unloaded, or the process ends. */
const DLL_PROCESS_DETACH = 0;

/** RaiseException's flag for an exception execution cannot continue from. */
const EXCEPTION_NONCONTINUABLE = 1;

/** A path as GetModuleFileNameA writes one: MAX_PATH characters and the terminator. */
const MAX_PATH_BYTES = 261;
const ERROR_LOGON_FAILURE = 1326;

/** How many refused file opens a report names, the latest. */
const REFUSED_OPENS_KEPT = 32;

/**
 * What D3DX 10 exports of D3DX 9's: the mathematics, the same functions under
 * the same names (Wine's d3dx10_43.spec).
 */
const D3DX10_SHARED = /^D3DX(Vec|Matrix|Quaternion|Plane|Color|Float|SH|FresnelTerm|IntersectTri|BoxBoundProbe|SphereBoundProbe|ComputeBounding|CreateMatrixStack|CpuOptimizations)/;

/**
 * The libraries Windows keeps under
 * `HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\KnownDLLs`.
 *
 * A name in this set is mapped out of the system directory and the
 * application's own directory is never consulted for it: a program that ships
 * its own `kernel32.dll` beside itself gets the system one, which is a fact
 * about the loader rather than about any library's exports. Everything not
 * listed here -- `d3dx9_26`, `d3d9`, `dinput8`, `comctl32` and the rest -- is
 * the other way round: the program's own file, when there is one, is what
 * loads, and our table is only the fallback for a name it did not bring.
 *
 * The list is Wine's own default (`loader/wine.inf.in`, the `[KnownDLLs]`
 * registry entries), which is the same set Windows installs.
 */
/** AVRT's answer to a registration: a handle no other call names. */
const AVRT_TASK_HANDLE = 0x41565254;
/** PSAPI's calls, each kernel32's `K32` entry of the name. */
const PSAPI_CALLS = Object.freeze([
    'BOOL EnumProcesses(DWORD *lpidProcess, DWORD cb, LPDWORD lpcbNeeded)',
    'BOOL EmptyWorkingSet(HANDLE hProcess)',
    'BOOL GetProcessMemoryInfo(HANDLE Process, PPROCESS_MEMORY_COUNTERS ppsmemCounters, DWORD cb)',
    'BOOL GetPerformanceInfo(PPERFORMANCE_INFORMATION pPerformanceInformation, DWORD cb)',
    'DWORD GetProcessImageFileNameA(HANDLE hProcess, LPSTR lpImageFileName, DWORD nSize)',
    'DWORD GetProcessImageFileNameW(HANDLE hProcess, LPWSTR lpImageFileName, DWORD nSize)',
    'BOOL EnumProcessModules(HANDLE hProcess, HMODULE *lphModule, DWORD cb, LPDWORD lpcbNeeded)',
    'BOOL EnumProcessModulesEx(HANDLE hProcess, HMODULE *lphModule, DWORD cb, '
        + 'LPDWORD lpcbNeeded, DWORD dwFilterFlag)',
    'DWORD GetModuleFileNameExA(HANDLE hProcess, HMODULE hModule, LPSTR lpFilename, DWORD nSize)',
    'DWORD GetModuleFileNameExW(HANDLE hProcess, HMODULE hModule, LPWSTR lpFilename, DWORD nSize)',
    'DWORD GetModuleBaseNameA(HANDLE hProcess, HMODULE hModule, LPSTR lpBaseName, DWORD nSize)',
    'DWORD GetModuleBaseNameW(HANDLE hProcess, HMODULE hModule, LPWSTR lpBaseName, DWORD nSize)',
    'BOOL GetModuleInformation(HANDLE hProcess, HMODULE hModule, LPMODULEINFO lpmodinfo, DWORD cb)',
    'DWORD GetMappedFileNameA(HANDLE hProcess, LPVOID lpv, LPSTR lpFilename, DWORD nSize)',
    'DWORD GetMappedFileNameW(HANDLE hProcess, LPVOID lpv, LPWSTR lpFilename, DWORD nSize)',
]);
const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;
/** What a call the process cannot make here answers. */
const ERROR_NOT_SUPPORTED = 50;
/** Every right a token has, which a service asks of the user's token for its programs. */
const TOKEN_ALL_ACCESS = 0x000f01ff;

/**
 * The kinds of handle a child started with bInheritHandles takes besides pipe
 * ends: the objects a process on the same thread can hold as they are.
 */
const INHERITED_KINDS = new Set(['event', 'mutex', 'semaphore', 'timer', 'process', 'thread']);

const KNOWN_DLLS = new Set([
    'advapi32.dll', 'clbcatq.dll', 'combase.dll', 'comdlg32.dll', 'coml2.dll',
    'difxapi.dll', 'gdi32.dll', 'gdiplus.dll', 'imagehlp.dll', 'imm32.dll',
    'kernel32.dll', 'msctf.dll', 'msvcrt.dll', 'normaliz.dll', 'nsi.dll',
    'ole32.dll', 'oleaut32.dll', 'psapi.dll', 'rpcrt4.dll', 'sechost.dll',
    'setupapi.dll', 'shcore.dll', 'shell32.dll', 'shlwapi.dll', 'user32.dll',
    'wldap32.dll', 'wow64.dll', 'wow64cpu.dll', 'wow64win.dll', 'wowarmhw.dll',
    'ws2_32.dll', 'xtajit.dll', 'xtajit64.dll',
]);

/**
 * What shcore.dll exports that shlwapi.dll has too (Windows 8.1 on, where
 * shlwapi forwards them to it): its strings, registry, streams, thread
 * references and COM helpers.
 */
const SHCORE_FROM_SHLWAPI = [
    'IStream_Copy', 'IStream_Read', 'IStream_ReadStr', 'IStream_Reset', 'IStream_Size',
    'IStream_Write', 'IStream_WriteStr', 'IUnknown_AtomicRelease', 'IUnknown_GetSite',
    'IUnknown_QueryService', 'IUnknown_Set', 'IUnknown_SetSite', 'SHAnsiToAnsi',
    'SHAnsiToUnicode', 'SHCopyKeyA', 'SHCopyKeyW', 'SHCreateMemStream',
    'SHCreateStreamOnFileA', 'SHCreateStreamOnFileEx', 'SHCreateStreamOnFileW',
    'SHCreateThread', 'SHCreateThreadRef', 'SHCreateThreadWithHandle', 'SHDeleteEmptyKeyA',
    'SHDeleteEmptyKeyW', 'SHDeleteKeyA', 'SHDeleteKeyW', 'SHDeleteValueA', 'SHDeleteValueW',
    'SHEnumKeyExA', 'SHEnumKeyExW', 'SHEnumValueA', 'SHEnumValueW', 'SHGetThreadRef',
    'SHGetValueA', 'SHGetValueW', 'SHOpenRegStream2A', 'SHOpenRegStream2W', 'SHOpenRegStreamA',
    'SHOpenRegStreamW', 'SHQueryInfoKeyA', 'SHQueryInfoKeyW', 'SHQueryValueExA',
    'SHQueryValueExW', 'SHRegDuplicateHKey', 'SHRegGetIntW', 'SHRegGetPathA', 'SHRegGetPathW',
    'SHRegGetValueA', 'SHRegGetValueW', 'SHRegSetPathA', 'SHRegSetPathW', 'SHReleaseThreadRef',
    'SHSetThreadRef', 'SHSetValueA', 'SHSetValueW', 'SHStrDupA', 'SHStrDupW',
    'SHUnicodeToAnsi', 'SHUnicodeToUnicode',
];

/** And what it exports that shell32.dll has: the process's application identity. */
const SHCORE_FROM_SHELL32 = ['CommandLineToArgvW', 'GetCurrentProcessExplicitAppUserModelID',
    'SetCurrentProcessExplicitAppUserModelID'];

/**
 * What imagehlp.dll exports of dbghelp's (Wine's imagehlp.spec forwards them
 * there): the 32-bit symbol calls, the stack walk and the name undecorator.
 */
const IMAGEHLP_EXPORTS = new Set([
    'StackWalk', 'SymCleanup', 'SymFunctionTableAccess', 'SymGetModuleBase', 'SymGetOptions',
    'SymGetSymFromAddr', 'SymGetLineFromAddr', 'SymInitialize', 'SymLoadModule',
    'SymSetOptions', 'UnDecorateSymbolName', 'MakeSureDirectoryPathExists',
    'StackWalk64', 'SymGetModuleBase64', 'SymFunctionTableAccess64', 'SymFromAddr',
    'SymGetLineFromAddr64', 'SymGetModuleInfo64', 'SymEnumerateModules64',
    'SymEnumerateModules', 'SymEnumerateSymbols', 'SymGetModuleInfo',
    'SearchTreeForFile', 'ImageNtHeader',
]);

/** The guest milliseconds a Sleep(0) that gives its turn away sits out. */
const SLEEP_ZERO_ASIDE_MS = 1;

/** The win32 layer's module for one graph; see `bringLayers`. */
export function createWin32Module(){
    /**
     * The instance this module object made last, for `diagnostics()` and
     * `dispose()`. Every graph is given module objects of its own
     * (`bringLayers`), so a child's graph built beside its parent's has
     * its own and neither one's going reaches the other's.
     *
     * The module contract puts both on the module rather than on the api, so
     * something outside a `create()` call has to be able to see in. That is
     * the only reason this exists, and it holds a reference rather than the
     * state itself -- everything a running process owns lives inside its own
     * `create()`, so two of them cannot write over each other. They did: the
     * registry hive, the message queue and the COM registry were
     * module-scoped, and a second process in one realm silently took the
     * first one's.
     *
     * @type {any}
     */
    let current = null;
    /** Takes this process's windows out of the run's when it ends. */
    let leaveWindows = ()=>{};
    let leaveViews = ()=>{};
    let leaveChanges = ()=>{};
    /**
     * Takes this process's handle table out of the run's when it ends: the
     * table reaches the whole machine, which the run would otherwise hold for
     * as long as it lasts, a gigabyte of guest memory a process.
     */
    let leaveTable = ()=>{};
    /**
     * Gives back the names this process held in the run's namespace when it
     * ends: an exit closes every handle at once, and a name an ended process
     * kept would keep its object, and through it the machine, for the run.
     */
    let leaveNames = ()=>{};
    /**
     * Takes this process's sockets out of the run's network when it ends: a
     * shared network keeps a view a process, and the view's inbound reaches the
     * whole machine, which the run held for as long as it lasted.
     */
    let leaveNetwork = ()=>{};
    let leaveBytes = ()=>{};

    return {
        name: 'win32',
        version: '0.2.0',
        requires: /** @type {readonly string[]} */ ([
            'bridge',
            'kernel',
            'memory',
            'loader',
            'filesystem',
            'media',
            'cache',
            'log',
        ]),

        /**
         * @param {any} config
         * @param {import('../../system/contract.js').ScopedModuleHost} host
         * @returns {Promise<any>}
         */
        async create(config, host){
            // Before anything else: a Windows that is not one of the four is a
            // configuration error, not a machine to build.
            const windows = windowsVersion(config?.windows);
            const directx = directxOf(config?.directx);
            // What the running program is told, which Windows 10 decides from
            // what the program says it knows; everything else keeps the truth.
            const reported = reportedVersion(windows, config?.compatibility);
            const pointerSize = config?.bits === 64 ? 8 : 4;
            // The volume is a 64-bit Windows's when the run says so, which its
            // 64-bit processes always do: a 32-bit process reaches it through
            // WOW64's view (`roadmap/x64.md`).
            const machine64 = (config?.layout ?? config?.machine) === 'amd64' || pointerSize === 8;
            // And the system says it is one. A 32-bit machine over a 64-bit
            // layout says it is not (`AppOptions.layout`).
            const says64 = config?.machine === 'amd64' || pointerSize === 8;
            // The shell's folders as this process has them: a 32-bit one's
            // program folder on a 64-bit Windows is Program Files (x86).
            const folders = shellFolders(windows, { machine64, long: pointerSize === 8 });
            /**
             * The programs this build runs in place of the system's, standing as
             * files where Windows keeps them, each as wide as it is there.
             */
            const systemProgramFiles = Object.freeze({ at: systemProgramAt,
                image: (/** @type {string} */ path)=>systemProgramImage(path,
                    machine64 ? 'amd64' : 'x86') });
            /**
             * This process's debugger while one hears it: from its start, or
             * since one attached (`debug-events.js`); null otherwise.
             *
             * @returns {{ report: (report: any) => Promise<number> } | null}
             */
            const debuggerNow = ()=>(debuggerEar && (config?.debugger?.debugged?.() ?? true)
                ? debuggerEar : null);
            /**
             * Every event goes to the debugger with the whole process stopped
             * until it is continued, as Windows' debug object freezes a
             * debuggee for each event it holds: the threads alive as it is
             * reported are frozen once and thawed once by its answer, their
             * suspend counts as they were (`freezeThread`).
             * Events reported together - an attach's - hold the process until
             * the last is continued, and a thread made meanwhile is stopped by
             * its own CREATE_THREAD.
             */
            const debuggerEar = config?.debugger ? {
                /** @param {any} report @returns {Promise<number>} */
                report: report=>{
                    const held = kernel.threads().filter((/** @type {any} */ thread)=>
                        thread.state !== kernel.ThreadState.TERMINATED);
                    held.forEach((/** @type {any} */ thread)=>kernel.freezeThread(thread));
                    return Promise.resolve(/** @type {any} */ (config.debugger).report(report))
                        .finally(()=>held.forEach((/** @type {any} */ thread)=>
                            kernel.thawThread(thread)));
                },
            } : null;
            // The thread and process blocks a handler reads, at that width.
            const blocks = blockLayouts(pointerSize);

            const memory = host.requireApi('memory');
            // VirtualQuery's page protections are available once kernel32 is built.
            /** @type {import('./kernel32/process-memory.js').PageState} */
            const pageState = (address, until, into)=>/** @type {any} */ (libraries['KERNEL32.dll'])[
                PAGE_STATE](address, until, into);
            // The machine's one video card, whoever is asked for it.
            const card = videoCard(config?.videoCard);
            const guest = createGuest(/** @type {import('./common/guest.js').GuestMemory} */ (
                /** @type {unknown} */ (memory)), pointerSize,
            (address, length)=>accessibleSpan(pageState, address, length, 'direct') === length);
            if (config?.run)
            {
                const bytes = processBytes(config.run);
                guest.run = bytes;
                leaveBytes = ()=>bytes.scope.close();
            }
            /**
             * Whether a region holds the address: what an exception's dispatch
             * asks before it reads a frame or calls a handler. `find` answers
             * undefined for a gap, never null.
             *
             * @param {number} address
             */
            const isMapped = address=>memory.find(address) !== undefined;
            /** Whether the process may write each page there. */
            const writable = (/** @type {number} */ address, /** @type {number} */ length)=>
                accessibleSpan(pageState, address, length, true) === length;
            const kernel = host.requireApi('kernel');
            const eventSignals = createEventSignals(/** @type {any} */ (kernel),
                config?.divergence);
            const bridge = host.requireApi('bridge');
            /** Whose call is being answered: what every table takes its caller from. */
            const callerThread = ()=>bridge.callerThread();
            /** What a table's `afterWait` goes on as its caller by. */
            const callers = { callerThread,
                /** @template T @param {any} thread @param {() => T} step @returns {T} */
                answering: (thread, step)=>bridge.answering(thread, step) };
            const refusals = createGuestRefusals({ readU32: at=>memory.readU32(at),
                pointerAt: at=>memory.readPointer(at, pointerSize),
                threadId: ()=>/** @type {any} */ (callerThread())?.id ?? 0,
                typeOf: handle=>kernel.handles.typeOf(handle) });
            const filesystem = host.requireApi('filesystem');
            const journal = host.requireApi('log');
            // WOW64's file system redirection (`wow64-files.js`): a 32-bit
            // process on a 64-bit machine reaches SysWOW64 when it names the
            // system folder, unless the calling thread turned that off. The
            // installer's own work is the 64-bit Windows Installer service's
            // and is never redirected (`unredirected`).
            /**
             * The word each thread turned it off by; none where it is on.
             *
             * @type {WeakMap<object, number>}
             */
            const redirectionOff = new WeakMap();
            const fsRedirection = {
                disabled: ()=>{
                    const thread = callerThread();
                    return thread ? redirectionOff.get(thread) ?? 0 : 0;
                },
                /** @param {number} off */
                set: off=>{
                    const thread = callerThread();
                    if (thread)
                    {
                        redirectionOff.set(thread, off);
                    }
                },
            };
            if (machine64 && pointerSize === 4)
            {
                const view = wow64View(folders.Windows);
                filesystem.redirect((/** @type {string} */ drive,
                    /** @type {string[]} */ components)=>(fsRedirection.disabled() !== 0 ? null
                    : view(drive, components)));
            }
            /**
             * Runs `fn` on the volume as the system reaches it, through no
             * redirection.
             *
             * @template T @param {() => T} fn @returns {T}
             */
            const unredirectedRun = fn=>(filesystem.unredirected
                ? filesystem.unredirected(fn) : fn());
            /**
             * A volume whose calls are made unredirected, as the Windows
             * Installer service, a 64-bit process, makes them.
             *
             * @template {object} T @param {T} volume @returns {T}
             */
            const unredirected = volume=>new Proxy(volume, {
                get: (target, name)=>{
                    const value = Reflect.get(target, name);
                    return typeof value !== 'function' ? value
                        : (/** @type {any[]} */ ...args)=>unredirectedRun(()=>
                            value.apply(target, args));
                },
            });
            // The processors this process is told of -- one for each executor
            // the kernel runs its threads on -- and its affinity: one record,
            // which every interface that counts or sets them asks at the call.
            const processors = createProcessors(
                /** @type {import('./kernel32/processor.js').ProcessorKernel} */ (kernel),
                ()=>bridge.park());
            /**
             * A thread made here starts on its process's processors, and with a
             * block of its own, made by whoever owns the process's, which win32
             * is only handed.
             *
             * @param {any} thread
             */
            const threadMade = thread=>{
                processors.adopt(thread);
                config?.threadBlock?.(thread);
                // Its block made, the creator's active context goes on it.
                activation.loaderApi.inherit(thread?.tebAddress ?? 0);
                // Told to the debugger as it is made, without the creator
                // waiting for the answer (`debug-events.js`).
                debuggerNow()?.report({ code: DEBUG_EVENT.CREATE_THREAD,
                    threadId: thread?.id >>> 0,
                    start: wholeAddress(thread?.start ?? thread?.entry ?? 0) });
            };
            /**
             * A debugger's break into this process: a thread of its own that
             * runs DbgUiRemoteBreakin, whose DbgBreakPoint the debugger hears
             * from it and whose frame ends the thread when the debugger
             * declines it (DebugBreakProcess, and the last of an attach).
             *
             * @returns {number}
             */
            const breakIn = ()=>{
                const kernel32 = libraries['KERNEL32.dll'];
                const at = modules.find('ntdll.dll')?.addressOf?.('DbgUiRemoteBreakin') ?? 0;
                const made = at === 0 ? 0
                    : kernel32.CreateThread.handler([0, 0, at, 0, 0, 0]) >>> 0;
                if (made === 0)
                {
                    kernel32.SetLastError.handler([ERROR_NOT_SUPPORTED]);
                    return 0;
                }
                kernel32.CloseHandle.handler([made]);
                return 1;
            };
            /**
             * A debugger has attached to this process (DebugActiveProcess): it
             * is told what the process already is (`attachEvents`), the process
             * block says it is debugged, and it breaks in. Only a process its
             * debugger hears - one run beside it - can be attached to.
             *
             * @returns {number}
             */
            const debugAttached = ()=>{
                const kernel32 = libraries['KERNEL32.dll'];
                const ear = debuggerNow();
                const first = kernel.threads()[0];
                if (!ear || !first)
                {
                    kernel32.SetLastError.handler([ERROR_NOT_SUPPORTED]);
                    return 0;
                }
                const { teb, peb } = blockLayouts(pointerSize);
                const block = guest.ptr((first.tebAddress ?? 0) + teb.PEB);
                if (block !== 0)
                {
                    guest.set8(block + peb.BEING_DEBUGGED, 1);
                }
                const image = /** @type {any} */ (modules.find(null));
                const listed = /** @type {any[]} */ (modules.list?.() ?? []);
                for (const report of attachEvents({
                    mainThreadId: (config?.mainThreadId ?? first.id) >>> 0,
                    image: { base: image?.base >>> 0, start: (image?.entryPoint ?? 0) >>> 0 },
                    ntdll: /** @type {any} */ (modules.find('ntdll.dll'))?.base >>> 0,
                    libraries: listed.map(module=>module.base >>> 0),
                    threads: kernel.threads().map((/** @type {any} */ thread)=>thread.id >>> 0),
                }))
                {
                    ear.report(report);
                }
                return breakIn();
            };

            /**
             * The string values of an environment key in the registry: the
             * machine's or the user's, as a session's block is built from them.
             *
             * @param {number} root @param {string} path
             * @returns {import('./kernel32/environment.js').EnvironmentValue[]}
             */
            const environmentValues = (root, path)=>{
                const key = hive.open(/** @type {any} */ (hive.root(root)), path);
                /** @type {{ name: string, type: number, data: Uint8Array }[]} */
                const values = key ? hive.values(key) : [];
                return values.filter(value=>value.type === REG_SZ || value.type === REG_EXPAND_SZ)
                    .map(value=>({ name: value.name,
                        value: decodeAnsi(value.data).replace(/\0+$/, ''),
                        expand: value.type === REG_EXPAND_SZ }));
            };
            /**
             * The variables the process starts with: its parent's, or a
             * session's first program's - the machine's, with what the
             * registry's environment keys hold over them.
             */
            const ownWidth = { long: pointerSize === 8, wow64: says64 && pointerSize === 4 };
            // A Steam game is started as the client starts one, its launch in
            // the environment (`steamLaunchEnvironment`).
            const startingEnvironment = ()=>(config?.environment === undefined
                ? { ...sessionEnvironment(
                    defaultEnvironment(windows, folders, processors.count(), ownWidth),
                    environmentValues(HKEY_LOCAL_MACHINE, MACHINE_ENVIRONMENT),
                    environmentValues(HKEY_CURRENT_USER, 'Environment')),
                ...config?.steam?.appId ? steamLaunchEnvironment(config.steam.appId) : {} }
                : says64 ? variablesOfWidth(config.environment, ownWidth)
                    : config.environment);

            // What the run's processes share, as one Windows does: handed in
            // from outside when there is a process beside or after this one
            // to share it with; a caller with nothing to share it with gets
            // its own. The one namespace a mutex, event, semaphore, timer and
            // file mapping all share is part of it.
            /** @type {{ namedObjects: import('../../system/object-names.js').RunNames, registry: any,
             *     windows?: any,
             *     objects?: any,
             *     fileSecurity?: import('./advapi32/named-security.js').FileSecurity,
             *     processTables?: Map<number, any>,
             *     pipes?: import('./kernel32/pipes.js').PipesAcross,
             *     sharedViews?: ReturnType<typeof import('./kernel32/shared-views.js')
             *         .createSharedViews> } | null} */
            const system = config?.system ?? null;
            // Across a link the run's namespace is asked there, and the
            // objects here are stand-ins for the run's (`system-objects.js`).
            const runObjects = system?.objects
                ? createRemoteNamedObjects({ objects: system.objects, kernel,
                    handles: kernel.handles, run: config?.run })
                : createNamedObjects({ table: system?.namedObjects, handles: kernel.handles,
                    run: config?.run });
            leaveNames = ()=>runObjects.ended(object=>kernel.forsake(object));
            // The objects a running Steam client offers by name (its
            // SteamStart lock and section), made when a process first opens
            // one, as the client made them before the game ran.
            const steamStart = config?.steam ? createSteamStart({ kernel,
                owns: app=>(config.steam?.apps ?? []).includes(app >>> 0),
                say: text=>config?.onTrace?.(text) }) : null;
            /** @type {typeof runObjects} */
            const namedObjects = steamStart ? {
                ...runObjects,
                /** @param {string | null} name @param {string} kind @param {boolean} [probe] */
                existing(name, kind, probe = false){
                    const found = runObjects.existing(name, kind, probe);
                    const offered = found === null && name !== null
                        ? steamStart.provide(name, kind) : null;
                    if (offered)
                    {
                        // The client's own hold, which keeps the name for the run.
                        runObjects.remember(name, kind, offered, false, ()=>{});
                    }
                    return offered && probe ? true : offered ?? found;
                },
                /** @param {string | null} name @param {string} kind @param {() => any} make */
                create(name, kind, make){
                    namedObjects.existing(name, kind, true);
                    return runObjects.create(name, kind, make);
                },
            } : runObjects;
            const dpi = createDpiState();
            /** @type {import('./display/functions.js').DisplayHost} */
            const displayHost = {
                guest,
                setLastError: code=>setError(code),
                windowRect: (hwnd, out)=>libraries['USER32.dll'].GetWindowRect
                    .handler([hwnd, out]) >>> 0,
                allocate: bytes=>wholeAddress(libraries['KERNEL32.dll'].LocalAlloc
                    .handler([0x40, bytes])),
                free: address=>void libraries['KERNEL32.dll'].LocalFree.handler([address]),
                userName: USER_NAME,
                computerName: COMPUTER_NAME,
                dpi,
                // The window manager's refresh, timed on QueryPerformanceCounter's clock.
                refresh: refreshOf(config?.screen ?? {}),
                now: ()=>kernel.clock.virtualTime(),
                performanceFrequency: config?.performanceFrequency
                    ?? Number(PERFORMANCE_FREQUENCY),
            };
            // This process's views of sections, by address: mapping.js keeps
            // them, VirtualQuery answers them as the regions they are.
            /** @type {Walked<import('./kernel32/heap.js').ViewRegion>} */
            const viewRegions = new Walked();
            /** @param {number} at */
            const viewAt = at=>{
                const { list } = viewRegions;
                for (let index = 0; index < list.length; index++)
                {
                    const view = list[index];
                    if (at >= view.base && at < view.base + ((view.length + 0xfff) & ~0xfff))
                    {
                        return view;
                    }
                }
                return null;
            };
            // What GetCurrentProcessId answers: a child is the process its parent
            // was told of in PROCESS_INFORMATION, not a second copy of the first.
            let msiAt = config?.msiAt ?? null;
            const processId = (config?.processId ?? 0x1000) >>> 0;
            leaveViews = ()=>system?.sharedViews?.forget(processId);
            /**
             * NtClose of one of this process's handles, which every close goes
             * through (`files.js`): CloseHandle's, DuplicateHandle's of its
             * source, and the process's end's, which closes one protected from
             * close too (`ending`).
             *
             * @param {number} handle @param {boolean} [ending]
             * @returns {number} the NTSTATUS
             */
            const closeHandle = (handle, ending = false)=>
                /** @type {any} */ (libraries['KERNEL32.dll'])[CLOSE_HANDLE](handle, ending);
            // This process's handle table, where another process of the run
            // duplicates a handle into it (DuplicateHandle).
            const table = {
                holds: (/** @type {any} */ object)=>kernel.handles.holds(object),
                typeOf: (/** @type {number} */ handle)=>kernel.handles.typeOf(handle),
                resolve: (/** @type {number} */ handle)=>{
                    try
                    {
                        return kernel.handles.resolve(handle);
                    }
                    catch {
                        return null;
                    }
                },
                // An open file comes here as this process's own open of it
                // (`adoptFile`), sharing the other's file pointer.
                open: (/** @type {string} */ type, /** @type {any} */ object,
                    /** @type {number | null} */ access = null, /** @type {number} */ flags = 0)=>
                {
                    const mine = type === 'file' ? adoptFile(object) : object;
                    return mine ? kernel.handles.open(type, mine, access, flags) : 0;
                },
                access: (/** @type {number} */ handle)=>kernel.handles.access(handle),
                flags: (/** @type {number} */ handle)=>kernel.handles.flags(handle),
                close: (/** @type {number} */ handle)=>closeHandle(handle),
            };
            system?.processTables?.set(processId, table);
            // Only its own: a later process may have been given the same id.
            leaveTable = ()=>{
                if (system?.processTables?.get(processId) === table)
                {
                    system.processTables.delete(processId);
                }
            };

            // The libraries, each made when first asked for (`lazy-libraries.js`).
            // One whose factory registers a COM class its code does not name is
            // a server nobody finds until it is made: refused.
            // Told apart from the classes of the libraries a making makes on its way.
            /** @type {Set<string>} */
            const servedInside = new Set();
            const lazyLibraries = createLazyLibraries({ code: LIBRARY_CODE,
                windows: windowsNumber(windows),
                brought: ()=>loadGuestCode(pointerSize === 8 ? 64 : 32),
                around: (name, make)=>{
                    const before = new Set(com.registered());
                    const made = make();
                    const own = com.registered().filter(clsid=>
                        !before.has(clsid) && !servedInside.has(clsid));
                    own.forEach(clsid=>servedInside.add(clsid));
                    const { classes = [] } = LIBRARY_CODE[name] ?? {};
                    if (own.length !== classes.length || own.some(clsid=>!classes.includes(clsid)))
                    {
                        throw new Error(`win32: ${name} registers the COM classes ${own.join(', ')
                            || 'none'} as it is made, and library-code.js names ${
                            classes.join(', ') || 'none'}`);
                    }
                    return made;
                },
            });
            /** @type {Record<string, Record<string, any>>} */
            const libraries = lazyLibraries.table;
            /**
             * The libraries' import numbers, each read from its library's code
             * once that is here.
             *
             * @param {Record<string, any>} held  Those every process has.
             */
            const withOwnOrdinals = held=>Object.defineProperties(held, Object.fromEntries(
                Object.keys(LIBRARY_CODE).filter(name=>LIBRARY_CODE[name].ordinals)
                    .map(name=>[name, { enumerable: true,
                        get: ()=>lazyLibraries.ordinals(name) }])));
            /**
             * A library named by whoever calls, one of those listed: the list
             * is what check-library-needs.mjs holds to the caller's needs.
             *
             * @param {...string} names
             * @returns {(name: string) => Record<string, any>}
             */
            const reached = (...names)=>name=>{
                if (!names.includes(name))
                {
                    throw new Error(`win32: ${name} is reached where only ${names} are named`);
                }
                return libraries[name];
            };
            const { arrived } = lazyLibraries;
            const SAFEARRAY = safeArrayLayout(pointerSize);
            /**
             * Make a VT_UI1 vector, copying directly between guest ranges for
             * InitVariantFromBuffer. The filter mapper supplies its own bytes.
             *
             * @param {Uint8Array | number} source @param {number} length
             */
            const byteVector = (source, length)=>{
                const array = libraries['OLEAUT32.dll'].SafeArrayCreateVector
                    .handler([17, 0, length]) >>> 0;
                if (array !== 0 && length > 0)
                {
                    const into = memory.readPointer(array + SAFEARRAY.DATA, SAFEARRAY.POINTER);
                    if (typeof source === 'number')
                    {
                        guest.copy(into, source, length);
                    }
                    else
                    {
                        guest.setBytes(into, source);
                    }
                }
                return array;
            };
            /**
             * @template {string} M
             * @param {{ [N in M]: (code: import('./library-code.js').CodeOf<N>)
             *     => Record<string, any> }} makers
             */
            const defineAll = makers=>{
                for (const [name, make] of /** @type {[string, any][]} */ (Object.entries(makers)))
                {
                    lazyLibraries.define(name, make);
                }
            };
            /** @type {ReturnType<typeof createDebuggerFunctions> | null} */
            let debuggerSide = null;
            /**
             * The jobs' ears: told of a child that exited and of a job's handle
             * closed (`kernel32/process-policy.js`), once the jobs are made.
             *
             * @type {{ exited: (process: any, code: number) => void,
             *     closed: (job: any) => void, started: (process: any) => void,
             *     refusesBreakaway: () => boolean,
             *     listed: (handles: number[]) => any[] | null } | null}
             */
            let jobEvents = null;
            /** Whether CreateProcessWithLogonW has said it checks no password. */
            let loggedOnSaid = false;
            /**
             * Each thread's error information: oleaut32's SetErrorInfo and
             * GetErrorInfo, and a call between processes handing a failure
             * back to the thread that made it.
             *
             * @type {Map<unknown, number>}
             */
            const errorSlots = new Map();
            /** @type {number | null} */
            let exitCode = null;
            /**
             * What runs when the process ends, whichever way it ends, and last
             * every handle it still holds closes, protected from close or not,
             * which is when a file opened to be deleted on close goes. Run
             * once, after the code is recorded.
             *
             * @type {(() => void)[]}
             */
            const endTasks = [leaveBytes];
            const processEnded = ()=>{
                endTasks.splice(0).forEach(task=>task());
                // Closing changes the table. Keep the numbers as they were on
                // entry, in Windows' order, without retaining every object.
                const closing = /** @type {number[]} */ ([]);
                kernel.handles.visit((/** @type {number} */ handle)=>closing.push(handle));
                closing.sort((a, b)=>a - b);
                for (const handle of closing)
                {
                    closeHandle(handle, true);
                }
            };
            // This process in the run's directory of processes, as a child its
            // parent started is there: a process it starts opens it by the id
            // it was told -- a helper watching the client that started it --
            // and its exit sets the event a wait on it waits for.
            const processDirectory = /** @type {Map<number, any> | undefined} */ (
                /** @type {any} */ (config?.system)?.processDirectory);
            if (processDirectory && !processDirectory.has(processId))
            {
                const self = { kind: 'process', id: processId, threadId: processId + 1,
                    imagePath: config?.imagePath ?? '', commandLine: config?.commandLine ?? '',
                    suspended: false, completed: false, exitCode: kernel.processes.STILL_ACTIVE,
                    started: true,
                    exited: kernel.createEvent({ runOwned: true, manualReset: true,
                        signalled: false, name: `process ${processId}` }) };
                processDirectory.set(processId, self);
                endTasks.push(()=>{
                    self.exitCode = (exitCode ?? 0) >>> 0;
                    self.completed = true;
                    kernel.setEvent(self.exited);
                });
            }
            /** @type {{ list: () => any[], clientRect: (hwnd: number) => any,
             *     place: (hwnd: number, x: number, y: number, width: number,
             *     height: number, how?: { announce?: boolean }) => boolean,
             *     cover: (hwnd: number) => void, active: () => number, deactivated: () => boolean,
             *     whenActivationMoves?: (listener: (hwnd: number) => void) => void,
             *     deactivations: () => number,
             *     rawInput: (report: import('./user32/rawinput.js').RawInputEvent) => void,
             *     claimRawInput?: (usage: number, flags: number, thread?: unknown)
             *         => number | Promise<number>,
             *     releaseRawInput?: (usage: number) => void,
             *     modalLoop: import('./user32/windows.js').WindowService['modalLoop'],
             *     drawn: (dc: any) => void, refreshContext?: (hdc: number) => void,
             *     surfaceOf?: (hwnd: number) => { hwnd: number, rect: any } | null,
             *     windowExists: (hwnd: number) => boolean,
             *     modalPump?: (thread: unknown) => number | Promise<number>,
             *     surfaces?: () => { hwnd: number, rect: any, shown: boolean,
             *         shape: readonly any[] }[], shownWindow?: (hwnd: number) => boolean }} */
            let windowService = {
                windowExists: ()=>false,
                list: ()=>[], clientRect: ()=>null, place: ()=>false, cover: ()=>{}, active: ()=>0,
                deactivated: ()=>false, deactivations: ()=>0, rawInput: ()=>{},
                modalLoop: ()=>0, drawn: dc=>config?.graphics?.presentDesktop?.(dc),
            };

            /** @type {(handle: number, text: string) => void} */
            const toConsole = config?.onOutput ?? (()=>{});
            /** @type {(text: string) => void} */
            const trace = config?.onTrace ?? (()=>{});

            /**
             * Whether the process has handed an exception to error reporting
             * (ReportFault): the box its crash handler shows next says why it
             * is going down (`user32/fatal.js`).
             */
            let faultReported = false;

            /**
             * A modal dialog or message box put to an unattended run: the
             * embedder's answerer chooses, and without one the default button
             * is pressed, as Enter would press it. Either way the log says
             * what was answered, since nobody saw it.
             *
             * @param {import('./user32/dialogs.js').UnattendedDialog} dialog
             * @returns {number | Promise<number>}
             */
            const answerUnattended = dialog=>{
                const fallback = dialog.buttons.find(button=>button.default)?.id
                    ?? dialog.buttons[0]?.id ?? 1;
                const chosen = config?.answer ? config.answer(dialog) : fallback;
                /** @param {number} id */
                const told = id=>{
                    config?.divergence?.(dialog.kind === 'messagebox' ? 'MessageBox' : 'DialogBox',
                        `unattended: answered ${id} to "${dialog.title}: ${dialog.text}"`);
                    return id;
                };
                return chosen instanceof Promise ? chosen.then(told) : told(chosen);
            };

            // What the assembling caller owns and we are only handed: where the heap
            // may allocate, how to reach a module, and how a waiting call gets to
            // look again. Each is read when a guest calls, never now, so the caller
            // can fill them in after the graph is built.
            const arena = config?.arena ?? { base: 0, size: 0 };
            // The arena below its split, what every heap and host block comes out of and
            // what the system tells as the process's memory: a 64-bit space's past 4 GiB
            // holds reservations alone (`createHeapAllocator`).
            const lowArena = arena.split === undefined ? arena
                : { base: arena.base, size: arena.split - arena.base };
            // The machine's RAM as the program is told it: the run's limit on what
            // it may be given, which its address space (the arena) may pass or fall
            // short of, as a machine's RAM does.
            const physicalMemory = config?.ramLimit ?? lowArena.size;
            // The page file's room the commit limit holds past the RAM: twice the RAM where
            // the run does not say (`runMemoryOf`).
            const pageFile = config?.pageFile ?? 2 * physicalMemory;
            const modules = config?.modules ?? {
                find: ()=>null, byBase: ()=>null, imagePath: ()=>'',
            };
            const idle = config?.idle ?? (()=>Promise.resolve());
            /**
             * The processes a Toolhelp snapshot and SystemProcessInformation
             * list, one list for both (`listProcesses`).
             *
             * @returns {import('./ntdll/query.js').SystemProcess[]}
             */
            const runProcesses = ()=>listProcesses(kernel, { id: processId,
                parent: (config?.parentProcessId ?? 0) >>> 0, path: modules.imagePath() });
            /** Where kernel32 put one of its routines that runs in the guest. @param {string} name */
            const kernel32Export = name=>modules.find('kernel32.dll')?.addressOf?.(name) ?? 0;
            /**
             * The loader lock (PEB->LoaderLock) and the guest's own routines that take and
             * leave it; null before kernel32 is placed.
             *
             * @returns {import('./kernel32/thread-calls.js').LoaderLock | null}
             */
            const loaderLock = ()=>{
                const address = modules.loaderLock?.() ?? 0;
                const enter = kernel32Export('EnterCriticalSection');
                const leave = kernel32Export('LeaveCriticalSection');
                return address === 0 || enter === 0 || leave === 0
                    ? null
                    : { address, enter, leave };
            };
            /** The C runtime image the program loaded (`CRT_IMAGES`), or null before it has one. */
            const crtImage = ()=>{
                for (let at = 0; at < CRT_IMAGES.length; at++)
                {
                    const image = modules.find(CRT_IMAGES[at]);
                    if (image)
                    {
                        return image;
                    }
                }
                return null;
            };
            /** A NUL-terminated string's units before its terminator, 1- or 2-byte units,
             * as far as its region goes. @param {number} address @param {number} unit */
            const stringLength = (address, unit)=>(unit === 1
                ? memory.scanCString(address, 0x7fffffff)
                : memory.scanWideString(address, 0x7fffffff));

            // Registers, reached through configuration rather than by requiring the
            // cpu layer: win32 does not depend on it and should not start to. What
            // needs them is exception handling, which hands a program a context and
            // continues execution from a changed one.
            const cpuRegisters = config?.registers ?? { read: ()=>0, write: ()=>{},
                stack: ()=>0 };
            /**
             * The processor's images of a thread's x87 and SSE state, where it
             * gives them (`kernel32/fpu-context.js`).
             *
             * @type {import('./kernel32/fpu-context.js').FloatState | null}
             */
            const floatStates = config?.fpu?.images && config.fpu.restore
                ? { images: config.fpu.images, restore: config.fpu.restore } : null;
            /**
             * Where a C function leaves a float or a double it answers: on the
             * x87 stack in a 32-bit process, in XMM0 in a 64-bit one, as the
             * x64 convention returns every floating-point value. Absent, the
             * functions answering one are not exported.
             *
             * @type {import('./msvcrt/float.js').FloatHost | undefined}
             */
            // A 32-bit process's runtime runs as code what reads the x87's
            // words; a 64-bit one has no i386 to run it as, and its handlers
            // read them through here.
            const floatResults = config?.fpu && pointerSize === 8 && cpuRegisters.writeXmm
                ? { ...config.fpu, ...longFloatResults(cpuRegisters.writeXmm) }
                : config?.fpu && { setResult: config.fpu.setResult, get: config.fpu.get,
                    pop: config.fpu.pop, setWords: config.fpu.setWords,
                    getWords: config.fpu.getWords };

            /**
             * Writes back a set of registers, for the entry points whose answer is
             * a register rather than a return value -- exception handling continuing
             * from a changed context, and the arithmetic helpers that answer in a
             * pair.
             *
             * @param {Record<string, number>} values
             */
            const setRegisters = values=>{
                for (const [name, value] of Object.entries(values))
                {
                    // An answer in EDX:EAX is a quadword, which a 64-bit
                    // caller reads in RAX: the bridge writes it whole.
                    if (pointerSize === 8 && name === 'edx')
                    {
                        bridge.answerHigh(value >>> 0);
                        continue;
                    }
                    cpuRegisters.write(name, value >>> 0);
                }
            };

            // The run's class table, which is also where RPC endpoints are
            // found: COM and RPC between processes meet in the one table, and
            // a process with no run around it has one of its own.
            const comHost = config?.com ?? { table: createClassTable(), process: null };

            /** Everything a table needs from the kernel's handle table. */
            const handles = {
                /** Room for one more handle, or the refusal. */
                room: ()=>void kernel.handles.room(),
                /**
                 * @param {string} type @param {any} object @param {number | null} [access]
                 * @param {number} [flags]  HANDLE_FLAG_*
                 */
                open: (type, object, access, flags)=>kernel.handles.open(type, object, access,
                    flags),
                /** @param {number} handle @param {string} [type] */
                resolve: (handle, type)=>kernel.handles.resolve(handle, type),
                /** The rights a handle holds, null for every one. @param {number} handle */
                access: handle=>kernel.handles.access(handle),
                /** @param {number} handle @param {number} mask @param {number} flags */
                setFlags: (handle, mask, flags)=>kernel.handles.setFlags(handle, mask, flags),
                /** @param {number} handle @param {boolean} [ending]  the process's end */
                close: (handle, ending)=>{
                    const mapping = kernel.handles.typeOf(handle) === 'mapping';
                    const closed = kernel.handles.close(handle, ending);
                    if (mapping && (closed.image || (!closed.node && system?.sharedViews))
                        && !table.holds(closed))
                    {
                        for (const other of system?.processTables?.values() ?? [])
                        {
                            if (other !== table && other.holds?.(closed))
                            {
                                return closed;
                            }
                        }
                        if (closed.image)
                        {
                            closed.image.dispose();
                        }
                        else
                        {
                            system?.sharedViews?.close(closed);
                        }
                    }
                    return closed;
                },
                /** @param {number} handle */
                typeOf: handle=>kernel.handles.typeOf(handle),
                /** @param {any} object */
                holds: object=>kernel.handles.holds(object),
                visit: kernel.handles.visit,
            };

            // The thread a call is answered for (`answering`), who is seldom on the processor
            // after a wait: its last error is written to no other's block.
            const threadState = createThreadState(
                ()=>bridge.callerThread() ?? kernel.currentThread(), guest, blocks.teb);
            const { setError, lastErrorOf, setErrorOn: setErrorOnBlock } = threadState;
            /**
             * A call made in a child (`kernel32/cross-process.js`). The thread
             * asking waits on the child, as on Windows, so its answer does not
             * put it back on the processor ahead of the threads that are ready.
             *
             * @type {import('./kernel32/cross-process.js').AskHost['askChild']}
             */
            const askChild = config?.askChild && ((record, call)=>{
                kernel.answeredElsewhere(callerThread());
                return /** @type {Function} */ (config.askChild)(record, call);
            });
            // Absent unless a bundle is mounted, in which case a read of a block
            // that is not here yet becomes a wait rather than a fault.
            /**
             * The folder a library of this build is installed in when it is not
             * the system folder: the Steam client's, in Steam's, while one runs.
             *
             * @param {string} name
             */
            const libraryHome = name=>(config?.steam
                && name.toLowerCase() === steamClientDll(pointerSize).toLowerCase()
                ? STEAM_PATH : null);
            // The libraries this build stands in for, by file name.
            const systemLibraryNames = ()=>(/** @type {string[]} */ (
                modules.systemLibraries?.() ?? Object.keys(libraries)))
                .filter(name=>name !== PROGRAMS_LIBRARY && /\.(dll|drv|ocx)$/i.test(name));
            // Every file call's volume, with the engine's libraries standing in
            // their folders as files of their images (A41).
            // The volume as its files have it, no library of the engine's in it.
            /** The volume's change words in this process's memory, asked for once: null where its
             * guest would find none. @type {import('./kernel32/file-rows.js').Changes | null
             *     | undefined} */
            let changes;
            const lendChanges = ()=>{
                // Raised on the thread that has the volume, so where the memory is the run's.
                const bytes = CHANGE_WORDS * 4;
                const place = handleTable() !== null && memory.ramInRun()
                    ? heap.allocate(bytes * 2, { apart: true }) : 0;
                // In one frame, which it is pinned with: one end of the room or the other.
                const next = Math.ceil(place / 0x10000) * 0x10000;
                const at = next - place >= bytes ? place : next;
                const words = place === 0 ? null : memory.wordsOver(at, bytes);
                if (!words)
                {
                    return null;
                }
                filesystem.lendChanges(processId, words);
                leaveChanges = ()=>filesystem.leaveChanges(processId);
                return { words, at }; // cold: once
            };
            const changesHere = ()=>(changes === undefined ? changes = lendChanges() : changes);
            const fileRows = createFileRows({ guest,
                compareExchange: (address, expected, value)=>
                    memory.compareExchangeU32(address, expected, value),
                allocate: bytes=>heap.allocate(bytes), files: ()=>volume,
                copy: (to, from, length)=>memory.copyBytes(to, from, length),
                giveWord: (handle, row)=>kernel.giveHandleWord(handle, row),
                // Nor any where the guest has no words to find one by.
                alone: ()=>handleTable() !== null && !kernel.othersRunning(),
                isRead: piece=>{
                    const { FILE_READS } = blocks.teb;
                    for (const thread of kernel.threads('walk'))
                    {
                        // One ended may be at it still, on another executor, until it is gone.
                        const at = thread.tebAddress ? thread.tebAddress + FILE_READS : 0;
                        if (at !== 0 && !kernel.threadGone(thread)
                            && (guest.load32(at) === piece || guest.load32(at + 4) === piece))
                        {
                            return true;
                        }
                    }
                    return false;
                },
                changes: changesHere });
            const filesOnly = watchWriters(createVolume(filesystem, config?.fetchBlocks ?? null,
                memory.outsideFrames, memory.makeRuns), fileRows);
            const handleTable = createHandleTablePlace({ guest, kernel,
                allocate: bytes=>heap.allocate(bytes), handleWords: config?.handleWords });
            /** Another process begins, which is handed opens as their pointers stand.
             * @param {any} request */
            const spawned = request=>{
                fileRows.takeAll();
                config?.spawned?.(request);
            };
            // The constant tables (code pages, string types), one of each for the
            // run, leaving only when their room is wanted: each costs a make.
            const tables = runTables(host.requireApi('cache').space('tables', { idle: 'stay' }));
            /** @param {string} name */
            const clientImage = name=>libraryHome(name) !== null
                ? config?.steam?.clientFiles?.[name] : null;
            const volume = withSystemLibraries(
                filesOnly,
                ()=>systemLibraryNames(),
                { homeOf: libraryHome, programs: systemProgramFiles, wow64: machine64,
                    bring: name=>modules.bringSystemImage?.(name) ?? null,
                    borrow: name=>clientImage(name) || modules.bringSystemImage?.(name) ? null
                        : modules.borrowSystemImage?.(name) ?? null,
                    sizeOf: name=>clientImage(name)?.length
                        ?? modules.systemImageSize?.(name) ?? null,
                    imageOf: (name, previous)=>clientImage(name)
                        ?? modules.systemImage?.(name, previous) ?? null });
            /**
             * Another process's open file, as this process's own open of it:
             * the same file on the terms that open agreed, admitted without
             * checking them again (the volume's `inherited`), its file pointer
             * the other's, as one file object's handles share it on Windows.
             * Null when the file cannot be opened here.
             *
             * @param {any} open  the other process's handle object
             * @returns {any}
             */
            const adoptFile = open=>{
                const node = open?.terms && typeof open.path === 'string'
                    ? volume.open(open.path, { ...open.terms, inherited: true }) : null;
                if (!node)
                {
                    return null;
                }
                // Two processes move its pointer, by the host alone.
                open.window?.leave(open);
                open.sharesPointer = true;
                const mine = Object.create(open);
                mine.node = node;
                Object.defineProperty(mine, 'position', { enumerable: true,
                    get: ()=>open.position,
                    set: (/** @type {number} */ at)=>{
                        open.position = at;
                    } });
                return mine;
            };
            // What a process writes to its console's handles. A file its
            // parent handed it as a standard handle is a handle it inherited
            // (`adoptFile`), which its GetStdHandle answers and WriteFile
            // writes; what reaches here is the console's.
            /** @param {number} handle @param {string} text */
            const sink = (handle, text)=>toConsole(handle, text);
            // The registry is the run's: the first process's, handed to every
            // process after it rather than copied into each, so a key a parent
            // writes is there for its child the moment it is written, and the
            // child's writes are the parent's without being carried back when
            // it exits. Reached through the system half's interface, which
            // names keys by number (`registry-service.js`): what a process in
            // a worker of its own will be able to call across a ring.
            const inheritedHive = system?.registry ?? null;
            const runHive = inheritedHive
                ?? createRunRegistry({ ...config, processors: processors.count() });
            if (system)
            {
                system.registry = runHive;
            }
            // The registry as this process reaches it: on a 64-bit Windows its
            // width's view (`wow64-registry.js`), a 32-bit process's
            // HKLM\SOFTWARE under Wow6432Node; the run's own elsewhere.
            const hive = machine64 ? wow64Hive(runHive, pointerSize === 8 ? 64 : 32) : runHive;
            // A run made with a signed-in Steam account has its client running,
            // as a game finds one: a process that stays in the run's directory
            // for as long as the run lasts, and the registry saying so.
            // Its id is kept for the run to announce it again over a saved
            // session the registry is restored from (`steamClient`).
            let steamClientId = 0;
            if (config?.steam && processDirectory && !inheritedHive)
            {
                const ids = /** @type {any} */ (system)?.ids;
                const pid = typeof ids?.take === 'function' ? ids.take('process', 8)
                    : ids ? (ids.process += 8) - 8 : 0x1ff8;
                steamClientId = pid;
                processDirectory.set(pid, { kind: 'process', id: pid, threadId: pid + 1,
                    imagePath: `${STEAM_PATH}\\steam.exe`, commandLine: '', suspended: false,
                    completed: false, exitCode: kernel.processes.STILL_ACTIVE, started: true,
                    exited: kernel.createEvent({ runOwned: true, manualReset: true,
                        signalled: false, name: `process ${pid}` }) });
                announceSteamClient(runHive, { pid, account: config.steam });
            }
            // The descriptors programs set on files are the run's, not a
            // process's: a setup that writes one and a service that reads it
            // run in different processes of the one run. Kept beside the
            // hive, in the system half; a caller with no run to share it
            // with keeps its own, as it does its namespace.
            const fileSecurity = system?.fileSecurity ?? new Map();
            // A window handle is the run's, and a window of another process is
            // found and posted to through it (`user32/directory.js`).
            const windowDirectory = system?.windows ?? createWindowDirectory({ run: config?.run });
            if (system)
            {
                system.windows = windowDirectory;
            }
            leaveWindows = ()=>windowDirectory.detach(processId);
            /** Who looks at the guest's words at each turn (`turns`), while the program is there.
             * @type {(() => void)[]} */
            const turning = [];
            // A process's windows end with it, for every other process too,
            // and so does the table a handle is duplicated into.
            endTasks.push(()=>leaveWindows(), ()=>leaveTable(), ()=>leaveNames(), ()=>{
                turning.length = 0;
                config?.releaseCursor?.();
            });
            // The guest's clock, because a timer is due against the clock the
            // program itself reads, and the input layer's key state, because a
            // hot key fires on a combination and only the layer that sees the
            // presses knows which modifiers are down when one arrives.
            // What the page pasted, for the clipboard functions to answer with;
            // the version is what tells a fresh paste from the one a program
            // already read.
            /** @type {{ text: string | null, version: number }} */
            const pasteboard = { text: null, version: 0 };
            const queue = createMessageQueue({
                onThreadEnd: kernel.onThreadEnd,
                now: ()=>kernel.clock.virtualTime(),
                timeNow: ()=>kernel.timeNow(),
                keyState: config?.keyState,
                currentThread: callerThread,
            });
            /**
             * Where a thread's start routine returns to.
             *
             * Returning is how most threads end, and it means what calling
             * ExitThread with the same value means -- the routine's answer is the
             * thread's exit code, which is why the stub keeps EAX. Without
             * somewhere that notices, a returned thread sits on the park loop,
             * stays runnable for ever, is chosen every turn, retires no
             * instructions and never lets go of anything it holds.
             *
             * @type {number | null}
             */
            let threadReturnStub = null;
            /**
             * What the libraries are told of a thread's start and end, on the
             * thread: every thread made after the first begins in its routine.
             */
            const threadCalls = createThreadCalls({
                long: pointerSize === 8,
                // Its fibre-local block, before its libraries read it.
                starting: ()=>fiberStorage.threadStarts(),
                register: (name, fn)=>bridge.register(name, fn),
                allocate: bytes=>heap.allocate(bytes),
                allocateCode: bytes=>heap.allocateCode(bytes),
                guest,
                // None for a thread whose block says SkipThreadAttach: the
                // list is asked for on the thread itself, at its start and end.
                images: ()=>{
                    const teb = kernel.currentThread()?.tebAddress >>> 0;
                    return teb !== 0 && (memory.readU16(teb + blocks.teb.SAME_TEB_FLAGS)
                        & SKIP_THREAD_ATTACH) !== 0 ? [] : modules.threadCalls?.() ?? [];
                },
                loaderLock,
            });
            /** @param {any} [except] */
            const hasLiveThread = except=>{
                for (const other of kernel.threads('walk'))
                {
                    if (other !== except && other.state !== 'terminated')
                    {
                        return true;
                    }
                }
                return false;
            };

            /**
             * A thread ending itself, by ExitThread, by FreeLibraryAndExitThread
             * or by returning: each library is told DLL_THREAD_DETACH on it
             * first. The last one's end
             * is the process's, with its code, as on Windows -- the libraries
             * are told DLL_PROCESS_DETACH instead, as ExitProcess tells them.
             *
             * @param {any} thread @param {number} code
             * @returns {Promise<number> | null} null once it has ended, else the
             *     promise of telling the libraries and then ending it
             */
            const endThread = (thread, code)=>{
                const others = hasLiveThread(thread);
                // Its running fiber's fibre-local values are called back
                // first, on the thread, as a C runtime frees a thread's data in
                // that callback (`kernel32/fls.js`), and the block is let go
                // once the libraries are told. Its own call has returned by
                // now, so each is called as the loader calls a DllMain below:
                // on the thread's resting stack. The process's end does the
                // same in detachAndEnd.
                const fibreLocal = others ? fiberStorage.current() : 0;
                if (fibreLocal !== 0)
                {
                    const teb = thread.tebAddress >>> 0;
                    return callFibreLocalBack(fibreLocal, thread)
                        .then(()=>tellAndEnd(thread, code, others) ?? 0)
                        .then(ended=>{
                            fiberStorage.forget(fibreLocal, teb);
                            return ended;
                        });
                }
                return tellAndEnd(thread, code, others);
            };
            /**
             * A thread's fibre-local values called back at its end, on it, the
             * block kept for its libraries' DllMain to read NULL in.
             *
             * @param {number} block @param {any} thread
             * @returns {Promise<void>}
             */
            const callFibreLocalBack = (block, thread)=>Promise.resolve().then(()=>
                fiberStorage.release(block, { teb: thread.tebAddress >>> 0, keep: true,
                    call: (entry, args)=>callGuarded({ entry, args, thread, failed: 0,
                        report: exception=>config?.divergence?.('FlsCallback',
                            `exception 0x${exception} freeing a thread's fibre-local`
                            + ' values at its end, taken by the loader') }) }));
            /**
             * endThread's rest, once the fibre-local values are called back.
             *
             * @param {any} thread @param {number} code @param {boolean} others
             * @param {boolean} [heard]  its debugger has heard of its end
             * @returns {Promise<number> | null}
             */
            const tellAndEnd = (thread, code, others, heard = false)=>{
                if (!others && exitCode === null)
                {
                    // On this thread, which goes on standing while they are told.
                    const told = detachAndEnd(code);
                    if (told === null)
                    {
                        kernel.exitThread(thread, code, true);
                    }
                    return told;
                }
                // A debuggee's thread ending tells its debugger first and
                // waits for the answer (`debug-events.js`).
                const debugged = others && !heard ? debuggerNow()?.report({
                    code: DEBUG_EVENT.EXIT_THREAD, threadId: thread.id >>> 0,
                    exitCode: code >>> 0 }) : null;
                if (debugged)
                {
                    return debugged.then(()=>tellAndEnd(thread, code, others, true) ?? 0);
                }
                const walk = others && threadCalls.pending() ? threadCalls.walk() : 0;
                if (walk === 0)
                {
                    threadEnded(thread, code);
                    return null;
                }
                // Once its call is suspended, so that the loader's frame goes
                // below where the call left the stack.
                return Promise.resolve().then(()=>callGuarded({
                    entry: walk, args: [DLL_THREAD_DETACH], thread, failed: 0,
                    report: exception=>config?.divergence?.('DllMain', `exception 0x${exception}`
                        + ' telling the libraries of a thread\'s end, taken by the loader'),
                })).then(()=>{
                    threadEnded(thread, code);
                    return 0;
                });
            };
            /**
             * The thread gone. Two ending at once each saw the other standing
             * and told the libraries of their own end, so the second gone
             * ends the process: no thread is left to tell them of it.
             *
             * @param {any} thread @param {number} code
             */
            const threadEnded = (thread, code)=>{
                // Said outright rather than read off the processor: ended once
                // its detach has run, or FreeLibraryAndExitThread's library's,
                // when any thread may be there, a thread that ended itself
                // gives its stack back whoever is running.
                kernel.exitThread(thread, code, true);
                if (exitCode === null && !hasLiveThread())
                {
                    exitCode = code;
                    processEnded();
                }
            };
            const threadReturnAddress = ()=>{
                threadReturnStub ??= bridge.register('<thread-returned>', {
                    argBytes: 0,
                    // Reached by a `ret`, so the answer is already in EAX and the
                    // trap needs EAX for itself; the stub moves it to ECX first.
                    preserveResult: true,
                    handler: ()=>{
                        const thread = kernel.currentThread();
                        return endThread(thread, cpuRegisters.read('ecx') >>> 0)
                            ?? bridge.park(thread);
                    },
                });
                return threadReturnStub ?? 0;
            };
            const com = createComRegistry();
            /** @type {import('./msacm32/functions.js').AcmCodec[]} */
            const acmCodecs = [];

            /**
             * The last error of a thread that is not the one running.
             *
             * A call that parked has no turn left in which to record its own result,
             * so whoever wakes it writes the code for it -- the same handoff a
             * critical section makes when the thread that leaves publishes the
             * structure for the thread it just handed the section to.
             *
             * @param {any} thread @param {number} code
             */
            const setErrorOn = (thread, code)=>{
                if (thread)
                {
                    setErrorOnBlock(thread, code);
                }
            };

            // The process a handle names, this one or a child, if the handle
            // carries the right a call needs (`kernel32/process-target.js`).
            const processTarget = createProcessTarget({ kernel, processId: ()=>processId });

            // Built before the tables because two of them need it: the completion
            // port a program waits on, and the file calls that owe it a packet when
            // an overlapped read or write finishes.
            const ports = createIoCompletionPorts({
                guest,
                pointerSize,
                kernel,
                namedObjects,
                divergence: config?.divergence,
                setLastError: setError,
                setLastErrorFor: setErrorOn,
                currentThread: callerThread,
                park: ()=>bridge.park(),
                allocate: bytes=>heap.allocate(bytes),
                allocateCode: bytes=>heap.allocateCode(bytes),
                handleTable,
                // A stale or mistyped hEvent is the program's mistake and not ours
                // to fault on: resolving throws, and a completion should not stop
                // the machine over the half of itself nobody is waiting on.
                /** @param {number} handle */
                signalEvent: handle=>{
                    eventSignals.set(handle);
                },
                shared: handle=>(kernel.handles.typeOf(handle) === 'socket'
                    ? kernel.handles.resolve(handle) : null),
                /**
                 * Whether a handle was opened for synchronous I/O: a file or pipe
                 * end without FILE_FLAG_OVERLAPPED, which no port takes. Any other
                 * handle (a socket, a folder) is the port's to take.
                 *
                 * @param {number} handle
                 */
                synchronous: handle=>{
                    const type = kernel.handles.typeOf(handle >>> 0);
                    if (type !== 'file' && type !== 'pipe')
                    {
                        return false;
                    }
                    const object = kernel.handles.resolve(handle >>> 0, type);
                    return type === 'file' ? !object?.overlapped : object?.overlapped === false;
                },
                // An alertable dequeue: the routines queued to the thread run
                // first, and one queued while it waits ends it.
                alertably: (alertable, wait, answer)=>apcs.waitWith(alertable, wait, answer),
                /** @param {string} text */
                trace: text=>trace(text),
            });

            // Named pipes, in the run's namespace: their own calls, and ReadFile,
            // WriteFile, CreateFile, CloseHandle and CancelIo hand theirs on.
            /**
             * What a child is handed of one of this process's handles, with
             * the handle's flags: an open file or a pipe end held for it until
             * it claims them, a synchronisation object, process or thread as
             * it is. Nothing of any other kind.
             * @typedef {{ handle: number, type: string, object: any, flags: number }} Inherited
             */
            /**
             * @param {Inherited[]} result @param {number} handle @param {string} type
             * @param {any} object @param {number} flags
             */
            const handOn = (result, handle, type, object, flags)=>{
                if (type === 'file' || type === 'pipe')
                {
                    const one = type === 'file' ? inheritedFile(handle)
                        : pipes.inheritedEnd(handle);
                    if (one)
                    {
                        one.flags = flags;
                        result.push(/** @type {Inherited} */ (one));
                    }
                }
                else if (INHERITED_KINDS.has(type))
                {
                    result.push({ handle, type, object, flags });
                }
            };
            /** @param {number[] | null} only */
            const inheritedObjects = only=>{
                const result = /** @type {Inherited[]} */ ([]);
                /**
                 * @param {number} handle @param {string} type @param {any} object
                 * @param {number | null} access @param {number} flags
                 */
                const take = (handle, type, object, access, flags)=>{
                    if ((flags & HANDLE_FLAG_INHERIT) !== 0
                        && (only === null || only.includes(handle)))
                    {
                        handOn(result, handle, type, object, flags);
                    }
                };
                kernel.handles.visit(take);
                return result.sort((a, b)=>a.handle - b.handle);
            };
            /**
             * An open file a child inherits: Windows duplicates the handle into
             * the child at CreateProcess, so a parent that closes its own at
             * once leaves the file open. A hold is taken here and kept until the
             * child has the file open as its own (`adoptFile`), or never starts
             * (`dropUnclaimed`), as a pipe end's is.
             *
             * @param {number} handle
             * @returns {import('./kernel32/pipes.js').InheritedEnd & { access: number | null }}
             */
            const inheritedFile = handle=>{
                const open = kernel.handles.resolve(handle);
                if (open?.node)
                {
                    volume.retain(open.node);
                }
                /** @type {import('./kernel32/pipes.js').InheritedEnd & { access: number | null }} */
                const entry = { handle, type: 'file', object: open,
                    access: kernel.handles.access(handle), held: true,
                    drop(){
                        if (entry.held)
                        {
                            entry.held = false;
                            if (open?.node)
                            {
                                volume.close(open.node);
                            }
                        }
                    } };
                return entry;
            };
            const pipes = createNamedPipes({
                ...callers,
                run: config?.run,
                guest,
                pointerSize,
                kernel,
                handles,
                setLastError: setError,
                setLastErrorFor: setErrorOn,
                currentThread: callerThread,
                park: ()=>bridge.park(),
                alertably: (alertable, wait, answer)=>apcs.waitWith(alertable, wait, answer),
                table: system?.namedObjects ?? null,
                // A process in a worker of its own holds stand-ins of the
                // run's objects, never the objects a pipe's ends are.
                remote: Boolean(system?.objects),
                // Where the ends its parent started it with are served, then.
                across: system?.pipes ?? null,
                processId,
                completed: (file, transferred, overlapped, status, skip)=>
                    ports.completed(file, transferred, overlapped, status, skip),
                // A native read on an asynchronous end finishes as NtReadFile's:
                // its event set, its APC queued, its ApcContext the port's value.
                posted: (file, transferred, status, value)=>
                    ports.posted(file, transferred, status, value),
                /** @param {number} handle */
                setEvent: handle=>{
                    eventSignals.set(handle);
                },
                /** @param {number} handle */
                resetEvent: handle=>{
                    eventSignals.reset(handle);
                },
                queueApc: (thread, routine, args)=>apcs.queue(thread, routine, args),
                // CallNamedPipe's steps, each the export a program would call.
                call: (name, args, thread)=>bridge.answering(thread,
                    ()=>/** @type {any} */ (libraries['KERNEL32.dll'])[name].handler(args)),
                divergence: config?.divergence,
            });

            /** The C runtime's file on a pipe's end it was handed: one, whatever handles name it.
             * @type {WeakMap<object, any>} */
            const pipeFiles = new WeakMap();
            /** @param {number} handle */
            const pipeFile = handle=>{
                const transfers = pipes.transfersOf(handle);
                if (!transfers)
                {
                    return null;
                }
                const { end, canRead: read, canWrite: write } = transfers;
                const file = pipeFiles.get(end)
                    ?? { node: new HandlePipe(transfers), path: '', position: 0, read, write };
                pipeFiles.set(end, file);
                return file;
            };

            // Its pipe I/O ends with it; its handles close with every other.
            endTasks.push(()=>pipes.processEnded());

            // The handles a parent started this process with, under the
            // numbers it has them by and told this one on its command line,
            // and with the flags the parent's had: inheritable again.
            for (const inherited of config?.inheritedHandles ?? [])
            {
                const flags = /** @type {any} */ (inherited).flags ?? HANDLE_FLAG_INHERIT;
                if (inherited.type === 'pipe' && kernel.handles.adopt(inherited.handle,
                    inherited.type, inherited.object, null, flags))
                {
                    pipes.adopted(inherited.object, inherited);
                }
                // The parent's open file, under its number and rights: the
                // reference its CreateProcess took is this handle's.
                else if (inherited.type === 'file')
                {
                    const mine = adoptFile(inherited.object);
                    if (mine && !kernel.handles.adopt(inherited.handle, 'file', mine,
                        inherited.access ?? null, flags))
                    {
                        volume.close(mine.node);
                    }
                    // The hold its parent's CreateProcess kept until now.
                    /** @type {any} */ (inherited).drop?.();
                }
                else if (INHERITED_KINDS.has(inherited.type))
                {
                    kernel.handles.adopt(inherited.handle, inherited.type, inherited.object, null,
                        flags);
                }
            }

            // Mailslots: their own calls, and ReadFile, WriteFile and
            // CreateFile hand their handles and names on to them.
            const mailslots = createMailslots({
                guest,
                kernel,
                pointerSize,
                handles,
                setLastError: setError,
                setLastErrorFor: setErrorOn,
                currentThread: callerThread,
                park: ()=>bridge.park(),
                // A native read on an asynchronous slot finishes as NtReadFile's.
                /** @param {number} handle */
                setEvent: handle=>{
                    eventSignals.set(handle);
                },
                queueApc: (thread, routine, args)=>apcs.queue(thread, routine, args),
                posted: (file, transferred, status, value)=>
                    ports.posted(file, transferred, status, value),
            });

            /**
             * What a window procedure is inside and has not returned from.
             *
             * @type {{ hwnd: number, message: number, at: number }[]}
             */
            const dispatching = [];

            // The DMOs' registry, under the classes root where Windows keeps it:
            // msdmo writes it, and the filter mapper enumerates it beside the filters.
            /** @type {import('./msdmo/functions.js').DmoRegistry} */
            const dmoRegistry = (()=>{
                const classes = ()=>/** @type {any} */ (hive.root(HKEY_CLASSES_ROOT));
                /** @param {any} key */
                const removeTree = key=>{
                    for (const name of hive.subkeys(key))
                    {
                        removeTree(hive.open(key, name));
                        hive.remove(key, name);
                    }
                };
                return {
                    exists: path=>hive.open(classes(), path) !== null,
                    subkeys: path=>{
                        const key = hive.open(classes(), path);
                        return key ? hive.subkeys(key) : [];
                    },
                    get: (path, name)=>{
                        const key = hive.open(classes(), path);
                        return key ? hive.getValue(key, name)?.data ?? null : null;
                    },
                    set: (path, name, data, binary)=>{
                        const { key } = hive.create(classes(), path);
                        hive.setValue(key, name, binary ? REG_BINARY : REG_SZ, data);
                    },
                    create: path=>void hive.create(classes(), path),
                    remove: path=>{
                        const key = hive.open(classes(), path);
                        if (key)
                        {
                            removeTree(key);
                            hive.remove(classes(), path);
                        }
                    },
                };
            })();

            // Registered here rather than by the graphics layer, because a filter
            // graph is not a drawing device: a program reaches it through
            // CoCreateInstance alone, and everything it does -- events, a notify
            // window, a state machine -- is already in reach from this layer.
            // The graph keeps the state machine and the COM surface; what decodes
            // and what shows a frame belong to layers this one may not reach, so
            // both arrive as thunks and `tick` goes back out to whoever drives the
            // machine.
            /** The filter graphs, made when a program first asks for one. @type {any} */
            let quartz = null;
            /** @type {import('./quartz/filter.js').Windows | null} */
            let videoWindows = null;
            lazyLibraries.serve('quartz.dll', ({
                createFilterStore, listDmos, registerQuartzClasses,
            })=>{
                quartz = registerQuartzClasses(com, {
                    guest,
                    /** @param {import('./user32/messages.js').PostedMessage} message */
                    post: message=>queue.post(message),
                    video: config?.video,
                    divergence: config?.divergence,
                    // The event IMediaEvent::GetEventHandle hands out; a stale
                    // handle is the program's mistake, as for the ports' events.
                    events: {
                        create: ()=>kernel.handles.open('event',
                            kernel.createEvent({ handleOwned: true, manualReset: true })),
                        /** @param {number} handle */
                        set: handle=>{
                            eventSignals.set(handle);
                        },
                        /** @param {number} handle */
                        reset: handle=>{
                            eventSignals.reset(handle);
                        },
                        /** @param {number} handle */
                        close: handle=>{
                            try { kernel.handles.close(handle); }
                            catch (e){ void e; }
                        },
                    },
                    // The filter mappers' registrations and the device enumerator
                    // over them; a moniker binds through CoCreateInstance and hands
                    // its names out as oleaut32's BSTRs.
                    devices: {
                        store: createFilterStore(),
                        objectAt: pointer=>bridge.interfaceObject(pointer),
                        guest,
                        allocate: bytes=>heap.allocate(bytes),
                        publish: (object, iid)=>bridge.publishInterface(object, iid),
                        allocateString: text=>lent(utf16z(text),
                            at=>libraries['OLEAUT32.dll'].SysAllocString.handler([at])),
                        allocateBytes: bytes=>byteVector(bytes, bytes.length),
                        createInstance: (clsid, iid,
                            out)=>lent(/** @type {Uint8Array} */ (parseGuid(clsid)), at=>
                            libraries['ole32.dll'].CoCreateInstance.handler([at, 0, 1, iid, out])),
                        // A DMO enumerates as the DMO wrapper filter registers it: at
                        // MERIT_NORMAL + 0x800, its pins its registered types.
                        dmos: ()=>listDmos(dmoRegistry).map(dmo=>({
                            category: dmo.category, instance: dmo.clsid, clsid: dmo.clsid,
                            name: dmo.name, merit: 0x00600800, properties: new Map(),
                            display: `@device:dmo:${dmo.clsid}${dmo.category}`,
                            pins: [
                                { name: 'in0', output: false, renderer: false, zero: false,
                                    many: false, types: dmo.inputs.map(type=>/** @type {[string,
                                        string]} */ (
                                            [type.type, type.subtype])) },
                                { name: 'out0', output: true, renderer: false, zero: false,
                                    many: false, types: dmo.outputs.map(type=>/** @type {[string,
                                        string]} */ (
                                            [type.type, type.subtype])) },
                            ],
                        })),
                    },
                    // timeGetTime can cross a millisecond inside the same turn.
                    clock: {
                        now: ()=>kernel.timeNow(),
                        at: (due, period, fired)=>{
                            const timer = kernel.createTimer({ manualReset: true,
                                name: 'quartz clock' });
                            kernel.armTimer(timer, due, period, ()=>fired());
                            return { cancel: ()=>kernel.cancelTimer(timer) };
                        },
                        /** @param {number} handle */
                        setEvent: handle=>{
                            eventSignals.set(handle);
                        },
                        /** @param {number} handle */
                        releaseSemaphore: handle=>{
                            try
                            {
                                kernel.releaseSemaphore(
                                    kernel.handles.resolve(handle, 'semaphore'), 1);
                            }
                            catch (e){
                                void e;
                            }
                        },
                        guest,
                    },
                    // A renderer the program wrote is fed from a thread of its own,
                    // as quartz feeds one from its streaming thread; made on the
                    // first sample, so a program with no such filter has none.
                    // quartz's own filters: File Source reads the volume's files.
                    filters: {
                        guest,
                        answering: (thread, step)=>bridge.answering(thread, step),
                        windows: ()=>{
                            void libraries['USER32.dll'];
                            return videoWindows;
                        },
                        openOutput: config?.openOutput,
                        output: config?.output,
                        divergence: config?.divergence,
                        strings: ()=>arrived('OLEAUT32.dll', ole=>ole),
                        automation: ()=>arrived('OLEAUT32.dll', ole=>ole[TYPE_LIBRARIES]),
                        clearVariant: (/** @type {number} */ at)=>arrived('OLEAUT32.dll',
                            ole=>ole.VariantClear.handler([at])),
                        // A filter's streaming - samples pushed downstream, the end of
                        // a stream - is made from the graph's streaming thread.
                        notices: {
                            deliver: (entry, args, done, tag)=>
                                streamNotices.deliver(entry, args, done, tag),
                        },
                        // The AVI Decompressor's codecs are msvfw32's installable
                        // compressors, through the same entries a program calls.
                        icm: {
                            locate: (type, handler, input, output, mode)=>libraries['MSVFW32.dll']
                                .ICLocate.handler([type, handler, input, output, mode]),
                            send: (hic, message, first, second)=>libraries['MSVFW32.dll']
                                .ICSendMessage.handler([hic, message, first, second]),
                            close: hic=>libraries['MSVFW32.dll'].ICClose.handler([hic]),
                            decompress: (hic, flags, format, data, output, bits)=>
                                libraries['MSVFW32.dll'].ICDecompress
                                    .handler([hic, flags, format, data, output, bits]),
                        },
                        acm: { call: (name, args)=>libraries['MSACM32.dll'][name].handler(args) },
                        allocate: bytes=>heap.allocate(bytes),
                        free: address=>heap.free(address),
                        callGuest: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                        currentThread: callerThread,
                        publish: (object, iid)=>bridge.publishInterface(object, iid),
                        createInstance: async(clsid, iid)=>{
                            const at = heap.allocate(32 + guest.pointerSize);
                            guest.setGuid(at, clsid);
                            guest.setGuid(at + 16, iid);
                            guest.setPtr(at + 32, 0);
                            const made = await libraries['ole32.dll'].CoCreateInstance
                                .handler([at, 0, 1, at + 16, at + 32]);
                            const pointer = (made | 0) < 0 ? 0 : guest.ptr(at + 32);
                            heap.free(at);
                            return pointer;
                        },
                        files: {
                            open: async path=>{
                                const entry = volume.stat(path);
                                const node = entry && !entry.isDirectory
                                    ? volume.open(path, { read: true }) : null;
                                if (!entry || !node)
                                {
                                    return null;
                                }
                                return {
                                    size: entry.size,
                                    read: async(offset, length)=>volume.read(node, offset, length),
                                    readInto: (offset, length, put)=>
                                        volume.readInto(node, offset, length, put),
                                    close: ()=>volume.close(node),
                                };
                            },
                        },
                    },
                    stream: {
                        guest,
                        allocate: bytes=>heap.allocate(bytes),
                        free: address=>heap.free(address),
                        callGuest: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                        currentThread: callerThread,
                        publish: (object, iid)=>bridge.publishInterface(object, iid),
                        objectAt: pointer=>bridge.interfaceObject(pointer),
                        notices: {
                            deliver: (entry, args, done, tag)=>
                                streamNotices.deliver(entry, args, done, tag),
                            drop: tag=>streamNotices.drop(tag),
                        },
                    },
                });
            });

            // One allocator over the whole arena. Everything the guest is handed
            // memory from -- the heap it asks for, the bits of a DIB section, COM
            // task memory, a vtable -- comes out of the same free list, because
            // carving it up in advance is guessing at proportions nobody knows.
            //
            // A heap's small blocks are the guest's own (`guest-heap.js`): what
            // every host path is handed is the arena's allocator with those
            // found, sized and freed where they are.
            const alignment = pointerSize === 8 ? ALIGNMENT_64 : undefined;
            /** The highest the heap has handed out, from its arena's start. */
            let arenaReached = arena.base;
            /**
             * The guest's memory made to hold what is handed out, [from, end) (the
             * memory layer's `back`).
             *
             * @param {number} from @param {number} end @param {string} [caller]
             * @param {number[]} [given]  as the memory layer's `back` fills it
             */
            const arenaBack = (from, end, caller, given)=>{
                // What the guest is given past the highest it was before -- a block,
                // a commit -- taken from the machine's memory first: below it, pages it
                // was given once are the tab's already, whatever it freed. The memory
                // is made to hold it only once the machine has room, and the charge
                // given back where it cannot: a refusal leaves both as they were.
                const past = Math.max(0, end - arenaReached);
                if (past > 0 && memory.charge(past) === false)
                {
                    return false;
                }
                if (!memory.back(from, end, caller, given))
                {
                    if (past > 0)
                    {
                        memory.uncharge(past);
                    }
                    return false;
                }
                arenaReached = Math.max(arenaReached, end);
                return true;
            };
            /** @param {number} from @param {number} to @param {string} [caller] */
            const arenaUnback = (from, to, caller)=>{
                const since = performance.now();
                memory.unback(from, to, caller);
                heapHanded.given(to - from, performance.now() - since);
            };
            const heapHanded = createHeapHanded();
            const crtHanded = createCallsHanded();
            /** @type {import('./msvcrt/stream-rows.js').StreamRows | undefined} */
            let streamRows;
            const fileReads = createFileReads({ onStack: address=>{
                const teb = callerThread()?.tebAddress ?? 0;
                return teb !== 0 && address >= guest.ptr(teb + blocks.teb.STACK_LIMIT)
                    && address < guest.ptr(teb + blocks.teb.STACK_BASE);
            } });
            /** Who holds blocks let go of till they are read (`whenHeapFull`). @type {(() => boolean)[]} */
            const heapReturns = [];
            const returning = ()=>heapReturns.map(ask=>ask()).includes(true);
            /** A commit's room, looked for again as long as blocks come back.
             * @param {number} from @param {number} end @param {string} [caller]
             * @param {number[]} [given] */
            const commitBack = (from, end, caller, given)=>{
                let held = arenaBack(from, end, caller, given);
                while (!held && returning())
                {
                    held = arenaBack(from, end, caller, given);
                }
                return held;
            };
            const viewOwner = Symbol('file view');
            const guestHeap = createGuestHeap({
                allocator: createHeapAllocator({ ...arena, alignment, run: config?.run,
                    back: arenaBack, unback: arenaUnback, returning,
                    isRead: (/** @type {number} */ from, /** @type {number} */ to)=>
                        memory.isRead(from, to),
                    // A gone process's bytes under a block handed out, zeroed as
                    // fresh arena is; not before the machine has its memory.
                    clean: (/** @type {number} */ address, /** @type {number} */ length)=>{
                        try
                        {
                            memory.fillBytes(address, 0, length);
                            return true;
                        }
                        catch {
                            return false;
                        }
                    } }),
                arena: lowArena, alignment, run: config?.run,
                memory: {
                    readU16: address=>memory.readU16(address),
                    readU32: address=>memory.readU32(address),
                    writeU16: (address, value)=>memory.writeU16(address, value),
                    writeU32: (address, value)=>memory.writeU32(address, value),
                    readBytes: (address, length)=>memory.readBytes(address, length),
                    writeBytes: (address, bytes)=>memory.writeBytes(address, bytes),
                    copyBytes: (to, from, length)=>memory.copyBytes(to, from, length),
                    fillBytes: (address, value, length)=>memory.fillBytes(address, value, length),
                    compareExchangeU32: (address, expected, value)=>
                        memory.compareExchangeU32(address, expected, value),
                    wordToWrite: (address, length)=>memory.wordToWrite(address, length),
                    adopt: (address, length)=>memory.adopt(address, length),
                },
            });
            /**
             * How deep the engine is in placing a system module (`placing`):
             * what a module's exports allocate for themselves while it is
             * placed - routines' tables, counters, clocks, a runtime's strings -
             * is the engine's, in its own span (`engineCode`), not the program's
             * heap, so where the program's own allocations land does not hang on
             * which modules it loaded before them. Such a block is never given
             * back: a free of one is a free of nothing.
             */
            let placingDepth = 0;
            const heapAllocator = guestHeap.wrap();
            /** @param {number} address */
            const engineOwns = address=>config?.engineHolds?.(address >>> 0) === true;
            const allocator = Object.assign(Object.create(heapAllocator), {
                // An owner may be named by a function, asked only when the heap
                // gives the block: a runtime's own heap is not made for a block
                // the engine's span gives instead.
                /** @param {number} bytes @param {any} [options] */
                allocate: (bytes, options)=>(placingDepth > 0
                    ? config?.engineCode?.(bytes, options?.apart === true) ?? null : null)
                    ?? heapAllocator.allocate(bytes, typeof options?.owner === 'function'
                        ? { ...options, owner: options.owner() } : options),
                /** @param {number} address */
                free: address=>(engineOwns(address) ? true : heapAllocator.free(address)),
            });
            // A thread's stack once the kernel's pool is full: the arena's
            // address space, as VirtualAlloc's is, given back when the thread
            // is gone - on Windows every stack is such a reservation. The lowest room, where
            // a stack lies at its own place in the RAM while any is left (`flatBytesOf`).
            kernel.lendStacks({
                take: (/** @type {number} */ bytes)=>allocator.allocate(bytes,
                    { alignment: 0x10000, owner: STACKS, lowest: true }) || 0,
                give: (/** @type {number} */ base)=>{
                    allocator.free(base);
                },
            });
            // Counted by the mapping calls as they go.
            const mappings = { views: 0, waited: 0, failed: 0 };
            const refusedOpens = createRefusedOpens(REFUSED_OPENS_KEPT);
            /** Told as the display's size or depth is set. @type {(() => void)[]} */
            const modeListeners = [];
            const tellOne = (/** @type {() => void} */ listener)=>listener();
            // The guest code the engine writes itself, on pages nothing else is
            // handed (`code-arena.js`).
            const placeCode = createCodeArena(bytes=>config?.engineCode?.(bytes)
                ?? allocator.allocate(bytes, { owner: CODE }), ()=>config?.enginePart?.() ?? 0);
            // COM's method tables on pages of their own, which VirtualQuery
            // calls writable data rather than code.
            const placeTable = createCodeArena(bytes=>allocator.allocate(bytes,
                { owner: TABLES }));
            // The code callbacks start at and go on by.
            bridge.placeCode((/** @type {Uint8Array} */ code)=>{
                // Its frame is the call's that made it, which the dispatcher knows.
                const at = placeCode(code.length, false);
                if (at !== 0)
                {
                    memory.writeBytes(at, code);
                }
                return at;
            });
            const heap = {
                /** @param {number} bytes @param {any} [options] */
                allocate: (bytes, options)=>allocator.allocate(bytes, options),
                /** @param {number} bytes */
                /** @param {number} bytes @param {import('./kernel32/code-arena.js').Faults} [faults] */
                allocateCode: (bytes, faults)=>placeCode(bytes, true, faults),
                /** @param {number} bytes */
                allocateTable: bytes=>placeTable(bytes),
                /** @param {number} address */
                free: address=>allocator.free(address),
                /** @param {number} address */
                block: address=>allocator.block(address),
                /**
                 * A block at exactly that address, when all of it is free: the
                 * span of a library that cannot move, given up by the arena.
                 *
                 * @param {number} address @param {number} bytes @param {any} [options]
                 */
                allocateAt: (address, bytes, options)=>
                    allocator.allocateAt(address, bytes, options),
                /** @param {number} address @param {number} bytes */
                resize: (address, bytes, trim = false)=>allocator.resize(address, bytes, trim),
                // What is left of it. A program sizes its own caches from this
                // through GlobalMemoryStatus, so anything that takes from the arena
                // and does not give back changes how the program behaves.
                diagnostics: ()=>allocator.diagnostics(),
                /** Whose the pages of the program's memory are (`guest-held.js`). */
                heldBy: ()=>guestHeld({ regions: memory.list(), inMemory: memory.inMemory,
                    blockAbove: address=>allocator.blockAbove(address),
                    reserve: (allocator.reserve?.()?.now ?? 0) * 0x10000,
                    cells: allocator.cells?.() ?? null }),
                /** What the frames kept for the next blocks were worth (`heap-reserve.js`). */
                reserve: ()=>allocator.reserve?.() ?? null,
                // Where the arena has never been handed out: the memory above
                // it is still zero, for a process that takes this one's memory.
                handedTo: ()=>allocator.handedTo(),
                // Where the bytes a gone process left in the arena end, when this
                // process took its memory: the next one to take it finds them too.
                dirtyTo: ()=>allocator.dirtyTo?.() ?? arena.base,
            };
            bridge.useHeap(heap);

            // Built here rather than with the other tables because two things need
            // it: the library a program links against, and the drawing layer, which
            // asks it for a device context over pixels GDI did not allocate.
            /**
             * Whether the guest may write there: what a call that fills in a
             * caller's structure checks first, to answer ERROR_NOACCESS for a
             * bad pointer rather than stop the machine.
             *
             * @param {number} address @param {number} length
             */
            const canWrite = (address, length)=>{
                // A memory layer that cannot say takes every write it is given.
                if (typeof memory.assert !== 'function')
                {
                    return true;
                }
                try
                {
                    memory.assert(wholeAddress(address), Math.max(1, length), 'write');
                    return true;
                }
                catch (e){
                    void e;
                    return false;
                }
            };
            const gdi = createGdiFunctions({
                // What a bitmap the program has no address for keeps: the run's cache.
                hold: (name, length)=>host.requireApi('cache').hold(name, length),
                // A packed DIB's HGLOBAL, read where kernel32's GlobalLock puts it.
                lockGlobal: handle=>/** @type {any} */ (libraries['KERNEL32.dll'])
                    ?.[GLOBAL_MEMORY]?.pointer(handle) || handle,
                guest,
                windowContextCurrent: hdc=>windowService.refreshContext?.(hdc),
                canWrite,
                divergence: config?.divergence,
                handles: {
                    /** @param {string} type @param {any} object */
                    open: (type, object)=>kernel.handles.open(type, object),
                    /** @param {number} handle */
                    close: handle=>kernel.handles.close(handle),
                },
                surfaces: heap,
                // The display every device metric is derived from. It is the same
                // screen the drawing layer is configured with: a program that asks
                // GDI how big the desktop is and then creates a device that size
                // must not be told two different things.
                screen: config?.screen,
                // Where pixels go, and which pixel formats exist. The graphics
                // layer is above this one and cannot be imported from here, so the
                // assembling caller hands it down -- and reads it lazily, because
                // graphics is created after win32 and does not exist yet when this
                // configuration is read. A draw into a window shows the
                // desktop, except in the middle of a paint pass, which shows it
                // once it is over (user32's present below).
                graphics: config?.graphics && Object.assign(Object.create(config.graphics), {
                    presentDesktop: (/** @type {any} */ dc)=>windowService.drawn(dc),
                }),
                // A font enumeration's callback is the program's own code.
                call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                ...callers,
                setLastError: setError,
                // A font file the program adds: read where its path leads.
                withHeldFile: (path, use)=>withHeldFile(volume, { heap, guest }, path, use),
                fullPath: path=>filesystem.resolve(path).path || path,
            });
            /**
             * Device contexts over pixels this layer did not allocate.
             *
             * Not part of any library, because no program calls it: it is how a
             * drawing surface owned elsewhere becomes something GDI can draw
             * into, which is what a program is really asking for when it takes
             * a device context on a surface and then uses GDI on it.
             */
            const surfaceDcs = {
                /** @param {any} attributes */
                createSurfaceDc: attributes=>gdi.createSurfaceDc(attributes),
                /** @param {number} handle */
                deleteSurfaceDc: handle=>gdi.deleteSurfaceDc(handle),
                /** @param {number} width @param {number} height */
                createPbufferDc: (width, height)=>gdi.createPbufferDc(width, height),
                /** @param {number} hdc */
                describeDrawable: hdc=>gdi.describeDrawable(hdc),
                /** @param {number} hdc */
                bitmapSurface: hdc=>gdi.bitmapSurface(hdc),
            };

            // The transport is injected, as the GPU device and the block store are.
            // Without one this is a machine with a network card and no cable: every
            // call behaves, and nothing reaches anywhere.
            const network = config?.network ?? createLoopbackAdapter();
            const sockets = createSocketRegistry({
                adapter: network,
                run: guest.run,
                numbers: {
                    open: (/** @type {any} */ socket)=>kernel.handles.open('socket', socket),
                    // Unless the program closed the number itself (CloseHandle).
                    close: (/** @type {number} */ handle)=>{
                        if (kernel.handles.typeOf(handle) === 'socket')
                        {
                            const socket = kernel.handles.close(handle);
                            ports.closed(handle, socket);
                            pipes.closed(handle, socket);
                        }
                    },
                },
            });
            leaveNetwork = ()=>{
                try
                {
                    sockets.dispose();
                }
                finally
                {
                    network.detach?.();
                }
            };
            /**
             * Sets a kernel event by its handle, for WSAEventSelect and an ICMP
             * echo's: a stale or mistyped handle is the program's mistake, not
             * a fault here.
             *
             * @param {number} handle
             */
            const signalEvent = handle=>{
                eventSignals.set(handle);
            };
            /** The sockets' functions, one table under three libraries. @type {any} */
            let winsock = null;
            /** @param {typeof import('./wsock32/functions.js')} code */
            const winsockOf = code=>(winsock ??= code.createWinsockFunctions({
                guest,
                processId,
                tellsFailedConnect: windows.build >= WINDOWS_10_2004,
                ...callers,
                // The WSA events are kernel32's events, and TransmitFile reads
                // its file through ReadFile: kernel32's own exports, looked up
                // when called, as the table is built below.
                /** @param {string} name */
                kernel32: name=>libraries['KERNEL32.dll']?.[name]?.handler,
                divergence: config?.divergence,
                // The extension functions are mswsock's exports, which ws2_32
                // loads for its provider whether the program imports it or not.
                /** @param {string} name */
                extension: name=>{
                    const address = ()=>modules.find('mswsock.dll')?.addressOf?.(name) ?? 0;
                    if (modules.find('mswsock.dll'))
                    {
                        return address();
                    }
                    const loaded = modules.load?.('mswsock.dll') ?? 0;
                    return loaded instanceof Promise ? loaded.then(address) : address();
                },
                heap,
                currentThread: callerThread,
                onThreadEnd: kernel.onThreadEnd,
                registry: sockets,
                // The socket's completion port, as a file's: the WSAOVERLAPPED
                // and its event are winsock's to write, the packet kernel32's.
                /**
                 * @param {number} socket @param {number} bytes @param {number} overlapped
                 * @param {number} status @param {boolean} atOnce
                 */
                completed: (socket, bytes, overlapped, status, atOnce)=>ports.completed(socket,
                    bytes, overlapped, status, { event: true,
                        port: atOnce && status === 0 && pipes.skipsPortOnSuccess(socket) }),
                // Readiness as a window message, over the same queue PostMessage
                // uses -- built below, but a function reaching for it now only
                // ever runs once the machine is up and the queue exists.
                /** @param {import('./user32/messages.js').PostedMessage} message */
                post: message=>queue.post(message),
                signalEvent,
                resetEvent: handle=>void eventSignals.reset(handle),
            }));

            // The host's half of a critical section: the queue behind a contended
            // one and the hand-off that wakes it. The rest is guest code.
            const critical = createCriticalSections({
                guest,
                pointerSize,
                currentThread: callerThread,
                /** @param {any} thread @param {string} reason */
                block: (thread, reason)=>kernel.block(thread, reason),
                /** @param {any} thread @param {number} [result] */
                wake: (thread, result)=>kernel.wake(thread, result),
                now: ()=>kernel.clock.virtualTime(),
                compareExchangeU32: (address, expected, value)=>
                    memory.compareExchangeU32(address, expected, value),
                /** @param {any} thread */
                park: thread=>bridge.park(thread),
                /** @param {number} bytes */
                allocate: bytes=>heap.allocate(bytes),
                /** @param {number} handle */
                isHandle: handle=>kernel.handles.typeOf((handle & ~3) >>> 0) !== null,
            });

            // The thread a wave device's WOM_DONE callbacks run on. Made on first
            // use: a build whose program never asks for the callback form pays for
            // no thread, no stub and no code.
            const waveNotices = createNoticeThread({
                /** @param {number} bytes */
                allocate: bytes=>heap.allocate(bytes),
                guest,
                register: (name, fn)=>bridge.register(name, fn),
                /** @param {{ entry: number, name: string }} options */
                createThread: options=>{
                    const thread = kernel.createThread(options);
                    threadMade(thread);
                    return thread;
                },
                currentThread: callerThread,
                /** @param {any} thread @param {string} reason */
                block: (thread, reason)=>kernel.block(thread, reason),
                /** @param {any} thread @param {number} result */
                wake: (thread, result)=>kernel.wake(thread, result),
                /** @param {any} thread */
                park: thread=>bridge.park(thread),
            });

            // The thread a filter graph calls a program's own filters on: the
            // samples it feeds a renderer the program wrote, and the flushes and
            // releases it owes that renderer.
            // The thread Media Foundation's work queues call a program's
            // IMFAsyncCallback::Invoke on, made with the first work put.
            const mfNotices = createNoticeThread({
                name: 'mfplat',
                reason: 'a work queue item',
                trap: '<mfplat-queue>',
                /** @param {number} bytes */
                allocate: bytes=>heap.allocate(bytes),
                guest,
                register: (name, fn)=>bridge.register(name, fn),
                /** @param {{ entry: number, name: string }} options */
                createThread: options=>{
                    const thread = kernel.createThread(options);
                    threadMade(thread);
                    return thread;
                },
                currentThread: callerThread,
                /** @param {any} thread @param {string} reason */
                block: (thread, reason)=>kernel.block(thread, reason),
                /** @param {any} thread @param {number} result */
                wake: (thread, result)=>kernel.wake(thread, result),
                /** @param {any} thread */
                park: thread=>bridge.park(thread),
            });

            const streamNotices = createNoticeThread({
                name: 'quartz',
                reason: 'a filter graph sample',
                trap: '<quartz-stream>',
                /** @param {number} bytes */
                allocate: bytes=>heap.allocate(bytes),
                guest,
                register: (name, fn)=>bridge.register(name, fn),
                /** @param {{ entry: number, name: string }} options */
                createThread: options=>{
                    const thread = kernel.createThread(options);
                    threadMade(thread);
                    return thread;
                },
                currentThread: callerThread,
                /** @param {any} thread @param {string} reason */
                block: (thread, reason)=>kernel.block(thread, reason),
                /** @param {any} thread @param {number} result */
                wake: (thread, result)=>kernel.wake(thread, result),
                /** @param {any} thread */
                park: thread=>bridge.park(thread),
            });

            /**
             * A thread of the program's that runs work the host hands it, in
             * turn: a D3DX thread pump's IO and processing stages, which call
             * the program's loaders and processors from threads that are not
             * the caller's, as D3DX's own threads do. Each job is a host
             * routine on that thread, free to call guest code there.
             *
             * @param {string} name
             */
            const serviceThread = name=>{
                const notices = createNoticeThread({
                    name,
                    reason: `${name} work`,
                    trap: `<${name}>`,
                    /** @param {number} bytes */
                    allocate: bytes=>heap.allocate(bytes),
                    guest,
                    register: (trapName, fn)=>bridge.register(trapName, fn),
                    /** @param {{ entry: number, name: string }} options */
                    createThread: options=>{
                        const thread = kernel.createThread(options);
                        threadMade(thread);
                        return thread;
                    },
                    currentThread: callerThread,
                    /** @param {any} thread @param {string} reason */
                    block: (thread, reason)=>kernel.block(thread, reason),
                    /** @param {any} thread @param {number} result */
                    wake: (thread, result)=>kernel.wake(thread, result),
                    /** @param {any} thread */
                    park: thread=>bridge.park(thread),
                });
                return {
                    /** @param {(thread: any) => Promise<void>} job */
                    run: job=>{
                        const id = nextServiceJob++;
                        serviceJobs.set(id, job);
                        serviceJobStub ||= bridge.register('<service-job>', {
                            argBytes: 4,
                            /** @param {number[]} args */
                            handler: ([at])=>{
                                const owed = serviceJobs.get(at >>> 0);
                                serviceJobs.delete(at >>> 0);
                                return owed ? owed(callerThread()).then(()=>0) : 0;
                            },
                        });
                        notices.deliver(serviceJobStub, [id]);
                    },
                };
            };
            /** The jobs handed to service threads and not yet run, by number. */
            /** @type {Map<number, (thread: any) => Promise<void>>} */
            const serviceJobs = new Map();
            let nextServiceJob = 1;
            let serviceJobStub = 0;

            // Multimedia timers fire on a thread of their own, like the notices
            // above, but the kernel's clock is what wakes it.
            /** The WASAPI endpoint's account, once registered. @type {{ streams: () => any[] } | undefined} */
            let mmDevApi;
            const mmTimers = createTimerService({
                /** @param {number} bytes */
                allocate: bytes=>heap.allocate(bytes),
                guest,
                register: (name, fn)=>bridge.register(name, fn),
                /** @param {{ entry: number, name: string }} options */
                createThread: options=>{
                    const thread = kernel.createThread(options);
                    threadMade(thread);
                    return thread;
                },
                currentThread: callerThread,
                /** @param {any} thread @param {string} reason
                 *  @param {{ deadline: number, result: number }} [timed] */
                block: (thread, reason, timed)=>kernel.block(thread, reason, timed),
                /** @param {any} thread @param {number} result */
                wake: (thread, result)=>kernel.wake(thread, result),
                /** @param {any} thread */
                park: thread=>bridge.park(thread),
                now: ()=>kernel.clock.virtualTime(),
                timeNow: ()=>kernel.timeNow(),
                clockTimer: ()=>kernel.createTimer({ name: 'multimedia timer' }),
                /** @param {any} timer @param {number} due @param {number} period
                 *  @param {(at: number) => void} fired */
                armClockTimer: (timer, due, period, fired)=>kernel.armTimer(timer, due, period,
                    fired),
                /** @param {any} timer */
                cancelClockTimer: timer=>kernel.cancelTimer(timer),
                // A stale handle is the program's mistake, as for the notices.
                /** @param {number} handle */
                setEvent: handle=>{
                    eventSignals.set(handle);
                },
                /** @param {number} handle */
                pulseEvent: handle=>{
                    try
                    {
                        const event = kernel.handles.resolve(handle, 'event');
                        kernel.setEvent(event);
                        kernel.resetEvent(event);
                    }
                    catch (e){
                        void e;
                    }
                },
            });

            /**
             * A file's whole path, as the file calls resolve its name; with `search`, a
             * bare one is first looked for where OpenFile looks. A name no path can be
             * made of names no file.
             *
             * @param {string} name @param {boolean} search
             */
            const locateFile = (name, search)=>{
                try
                {
                    const found = search && !/[\\/:]/.test(name)
                        ? searchDirectories(modules.imagePath(), filesystem.currentDirectory())
                            .map(directory=>`${directory.replace(/\\$/, '')}\\${name}`)
                            .find(path=>volume.stat(path)?.exists) : undefined;
                    return filesystem.resolve(found ?? name).path || name;
                }
                catch (e){
                    void e;
                    return name;
                }
            };
            // Built here rather than with the other tables because two things need
            // it: the library a program links against, and whoever drives the
            // machine, which has to move the play cursor from outside a guest call.
            const winmm = createWinmmFunctions({
                ...callers,
                timers: mmTimers,
                guest,
                allocate: bytes=>heap.allocate(bytes),
                free: address=>heap.free(address),
                readFile: name=>readIntoHeap(volume, { heap, guest }, locateFile(name, true)),
                resource: (module, name, type)=>{
                    const entry = modules.findResource?.(module, type, name) ?? null;
                    return entry && { at: (modules.moduleBase?.(module) ?? module) + entry.rva,
                        size: entry.size };
                },
                postMessage: (hwnd, message, wParam, lParam)=>
                    queue.post({ hwnd, message, wParam, lParam }),
                // A film MCI opens is played as a filter graph plays one: the
                // same decoder, clock, window and presenter.
                film: ()=>arrived('quartz.dll', ()=>quartz.film()),
                // The key a film's `break ... on` names, held now or pressed
                // since the last look, read as MCI reads it: GetAsyncKeyState,
                // whose low bit a tap between two looks leaves set.
                keyDown: key=>((config?.asyncKeyState?.(key) ?? 0) & 0x8001) !== 0,
                // The guest's clock, never the host's. A frame loop that timed an
                // interval with one and read it with another would disagree with
                // itself about how long its own frame took.
                now: ()=>kernel.timeNow(),
                // Where the samples go, when anything is listening. The audio layer
                // is above this one and cannot be imported from here, so the
                // assembling caller hands it down -- as a thunk, because audio is
                // built after win32 and does not exist yet when this configuration
                // is read.
                output: config?.output,
                openOutput: config?.openOutput,
                divergence: config?.divergence,
                // Honouring what waveOutOpen was asked for. A program that asked to
                // be called back does not poll the flags, so accepting the request
                // and never delivering it leaves it waiting for something that
                // cannot arrive.
                // Whose call is being answered. Read before anything is awaited and
                // carried through, because a notice delivered after one goes to
                // whoever is current then -- and a callback built on a stranger's
                // stack is a crash with no author.
                currentThread: callerThread,
                // The one notice that must not run on the caller. The routine's
                // five arguments, in the order it declares them.
                deliverDone: notice=>waveNotices.deliver(notice.target,
                    [notice.device, notice.message, notice.instance, notice.param, 0]),
                notify: createWaveNotifier({
                    /**
                     * @param {number} entry @param {number[]} args @param {any} [thread]
                     */
                    callGuest: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                    /** @param {import('./user32/messages.js').PostedMessage} message */
                    post: message=>queue.post(message),
                    // A stale or mistyped handle is the program's mistake and not
                    // ours to fault on: resolving throws, and nothing an audio
                    // device does should stop the machine.
                    /** @param {number} handle */
                    signal: handle=>{
                        eventSignals.set(handle);
                    },
                }),
            });

            /**
             * How the C runtime ends a process that has already lost -- `abort`,
             * `terminate`, a pure virtual call: exit code 3, as the runtime's own
             * does, and a line saying why, since the code alone says nothing.
             *
             * @param {string} why
             */
            const abortProcess = why=>{
                trace(`the C runtime aborted the process: ${why}`);
                exitCode ??= 3;
                processEnded();
            };

            // Structured exception handling. Everything it needs now exists: the
            // chain's head lives in the thread block at FS:[0], and a processor
            // fault is reported with its vector rather than stopping the machine.
            const registerNames = ['eax', 'ebx', 'ecx', 'edx', 'esi', 'edi', 'ebp', 'esp', 'eip'];
            /** The handler of the dispatch's own frame: ExceptionContinueSearch. */
            let dispatcherFrameTrap = 0;
            // Read when a fault asks: kernel32's table is built after this.
            const guardPages = {
                touch: (/** @type {number} */ address)=>Boolean(/** @type {any} */ (
                    libraries['KERNEL32.dll'])?.[GUARD_PAGES]?.touch(address)),
                commitGuard: (/** @type {number} */ page)=>Boolean(/** @type {any} */ (
                    libraries['KERNEL32.dll'])?.[GUARD_PAGES]?.commitGuard(page)),
            };
            /** The debugger both dispatchers tell of an exception (`debug-stop.js`). */
            const hearsDebugger = config?.debugger ? { debugged: ()=>debuggerNow() !== null,
                debugReport: (/** @type {any} */ report)=>
                    /** @type {any} */ (debuggerEar).report(report) } : {};
            const seh = createSeh({
                guest,
                isMapped,
                writable,
                teb: ()=>callerThread()?.tebAddress ?? 0,
                // With the flags: a raised exception's context carries them as a
                // fault's does, and a handler that continues from it gets them back.
                registers: ()=>Object.fromEntries(
                    [...registerNames, 'eflags'].map(name=>[name, cpuRegisters.read(name)])),
                // A thread's x87 and SSE state, which an exception's context
                // carries and a continuation from it puts back.
                float: floatStates,
                answerWith: (value, registers)=>bridge.answerWith(value, registers),
                continueAt: registers=>bridge.continueAt(registers),
                /** @param {any} call */
                callGuest: call=>bridge.callGuest(call),
                drive: steps=>bridge.drive(steps),
                dispatcherHandler: ()=>(dispatcherFrameTrap ||= bridge.register(
                    '<exception dispatcher frame>', { argBytes: 0, handler: ()=>1 })),
                currentThread: callerThread,
                routineOf: address=>modules.routineOf?.(address) ?? placeCode.placeOf(address),
                instructionAt: cpuRegisters.instructionAt,
                // A thread past the bottom of its stack has none to dispatch on.
                stackOverflowed: (/** @type {number} */ esp)=>kernel.stackOverflowed(esp),
                guardPages,
                /** @param {string} text */
                trace: text=>trace(text),
                // Its debugger, when its parent debugs it (`debug-events.js`).
                ...hearsDebugger,
                // What Windows does once nothing handled an exception and the
                // last-chance filter declined it: the process ends, with the
                // exception's code as its exit code.
                terminate: ({ code })=>{
                    exitCode = code >>> 0;
                    processEnded();
                },
            });
            // A host call's refused guest access is the program's exception,
            // as Windows raises it in the DLL, not the end of the run; so is
            // an exception a handler raises (`common/raise.js`).
            bridge.onGuestFault((/** @type {any} */ raised)=>{
                if (seh64 !== null)
                {
                    return seh64.raise(raised.code === GUEST_EXCEPTION
                        ? { ...raised, code: raised.status } : accessRefused(raised));
                }
                return raised.code === GUEST_EXCEPTION
                    ? seh.raiseException(raised) : seh.raiseAccess(raised);
            });

            // The same, table-based, for a 64-bit process: no chain at FS:[0],
            // the handlers found through the images' unwind tables instead
            // (`unwind.js`, `seh64.js`). A funclet or filter the walk runs is
            // guest code called with the x64 argument registers set.
            /**
             * The guest stubs of `names` in each library that exports them,
             * once the libraries are placed.
             *
             * @param {[string, string[]][]} names
             */
            const stubsOf = names=>names.flatMap(([dll, exports])=>exports.map(name=>
                modules.find(dll)?.addressOf?.(name) ?? 0));
            /** The C++ runtime's 64-bit frame handlers, interpreted by the dispatcher. */
            /** @type {ReturnType<typeof createCxxExceptions64> | null} */
            let cxx64 = null;
            const unwinder = pointerSize === 8
                ? createUnwinder({
                    guest,
                    /** @param {number} address */
                    imageOf: address=>modules.imageOf?.(address) ?? null,
                    // Guest code of ours, in a module or placed by itself.
                    routineOf: address=>modules.routineOf?.(address) ?? placeCode.placeOf(address),
                    instructionAt: cpuRegisters.instructionAt,
                })
                : null;
            /** @type {ReturnType<typeof createSeh64> | null} */
            const seh64 = unwinder
                ? createSeh64({
                    guest,
                    isMapped,
                    unwinder,
                    ...hearsDebugger,
                    divergence: config?.divergence,
                    longState: ()=>cpuRegisters.long(),
                    drive: steps=>bridge.drive(steps),
                    vectored: seh.vectored,
                    /** @param {any} call */
                    callGuest: call=>bridge.callGuest(call),
                    stackPointer: thread=>restingStack(thread),
                    callbackFrame: thread=>wholeAddress(thread.callbackFrames.last().frameBase),
                    /** @param {any} where */
                    continueAt: ({ rip, rsp, eflags, long, below = rsp })=>
                        bridge.continueAt({ eip: rip, esp: rsp, eflags, long }, { below }),
                    currentThread: callerThread,
                    writable,
                    teb: ()=>callerThread()?.tebAddress ?? 0,
                    guardPages,
                    stackOverflowed: (/** @type {number} */ rsp)=>kernel.stackOverflowed(rsp),
                    controlWord: config?.fpu?.controlWord,
                    setControlWord: config?.fpu?.setControlWord,
                    // The stub addresses of this engine's own C language
                    // handler, so a frame naming it has its scope table read
                    // rather than the handler run; resolved once the synthetic
                    // libraries are placed, which is after this returns.
                    handlerStubs: ()=>stubsOf(C_HANDLERS),
                    // The C++ frame handlers, the runtime's (`msvcrt/eh64.js`),
                    // made with the runtime's tables below.
                    interpreters: ()=>(cxx64 ? [
                        { stubs: stubsOf(CXX_HANDLERS3), interpreter: cxx64.interpreters[3] },
                        { stubs: stubsOf(CXX_HANDLERS4), interpreter: cxx64.interpreters[4] },
                    ] : []),
                    // A routine the host called back -- a comparator a throw
                    // leaves -- returns into the code that called the host.
                    callbackCaller: (thread, stack)=>bridge.callbackCaller(thread, stack) ?? null,
                    /** @param {string} text */
                    trace: text=>trace(text),
                    terminate: ({ code })=>{
                        exitCode = code >>> 0;
                        processEnded();
                    },
                })
                : null;

            /** A diagnostic of the embedder's own, told of images and faults: null unless asked for. */
            const faultWatch = config?.faultWatch?.({
                guest, memory, pointerSize, modules, kernel, registers: cpuRegisters,
                regionAt: (/** @type {number} */ address)=>
                    /** @type {any} */ (libraries['KERNEL32.dll'])[REGION](address),
            }) ?? null;

            if (seh64)
            {
                const dispatcher = seh64;
                cxx64 = createCxxExceptions64({
                    guest,
                    isMapped,
                    // A library of the engine's too: MSVCP120 throws records of its own.
                    imageBaseOf: address=>modules.containing?.(address)?.base ?? 0,
                    raise: what=>dispatcher.raise(what),
                    dispatcherContextAt: address=>dispatcher.dispatcherContextAt(address),
                    currentThread: callerThread,
                    translatorOf: thread=>/** @type {any} */ (libraries['msvcrt.dll'])[
                        TRANSLATOR_OF](thread),
                    run: steps=>dispatcher.run(steps),
                    handedOn: (interpreter, found)=>dispatcher.handedOn(interpreter, found),
                    abort: why=>abortProcess(why),
                    park: ()=>bridge.park(),
                    divergence: config?.divergence,
                });
            }

            /**
             * Bytes put in guest memory for as long as `use` runs, a call it
             * parks on included: what a call that takes a pointer is handed
             * from the host.
             *
             * @param {Uint8Array} bytes @param {(address: number) => any} use
             * @returns {number | Promise<number>}
             */
            const lent = (bytes, use)=>{
                const at = heap.allocate(Math.max(bytes.length, 4));
                if (at === 0)
                {
                    return 0;
                }
                guest.setBytes(at, bytes);
                const answer = use(at);
                if (typeof answer?.then === 'function')
                {
                    return answer.then((/** @type {number} */ value)=>{
                        heap.free(at);
                        return value >>> 0;
                    });
                }
                heap.free(at);
                return answer >>> 0;
            };

            /**
             * ole32's maker and reader of OBJREFs, which the NDR runtime's
             * interface pointers cross as: offered by ole32 as it is built.
             *
             * @type {import('./rpcrt4/runtime.js').ObjrefMarshaler | null}
             */
            let objrefMarshaler = null;

            /**
             * RpcRaiseException: the status raised on the calling thread,
             * noncontinuable, as the generated code's exception blocks expect.
             *
             * @param {number} code
             */
            const raiseRpc = code=>libraries['KERNEL32.dll'].RaiseException.handler(
                [code >>> 0, EXCEPTION_NONCONTINUABLE, 0, 0]);
            let rpcRaiseTrap = 0;
            /** The status each thread sent to the trap is to raise. @type {WeakMap<object, number>} */
            const raisedLater = new WeakMap();
            /**
             * The same from a handler that has awaited something, and is no
             * longer where its thread's registers are: the thread is sent from
             * where the call would have returned into a routine that raises,
             * as though the call had ended by calling RpcRaiseException -- so
             * the exception carries that thread's own stack and frames.
             *
             * @param {number} code @param {any} thread
             */
            const raiseRpcLater = (code, thread)=>{
                const call = thread?.hostCalls?.last();
                if (!call)
                {
                    return Promise.resolve(raiseRpc(code));
                }
                rpcRaiseTrap ||= bridge.register('<RpcRaiseException>', {
                    argBytes: 0,
                    handler: ()=>raiseRpc(raisedLater.get(
                        /** @type {object} */ (bridge.callerThread())) ?? 0),
                });
                raisedLater.set(thread, code >>> 0);
                // The routine's return address, where the call's own was.
                const stack = wholeAddress(call.restingStack) - guest.pointerSize;
                guest.setPtr(stack, wholeAddress(call.hostReturn));
                return Promise.resolve(bridge.continueAt({ eip: rpcRaiseTrap, esp: stack },
                    { below: wholeAddress(call.restingStack) }));
            };

            /**
             * Where a module was loaded from, as GetModuleFileName answers.
             *
             * @param {number} module
             * @returns {string | null}
             */
            const modulePath = module=>{
                const buffer = heap.allocate(MAX_PATH_BYTES);
                if (buffer === 0)
                {
                    return null;
                }
                const length = libraries['KERNEL32.dll'].GetModuleFileNameA.handler(
                    [module >>> 0, buffer, MAX_PATH_BYTES]) >>> 0;
                const path = length > 0 ? guest.cstr(buffer, MAX_PATH_BYTES) : null;
                heap.free(buffer);
                return path;
            };

            /** Each apartment window's procedure, by window. */
            /** @type {Map<number, (message: number) => number | Promise<number>>} */
            const apartmentProcedures = new Map();
            let apartmentClass = 0;
            /**
             * A hidden window on the calling thread whose messages go to
             * `handler`: "OleMainThreadWndClass", as ole32 names its own.
             *
             * @param {(message: number) => number | Promise<number>} handler
             * @returns {number | Promise<number>}
             */
            const apartmentWindow = handler=>{
                const user32 = libraries['USER32.dll'];
                const name = encodeAnsi('OleMainThreadWndClass\0');
                if (apartmentClass === 0)
                {
                    const procedure = bridge.register('<OleMainThreadWndProc>', {
                        sig: 'LRESULT OleMainThreadWndProc(HWND, UINT, WPARAM, LPARAM)',
                        /** @param {number[]} args */
                        handler: ([hwnd, message, wParam, lParam])=>{
                            const own = apartmentProcedures.get(hwnd >>> 0);
                            if (own && message === 0x0400)
                            {
                                return own(message);
                            }
                            if (own && message === 0x0082) // WM_NCDESTROY
                            {
                                // Detach first. A cancellation callback may open
                                // another apartment window while this one closes.
                                apartmentProcedures.delete(hwnd >>> 0);
                                const done = own(message);
                                if (typeof done !== 'number')
                                {
                                    return afterWait(bridge)(done, ()=>user32.DefWindowProcA
                                        .handler([hwnd, message, wParam, lParam]));
                                }
                            }
                            return user32.DefWindowProcA.handler([hwnd, message, wParam, lParam]);
                        },
                    });
                    // WNDCLASSA as RegisterClassA reads it at the process's width,
                    // the class's name after it.
                    const layouts = userLayouts(pointerSize);
                    const size = layouts.WNDCLASSA.SIZE;
                    apartmentClass = /** @type {number} */ (lent(new Uint8Array(size + name.length),
                        at=>{
                            guest.setBytes(at + size, name);
                            writeWindowClass(guest, at, {
                                style: 0, wndProc: procedure >>> 0, classExtra: 0, windowExtra: 0,
                                instance: 0, icon: 0, cursor: 0, background: 0, menuName: 0,
                                className: at + size, iconSm: 0,
                            }, layouts);
                            return user32.RegisterClassA.handler([at]);
                        }));
                }
                // Known by its procedure before it exists: the messages that
                // make a window arrive while it is being made.
                const made = lent(name, at=>user32.CreateWindowExA.handler(
                    [0, at, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
                /** @param {number} hwnd */
                const keep = hwnd=>{
                    if (hwnd !== 0)
                    {
                        apartmentProcedures.set(hwnd, handler);
                    }
                    return hwnd;
                };
                return typeof made === 'number' ? keep(made) : made.then(keep);
            };

            // The one IMalloc, shared by ole32 and shell32: a block the shell
            // hands out is freed through the allocator COM hands out.
            const comVtables = {
                /** @param {any} object @param {string} interfaceId */
                publish: (object, interfaceId)=>bridge.publishInterface(object, interfaceId),
                /** @param {any} object @param {string} interfaceId */
                unpublish: (object, interfaceId)=>bridge.unpublishInterface(object, interfaceId),
            };
            const taskAllocator = createTaskAllocator({
                heap, registry: com, vtables: comVtables, guest,
            });

            // shell32's COM class, registered beside the shell's own table because
            // an installer reaches it through CoCreateInstance rather than an
            // export. It saves onto the same volume every file call uses and hands
            // back strings from the same task heap CoTaskMemAlloc does.
            /** @type {Parameters<typeof registerShellLinkClasses>[1]} */
            const shortcutHost = {
                guest,
                /** @param {number} bytes */
                allocate: bytes=>heap.allocate(bytes),
                /** @param {number} address */
                free: address=>heap.free(address),
                files: volume,
                divergence: config?.divergence,
            };
            registerShellLinkClasses(com, shortcutHost);
            registerDragDropHelperClass(com);
            registerTaskbarListClass(com);
            registerFileDialogClasses(com, { ...shortcutHost, publish: comVtables.publish,
                ...callers,
                behind: use=>arrived('COMDLG32.dll', comdlg32=>use(comdlg32[ITEM_DIALOGS])),
                callMethod: (object, slot, args, thread = bridge.callerThread())=>
                    bridge.callGuest({ entry: guest.method(object, slot),
                        args: [object, ...args], thread }) });
            // The `.url` beside it: a setup's link to its publisher's site.
            registerInternetShortcutClass(com, /** @type {any} */ (shortcutHost));

            // WMI's locator, which a program asks about its video memory and its
            // machine.
            lazyLibraries.serve('wbemprox.dll', ({ registerWbemClasses })=>{
                registerWbemClasses({
                    registry: com, vtables: comVtables, heap, guest,
                    physicalMemory, processors: processors.count(), windows: reported,
                    divergence: config?.divergence, processorMhz: config?.processorMhz,
                    card,
                });
            });

            // MSXML's DOMDocument, which a setup engine reads its configuration
            // with and a WiX bootstrapper its manifest.
            /**
             * `use` on a file of the volume read into the process, as Windows
             * reads a file an API parses (`vfs.js` withFile).
             *
             * @template T
             * @param {string} path @param {(bytes: Uint8Array) => T} use
             */
            const withVolumeFile = (path, use)=>withFile(volume, { heap, guest }, path, use);
            registerMsxmlClasses({
                registry: com, vtables: comVtables, heap, guest,
                withFile: withVolumeFile, setLastError: setError,
                divergence: config?.divergence,
            });

            /** What the imaging component reads and calls: COM, memory, files, GDI. */
            /** @param {typeof import('./windowscodecs/functions.js').gdiPixels} gdiPixels */
            const windowscodecsHost = gdiPixels=>{
                /** @type {import('./windowscodecs/kit.js').CodecsHost} */
                const codecsHost = {
                    registry: com, vtables: comVtables, heap, guest,
                    objectAt: pointer=>bridge.interfaceObject(pointer),
                    callGuest: call=>bridge.callGuest(call),
                    currentThread: callerThread,
                    files: volume,
                    fileOf: handle=>{
                        try
                        {
                            return handles.resolve(handle, 'file') ?? null;
                        }
                        catch {
                            return null;
                        }
                    },
                    // FILE_MAP_WRITE | FILE_MAP_READ: the bitmap's lock writes into it.
                    mapSection: (section, offset, bytes)=>libraries['KERNEL32.dll'].MapViewOfFile
                        .handler([section, 0x2 | 0x4, 0, offset, bytes]),
                    unmapSection: address=>libraries['KERNEL32.dll'].UnmapViewOfFile
                        .handler([address]),
                    divergence: config?.divergence,
                };
                return { ...codecsHost, ...gdiPixels(codecsHost, {
                    gdi32: name=>libraries['GDI32.dll']?.[name],
                    user32: name=>libraries['USER32.dll']?.[name] }) };
            };

            // DxDiag's provider, which an installer asks which DirectX this is
            // and a configuration tool how much video memory there is.
            lazyLibraries.serve('dxdiagn.dll', ({ registerDxDiagClasses })=>{
                registerDxDiagClasses({
                    registry: com, vtables: comVtables, heap, guest,
                    windows, directx, screen: config?.screen, physicalMemory,
                    card,
                    divergence: config?.divergence,
                });
            });

            // The audio endpoints a program walks to find the device it plays to.
            // A path as the object manager names it: the drive's device, as
            // QueryDosDevice answers it, and the rest; null where it has no drive.
            const nativePathOf = (/** @type {string} */ path)=>{
                const parts = /^([A-Za-z]):(\\.*)$/.exec(path);
                const kernel32 = /** @type {any} */ (libraries['KERNEL32.dll']);
                const scratch = parts && kernel32.QueryDosDeviceA
                    ? allocator.allocate(0x110) : 0;
                if (!parts || scratch === 0)
                {
                    return null;
                }
                try
                {
                    guest.writeAnsi(scratch, `${parts[1]}:`);
                    return kernel32.QueryDosDeviceA.handler([scratch, scratch + 0x10,
                        0x100]) === 0 ? null : guest.cstr(scratch + 0x10, 0x100)
                        + parts[2];
                }
                finally
                {
                    allocator.free(scratch);
                }
            };

            lazyLibraries.serve('MMDevAPI.dll', ({ registerMmDevApiClasses })=>{
                mmDevApi = registerMmDevApiClasses({
                    registry: com, vtables: comVtables, heap, guest,
                    divergence: config?.divergence,
                    // A stream plays into the mixer waveOut writes to, against the
                    // guest's clock where nothing listens, and an event-driven one is
                    // woken by the multimedia timers.
                    now: ()=>kernel.clock.virtualTime(), output: config?.output,
                    openOutput: config?.openOutput, timers: mmTimers,
                    // A session is named after the program, as the object manager names it.
                    program: ()=>nativePathOf(modules.imagePath()) ?? modules.imagePath(),
                    processId: ()=>processId,
                    // An endpoint activated as DirectSound or DirectShow's renderer is
                    // made through CoCreateInstance, loading its library, and
                    // initialized through its own vtable.
                    createInstance: (clsid, iid,
                        out)=>lent(/** @type {Uint8Array} */ (parseGuid(clsid)),
                        at=>arrived('ole32.dll', ole32=>
                            ole32.CoCreateInstance.handler([at, 0, 1, iid, out]))),
                    callMethod: (object, slot, args)=>{
                        /** @param {number} at */
                        const pointerAt = at=>memory.readU32(at) + (pointerSize === 8
                            ? memory.readU32(at + 4) * 2 ** 32 : 0);
                        const entry = pointerAt(pointerAt(object) + slot * pointerSize);
                        return bridge.callGuest({ entry, args: [object, ...args],
                            thread: bridge.callerThread() });
                    },
                });
            });

            // DirectPlay's session and lobby objects, which a program makes
            // through COM as often as through dplayx's exports.
            /** @type {import('./dplayx/session.js').SessionHost} */
            const dplayHost = {
                guest,
                allocate: bytes=>heap.allocate(bytes),
                callGuest: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                ...callers,
            };

            // Internet Explorer's WebBrowser control, which WPF's and Windows
            // Forms' WebBrowser embed (ieframe/): made, sited, activated and
            // navigated, with no HTML engine to draw the page.
            /** The controls made, once a program asked for one. @type {any} */
            let ieframe = null;
            /** @param {typeof import('./ieframe/functions.js').createIeframe} create */
            const madeIeframe = create=>(ieframe = create({
                registry: com, vtables: comVtables, heap, guest,
                callGuest: call=>bridge.callGuest(call),
                callerThread,
                system: (library, name, args, thread)=>{
                    const named = reached('USER32.dll', 'OLEAUT32.dll');
                    const entry = named(library)?.[name];
                    if (!entry)
                    {
                        return null;
                    }
                    return thread ? bridge.answering(thread, ()=>entry.handler(args))
                        : entry.handler(args);
                },
                divergence: config?.divergence,
            }));

            // Media Foundation: its objects, and its reader's class factory,
            // which a program reaches through COM as well as through exports.
            /** @param {ReturnType<typeof asCaller>} as @param {string} name
             * @param {number[]} args @returns {Promise<number>} */
            const kernel32Call = async(as, name, args)=>
                (await as(()=>libraries['KERNEL32.dll'][name].handler(args))) >>> 0;
            /** @returns {import('./mfplat/bytestream.js').FileCalls} */
            const mfFiles = ()=>({
                open: async(path, access, share, disposition, flags)=>{
                    const as = asCaller(bridge);
                    const name = heap.allocate((path.length + 1) * 2);
                    guest.writeWide(name, path);
                    try
                    {
                        const handle = await kernel32Call(as, 'CreateFileW',
                            [name, access, share, 0, disposition, flags | 0x80, 0]);
                        return handle === 0xffffffff
                            ? { error: await kernel32Call(as, 'GetLastError', []) } : { handle };
                    }
                    finally
                    {
                        heap.free(name);
                    }
                },
                transfer: async(handle, position, buffer, length, write)=>{
                    const as = asCaller(bridge);
                    const done = heap.allocate(4);
                    try
                    {
                        await kernel32Call(as, 'SetFilePointerEx', [handle,
                            Number(position & 0xffffffffn), Number(position >> 32n), 0, 0]);
                        const ok = await kernel32Call(as, write ? 'WriteFile' : 'ReadFile',
                            [handle, buffer, length, done, 0]);
                        return ok ? { done: memory.readU32(done) }
                            : { error: await kernel32Call(as, 'GetLastError', []) };
                    }
                    finally
                    {
                        heap.free(done);
                    }
                },
                size: async handle=>{
                    const as = asCaller(bridge);
                    const out = heap.allocate(8);
                    try
                    {
                        await kernel32Call(as, 'GetFileSizeEx', [handle, out]);
                        return BigInt(memory.readU32(out)) | BigInt(memory.readU32(out + 4)) << 32n;
                    }
                    finally
                    {
                        heap.free(out);
                    }
                },
                setSize: async(handle, size)=>{
                    const as = asCaller(bridge);
                    await kernel32Call(as, 'SetFilePointerEx', [handle, Number(size & 0xffffffffn),
                        Number(size >> 32n), 0, 0]);
                    return (await kernel32Call(as, 'SetEndOfFile', [handle])) !== 0;
                },
                flush: async handle=>(await kernel32Call(asCaller(bridge),
                    'FlushFileBuffers', [handle])) !== 0,
                modified: async handle=>{
                    const as = asCaller(bridge);
                    const out = heap.allocate(8);
                    try
                    {
                        guest.fill(out, 0, 8);
                        await kernel32Call(as, 'GetFileTime', [handle, 0, 0, out]);
                        return guest.snapshot(out, 8);
                    }
                    finally
                    {
                        heap.free(out);
                    }
                },
                close: handle=>{
                    void libraries['KERNEL32.dll'].CloseHandle.handler([handle]);
                },
            });
            /** @param {typeof import('./mfplat/functions.js').createMfplatFunctions} create */
            const mediaFoundation = create=>create({
                guest, heap, vtables: comVtables, setRegisters,
                now: ()=>kernel.clock.virtualTime(),
                // A byte stream's file is kernel32's, opened and read through
                // its own calls, so it fails as CreateFile and ReadFile do.
                files: mfFiles(),
                notices: {
                    /** @param {number} entry @param {number[]} args @param {() => void} [done] */
                    deliver: (entry, args, done)=>mfNotices.deliver(entry, args, done),
                },
                tempPath: async()=>{
                    const buffer = heap.allocate(520);
                    try
                    {
                        const length = await kernel32Call(asCaller(bridge),
                            'GetTempPathW', [260, buffer]);
                        return guest.wstr(buffer, (length >>> 0) * 2);
                    }
                    finally
                    {
                        heap.free(buffer);
                    }
                },
                objectAt: pointer=>bridge.interfaceObject(pointer),
                callGuest: call=>bridge.callGuest(call),
                ...callers,
                divergence: config?.divergence,
                // An event's value is any PROPVARIANT: ole32's to copy and clear.
                propVariant: {
                    copy: (dest, src)=>libraries['ole32.dll'].PropVariantCopy.handler([dest, src]),
                    clear: at=>libraries['ole32.dll'].PropVariantClear.handler([at]),
                },
            });
            /** @param {typeof import('./mfreadwrite/functions.js').createMfReadWriteFunctions} create */
            const mfReadWrite = create=>create({
                guest, divergence: config?.divergence,
                // By the program's own rules for a path: its directory, its drive.
                exists: async path=>{
                    const name = heap.allocate((path.length + 1) * 2);
                    guest.writeWide(name, path);
                    try
                    {
                        return (await libraries['KERNEL32.dll'].GetFileAttributesW.handler([name])
                            >>> 0) !== 0xffffffff;
                    }
                    finally
                    {
                        heap.free(name);
                    }
                },
            });

            // JScript and VBScript, the Active Scripting engines a host -- an
            // installer's script, a page, a configuration tool -- asks COM for,
            // both on one host of the scripting interfaces.
            /** @type {Parameters<typeof import('./jscript/active-script.js').registerJScriptClass>[0]} */
            const scriptHost = {
                registry: com,
                publish: (object, iid)=>bridge.publishInterface(object, iid),
                com: {
                    call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                    ...callers,
                    guest,
                    /** @param {number} bytes */
                    allocate: bytes=>heap.allocate(bytes),
                    /** @param {number} address */
                    free: address=>heap.free(address),
                    /** @param {string} name @param {number[]} args */
                    oleaut32: (name, args)=>libraries['OLEAUT32.dll'][name].handler(args),
                },
                /**
                 * @param {string} library @param {string} name @param {number[]} args
                 * @param {unknown} [thread]
                 */
                system: (library, name, args, thread)=>{
                    const entry = reached('ole32.dll')(library)?.[name];
                    if (!entry)
                    {
                        return null;
                    }
                    return thread ? bridge.answering(thread, ()=>entry.handler(args))
                        : entry.handler(args);
                },
                threadId: ()=>callerThread().id >>> 0,
                now: ()=>kernel.clock.wallClock(),
                divergence: config?.divergence,
            };
            lazyLibraries.serve('jscript.dll', ({ registerJScriptClass })=>
                registerJScriptClass(scriptHost));
            lazyLibraries.serve('vbscript.dll', ({ registerVBScriptClass })=>
                registerVBScriptClass(scriptHost));

            /** A file's whole path, its environment variables expanded; null for none. */
            const imageAt = (/** @type {string} */ path)=>{
                const whole = filesystem.resolve(/** @type {any} */ (libraries['KERNEL32.dll'])
                    ?.[EXPAND_ENVIRONMENT]?.(path) ?? path).path;
                const entry = volume.stat(whole);
                return entry && !entry.isDirectory ? whole : null;
            };
            // What a setup tells Windows of the game it installed: the firewall's
            // manager and the Games Explorer.
            lazyLibraries.serve('hnetcfg.dll', ({ registerFirewallClasses })=>
                registerFirewallClasses({ ...scriptHost, hive, imageAt }));
            lazyLibraries.serve('gameux.dll', ({ registerGameExplorerClass })=>
                registerGameExplorerClass({ registry: com, guest, hive, imageAt,
                    divergence: config?.divergence }));

            // The shell's folders, as a script or a setup asks Shell.Application for them.
            lazyLibraries.serve('shell32 automation', ({ registerShellAutomation })=>
                registerShellAutomation({ ...scriptHost,
                    volume: Object.assign(Object.create(volume),
                        { drives: ()=>filesystem.drives() }),
                    folderOf: csidl=>folders[/** @type {keyof typeof folders} */ (
                        folderByCsidl(csidl)?.name)] ?? null,
                    execute: (args, thread)=>bridge.answering(thread, ()=>
                        libraries['SHELL32.dll'].ShellExecuteW.handler(args)) }));

            // One way of starting a program, behind three spellings of asking for
            // one: kernel32's CreateProcess and WinExec, and the shell's launch. A
            // program a self-extractor starts through ShellExecute has to be the one
            // it named, which needs the image found the same way in both.
            const spawner = createSpawner({
                kernel,
                debugObject: ()=>/** @type {any} */ (debuggerSide).connect(),
                /** @param {string} path */
                stat: path=>volume.stat(path),
                // A child is recorded with a full path, because everything that
                // reads a location off its image -- the directory it starts in,
                // first of all -- reads it against the child, not against us.
                /** @param {string} path */
                resolve: path=>filesystem.resolve(path).path,
                imagePath: ()=>modules.imagePath(),
                // Where the record of a replacement request goes. It has to leave
                // this process, because honouring one erases every log and ring the
                // run that asked for it produced.
                /** @param {any} request */
                spawned: request=>{
                    // A child of a process in a job is in the job too.
                    jobEvents?.started(request);
                    spawned(request);
                },
                currentDirectory: ()=>filesystem.currentDirectory(),
            });

            /** @param {number} bytes @param {number} [flags] */
            const processHeapAllocate = (bytes, flags = 0)=>
                /** @type {any} */ (libraries['KERNEL32.dll'])[PROCESS_ALLOCATE](bytes, flags);

            // The thread pool: timer queues, registered waits, work items and
            // the thread pool API, on threads of its own; ntdll's pool calls
            // are its, answered as statuses (`native`).
            const threadPool = createThreadPool({
                guest,
                kernel,
                // A timer's due time and a wait's time-out are read
                // from the caller's FILETIME, against the wall clock.
                register: (name, fn)=>bridge.register(name, fn),
                /** @param {number} bytes */
                allocate: bytes=>heap.allocate(bytes),
                /** @param {number} bytes */
                allocateCode: bytes=>heap.allocateCode(bytes),
                /** @param {number} address */
                free: address=>heap.free(address),
                // The objects a program is handed, where Windows makes them.
                processHeap: {
                    /** @param {number} bytes */
                    allocate: bytes=>processHeapAllocate(bytes, HEAP_ZERO_MEMORY),
                    /** @param {number} address */
                    free: address=>{
                        const kernel32 = libraries['KERNEL32.dll'];
                        kernel32.HeapFree.handler([kernel32.GetProcessHeap.handler([]), 0,
                            wholeAddress(address)]);
                    },
                },
                threadBlock: threadMade,
                park: (/** @type {any} */ thread)=>bridge.park(thread),
                setLastError: setError,
                waitFor: (count, objects, milliseconds)=>libraries['KERNEL32.dll']
                    .WaitForMultipleObjectsEx.handler([count, objects, 0, milliseconds, 1]),
                divergence: config?.divergence,
                threadReturn: ()=>threadReturnAddress(),
                threadStart: ()=>threadCalls.start(),
                // What a callback asks to be done once it returns, by the
                // kernel32 call that does it, on the pool thread it ran on.
                call: (name, args)=>libraries['KERNEL32.dll'][name].handler(args),
                callGuest: call=>bridge.callGuest(call),
                // A thread pool I/O object takes its file's completions as a
                // port would.
                bindIo: (file, taker)=>ports.bindSink(file, taker),
                imageStack: ()=>{
                    // The program's own stack sizes, from its optional header:
                    // SizeOfStackReserve and SizeOfStackCommit, 4 bytes each
                    // in PE32 and 8 in PE32+ (where they fit in the low half).
                    const base = libraries['KERNEL32.dll'].GetModuleHandleW.handler([0]) >>> 0;
                    if (base === 0)
                    {
                        return null;
                    }
                    const optional = base + memory.readU32(base + 0x3c) + 24;
                    const wide = (memory.readU32(optional) & 0xffff) === 0x20b;
                    return { reserve: memory.readU32(optional + 72),
                        commit: memory.readU32(optional + (wide ? 80 : 76)) };
                },
            });

            // Routines queued to a thread and run by it when it waits alertably:
            // the waits themselves are the ordinary ones, looked up when called.
            const apcs = createApcs({
                kernel,
                ...callers,
                register: (name, fn)=>bridge.register(name, fn),
                /** @param {any} call */
                callGuest: call=>bridge.callGuest(call),
                currentThread: callerThread,
                guest,
                setLastError: setError,
                divergence: config?.divergence,
                call: name=>{
                    const entry = libraries['KERNEL32.dll']?.[name]
                        ?? libraries['USER32.dll']?.[name];
                    return /** @type {(args: number[]) => any} */ (entry.handler);
                },
            });

            /**
             * Where a thread whose call has suspended left its stack: the
             * guarded callers' frames go below it.
             *
             * @param {any} thread
             */
            const restingStack = thread=>{
                const at = Math.min(thread?.callbackFrames?.last()?.frameBase ?? Infinity,
                    thread?.hostCalls?.last()?.restingStack ?? Infinity);
                return at === Infinity ? cpuRegisters.stack() : wholeAddress(at);
            };

            // A routine called inside a frame of the host's own, which takes what it raises:
            // a method a COM stub runs for another process is answered to the caller as
            // RPC_E_SERVERFAULT rather than ending the server.
            const callGuarded = seh64?.guarded ?? createGuardedCaller({
                register: (name, fn)=>bridge.register(name, fn),
                callGuest: call=>bridge.callGuest(call),
                continueAt: (registers, options)=>bridge.continueAt(registers, options),
                unwind: (frame, address, options)=>seh.unwind(frame, address, options),
                readU32: address=>memory.readU32(address),
                writeU32: (address, value)=>memory.writeU32(address, value),
                stackPointer: restingStack,
                teb: thread=>(thread?.tebAddress ?? callerThread()?.tebAddress ?? 0) >>> 0,
            });

            // Every DllMain and TLS callback this layer or the loader calls with
            // DLL_PROCESS_DETACH goes through it, so an exception out of one ends it rather
            // than reaching the program's handlers.
            const callEntryPoint = createEntryPointCaller({ call: callGuarded,
                divergence: detail=>config?.divergence?.('DllMain', detail) });

            /** Set once the process has begun to end, so that it ends only once. */
            let ending = false;
            /**
             * Set once the process has begun to end - NtTerminateProcess with no
             * handle, or ExitProcess - after which no thread is made in it
             * (CreateThread's ERROR_ACCESS_DENIED, as Windows refuses one).
             */
            let terminating = false;
            /**
             * ExitProcess, and the C runtime's exits that end in it: every other
             * thread ends, each image still attached is told DLL_PROCESS_DETACH
             * on this thread -- the last attached first, its TLS callbacks before
             * its entry point, and lpvReserved non-NULL because the process is
             * ending -- and only then is the code recorded, which is what stops
             * the machine. With nothing to tell, nothing else would run, so the
             * code is recorded at once. An ExitProcess from inside one of those
             * calls ends it there.
             *
             * @param {number} code
             */
            const endProcess = code=>{
                const told = detachAndEnd(code);
                return told === null ? bridge.park() : told;
            };

            /**
             * The ending itself: null when there was nothing to tell and the code
             * is recorded already, else the promise of telling the libraries and
             * then recording it. Apart from endProcess so that a caller which has
             * already left the bridge -- the runtime's exit, after its atexit
             * handlers -- ends the process the same way without parking.
             *
             * @param {number} code
             * @returns {Promise<number> | null}
             */
            const detachAndEnd = code=>{
                terminating = true;
                const attached = shuttingDown();
                if (attached.length === 0)
                {
                    exitCode = code;
                    processEnded();
                    return null;
                }
                const self = callerThread();
                for (const thread of kernel.threads())
                {
                    if (thread !== self && thread.state !== kernel.ThreadState.TERMINATED)
                    {
                        kernel.exitThread(thread, code);
                    }
                }
                // The ending thread's fibre-local values are called back before
                // the images hear DLL_PROCESS_DETACH, as at a thread's end.
                const fibreLocal = self ? fiberStorage.current() : 0;
                const calledBack = fibreLocal !== 0 ? callFibreLocalBack(fibreLocal, self)
                    : Promise.resolve();
                return calledBack.then(()=>tellDetach(attached, self)).then(()=>{
                    exitCode = code;
                    processEnded();
                    return 0;
                });
            };

            /**
             * The images still attached, the last attached first, taken once:
             * from here the process is shutting down (RtlDllShutdownInProgress)
             * and a later ExitProcess tells no image again.
             *
             * @returns {{ base: number, routines: number[] }[]}
             */
            const shuttingDown = ()=>{
                const attached = ending ? [] : (modules.processDetach?.() ?? []);
                ending = true;
                return attached;
            };

            /**
             * Tells each image DLL_PROCESS_DETACH on `thread`, in turn, with
             * lpvReserved non-NULL as at a process's end.
             *
             * @param {{ base: number, routines: number[] }[]} attached @param {any} thread
             * @returns {Promise<any>}
             */
            const tellDetach = (attached, thread)=>{
                /** @type {Promise<any>} */
                let told = Promise.resolve(0);
                for (const image of attached)
                {
                    told = told.then(()=>callEntryPoint({
                        routines: image.routines, base: image.base,
                        reason: DLL_PROCESS_DETACH, reserved: 1, thread,
                    }));
                }
                return told;
            };

            /**
             * LdrShutdownProcess: what ExitProcess does before it ends the
             * process - each image still attached told DLL_PROCESS_DETACH on
             * this thread, and the process shutting down from then on - with
             * the process going on and its other threads left as they are, as
             * the native call does; an image is never told twice.
             */
            const processShutdown = {
                inProgress: ()=>ending,
                begin: ()=>tellDetach(shuttingDown(), callerThread()),
                terminate: ()=>{
                    terminating = true;
                },
            };

            /** The runtime's heap: HeapCreate's, the first time malloc needs it. */
            let crtHeapHandle = 0;
            const crtHeap = ()=>{
                if (crtHeapHandle === 0)
                {
                    crtHeapHandle = libraries['KERNEL32.dll'].HeapCreate.handler([0, 0, 0]);
                }
                return crtHeapHandle;
            };

            /** The library names this layer's table answers, lower-cased. */
            /** @type {Set<string> | null} */
            let answered = null;
            const answeredNames = ()=>{
                answered ??= new Set(Object.keys(libraries).map(name=>name.toLowerCase()));
                return answered;
            };

            // Fibre-local storage: each fiber's values, called back as a
            // fiber or a thread ends (`kernel32/fls.js`).
            const fiberStorage = createFiberLocalStorage({
                guest,
                pointerSize,
                teb: ()=>callerThread()?.tebAddress ?? 0,
                allocate: bytes=>{
                    const at = heap.allocate(bytes);
                    if (at !== 0)
                    {
                        guest.fill(at, 0, bytes);
                    }
                    return at;
                },
                free: address=>heap.free(address),
                ...callers,
                call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                setLastError: setError,
                allocateCode: bytes=>heap.allocateCode(bytes),
            });

            // Activation contexts: built from manifests on the volume and in
            // the modules, answered from guest memory (`actctx.js`).
            const activation = createActivationContexts({
                guest,
                ...callers,
                pointerSize,
                setLastError: setError,
                allocate: bytes=>heap.allocate(bytes),
                allocateCode: bytes=>heap.allocateCode(bytes),
                free: address=>heap.free(address),
                teb: ()=>callerThread()?.tebAddress ?? 0,
                architecture: pointerSize === 8 ? 'amd64' : 'x86',
                withFile: withVolumeFile,
                stat: path=>volume.stat(path),
                list: (path, pattern)=>volume.list(path, pattern),
                // A source resolved as the file calls resolve it: against the
                // current directory, with `.` and `..` gone.
                fullPath: path=>filesystem.resolve(path).path || path,
                imagePath: ()=>modules.imagePath(),
                moduleResource: (base, type, id)=>{
                    const entry = modules.findResource?.(base, type, id) ?? null;
                    // The activation context parses the XML before its first await.
                    return entry ? checkedSpan(guest,
                        (modules.moduleBase?.(base) ?? base) + entry.rva, entry.size) : null;
                },
                moduleAt: address=>modules.containing?.(address)?.base ?? null,
                modulePath,
                // The process's own word where there is one: a runtime the bottle
                // carries has a table here and none in the process.
                answers: name=>modules.systemLibrary?.(name)
                    ?? answeredNames().has(name.toLowerCase()),
                encodeAnsi,
                decodeAnsi,
                divergence: config?.divergence,
            });

            /**
             * A kernel32 call made from the host as a thread's own (`answering`).
             *
             * @param {unknown} thread @param {string} name @param {number[]} args
             */
            const callAs = async(thread, name, args)=>(await bridge.answering(thread,
                ()=>libraries['KERNEL32.dll'][name].handler(args))) >>> 0;

            /**
             * A program started by CreateProcessW on a thread's behalf, as
             * Windows Installer starts a custom action's: `settle` waits for
             * it and answers its exit code, `leave` lets it run on; either
             * gives the handles back. Null when it could not start.
             *
             * @param {string} commandLine @param {string | null} directory
             * @param {unknown} thread
             */
            const startProgram = async(commandLine, directory, thread)=>{
                /** @param {string} name @param {number[]} args */
                const call = (name, args)=>callAs(thread, name, args);
                /** @param {string} text */
                const wideCopy = text=>{
                    const at = heap.allocate((text.length + 1) * 2);
                    guest.writeWide(at, text);
                    return at;
                };
                const line = wideCopy(commandLine);
                const folder = directory ? wideCopy(directory) : 0;
                const S = startupInfoLayout.at(pointerSize);
                const P = processInformationLayout.at(pointerSize);
                const startup = heap.allocate(S.SIZE + P.SIZE);
                guest.fill(startup, 0, S.SIZE + P.SIZE);
                guest.set32(startup + S.CB, S.SIZE);
                const information = startup + S.SIZE;
                try
                {
                    if (!await call('CreateProcessW', [0, line, 0, 0, 0, 0, 0, folder,
                        startup, information]))
                    {
                        return null;
                    }
                    const process = memory.readU32(information + P.PROCESS);
                    const mainThread = memory.readU32(information + P.THREAD);
                    const close = async()=>{
                        await call('CloseHandle', [process]);
                        await call('CloseHandle', [mainThread]);
                    };
                    return {
                        settle: async()=>{
                            const slot = heap.allocate(4);
                            try
                            {
                                // Its exit event waited on by the host: the thread
                                // waits already for this handler, and a host call
                                // that has awaited cannot park it a second time.
                                const ended = kernel.whenSignalled(
                                    kernel.handles.resolve(process, 'process').exited);
                                if (ended === null)
                                {
                                    throw new Error('a custom action\'s program has no exit'
                                        + ' event of this process\'s');
                                }
                                await ended;
                                await call('GetExitCodeProcess', [process, slot]);
                                return memory.readU32(slot);
                            }
                            finally
                            {
                                heap.free(slot);
                                await close();
                            }
                        },
                        leave: async()=>{
                            await close();
                            return 0;
                        },
                    };
                }
                finally
                {
                    heap.free(startup);
                    heap.free(line);
                    if (folder)
                    {
                        heap.free(folder);
                    }
                }
            };

            /**
             * comctl32, made of its code when that is here (`comctl32/library.js`): its image
             * lists, the two libraries a program can be given and its classes' procedures.
             *
             * @type {{ imageLists: any, system: Record<string, any>,
             *     assembly: Record<string, any>, procedures: Record<string, any> } | null}
             */
            let commonControls = null;
            /** What user32 lends comctl32's controls, once it is made. @type {any} */
            let controlKit = null;
            /** @param {import('./library-code.js').CodeOf<'COMCTL32.dll'>} code */
            const makeCommonControls = ({ commonControlsFaces, createCommonControls,
                createImageLists })=>{
                // comctl32's image lists, drawn with gdi32's own calls: its exports,
                // and what its tab control draws from.
                const imageLists = createImageLists({
                    guest, divergence: config?.divergence,
                    // A list is the IImageList its handle points at.
                    vtables: comVtables,
                    gdi32: name=>libraries['GDI32.dll']?.[name],
                    user32: name=>libraries['USER32.dll']?.[name],
                    bitmapSize: bitmap=>gdi.bitmapSize(bitmap),
                    // A list's image is a DIB section at its depth, described to
                    // gdi32 in guest memory.
                    allocate: bytes=>heap.allocate(bytes),
                    release: address=>heap.free(address),
                    // comctl32's own module, whose standard strips a list loads.
                    ownInstance: ()=>/** @type {any} */ (modules.find('comctl32.dll'))?.base ?? 0,
                });
                // The common controls, one implementation and the two libraries it is:
                // system32's 5.82 and Common Controls 6 (`commonControlsFaces`).
                const made = commonControlsFaces({
                    guest, divergence: config?.divergence, imageLists,
                    // What _TrackMouseEvent is documented to call where the
                    // system has it; looked up when called, as user32 is built
                    // beside it.
                    trackMouseEvent: request=>
                        libraries['USER32.dll'].TrackMouseEvent.handler([request]),
                    // A property sheet is a dialog made with user32's own calls,
                    // as a program would make one, around a dialog procedure the
                    // bridge gives an address.
                    user32: name=>libraries['USER32.dll'][name],
                    // CreateMappedBitmap reads and writes a bitmap's bits
                    // through gdi32's own calls, looked up when called.
                    gdi32: name=>libraries['GDI32.dll']?.[name],
                    // The arrays and the allocator take their memory through
                    // kernel32's heaps, looked up when called.
                    kernel32: name=>libraries['KERNEL32.dll']?.[name]?.handler,
                    allocate: bytes=>heap.allocate(bytes),
                    release: address=>heap.free(address),
                    call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                    ...callers,
                    procedure: (name, handler)=>bridge.register(`<${name}>`,
                        { argBytes: 16, handler }),
                    findResource: (instance, type, name)=>
                        modules.findResource?.(instance, type, name) ?? null,
                    moduleBase: instance=>modules.moduleBase?.(instance) ?? 0,
                    loadString: (instance, id)=>modules.loadString?.(instance, id) ?? null,
                    // A modal sheet's own loop, which user32 lends it.
                    modal: (hwnd, options)=>windowService.modalLoop(hwnd, options),
                });
                // It registers a class of its own on user32's asking from Vista on;
                // XP's library has no such entry.
                if (windows.major < 6)
                {
                    delete made.system.RegisterClassNameW;
                    delete made.assembly.RegisterClassNameW;
                }
                void libraries['USER32.dll'];
                const { controlHost, toolkit } = controlKit;
                const controls = createCommonControls(controlHost, toolkit, imageLists, {
                    loadBitmap: (instance, id)=>libraries['USER32.dll']
                        ?.LoadBitmapA?.handler([instance, id]) ?? 0,
                    // A tooltip's text may be a string resource of
                    // the instance its tool names.
                    loadString: (instance, id)=>modules.loadString?.(instance, id)
                            ?? null,
                    setBkMode: (hdc, mode)=>libraries['GDI32.dll']?.SetBkMode
                        ?.handler([hdc, mode]) ?? 0,
                    // A month calendar's today is GetLocalTime's
                    // clock, its names and first day the user's
                    // locale's, as GetLocaleInfoW answers them.
                    localTime: ()=>kernel.clock.wallClock(),
                    localeText: type=>{
                        const length = 128;
                        const at = heap.allocate(length * 2);
                        try
                        {
                            const written = libraries['KERNEL32.dll']?.GetLocaleInfoW
                                ?.handler([LOCALE_USER_DEFAULT, type, at, length]) ?? 0;
                            return written > 1
                                ? guest.text(at, true, (written - 1) * 2, true) : null;
                        }
                        finally
                        {
                            heap.free(at);
                        }
                    },
                    // A control that subclasses another window -- an
                    // up-down control its buddy -- does it with
                    // comctl32's own SetWindowSubclass.
                    subclassing: {
                        procedure: (name, handler)=>bridge.register(`<${name}>`,
                            { argBytes: 24, handler }),
                        call: (name, args)=>libraries['COMCTL32.dll']?.[name]
                            ?.handler(args) ?? 0,
                        ...callers,
                    },
                });
                return { imageLists, ...made, procedures: Object.fromEntries(
                    controls.map(({ name, procedure })=>[name, procedure])) };
            };
            // The debugger's side of debugging a child: the events a child
            // started with DEBUG_PROCESS reports, each stopping its thread until
            // continued (`debug-events.js`).
            debuggerSide = createDebuggerFunctions({
                guest,
                kernel,
                setLastError: setError,
                setLastErrorFor: setErrorOn,
                currentThread: callerThread,
                park: (/** @type {any} */ thread)=>bridge.park(thread),
                divergence: config?.divergence,
                windows,
                processId,
                askChild,
                debugged: ()=>debuggerNow() !== null,
                breakIn,
                terminateChild: (/** @type {any} */ child, /** @type {number} */ code)=>
                    config?.terminate?.(child, code) === true,
                // DbgSsReserved[1] of the calling thread's block.
                threadDebugObject: {
                    get: ()=>{
                        const block = callerThread()?.tebAddress ?? 0;
                        return block === 0 ? 0 : guest.u32(block + blocks.teb.DEBUG_OBJECT);
                    },
                    set: (/** @type {number} */ handle)=>{
                        const block = callerThread()?.tebAddress ?? 0;
                        if (block !== 0)
                        {
                            guest.setPtr(block + blocks.teb.DEBUG_OBJECT, handle);
                        }
                    },
                },
            });
            endTasks.push(()=>debuggerSide?.debuggerEnded());
            // The libraries this build implements, standing in the system
            // folder for a setup that looks before it loads -- kernel32's
            // file calls and setupapi's alike. Every layer's, not only this
            // one's: DDRAW.dll stands there as much as KERNEL32.dll does, and
            // VERSION already answers for both.
            /** @type {import('./d3dx9/functions.js').D3dxHost
             *     & import('./d3dx10/functions.js').D3dx10Host} */
            const d3dxHost = { guest,
                divergence: config?.divergence, vtables: comVtables, heap,
                shaderCompiled: config?.shaderCompiled,
                // Compiles done, for every process of this run and the next to answer again.
                compiles: compileSpace(/** @type {any} */ (host.requireApi('cache'))),
                // Images decoded, read in place at the next create of the same file.
                images: host.requireApi('cache').space('d3dx-images'),
                // The font engine GDI draws with, for D3DX's font.
                fontMetrics: (/** @type {any} */ font)=>
                    config?.graphics?.fontMetrics?.(font) ?? null,
                glyph: (/** @type {number} */ code, /** @type {any} */ font,
                    /** @type {(glyph: any, arg: any) => any} */ read,
                    /** @type {any} */ arg)=>
                    config?.graphics?.glyph?.(code, font, read, arg) ?? null,
                gdi: (name, args)=>libraries['GDI32.dll'][name].handler(args) >>> 0,
                ...floatResults ? { fpu: floatResults } : {},
                callGuest: call=>bridge.callGuest(call),
                drive: steps=>bridge.drive(steps),
                currentThread: callerThread,
                serviceThread,
                // The FromFile and FromResource functions read the same
                // volume and modules the program does; SaveToFile writes it.
                withHeldFile: (path, use)=>withHeldFile(volume, { heap, guest }, path,
                    use),
                readIntoHeap: path=>readIntoHeap(volume, { heap, guest }, path),
                withFile: withVolumeFile,
                writeFile: (path, bytes)=>saveFile(volume, path, bytes) === true,
                resource: (module, name, type)=>{
                    const entry = modules.findResource?.(module, type, name) ?? null;
                    const base = modules.moduleBase?.(module) ?? 0;
                    return entry ? { address: base + entry.rva, size: entry.size } : null;
                },
            };
            /** @type {Map<string, Promise<number>>} */
            const routines = new Map();
            /**
             * D3DX 10's compiles go to D3DCompile and its effects to Direct3D 10, as the library's
             * own go to d3dcompiler_43 and d3d10: each found the way a program finds it, once, on
             * the thread that first asks.
             *
             * @param {string} library @param {string} name @param {any} thread
             */
            const libraryRoutine = (library, name, thread)=>{
                const key = `${library}!${name}`;
                const known = routines.get(key) ?? findRoutine(library, name, thread);
                routines.set(key, known);
                return known;
            };
            /** @param {string} library @param {string} name @param {any} thread */
            const findRoutine = async(library, name, thread)=>{
                const kernel32 = libraries['KERNEL32.dll'];
                const as = (/** @type {() => any} */ step)=>(thread
                    ? bridge.answering(thread, step) : step());
                const text = heap.allocate(library.length + name.length + 2);
                const wanted = text + library.length + 1;
                guest.writeAnsi(text, library);
                guest.writeAnsi(wanted, name);
                try
                {
                    const module = (await as(()=>kernel32.LoadLibraryA.handler([text]))) >>> 0;
                    return module === 0 ? 0
                        : (await as(
                            ()=>kernel32.GetProcAddress.handler([module, wanted]))) >>> 0;
                }
                finally
                {
                    heap.free(text);
                }
            };
            /** D3DX 9's functions by the version whose objects they make. @type {Map<number, any>} */
            const d3dx9Tables = new Map();
            /** @param {any} code @param {number} [version] */
            const d3dx9Of = (code, version = 43)=>{
                const since = code.d3dxObjectsSince(version);
                const made = d3dx9Tables.get(since)
                    ?? code.createD3dxFunctions(d3dxHost, { version: since });
                d3dx9Tables.set(since, made);
                return made;
            };
            /** @type {Record<string, (code: any) => Record<string, any>>} */
            const d3dxMakers = Object.fromEntries([
                ...D3DX9_VERSIONS.map(version=>[`d3dx9_${version}.dll`, (/** @type {any} */ code)=>
                    ({ ...d3dx9Of(code, version), ...code.d3dxVersionFunctions(version) })]),
                ...D3DX10_VERSIONS.map(version=>[`d3dx10_${version}.dll`, (/** @type {any} */ code)=>
                    ({ ...Object.fromEntries(Object.entries(d3dx9Of(code))
                        .filter(([name])=>D3DX10_SHARED.test(name))),
                    ...code.createD3dx10Functions({ ...d3dxHost, routine: libraryRoutine },
                        version) })]),
                ...D3DX11_VERSIONS.map(version=>[`d3dx11_${version}.dll`, (/** @type {any} */ code)=>
                    code.createD3dx11Functions({ ...d3dxHost, routine: libraryRoutine }, version)]),
            ]);
            defineAll({
                'KERNEL32.dll': ()=>({
                    ...createConsoleFunctions({
                        ...callers,
                        write: (handle, text)=>sink(handle, text),
                        exit: code=>{
                            exitCode = code;
                            processEnded();
                        },
                        park: ()=>bridge.park(),
                        end: code=>endProcess(code),
                        // MB_OK | MB_SYSTEMMODAL, the box a hard error raises.
                        messageBox: text=>libraries['USER32.dll']?.MessageBoxA
                            ?.handler([0, text, 0, 0x1000]) ?? 0,
                        standardHandles: config?.standardHandles,
                    }),
                    ...createThreadingFunctions({
                        guest,
                        pointerSize,
                        kernel,
                        processes: runProcesses,
                        pipes,
                        // A thread made in a child, and one waited on there.
                        askChild,
                        setLastErrorFor: setErrorOn,
                        setLastError: setError,
                        namedObjects,
                        processors,
                        queuedWord: address=>apcs.mirror(address),
                        close: handle=>closeHandle(handle),
                        currentThread: callerThread,
                        park: (/** @type {any} */ thread)=>bridge.park(thread),
                        // Where a start routine returns to. Registered once, the
                        // first time a thread is made, because registering it costs
                        // a stub and a build that never makes a thread needs none.
                        threadReturn: ()=>threadReturnAddress(),
                        threadStart: ()=>threadCalls.start(),
                        terminating: ()=>terminating,
                        endThread,
                        processId,
                        parentProcessId: config?.parentProcessId,
                        imagePath: ()=>modules.imagePath(),
                        modules: ()=>modules.list?.() ?? [],
                        divergence: config?.divergence,
                        handleWords: config?.handleWords,
                        handleTable,
                        refusals,
                        threadBlock: threadMade,
                        /** @param {number} handle */
                        handleType: handle=>kernel.handles.typeOf(handle),
                        // Another process's table, for a handle duplicated
                        // into it or out of it.
                        /** @param {number} id */
                        processTable: id=>system?.processTables?.get(id) ?? null,
                        /** @param {any} node */
                        retainNode: node=>volume.retain(node),
                        queueApc: (thread, routine, args)=>apcs.queue(thread, routine, args),
                        /** @param {number} bytes */
                        allocate: bytes=>heap.allocate(bytes),
                        /** @param {number} bytes */
                        allocateCode: bytes=>heap.allocateCode(bytes),
                        // A sync object created with a SECURITY_ATTRIBUTES keeps
                        // that descriptor as its security (advapi32's store),
                        // so GetKernelObjectSecurity hands back a label set on it.
                        /** @param {object} object @param {number} sd */
                        recordObjectSecurity: (object, sd)=>/** @type {any} */ (
                            libraries['ADVAPI32.dll'])?.[RECORD_OBJECT_SECURITY]?.(object, sd),
                    }),
                    ...createFiberFunctions({
                        guest,
                        register: name=>(pointerSize === 8 ? cpuRegisters.read64(name)
                            : cpuRegisters.read(name)),
                        setRegister: (name, value)=>(pointerSize === 8
                            ? cpuRegisters.write64(name, value) : cpuRegisters.write(name, value)),
                        readXmm: cpuRegisters.readXmm,
                        writeXmm: cpuRegisters.writeXmm,
                        currentThread: callerThread,
                        teb: ()=>callerThread()?.tebAddress ?? 0,
                        allocate: bytes=>heap.allocate(bytes),
                        free: address=>heap.free(address),
                        allocateStack: asked=>kernel.allocateStack(asked) ?? null,
                        nameStack: (low, high)=>kernel.nameStack(low, high),
                        releaseStack: stack=>kernel.releaseStack(stack),
                        threadReturn: ()=>threadReturnAddress(),
                        exitThread: code=>libraries['KERNEL32.dll'].ExitThread.handler([code]),
                        setLastError: setError,
                        storage: fiberStorage,
                    }),
                    ...fiberStorage.table,
                    ...apcs.table,
                    ...threadPool.table,
                    ...createDebugFunctions({
                        guest,
                        say: text=>trace(text),
                        beingDebugged: ()=>{
                            const { teb, peb } = blockLayouts(pointerSize);
                            const block = callerThread()?.tebAddress ?? 0;
                            if (!block)
                            {
                                return false;
                            }
                            const at = guest.ptr(block + teb.PEB);
                            return at !== 0 && guest.u8(at + peb.BEING_DEBUGGED) !== 0;
                        },
                        // Told to its debugger too, when its parent debugs it.
                        ...config?.debugger ? { report: (/** @type {any} */ report)=>
                            /** @type {any} */ (debuggerEar).report({ ...report,
                                threadId: callerThread()?.id >>> 0 }),
                        debugged: ()=>debuggerNow() !== null } : {},
                    }),
                    ...debuggerSide.functions,
                    ...createHeapFunctions({
                        guest,
                        pointerSize,
                        arena, physicalMemory, pageFile, commitRoom: memory.commitRoom, allocator,
                        viewAt, back: commitBack, unback: arenaUnback, handed: heapHanded,
                        reprotected: fileReads.reprotected,
                        hint: (/** @type {'discard' | 'offer' | 'reclaim' | 'pageIn'} */ kind,
                            /** @type {number} */ from, /** @type {number} */ to)=>
                            memory.hint(kind, from, to),
                        own: (/** @type {number} */ from, /** @type {number} */ to)=>
                            memory.own(from, to),
                        guestHeap,
                        // A child's memory, reached where the child runs.
                        processTarget,
                        askChild,
                        currentThread: callerThread,
                        setLastErrorFor: setErrorOn,
                        /** @param {number} bytes */
                        allocateCode: bytes=>heap.allocateCode(bytes),
                        setLastError: setError,
                        divergence: config?.divergence,
                        /** @param {number} address */
                        regionAt: address=>memory.find(address),
                        /** @param {number} address */
                        nextRegionAfter: address=>memory.nextRegionAfter(address) ?? null,
                        mappedTop: ()=>memory.list().reduce((/** @type {number} */ top,
                            /** @type {any} */ region)=>Math.max(top, region.base + region.size), 0),
                        /** @param {number} address @param {number} length @param {boolean} open */
                        pageAccess: (address, length, open)=>
                            memory.pageAccess(address, length, open) === true,
                        readsDenied: ()=>memory.readsDenied(),
                        /** @param {number} bytes */
                        charge: bytes=>memory.charge(bytes) !== false,
                        /** @param {number} address @param {number} length */
                        watchWrites: (address, length)=>
                            memory.watchWrites(address, length) ?? null,
                        processCount: ()=>kernel.processes.count(),
                        threadCount: ()=>kernel.threadCount(),
                        assertWrite: (address, length)=>memory.assert(address, length, 'write'),
                    }),
                    ...createProcessFunctions({
                        guest,
                        threadState,
                        processors,
                        pointerSize,
                        performanceFrequency: config?.performanceFrequency,
                        timeStampMhz: config?.processorMhz,
                        processId,
                        compareExchangeU64: (address, expected, value)=>
                            memory.compareExchangeU64(address, expected, value),
                        wordsOver: (address, length)=>memory.wordsOver(address, length) ?? null,
                        currentThread: callerThread,
                        now: ()=>kernel.clock.virtualTime(),
                        systemTimeMs: ()=>kernel.clock.wallClock(),
                        timeNow: ()=>kernel.timeNow(),
                        wallNow: ()=>kernel.wallNow(),
                        // The clock a program reads without calling us: the block
                        // is refreshed wherever guest time moves, so a routine that
                        // reads it answers what a call would have answered.
                        publishClock: refresh=>kernel.clock.whenMoved(refresh),
                        moduleHandle: name=>modules.find(name)?.base ?? 0,
                        /** @param {number} address */
                        moduleContaining: address=>modules.containing?.(address)?.base ?? 0,
                        /** @param {number} base @param {boolean} pin */
                        holdModule: (base, pin)=>{
                            const held = modules.byBase(base);
                            if (held)
                            {
                                held.references = (held.references ?? 0) + 1;
                                if (pin)
                                {
                                    held.pinned = true;
                                }
                            }
                        },
                        version: reported,
                        setRegisters,
                        // The thread stops and the scheduler moves the
                        // guest's clock when nothing else can run.
                        /** @param {number} milliseconds */
                        sleep: milliseconds=>kernel.sleep(callerThread(), milliseconds),
                        park: ()=>bridge.park(),
                        // Sleep(0): the rest of the turn to another thread ready to
                        // run, one of lower priority too (decisions.md A314); false,
                        // and nothing given, when there is none. The caller sits out
                        // a millisecond of guest time, as SwitchToThread does beside
                        // lower threads: two threads handing each other turns of a
                        // few instructions would else hold the guest's clock still.
                        // Sleep's guest code reads how many threads wait to run in
                        // the word the kernel keeps (`mirrorReady`).
                        readyWord: (/** @type {number} */ address)=>kernel.mirrorReady(address),
                        yieldTurn: ()=>{
                            const self = callerThread();
                            if (!self || kernel.readyNow() === 0)
                            {
                                return false;
                            }
                            kernel.block(self, 'Sleep', {
                                deadline: kernel.timeNow() + SLEEP_ZERO_ASIDE_MS,
                                result: 0, yields: true });
                            return true;
                        },
                        // Where the running thread keeps its TLS slots: TlsSlots in
                        // its own block, where the guest reaches them through FS.
                        tlsBlock: ()=>{
                            const teb = callerThread()?.tebAddress ?? 0;
                            return teb === 0 ? 0 : teb + blocks.teb.TLS_SLOTS;
                        },
                        allThreads: ()=>kernel.threads('walk'),
                        /** @param {number} bytes */
                        allocate: bytes=>heap.allocate(bytes),
                        /** @param {number} bytes */
                        allocateCode: bytes=>heap.allocateCode(bytes),
                    }),
                    ...createSyncFunctions({
                        guest,
                        ...callers,
                        pointerSize,
                        processId,
                        debugged: ()=>debuggerNow() !== null,
                        windows,
                        kernel,
                        namedObjects,
                        float: floatStates,
                        processors,
                        // A child's first thread, reached where the child runs.
                        askChild,
                        setLastErrorFor: setErrorOn,
                        // A change notification watches a directory on the
                        // same volume every file call writes through.
                        volume,
                        compareExchangeU32: (address, expected, value)=>
                            memory.compareExchangeU32(address, expected, value),
                        currentThread: callerThread,
                        park: (/** @type {any} */ thread)=>bridge.park(thread),
                        goesOnAt: (/** @type {any} */ thread)=>bridge.goesOnAt(thread),
                        sendOn: (/** @type {any} */ thread, /** @type {any} */ where)=>
                            bridge.sendOn(thread, where),
                        critical,
                        /** @param {number} bytes */
                        allocate: bytes=>heap.allocate(bytes),
                        /** @param {number} bytes */
                        allocateCode: bytes=>heap.allocateCode(bytes),
                        advanceClock: (/** @type {number} */ ms)=>kernel.clock.advance(ms),
                        setLastError: setError,
                        registers: ()=>Object.fromEntries([...registerNames, 'eflags']
                            .map(name=>[name, cpuRegisters.read(name)])),
                        longRegisters: ()=>({ ...cpuRegisters.long(),
                            rip: Number(cpuRegisters.read64('rip')) }),
                        continueAt: (registers, options)=>bridge.continueAt(registers, options),
                        testAlert: ()=>apcs.testAlert(),
                        divergence: config?.divergence,
                        // A job's processes ended as TerminateProcess ends one:
                        // through a handle of the moment, or this process's own.
                        // A job tells the completion port it was associated with.
                        postCompletion: (port, packet)=>ports.postTo(port, packet),
                        // The waits CancelSynchronousIo can cut short: a pipe's.
                        cancelSynchronous: (/** @type {any} */ thread,
                            /** @type {number | undefined} */ block)=>
                            pipes.cancelSynchronous(thread, block),
                        listenJobs: events=>{
                            jobEvents = events;
                        },
                        terminateProcess: (process, code)=>{
                            const terminate = /** @type {any} */ (libraries['KERNEL32.dll'])
                                .TerminateProcess;
                            if (process === null)
                            {
                                return terminate.handler([CURRENT_PROCESS, code]);
                            }
                            const handle = kernel.handles.open('process', process);
                            try
                            {
                                return terminate.handler([handle, code]);
                            }
                            finally
                            {
                                kernel.handles.close(handle);
                            }
                        },
                    }),
                    ...conversionsInGuest(createLocaleFunctions({
                        onThreadEnd: kernel.onThreadEnd,
                        guest,
                        stringLength, tables,
                        setLastError: setError,
                        divergence: config?.divergence,
                        systemTimeMs: ()=>kernel.clock.wallClock(),
                        /** @param {number} entry @param {number[]} args @param {unknown} [thread] */
                        call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                        ...callers,
                        /** @param {number} bytes */
                        allocate: bytes=>heap.allocate(bytes),
                        /** @param {number} address */
                        free: address=>heap.free(address),
                    }), { guest }),
                    ...createResourceFunctions({
                        ...callers,
                        guest,
                        setLastError: setError,
                        /** @param {number} instance @param {any} type @param {any} name */
                        resourceHandle: (instance, type, name, language = null)=>
                            modules.resourceHandle?.(instance, type, name, language) ?? 0,
                        resourceValue: (instance, handle, size)=>
                            modules.resourceValue?.(instance, handle, size) ?? null,
                        visitResources: (instance, each)=>modules.visitResources?.(instance, each),
                        /**
                         * @param {number} entry @param {number[]} args @param {any} [thread]
                         */
                        call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                        ...callers,
                        /** @param {number} bytes */
                        allocate: bytes=>heap.allocate(bytes),
                        /** @param {number} address */
                        free: address=>heap.free(address),
                    }),
                    ...createProfileFunctions({
                        ...callers,
                        guest,
                        files: volume,
                        heap,
                        setLastError: setError,
                        registry: hive,
                    }),
                    ...createDriveFunctions({
                        guest,
                        pointerSize,
                        setLastError: setError,
                        drives: ()=>filesystem.drives(),
                        volume: (/** @type {string} */ letter)=>filesystem.volume(letter) ?? null,
                        currentDirectory: ()=>filesystem.currentDirectory(),
                        stat: (/** @type {string} */ path)=>volume.stat(path),
                        handles,
                        divergence: config?.divergence,
                    }),
                    ...createMappingFunctions({
                        ...callers,
                        guest, run: config?.run, fileRows,
                        globalPrivilege: ()=>/** @type {any} */ (libraries['ADVAPI32.dll'])[
                            PRIVILEGE_STATE]('SeCreateGlobalPrivilege'),
                        // A child's views, unmapped where the child runs.
                        processTarget,
                        askChild,
                        placeholders: ()=>/** @type {any} */ (
                            libraries['KERNEL32.dll'])[PLACEHOLDERS],
                        pointerSize,
                        machine64,
                        divergence: config?.divergence,
                        setLastError: setError,
                        namedObjects,
                        viewRegions,
                        /** @param {number} address @param {number} length */
                        watchWrites: (address, length)=>
                            memory.watchWrites(address, length) ?? null,
                        handleAccess: (/** @type {number} */ handle)=>
                            kernel.handles.access(handle),
                        // Share whole frames where the machine supplies them.
                        sharedViews: system?.sharedViews
                            ? { shared: system.sharedViews, process: processId,
                                share: memory.shareFrames, take: memory.takeFrames } : undefined,
                        metrics: mappings,
                        /** @param {number} ms @param {() => void} tick */
                        every: (ms, tick)=>{
                            const timer = kernel.createTimer({ name: 'section watch' });
                            kernel.armTimer(timer, dueAfter(kernel.timeNow(), ms), ms, tick);
                            return ()=>kernel.cancelTimer(timer);
                        },
                        /** @param {number} bytes @param {{ alignment?: number }} [options] */
                        allocate: (bytes, options)=>allocator.allocate(bytes,
                            { ...options, owner: viewOwner }),
                        /**
                         * @param {number} address @param {number} bytes
                         * @param {{ reserving?: boolean }} [options]
                         */
                        allocateAt: (address, bytes, options)=>allocator.allocateAt(address, bytes,
                            { ...options, owner: viewOwner }),
                        mapFile: memory.mapFile,
                        back: memory.back,
                        own: memory.own,
                        /**
                         * Zeroes a view's span, but for a block of arena never
                         * handed out, which reads zero already.
                         *
                         * @param {number} address @param {number} bytes
                         */
                        zero: (address, bytes)=>{
                            if (!allocator.block(address)?.fresh)
                            {
                                guest.fill(address, 0, bytes);
                            }
                        },
                        /** @param {number} address */
                        release: address=>allocator.free(address),
                        handles,
                        files: {
                            /**
                             * A mapping is read here, at map time, rather than on
                             * every access; a block that is not resident yet is a
                             * promise, and the mapping layer parks the caller on
                             * it, as a read does.
                             *
                             * @param {any} node @param {number} offset @param {number} length
                             */
                            read: (node, offset, length)=>volume.read(node, offset, length),
                            /**
                             * @param {any} node @param {number} offset @param {number} length
                             * @param {(bytes: Uint8Array, at: number) => void} put
                             */
                            readInto: (node, offset, length, put)=>
                                volume.readInto(node, offset, length, put),
                            /** @param {any} node @param {number} offset @param {Uint8Array} bytes */
                            write: (node, offset, bytes)=>volume.write(node, offset, bytes),
                            /** @param {any} node */
                            size: node=>volume.standInSize?.(node)
                                ?? filesystem.size(node),
                            /** @param {any} node @param {number} size */
                            grow: (node, size)=>volume.truncateOrFetch(node, size),
                            /** @param {any} node */
                            retain: node=>volume.retain(node),
                            /** @param {any} node */
                            close: node=>volume.close(node),
                            /** @param {any} node @param {any} kind */
                            section: (node, kind)=>volume.section(node, kind),
                            /** @param {any} node */
                            placeOf: node=>volume.placeOf(node),
                            /** @param {any} node */
                            placeNow: node=>volume.placeNow(node),
                            whenHere: action=>volume.whenHere(action),
                        },
                        currentThread: callerThread,
                        setLastErrorFor: setErrorOn,
                    }),
                    ...mailslots.functions,
                    ...ports.table,
                    // After the mapping's table, whose anonymous pipes these leave be.
                    ...pipes.functions,
                    ...createFileTimeFunctions({
                        guest,
                        setLastError: setError,
                        /** @param {number} handle @param {string} [type] */
                        resolveHandle: (handle, type)=>kernel.handles.resolve(handle, type),
                        // The volume's, as every file call reads it: `isDirectory`,
                        // and the attributes a program set.
                        /** @param {string} path */
                        stat: path=>volume.stat(path),
                        /** @param {string} path @param {string} pattern */
                        list: (path, pattern)=>volume.list(path, pattern),
                        /** @param {string} path @param {number} modified */
                        setModified: (path, modified)=>filesystem.setModified(path, modified),
                        /** @param {string} path */
                        fileId: path=>volume.fileId(path),
                    }),
                    ...createConsoleIoFunctions({
                        guest,
                        setLastError: setError,
                        divergence: config?.divergence,
                        write: (/** @type {number} */ handle, /** @type {string} */ text)=>
                            sink(handle, text),
                    }),
                    ...createEnvironmentFunctions({
                        guest,
                        setLastError: setError,
                        allocate: bytes=>allocator.allocate(bytes),
                        free: address=>allocator.free(address),
                        // What a program believes it was started with. Kept stable
                        // because the pointer is handed out once and callers keep it.
                        commandLine: ()=>config?.commandLine ?? `"${modules.imagePath()}"`,
                        environment: startingEnvironment,
                        startup: ()=>config?.startup ?? null,
                    }),
                    // Activation contexts (`actctx.js`), FindActCtxSectionString
                    // with them: the Visual C++ runtimes check their own load
                    // against it (decisions.md, tools/run/vcredist-matrix.mjs).
                    ...activation.functions,
                    ...createSystemFunctions({
                        guest,
                        allocateCode: bytes=>heap.allocateCode(bytes),
                        handleTable,
                        setThreadPriority: kernel.setThreadPriority,
                        processors,
                        pointerSize,
                        // What the system says of itself, not the volume's view.
                        machine64: says64,
                        fsRedirection,
                        // Another process's width, off its image's headers: the
                        // machine of the optional header's magic.
                        imageBitsOf: async(/** @type {any} */ process)=>{
                            const path = process?.imagePath;
                            const entry = typeof path === 'string' ? volume.stat(path) : null;
                            const node = entry && !entry.isDirectory
                                ? volume.open(path, { read: true }) : null;
                            if (!entry || !node)
                            {
                                return null;
                            }
                            try
                            {
                                const head = await volume.read(node, 0, Math.min(entry.size, 4096));
                                return imageBits(head);
                            }
                            finally
                            {
                                volume.close(node);
                            }
                        },
                        // A child's thread's exit code, asked where it runs.
                        askChild,
                        setLastErrorFor: setErrorOn,
                        // TerminateProcess wakes whoever waits on the child it ends.
                        wake: (/** @type {any} */ thread, /** @type {number} */ result)=>
                            kernel.wake(thread, result),
                        // And ends one running beside this process where it runs.
                        terminateChild: (/** @type {any} */ child, /** @type {number} */ code)=>
                            config?.terminate?.(child, code) === true,
                        finishChild: (/** @type {any} */ child, /** @type {number} */ code)=>
                            kernel.processes.finish(child, code),
                        setLastError: setError,
                        // FormatMessage's FORMAT_MESSAGE_FROM_HMODULE: the entry
                        // RtlFindMessage finds, in the width its flags say.
                        findMessage: (/** @type {number} */ module,
                            /** @type {number} */ language, /** @type {number} */ id)=>
                        {
                            const base = module !== 0 ? module
                                : libraries['KERNEL32.dll'].GetModuleHandleW.handler([0]);
                            const slot = heap.allocate(pointerSize);
                            try
                            {
                                const found = libraries['ntdll.dll'].RtlFindMessage
                                    .handler([base, RT_MESSAGETABLE, language, id, slot]) === 0;
                                return found ? messageEntryText(guest, guest.ptr(slot)) : null;
                            }
                            finally
                            {
                                heap.free(slot);
                            }
                        },
                        divergence: config?.divergence,
                        ramTop: lowArena.size > 0 ? lowArena.base + lowArena.size : 0,
                        systemTimeMs: ()=>kernel.clock.wallClock(),
                        /** @param {number} address */
                        regionAt: address=>memory.find(address) ?? null,
                        pageState,
                        /** @param {number} bytes */
                        allocate: bytes=>allocator.allocate(bytes),
                        park: ()=>bridge.park(),
                        handleType: (/** @type {number} */ handle)=>
                            kernel.handles.typeOf(handle),
                        resolveHandle: (/** @type {number} */ handle,
                            /** @type {string | undefined} */ type)=>
                            kernel.handles.resolve(handle, type),
                        currentThread: callerThread,
                        exit: code=>{
                            exitCode = code >>> 0;
                            processEnded();
                        },
                    }),
                    ...createAtomFunctions({
                        guest,
                        setLastError: setError,
                    }),
                    ...createSpawnFunctions({
                        guest,
                        ...callers,
                        // A child started with bInheritHandles takes this
                        // process's inheritable handles, by their numbers.
                        inheritedHandles: inheritedObjects,
                        standardHandle: which=>/** @type {any} */ (libraries['KERNEL32.dll'])
                            .GetStdHandle.handler([which]),
                        // The open files and pipe ends among these, inheritable or
                        // not, each with its flags: duplicates a console child takes.
                        duplicates: asked=>{
                            const result = /** @type {Inherited[]} */ ([]);
                            for (const handle of asked)
                            {
                                const type = kernel.handles.typeOf(handle);
                                if (type === 'file' || type === 'pipe')
                                {
                                    handOn(result, handle, type, null,
                                        kernel.handles.flags(handle) ?? 0);
                                }
                            }
                            return result;
                        },
                        kernel,
                        processId,
                        setLastError: setError,
                        /** @param {string} path */
                        stat: path=>volume.stat(path),
                        imagePath: ()=>modules.imagePath(),
                        spawned,
                        breakawayRefused: ()=>jobEvents?.refusesBreakaway() ?? false,
                        jobsListed: listed=>jobEvents?.listed(listed) ?? null,
                        spawner,
                        patchMemory: (address, source, length)=>writeThroughProtection(
                            /** @type {any} */ (memory), address, source, length, guest.copy),
                        pageState,
                        startup: ()=>config?.startup ?? null,
                        divergence: config?.divergence,
                        nativePath: nativePathOf,
                        askChild,
                        currentThread: callerThread,
                        setLastErrorFor: setErrorOn,
                        // Asked when a child is made: the table is assembled by then.
                        environment: ()=>{
                            const kernel32 = /** @type {any} */ (libraries['KERNEL32.dll']);
                            return kernel32[ENVIRONMENT_NOW]?.() ?? {};
                        },
                    }),
                    ...seh.table,
                    // In a 64-bit process the table-based entries stand over
                    // the chain-based ones: RaiseException and the filter are
                    // dispatched through the images' unwind tables, and the
                    // Rtl unwinders kernel32 forwards to ntdll are exported here.
                    ...seh64 ? seh64.table : {},
                    ...createModuleFunctions({
                        guest,
                        pointerSize,
                        find: name=>modules.find(name),
                        byBase: base=>modules.byBase(base),
                        setLastError: setError,
                        imagePath: ()=>modules.imagePath(),
                        pathThere: path=>{
                            // A drive in the device namespace is the drive.
                            const dos = path.replace(/^\\\\[.?]\\(?=[a-z]:\\)/i, '');
                            return volume.stat(dos)?.exists ? filesystem.resolve(dos).path : null;
                        },
                        ...callers,
                        libraryHome,
                        list: ()=>modules.list?.() ?? [],
                        nativePath: nativePathOf,
                        // Reading a library off the volume belongs to whoever
                        // assembled the process, so it is passed straight through.
                        // Without it LoadLibrary can only answer for what is
                        // already mapped, and a program asking for a library it
                        // ships is told the module does not exist.
                        /**
                         * @param {string} name @param {number} [flags]
                         * @param {import('./kernel32/modules.js').LibrarySearch | null} [search]
                         * @returns {number | Promise<number>}
                         */
                        load: (name, flags, search)=>(search ? modules.load?.(name, flags, search)
                            : modules.load?.(name, flags)) ?? 0,
                        /** @param {string} name @param {any} thread */
                        loadError: (name, thread)=>modules.loadError?.(name, thread) ?? null,
                        setLastErrorOn: setErrorOn,
                        /** @param {number} handle */
                        dataFile: handle=>modules.dataFile?.(handle) ?? null,
                        // Asked when called: the table is assembled by then.
                        environmentVariable: name=>Object.entries(/** @type {any} */ (
                            libraries['KERNEL32.dll'])?.[ENVIRONMENT_NOW]?.() ?? {})
                            .find(([key])=>key.toUpperCase() === name.toUpperCase())?.[1],
                        /** @param {any} asked */
                        resolved: asked=>modules.resolved?.(asked),
                        exportOf: modules.exportOf
                            ? (module, name, ordinal)=>modules.exportOf(module, name, ordinal)
                            : undefined,
                        exitThread: code=>libraries['KERNEL32.dll'].ExitThread.handler([code]),
                        currentThread: callerThread,
                        endThread,
                        /** @param {number} base */
                        disableThreadCalls: base=>modules.disableThreadCalls?.(base),
                    }),
                    // Last, deliberately: writing and closing a handle are the same
                    // entry points for a file as for a console or an event, and the
                    // one that knows about files answers for all of them.
                    ...createFileFunctions({
                        ...callers,
                        guest,
                        pageState,
                        heap,
                        pointerSize,
                        divergence: config?.divergence,
                        // Asked when called: the table is assembled by then.
                        environmentVariable: name=>Object.entries(/** @type {any} */ (
                            libraries['KERNEL32.dll'])?.[ENVIRONMENT_NOW]?.() ?? {})
                            .find(([key])=>key.toUpperCase() === name.toUpperCase())?.[1],
                        fileReads,
                        fileRows,
                        handleTable,
                        /** @param {number} bytes @param {import('./kernel32/code-arena.js').Faults} [faults] */
                        allocateCode: (bytes, faults)=>heap.allocateCode(bytes, faults),
                        openRefused: refusedOpens.refused,
                        files: volume,
                        // What CreateFile and CreateDirectory were given is
                        // kept as the file's security (advapi32's store).
                        /** @param {string} path @param {number} sd */
                        recordFileSecurity: (path, sd)=>/** @type {any} */ (
                            libraries['ADVAPI32.dll'])?.[RECORD_SECURITY]?.(
                            filesystem.resolve(path).path, sd),
                        windows: windows.major,
                        linkPrivilege: ()=>/** @type {any} */ (libraries['ADVAPI32.dll'])[
                            PRIVILEGE_STATE]('SeCreateSymbolicLinkPrivilege'),
                        drives: ()=>filesystem.drives(),
                        volume: (/** @type {string} */ letter)=>filesystem.volume(letter) ?? null,
                        systemLibraries: systemLibraryNames,
                        systemPrograms: systemProgramFiles,
                        directories: shellFolderDirectories(windows, machine64),
                        machine64,
                        asSystem: unredirectedRun,
                        imagePath: ()=>modules.imagePath(),
                        setLastError: setError,
                        streams: [mailslots, pipes],
                        mailslots,
                        pipes,
                        writeConsole: (handle, text)=>sink(handle, text),
                        // As the ports' signalEvent: a stale hEvent is the
                        // program's mistake, and starting the I/O does not fault on it.
                        resetEvent: handle=>{
                            eventSignals.reset(handle);
                        },
                        setEvent: handle=>{
                            eventSignals.set(handle);
                        },
                        handles,
                        namedObjects,
                        currentThread: callerThread,
                        setLastErrorFor: setErrorOn,
                        callGuest: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                        queueApc: (thread, routine, args)=>apcs.queue(thread, routine, args),
                        debugObjects: { closed: object=>debuggerSide?.closed(object) },
                        jobs: { closed: object=>jobEvents?.closed(object) },
                        ports: {
                            /** @param {number} overlapped */
                            offsetOf: overlapped=>ports.offsetOf(overlapped),
                            /**
                             * @param {number} file @param {number} n @param {number} overlapped
                             * @param {number} [status] @param {{ port?: boolean }} [skip]
                             */
                            completed: (file, n, overlapped, status, skip)=>
                                ports.completed(file, n, overlapped, status, skip),
                            /** @param {number} handle @param {any} object */
                            closed: (handle, object)=>ports.closed(handle, object),
                            /** @param {number} file @param {number} port @param {number} key */
                            bind: (file, port, key)=>ports.bind(file, port, key),
                            /** @param {number} file */
                            bound: file=>ports.bound(file),
                        },
                    }),
                }),

                'msvcrt.dll': ()=>({
                    ...createCrtSeh({
                        guest,
                        isMapped,
                        registers: ()=>Object.fromEntries(
                            registerNames.map(name=>[name, cpuRegisters.read(name)])),
                        setRegisters,
                        run: seh.run,
                        continueAt: (registers, options)=>bridge.continueAt(registers, options),
                        currentThread: callerThread,
                        teb: ()=>callerThread()?.tebAddress ?? 0,
                        unwindSteps: seh.unwindSteps,
                        divergence: config?.divergence,
                    }).table,
                    // A 64-bit process's marks are its own: the registers whole,
                    // the frame an unwind reaches (`kernel32/seh64.js`).
                    ...seh64 ? seh64.crt : {},
                    ...createMsvcrtFunctions({
                        tables,
                        exceptionCell: config?.exceptionCell,
                        guest,
                        pointerSize,
                        setLastError: setError,
                        compareExchange: (address, expected, value)=>
                            memory.compareExchangeU32(address, expected, value),
                        changes: changesHere,
                        streamsGiven: rows=>{
                            streamRows = rows;
                        },
                        handed: crtHanded,
                        // The `va_list` window stops at the end of its region: a
                        // thread formatting from just below its stack's top is
                        // entitled to, and reading off the end is the host's bug.
                        regionAt: address=>memory.find(address) ?? null,
                        write: (handle, text)=>sink(handle, text),
                        /**
                          * @param {number} entry @param {number[]} args @param {any} [thread]
                          */
                        callGuest: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                        currentThread: callerThread,
                        // One allocator behind malloc and HeapAlloc alike: a C++
                        // program frees with `delete` what a library function
                        // allocated with `malloc`, and Windows lets it. The
                        // runtime's blocks are a heap of its own, as msvcrt's
                        // are, made the first time it is asked for one.
                        // What it publishes as it is placed - the environment, the
                        // command line - is the program's size and every C runtime's,
                        // so no library's part of the engine's span holds it.
                        allocate: bytes=>allocator.allocate(bytes,
                            { owner: crtHeap, apart: true }),
                        free: address=>allocator.free(address),
                        block: address=>allocator.block(address),
                        resize: (address, bytes)=>allocator.resize(address, bytes),
                        guestHeap,
                        heapHandle: ()=>crtHeap(),
                        heapHanded,
                        allocateCode: bytes=>heap.allocateCode(bytes),
                        sharedPart: config?.sharedPart,
                        systemTimeMs: ()=>kernel.wallNow(),
                        now: ()=>kernel.timeNow(),
                        // The same command line GetCommandLineA reports, because a
                        // program is free to read either and compare them.
                        commandLine: ()=>config?.commandLine ?? `"${modules.imagePath()}"`,
                        // `_pgmptr`: the path GetModuleFileName(NULL) names.
                        imagePath: ()=>modules.imagePath(),
                        // `__crtGetStringTypeW` answers as the system's call does.
                        stringTypes: (type, source, count, types)=>
                            libraries['KERNEL32.dll'].GetStringTypeW.handler(
                                [type, source, count, types]) >>> 0,
                        // `exit` does not come back, so like ExitProcess it records
                        // the code and parks the calling thread rather than
                        // returning to a caller that no longer exists.
                        processId,
                        exitProcess: (/** @type {number} */ code)=>endProcess(code),
                        setVariable: (name, value)=>
                            /** @type {any} */ (libraries['KERNEL32.dll'])[SET_ENVIRONMENT](name, value),
                        // _spawn starts what CreateProcess starts.
                        launch: (named, line, environment)=>{
                            const made = spawner.launch(named, line, 0, '', { parentId: processId,
                                environment: environment ?? /** @type {any} */ (
                                    libraries['KERNEL32.dll'])?.[ENVIRONMENT_NOW]?.() ?? {} });
                            if (!made?.refused)
                            {
                                return made;
                            }
                            kernel.handles.close(made.handle);
                            kernel.handles.close(made.threadHandle);
                            kernel.processes.finish(made, 0);
                            return null;
                        },
                        ended: async made=>{
                            await kernel.whenSignalled(made.exited);
                            return made.exitCode >>> 0;
                        },
                        child: handle=>{
                            try
                            {
                                return kernel.handles.resolve(handle, 'process');
                            }
                            catch {
                                return null;
                            }
                        },
                        /** @param {number} handle */
                        closeHandle: handle=>kernel.handles.close(handle),
                        exit: (/** @type {number} */ code, /** @type {any} */ thread)=>
                            bridge.answering(thread, ()=>detachAndEnd(code)),
                        atProcessEnd: task=>endTasks.push(task),
                        // The high half of an __int64 answer, which a program
                        // reads from EDX.
                        setRegisters,
                        version: reported,
                        files: volume,
                        // kernel32's own file handles, so the handle
                        // `_get_osfhandle` gives is one ReadFile and
                        // CreateFileMapping take, and a descriptor closes its
                        // handle through the same CloseHandle a program calls.
                        handles: {
                            open: file=>(file.node instanceof NullDevice
                                ? handles.open('device', { device: 'nul', file })
                                : handles.open('file', file, openedRights(file))),
                            file: handle=>{
                                try
                                {
                                    if (handles.typeOf(handle) === 'device')
                                    {
                                        const device = handles.resolve(handle, 'device');
                                        return device.device === 'nul' ? device.file ??= nullFile()
                                            : null;
                                    }
                                    return handles.typeOf(handle) === 'pipe' ? pipeFile(handle)
                                        : handles.resolve(handle, 'file') ?? null;
                                }
                                catch (e){
                                    void e;
                                    return null;
                                }
                            },
                            close: handle=>
                                libraries['KERNEL32.dll'].CloseHandle.handler([handle]) !== 0,
                        },
                        // The standard streams are records in the runtime's own
                        // image, wherever the loader put its `_iob`.
                        iob: ()=>crtImage()?.addressOf?.('_iob') ?? 0,
                        // And the tables a program reads in place -- `_mbctype`,
                        // `_environ`, the time zone's -- are rewritten where the
                        // loader placed them.
                        addressOf: name=>crtImage()?.addressOf?.(name) ?? 0,
                        // Every runtime placed shows the descriptors in its
                        // `__pioinfo`, laid out as its export says.
                        ioinfo: ()=>CRT_IMAGES.flatMap(name=>{
                            const image = modules.find(name);
                            // One nothing loaded is not made to be told.
                            if (!image || image.placed === false)
                            {
                                return [];
                            }
                            const at = image.addressOf?.('__pioinfo') ?? 0;
                            const layout = reached('msvcrt.dll', 'ucrtbase.dll', 'MSVCR80.dll',
                                'MSVCR90.dll', 'MSVCR120.dll', 'MSVCR71.dll', 'CRTDLL.dll')(name)
                                ?.__pioinfo?.layout;
                            return at !== 0 && layout ? [{ at, layout }] : [];
                        }),
                        // The runtime's copy of the environment starts as the
                        // variables kernel32 starts the process with.
                        environment: startingEnvironment,
                        // The same set GetLogicalDrives reports, from the same
                        // place: a program populates its drive list from whichever
                        // of the two it happens to call.
                        drives: ()=>filesystem.drives(),
                        // Without this the functions returning a double are not
                        // exported at all, and an unresolved import names the one
                        // that is missing. Exported without it they would set a
                        // register the caller never reads and leave it storing
                        // whatever was on the floating-point stack already.
                        fpu: floatResults,
                        // The runtime's threads are kernel32's threads: made and
                        // ended by the same calls, read from the table at the
                        // moment of the call, once it exists.
                        threads: {
                            start: ({ entry, stackSize, parameter, threadIdOut, flags })=>
                                libraries['KERNEL32.dll'].CreateThread.handler(
                                    [0, stackSize, entry, parameter, flags, threadIdOut]) >>> 0,
                            exit: code=>libraries['KERNEL32.dll'].ExitThread.handler([code]),
                            hold: (address, out)=>libraries['KERNEL32.dll'].GetModuleHandleExW
                                .handler([GET_MODULE_HANDLE_EX_FROM_ADDRESS, address, out]),
                            release: module=>
                                void libraries['KERNEL32.dll'].FreeLibrary.handler([module]),
                            leave: (module, code)=>libraries['KERNEL32.dll']
                                .FreeLibraryAndExitThread.handler([module, code]),
                            sleep: ms=>libraries['KERNEL32.dll'].Sleep.handler([ms]),
                        },
                        divergence: config?.divergence,
                        abort: abortProcess,
                    }),
                    // After the runtime's own table: `terminate` is answered here,
                    // where the handler `set_terminate` installed is known.
                    ...createCxxExceptions({
                        guest,
                        isMapped,
                        registers: ()=>Object.fromEntries(
                            registerNames.map(name=>[name, cpuRegisters.read(name)])),
                        run: seh.run,
                        continueAt: (registers, options)=>bridge.continueAt(registers, options),
                        currentThread: callerThread,
                        raise: what=>seh.raise(what, undefined, ()=>0),
                        unwindSteps: seh.unwindSteps,
                        abort: abortProcess,
                        park: ()=>bridge.park(),
                        divergence: config?.divergence,
                        allocate: bytes=>heap.allocate(bytes),
                    }).table,
                    // The C language handler a 64-bit function names in its
                    // unwind data; the dispatcher reads its scope table rather
                    // than running it (`seh64.js`).
                    ...seh64 ? { __C_specific_handler: signed(
                        'EXCEPTION_DISPOSITION __C_specific_handler( s'
                            + 'truct _EXCEPTION_RECORD *ExceptionRecord, void *Establis'
                            + 'herFrame, struct _CONTEXT *ContextRecord, s'
                            + 'truct _DISPATCHER_CONTEXT *DispatcherContext)',
                        seh64.table.__C_specific_handler) } : {},
                    // And the C++ machinery at 64 bits (`msvcrt/eh64.js`), whose
                    // tables and funclets are not the 32-bit handler's.
                    ...cxx64 ? Object.fromEntries(Object.entries(cxx64.table)
                        .filter(([name])=>name !== '__CxxFrameHandler4')) : {},
                }),

                // One registry behind all three, as on a real machine: a socket
                // opened through one of these names is the same socket seen through
                // another, and they share one error domain.
                // With the extensions it forwards to mswsock.
                'WSOCK32.dll': code=>({ ...winsockOf(code).sockets,
                    AcceptEx: signed(
                        'BOOL AcceptEx(SOCKET sListenSocket, '
                            + 'SOCKET sAcceptSocket, PVOID lpOutputBuffer, '
                            + 'DWORD dwReceiveDataLength, DWORD dwLocalAddressLength, '
                            + 'DWORD dwRemoteAddressLength, LPDWORD lpdwBytesReceived, '
                            + 'LPOVERLAPPED lpOverlapped)',
                        winsockOf(code).extensions.AcceptEx),
                    GetAcceptExSockaddrs: signed(
                        'void GetAcceptExSockaddrs(PVOID lpOutputBuffer, '
                            + 'DWORD dwReceiveDataLength, DWORD dwLocalAddressLength, '
                            + 'DWORD dwRemoteAddressLength, LPSOCKADDR *LocalSockaddr, '
                            + 'LPINT LocalSockaddrLength, LPSOCKADDR *RemoteSockaddr, '
                            + 'LPINT RemoteSockaddrLength)',
                        winsockOf(code).extensions.GetAcceptExSockaddrs) }),

                // The adapters behind the sockets: one, on the network they reach.
                'IPHLPAPI.dll': ({ HOSTNAME, createIphlpapiFunctions })=>createIphlpapiFunctions({
                    guest, localAddress: ()=>sockets.localAddress(),
                    // MIB tables the caller frees with FreeMibTable.
                    allocate: bytes=>wholeAddress(libraries['KERNEL32.dll'].LocalAlloc
                        .handler([0x40, bytes])),
                    free: address=>void libraries['KERNEL32.dll'].LocalFree
                        .handler([address]),
                    handles, sockets: ()=>sockets.all(), hostName: ()=>HOSTNAME,
                    setLastError: setError, divergence: config?.divergence, signalEvent,
                    processId: ()=>processId,
                    // NotifyAddrChange's handle, which a program may wait on.
                    openEvent: (/** @type {string} */ name)=>kernel.handles.open('event',
                        kernel.createEvent({ handleOwned: true, manualReset: true, name })),
                }),
                // The DNS client asks the resolver the sockets' lookups ask.
                'DNSAPI.dll': ({ HOSTNAME, createDnsapiFunctions })=>createDnsapiFunctions({
                    guest, hostName: HOSTNAME, resolve: name=>sockets.resolve(name),
                    now: ()=>kernel.clock.virtualTime(),
                    allocate: bytes=>wholeAddress(libraries['KERNEL32.dll'].LocalAlloc
                        .handler([0x40, bytes])),
                    free: address=>void libraries['KERNEL32.dll'].LocalFree
                        .handler([address]),
                    divergence: config?.divergence,
                }),
                // TransmitFile is wsock32's and mswsock's, never ws2_32's.
                'WS2_32.dll': code=>Object.fromEntries(Object.entries(winsockOf(code).sockets)
                    .filter(([name])=>name !== 'TransmitFile')),
                'MSWSOCK.dll': code=>({ ...winsockOf(code).extensions,
                    TransmitFile: signed(
                        'BOOL TransmitFile(SOCKET hSocket, HANDLE hFile, '
                            + 'DWORD nNumberOfBytesToWrite, DWORD nNumberOfBytesPerSend, '
                            + 'LPOVERLAPPED lpOverlapped, '
                            + 'LPTRANSMIT_FILE_BUFFERS lpTransmitBuffers, DWORD dwReserved)',
                        winsockOf(code).sockets.TransmitFile) }),

                'WINMM.dll': ({ createMmioFunctions })=>({
                    ...winmm.table,
                    // The files a program reads its sounds from are the volume's.
                    ...createMmioFunctions({
                        guest, files: volume,
                        // A file the program opened itself and hands mmio by its
                        // handle is kernel32's, and closes as CloseHandle closes it.
                        handles: {
                            file: handle=>{
                                try
                                {
                                    return handles.resolve(handle, 'file') ?? null;
                                }
                                catch (e){
                                    void e;
                                    return null;
                                }
                            },
                            close: handle=>
                                libraries['KERNEL32.dll'].CloseHandle.handler([handle]) !== 0,
                        },
                        // A buffer mmio makes is guest memory, because mmioGetInfo
                        // hands its pointers to the program.
                        allocate: bytes=>heap.allocate(bytes),
                        free: address=>{
                            heap.free(address);
                        },
                        // A file through the program's own I/O procedure is read
                        // and written by calling it.
                        call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                        ...callers,
                        divergence: config?.divergence,
                        locate: locateFile,
                    }),
                }),

                // system32's 5.82; Common Controls 6, the other face of the
                // same controls, is bound where a context asks for it
                // (`faces` below).
                'COMCTL32.dll': code=>(commonControls = makeCommonControls(code)).system,

                'SHELL32.dll': ({ createShellFunctions })=>createShellFunctions({
                    guest,
                    ...callers,
                    /** @param {number} address */
                    free: address=>heap.free(address),
                    // Read when called: the table is still being built here.
                    /** @param {string} name */
                    library: reached('KERNEL32.dll', 'USER32.dll', 'ADVAPI32.dll', 'ole32.dll'),
                    // SHBindToObject calls a folder of the program's own.
                    drive: steps=>bridge.drive(steps),
                    // CLSID_ShellDesktop is the desktop folder's class.
                    registerClass: (clsid, factory)=>com.registerClass(clsid, factory),
                    // ExtractIcon hands out an icon of pixels read from another
                    // file: the object user32's CreateIcon makes.
                    icon: picture=>handles.open('icon', {
                        hotSpot: picture.hotSpot, width: picture.width,
                        height: picture.height, picture,
                    }),
                    // CommandLineToArgvW answers an empty line with this.
                    imagePath: ()=>modules.imagePath(),
                    setLastError: setError,
                    // FindExecutable resolves an executable against the current
                    // directory the file calls use, which is the filesystem's.
                    resolve: path=>filesystem.resolve(path).path,
                    // And a launch starts the program kernel32 would have started.
                    launcher: spawner,
                    /** @param {string} url */
                    openUrl: url=>config?.openUrl?.(url) ?? false,
                    divergence: config?.divergence,
                    taskAllocator,
                    // The task allocator's memory: a caller frees an item id list
                    // with CoTaskMemFree, which is this same heap.
                    /** @param {number} bytes */
                    allocate: bytes=>heap.allocate(bytes),
                    folders,
                    // The namespace a folder browser walks is the volume every
                    // file call uses, published through the same vtables COM uses.
                    // Built over the volume rather than spread from it: its file
                    // calls - mkdir, rename, remove - are inherited, and a copy of
                    // its own properties alone left shell32 with no way to make a
                    // folder.
                    volume: Object.assign(Object.create(volume),
                        { drives: ()=>filesystem.drives() }),
                    publish: comVtables.publish,
                }),

                'VERSION.dll': ({ createVersionFunctions })=>createVersionFunctions({
                    guest,
                    setLastError: setError,
                    setLastErrorFor: setErrorOn,
                    currentThread: callerThread,
                    /** @param {string} path */
                    versionInfo: path=>modules.versionInfo?.(path) ?? null,
                    // The libraries the engine answers for with no file behind
                    // them, which carry a version all the same.
                    /** @param {string} name */
                    systemLibrary: name=>modules.systemLibrary?.(name) ?? false,
                    // The system folder's programs the engine runs itself.
                    /** @param {string} path */
                    systemProgram: path=>systemProgramAt(path) !== null,
                    currentDirectory: ()=>filesystem.currentDirectory(),
                    // Where VerInstallFile reads a compressed source and writes the
                    // expanded file: the same volume every other file call uses.
                    files: volume,
                    windows,
                    directx: directx?.version,
                    videoCard: card,
                }),

                'LZ32.dll': ({ createLzFunctions })=>
                    createLzFunctions({ guest, files: volume, heap }),

                // The Patch API's applying half: the delta patches a Windows
                // Installer patch's PatchFiles action and setups apply.
                'MSPATCHA.dll': ({ createMspatchaFunctions })=>createMspatchaFunctions({
                    guest,
                    setLastError: setError,
                    setLastErrorFor: setErrorOn,
                    files: volume,
                    handles: {
                        /** @param {number} handle */
                        file: handle=>{
                            try
                            {
                                return handles.resolve(handle, 'file') ?? null;
                            }
                            catch (e){
                                void e;
                                return null;
                            }
                        },
                    },
                    // ApplyPatchToFileByBuffers' own buffer, which the program
                    // frees with VirtualFree.
                    /** @param {number} bytes */
                    virtualAlloc: bytes=>wholeAddress(libraries['KERNEL32.dll'].VirtualAlloc
                        .handler([0, bytes, 0x3000, 0x04])),
                    /** @param {number} entry @param {number[]} args @param {unknown} [thread] */
                    call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                    ...callers,
                    divergence: config?.divergence,
                }),

                'COMDLG32.dll': ({ createCommonDialogFunctions })=>createCommonDialogFunctions({
                    guest,
                    ...callers,
                    // Whether a dialog's owner is a window, asked when it is
                    // called: user32's table is built after this one.
                    /** @param {number} hwnd */
                    isWindow: hwnd=>libraries['USER32.dll'].IsWindow.handler([hwnd]) === 1,
                    divergence: config?.divergence,
                    unattended: config?.unattended === true,
                    dialogs: {
                        guest,
                        files: volume,
                        drives: ()=>filesystem.drives(),
                        user32: (name, args, thread)=>bridge.answering(thread, ()=>
                            /** @type {any} */ (libraries['USER32.dll'])[name].handler(args)),
                        ...callers,
                        allocate: bytes=>heap.allocate(bytes),
                        release: address=>heap.free(address),
                        procedure: (name, handler)=>bridge.register(`<${name}>`,
                            { argBytes: 16, handler }),
                    },
                    // The item dialogs' shell items, and the program's objects they call.
                    items: {
                        items: ()=>arrived('SHELL32.dll', shell32=>shell32[ITEMS_OF_PATHS]),
                        callMethod: (object, slot, args, thread)=>bridge.callGuest({
                            entry: guest.method(object, slot), args: [object, ...args], thread }),
                    },
                }),

                'IMM32.dll': ({ createImmFunctions })=>createImmFunctions({
                    guest, setLastError: setError,
                    // ImmIsUIMessage hands an IME message to the window named,
                    // through user32's SendMessageA, looked up when called.
                    /** @param {number[]} args */
                    sendMessage: args=>libraries['USER32.dll'].SendMessageA.handler(args),
                }),

                'SHLWAPI.dll': ({ createShlwapiFunctions, createUnknownFunctions })=>
                    ({ ...createShlwapiFunctions({
                        guest,
                        ...callers,
                        regionAt: address=>memory.find(address) ?? null,
                        // The COM helpers call methods of the program's own objects.
                        drive: steps=>bridge.drive(steps),
                        // SHCreateStreamOnFile's streams are objects of shlwapi's own.
                        publish: (object, iid)=>bridge.publishInterface(object, iid),
                        setLastError: setError,
                        files: volume,
                        /** @param {string} path */
                        fullPath: path=>filesystem.resolve(path).path,
                        // Read when called: the table is still being built here.
                        advapi32: ()=>libraries['ADVAPI32.dll'],
                        /** @param {number} bytes */
                        allocate: bytes=>heap.allocate(bytes),
                        /** @param {number} address */
                        free: address=>heap.free(address),
                        // The exports that are another library's function, as it is
                        // when they are called: the table is still being built here.
                        /** @param {string} name */
                        library: reached('KERNEL32.dll', 'USER32.dll', 'GDI32.dll', 'ADVAPI32.dll',
                            'ole32.dll', 'OLEAUT32.dll'),
                        arrived,
                        /**
                     * Through GetTextExtentPoint32W, on the screen's context
                     * for a null one, as the program's own call would measure.
                     *
                     * @param {number} hdc @param {string} text
                     */
                        textWidth: (hdc, text)=>{
                            const user = libraries['USER32.dll'];
                            const dc = hdc !== 0 ? hdc : user.GetDC.handler([0]);
                            const bytes = new Uint8Array(text.length * 2 + 8);
                            for (let at = 0; at < text.length; at++)
                            {
                                bytes[at * 2] = text.charCodeAt(at) & 0xff;
                                bytes[at * 2 + 1] = text.charCodeAt(at) >>> 8;
                            }
                            const block = heap.allocate(bytes.length);
                            try
                            {
                                guest.setBytes(block, bytes);
                                const size = block + text.length * 2;
                                libraries['GDI32.dll'].GetTextExtentPoint32W.handler(
                                    [dc, block, text.length, size]);
                                return guest.i32(size);
                            }
                            finally
                            {
                                heap.free(block);
                                if (hdc === 0)
                                {
                                    user.ReleaseDC.handler([0, dc]);
                                }
                            }
                        },
                        divergence: config?.divergence,
                    }),
                    // The helpers over the program's own objects call their methods.
                    ...createUnknownFunctions({
                        guest,
                        /** @param {number} bytes */
                        allocate: bytes=>heap.allocate(bytes),
                        /** @param {number} address */
                        free: address=>heap.free(address),
                        call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                        ...callers,
                        // SHCreateThreadRef's object is the engine's own.
                        publish: (object, iid)=>bridge.publishInterface(object, iid),
                        // SHCreateThread's thread is kernel32's CreateThread's.
                        library: reached('KERNEL32.dll'),
                        divergence: config?.divergence,
                    }) }),

                'ADVPACK.dll': ({ createAdvpackFunctions })=>createAdvpackFunctions({
                    isAdministrator: ()=>isTokenMember(ADMINISTRATORS_SID),
                    hive,
                    folders,
                    /** @param {number} instance @param {any} type @param {any} name */
                    findResource: (instance, type, name)=>
                        modules.findResource?.(instance, type, name) ?? null,
                    moduleBase: instance=>modules.moduleBase?.(instance) ?? 0,
                    modulePath,
                    guest,
                    divergence: config?.divergence,
                }),

                // The process status library: kernel32's K32 entries under
                // their original names.
                'PSAPI.DLL': ()=>Object.fromEntries(PSAPI_CALLS.map(sig=>{
                    const { name } = partsOf(sig);
                    return [name, { sig, handler: (/** @type {number[]} */ args)=>
                        libraries['KERNEL32.dll'][`K32${name}`].handler(args) }];
                })),

                // The debug help library with no symbol files: what a crash
                // reporter walks the faulting stack with.
                'DBGHELP.dll': ({ createDbghelpFunctions })=>createDbghelpFunctions({
                    guest, files: volume, setRegisters,
                    modules: ()=>modules.list?.() ?? [],
                    setLastError: setError,
                    call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                    ...callers,
                    allocate: bytes=>heap.allocate(bytes), release: at=>heap.free(at),
                    dumps: { modulePath, asCaller: ()=>{
                        const as = asCaller(bridge);
                        return (name, args)=>kernel32Call(as, name, args);
                    },
                    threads: ()=>kernel.threads(),
                    isOwn: process=>libraries['KERNEL32.dll'].GetProcessId.handler([process])
                            === libraries['KERNEL32.dll'].GetCurrentProcessId.handler([]),
                    now: ()=>kernel.clock.wallClock(),
                    system: ()=>({ processors: processors.count(),
                        version: libraries['KERNEL32.dll'].GetVersion.handler([]) }),
                    divergence: config?.divergence },
                }),

                'CRYPT32.dll': ({ createCrypt32Functions, defaultTrustedRoots })=>
                    createCrypt32Functions({ guest, setLastError: setError, ...callers,
                    // LPTR: fixed and zeroed, as the caller's LocalFree expects.
                        localAlloc: bytes=>wholeAddress(libraries['KERNEL32.dll'].LocalAlloc
                            .handler([0x40, bytes])),
                        localFree: address=>void libraries['KERNEL32.dll'].LocalFree
                            .handler([address]),
                        now: ()=>kernel.clock.wallClock(),
                        // The system store ROOT is the machine's trusted roots, the
                        // ones WinVerifyTrust judges a signature by.
                        // CryptQueryObject's files.
                        files: volume,
                        fullPath: path=>filesystem.resolve(path).path,
                        pathOfHandle: handle=>(kernel.handles.typeOf(handle) === 'file'
                            ? kernel.handles.resolve(handle, 'file').path ?? null : null),
                        ...callers,
                        setLastErrorFor: setErrorOn,
                        trustedRoots: ()=>(config?.trustedRoots ?? defaultTrustedRoots()).map((
                        /** @type {Uint8Array | string} */ root)=>
                            (typeof root === 'string'
                                ? fromBase64(root) : root)),
                        divergence: config?.divergence,
                    }),

                'POWRPROF.dll': ({ createPowrprofFunctions })=>createPowrprofFunctions({ guest,
                    setLastError: setError,
                    processors: processors.count(), mhz: config?.processorMhz ?? PROCESSOR.mhz,
                    localAlloc: bytes=>wholeAddress(libraries['KERNEL32.dll'].LocalAlloc
                        .handler([0x40, bytes])) }),
                'pdh.dll': ({ createPdhFunctions })=>createPdhFunctions({ guest }),
                // CNG's generator, where a program built for Vista on takes its seeds.
                'bcrypt.dll': ({ createBcryptFunctions })=>createBcryptFunctions({ guest }),
                // GDI+'s bitmaps over guest memory; its codecs and drawing say they are not here.
                'gdiplus.dll': ({ createGdiplusFunctions })=>createGdiplusFunctions({ guest,
                    allocate: bytes=>allocator.allocate(bytes),
                    free: address=>allocator.free(wholeAddress(address)),
                    withFile: withVolumeFile,
                    writeFile: (path, bytes)=>saveFile(volume, path, bytes) === true,
                    gdi32: (name, args)=>libraries['GDI32.dll'][name].handler(args) >>> 0,
                    user32: (name, args)=>libraries['USER32.dll'][name].handler(args) >>> 0,
                    // A program's IStream, called on the thread that called GDI+.
                    callGuest: (entry, args)=>bridge.callGuest({ entry, args,
                        thread: callerThread() }),
                    procAddress: async name=>{
                        const at = heap.allocate(64);
                        try
                        {
                            guest.writeAnsi(at, 'gdiplus.dll');
                            const module = libraries['KERNEL32.dll'].GetModuleHandleA
                                .handler([at]) >>> 0;
                            guest.writeAnsi(at, name);
                            return module === 0 ? 0 : await libraries['KERNEL32.dll']
                                .GetProcAddress.handler([module, at]) >>> 0;
                        }
                        finally
                        {
                            heap.free(at);
                        }
                    },
                    divergence: config?.divergence }),
                // The per-process generator under it, which a browser imports
                // and then finds by GetModuleHandle: it must be a module.
                // The Windows Runtime's start and strings, and no class of it:
                // what a desktop program falls back from (the winrt API sets).
                'combase.dll': ({ createCombaseFunctions })=>createCombaseFunctions({ guest,
                    allocate: bytes=>heap.allocate(bytes), free: address=>heap.free(address),
                    divergence: config?.divergence }),
                'bcryptprimitives.dll': ({ createBcryptPrimitivesFunctions })=>
                    createBcryptPrimitivesFunctions({ guest }),
                // No security package and no key storage provider: what a library
                // that offers the system's TLS or a proxy sign-in falls back from.
                'Secur32.dll': ({ createSecur32Functions })=>createSecur32Functions({ guest,
                    setLastError: setError }),
                'ncrypt.dll': ({ createNcryptFunctions })=>createNcryptFunctions({ guest,
                    setLastError: setError }),

                // Libraries every Windows has and nothing here calls into: a
                // program loads them to learn whether LoadLibraryEx searches
                // System32 alone, and asks again on every call while they fail.
                'cryptbase.dll': ()=>({}),
                'cryptnet.dll': ()=>({}),
                'msasn1.dll': ()=>({}),

                // The display driver's interface, where the card's driver brings one: a
                // program tells whose card this is by whether the library loads.
                ...Object.fromEntries((hasNvapi(card)
                    ? ['nvapi.dll', 'nvapi64.dll'] : []).map(library=>[library,
                    (/** @type {any} */ { createNvapiFunctions })=>createNvapiFunctions({
                        guest, card, divergence: config?.divergence,
                        addressOf: (/** @type {string} */ name)=>
                            /** @type {any} */ (modules.find(library))?.addressOf(name) ?? 0 })])),

                'SFC.dll': ({ createSfcFunctions })=>createSfcFunctions({ guest, files: volume }),
                // The OLE dialogs MFC's library imports by number, embedding or not.
                'OLEDLG.dll': ({ createOledlgFunctions })=>createOledlgFunctions({ guest,
                    user32: ()=>libraries['USER32.dll'], lent, divergence: config?.divergence }),
                'faultrep.dll': ({ createFaultrepFunctions })=>
                    createFaultrepFunctions({ reported: ()=>{
                        faultReported = true;
                    } }),
                // What Internet Explorer calls itself, for a module that
                // embeds a browser or fetches with the system's identity.
                'urlmon.dll': ({
                    createUrlmonFunctions,
                    createUrlMonikers,
                    createSecurityManager,
                    createComObject,
                })=>({
                    ...createUrlmonFunctions({ windows: windows.name,
                        divergence: config?.divergence,
                        guest,
                        allocate: bytes=>heap.allocate(bytes),
                        contentType: extension=>{
                            const key = hive.open(hive.root(HKEY_CLASSES_ROOT), extension);
                            const value = key ? hive.getValue(key, 'Content Type') : null;
                            return value ? utf16le.decode(value.data)
                                .replace(/\0[^]*$/, '') || null : null;
                        } }),
                    // A control that loads its content by URL - Flash Player
                    // names its movie so even on the local disk.
                    ...createUrlMonikers({
                        guest, heap,
                        vtables: comVtables, makeObject: createComObject,
                        call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                        ...callers,
                        system: (library, name, args, thread)=>{
                            const named = reached('KERNEL32.dll', 'SHLWAPI.dll', 'ole32.dll');
                            const entry = named(library)?.[name];
                            if (!entry)
                            {
                                return null;
                            }
                            return thread ? bridge.answering(thread, ()=>entry.handler(args))
                                : entry.handler(args);
                        },
                        window: {
                            create: (handler, thread)=>(thread
                                ? bridge.answering(thread, ()=>apartmentWindow(handler))
                                : apartmentWindow(handler)),
                            post: (window, message)=>libraries['USER32.dll'].PostMessageA
                                .handler([window, message, 0, 0]),
                        },
                        divergence: config?.divergence,
                    }),
                    // The zone a URL is in: the .NET runtime asks it of each assembly.
                    ...createSecurityManager({ guest, registry: com,
                        vtables: comVtables, makeObject: createComObject,
                        divergence: config?.divergence }),
                }),
                'HID.DLL': ({ createHidFunctions })=>
                    createHidFunctions({ guest, setLastError: setError }),

                // The ODBC Driver Manager, with no driver and no data source set up.
                'ODBC32.dll': ({ createOdbcFunctions })=>createOdbcFunctions({ guest }),

                // XP's registry of OS components, which DirectX's setup
                // registers its exception package with.
                'SYSSETUP.dll': ({ createSyssetupFunctions })=>createSyssetupFunctions({ guest,
                    setLastError: setError }),

                // What MFC links of Active Accessibility, which nothing here asks for.
                'OLEACC.dll': ({ createOleaccFunctions })=>createOleaccFunctions({ guest,
                    divergence: config?.divergence }),

                // The device tree: its root alone, with no bus resources.
                'CFGMGR32.dll': ({ createCfgmgrFunctions })=>createCfgmgrFunctions({ guest }),

                // Video for Windows: the compressor manager with the codecs
                // Windows installs, DrawDib, and no MCI video device.
                'MSVFW32.dll': ({ createMsvfwFunctions })=>createMsvfwFunctions({
                    guest,
                    // The registry's list of codec drivers, its values strings.
                    drivers: {
                        values: path=>{
                            const key = hive.open(/** @type {any} */ (hive.root(HKEY_LOCAL_MACHINE)), path);
                            return (key ? hive.values(key) : []).map((/** @type {any} */ value)=>{
                                const end = value.data.indexOf(0);
                                return [value.name, decodeAnsi(value.data.subarray(0,
                                    end < 0 ? value.data.length : end))];
                            });
                        },
                        get: (path, name)=>{
                            const key = hive.open(/** @type {any} */ (hive.root(HKEY_LOCAL_MACHINE)), path);
                            const value = key ? hive.getValue(key, name) : null;
                            return value ? decodeAnsi(value.data).replace(/\0[\s\S]*$/, '') : null;
                        },
                        set: (path, name, value)=>{
                            const { key } = hive.create(/** @type {any} */ (hive.root(HKEY_LOCAL_MACHINE)), path);
                            hive.setValue(key, name, REG_SZ, encodeAnsi(`${value}\0`));
                        },
                        remove: (path, name)=>{
                            const key = hive.open(/** @type {any} */ (hive.root(HKEY_LOCAL_MACHINE)), path);
                            return key ? hive.deleteValue(key, name) : false;
                        },
                    },
                    // A codec's DriverProc is the program's code, called as it calls one.
                    call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                    ...callers,
                    allocate: bytes=>wholeAddress(libraries['KERNEL32.dll'].GlobalAlloc
                        .handler([0x40, bytes])),
                    free: address=>void libraries['KERNEL32.dll'].GlobalFree.handler([address]),
                    stretchDIBits: args=>libraries['GDI32.dll'].StretchDIBits.handler(args),
                    // A codec DLL a game installed: loaded as the program loads a
                    // library, and its DriverProc found by name.
                    loadDriver: async file=>{
                        const kernel32 = libraries['KERNEL32.dll'];
                        const as = asCaller(bridge);
                        const names = encodeAnsi(`${file}\0DriverProc\0`);
                        const at = wholeAddress(kernel32.GlobalAlloc.handler([0x40, names.length]));
                        guest.setBytes(at, names);
                        const module = await kernel32.LoadLibraryA.handler([at]) >>> 0;
                        const proc = module
                            ? await as(()=>kernel32.GetProcAddress
                                .handler([module, at + file.length + 1])) >>> 0
                            : 0;
                        as(()=>kernel32.GlobalFree.handler([at]));
                        return proc;
                    },
                    // system.ini's [drivers32], read as GetPrivateProfileString reads it.
                    iniDriver: name=>{
                        const kernel32 = libraries['KERNEL32.dll'];
                        const strings = encodeAnsi(`drivers32\0${name}\0\0system.ini\0`);
                        const at = wholeAddress(kernel32.GlobalAlloc.handler([0x40,
                            strings.length + 260]));
                        guest.setBytes(at, strings);
                        const key = at + 10;
                        const none = key + name.length + 1;
                        const length = kernel32.GetPrivateProfileStringA.handler([at, key, none,
                            at + strings.length, 260, none + 1]) >>> 0;
                        const value = length ? guest.cstr(at + strings.length, 260) : null;
                        kernel32.GlobalFree.handler([at]);
                        return value;
                    },
                    divergence: config?.divergence,
                }),

                // The AVIFile library with no file handlers registered.
                'authz.dll': ({ createAuthzFunctions })=>createAuthzFunctions({ guest,
                    setLastError: setError, divergence: config?.divergence,
                    rights: ()=>/** @type {any} */ (libraries['ADVAPI32.dll'])[
                        DESCRIPTOR_RIGHTS] }),
                'AVIFIL32.dll': ({ createAvifilFunctions })=>createAvifilFunctions({ guest }),

                // The DMOs' registry, kept under the classes root where Windows
                // keeps it, and the media type helpers in task memory.
                'msdmo.dll': ({ createMsdmoFunctions })=>createMsdmoFunctions({
                    guest,
                    allocate: bytes=>heap.allocate(bytes),
                    free: address=>heap.free(address),
                    publish: (object, iid)=>bridge.publishInterface(object, iid),
                    registry: dmoRegistry,
                }),

                // DirectPlay with no service provider, and a lobby that did
                // not launch the program.
                'DPLAYX.dll': ({ createDplayFunctions, registerDplayClasses })=>{
                    registerDplayClasses(com, dplayHost);
                    return createDplayFunctions({ ...dplayHost, vtables: comVtables });
                },

                // The rich edit classes are always registered; these are the
                // libraries a program loads before it makes one.
                'RICHED32.DLL': ()=>({}),
                'RICHED20.DLL': ({ createRichedLibraries })=>
                    createRichedLibraries({ guest })['RICHED20.DLL'],

                // The old iostream library: its objects live in the program's
                // memory and its methods run over the C runtime's heap, locks
                // and descriptors, calling the program's own overrides through
                // their vtables.
                'MSVCIRT.dll': ({ createIostreamFunctions })=>createIostreamFunctions({
                    guest,
                    addressOf: name=>modules.find('msvcirt.dll')?.addressOf?.(name) ?? 0,
                    allocate: bytes=>wholeAddress(libraries['msvcrt.dll'].malloc.handler([bytes])),
                    release: address=>void libraries['msvcrt.dll'].free.handler([address]),
                    locks: {
                        init: cs=>libraries['KERNEL32.dll'].InitializeCriticalSection.handler([cs]),
                        remove: cs=>libraries['KERNEL32.dll'].DeleteCriticalSection.handler([cs]),
                        enter: (cs, thread)=>bridge.callGuest({ thread, args: [cs],
                            entry: kernel32Export('EnterCriticalSection') }),
                        leave: (cs, thread)=>bridge.callGuest({ thread, args: [cs],
                            entry: kernel32Export('LeaveCriticalSection') }),
                    },
                    crt: {
                        open: (path, flags, prot)=>
                            libraries['msvcrt.dll']._open.handler([path, flags, prot]),
                        close: fd=>libraries['msvcrt.dll']._close.handler([fd]),
                        read: (fd, buffer, count)=>
                            libraries['msvcrt.dll']._read.handler([fd, buffer, count]),
                        write: (fd, buffer, count)=>
                            libraries['msvcrt.dll']._write.handler([fd, buffer, count]),
                        seek: (fd, offset, origin)=>
                            libraries['msvcrt.dll']._lseek.handler([fd, offset, origin]),
                        setmode: (fd, mode)=>libraries['msvcrt.dll']._setmode.handler([fd, mode]),
                    },
                    call: ({ entry, args, ecx, thread })=>
                        bridge.callGuest({ entry, args, thread, registers: { ecx } }),
                    ...callers,
                    format: (format, words)=>formatToString(format, words, ()=>''),
                }),

                // The DirectX setup library a game's autorun asks for the
                // installed runtime's version before it decides to install one.
                'DSETUP.dll': ({ createDsetupFunctions })=>
                    createDsetupFunctions({ guest, ...callers, directx: directx?.version,
                        divergence: config?.divergence, setLastError: setError,
                        brought: ()=>modules.broughtLibrary?.('DSETUP.dll') ?? null,
                        withFile: withVolumeFile }),

                // DirectX 8.1's DirectPlay NAT helper: a version check finds
                // DirectX 8.1 by this library being there beside d3d8.dll.
                'DPNHPAST.dll': ({ createDpnhpastFunctions })=>createDpnhpastFunctions({ guest,
                    divergence: config?.divergence }),

                // An installer's INF files, cabinets and file queues, over the
                // volume every file call uses; a queue's notifications go to the
                // program's own callback on the thread that asked.
                'SETUPAPI.dll': ({ createSetupapiFunctions })=>createSetupapiFunctions({
                    ...callers,
                    guest,
                    videoCard: card,
                    setLastError: setError,
                    setLastErrorFor: setErrorOn,
                    files: volume,
                    /** @param {string} path */
                    fullPath: path=>filesystem.resolve(path).path,
                    /** @param {number} bytes */
                    allocate: bytes=>heap.allocate(bytes),
                    /** @param {number} address */
                    free: address=>heap.free(address),
                    call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                    ...callers,
                    handles,
                    folders,
                    registry: hive,
                    // The hive's key behind a registry handle the program holds,
                    // which an INF's HKR lines install under.
                    keyOf: handle=>/** @type {any} */ (libraries['ADVAPI32.dll'])[KEY_OF_HANDLE]?.(
                        handle) ?? null,
                    // The DLLs an INF registers, loaded as the program loads its own.
                    libraries: {
                        /** @param {number} name */
                        loadAnsi: name=>libraries['KERNEL32.dll'].LoadLibraryA.handler([name]),
                        /** @param {number} module @param {number} name */
                        procAddress: (module, name)=>
                            libraries['KERNEL32.dll'].GetProcAddress.handler([module, name]),
                        /** @param {number} module */
                        free: module=>libraries['KERNEL32.dll'].FreeLibrary.handler([module]),
                    },
                    // A service an INF installs, made by advapi32's own CreateService
                    // so the manager's database has the one way in. The error, 0
                    // for none.
                    createService: service=>{
                        const strings = [service.name, service.displayName, service.binary,
                            service.startName ?? null];
                        const encoded = strings.map(text=>(text === null ? null
                            : utf8.encode(`${text}\0`)));
                        const size = encoded.reduce((sum, bytes)=>sum + (bytes?.length ?? 0), 0);
                        const block = heap.allocate(Math.max(size, 1));
                        if (!block)
                        {
                            return 8;
                        }
                        let at = block;
                        const pointers = encoded.map(bytes=>{
                            if (!bytes)
                            {
                                return 0;
                            }
                            guest.setBytes(at, bytes);
                            at += bytes.length;
                            return at - bytes.length;
                        });
                        const advapi = libraries['ADVAPI32.dll'];
                        const manager = advapi.OpenSCManagerA.handler([0, 0, 0xf003f]) >>> 0;
                        const made = manager === 0 ? 0 : advapi.CreateServiceA.handler([
                            manager, pointers[0], pointers[1], 0xf01ff, service.type, service.start,
                            service.errorControl, pointers[2], 0, 0, 0, pointers[3], 0]) >>> 0;
                        const error = made === 0
                            ? libraries['KERNEL32.dll'].GetLastError.handler([]) >>> 0 : 0;
                        if (made !== 0)
                        {
                            advapi.CloseServiceHandle.handler([made]);
                        }
                        if (manager !== 0)
                        {
                            advapi.CloseServiceHandle.handler([manager]);
                        }
                        heap.free(block);
                        return error;
                    },
                    // An HKEY for a key under HKEY_LOCAL_MACHINE from advapi32's
                    // own table, so the program reads and closes what
                    // SetupDiOpenClassRegKey and its kin hand out with the
                    // registry calls it uses for any key.
                    keyHandle: path=>{
                        const units = path.length + 1;
                        const block = heap.allocate(4 + units * 2);
                        if (!block)
                        {
                            return 0;
                        }
                        const bytes = new Uint8Array(4 + units * 2);
                        const view = new DataView(bytes.buffer);
                        for (let at = 0; at < path.length; at++)
                        {
                            view.setUint16(4 + at * 2, path.charCodeAt(at), true);
                        }
                        guest.setBytes(block, bytes);
                        const status = libraries['ADVAPI32.dll'].RegOpenKeyExW.handler(
                            [0x80000002, block + 4, 0, 0xf003f, block]);
                        const handle = status === 0
                            ? guest.u32(block) : 0;
                        heap.free(block);
                        return handle;
                    },
                    divergence: config?.divergence,
                }),

                // The File Decompression Interface a setup unpacks its own
                // cabinets with, over the program's callbacks.
                'CABINET.dll': ({ createCabinetFunctions })=>createCabinetFunctions({
                    guest,
                    /** @param {number} bytes */
                    allocate: bytes=>heap.allocate(bytes),
                    /** @param {number} address */
                    free: address=>heap.free(address),
                    call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                    ...callers,
                    divergence: config?.divergence,
                    windows,
                }),

                // The Windows Installer: packages read where they lie and
                // installed from their own tables, in this process.
                'MSI.dll': ({ createMsiFunctions, engineMachine })=>createMsiFunctions({
                    guest,
                    /** @param {number} bytes */
                    allocate: bytes=>heap.allocate(bytes),
                    /** @param {number} address */
                    free: address=>heap.free(address),
                    // The installer's files as the 64-bit service reaches them:
                    // a component's folder is its width's already
                    // (SystemFolder, System64Folder), never redirected.
                    files: unredirected(volume),
                    /** @param {string} path */
                    fullPath: path=>unredirected(filesystem).resolve(path).path,
                    // The registry as the 64-bit service writes it: a component's
                    // keys go where its width's view has them (`registryPath`).
                    hive: runHive,
                    call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                    ...callers,
                    libraries: {
                        /** @param {number} name */
                        loadAnsi: name=>libraries['KERNEL32.dll'].LoadLibraryA.handler([name]),
                        /** @param {number} module @param {number} name */
                        procAddress: (module, name)=>
                            libraries['KERNEL32.dll'].GetProcAddress.handler([module, name]),
                        /** @param {number} module */
                        free: module=>libraries['KERNEL32.dll'].FreeLibrary.handler([module]),
                    },
                    // A library action that runs beside the installation is a
                    // thread of the process, as Windows Installer makes one.
                    threads: {
                        /** @param {number} entry @param {number} argument */
                        start: (entry, argument)=>
                            libraries['KERNEL32.dll'].CreateThread.handler(
                                [0, 0, entry, argument, 0, 0]) >>> 0,
                        /**
                         * Settled once the thread ended, taking nothing (`whenSignalled`).
                         *
                         * @param {number} thread
                         */
                        ended: thread=>kernel.whenSignalled(
                            kernel.handles.resolve(thread, 'thread')),
                        /** @param {number} thread */
                        exitCode: thread=>{
                            const slot = heap.allocate(4);
                            libraries['KERNEL32.dll'].GetExitCodeThread.handler([thread, slot]);
                            const code = memory.readU32(slot);
                            heap.free(slot);
                            return code;
                        },
                        /** @param {number} thread */
                        terminate: thread=>
                            libraries['KERNEL32.dll'].TerminateThread.handler([thread, 0]),
                        /** @param {number} thread */
                        close: thread=>libraries['KERNEL32.dll'].CloseHandle.handler([thread]),
                    },
                    machine: ()=>({
                        ...engineMachine(windows, machine64),
                        ...config?.screen ? { screenWidth: config.screen.width,
                            screenHeight: config.screen.height,
                            colorBits: config.screen.bitsPerPixel ?? 32 } : {},
                        memoryMegabytes: Math.floor(lowArena.size / (1024 * 1024)),
                        environment: (/** @type {string} */ name)=>{
                            const variables = startingEnvironment();
                            const key = Object.keys(variables)
                                .find(candidate=>candidate.toLowerCase() === name.toLowerCase());
                            return key === undefined ? null : variables[key];
                        },
                        now: ()=>new Date(kernel.clock.wallClock()),
                    }),
                    /** @param {string} path */
                    versionInfo: path=>modules.versionInfo?.(path) ?? null,
                    // A program a custom action runs: CreateProcessW on its
                    // command line, as Windows Installer starts it, waited for
                    // and its exit code read when the action waits.
                    runExe: async(commandLine, directory, wait, thread)=>{
                        const started = await startProgram(commandLine, directory, thread);
                        return started === null ? null : wait ? started.settle() : started.leave();
                    },
                    // One that runs beside the installation until the end of
                    // its sequence, when the installer waits for it and reads
                    // its exit code.
                    startExe: async(commandLine, directory, thread)=>{
                        const started = await startProgram(commandLine, directory, thread);
                        return started === null ? null : { settle: started.settle };
                    },
                    // A library of the other width runs in a custom action
                    // server with a link to this installation.
                    bits: pointerSize === 8 ? 64 : 32,
                    run: config?.run,
                    startServer: (commandLine, at)=>{
                        const made = spawner.launch('', commandLine, 0, '', {
                            msiAt: at, parentId: processId,
                            environment: /** @type {any} */ (
                                libraries['KERNEL32.dll'])?.[ENVIRONMENT_NOW]?.() ?? {},
                        });
                        if (!made)
                        {
                            return null;
                        }
                        const close = ()=>{
                            kernel.handles.close(made.handle);
                            kernel.handles.close(made.threadHandle);
                        };
                        if (made.refused)
                        {
                            close();
                            kernel.processes.finish(made, 0);
                            return null;
                        }
                        return { settle: async()=>{
                            try
                            {
                                const ended = kernel.whenSignalled(made.exited);
                                if (ended === null)
                                {
                                    throw new Error('MSI server has no exit event');
                                }
                                await ended;
                                return made.exitCode >>> 0;
                            }
                            finally
                            {
                                close();
                            }
                        } };
                    },
                    divergence: config?.divergence,
                    // The installer's own log, where a failed installation says why.
                    /** @param {string} text */
                    log: text=>config?.divergence?.('MSI', text),
                }),

                // Authenticode: whether a signed file is intact and its publisher
                // chains to a root this machine trusts -- `trustedRoots`, read when
                // a program asks, or Microsoft's root when it is not configured.
                'WINTRUST.dll': ({ createWintrustFunctions })=>createWintrustFunctions({
                    guest,
                    setLastErrorFor: setErrorOn,
                    ...callers,
                    files: volume,
                    /** @param {string} path */
                    fullPath: path=>filesystem.resolve(path).path,
                    handles,
                    trustedRoots: ()=>config?.trustedRoots,
                    now: ()=>kernel.clock.wallClock(),
                    divergence: config?.divergence,
                    crypt32: (name, args)=>libraries['CRYPT32.dll'][name].handler(args),
                    allocate: bytes=>{
                        const at = heap.allocate(bytes);
                        if (at !== 0)
                        {
                            guest.fill(at, 0, bytes);
                        }
                        return at;
                    },
                    free: address=>heap.free(address),
                }),

                // The maths half of the Direct3D helper: pure vector and matrix
                // functions, here for their stack width as much as their answers,
                // since d3dx9 exports them undecorated though they are stdcall.
                ...d3dxMakers,

                // Media Foundation's objects, its source reader refused, and the
                // property system's PROPVARIANT helpers: what wine-mono's FAudio
                // and FNA link.
                'mfplat.dll': ({ createMfplatFunctions })=>
                    mediaFoundation(createMfplatFunctions).table,
                'mfreadwrite.dll': ({
                    CLSID_MF_READ_WRITE_CLASS_FACTORY, createMfReadWriteFunctions,
                })=>{
                    const made = mfReadWrite(createMfReadWriteFunctions);
                    com.registerClass(CLSID_MF_READ_WRITE_CLASS_FACTORY, made.factory);
                    return made.table;
                },
                'propsys.dll': ({ createPropsysFunctions })=>createPropsysFunctions({
                    guest, heap,
                    bstr: text=>{
                        const at = heap.allocate((text.length + 1) * 2);
                        guest.writeWide(at, text);
                        try
                        {
                            return libraries['OLEAUT32.dll'].SysAllocString.handler([at]);
                        }
                        finally
                        {
                            heap.free(at);
                        }
                    },
                    byteArrayFrom: byteVector,
                    fileTimeToDate: async fileTime=>{
                        const as = asCaller(bridge);
                        const scratch = heap.allocate(16 + 8);
                        try
                        {
                            const made = await libraries['KERNEL32.dll'].FileTimeToSystemTime
                                .handler([fileTime, scratch]);
                            if (made === 0 || await as(()=>libraries['OLEAUT32.dll']
                                .SystemTimeToVariantTime.handler([scratch, scratch + 16])) === 0)
                            {
                                return null;
                            }
                            return guest.f64(scratch + 16);
                        }
                        finally
                        {
                            heap.free(scratch);
                        }
                    },
                }),

                'WINSPOOL.DRV': ({ createSpoolerFunctions })=>
                    createSpoolerFunctions({ setLastError: setError, guest }),

                'MPR.dll': ({ createNetworkFunctions })=>
                    createNetworkFunctions({ setLastError: setError, guest }),

                // Network adapters, modems and connectivity a game asks about
                // for its online modes: none of them on this machine.
                'NETAPI32.dll': ({ createNetbiosFunctions, createWorkstationFunctions })=>
                    ({ ...createNetbiosFunctions({ guest }),
                    // The workstation's name, workgroup and the system's own version.
                        ...createWorkstationFunctions({ guest,
                            allocate: bytes=>heap.allocate(bytes),
                            release: address=>heap.free(address),
                            computerName: COMPUTER_NAME, version: windows }) }),
                'TAPI32.dll': ({ createTelephonyFunctions })=>createTelephonyFunctions({ guest }),
                // The HTTP Server API's configuration: a setup's URL reservations.
                'HTTPAPI.dll': ({ createHttpapiFunctions })=>createHttpapiFunctions({ guest,
                    hive, divergence: config?.divergence }),
                // Performance counter names a setup installs for its service.
                'loadperf.dll': ({ createLoadperfFunctions })=>createLoadperfFunctions({ guest,
                    divergence: config?.divergence }),
                'WTSAPI32.dll': ({
                    createSessionInformationFunctions,
                    createSessionNotificationFunctions,
                })=>({ ...createSessionNotificationFunctions(),
                    ...createSessionInformationFunctions({ ...displayHost,
                        // The one user's token: the process's own, which every process has.
                        userToken: out=>libraries['ADVAPI32.dll'].OpenProcessToken
                            .handler([0xffffffff, TOKEN_ALL_ACCESS, out]) !== 0 }) }),
                // A monitor's DPI and the process's awareness, and the window
                // manager's attributes: one 96-DPI display, composition on.
                'SHCORE.dll': ({ createShcoreFunctions })=>createShcoreFunctions(displayHost),
                'dwmapi.dll': ({ createDwmapiFunctions })=>createDwmapiFunctions(displayHost),
                // The multimedia class scheduler (Vista on): a thread asks to be
                // scheduled as audio or playback. The engine schedules its
                // threads by itself, so a registration is taken and holds
                // nothing; the task index it writes is the first task's.
                'AVRT.dll': ()=>{
                    /** @param {number[]} args */
                    const register = ([task, index])=>{
                        if ((task >>> 0) === 0 || (index >>> 0) === 0)
                        {
                            setError(ERROR_INVALID_PARAMETER);
                            return 0;
                        }
                        guest.set32(index, 1);
                        return AVRT_TASK_HANDLE;
                    };
                    /** @param {number[]} args */
                    const registered = ([handle])=>((handle >>> 0) === 0
                        ? (setError(ERROR_INVALID_HANDLE), 0) : 1);
                    return {
                        ...paired(guest, {
                            AvSetMmThreadCharacteristics: { text: true, handler: register,
                                sig: 'HANDLE AvSetMmThreadCharacteristics(LPCTSTR TaskName, '
                                    + 'LPDWORD TaskIndex)' },
                        }),
                        AvRevertMmThreadCharacteristics: { handler: registered,
                            sig: 'BOOL AvRevertMmThreadCharacteristics(HANDLE AvrtHandle)' },
                        AvSetMmThreadPriority: { handler: registered,
                            sig: 'BOOL AvSetMmThreadPriority(HANDLE AvrtHandle, '
                                + 'AVRT_PRIORITY Priority)' },
                    };
                },
                // DirectWrite's fonts are gdi32's faces, measured and drawn by
                // the same engine GDI's text is.
                'DWrite.dll': ({ createDwriteFunctions })=>createDwriteFunctions({ guest, heap,
                    vtables: comVtables, objectAt: pointer=>bridge.interfaceObject(pointer),
                    callGuest: call=>bridge.callGuest(call),
                    currentThread: callerThread,
                    readIntoHeap: path=>readIntoHeap(volume, { heap, guest }, path),
                    fpu: floatResults || null, divergence: config?.divergence,
                    modified: path=>{
                        const entry = volume.stat(path);
                        return entry ? msToFileTime(entry.modified ?? 0) : null;
                    },
                    measure: {
                        metrics: font=>config?.graphics?.fontMetrics?.(font) ?? null,
                        textWidth: (font, text)=>config?.graphics?.textWidth?.(font, text)
                            ?? null,
                        glyph: (code, font, read, arg)=>config?.graphics?.glyph?.(code, font, read,
                            arg) ?? null,
                    },
                    gdi: (name, args)=>libraries['GDI32.dll'][name].handler(args) >>> 0 }),
                // The monitor configuration API: one physical monitor, no DDC/CI.
                'dxva2.dll': ({ createDxva2Functions })=>createDxva2Functions({ guest,
                    setLastError: setError, isMonitor: monitor=>monitor === PRIMARY_MONITOR }),
                // UI Automation's core, which WPF's automation peers register
                // their identifiers with and raise events to (uiautomationcore/).
                'UIAutomationCore.dll': ({ createUiaFunctions })=>createUiaFunctions({ guest,
                    vtables: comVtables,
                    isWindow: hwnd=>libraries['USER32.dll'].IsWindow.handler([hwnd]) === 1,
                    divergence: config?.divergence }),
                // The Windows Imaging Component, which .NET's WPF decodes and
                // converts every bitmap through (windowscodecs/).
                'windowscodecs.dll': ({ createWindowscodecs, gdiPixels })=>
                    createWindowscodecs(windowscodecsHost(gdiPixels)),
                // The WebBrowser control's library, and shdocvw.dll, where it
                // lived before Internet Explorer 7 and a program still loads it.
                'ieframe.dll': ({ createIeframe })=>madeIeframe(createIeframe).functions,
                'shdocvw.dll': ()=>libraries['ieframe.dll'],
                // The Steam client's side of a game's Steamworks calls, for the
                // account the launcher signed in with (steamclient/): the
                // library of the process's width, as the client installs both.
                [steamClientDll(pointerSize)]: (/** @type {import('./library-code.js')
                    .CodeOf<'steamclient.dll'>} */ { createSteamclientFunctions, steamFilesOf })=>
                    createSteamclientFunctions({ guest,
                        account: config?.steam ?? null,
                        allocate: displayHost.allocate,
                        register: (name, fn)=>bridge.register(name, fn),
                        answerHigh: high=>bridge.answerHigh(high),
                        environment: name=>Object.entries(/** @type {any} */ (
                            libraries['KERNEL32.dll'])?.[ENVIRONMENT_NOW]?.() ?? {})
                            .find(([variable])=>variable.toUpperCase() === name.toUpperCase())?.[1]
                        ?? null,
                        files: steamFilesOf(filesystem, volume),
                        divergence: config?.divergence, log: text=>trace(`steamclient: ${text}`) }),
                // Chromium's embedding API, answered by the host's own browser
                // rather than by the framework a program ships (libcef/).
                'libcef.dll': ({ createLibcefFunctions })=>createLibcefFunctions({ guest,
                    allocate: displayHost.allocate,
                    free: displayHost.free,
                    register: (name, fn)=>bridge.register(name, fn),
                    callGuest: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                    currentThread: callerThread,
                    commandLine: ()=>guest.wstr(
                        libraries['KERNEL32.dll'].GetCommandLineW.handler([]), 0x8000),
                    log: text=>trace(`libcef: ${text}`),
                    divergence: config?.divergence }),
                'USERENV.dll': ()=>createUserenvFunctions({
                    guest,
                    block: ()=>libraries['KERNEL32.dll'].GetEnvironmentStringsW.handler([]),
                    free: block=>libraries['KERNEL32.dll'].FreeEnvironmentStringsW
                        .handler([block]),
                    expand: (source, target, size)=>libraries['KERNEL32.dll']
                        .ExpandEnvironmentStringsW.handler([source, target, size]),
                    profile: folders.Profile,
                    setLastError: setError,
                }),
                'SensApi.dll': ({ createSensFunctions })=>createSensFunctions({ guest,
                    setLastError: setError }),

                'UXTHEME.dll': ({ createThemeFunctions })=>createThemeFunctions({
                    ...callers,
                    setLastError: setError, guest,
                    // A null theme means the system's own value, which user32
                    // answers; read when called, as the tables are still being
                    // built here.
                    user32: name=>libraries['USER32.dll']?.[name],
                    gdi32: name=>libraries['GDI32.dll']?.[name],
                    allocate: bytes=>heap.allocate(bytes),
                    release: address=>heap.free(address),
                    windows, divergence: config?.divergence,
                }),

                // The codec manager, with the drivers Windows installs: a sound
                // engine that keeps its effects ADPCM finds its decoder here.
                'MSACM32.dll': ({ createAcmFunctions })=>createAcmFunctions({
                    guest,
                    /** @param {number} entry @param {number[]} args @param {any} [thread] */
                    callGuest: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                    currentThread: callerThread,
                    divergence: config?.divergence,
                    codecs: ()=>acmCodecs,
                }),

                // The transport is the assembling caller's to supply and is absent
                // by default: this build has no network, and the entry points say
                // so rather than pretending a request failed for some other reason.
                // The library is published either way, because a program that
                // imports it and never uses it -- which is the common case -- must
                // still be able to load.
                // The proxy settings a browser reads, and a client that sends
                // nothing: WinINet's transport is the embedder's, WinHTTP has none.
                'WINHTTP.dll': ({ createWinhttpFunctions })=>createWinhttpFunctions({
                    ...callers,
                    guest, heap, setLastError: setError,
                    request: config?.http ?? null,
                    now: ()=>kernel.clock.wallClock(),
                    callGuest: call=>bridge.callGuest(call),
                    serviceThread,
                    divergence: config?.divergence }),
                'dhcpcsvc.dll': ({ createDhcpFunctions })=>createDhcpFunctions({ guest }),

                'WININET.dll': ({ createWininetFunctions })=>createWininetFunctions({
                    ...callers,
                    guest, setLastError: setError,
                    request: config?.http ?? null,
                    // The guest's wall clock, which a cookie's expiry is read
                    // against: the host's would disagree with what the
                    // program's own GetSystemTime says.
                    now: ()=>kernel.clock.wallClock(),
                    divergence: config?.divergence,
                }),

                'USER32.dll': ()=>({ ...createWindowFunctions({
                    onThreadEnd: kernel.onThreadEnd,
                    guest,
                    canWrite,
                    processId,
                    directory: windowDirectory,
                    // wvsprintfA reads a `va_list` window too, clamped the same way.
                    regionAt: address=>memory.find(address) ?? null,
                    handles,
                    queue,
                    windowService: (/** @type {typeof windowService} */ service)=>{
                        windowService = service;
                    },
                    // What GetSystemMetrics and EnumDisplaySettings answer with.
                    // The same screen GDI and the drawing layer are given: a
                    // program picks its mode from this and would otherwise be
                    // offered one the device it then creates does not have.
                    screen: config?.screen,
                    videoCard: card,
                    // The user's profile SystemParametersInfo keeps settings in.
                    registry: hive,
                    // The desktop's background where no window is, when the
                    // embedder gave it a picture rather than its colour.
                    desktopPicture: config?.desktop?.picture ?? null,
                    // The desktop's clock: what a window left is painted on the
                    // guest's clock, whatever the program's threads are doing.
                    later: createCallLater(/** @type {any} */ (kernel), 'desktop'),
                    dispatching,
                    // Every structure user32 reads or writes is laid out at
                    // the process's width (`user32/structs.js`).
                    pointerSize,
                    // One line per message a window procedure receives, under
                    // its own category and nothing at all when nobody asked: a
                    // program's calls say what it asked, never what it was told,
                    // and what it was told is where a device reset, a pause or a
                    // throttle is decided.
                    trace: message=>{
                        if (!journal.enabled('input.message', journal.Level.TRACE))
                        {
                            return;
                        }
                        journal.trace('input.message',
                            'hwnd=0x{0} msg=0x{1} wParam=0x{2} lParam=0x{3}',
                            message.hwnd.toString(16), message.message.toString(16),
                            message.wParam.toString(16), message.lParam.toString(16));
                    },
                    traceActivation: text=>{
                        if (journal.enabled('input.activate', journal.Level.TRACE))
                        {
                            journal.trace('input.activate', '{0}', text);
                        }
                    },
                    // Traced, a message goes by the road that says it.
                    goOn: (own, entry, args)=>(journal.enabled('input.message',
                        journal.Level.TRACE) ? null : bridge.goOn(own, entry, args)),
                    dispatch: (wndProc, message, thread, guarded)=>{
                        // The four arguments a window procedure declares, in
                        // order: at 64 bits a WPARAM widens as the UINT it is
                        // kept as, an LPARAM as the LONG (`callback.js`).
                        // A value a 64-bit caller passed that a dword does not
                        // say - a pointer past 2 GiB in an LPARAM, any past
                        // 4 GiB - goes whole (`paramsOf`).
                        /** @type {(number | bigint)[]} */
                        const args = [message.hwnd >>> 0, message.message >>> 0,
                            ...paramsOf(message)];
                        if (guarded)
                        {
                            return callGuarded({ entry: wndProc,
                                args: /** @type {any} */ (args), thread, failed: 0 });
                        }
                        const answer = bridge.callGuest({ entry: wndProc, args, thread });
                        const { wide } = message;
                        // An LRESULT a dword does not say, for the sender that
                        // asked to be told (`wholeAnswer`).
                        return wide === undefined ? answer : answer.then((
                            /** @type {number} */ value)=>{
                            const { high } = /** @type {{ high?: number }} */ (answer);
                            if (high !== undefined && high !== ((value | 0) < 0 ? 0xffffffff : 0))
                            {
                                recordAnswer(wide, BigInt(high) << 32n | BigInt(value >>> 0));
                            }
                            return value;
                        });
                    },
                    call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                    ...callers,
                    divergence: config?.divergence,
                    /** @param {number} id */
                    threadExists: id=>{
                        for (const thread of kernel.threads('walk'))
                        {
                            if ((thread.id >>> 0) === id
                                && thread.state !== kernel.ThreadState.TERMINATED)
                            {
                                return true;
                            }
                        }
                        return false;
                    },
                    // The processes OpenProcess finds, for AllowSetForegroundWindow.
                    /** @param {number} id */
                    processExists: id=>hasChildProcess(kernel, id),
                    setLastError: setError,
                    park: ()=>bridge.park(),
                    idle,
                    // The handles half of a wait that also watches the queue.
                    // Read at call time: the table it lives in is built below.
                    /** @param {number[]} args */
                    waitForObjects: args=>
                        libraries['KERNEL32.dll'].WaitForMultipleObjects.handler(args),
                    /**
                     * The thread's input joins the caller's handles as the last object.
                     * @param {number[]} args @param {number} thread @param {{ event?: any }} slot
                     */
                    waitForObjectsOrInput: (args, thread, slot)=>{
                        const event = slot.event ??= kernel.createEvent({ runOwned: true,
                            manualReset: false, name: `input ${thread}` });
                        kernel.resetEvent(event);
                        return /** @type {any} */ (libraries['KERNEL32.dll'])[WAIT_WITH_INPUT](
                            args, event);
                    },
                    /** @param {number} thread @param {any} event */
                    inputArrived: (thread, event)=>kernel.setEvent(event),
                    now: ()=>kernel.clock.virtualTime(),
                    timeNow: ()=>kernel.timeNow(),
                    created: config?.created ?? (()=>{}),
                    /** @param {number} instance @param {number} id */
                    loadString: (instance, id)=>modules.loadString?.(instance, id) ?? null,
                    /** @param {number} instance @param {number} type @param {number | string} name */
                    findResource: (instance, type, name)=>
                        modules.findResource?.(instance, type, name) ?? null,
                    /** @param {number} instance */
                    moduleBase: instance=>modules.moduleBase?.(instance) ?? 0,
                    // Where LoadImage reads a bitmap a program names by its file.
                    files: volume,
                    sectionFromDib: gdi.sectionFromDib,
                    // A bitmap resource made a bitmap for the display: CreateDIBitmap
                    // on a screen context, as LoadBitmap and LoadImage make one.
                    /** @param {number} info @param {number} bits */
                    bitmapFromDib: (info, bits)=>{
                        const CBM_INIT = 4;
                        const hdc = gdi.windowContext(0, null);
                        try
                        {
                            return gdi.table.CreateDIBitmap.handler(
                                [hdc, info, CBM_INIT, bits, info, 0]);
                        }
                        finally
                        {
                            gdi.table.ReleaseDC.handler([0, hdc]);
                        }
                    },
                    // Where the pointer is and what is held down. The input layer
                    // is above this one and cannot be imported from here, so both
                    // are handed down as thunks; a build without one answers what
                    // it answered before, which is that nothing is pressed.
                    cursor: config?.cursor,
                    whenCursorMoves: config?.whenCursorMoves,
                    whenTurns: listener=>void turning.push(listener),
                    // What user32's guest code reads lies in the program's memory.
                    userWords: config?.userWords,
                    timeStampMhz: config?.processorMhz,
                    // One the run's own thread writes too, where the memory is the run's.
                    wordsOver: (address, bytes)=>(memory.ramInRun()
                        ? memory.wordsOver(address, bytes) : null),
                    allocateCode: (bytes, faults)=>heap.allocateCode(bytes, faults),
                    compareExchangeU32: (address, expected, value)=>
                        memory.compareExchangeU32(address, expected, value),
                    keyState: config?.keyState,
                    // The same state in the other two forms a program reads it:
                    // the async low bit, which the read itself clears, and the
                    // whole 256-byte table GetKeyboardState fills.
                    asyncKeyState: config?.asyncKeyState,
                    keyboardState: config?.keyboardState,
                    // The cursor space a program declares with ClipCursor, handed
                    // down the same way and for the same reason: the input layer
                    // that scales pointer motion into it sits above this one.
                    clipCursor: config?.clipCursor,
                    modeSet: ()=>modeListeners.forEach(tellOne),
                    placeCursor: config?.placeCursor,
                    // Where SendInput's events go. The input layer owns the router
                    // and is above this one, so the thunk is handed down like the
                    // cursor's, and a build without one injects nothing.
                    sendInput: config?.sendInput,
                    // The picture the page shows as the program's cursor, handed up
                    // whenever user32's own state (ShowCursor's count, a null
                    // SetCursor) changes it. The same event the Direct3D device
                    // methods already emit through the graphics layer's cursor
                    // callback, so the page sees one cursor from two producers and
                    // the last report wins.
                    reportCursor: config?.reportCursor,
                    // Where a window's device context comes from. GDI owns the
                    // contexts and lives in this same module, so user32's GetDC is
                    // GDI's under the window's name: a program that takes a DC on
                    // its window to ask the display about itself must get one, or
                    // it reads a null context's answers as facts about the screen.
                    dc: ()=>gdi.windowDcs,
                    // The window manager's own painting -- frames, captions and
                    // the controls of the system classes -- through GDI's engine.
                    draw: gdi.draw,
                    // Regions are GDI objects; the update area is user32's.
                    /** @param {number} region */
                    regionBox: region=>gdi.regionBox(region),
                    /** @param {number} region @param {any} rect */
                    setRegion: (region, rect)=>gdi.setRegion(region, rect),
                    /** @param {number} region */
                    deleteRegion: region=>void gdi.table.DeleteObject.handler([region]),
                    // A bitmap's size, for a caret drawn in it and an icon made from it.
                    /** @param {number} bitmap */
                    bitmapSize: bitmap=>gdi.bitmapSize(bitmap),
                    // And its pixels, which an icon or a cursor made of it is drawn from.
                    /** @param {number} bitmap */
                    bitmapPixels: bitmap=>gdi.bitmapPixels(bitmap),
                    // The bitmaps GetIconInfo hands out, and CopyImage of a bitmap.
                    bitmapFromBits: gdi.bitmapFromBits,
                    copyBitmap: gdi.copyBitmap,
                    /** @param {number} handle */
                    deleteObject: handle=>gdi.table.DeleteObject.handler([handle]),
                    // Shows the desktop once a paint pass has finished. The
                    // graphics layer is above this one and is reached the way the
                    // drawing engine is: through what the assembling caller hands
                    // down, and only when it did.
                    present: dc=>config?.graphics?.presentDesktop?.(dc),
                    // The window procedure of a system class lives on this side,
                    // and a program that subclasses one still needs an address it
                    // can call through: a stub the bridge traps back to the handler.
                    /**
                     * @param {string} name
                     * @param {(message: { hwnd: number, message: number, wParam: number,
                     *     lParam: number }) => number | Promise<number>} handler
                     */
                    registerProcedure: (name, handler)=>bridge.register(name, {
                        argBytes: 16,
                        /** @param {number[]} args */
                        handler: ([hwnd, message, wParam, lParam])=>handler({
                            hwnd: hwnd >>> 0, message: message >>> 0,
                            wParam: wParam >>> 0, lParam: lParam >>> 0,
                        }),
                    }),
                    // A class name under the thread's activation context: a
                    // program with Common Controls 6 in its manifest makes
                    // version 6's Button (`actctx.js`).
                    windowClass: name=>activation.loaderApi.windowClass(name),
                    // A class's module is told apart by its handle: the
                    // program's own, user32's and any other loaded one.
                    moduleHandle: name=>/** @type {any} */ (modules.find(name))?.base ?? 0,
                    // A version 6 button's image list, by comctl32's measure:
                    // there is none before that library.
                    imageListSize: himl=>commonControls?.imageLists.sizeOf(himl) ?? null,
                    // The common controls are built-in classes of the window
                    // manager, built from the same host and drawing helpers its
                    // own system classes use: comctl32 owns their behaviour, not
                    // their registration.
                    registerControls: (controlHost, toolkit, register)=>{
                        videoWindows = {
                            controls: controlHost, register,
                            user: (name, args)=>libraries['USER32.dll'][name].handler(args),
                        };
                        controlKit = { controlHost, toolkit };
                        /**
                         * @param {string} name @param {any} record @param {any} message
                         * @param {unknown} [thread]
                         */
                        const controlled = (name, record, message, thread)=>
                            /** @type {any} */ (commonControls).procedures[name](record, message,
                                thread);
                        for (const definition of [
                            // Their code comes with the library, or with the first
                            // message of a window made without it.
                            ...COMMON_CONTROL_CLASSES.map(known=>({ ...known,
                                /** @param {any} record @param {any} message @param {unknown} thread */
                                procedure: (record, message, thread)=>(commonControls
                                    ? controlled(known.name, record, message, thread)
                                    : arrived('COMCTL32.dll', ()=>
                                        controlled(known.name, record, message, thread))) })),
                            ...createRichEditControls(controlHost, toolkit),
                            ...browserClasses(controlHost,
                                (hwnd, thread)=>ieframe.navigated(hwnd, thread))])
                        {
                            register(definition);
                        }
                    },
                    // A message box is a dialog on the program's own desktop;
                    // unattended, nobody is at it, and the box is put to
                    // whoever answers for the run instead.
                    /** @param {any} notice */
                    messageBox: notice=>(config?.unattended === true
                        ? answerUnattended({
                            kind: 'messagebox', title: notice.caption, text: notice.text,
                            buttons: notice.buttons.map((/** @type {any} */ button)=>
                                ({ ...button, default: button.id === notice.defaultButton })),
                        })
                        : null),
                    unattended: config?.unattended === true,
                    answer: answerUnattended,
                    faultReported: ()=>faultReported,
                    // A box that reports the program is going down goes to
                    // the page too: drawn in the guest, it may never reach the
                    // screen, and it is the one thing the person must read.
                    /** @param {any} notice */
                    fatal: notice=>config?.onProgramError?.(notice),
                    /** @param {string} text */
                    clipboard: text=>config?.onClipboard?.(text),
                    pasteboard,
                    say: (/** @type {string} */ text)=>trace(text),
                    note: (/** @type {string} */ text)=>journal.write('info', 'windows', '{0}', text),
                    // A CREATESTRUCT has to live where the guest can read it, and
                    // only for the length of the two messages that carry it.
                    /** @param {number} bytes */
                    allocate: bytes=>heap.allocate(bytes),
                    /** @param {number} address */
                    release: address=>heap.free(address),
                    /** @param {number} address */
                    block: address=>heap.block(address),
                }),
                // The process's DPI awareness, the one state shcore sets too.
                ...createDpiFunctions(dpi, { setLastError: setError,
                    ...callers,
                    isWindow: hwnd=>libraries['USER32.dll'].IsWindow.handler([hwnd]) === 1 }) }),

                'ADVAPI32.dll': ()=>({
                    ...createRegistryFunctions({
                        guest,
                        hive,
                        setLastError: setError,
                        // The performance-data keys stamp their block with the
                        // clocks the program reads itself, and name this machine.
                        /** @param {string} library @param {string} name @param {number[]} args */
                        system: (library, name, args)=>reached('KERNEL32.dll')(library)
                            ?.[name]?.handler(args),
                        computerName: COMPUTER_NAME,
                        // RegGetValue answers a REG_EXPAND_SZ expanded, against
                        // the process's environment as it is when asked.
                        /** @param {string} text */
                        expandEnvironment: text=>/** @type {any} */ (libraries['KERNEL32.dll'])
                            ?.[EXPAND_ENVIRONMENT]?.(text) ?? text,
                        // Where RegSaveKey writes a hive and RegLoadKey reads one.
                        files: volume,
                        // The run's file-security store, and how a path is made
                        // absolute to key it by.
                        security: fileSecurity,
                        /** @param {string} path */
                        resolvePath: path=>filesystem.resolve(path).path,
                        // A service's security by name is the service manager's.
                        services: ()=>/** @type {any} */ (libraries['ADVAPI32.dll'])
                            ?.[SERVICE_BY_NAME] ?? null,
                        divergence: config?.divergence,
                        // The events a change notification signals: kernel32's own.
                        events: {
                            /** @param {number} handle */
                            set: handle=>libraries['KERNEL32.dll'].SetEvent.handler([handle]) !== 0,
                            /** @param {number} handle */
                            reset: handle=>
                                libraries['KERNEL32.dll'].ResetEvent.handler([handle]) !== 0,
                        },
                        // A SID has to live where a program can compare it byte by byte.
                        /** @param {number} bytes */
                        allocate: bytes=>heap.allocate(bytes),
                    }),
                    ...createEventLogFunctions({
                        ...callers,
                        onThreadEnd: kernel.onThreadEnd,
                        guest,
                        setLastError: setError,
                        handles,
                        // A program's error event in the run's journal, as Event
                        // Viewer would show it: a runtime says there why it stops.
                        reportError: (source, id, strings)=>journal.error('eventlog',
                            '{0} event {1}: {2}', source, id, strings.join(' | ')),
                        // The logs and their sources are named in the registry,
                        // and a backup is a file of the volume.
                        hive,
                        files: volume,
                        now: ()=>Math.floor(kernel.clock.wallClock() / 1000),
                        computerName: COMPUTER_NAME,
                        setRegisters,
                        // An activity id is each thread's own.
                        currentThread: callerThread,
                    }),
                    ...createTokenFunctions({
                        guest,
                        windows: windows.major,
                        // Impersonation is the thread's, not the process's.
                        currentThread: callerThread,
                        // A pipe's client is the pipes' to know.
                        /** @param {number} handle */
                        pipeClient: handle=>/** @type {any} */ (
                            libraries['KERNEL32.dll'])[PIPE_CLIENT]?.(handle) ?? 'none',
                        // A service's descriptor is the service manager's.
                        /** @param {number} handle @param {number} wanted */
                        serviceSecurity: (handle, wanted)=>/** @type {any} */ (
                            libraries['ADVAPI32.dll'])[SERVICE_SECURITY]?.(handle, wanted) ?? null,
                        keySecurity: ()=>/** @type {any} */ (
                            libraries['ADVAPI32.dll'])[KEY_SECURITY],
                        setLastError: setError,
                        handles,
                        allocate: bytes=>heap.allocate(bytes),
                    }),
                    ...createServiceFunctions({
                        guest,
                        hive,
                        setLastError: setError,
                        divergence: config?.divergence,
                        // Credentials and performance instances are blocks the
                        // program frees through the library that gave them.
                        allocate: bytes=>heap.allocate(bytes),
                        release: address=>{
                            heap.free(address);
                        },
                        // A performance query's header is stamped with the
                        // clocks the program reads itself.
                        /** @param {string} library @param {string} name @param {number[]} args */
                        system: (library, name, args)=>reached('KERNEL32.dll')(library)
                            ?.[name]?.handler(args),
                        fileExists: path=>volume.stat(path)?.exists === true,
                        computerName: COMPUTER_NAME,
                        // The service the manager started this process for: COM's LocalService.
                        service: config?.service ?? null,
                        // The run's service control manager starts a service's process,
                        // once, as COM starts a class's LocalService (`ole32/remote.js`).
                        startService: (name, command)=>comHost.table.startService?.(
                            { command, service: name }, comHost.process) ?? null,
                        serviceRunning: name=>comHost.table.serviceRunning?.(name) === true,
                        call: (entry, args)=>bridge.callGuest({ entry, args,
                            thread: bridge.callerThread() }),
                    }),
                    ...createCryptoFunctions({
                        guest,
                        setLastError: setError,
                        divergence: config?.divergence,
                        // The providers are listed in the registry.
                        hive,
                        canWrite,
                        // A provider's handle is a pointer into its own memory.
                        allocate: bytes=>heap.allocate(bytes),
                        free: address=>heap.free(address),
                    }),
                    // There is one user, so a child started as whichever user a
                    // token names is started as that one: CreateProcess, the token
                    // dropped from the front of the arguments.
                    CreateProcessAsUserA: {
                        sig: 'BOOL CreateProcessAsUserA(HANDLE hToken, LPCSTR lpApplicationName, '
                            + 'LPSTR lpCommandLine, LPSECURITY_ATTRIBUTES lpProcessAttributes, '
                            + 'LPSECURITY_ATTRIBUTES lpThreadAttributes, BOOL bInheritHandles, '
                            + 'DWORD dwCreationFlags, LPVOID lpEnvironment, '
                            + 'LPCSTR lpCurrentDirectory, LPSTARTUPINFOA lpStartupInfo, '
                            + 'LPPROCESS_INFORMATION lpProcessInformation)',
                        /** @param {number[]} args */
                        handler: ([, ...args])=>
                            libraries['KERNEL32.dll'].CreateProcessA.handler(args),
                    },
                    CreateProcessAsUserW: {
                        sig: 'BOOL CreateProcessAsUserW(HANDLE hToken, LPCWSTR lpApplicationName, '
                            + 'LPWSTR lpCommandLine, LPSECURITY_ATTRIBUTES lpProcessAttributes, '
                            + 'LPSECURITY_ATTRIBUTES lpThreadAttributes, BOOL bInheritHandles, '
                            + 'DWORD dwCreationFlags, LPVOID lpEnvironment, '
                            + 'LPCWSTR lpCurrentDirectory, LPSTARTUPINFOW lpStartupInfo, '
                            + 'LPPROCESS_INFORMATION lpProcessInformation)',
                        /** @param {number[]} args */
                        handler: ([, ...args])=>
                            libraries['KERNEL32.dll'].CreateProcessW.handler(args),
                    },
                    // The one user's token, so CreateProcess with no attributes.
                    CreateProcessWithTokenW: {
                        sig: 'BOOL CreateProcessWithTokenW(HANDLE hToken, DWORD dwLogonFlags, '
                            + 'LPCWSTR lpApplicationName, LPWSTR lpCommandLine, '
                            + 'DWORD dwCreationFlags, LPVOID lpEnvironment, '
                            + 'LPCWSTR lpCurrentDirectory, LPSTARTUPINFOW lpStartupInfo, '
                            + 'LPPROCESS_INFORMATION lpProcessInformation)',
                        /** @param {number[]} args */
                        handler: ([, , app, command, flags, env, directory, startup, info])=>
                            libraries['KERNEL32.dll'].CreateProcessW.handler([app, command, 0,
                                0, 0, flags, env, directory, startup, info]),
                    },
                    // The one account by its name is started as itself; any other
                    // name is a logon that fails. Its password is not checked.
                    CreateProcessWithLogonW: {
                        sig: 'BOOL CreateProcessWithLogonW(LPCWSTR lpUsername, LPCWSTR lpDomain, '
                            + 'LPCWSTR lpPassword, DWORD dwLogonFlags, LPCWSTR lpApplicationName, '
                            + 'LPWSTR lpCommandLine, DWORD dwCreationFlags, LPVOID lpEnvironment, '
                            + 'LPCWSTR lpCurrentDirectory, LPSTARTUPINFOW lpStartupInfo, '
                            + 'LPPROCESS_INFORMATION lpProcessInformation)',
                        /** @param {number[]} args */
                        handler: ([user, domain, , , ...rest])=>{
                            // UNLEN characters and the terminator, in bytes.
                            const name = !user ? '' : guest.wstr(user, 257 * 2);
                            const where = !domain ? '' : guest.wstr(domain, 257 * 2);
                            const account = accountNamed(where && !name.includes('\\')
                                ? `${where}\\${name}` : name);
                            if (!account || account.name !== USER_NAME)
                            {
                                setError(ERROR_LOGON_FAILURE);
                                return 0;
                            }
                            if (!loggedOnSaid)
                            {
                                loggedOnSaid = true;
                                config?.divergence?.('CreateProcessWithLogonW',
                                    'the password is not checked');
                            }
                            const [app, command, flags, env, directory, startup, info] = rest;
                            return libraries['KERNEL32.dll'].CreateProcessW.handler([app, command,
                                0, 0, 0, flags, env, directory, startup, info]);
                        },
                    },
                }),

                'GDI32.dll': ()=>gdi.table,

                'ole32.dll': ({ createOleFunctions, createComObject })=>createOleFunctions({
                    guest,
                    now: ()=>kernel.clock.wallClock(),
                    // Another library's export, as it is when called -- the
                    // clipboard, accelerators and the GDI deletions a medium's
                    // release makes are user32's, gdi32's and kernel32's. The
                    // table is still being built here.
                    /** @param {string} library @param {string} name @param {number[]} args @param {any} [thread] */
                    system: (library, name, args, thread)=>{
                        const named = reached('KERNEL32.dll', 'USER32.dll', 'GDI32.dll');
                        const entry = named(library)?.[name];
                        if (!entry)
                        {
                            return null;
                        }
                        return thread ? bridge.answering(thread, ()=>entry.handler(args))
                            : entry.handler(args);
                    },
                    currentThread: callerThread,
                    heap,
                    // An HGLOBAL a memory stream stands on is kernel32's, whose
                    // table is still being built here.
                    globalMemory: ()=>/** @type {any} */ (libraries['KERNEL32.dll'])?.[GLOBAL_MEMORY],
                    registry: com,
                    taskAllocator,
                    divergence: config?.divergence,
                    vtables: comVtables,
                    hive,
                    // A server's path written REG_EXPAND_SZ names %SystemRoot% and
                    // the like, expanded against the process's variables.
                    environment: startingEnvironment,
                    // A docfile is a file on the volume, and an object a program
                    // saves into one answers GetClassID and Save on its own side.
                    files: volume,
                    /**
                     * @param {number} entry @param {(number | bigint)[]} args
                     * @param {unknown} [thread]
                     */
                    call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                    /**
                     * @param {number} entry @param {(number | bigint)[]} args
                     * @param {unknown} thread
                     */
                    guardedCall: (entry, args, thread)=>callGuarded({
                        entry, args, thread, failed: 0x80010105,
                        report: (code, at)=>config?.divergence?.('COM',
                            `exception 0x${code} at 0x${at} in a method called by another`
                            + ' process, answered RPC_E_SERVERFAULT'),
                    }),
                    ...callers,
                    // Read at call time: the table they live in is built above,
                    // but the object holding it is assigned after this literal.
                    libraries: {
                        /** @param {number} name */
                        load: name=>libraries['KERNEL32.dll'].LoadLibraryW.handler([name]),
                        /** @param {number} module */
                        free: module=>libraries['KERNEL32.dll'].FreeLibrary.handler([module]),
                        /** @param {number} name */
                        loadAnsi: name=>libraries['KERNEL32.dll'].LoadLibraryA.handler([name]),
                        /** @param {number} module @param {number} name */
                        procAddress: (module, name)=>
                            libraries['KERNEL32.dll'].GetProcAddress.handler([module, name]),
                    },
                    makeObject: createComObject,
                    // The run's class objects served out of process, and the
                    // hidden window each apartment takes other processes'
                    // calls through, as ole32's own does.
                    com: comHost,
                    // What a thread waiting on a call into another apartment
                    // runs meanwhile: what other threads sent it, and its paints.
                    whenModal: queue.whenModal,
                    modalPump: (/** @type {unknown} */ thread)=>bridge.answering(thread,
                        ()=>windowService.modalPump?.(thread) ?? 0),
                    apartmentWindow: {
                        // Made as the apartment's thread's, whoever the bridge
                        // has on the processor past the caller's awaits.
                        create: (handler, thread)=>(thread
                            ? bridge.answering(thread, ()=>apartmentWindow(handler))
                            : apartmentWindow(handler)),
                        /** @param {number} window @param {number} message */
                        post: (window, message)=>
                            libraries['USER32.dll'].PostMessageA.handler([window, message, 0, 0]),
                    },
                    offerMarshaler: marshaler=>{
                        objrefMarshaler = marshaler;
                    },
                    // What a failed call between processes said of itself
                    // crosses back through oleaut32's error-information slot.
                    // The thread is named, not asked of the bridge: these run
                    // after an await, when the call on the processor is
                    // another thread's.
                    errors: {
                        take: (/** @type {unknown} */ thread)=>{
                            const taken = errorSlots.get(thread) ?? 0;
                            errorSlots.delete(thread);
                            return taken;
                        },
                        set: (/** @type {number} */ pointer, /** @type {unknown} */ thread)=>
                            errorSlots.set(thread, pointer >>> 0),
                        create: out=>libraries['OLEAUT32.dll'].CreateErrorInfo.handler([out]),
                    },
                    // A user-marshal routine that cannot carry what it is handed
                    // raises the way the generated code it is called from expects.
                    raise: code=>raiseRpc(code),
                    raiseLater: (code, thread)=>raiseRpcLater(code, thread),
                    // A wait that serves the apartment while it waits: user32's
                    // and kernel32's own calls, read when made.
                    waits: {
                        messages: (thread, count, list, timeout, wakeMask, waitAll)=>
                            bridge.answering(thread, ()=>libraries['USER32.dll']
                                .MsgWaitForMultipleObjects.handler(
                                    [count, list, waitAll, timeout, wakeMask])),
                        objects: (thread, count, list, waitAll, timeout)=>
                            bridge.answering(thread, ()=>libraries['KERNEL32.dll']
                                .WaitForMultipleObjects.handler(
                                    [count, list, waitAll, timeout])),
                        peek: (thread, message)=>bridge.answering(thread, ()=>
                            libraries['USER32.dll'].PeekMessageW.handler([message, 0, 0, 0, 1])),
                        translate: (thread, message)=>bridge.answering(thread, ()=>
                            libraries['USER32.dll'].TranslateMessage.handler([message])),
                        dispatch: (thread, message)=>bridge.answering(thread, ()=>
                            libraries['USER32.dll'].DispatchMessageW.handler([message])),
                        postQuit: (thread, code)=>bridge.answering(thread, ()=>
                            libraries['USER32.dll'].PostQuitMessage.handler([code])),
                        tickCount: ()=>libraries['KERNEL32.dll'].GetTickCount.handler([]),
                        lastError: thread=>bridge.answering(thread, ()=>
                            libraries['KERNEL32.dll'].GetLastError.handler([])),
                    },
                    strings: {
                        allocate: bytes=>/** @type {number} */ (lent(bytes, at=>
                            libraries['OLEAUT32.dll'].SysAllocStringByteLen.handler(
                                [at, bytes.length]))),
                    },
                    createSafeArray: (vt, bounds)=>/** @type {number} */ (lent(
                        new Uint8Array(Uint32Array.from(bounds.flatMap(bound=>
                            [bound.elements, bound.lower >>> 0])).buffer),
                        at=>libraries['OLEAUT32.dll'].SafeArrayCreate.handler(
                            [vt, bounds.length, at]))),
                    // A drop target hangs on a window, which user32 knows, and is
                    // the window's property as well.
                    /** @param {number} window */
                    isWindow: window=>libraries['USER32.dll'].IsWindow.handler([window]) === 1,
                    windowProperty: {
                        set: (window, name, value)=>
                            libraries['USER32.dll'].SetPropA.handler([window, name, value]),
                        remove: (window, name)=>
                            libraries['USER32.dll'].RemovePropA.handler([window, name]),
                    },
                    // A BSTR or a SAFEARRAY a PROPVARIANT holds is oleaut32's to
                    // copy and to free, in its own layout.
                    bstr: {
                        copy: bstr=>libraries['OLEAUT32.dll'].SysAllocString.handler([bstr]),
                        free: bstr=>libraries['OLEAUT32.dll'].SysFreeString.handler([bstr]),
                    },
                    safeArray: {
                        copy: (array, out)=>
                            libraries['OLEAUT32.dll'].SafeArrayCopy.handler([array, out]),
                        destroy: array=>libraries['OLEAUT32.dll'].SafeArrayDestroy.handler([array]),
                    },
                }),

                'RPCRT4.dll': ({ createRpcFunctions })=>createRpcFunctions({
                    guest,
                    divergence: config?.divergence,
                    /** @param {number} bytes */
                    allocate: bytes=>heap.allocate(bytes),
                    /** @param {number} address */
                    free: address=>{
                        heap.free(address);
                    },
                    // A MIDL proxy/stub DLL's runtime: its generated code is
                    // called and calls back, raises through the guest's own
                    // exception chain, registers in the hive every library
                    // writes, and sends interface pointers as ole32's OBJREFs.
                    runtime: {
                        call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                        guardedCall: (entry, args, thread)=>callGuarded({
                            entry, args, thread, failed: 0x80010105,
                            report: (code, at)=>config?.divergence?.('COM',
                                `exception 0x${code} at 0x${at} in a method called by another`
                                + ' process, answered RPC_E_SERVERFAULT'),
                        }),
                        ...callers,
                        register: (name, fn)=>bridge.register(name, { ...fn, lastError: false }),
                        raise: code=>raiseRpc(code),
                        raiseLater: (code, thread)=>raiseRpcLater(code, thread),
                        hive,
                        modulePath,
                        marshaler: ()=>objrefMarshaler,
                    },
                    // An interface of MIDL's generated stubs, served and
                    // called between processes through the run's table: the
                    // stub runs on the thread that listens, and a call that
                    // fails is raised on the thread that made it.
                    midl: {
                        call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                        guardedCall: (entry, args, thread)=>callGuarded({
                            entry, args, thread, failed: 0x80010105,
                            report: (code, at)=>config?.divergence?.('RPC',
                                `exception 0x${code} at 0x${at} in a stub called by another`
                                + ' process, answered RPC_S_CALL_FAILED'),
                        }),
                        ...callers,
                        raise: code=>raiseRpc(code),
                        raiseLater: (code, thread)=>raiseRpcLater(code, thread),
                        table: comHost.table,
                        process: comHost.process,
                    },
                }),

                'OLEAUT32.dll': ({ createAutomationFunctions })=>createAutomationFunctions({
                    errorSlots,
                    guest,
                    heap,
                    // A date written without a year is in this one.
                    systemTimeMs: ()=>kernel.clock.wallClock(),
                    divergence: config?.divergence,
                    // A type library is a file a program loads and an object it
                    // registers, so automation reads the volume, publishes through
                    // the same vtables COM uses and writes the same hive.
                    files: volume,
                    vtables: comVtables,
                    hive,
                    /** @param {number} entry @param {(number | bigint)[]} args @param {unknown} [thread] */
                    call: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                    ...callers,
                    // A picture is drawn and made with GDI and user32's calls.
                    gdi32: name=>libraries['GDI32.dll']?.[name],
                    user32: name=>libraries['USER32.dll']?.[name],
                }),
            });

            // shfolder.dll is a forwarder and nothing else: the two exports it
            // has are shell32's folder calls under another library's name, so a
            // program that linked against this small library gets the same answers
            // as one that linked against shell32 directly.
            lazyLibraries.patch('USER32.dll', user32=>{
                user32.MsgWaitForMultipleObjectsEx = signed(
                    'DWORD MsgWaitForMultipleObjectsEx(DWORD nCount, '
                        + 'const HANDLE *pHandles, DWORD dwMilliseconds, DWORD dwWakeMask, '
                        + 'DWORD dwFlags)',
                    apcs.user32.MsgWaitForMultipleObjectsEx, -1);
            });

            // ole32 answers the error-information calls oleaut32 does, the
            // same calls on the same per-thread state: either library's
            // SetErrorInfo is the other's GetErrorInfo.
            // The active-object calls are oleaut32's exports, and ole32 has
            // none of them; they live with ole32's running object table,
            // which is what they register in.
            const ACTIVE_OBJECT = ['RegisterActiveObject', 'RevokeActiveObject', 'GetActiveObject'];
            /** @type {Record<string, any>} */
            const activeObject = {};
            lazyLibraries.patch('ole32.dll', ole32=>{
                for (const name of ACTIVE_OBJECT)
                {
                    activeObject[name] = ole32[name];
                    delete ole32[name];
                }
                for (const name of ['CreateErrorInfo', 'GetErrorInfo', 'SetErrorInfo'])
                {
                    ole32[name] = libraries['OLEAUT32.dll'][name];
                }
            });
            lazyLibraries.patch('OLEAUT32.dll', oleaut32=>{
                void libraries['ole32.dll'];
                Object.assign(oleaut32, activeObject);
            });

            // The programs the system folder holds and this engine provides,
            // each a routine of one library of its own (`programs/table.js`).
            lazyLibraries.define(PROGRAMS_LIBRARY, ()=>createProgramFunctions({
                /** @param {string} library */
                exports: library=>arrived(library, each=>each),
                ...callers,
                callGuest: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                /** @param {number} bytes */
                allocate: bytes=>heap.allocate(bytes),
                /** @param {number} address */
                free: address=>heap.free(address),
                guest,
                machine64,
                /** @param {string} layer */
                need: layer=>config?.onLayerNeeded?.(layer),
                // Only the server started by the installation can join its link once.
                serveCustomActions: async thread=>{
                    const at = msiAt;
                    msiAt = null;
                    if (at === null)
                    {
                        return 1;
                    }
                    return arrived('MSI.dll', msi=>msi[SERVE_CUSTOM_ACTIONS](at, thread));
                },
                divergence: config?.divergence,
            }));

            // The Windows Runtime's library came with Windows 8: on 7 and XP
            // a program that looks for it finds none, as there. The .NET
            // Framework 4.8 loads it where it is and then requires all of it.
            if (windows.major < 10)
            {
                delete libraries['combase.dll'];
            }

            // The reference the process holds to keep its host alive is the
            // shell core's, and shell32's Explorer reference is the same one:
            // never shlwapi's own export.
            /** @type {Record<string, any>} */
            const processReference = {};
            lazyLibraries.patch('SHLWAPI.dll', shlwapi=>{
                for (const name of ['GetProcessReference', 'SetProcessReference'])
                {
                    processReference[name] = shlwapi[name];
                    delete shlwapi[name];
                }
            });
            lazyLibraries.patch('SHELL32.dll', shell32=>{
                void libraries['SHLWAPI.dll'];
                shell32.SHGetInstanceExplorer = processReference.GetProcessReference;
                shell32.SHSetInstanceExplorer = processReference.SetProcessReference;
            });

            // The shell's core came with Windows 8.1, and took over shlwapi's
            // strings, registry, streams, thread references and COM helpers
            // and shell32's application identity: shlwapi and shell32 forward
            // those names to it, so each is one entry under both libraries. A
            // Windows before it has none, and a program that looks finds none.
            if (windows.major < 10)
            {
                delete libraries['SHCORE.dll'];
            }
            else
            {
                lazyLibraries.patch('SHCORE.dll', shcore=>{
                    void libraries['SHLWAPI.dll'];
                    Object.assign(shcore, processReference);
                    for (const name of SHCORE_FROM_SHLWAPI)
                    {
                        shcore[name] ??= libraries['SHLWAPI.dll'][name];
                    }
                    for (const name of SHCORE_FROM_SHELL32)
                    {
                        shcore[name] ??= libraries['SHELL32.dll'][name];
                    }
                    for (const name of Object.keys(shcore))
                    {
                        if (shcore[name] === undefined)
                        {
                            delete shcore[name];
                        }
                    }
                });
            }

            // The .NET shim is part of the system from Windows 7 on, and the
            // .NET Framework 4's setup there installs only its implementation,
            // mscoreei.dll, which it forwards to (A247). XP has none of its
            // own: a Framework's setup brings the file - and where the volume
            // holds a Framework 4 without it (one installed on 7, mounted in
            // an XP bottle), the engine's stands in, with the install root 7
            // keeps for it.
            const netFramework = 'SOFTWARE\\Microsoft\\.NETFramework';
            const installRoot = ()=>{
                const key = hive.open(/** @type {any} */ (hive.root(HKEY_LOCAL_MACHINE)),
                    netFramework);
                const value = key ? hive.getValue(key, 'InstallRoot') : null;
                const end = value ? value.data.indexOf(0) : -1;
                return value ? decodeAnsi(value.data.subarray(0,
                    end < 0 ? value.data.length : end)) || null : null;
            };
            // A 64-bit process's runtime is the Framework64 one, as its view of
            // the registry names it.
            const frameworkRoot = pointerSize === 8 ? 'C:\\WINDOWS\\Microsoft.NET\\Framework64\\'
                : 'C:\\WINDOWS\\Microsoft.NET\\Framework\\';
            // Decided when the table is first asked for, not here: the
            // bottle's files and registry are laid down after the layers are
            // made, and before any library is.
            let shimDecided = false;
            const standShim = ()=>{
                if (shimDecided)
                {
                    return;
                }
                shimDecided = true;
                if (windows.major < 6
                    && (filesOnly.stat('C:\\WINDOWS\\system32\\mscoree.dll')?.exists === true
                        || filesOnly.stat(`${(installRoot() ?? frameworkRoot).replace(/\\?$/, '\\')}`
                            + 'v4.0.30319\\mscoreei.dll')?.exists !== true))
                {
                    return;
                }
                if (installRoot() === null)
                {
                    // Furnished, as the machine's own: an installation's
                    // registry that names another replaces it.
                    Object.assign(hive.setValue(hive.create(/** @type {any} */ (
                        hive.root(HKEY_LOCAL_MACHINE)), netFramework).key, 'InstallRoot',
                    REG_SZ, encodeAnsi(`${frameworkRoot}\0`)), { furnished: true });
                }
                const kernel32 = libraries['KERNEL32.dll'];
                /** @param {string} text @param {(at: number) => any} use */
                const withAnsi = async(text, use)=>{
                    const at = heap.allocate(text.length + 1);
                    guest.writeAnsi(at, text);
                    try
                    {
                        return await use(at);
                    }
                    finally
                    {
                        heap.free(at);
                    }
                };
                lazyLibraries.define('mscoree.dll', ({ createMscoreeFunctions })=>({
                    ...createMscoreeFunctions({
                        guest,
                        allocate: bytes=>heap.allocate(bytes),
                        allocateCode: bytes=>heap.allocateCode(bytes),
                        installRoot,
                        windowsDirectory: ()=>'C:\\WINDOWS',
                        exists: path=>volume.stat(path)?.exists === true,
                        loadLibrary: path=>withAnsi(path, at=>kernel32.LoadLibraryA.handler([at])),
                        procAddress: (module, name)=>(typeof name === 'number'
                            ? kernel32.GetProcAddress.handler([module, name])
                            : withAnsi(name, at=>kernel32.GetProcAddress.handler([module, at]))),
                        exitProcess: code=>kernel32.ExitProcess.handler([code]),
                        divergence: config?.divergence,
                    }),
                    // Its export 142, which has no name, is kernel32's.
                    GetVersionExW: kernel32.GetVersionExW }));
            };
            lazyLibraries.define('SHFOLDER.dll', ()=>({
                SHGetFolderPathA: libraries['SHELL32.dll'].SHGetFolderPathA,
                SHGetFolderPathW: libraries['SHELL32.dll'].SHGetFolderPathW,
            }));

            // msimg32.dll is gdi32's blending under another name, its exports
            // forwarded there as Windows forwards them: a program that linked
            // AlphaBlend from it draws with gdi32's GdiAlphaBlend.
            lazyLibraries.define('MSIMG32.dll', ()=>({
                AlphaBlend: libraries['GDI32.dll'].GdiAlphaBlend,
                GradientFill: libraries['GDI32.dll'].GdiGradientFill,
                TransparentBlt: libraries['GDI32.dll'].GdiTransparentBlt,
            }));

            // olepro32.dll is oleaut32's pictures, fonts, colours and property
            // frames under another name, every export forwarded there: an MFC
            // application imports them from it by number.
            lazyLibraries.define('OLEPRO32.dll', ({ OLEPRO32_ORDINALS })=>Object.fromEntries(
                Object.values(OLEPRO32_ORDINALS)
                    .map(name=>[name, libraries['OLEAUT32.dll'][name]])));

            // timeGetTime answers the milliseconds GetTickCount answers, off the
            // same clock and with the same wrap -- timeBeginPeriod changes nothing
            // here -- so where GetTickCount is the guest's own read of the clock
            // block, timeGetTime is the same routine: a frame loop reads it tens of
            // times a frame, each a crossing into the host for one dword. Its
            // handler stays for a build with no block to read.
            lazyLibraries.patch('WINMM.dll', library=>{
                const ticks = libraries['KERNEL32.dll'].GetTickCount;
                if (ticks?.guest)
                {
                    library.timeGetTime = {
                        ...library.timeGetTime, guest: ticks.guest,
                        // And at 64 bits where GetTickCount's routine is.
                        ...ticks.guestLong ? { guestLong: true } : {},
                    };
                }
            });

            // SleepEx(0, FALSE) is Sleep(0), and answered where Sleep's guest code
            // answers it (`sync-guest.js`): the entry is the alertable waits', the word
            // it reads the process functions'.
            const sleep = libraries['KERNEL32.dll'].Sleep;
            const sleepEx = libraries['KERNEL32.dll'].SleepEx;
            if (sleep?.guestEx && sleepEx)
            {
                libraries['KERNEL32.dll'].SleepEx = {
                    ...sleepEx,
                    guest: (/** @type {any} */ builder)=>sleep.guestEx(builder, sleepEx),
                    guestLong: true,
                };
            }

            // The waits whose exports are the alertable ones' or a set's: on one object they
            // are answered where WaitForSingleObject is.
            const waitInGuest = /** @type {any} */ (libraries['KERNEL32.dll'])[WAIT_IN_GUEST];
            for (const name of ['WaitForSingleObjectEx', 'WaitForMultipleObjects',
                'WaitForMultipleObjectsEx'])
            {
                const entry = libraries['KERNEL32.dll'][name];
                libraries['KERNEL32.dll'][name] = { ...entry, ...waitInGuest(name, entry) };
            }

            // The runtime before msvcrt, built from it: the same entries under the
            // same names, and its own few beside them.
            // As msvcrt stood before its second names: what crtdll is made from.
            /** @type {Record<string, any>} */
            let msvcrtFirst = {};
            lazyLibraries.define('CRTDLL.dll', ()=>{
                void libraries['msvcrt.dll'];
                return createCrtdllFunctions(msvcrtFirst);
            });
            // msvcrt's second names for what it has, the locale forms above
            // all, before the runtimes built over it take its table.
            lazyLibraries.patch('msvcrt.dll', msvcrt=>{
                msvcrtFirst = { ...msvcrt };
                addSecondNames(msvcrt, MSVCRT_SECOND_NAMES);
            });
            // Visual C++ 2005's, likewise, with the names that runtime added.
            // imagehlp, the older library dbghelp grew out of: the same
            // functions under the names it had then.
            lazyLibraries.define('IMAGEHLP.dll', ({ createImageCertificateFunctions })=>({
                ...Object.fromEntries(Object.entries(libraries['DBGHELP.dll'])
                    .filter(([name])=>IMAGEHLP_EXPORTS.has(name))),
                // A PE file's certificate table, through the file a handle names.
                ...createImageCertificateFunctions({ guest, setLastError: setError, ...callers,
                    fileOf: handle=>{
                        try
                        {
                            return handles.resolve(handle, 'file') ?? null;
                        }
                        catch {
                            return null;
                        }
                    },
                    files: volume }),
            }));
            lazyLibraries.define('MSVCR80.dll', ()=>createMsvcr80Functions(libraries['msvcrt.dll'],
                { guest, setRegisters,
                    // What calls the program's invalid-parameter handler.
                    callGuest: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                    currentThread: callerThread }));
            // And its C++ library, over that runtime's operator new and delete.
            lazyLibraries.define('MSVCP80.dll', ()=>createMsvcp80Functions(libraries['MSVCR80.dll'],
                { guest,
                    ...floatResults ? { fpu: floatResults } : {} }));
            // Visual C++ 2003's: msvcrt's functions and the filter its DLLs
            // start under, and the C++ library's strings, laid out as 2005's.
            // The universal runtime of Visual C++ 2015 on, over 2005's: the same
            // functions, reached through the entries its headers call instead.
            // C99's maths reads the control words it rounds by, and `_except1` puts
            // back the x87 one the caller had.
            const maths = {
                ...floatResults ? { fpu: { ...floatResults,
                    ...Object.fromEntries(Object.entries(config?.fpu ?? {}).filter(([name])=>
                        ['controlWord', 'setControlWord', 'statusWord', 'clearExceptions', 'mxcsr',
                            'setMxcsr'].includes(name))) } } : {},
                ...cpuRegisters.readXmm && cpuRegisters.writeXmm
                    ? { readXmm: cpuRegisters.readXmm, writeXmm: cpuRegisters.writeXmm } : {},
            };
            lazyLibraries.define('ucrtbase.dll', ()=>createUcrtbaseFunctions(
                libraries['MSVCR80.dll'], {
                    guest,
                    ...callers,
                    commandLine: {
                        narrow: ()=>libraries['KERNEL32.dll'].GetCommandLineA.handler([]),
                        wide: ()=>libraries['KERNEL32.dll'].GetCommandLineW.handler([]),
                    },
                    ...maths, setRegisters,
                    callGuest: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                    currentThread: callerThread,
                }));
            // Visual C++ 2015 on keeps the exception machinery and the memory
            // routines in vcruntime140, and a 64-bit build's compressed C++
            // tables' handler in vcruntime140_1.
            lazyLibraries.define('VCRUNTIME140.dll', ()=>({
                ...Object.fromEntries(VCRUNTIME_EXPORTS
                    .filter(name=>Object.hasOwn(libraries['msvcrt.dll'], name))
                    .map(name=>[name, libraries['msvcrt.dll'][name]])),
                // std::exception's message and typeid's names, ucrtbase's too.
                .../** @type {any} */ (libraries['msvcrt.dll'])[UNIVERSAL_CXX] ?? {},
                .../** @type {any} */ (libraries['msvcrt.dll'])[UNIVERSAL_EH] ?? {},
            }));
            if (cxx64)
            {
                lazyLibraries.define('VCRUNTIME140_1.dll', ()=>({
                    __CxxFrameHandler4: cxx64.table.__CxxFrameHandler4,
                }));
            }
            // Visual C++ 2008's: the 2005 runtime's table under its own name,
            // with its own invalid-parameter handler, and the C++ library over
            // it, whose string is laid out as 2005's. A program whose setup put
            // no copy in the bottle finds them here, as on a Windows the
            // redistributable was installed on.
            lazyLibraries.define('MSVCR90.dll', ()=>createMsvcr80Functions(libraries['msvcrt.dll'],
                { guest, setRegisters, library: 'MSVCR90.dll',
                    callGuest: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                    currentThread: callerThread }));
            lazyLibraries.define('MSVCP90.dll', ()=>createMsvcp80Functions(libraries['MSVCR90.dll'],
                { guest,
                    ...floatResults ? { fpu: floatResults } : {} }));
            // Visual C++ 2013's, which many programs of 2013 to 2016 ask for: the
            // C runtime, and of its C++ library what the headers do not hold.
            lazyLibraries.define('MSVCR120.dll', ()=>createMsvcr120Functions(
                libraries['msvcrt.dll'], { guest, setRegisters, ...maths,
                    ...callers,
                    kernel32: ()=>libraries['KERNEL32.dll'],
                    callGuest: (entry, args, thread)=>bridge.callGuest({ entry, args, thread }),
                    currentThread: callerThread }));
            const cxxHost = (/** @type {string} */ library)=>({ guest,
                ...callers,
                addressOf: (/** @type {string} */ name)=>
                    modules.find(library)?.addressOf?.(name) ?? 0,
                kernel32: ()=>libraries['KERNEL32.dll'],
                kernel32Address: (/** @type {string} */ name)=>
                    modules.find('KERNEL32.dll')?.ownAddressOf?.(name) ?? 0,
                allocateCode: (/** @type {number} */ bytes)=>heap.allocateCode(bytes),
                wallNow: ()=>kernel.wallNow(),
                setRegisters, ...floatResults ? { fpu: floatResults } : {} });
            lazyLibraries.define('MSVCP120.dll', ({ createMsvcp120Functions })=>
                createMsvcp120Functions(libraries['MSVCR120.dll'], cxxHost('MSVCP120.dll')));
            // 2015's C++ library and those after it, over the same functions of the C
            // runtime: a heap, threads and files the universal runtime has too.
            lazyLibraries.define('MSVCP140.dll', ({ createMsvcp140Functions })=>
                createMsvcp140Functions(libraries['MSVCR120.dll'], cxxHost('MSVCP140.dll')));
            lazyLibraries.define('MSVCR71.dll', ()=>({ ...libraries['msvcrt.dll'],
                ...sequenceOf(libraries['msvcrt.dll'], 'MSVCR71.dll'),
                __CppXcptFilter: libraries['msvcrt.dll']._XcptFilter }));
            lazyLibraries.define('MSVCP71.dll', ()=>createMsvcp80Functions(libraries['MSVCR71.dll'],
                { guest,
                    ...floatResults ? { fpu: floatResults } : {} }));
            // Visual C++ 6's C++ library, which Windows itself carries: its
            // strings are shared by count, as that compiler's headers inline.
            lazyLibraries.define('MSVCP60.dll', ()=>createMsvcp60Functions(
                libraries['msvcrt.dll'], {
                    guest,
                    addressOf: name=>modules.find('MSVCP60.dll')?.addressOf?.(name) ?? 0,
                    divergence: config?.divergence,
                }));

            // Added after the rest because it is built from them: nearly everything
            // ntdll exports is a second name for a function another library already
            // publishes, and it has to be the same entry rather than a second
            // implementation. The heap is the clearest case -- kernel32's owns the
            // process-heap handle and the tag on every block, so a separate one
            // would reject the very handle GetProcessHeap hands out.
            lazyLibraries.define('ntdll.dll', ()=>createNtdllFunctions({
                pointerSize,
                guest,
                kernel32: libraries['KERNEL32.dll'],
                pool: threadPool.native,
                dllNotifications: modules.dllNotifications,
                ...callers,
                processShutdown,
                crt: libraries['msvcrt.dll'],
                guardedCall: callGuarded,
                exportAddress: (/** @type {string} */ library, /** @type {string} */ name)=>
                    /** @type {any} */ (modules.find(library))?.addressOf?.(name) ?? 0,
                teb: ()=>callerThread()?.tebAddress ?? 0,
                processBlock: ()=>config?.processBlock?.() ?? 0,
                imageInformation: ()=>config?.imageInformation?.() ?? null,
                currentThread: callerThread,
                lastErrorOf,
                arena: lowArena,
                setRegisters,
                windows,
                handleType: (/** @type {number} */ handle)=>kernel.handles.typeOf(handle),
                handleAccess: (/** @type {number} */ handle)=>kernel.handles.access(handle),
                handleFlags: (/** @type {number} */ handle)=>kernel.handles.flags(handle),
                visitHandles: kernel.handles.visit,
                processId,
                processorName: config?.processorName,
                // The name the run's namespace keeps for the object a handle opens.
                namedObjectName: (/** @type {number} */ handle)=>
                    runObjects.nameOf(kernel.handles.resolve(handle)),
                pipeName: (/** @type {number} */ handle)=>pipes.objectName(handle),
                processOf: (/** @type {number} */ handle)=>
                    (kernel.handles.typeOf(handle) === 'process'
                        ? kernel.handles.resolve(handle, 'process') : null),
                askChild,
                processes: runProcesses,
                // Whether a debugger hears a process, by what its debugger
                // records: this one's from the ear its parent keeps, a child's
                // from this process's own record of it (`debug-events.js`).
                debugState: (/** @type {any} */ child)=>(child ? {
                    debugged: Boolean(child.debugged),
                    object: child.debugged?.object ?? null,
                    inherit: !child.noDebugInherit,
                } : {
                    debugged: debuggerNow() !== null,
                    object: config?.debugger?.object?.() ?? null,
                    inherit: !(config?.debugger?.noInherit?.() ?? false),
                }),
                openDebugObject: (/** @type {any} */ object)=>
                    kernel.handles.open('debug-object', object),
                // The program's path or a child's, and as the object manager names it.
                imagePath: (/** @type {any} */ child = null)=>{
                    const win32 = child ? String(child.imagePath ?? '') : modules.imagePath();
                    return { win32, native: nativePathOf(win32) ?? win32 };
                },
                divergence: config?.divergence,
                advapi32: libraries['ADVAPI32.dll'],
                processors,
            }));
            // Every process has it, and it is made of kernel32's, msvcrt's and
            // advapi32's entries as they stand now, before the patches below.
            void libraries['ntdll.dll'];

            // The table-based unwind ntdll exports and kernel32 forwards to it:
            // the function-table lookup, the virtual unwind, the unwind to a
            // target, the register capture and the run-time tables. RaiseException
            // and the filter stay kernel32's; __C_specific_handler is msvcrt's.
            if (seh64)
            {
                for (const name of ['RtlLookupFunctionEntry', 'RtlVirtualUnwind', 'RtlUnwindEx',
                    'RtlCaptureContext', 'RtlAddFunctionTable', 'RtlDeleteFunctionTable',
                    'RtlPcToFileHeader', 'RtlInstallFunctionTableCallback'])
                {
                    libraries['ntdll.dll'][name] = /** @type {any} */ (seh64.table)[name];
                }
                // kernel32 exports it at 64 bits alone, in every Windows that has them.
                libraries['KERNEL32.dll'].RtlCompareMemory =
                    libraries['ntdll.dll'].RtlCompareMemory;
                // The growable tables are ntdll's alone, from Windows 8 on: a
                // JIT that finds none installs a callback range instead.
                const growable = ['RtlAddGrowableFunctionTable', 'RtlGrowFunctionTable',
                    'RtlDeleteGrowableFunctionTable'];
                for (const name of growable)
                {
                    if (windows.major > 6 || (windows.major === 6 && windows.minor >= 2))
                    {
                        libraries['ntdll.dll'][name] = /** @type {any} */ (seh64.table)[name];
                    }
                    delete libraries['KERNEL32.dll'][name];
                }
            }

            // kernelbase.dll, where Windows keeps what kernel32 forwards to and
            // what is newer than it (VirtualAlloc2): a program that loads it
            // by name and asks it for a function -- an allocator looking for
            // VirtualAlloc2 -- finds kernel32's entries, one implementation
            // under the two names. It came with Windows 7.
            if (windowsNumber(windows) >= 6.1)
            {
                lazyLibraries.define('KERNELBASE.dll', ()=>libraries['KERNEL32.dll']);
            }

            // advapi32 exports the walk over the registry's time zones, which
            // Windows keeps beside the zone rules in kernelbase: one entry.
            libraries['ADVAPI32.dll'].EnumDynamicTimeZoneInformation =
                libraries['KERNEL32.dll'].EnumDynamicTimeZoneInformation;

            // powrprof's CallNtPowerInformation is the system call under its
            // own name: one entry, the same levels and statuses.
            lazyLibraries.patch('ntdll.dll', ntdll=>{
                ntdll.NtPowerInformation = powerInformation({ guest,
                    processors: processors.count(), mhz: config?.processorMhz ?? PROCESSOR.mhz });
            });

            // A class's server is made when the class is first not found: a program
            // may ask for one by its CLSID without loading the library.
            // One whose code does not come is a class not registered, said.
            com.whenMissing(clsid=>lazyLibraries.bringClass(clsid)?.catch(error=>
                config?.divergence?.('COM', `the server of ${clsid} did not come: ${error.message}`,
                    'loss')) ?? null);

            const api = {
                /**
                 * The guest's memory as the handlers read and write it, for a
                 * layer beside this one (sound, input) to read and write the same.
                 */
                guest,
                /** Has a library's code brought; null where it is here (`lazy-libraries.js`). */
                bring: lazyLibraries.bring,
                /** How many exports each library has, null for one not made yet. */
                exportCounts: ()=>Object.fromEntries(Object.keys(libraries).map(name=>{
                    const made = lazyLibraries.peek(name);
                    return [name, made ? Object.keys(made).length : null];
                })),
                /** @returns {Record<string, Record<string, any>>} library name -> its exports */
                libraries: ()=>{
                    standShim();
                    return libraries;
                },

                /**
                 * A program started as this process's CreateProcess would start
                 * it, for a tool that runs one in the program's bottle (ngen,
                 * regedit): the child's process id, or null when the line names
                 * no image. Its handles are not kept: nothing here waits on it.
                 *
                 * @param {string} line
                 */
                launch: line=>{
                    const made = spawner.launch('', line, 0);
                    if (!made)
                    {
                        return null;
                    }
                    kernel.handles.close(made.handle);
                    kernel.handles.close(made.threadHandle);
                    return made.id;
                },

                /**
                 * Kernel events by handle, for a library that hands one to the
                 * program or sets one the program gave it (DXGI's swap chain
                 * frame latency object, IDXGIDevice2::EnqueueSetEvent).
                 */
                events: ()=>({
                    /** @param {{ manualReset: boolean, signalled: boolean }} options */
                    create: ({ manualReset, signalled })=>kernel.handles.open('event',
                        kernel.createEvent({ handleOwned: true, manualReset, signalled })),
                    /** @param {number} handle */
                    set: handle=>{
                        // A stale handle is the program's mistake.
                        eventSignals.set(handle);
                    },
                }),

                /**
                 * The NT handles a DXGI resource made shared is named by
                 * (IDXGIResource1::CreateSharedHandle): kernel objects of the
                 * type Windows gives them, each naming a share's key, closed
                 * and duplicated as any handle.
                 */
                sharedHandles: ()=>({
                    /** @param {number} key */
                    open: key=>kernel.handles.open(SHARED_RESOURCE_HANDLE, { key }),
                    /** @param {number} handle @returns {number | null} */
                    resolve: handle=>{
                        try
                        {
                            return kernel.handles.resolve(handle, SHARED_RESOURCE_HANDLE).key;
                        }
                        catch (e){
                            void e;
                            return null;
                        }
                    },
                }),

                /**
                 * The process's variables as they are now, as SetEnvironmentVariable
                 * left them: what the loader reads PATH from.
                 *
                 * @returns {Record<string, string>}
                 */
                environment: ()=>/** @type {any} */ (libraries['KERNEL32.dll'])?.[ENVIRONMENT_NOW]?.()
                    ?? {},

                /**
                 * The names Windows always maps out of the system directory.
                 *
                 * Whoever assembles the process needs this to decide whether a
                 * file beside the program wins over the table we synthesised: it
                 * does for everything except these, and never for these.
                 *
                 * @returns {string[]}
                 */
                knownDlls: ()=>[...KNOWN_DLLS],

                /**
                 * The libraries answered from this table even where the
                 * program brought its own: DirectX's setup library, which a
                 * disc carries beside its redistributable and an installer
                 * loads from there -- the copy installs DirectX over the
                 * system's and asks for a restart, where this one answers
                 * that everything is in place; and the Visual C++ 2005
                 * runtime, whose calls the engine's own copy serves as guest
                 * code where a program's copy is one more runtime for the
                 * translator to carry. And
                 * Chromium's embedding framework, whose browser is the host's,
                 * and the Steam client's library, answered for the signed-in account.
                 *
                 * @returns {string[]}
                 */
                runtimes: ()=>['DSETUP.dll', 'MSVCR80.dll', 'libcef.dll',
                    steamClientDll(pointerSize)],

                /**
                 * The Visual C++ runtimes a bottle's own copy goes before.
                 *
                 * @returns {typeof RUNTIME_PAIRS}
                 */
                runtimePairs: ()=>RUNTIME_PAIRS,

                /**
                 * The libraries with a table here that are not Windows' own but a
                 * redistributable a setup installs -- the D3DX helpers -- so a
                 * bottle may carry them where it carries no copy of Windows' own.
                 * A copy beside the program's executable is loaded in place of the
                 * table; one an installation put in system32 is not, as for every
                 * name with a table (`libraryCandidates`): two of one library in a
                 * process -- the installed D3DX compiling an effect the engine's is
                 * then asked to read -- is a format neither side shares.
                 *
                 * @returns {string[]}
                 */
                redistributables: ()=>[
                    ...RUNTIME_PAIRS.flatMap(({ c, cxx, kept })=>(kept ? [cxx] : [c, cxx])),
                    ...D3DX9_VERSIONS.map(version=>`d3dx9_${version}.dll`),
                    ...Array.from({ length: 11 }, (_, i)=>`d3dx10_${33 + i}.dll`),
                    ...D3DX11_VERSIONS.map(version=>`d3dx11_${version}.dll`)],

                /**
                 * What an undecorated export of a library is, when nothing else
                 * says: `'cdecl'` for the C runtime family, `'stdcall'` for the rest.
                 *
                 * By name rather than by table, because the question is asked
                 * about libraries this build does not have as well as the ones
                 * it does.
                 *
                 * @param {string} library  As an import descriptor names it.
                 * @returns {'cdecl' | 'stdcall'}
                 */
                libraryConvention: library=>CDECL_LIBRARIES.test(library) ? 'cdecl' : 'stdcall',

                /**
                 * Tells an image as the loader does: each routine -- its TLS
                 * callbacks, then its entry point -- in turn on `thread`, once
                 * the call that asked has suspended, each inside a frame of the
                 * loader's that takes whatever it raises and ends that routine
                 * with 0.
                 *
                 * @param {{ routines: number[], base: number, reason: number,
                 *     reserved: number, thread: any }} image
                 * @returns {Promise<number>}
                 */
                callEntryPoint: image=>callEntryPoint(image),

                /**
                 * Whether another thread is inside the loader lock.
                 *
                 * @param {any} thread
                 */
                loaderLockTaken: thread=>{
                    const lock = loaderLock();
                    const owner = lock === null ? 0 : guest.u32(lock.address
                        + CRITICAL_SECTION.at(pointerSize).OwningThread);
                    return owner !== 0 && owner !== thread?.id >>> 0;
                },

                /**
                 * Runs `work` with the loader lock held by `thread`, as Windows' loader
                 * holds it across a library's load and unload: a thread starting or
                 * ending meanwhile waits in its walk of the libraries (`thread-calls.js`).
                 *
                 * @template T @param {any} thread @param {() => T | Promise<T>} work
                 * @returns {Promise<T>}
                 */
                underLoaderLock: async(thread, work)=>{
                    const lock = loaderLock();
                    if (lock === null)
                    {
                        return work();
                    }
                    await bridge.callGuest({ entry: lock.enter, args: [lock.address], thread });
                    try
                    {
                        return await work();
                    }
                    finally
                    {
                        await bridge.callGuest({ entry: lock.leave, args: [lock.address], thread });
                    }
                },

                /**
                 * The activation contexts as the loader uses them: the process
                 * default from the program's manifest, a library's own, and
                 * where a context puts a DLL (`actctx.js`).
                 */
                activationContexts: ()=>activation.loaderApi,

                gdi: ()=>surfaceDcs,

                /**
                 * The libraries an assembly the engine's store holds carries in
                 * a version of their own, beside system32's of the same name:
                 * Common Controls 6's comctl32. The loader binds one where an
                 * activation context puts the name in that assembly.
                 *
                 * @returns {Record<string, () => Record<string, any>>}
                 */
                /**
                 * The C runtime's heap, made now if it is not yet: at the same
                 * point of every process's start, whichever of its modules a
                 * process builds or loads - its malloc's guest code is bound to
                 * it, and where it lies shifts every block the program takes.
                 */
                runtimeHeap: ()=>crtHeap(),
                /**
                 * Runs `place` - a system module's exports made - with what its
                 * exports allocate taken from the engine's span (`placingDepth`).
                 *
                 * @template T @param {() => T} place @returns {T}
                 */
                placing: place=>{
                    placingDepth++;
                    try
                    {
                        return place();
                    }
                    finally
                    {
                        placingDepth--;
                    }
                },
                faces: ()=>({ 'COMCTL32.dll': lazyLibraries.face('COMCTL32.dll',
                    ()=>/** @type {any} */ (commonControls).assembly) }),

                /**
                 * Which ordinal is which export, for the libraries that have them.
                 *
                 * A library is imported by ordinal or by name, and some are only
                 * ever imported by number -- there is no name in the descriptor to
                 * fall back on. Whoever synthesises a module has to be told, because
                 * an ordinal it assigns itself is not the one the program compiled
                 * against.
                 *
                 * @returns {Record<string, Record<number, string>>}
                 */
                ordinals: ()=>withOwnOrdinals({
                    'WINMM.dll': WINMM_ORDINALS,
                }),

                /**
                 * Where the guest's messages come from. The input layer posts here,
                 * and so does whoever is driving the machine.
                 */
                queue: ()=>queue,

                /**
                 * Puts text on the clipboard from outside, as a paste on the page
                 * does: the next GetClipboardData for a text format answers with
                 * it, until a program empties the clipboard or the host pastes
                 * again.
                 *
                 * @param {string} text
                 */
                paste: text=>{
                    pasteboard.text = text;
                    pasteboard.version++;
                },

                /**
                 * Moves every open wave device's play cursor.
                 *
                 * Called by whoever drives the machine, on its own schedule, because
                 * nothing inside the guest will: the cursor advances only while a
                 * winmm entry point is running, and a program waiting for a buffer
                 * by spinning on WHDR_DONE in its own header calls nothing at all.
                 * Without this that wait cannot end.
                 */
                waveTick: ()=>winmm.tick(),

                /**
                 * Only a loaded filter graph needs the loop to read the film
                 * clock and the sound still queued at every turn.
                 */
                get videoTick(){
                    return quartz?.tick;
                },

                /** The registry, whose contents outlive the process (§9). */
                registry: ()=>runHive,

                /**
                 * Whether the registry came from a process before this one,
                 * filled already: what a save or an installation would put
                 * into a fresh hive is in it, and newer.
                 */
                registryInherited: ()=>inheritedHive !== null,

                /** The Steam client's process id this process listed, or 0. */
                steamClient: ()=>steamClientId,

                // The running thread's last error, for whoever is tracing. A
                // program reports a code long after the call that produced it has
                // returned, and without this nothing ties the two together.
                // Zero when there is no thread to ask: a call that ends its own
                // thread is still on the stack when this is read, and a thread that
                // has gone has no last error rather than an unknown one.
                lastError: ()=>{
                    const thread = kernel.currentThread();
                    return thread ? lastErrorOf(thread) : 0;
                },

                /**
                 * Where a COM class is registered. Whoever implements an interface
                 * -- graphics, audio -- puts its factory here, and a guest reaches
                 * it through CoCreateInstance like any other.
                 */
                com: ()=>com,

                /**
                 * CoCreateInstance as a program calls it, guest pointers in and
                 * the HRESULT out: how another layer makes an object a class
                 * names, the program's own registered class included (a
                 * DirectSound buffer's effects).
                 *
                 * @param {number} clsid @param {number} outer @param {number} context
                 * @param {number} iid @param {number} out
                 * @returns {number | Promise<number>}
                 */
                createInstance: (clsid, outer, context, iid, out)=>arrived('ole32.dll', ole32=>
                    ole32.CoCreateInstance.handler([clsid, outer, context, iid, out])),

                /**
                 * Installs a driver in the Audio Compression Manager: a codec another
                 * layer implements, found by a program that enumerates the drivers as
                 * it finds Windows' own.
                 *
                 * @param {import('./msacm32/functions.js').AcmCodec} codec
                 */
                installAcmCodec: codec=>{
                    acmCodecs.push(codec);
                },

                /**
                 * The one allocator the whole process draws from.
                 *
                 * Handed out because a layer that puts bytes where a guest will
                 * read them -- a sound buffer it locks and writes through -- has to
                 * take them from the same free list as everything else, or two
                 * allocators hand out the same address.
                 */
                heap: ()=>heap,
                /** Synchronous parsers can use a contiguous file in place. */
                withFile: withVolumeFile,
                /**
                 * `use` on a file of the volume read into a block of that heap,
                 * held until what `use` answers settles (`vfs.js` withHeldFile):
                 * how a layer above reads a file a system library reads into the
                 * process, where its reader must await another call.
                 *
                 * @template T
                 * @param {string} path @param {(bytes: Uint8Array) => T | Promise<T>} use
                 */
                withHeldFile: (path, use)=>withHeldFile(volume, { heap, guest }, path, use),
                /**
                 * The loader mapped and bound an image at `base`: kernel32
                 * watches its copy-on-write pages from now on (A248).
                 *
                 * @param {number} base @param {string} [path]
                 */
                imageMapped: (base, path = undefined)=>{
                    /** @type {any} */ (libraries['KERNEL32.dll'])?.[IMAGE_MAPPED]?.(base);
                    faultWatch?.mapped(base, path);
                },
                /**
                 * A block of the process heap, as HeapAlloc(GetProcessHeap())
                 * gives one: what a system library hands a program to free with
                 * HeapFree. Zero when there is no room.
                 *
                 * @param {number} bytes
                 */
                processHeapAllocate: bytes=>processHeapAllocate(bytes),
                /**
                 * Asked before the program is refused memory: blocks it let go of that are
                 * still read by another thread are waited for and freed, and whether any was.
                 *
                 * @param {() => boolean} ask
                 */
                whenHeapFull(ask){
                    heapReturns.push(ask);
                },
                /**
                 * Sets the calling thread's last error, as SetLastError does:
                 * for a layer outside win32 whose calls a program checks with
                 * GetLastError, as it does WGL's.
                 *
                 * @param {number} code
                 */
                setLastError: code=>setError(code),
                /** Views of files: how many were mapped, waited for their bytes, or failed. */
                mappings: ()=>({ ...mappings, shared: system?.sharedViews?.diagnostics() }),
                /**
                 * The last files CreateFile and NtCreateFile would not open, each
                 * with the error and what was asked: a program that goes silent or
                 * blank where a file of its own failed to open says nothing else.
                 */
                refusedOpens: refusedOpens.lines,

                /**
                 * This process's pipe handles and what is at the other end: a
                 * reader that never sees the pipe broken is a handle onto the
                 * other end still open somewhere, and this says how many.
                 */
                pipes: ()=>pipes.describe(),

                /**
                 * Which threads are parked on a completion port, and for how long.
                 *
                 * A program whose workers are all waiting for a packet looks exactly
                 * like an idle one from outside -- nothing runs, and nothing says
                 * why. This is the difference, and reading it is also what notices a
                 * wait long enough to be a completion somebody forgot to post.
                 */
                ioCompletionWaits: ()=>ports.snapshot(),
                /** Dequeues of completion ports the host answered: how many took a packet,
                 * were told there is none, or waited. */
                ioDequeues: ()=>ports.dequeued(),

                /**
                 * What every open wave device is doing.
                 *
                 * The same difference as above, for sound: a program stopped
                 * because a buffer never came back is inside its own wait, and from
                 * outside the machine merely looks slow.
                 */
                waveDevices: ()=>winmm.diagnostics(),
                /** The thread those devices call back on: whether it exists, and what it is doing. */
                waveThread: ()=>waveNotices.diagnostics(),
                /** The multimedia timers: each one's period and how far behind it is. */
                multimediaTimers: ()=>mmTimers.diagnostics(),
                /** The WASAPI streams: rate, buffer, released and played, how room was asked for. */
                wasapiStreams: ()=>mmDevApi?.streams() ?? null,
                /**
                 * How many sections were entered and left without crossing into
                 * the host, and how many crossings the contended ones cost.
                 */
                criticalSections: ()=>critical.diagnostics(),
                /** Waits, sets and releases the guest handed over, by call and why. */
                guestRefusals: ()=>refusals.diagnostics(),
                /** HeapAlloc and HeapFree the guest handed over, by why and how long. */
                heapHanded: ()=>heapHanded.diagnostics(),
                fileReads: ()=>fileReads.diagnostics(),
                fileRows: ()=>fileRows.diagnostics(),
                /** The guest reads files by itself, or not: a diagnosis. @param {boolean} on */
                fileRowsOn: on=>{
                    fileRows.turn(on);
                    streamRows?.turn(on);
                },
                /** The C runtime's calls the guest handed over, by why. */
                crtHanded: ()=>crtHanded.diagnostics(),
                /** The program rests: what can be let go of meanwhile, a little. */
                rests: ()=>allocator.giveBackOld?.(),
                /** A turn of the run begins: what the program changed with no call is seen. */
                turns: ()=>{
                    for (let at = 0; at < turning.length; at++)
                    {
                        turning[at]();
                    }
                },
                /** The run's constant tables this process made, read from the cache and kept. */
                runTables: ()=>tables.figures(),
                /** Calls across processes this one sends, runs and has waiting. */
                comChannel: ()=>lazyLibraries.peek('ole32.dll')?.[COM_DIAGNOSTICS]?.() ?? null,

                /**
                 * What the program's message loop is pumping, and what it is
                 * waiting for.
                 *
                 * A loop that spends a third of every frame waiting is waiting for
                 * one particular thing, and a count of messages does not say which.
                 */
                messages: ()=>queue.diagnostics(),
                /** What was drawn with GDI on render targets (`gdi32/target-draws.js`). */
                targetDraws: ()=>gdi.targetDraws(),

                /**
                 * Which messages a window procedure is still inside.
                 *
                 * The same difference again, for the message loop: a procedure that
                 * does not return stops the thread that pumps the queue and with it
                 * the whole program, and the call log cannot show it -- a call is
                 * written when it answers, so the one holding everything is the one
                 * missing.
                 */
                /** Every top-level window's rectangle, as the program declared it. */
                windows: ()=>windowService.list(),
                /** The screen's size in the display mode set now, as SM_CXSCREEN answers. */
                screenSize: ()=>(config?.screen
                    ? { width: config.screen.width, height: config.screen.height } : null),
                /** The top-level window a window draws into, for its surface. @param {number} hwnd */
                windowSurfaceOf: hwnd=>windowService.surfaceOf?.(hwnd) ?? null,
                /** The top-level windows bottom to top, for the screen to be composed of. */
                windowSurfaces: ()=>windowService.surfaces?.() ?? [],
                /**
                 * Whether a window and every ancestor of it is shown, as the
                 * desktop shows what is presented into it; false for no window.
                 *
                 * @param {number} hwnd
                 */
                windowShown: hwnd=>windowService.shownWindow?.(hwnd) ?? false,
                /** @param {number} hwnd */
                windowExists: hwnd=>windowService.windowExists(hwnd),
                /** The window the program is active through, as GetForegroundWindow answers. */
                activeWindow: ()=>windowService.active(),
                /**
                 * Tells the window the program activated, now and as it moves; 0 while there is
                 * none and `activeWindow` answers by which windows are shown.
                 *
                 * @param {(hwnd: number) => void} listener
                 */
                whenActivationMoves: listener=>windowService.whenActivationMoves?.(listener),

                /**
                 * One of user32's functions by name, for a layer that calls it
                 * on the program's windows as the system's own libraries do: a
                 * full-screen Direct3D device on its focus window.
                 *
                 * @param {string} name
                 */
                user32: name=>libraries['USER32.dll']?.[name],

                /**
                 * Whether the application has been told it is no longer the
                 * active one (WM_ACTIVATEAPP(0)) and not told otherwise since:
                 * what DirectDraw's exclusive mode is lost on.
                 */
                applicationDeactivated: ()=>windowService.deactivated(),

                /** Has `listener` told each time the display's mode is set, whoever sets it.
                 * @param {() => void} listener */
                onModeSet: listener=>void modeListeners.push(listener),

                /**
                 * How many times the application has been told it is no longer
                 * the active one: a caller that asks only when a program next
                 * calls it still learns of a deactivation that came and went.
                 */
                applicationDeactivations: ()=>windowService.deactivations(),
                /** Whether each page there may be written, by its protection: what a system
                 * probes an out-pointer for. */
                writable,

                /**
                 * One event of the mouse or the keyboard as the device reported
                 * it, from the input layer: WM_INPUT for a program that registered
                 * for raw input, and nothing for one that did not.
                 *
                 * @param {import('./user32/rawinput.js').RawInputEvent} report
                 */
                rawInput: report=>windowService.rawInput(report),

                /**
                 * DirectInput 8 taking the mouse (usage 2) or the keyboard (6):
                 * the device registered for raw input to its hidden window, as
                 * the program's GetRegisteredRawInputDevices then sees it.
                 *
                 * @param {number} usage @param {number} flags @param {unknown} [thread]
                 */
                claimRawInput: (usage, flags, thread)=>
                    windowService.claimRawInput?.(usage, flags, thread) ?? 0,
                /** @param {number} usage */
                releaseRawInput: usage=>windowService.releaseRawInput?.(usage),

                /**
                 * A call its parent makes in this process (`cross-process.js`),
                 * made with this process's own kernel32 between its turns.
                 *
                 * @param {import('./kernel32/cross-process.js').CrossCall} call
                 */
                answerCall: (/** @type {any} */ call)=>kernel.outside(()=>serveCall(call, {
                    table: /** @type {any} */ ({ ...libraries['KERNEL32.dll'],
                        NtQueryInformationProcess:
                            libraries['ntdll.dll']?.NtQueryInformationProcess,
                        NtQueryInformationThread:
                            libraries['ntdll.dll']?.NtQueryInformationThread,
                        NtUnmapViewOfSection: libraries['ntdll.dll']?.NtUnmapViewOfSection,
                        [DEBUG_ATTACH]: { handler: debugAttached },
                        [DEBUG_BREAK]: { handler: breakIn },
                        .../** @type {any} */ (libraries['KERNEL32.dll'])?.[VIRTUAL_MEMORY]
                            ?.served }),
                    modules: ()=>loadedModules(modules.list?.() ?? []),
                    allocate: bytes=>allocator.allocate(bytes),
                    free: address=>{
                        allocator.free(address);
                    },
                    guest,
                })),

                /**
                 * Ends this process from outside, as TerminateProcess does: with
                 * the code, its threads stopped where they are, and no library
                 * told. The run sees the code at its next turn.
                 *
                 * @param {number} code
                 */
                terminate(code){
                    if (exitCode !== null)
                    {
                        return;
                    }
                    ending = true;
                    exitCode = code >>> 0;
                    processEnded();
                },

                /**
                 * An event a child this process debugs reported, answered with
                 * the status its debugger continued it with (`debug-events.js`).
                 *
                 * @param {any} child
                 * @param {import('./kernel32/debug-events.js').DebugReport} report
                 * @returns {Promise<number>}
                 */
                debugEvent: (child, report)=>/** @type {any} */ (debuggerSide)
                    .deliver(child, report),

                /**
                 * A child run beside this process has exited: its record takes the
                 * exit code -- what GetExitCodeProcess and a later wait read --
                 * and every thread waiting on it wakes with its wait's answer.
                 *
                 * @param {any} child @param {number} code
                 */
                childExited(child, code){
                    kernel.processes.finish(child, code);
                    // What CreateProcess held for it and it never took.
                    dropUnclaimed(child.inheritedHandles);
                    debuggerSide?.exited(child);
                    jobEvents?.exited(child, code);
                    // A thread whose timed wait ran out has gone on, to
                    // whatever it waits on now.
                    const waiters = (child.waiters ?? []).filter(
                        (/** @type {any} */ waiter)=>waiter.live?.() ?? true);
                    child.waiters = [];
                    for (const { thread, result, settle } of waiters)
                    {
                        kernel.wake(thread, settle ? settle() : result);
                    }
                },

                /**
                 * Places a window as the system would, telling the program with a
                 * move and a size. What a fullscreen device does to the window it
                 * presents into: the picture is the mode's size, and a window left
                 * at its old size has the program clipping its cursor to a corner
                 * of it.
                 *
                 * @param {number} hwnd @param {number} x @param {number} y
                 * @param {number} width @param {number} height
                 * @param {{ announce?: boolean }} [how]
                 */
                placeWindow: (hwnd, x, y, width, height, how)=>
                    windowService.place(hwnd, x, y, width, height, how),

                /**
                 * Makes a window the one a full-screen device presents into,
                 * its frame taking no room, before the device places it.
                 *
                 * @param {number} hwnd
                 */
                coverWindow: hwnd=>windowService.cover(hwnd),

                /**
                 * One window's client rectangle on the screen, or null for a
                 * handle that names no window: GetClientRect's size at
                 * ClientToScreen's origin, for the callers outside this layer that
                 * answer a size a program asked for as zero -- a back buffer, whose
                 * zero means exactly this -- or place a picture inside the window.
                 *
                 * @param {number} hwnd
                 */
                clientRect: (/** @type {number} */ hwnd)=>windowService.clientRect(hwnd),

                windowProcedures: ()=>dispatching.map(held=>({
                    hwnd: `0x${held.hwnd.toString(16)}`,
                    message: `0x${held.message.toString(16)}`,
                    forMs: held.at ? Date.now() - held.at : 0,
                })),

                /**
                 * A processor exception the running thread took, offered to the
                 * handlers it registered. Null when it is not one a program can
                 * be handed; otherwise settles with where the thread goes on --
                 * or with null once nothing took it, for the machine to stop on
                 * the fault as it always has. A handler that finds its catch
                 * sends the thread on by itself, and then this never settles.
                 *
                 * @param {{ vector: number, eip: number, errorCode: number | null,
                 *           eflags: number, eax?: number, edx?: number, stack?: number }} fault
                 * @returns {Promise<any> | null}
                 */
                dispatchFault(fault){
                    if (faultWatch?.fault(fault))
                    {
                        // cold: it stands, every thread of it, for whoever looks at it.
                        return new Promise(()=>{});
                    }
                    // A 64-bit process's handlers are found through its images'
                    // unwind tables, not the chain at FS:[0]: the registers at
                    // the fault are the block's whole 64-bit state, RIP the
                    // faulting instruction, and the dispatcher walks from there.
                    if (seh64)
                    {
                        if (!kernel.currentThread() || !seh64.claims(fault.vector))
                        {
                            return null;
                        }
                        const faultContext = seh64.captureContext();
                        faultContext.rip = fault.vector === 3 ? wholeAddress(fault.eip - 1)
                            : fault.eip;
                        return seh64.onFault(fault, faultContext).then(result=>(result.handled
                            ? result.continuation ?? null : null));
                    }
                    if (pointerSize === 8 || !kernel.currentThread() || fault.stack === undefined
                        || !seh.claims(fault.vector))
                    {
                        return null;
                    }
                    const registers = {
                        ...Object.fromEntries(
                            registerNames.map(name=>[name, cpuRegisters.read(name)])),
                        eax: fault.eax ?? 0,
                        edx: fault.edx ?? 0,
                        esp: fault.stack,
                        // A breakpoint is reported at the instruction, not after
                        // it, as the system reports one.
                        eip: fault.vector === 3 ? fault.eip - 1 >>> 0 : fault.eip,
                        eflags: fault.eflags,
                    };
                    return seh.onFault(fault, registers).then(result=>(result.handled
                        ? bridge.continueAt(/** @type {Record<string,
                            number>} */ (result.registers))
                        : null));
                },

                /**
                 * Where a thread's start routine returns to, the main thread's
                 * included: its answer ends the thread as ExitThread would.
                 */
                threadReturn: ()=>threadReturnAddress(),

                /** Set once the guest has asked to terminate. */
                exitCode: ()=>exitCode,
            };

            current = api;
            return api;
        },

        /** @returns {import('../../system/contract.js').ModuleDiagnostics} */
        diagnostics(){
            // Each library's exports, null for one not made: counting would make it.
            const counts = current?.exportCounts() ?? {};
            return {
                name: 'win32',
                version: '0.2.0',
                status: current ? 'ready' : 'created',
                metrics: {
                    // Each that reads the program's memory apart: a page that is out leaves out one
                    // figure of a report (`core.js`).
                    libraries: counts,
                    // An assembly's own version of a library is an image of its
                    // own beside system32's of the same name, so a count of the
                    // images is the libraries and these.
                    faces: current ? Object.keys(current.faces()) : [],
                    implemented: Object.values(counts)
                        .reduce((/** @type {number} */ total, count)=>total + (count ?? 0), 0),
                    get ioCompletionWaits(){
                        return current ? current.ioCompletionWaits() : [];
                    },
                    get waveDevices(){
                        return current ? current.waveDevices() : [];
                    },
                    get waveThread(){
                        return current ? current.waveThread() : null;
                    },
                    get multimediaTimers(){
                        return current ? current.multimediaTimers() : null;
                    },
                    get wasapiStreams(){
                        return current ? current.wasapiStreams() : null;
                    },
                    get criticalSections(){
                        return current ? current.criticalSections() : null;
                    },
                    get guestRefusals(){
                        return current ? current.guestRefusals() : null;
                    },
                    get runTables(){
                        return current ? current.runTables() : null;
                    },
                    get com(){
                        return current ? current.comChannel() : null;
                    },
                    get messages(){
                        return current ? current.messages() : {};
                    },
                    // Apart from the queues' other figures, which a report leaves out
                    // as too many and too deep.
                    get looks(){
                        return current ? current.messages().looks : null;
                    },
                    get targetDraws(){
                        return current ? current.targetDraws() : null;
                    },
                    // What is left of the one arena everything the guest is handed
                    // comes out of. A program sizes its own caches from this, so a
                    // layer that takes from it and never gives back does not merely
                    // leak -- it tells the program to stop keeping things.
                    get heap(){
                        return current ? current.heap().diagnostics() : null;
                    },
                    get heapHanded(){
                        return current ? current.heapHanded() : null;
                    },
                    get ioDequeues(){
                        return current ? current.ioDequeues() : null;
                    },
                    get crtHanded(){
                        return current ? current.crtHanded() : null;
                    },
                    get fileReads(){
                        return current ? current.fileReads() : null;
                    },
                    get fileRows(){
                        return current ? current.fileRows() : null;
                    },
                    get heapReserve(){
                        return current ? current.heap().reserve() : null;
                    },
                    get mappings(){
                        return current ? current.mappings() : null;
                    },
                    get refusedOpens(){
                        return current ? current.refusedOpens() : [];
                    },
                    get exitCode(){
                        return current ? current.exitCode() : null;
                    },
                },
                whole: ()=>({
                    // Every block of the heap and every frame of the space.
                    get guestHeld(){
                        return current ? current.heap().heldBy() : null;
                    },
                    // Of all the handles, the pipes'; every window, and the messages each is in.
                    get pipes(){
                        return current ? current.pipes() : [];
                    },
                    get windows(){
                        return current ? current.windows() : [];
                    },
                    get windowProcedures(){
                        return current ? current.windowProcedures() : [];
                    },
                }),
            };
        },

        async dispose(){
            leaveViews();
            leaveViews = ()=>{};
            leaveChanges();
            leaveChanges = ()=>{};
            leaveWindows();
            leaveWindows = ()=>{};
            leaveTable();
            leaveTable = ()=>{};
            leaveNames();
            leaveNames = ()=>{};
            try
            {
                leaveNetwork();
            }
            finally
            {
                leaveNetwork = ()=>{};
                leaveBytes();
                leaveBytes = ()=>{};
                current = null;
            }
        },
    };
}

/** One graph's worth, for the boundary check and for a test that builds this layer alone. */
export const win32Module = createWin32Module();
