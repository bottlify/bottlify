/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { throughGuestHandler, toFrameHandler4 } from './lib/eh-tables.mjs';

/**
 * Builds the compiled fixtures under test/fixtures from their sources in
 * test/fixtures/src.
 *
 * These are the programs whose shape only a compiler produces -- exception
 * tables, funclets, the frames `__try` and `try` push -- so they are compiled
 * rather than assembled by hand. The compiler is clang targeting the MSVC ABI
 * and the linker is lld: the tables they emit are the ones the Windows C
 * runtime reads, and neither needs Microsoft's own toolchain or libraries.
 * Nothing links a C runtime; the imports each program makes are listed below
 * and turned into import libraries here, so a fixture calls exactly what it
 * names.
 *
 * The executables are committed, so a test run needs none of this: run it
 * after changing a source, with clang, lld-link and llvm-dlltool on the PATH.
 * `/Brepro` keeps the output byte-identical from one build to the next. Named
 * fixtures alone are built when names are given. An x86-64 fixture is built
 * for x86_64-pc-windows-msvc against import libraries of its own, at the
 * linker's default base above 4 GiB, which the loader moves below it. An
 * x86-64 C++ fixture is compiled to assembly first, so its exception tables
 * can be rewritten before it is assembled (`lib/eh-tables.mjs`): into the
 * form `__CxxFrameHandler4` reads, and with chosen functions' frames handed
 * to a language handler of the program's own. A type library is compiled by
 * widl, with the system's IDL where WIDL_INCLUDES says it is.
 *
 *     node scripts/build-fixtures.mjs [name...]
 */

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const FIXTURES = join(ROOT, 'test', 'fixtures');
const SOURCES = join(FIXTURES, 'src');
/** Where widl finds oaidl.idl and what it imports. */
const WIDL_INCLUDES = process.env.WIDL_INCLUDES ?? '/usr/include/wine/wine/windows';

/** The 2013 C++ library's files, narrow and wide, as each width's compiler names them. */
const FILE_NAMES = ['?_Close_dir@sys@tr2@std@@YAXPAX@Z', '?_Close_dir@sys@tr2@std@@YAXPEAX@Z',
    ...['D', '_W'].flatMap(T=>[
        `?_Fiopen@std@@YAPAU_iobuf@@PB${T}HH@Z`, `?_Fiopen@std@@YAPEAU_iobuf@@PEB${T}HH@Z`,
        ...[
            `_File_size@#_KPB${T}@Z`, `_File_size@#_KPEB${T}@Z`,
            `_Last_write_time@#_JPB${T}@Z`, `_Last_write_time@#_JPEB${T}@Z`,
            `_Last_write_time@#XPB${T}_J@Z`, `_Last_write_time@#XPEB${T}_J@Z`,
            `_Stat@#?AW4file_type@123@PB${T}AAH@Z`, `_Stat@#?AW4file_type@123@PEB${T}AEAH@Z`,
            `_Lstat@#?AW4file_type@123@PB${T}AAH@Z`, `_Lstat@#?AW4file_type@123@PEB${T}AEAH@Z`,
            `_Equivalent@#HPB${T}0@Z`, `_Equivalent@#HPEB${T}0@Z`,
            `_Statvfs@#?AUspace_info@123@PB${T}@Z`, `_Statvfs@#?AUspace_info@123@PEB${T}@Z`,
            `_Open_dir@#PAXAAY0BAE@${T}PB${T}AAHAAW4file_type@123@@Z`,
            `_Open_dir@#PEAXAEAY0BAE@${T}PEB${T}AEAHAEAW4file_type@123@@Z`,
            `_Read_dir@#PA${T}AAY0BAE@${T}PAXAAW4file_type@123@@Z`,
            `_Read_dir@#PEA${T}AEAY0BAE@${T}PEAXAEAW4file_type@123@@Z`,
            `_Current_get@#PA${T}AAY0BAE@${T}@Z`, `_Current_get@#PEA${T}AEAY0BAE@${T}@Z`,
            `_Current_set@#_NPB${T}@Z`, `_Current_set@#_NPEB${T}@Z`,
            `_Copy_file@#HPB${T}0_N@Z`, `_Copy_file@#HPEB${T}0_N@Z`,
            `_Rename@#HPB${T}0@Z`, `_Rename@#HPEB${T}0@Z`,
            `_Link@#HPB${T}0@Z`, `_Link@#HPEB${T}0@Z`,
            `_Symlink@#HPB${T}0@Z`, `_Symlink@#HPEB${T}0@Z`,
            `_Unlink@#HPB${T}@Z`, `_Unlink@#HPEB${T}@Z`,
            `_Make_dir@#HPB${T}@Z`, `_Make_dir@#HPEB${T}@Z`,
            `_Remove_dir@#_NPB${T}@Z`, `_Remove_dir@#_NPEB${T}@Z`,
        ].map(name=>`?${name.replace('@#', '@sys@tr2@std@@YA')}`),
    ])];

/**
 * What the fixtures import, per library. A name ending in `@N` is stdcall and
 * is imported undecorated, as the system's own libraries export it, unless it
 * is listed under `decorated` -- the runtime exports a few with the suffix. A
 * name marked DATA is a variable, imported through its address.
 */
const IMPORTS = {
    'KERNEL32.dll': {
        undecorated: [
            'ExitProcess@4', 'GetStdHandle@4', 'WriteFile@20', 'RaiseException@16',
            'OpenThread@12', 'SuspendThread@4', 'GetThreadContext@8', 'SetThreadContext@8',
            'ResumeThread@4', 'CreateThread@24', 'WaitForSingleObject@8', 'Sleep@4',
            'TerminateThread@8',
            'QueueUserAPC@12', 'CreateSemaphoreA@16', 'ReleaseSemaphore@12',
            'SleepEx@8', 'WaitForSingleObjectEx@12', 'CreateEventA@16', 'SetEvent@4',
            'CreateWaitableTimerA@12', 'SetWaitableTimer@24', 'GetCurrentThreadId@0',
            'GetCurrentThread@0', 'GetSystemInfo@4', 'IsProcessorFeaturePresent@4', 'GetVersion@0',
            'GlobalMemoryStatusEx@4', 'VirtualAlloc@16', 'VirtualFree@12', 'VirtualQuery@12',
            'GetLastError@0', 'InitializeSListHead@4', 'InterlockedPushEntrySList@8',
            'InterlockedPopEntrySList@4', 'InterlockedFlushSList@4', 'QueryDepthSList@4',
            'WaitForDebugEvent@8', 'ContinueDebugEvent@12', 'ReadProcessMemory@20',
            'GetProcessId@4', 'GetThreadId@4', 'OutputDebugStringA@4',
            'SetProcessAffinityMask@8', 'SetThreadGroupAffinity@12', 'GetThreadGroupAffinity@8',
            'SetThreadAffinityMask@8', 'CreateRemoteThreadEx@32',
            'InitializeProcThreadAttributeList@16', 'UpdateProcThreadAttribute@28',
            'GetCurrentProcessorNumber@0',
            'CreateSemaphoreA@16', 'CreateMutexA@12', 'ResetEvent@4', 'ReleaseSemaphore@12',
            'ReleaseMutex@4', 'WaitForMultipleObjectsEx@20',
            'SetLastError@4', 'LoadLibraryA@4', 'GetProcAddress@8',
            'CreateProcessA@40', 'GetExitCodeProcess@8', 'CloseHandle@4', 'CreateFileA@28',
            'ReadFile@20', 'GetCommandLineA@0', 'WaitForMultipleObjects@16',
            'GetModuleHandleA@4', 'GetCurrentProcessId@0', 'InitializeCriticalSection@4',
            'EnterCriticalSection@4', 'LeaveCriticalSection@4', 'TryEnterCriticalSection@4',
            'DeleteCriticalSection@4', 'GetCurrentProcess@0', 'GetProcessAffinityMask@12',
            'GetTickCount@0', 'GetTickCount64@0', 'GetCommandLineW@0',
            'InterlockedIncrement@4', 'InterlockedDecrement@4', 'InterlockedExchange@8',
            'InterlockedExchangeAdd@8', 'InterlockedCompareExchange@12', 'TlsAlloc@0',
            'TlsFree@4', 'TlsGetValue@4', 'TlsSetValue@8', 'FlsAlloc@4', 'FlsFree@4',
            'FlsGetValue@4', 'FlsSetValue@8', 'EncodePointer@4', 'DecodePointer@4',
            'GetProcessHeap@0', 'HeapAlloc@12', 'HeapFree@12', 'HeapSize@12', 'HeapReAlloc@16',
            'GlobalAlloc@8', 'GlobalFree@4', 'lstrlenA@4', 'lstrlenW@4', 'lstrcpyA@8',
            'EnumSystemLocalesA@8', 'IsWow64Process@8', 'GetNativeSystemInfo@4',
            'GetSystemWow64DirectoryA@8', 'GetEnvironmentVariableA@12', 'GetStartupInfoA@4',
            'RtlUnwindEx@24', 'SetFilePointer@16', 'GetFileSize@8', 'QueryPerformanceCounter@4',
            'QueryPerformanceFrequency@4', 'InitializeCriticalSectionAndSpinCount@8',
            'AcquireSRWLockExclusive@4', 'ReleaseSRWLockExclusive@4',
            'SetUnhandledExceptionFilter@4', 'ConvertThreadToFiber@4', 'CreateFiber@12',
            'SwitchToFiber@4', 'DeleteFiber@4', 'TerminateProcess@8',
            'QueueUserWorkItem@12', 'RegisterWaitForSingleObject@24',
            'CreateTimerQueueTimer@28', 'TrySubmitThreadpoolCallback@12',
            'CreateThreadpoolWork@12', 'SubmitThreadpoolWork@4', 'CreateThreadpoolTimer@12',
            'SetThreadpoolTimer@16', 'CreateThreadpoolWait@12', 'SetThreadpoolWait@12',
            'CreateThreadpoolCleanupGroup@0', 'CloseThreadpoolCleanupGroupMembers@12',
            'VirtualProtect@16',
            'AddVectoredExceptionHandler@8',
        ],
    },
    'SHELL32.dll': {
        undecorated: ['CommandLineToArgvW@8'],
    },
    'ntdll.dll': {
        undecorated: ['RtlGetVersion@4'],
    },
    'ADVAPI32.dll': {
        undecorated: [
            'RegOpenKeyExA@20', 'RegQueryValueExA@24', 'RegCreateKeyExA@36', 'RegSetValueExA@24',
            'RegCloseKey@4', 'StartServiceCtrlDispatcherA@4', 'RegisterServiceCtrlHandlerA@8',
            'SetServiceStatus@8',
        ],
    },
    'ole32.dll': {
        undecorated: [
            'CoInitialize@4', 'CoUninitialize@0', 'CoRegisterClassObject@20',
            'CoRevokeClassObject@4', 'CoCreateInstance@20', 'CoGetCallContext@8',
            'CoImpersonateClient@0', 'CoRevertToSelf@0', 'CoQueryClientBlanket@28',
            'CoQueryProxyBlanket@32', 'CoCopyProxy@8', 'CoDisconnectObject@8',
            'CoAddRefServerProcess@0', 'CoReleaseServerProcess@0', 'CoGetCurrentProcess@0',
            'CoWaitForMultipleHandles@20', 'CoMarshalHresult@8', 'CoUnmarshalHresult@8',
            'CreateStreamOnHGlobal@12', 'CoMarshalInterface@24', 'CoUnmarshalInterface@12',
            'CoReleaseMarshalData@4', 'CoGetMarshalSizeMax@24', 'CoCreateFreeThreadedMarshaler@8',
            'CoGetStandardMarshal@24', 'CreateErrorInfo@4', 'SetErrorInfo@8', 'GetErrorInfo@8',
            'CoInitializeEx@8', 'CoGetObjectContext@8', 'CoGetContextToken@4',
            'CoGetDefaultContext@12', 'CoGetCurrentLogicalThreadId@4',
            'GetRunningObjectTable@8', 'CreateFileMoniker@8', 'CreateBindCtx@8',
            'MkParseDisplayName@16', 'CoGetObject@16', 'CoTaskMemAlloc@4', 'CoTaskMemFree@4',
            'CoRegisterPSClsid@8',
        ],
    },
    'OLEAUT32.dll': {
        undecorated: [
            'SysFreeString@4', 'RegisterActiveObject@16', 'RevokeActiveObject@8',
            'GetActiveObject@12', 'SysAllocStringLen@8', 'SysStringLen@4',
            'SafeArrayCreateVector@12', 'SafeArrayDestroy@4', 'SafeArrayGetElement@12',
            'SafeArrayPutElement@12', 'SafeArrayGetUBound@12', 'BSTR_UserSize@12',
            'BSTR_UserMarshal@12', 'BSTR_UserUnmarshal@12', 'BSTR_UserFree@8',
        ],
    },
    'RPCRT4.dll': {
        undecorated: [
            'NdrOleAllocate@4', 'NdrOleFree@4', 'NdrDllGetClassObject@24',
            'NdrCStdStubBuffer_Release@8', 'IUnknown_QueryInterface_Proxy@12',
            'IUnknown_AddRef_Proxy@4', 'IUnknown_Release_Proxy@4',
            'CStdStubBuffer_QueryInterface@12', 'CStdStubBuffer_AddRef@4',
            'CStdStubBuffer_Connect@8', 'CStdStubBuffer_Disconnect@4',
            'CStdStubBuffer_Invoke@12', 'CStdStubBuffer_IsIIDSupported@8',
            'CStdStubBuffer_CountRefs@4', 'CStdStubBuffer_DebugServerQueryInterface@8',
            'CStdStubBuffer_DebugServerRelease@8', 'RpcBindingFromStringBindingA@8',
            'NdrClientInitializeNew@16', 'NdrGetBuffer@12', 'NdrSendReceive@8',
            'NdrFreeBuffer@4', 'NdrClientCall2',
        ],
    },
    'USER32.dll': {
        undecorated: [
            'GetMessageA@16', 'TranslateMessage@4', 'DispatchMessageA@4', 'PostQuitMessage@4',
            'RegisterClassA@4', 'CreateWindowExA@48', 'DefWindowProcA@16', 'FindWindowA@8',
            'IsWindow@4', 'GetWindowThreadProcessId@8', 'GetWindowTextA@12', 'GetClassNameA@12',
            'PostMessageA@16', 'SendMessageA@16', 'SendMessageTimeoutA@28',
            'RegisterWindowMessageA@4', 'PostThreadMessageA@16', 'PeekMessageA@20',
            'MsgWaitForMultipleObjects@20', 'GetForegroundWindow@0', 'GetActiveWindow@0',
            'SetForegroundWindow@4', 'WindowFromPoint@8', 'EnumWindows@8',
            'RegisterClassExA@4', 'GetClassInfoExA@12', 'GetWindowLongPtrA@8',
            'SetWindowLongPtrA@12', 'GetClassLongPtrA@8', 'SetClassLongPtrA@12', 'ShowWindow@8',
            'UpdateWindow@4', 'SetWindowPos@28', 'DestroyWindow@4', 'BeginPaint@8', 'EndPaint@8',
            'GetDC@4', 'ReleaseDC@8', 'FillRect@12', 'GetClientRect@8', 'SetFocus@4',
            'SetWindowsHookExA@16', 'UnhookWindowsHookEx@4', 'CallNextHookEx@16', 'SendInput@12',
            'GetSystemMetrics@4', 'CallWindowProcA@20', 'SendNotifyMessageA@16',
            'EnumDesktopWindows@12', 'EnumWindowStationsA@8', 'SetTimer@16', 'KillTimer@8',
        ],
    },
    'GDI32.dll': {
        undecorated: ['CreateSolidBrush@4', 'CreatePen@12', 'SelectObject@8', 'DeleteObject@4',
            'Rectangle@20', 'TextOutA@20', 'GetPixel@12', 'GetObjectA@12',
            'CreateDIBSection@24', 'ChoosePixelFormat@8', 'SetPixelFormat@12', 'SwapBuffers@4',
            'EnumFontFamiliesA@16', 'LineDDA@24'],
    },
    'OPENGL32.dll': {
        undecorated: [
            'wglCreateContext@4', 'wglMakeCurrent@8', 'wglDeleteContext@4',
            'wglGetProcAddress@4', 'glGetString@4', 'glClearColor@16', 'glClear@4',
            'glViewport@16', 'glMatrixMode@4', 'glLoadIdentity@0', 'glOrtho@48',
            'glTranslated@24', 'glDepthRange@16', 'glLineWidth@4', 'glGetFloatv@8',
            'glGetDoublev@8', 'glVertexPointer@16', 'glGetPointerv@8', 'glBegin@4', 'glEnd@0',
            'glColor3f@12', 'glVertex2f@8', 'glFlush@0', 'glGetError@0',
            'glEnableClientState@4', 'glDisableClientState@4', 'glColorPointer@16',
            'glDrawElements@16', 'glLoadMatrixf@4', 'glGenTextures@8', 'glBindTexture@8',
            'glTexImage2D@36', 'glGetTexImage@20',
        ],
    },
    'DDRAW.dll': { undecorated: ['DirectDrawCreateEx@16'] },
    'D3D8.dll': {
        undecorated: ['Direct3DCreate8@4'],
    },
    'D3D9.dll': {
        undecorated: ['Direct3DCreate9@4'],
    },
    'D3D11.dll': {
        undecorated: ['D3D11CreateDevice@40'],
    },
    'D3DCOMPILER_47.dll': {
        undecorated: ['D3DCompile@44'],
    },
    'd3dx9_26.dll': {
        undecorated: ['D3DXCreateEffect@36'],
    },
    'msvcrt.dll': {
        undecorated: [
            '__CxxFrameHandler3', '__C_specific_handler', '_CxxThrowException@8',
            '_except_handler3',
            'qsort',
            '?set_terminate@@YAP6AXXZP6AXXZ@Z',
            '??3@YAXPAX@Z', '??3@YAXPEAX@Z', '_setjmp3', '_setjmp', 'longjmp', 'fprintf', 'fwrite',
            'fread', 'fopen', 'fclose', 'printf',
            '__iob_func',
            '_iob DATA', '_osver DATA', '_winver DATA', '_winmajor DATA', '_winminor DATA',
            '_HUGE DATA', '_environ DATA', '__getmainargs', '_initterm', '_onexit',
            '__dllonexit', 'fputs', 'fputc', 'exit', '__initenv DATA', 'strlen', 'strchr', 'memset',
            'localeconv', 'mbrtowc', '_atoi64', 'malloc', 'calloc', 'realloc', 'free', '_msize',
            'sqrt', 'pow', 'fmod', '_hypot', 'ldexp', '_jn', 'atof', 'strtod', 'fabs', 'floor',
            '_copysign', '_cabs', '_gcvt', 'sqrtf', 'powf', 'atan2f',
            '?_set_se_translator@@YAP6AXIPEAU_EXCEPTION_POINTERS@@@ZP6AXI0@Z@Z',
        ],
        decorated: ['_seh_longjmp_unwind@4'],
    },
    'VCRUNTIME140.dll': {
        undecorated: ['_CxxThrowException@8', '__CxxFrameHandler3', '__C_specific_handler',
            '_set_se_translator'],
    },
    'VCRUNTIME140_1.dll': {
        undecorated: ['__CxxFrameHandler4'],
    },
    // Visual C++ 2013's two, each C++ name as either width decorates it. Last: the linker takes a
    // name from the first library that has it, and a fixture that does not ask for this runtime
    // is not to be given it.
    'MSVCR120.dll': {
        decorated: ['_CxxThrowException', '__CxxFrameHandler3', '_snprintf_s', 'swprintf_s',
            '_calloc_crt', 'free', 'rint', '__crtCapturePreviousContext', '_dpcomp',
            '_fdpcomp', '_ldpcomp', '_ldclass', '_ldsign', '_ldtest', 'fclose', 'ftell',
            'fputc'],
    },
    'MSVCP140.dll': {
        decorated: ['_Thrd_start', '_Thrd_join', '_Thrd_detach', '_Thrd_id', '_Thrd_yield',
            '_Thrd_hardware_concurrency', '_Mtx_init_in_situ', '_Mtx_destroy_in_situ',
            '_Mtx_lock', '_Mtx_trylock', '_Mtx_unlock', '_Mtx_current_owns', '_Mtx_getconcrtcs',
            '_Mtx_init', '_Mtx_destroy', '_Cnd_init_in_situ', '_Cnd_destroy_in_situ',
            '_Cnd_wait', '_Cnd_timedwait', '_Cnd_signal', '_Cnd_broadcast',
            '_Cnd_register_at_thread_exit', '_Cnd_do_broadcast_at_thread_exit', 'xtime_get',
            '_Xtime_get_ticks', '_Query_perf_counter', '_Query_perf_frequency',
            '?_Throw_Cpp_error@std@@YAXH@Z', '?_Throw_C_error@std@@YAXH@Z',
            '?_XGetLastError@std@@YAXXZ', '?_Xbad_alloc@std@@YAXXZ',
            '?_Xbad_function_call@std@@YAXXZ', '?_Xlength_error@std@@YAXPBD@Z',
            '?_Xlength_error@std@@YAXPEBD@Z',
            '?_Xregex_error@std@@YAXW4error_type@regex_constants@1@@Z',
            '?_Syserror_map@std@@YAPBDH@Z', '?_Syserror_map@std@@YAPEBDH@Z',
            '?_Winerror_map@std@@YAHH@Z', '?_Random_device@std@@YAIXZ',
            '?_Execute_once@std@@YAHAAUonce_flag@1@P6GHPAX1PAPAX@Z1@Z',
            '?_Execute_once@std@@YAHAEAUonce_flag@1@P6AHPEAX1PEAPEAX@Z1@Z'],
    },
    'MSVCP120.dll': {
        decorated: ['?_Xbad_alloc@std@@YAXXZ', '?_Xlength_error@std@@YAXPBD@Z',
            '?_Xlength_error@std@@YAXPEBD@Z', '?_Xout_of_range@std@@YAXPBD@Z',
            '?_Xout_of_range@std@@YAXPEBD@Z', '?_Syserror_map@std@@YAPBDH@Z',
            '?_Syserror_map@std@@YAPEBDH@Z', '?_Winerror_map@std@@YAPBDH@Z',
            '?_Winerror_map@std@@YAPEBDH@Z', '??0id@locale@std@@QAE@I@Z',
            '??0id@locale@std@@QEAA@_K@Z', '_Thrd_create', '_Thrd_join', '_Thrd_detach',
            '_Thrd_equal', '_Thrd_lt', '_Thrd_yield', '_Thrd_current', '_Mtx_init',
            '_Mtx_destroy', '_Mtx_lock', '_Mtx_trylock', '_Mtx_unlock', '_Mtx_current_owns',
            '_Cnd_init', '_Cnd_destroy', '_Cnd_wait', '_Cnd_timedwait', '_Cnd_signal',
            '_Cnd_broadcast', '_Cnd_register_at_thread_exit',
            '_Cnd_do_broadcast_at_thread_exit', '_Call_onceEx', 'xtime_get',
            '_Xtime_diff_to_millis2', '??0_Pad@std@@QAE@XZ', '??0_Pad@std@@QEAA@XZ',
            '??1_Pad@std@@QAE@XZ', '??1_Pad@std@@QEAA@XZ',
            '?_Launch@_Pad@std@@QAEXPAU_Thrd_imp_t@@@Z',
            '?_Launch@_Pad@std@@QEAAXPEAU_Thrd_imp_t@@@Z', '?_Release@_Pad@std@@QAEXXZ',
            '?_Release@_Pad@std@@QEAAXXZ', '?_Throw_C_error@std@@YAXH@Z',
            '?_Throw_Cpp_error@std@@YAXH@Z', '_Getcvt', '_Dtest', '_Dscale', '_Exp', '_FExp',
            '_Sinh', '_Cosh', '?_Random_device@std@@YAIXZ', ...FILE_NAMES],
    },
};

/**
 * Each fixture: its source, and whether it is C++. An x86-64 C++ fixture may
 * have its tables rewritten for `__CxxFrameHandler4` (`fh4`), and the frames
 * of the functions whose names contain `guestHandler` handed to the program's
 * `guest_language_handler`; `runtime` names the libraries whose exports it
 * takes first where two export the same name; a `library` is a DLL entered at `library`.
 */
const PROGRAMS = [
    { name: 'variadic', source: 'variadic.c', cxx: false },
    { name: 'variadic64', source: 'variadic.c', cxx: false, x64: true },
    { name: 'textforms', source: 'textforms.c', cxx: false },
    { name: 'textforms64', source: 'textforms.c', cxx: false, x64: true },
    { name: 'seh', source: 'seh.c', cxx: false },
    { name: 'cxxeh', source: 'cxxeh.cpp', cxx: true },
    { name: 'unhandled', source: 'unhandled.cpp', cxx: true },
    { name: 'apc', source: 'apc.c', cxx: false },
    { name: 'archive', source: 'archive.c', cxx: false },
    { name: 'processor', source: 'processor.c', cxx: false },
    { name: 'crtdata', source: 'crtdata.c', cxx: false },
    { name: 'virtual', source: 'virtual.c', cxx: false },
    { name: 'far32', source: 'far.c', cxx: false },
    { name: 'pages32', source: 'pages.c', cxx: false },
    { name: 'spawn', source: 'spawn.c', cxx: false },
    { name: 'spawn_child', source: 'spawn_child.c', cxx: false },
    { name: 'fpuenv', source: 'fpuenv.c', cxx: false },
    { name: 'com', source: 'com.c', cxx: false },
    { name: 'comservice', source: 'comservice.c', cxx: false },
    { name: 'comlife', source: 'comlife.c', cxx: false },
    { name: 'comleave', source: 'comleave.c', cxx: false },
    { name: 'marshal', source: 'marshal.c', cxx: false },
    { name: 'contexts', source: 'contexts.c', cxx: false },
    { name: 'rot', source: 'rot.c', cxx: false },
    { name: 'activate', source: 'activate.c', cxx: false },
    { name: 'windows', source: 'windows.c', cxx: false },
    { name: 'overlap', source: 'overlap.c', cxx: false },
    { name: 'effect', source: 'effect.c', cxx: false },
    { name: 'fibers', source: 'fibers.c', cxx: false },
    { name: 'fibers64', source: 'fibers.c', cxx: false, x64: true },
    { name: 'archive64', source: 'archive.c', cxx: false, x64: true },
    { name: 'hello64', source: 'hello64.c', cxx: false, x64: true },
    { name: 'crt64', source: 'crt64.c', cxx: false, x64: true },
    { name: 'win64', source: 'win64.c', cxx: false, x64: true },
    { name: 'context', source: 'context.c', cxx: false },
    { name: 'context64', source: 'context.c', cxx: false, x64: true },
    { name: 'resent', source: 'resent.c', cxx: false },
    { name: 'resent64', source: 'resent.c', cxx: false, x64: true },
    { name: 'leavers', source: 'leavers.c', cxx: false },
    { name: 'leavers64', source: 'leavers.c', cxx: false, x64: true },
    { name: 'crowded', source: 'crowded.c', cxx: false },
    { name: 'crowded64', source: 'crowded.c', cxx: false, x64: true },
    { name: 'crowded_guard', source: 'crowded_guard.c', cxx: false, library: true },
    { name: 'crowded_guard64', source: 'crowded_guard.c', cxx: false, x64: true, library: true },
    // A file read in big pieces by a program that fills its bottle.
    { name: 'full-read', source: 'full-read.c', cxx: false },
    { name: 'full-read64', source: 'full-read.c', cxx: false, x64: true },
    // And one it writes, over pieces that went to the disk.
    { name: 'full-write', source: 'full-write.c', cxx: false },
    { name: 'full-write64', source: 'full-write.c', cxx: false, x64: true },
    // The same by the C library's calls.
    { name: 'full-fwrite', source: 'full-fwrite.c', cxx: false },
    { name: 'full-fwrite64', source: 'full-fwrite.c', cxx: false, x64: true },
    // Several threads that save at once in such a bottle, by every call a program saves with.
    { name: 'saves', source: 'saves.c', cxx: false },
    { name: 'saves64', source: 'saves.c', cxx: false, x64: true },
    { name: 'texts', source: 'texts.c', cxx: false },
    { name: 'texts64', source: 'texts.c', cxx: false, x64: true },
    { name: 'lastchance', source: 'lastchance.c', cxx: false },
    { name: 'lastchance64', source: 'lastchance.c', cxx: false, x64: true },
    { name: 'debugs', source: 'debugs.c', cxx: false },
    { name: 'debugs64', source: 'debugs.c', cxx: false, x64: true },
    { name: 'slist', source: 'slist.c', cxx: false },
    { name: 'waits', source: 'waits.c', cxx: false },
    { name: 'waits64', source: 'waits.c', cxx: false, x64: true },
    { name: 'affinity', source: 'affinity.c', cxx: false },
    { name: 'affinity64', source: 'affinity.c', cxx: false, x64: true },
    { name: 'packed', source: 'packed.c', cxx: false },
    { name: 'packed64', source: 'packed.c', cxx: false, x64: true },
    { name: 'promised', source: 'promised.c', cxx: false },
    { name: 'promised64', source: 'promised.c', cxx: false, x64: true },
    { name: 'locks64', source: 'locks64.c', cxx: false, x64: true },
    { name: 'pool64', source: 'pool64.c', cxx: false, x64: true },
    { name: 'low64', source: 'low64.c', cxx: false, x64: true },
    { name: 'big64', source: 'big64.c', cxx: false, x64: true },
    { name: 'short64', source: 'short64.c', cxx: false, x64: true },
    { name: 'far64', source: 'far.c', cxx: false, x64: true },
    { name: 'pages64', source: 'pages.c', cxx: false, x64: true },
    { name: 'stretch64', source: 'stretch64.c', cxx: false, x64: true },
    { name: 'jit64', source: 'jit64.c', cxx: false, x64: true },
    { name: 'seh64', source: 'seh64.c', cxx: false, x64: true,
        guestHandler: 'via_guest_handler' },
    { name: 'beside64', source: 'beside64.c', cxx: false, x64: true },
    { name: 'routine-fault64', source: 'routine-fault64.c', cxx: false, x64: true },
    { name: 'consolidate64', source: 'consolidate64.c', cxx: false, x64: true,
        guestHandler: 'via_guest_handler' },
    { name: 'float64', source: 'float64.c', cxx: false, x64: true },
    { name: 'window64', source: 'window64.c', cxx: false, x64: true },
    { name: 'hook64', source: 'hook64.c', cxx: false, x64: true },
    { name: 'd3d9_64', source: 'd3d9_64.c', cxx: false, x64: true },
    { name: 'd3d7_64', source: 'd3d7_64.c', cxx: false, x64: true },
    { name: 'churn9', source: 'churn9.c', cxx: false },
    { name: 'd3d11_64', source: 'd3d11_64.c', cxx: false, x64: true },
    { name: 'gl64', source: 'gl64.c', cxx: false, x64: true },
    // DirectDraw at both widths, from one source.
    { name: 'ddraw', source: 'ddraw.c', cxx: false },
    { name: 'ddraw64', source: 'ddraw.c', cxx: false, x64: true },
    // Devices of Direct3D 8, 9 and 11 let go of one after another, their calls still played.
    { name: 'devices', source: 'devices.c', cxx: false },
    { name: 'devices64', source: 'devices.c', cxx: false, x64: true },
    // Textures let go of faster than a graphics worker reads them, in a memory they fill.
    { name: 'full-heap', source: 'full-heap.c', cxx: false },
    { name: 'full-heap64', source: 'full-heap.c', cxx: false, x64: true },
    // Which card the machine has, asked of every API at both widths.
    { name: 'card', source: 'card.c', cxx: false },
    { name: 'card64', source: 'card.c', cxx: false, x64: true },
    { name: 'addr64', source: 'addr64.c', cxx: false, x64: true },
    // The out-of-process servers again at 64 bits, from the same sources.
    { name: 'com64', source: 'com.c', cxx: false, x64: true },
    { name: 'comleave64', source: 'comleave.c', cxx: false, x64: true },
    { name: 'comservice64', source: 'comservice.c', cxx: false, x64: true },
    // An interface its type library describes, at both widths (`LIBRARIES`).
    { name: 'typed', source: 'typed.c', cxx: false },
    { name: 'typed64', source: 'typed.c', cxx: false, x64: true },
    // One a MIDL proxy and stub carry, its format strings written by hand (proxied_ps.h).
    { name: 'proxied', source: 'proxied.c', cxx: false },
    { name: 'proxied64', source: 'proxied.c', cxx: false, x64: true },
    { name: 'rpcraise', source: 'rpcraise.c', cxx: false },
    { name: 'rpcraise64', source: 'rpcraise.c', cxx: false, x64: true },
    { name: 'unwound', source: 'unwound.cpp', cxx: true },
    { name: 'unwound64', source: 'unwound.cpp', cxx: true, x64: true },
    { name: 'excost', source: 'excost.cpp', cxx: true },
    { name: 'excost64', source: 'excost.cpp', cxx: true, x64: true },
    { name: 'wow64', source: 'wow64.c', cxx: false, x64: true },
    { name: 'wow64_child', source: 'wow64_child.c', cxx: false },
    { name: 'vc2013', source: 'vc2013.cpp', cxx: true, runtime: ['MSVCR120.dll'] },
    { name: 'vc2013_64', source: 'vc2013.cpp', cxx: true, x64: true, runtime: ['MSVCR120.dll'] },
    { name: 'vc2015', source: 'vc2015.cpp', cxx: true,
        runtime: ['VCRUNTIME140.dll', 'MSVCP140.dll'] },
    { name: 'vc2015_64', source: 'vc2015.cpp', cxx: true, x64: true,
        runtime: ['VCRUNTIME140.dll', 'MSVCP140.dll'] },
    { name: 'vcthreads', source: 'vcthreads.cpp', cxx: true, runtime: ['MSVCR120.dll'] },
    { name: 'vcthreads64', source: 'vcthreads.cpp', cxx: true, x64: true,
        runtime: ['MSVCR120.dll'] },
    { name: 'vcfiles', source: 'vcfiles.cpp', cxx: true, runtime: ['MSVCR120.dll'] },
    { name: 'vcfiles64', source: 'vcfiles.cpp', cxx: true, x64: true, runtime: ['MSVCR120.dll'] },
    { name: 'cxxeh64', source: 'cxxeh64.cpp', cxx: true, x64: true,
        guestHandler: 'via_guest_handler' },
    { name: 'cxxeh64fh4', source: 'cxxeh64.cpp', cxx: true, x64: true, fh4: true,
        guestHandler: 'via_guest_handler', runtime: ['VCRUNTIME140.dll', 'VCRUNTIME140_1.dll'] },
];

/** Each type library: its IDL, and the width whose vtables it describes. */
const LIBRARIES = [
    { name: 'typed32.tlb', source: 'typed.idl', bits: 32 },
    { name: 'typed64.tlb', source: 'typed.idl', bits: 64 },
];

/** The fixtures named on the command line, or every one. */
const named = process.argv.slice(2);
const unknown = named.filter(name=>![...PROGRAMS, ...LIBRARIES].some(one=>one.name === name));
if (unknown.length > 0)
{
    throw new Error(`no fixture named ${unknown.join(', ')}`);
}
/** @param {{ name: string }} fixture */
const isChosen = ({ name })=>named.length === 0 || named.includes(name);
const chosen = PROGRAMS.filter(isChosen);

/**
 * @param {string} tool
 * @param {string[]} args
 */
const run = (tool, args)=>{
    const result = spawnSync(tool, args, { stdio: 'inherit' });
    if (result.error)
    {
        throw new Error(`${tool} could not be started: ${result.error.message}`);
    }
    if (result.status !== 0)
    {
        throw new Error(`${tool} ${args.join(' ')} failed with ${result.status}`);
    }
};

for (const { name, source, bits } of LIBRARIES.filter(isChosen))
{
    run('widl', ['-I', WIDL_INCLUDES, `--win${bits}`, '-t', '-o', join(FIXTURES, name),
        join(SOURCES, source)]);
    console.log(`test/fixtures/${name}`);
}

/**
 * The import libraries, those of the runtime a fixture names before the rest: the first that
 * has a name is the one it is imported from.
 *
 * @template T
 * @param {Map<string, T>} libraries @param {string[]} runtime
 */
const runtimeFirst = (libraries, runtime)=>[...libraries]
    .sort(([a], [b])=>Number(runtime.includes(b)) - Number(runtime.includes(a)))
    .map(([, library])=>library);

const work = await mkdtemp(join(tmpdir(), 'bottlify-fixtures-'));
try
{
    /** @type {Map<string, string[]>} */
    const libraries = new Map();
    /** @type {Map<string, string>} */
    const libraries64 = new Map();
    for (const [dll, { undecorated = [], decorated = [] }] of Object.entries(IMPORTS))
    {
        // x64 names carry no stdcall suffix: one convention, undecorated.
        const names64 = [...undecorated, ...decorated].map(name=>name.replace(/@\d+$/, ''));
        const base64 = join(work, `${dll}-x64`);
        await writeFile(`${base64}.def`, `LIBRARY ${dll}\nEXPORTS\n${names64.join('\n')}\n`);
        run('llvm-dlltool', ['-m', 'i386:x86-64', '-d', `${base64}.def`, '-l', `${base64}.lib`]);
        libraries64.set(dll, `${base64}.lib`);
        for (const [kind, names, kill] of /** @type {const} */ ([
            ['undecorated', undecorated, true], ['decorated', decorated, false],
        ]))
        {
            if (names.length === 0)
            {
                continue;
            }
            const base = join(work, `${dll}-${kind}`);
            await writeFile(`${base}.def`, `LIBRARY ${dll}\nEXPORTS\n${names.join('\n')}\n`);
            run('llvm-dlltool', ['-m', 'i386', ...kill ? ['-k'] : [], '-d', `${base}.def`,
                '-l', `${base}.lib`]);
            libraries.set(dll, [...libraries.get(dll) ?? [], `${base}.lib`]);
        }
    }

    const support = join(work, 'support.obj');
    run('clang', ['--target=i686-pc-windows-msvc', '-c', join(SOURCES, 'support.c'),
        '-o', support]);

    for (const { name, source, cxx, x64, fh4, guestHandler, library, runtime = [] } of chosen)
    {
        const file = `${name}.${library ? 'dll' : 'exe'}`;
        const kind = library ? ['/dll', '/entry:library', `/implib:${join(work, `${name}.lib`)}`]
            : ['/entry:mainCRTStartup', '/subsystem:console'];
        const object = join(work, `${name}.obj`);
        if (x64)
        {
            const flags = ['--target=x86_64-pc-windows-msvc', '-O2', '-fms-extensions',
                '-fno-stack-protector', '-mno-stack-arg-probe'];
            if (cxx)
            {
                // Through assembly, so the exception tables can be rewritten.
                const assembly = join(work, `${name}.s`);
                run('clang', [...flags, '-fexceptions', '-fcxx-exceptions', '-fno-rtti',
                    ...fh4 ? ['-DFRAME_HANDLER=__CxxFrameHandler4',
                        '-DSET_SE_TRANSLATOR="_set_se_translator"'] : [],
                    '-S', join(SOURCES, source), '-o', assembly]);
                let text = await readFile(assembly, 'utf8');
                if (fh4)
                {
                    text = toFrameHandler4(text);
                }
                if (guestHandler)
                {
                    text = throughGuestHandler(text, guestHandler, 'guest_language_handler');
                }
                await writeFile(assembly, text);
                run('clang', ['--target=x86_64-pc-windows-msvc', '-c', assembly, '-o', object]);
            }
            else if (guestHandler)
            {
                const assembly = join(work, `${name}.s`);
                run('clang', [...flags, '-S', join(SOURCES, source), '-o', assembly]);
                await writeFile(assembly, throughGuestHandler(await readFile(assembly, 'utf8'),
                    guestHandler, 'guest_language_handler'));
                run('clang', ['--target=x86_64-pc-windows-msvc', '-c', assembly, '-o', object]);
            }
            else
            {
                run('clang', [...flags, '-c', join(SOURCES, source), '-o', object]);
            }
            run('lld-link', ['/nologo', ...kind, '/nodefaultlib', '/Brepro',
                `/out:${join(FIXTURES, file)}`, object, ...runtimeFirst(libraries64, runtime)]);
            console.log(`test/fixtures/${file}`);
            continue;
        }
        run('clang', [
            '--target=i686-pc-windows-msvc', '-O1', '-fms-extensions',
            ...cxx ? ['-fexceptions', '-fcxx-exceptions', '-fno-rtti'] : [],
            '-c', join(SOURCES, source), '-o', object,
        ]);
        run('lld-link', [
            '/nologo', ...kind, '/nodefaultlib', '/safeseh:no',
            ...library ? [] : ['/fixed', '/base:0x400000'], '/Brepro',
            `/out:${join(FIXTURES, file)}`, object, support,
            ...runtimeFirst(libraries, runtime).flat(),
        ]);
        console.log(`test/fixtures/${file}`);
    }
}
finally
{
    await rm(work, { recursive: true, force: true });
}
