/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that makes, for ever, the calls a game makes in a frame beside its drawing and its
 * sound: clocks, events and other objects, blocks of the heap, its window asked after, messages
 * posted, sent and dispatched to its own procedure, a timer, keys, text and numbers through the C
 * runtime. Dev tooling, never imported by a package.
 */

import { FRAME, at, held, widthProgram } from './width-program.mjs';

const [PM_REMOVE, WM_USER, WM_TIMER] = [1, 0x400, 0x113];
const [WS_OVERLAPPEDWINDOW, WS_VISIBLE] = [0x00cf0000, 0x10000000];
const HEAP_ZERO = 8;
const FOREVER = 0xffffffff;

/** What a frame calls, by library: a name, its arguments, and where its answer is kept, the same
 * order in every frame.
 * @type {Record<string, [string, import('./width-program.mjs').Argument[], string?][]>} */
export const FRAME_CALLS = {
    'KERNEL32.dll': [
        ['QueryPerformanceCounter', [at('out')]], ['QueryPerformanceFrequency', [at('out')]],
        ['GetTickCount', []], ['GetSystemTimeAsFileTime', [at('out')]],
        ['GetLocalTime', [at('out')]], ['GetSystemTime', [at('out')]],
        ['SetEvent', [held('event')]], ['WaitForSingleObject', [held('event'), FOREVER]],
        ['WaitForSingleObject', [held('event'), 0]],
        ['SetEvent', [held('manual')]], ['ResetEvent', [held('manual')]],
        ['ReleaseSemaphore', [held('semaphore'), 1, 0]],
        ['WaitForMultipleObjects', [2, at('semaphore'), 0, 0]],
        ['WaitForSingleObject', [held('mutex'), FOREVER]], ['ReleaseMutex', [held('mutex')]],
        ['EnterCriticalSection', [at('section')]], ['LeaveCriticalSection', [at('section')]],
        ['Sleep', [0]], ['GetCurrentThreadId', []], ['GetLastError', []], ['SetLastError', [0]],
        ['TlsSetValue', [held('slot'), 7]], ['TlsGetValue', [held('slot')]],
        ['VirtualQuery', [at('out'), at('out'), 28]], ['GlobalMemoryStatus', [at('out')]],
        ['GetModuleHandleA', [at('user')]], ['GetProcAddress', [held('library'), at('proc')]],
        ['GetFileAttributesA', [at('absent')]], ['lstrlenA', [at('user')]],
        ['lstrcmpiA', [at('user'), at('other')]], ['lstrcmpA', [at('user'), at('other')]],
        ['CompareStringA', [0x409, 1, at('user'), -1, at('other'), -1]],
        ['MultiByteToWideChar', [0, 0, at('user'), -1, at('out'), 64]],
        ['WideCharToMultiByte', [0, 0, at('out'), -1, at('text'), 64, 0, 0]],
        ['OutputDebugStringA', [at('empty')]],
    ],
    'USER32.dll': [
        ['PeekMessageA', [at('message'), 0, 0, 0, PM_REMOVE]],
        ['GetAsyncKeyState', [0x20]], ['GetKeyState', [0x20]],
        ['GetKeyboardState', [at('out')]], ['GetCursorPos', [at('out')]],
        ['ScreenToClient', [held('window'), at('out')]],
        ['ClientToScreen', [held('window'), at('out')]],
        ['GetClientRect', [held('window'), at('out')]],
        ['GetWindowRect', [held('window'), at('out')]],
        ['GetForegroundWindow', []], ['GetActiveWindow', []], ['GetFocus', []],
        ['IsIconic', [held('window')]], ['IsWindowVisible', [held('window')]],
        ['GetWindowLongA', [held('window'), -16]], ['GetSystemMetrics', [0]],
        ['SetCursor', [0]], ['MapVirtualKeyA', [0x20, 0]],
        ['SetCursorPos', [40, 40]], ['SetCursorPos', [41, 41]],
        ['GetDC', [held('window')], 'context'],
        ['ReleaseDC', [held('window'), held('context')]],
        ['wsprintfA', [at('text'), at('format'), 12, at('user')], 'varied'],
        ['SetRect', [at('out'), 1, 2, 3, 4]], ['PtInRect', [at('out'), 1, 2]],
        ['SetTimer', [held('window'), 1, 10, 0]], ['KillTimer', [held('window'), 1]],
        ['SendMessageA', [held('window'), WM_USER, 1, 2]],
        ['PostMessageA', [held('window'), WM_USER, 1, 2]],
        ['PeekMessageA', [at('message'), 0, 0, 0, PM_REMOVE]],
        ['TranslateMessage', [at('message')]], ['DispatchMessageA', [at('message')]],
        ['GetQueueStatus', [0xff]], ['MsgWaitForMultipleObjects', [0, 0, 0, 0, 0xff]],
    ],
    'WINMM.dll': [
        ['timeGetTime', []], ['timeBeginPeriod', [1]], ['timeEndPeriod', [1]],
        ['joyGetPosEx', [0, at('out')]],
    ],
};
/** The C runtime's, whose caller takes its arguments back. */
const CRT_CALLS = /** @type {[string, import('./width-program.mjs').Argument[]][]} */ ([
    ['malloc', [100]], ['rand', []], ['time', [0]], ['clock', []],
    ['sprintf', [at('text'), at('format'), 12, at('user')]], ['strlen', [at('text')]],
    ['sprintf', [at('text'), at('fraction'), 0x40000000, 0x40091eb8, 7]],
    ['sscanf', [at('text'), at('reads'), at('out')]], ['atoi', [at('text')]],
    ['strcmp', [at('text'), at('user')]], ['memset', [at('out'), 0, 64]],
    ['localtime', [at('zero')]], ['_stricmp', [at('text'), at('user')]],
]);

/** @param {{ only?: string }} [shape]  `only`: those calls alone, by a comma, to look at them */
export function frameCallsProgram({ only } = {}){
    const wanted = (/** @type {string} */ name)=>!only || only.split(',').includes(name);
    const calls = Object.entries(FRAME_CALLS).flatMap(([library, each])=>each.map(call=>
        /** @type {const} */ ([library, ...call]))).filter(([, name])=>wanted(name));
    const crt = CRT_CALLS.filter(([name])=>wanted(name));
    return widthProgram(32, {
        imports: {
            'KERNEL32.dll': [...new Set(['CreateEventA', 'CreateMutexA', 'CreateSemaphoreA',
                'ExitProcess', 'HeapAlloc', 'HeapFree', 'GetProcessHeap',
                'InitializeCriticalSection', 'TlsAlloc',
                ...FRAME_CALLS['KERNEL32.dll'].map(([name])=>name)])],
            'USER32.dll': [...new Set(['CreateWindowExA', 'DefWindowProcA', 'RegisterClassA',
                ...FRAME_CALLS['USER32.dll'].map(([name])=>name)])],
            'WINMM.dll': FRAME_CALLS['WINMM.dll'].map(([name])=>name),
            'msvcrt.dll': [...new Set(['free', ...CRT_CALLS.map(([name])=>name)])],
        },
        data: { out: 1024, text: 256, message: 64, section: 64, cls: 40, zero: 8, event: 4,
            manual: 4, semaphore: 4, mutex: 4, slot: 4, library: 4, window: 4, heap: 4, block: 4,
            context: 4 },
        text: { user: 'user32.dll', other: 'USER32.dlm', fraction: '%.2f %d', proc: 'GetDC',
            absent: 'C:\\absent.cfg', empty: '',
            format: '%d fps, %s', reads: '%d', name: 'frames' },
        routines: { procedure: { args: 4, body: w=>{
            // The four as they came: past the return address and the frame's own two words.
            w.put(0x8b, 0x44, 0x24, 0x10, 0x50, 0x8b, 0x44, 0x24, 0x10, 0x50,
                0x8b, 0x44, 0x24, 0x10, 0x50, 0x8b, 0x44, 0x24, 0x10, 0x50);
            w.call('DefWindowProcA');
            w.put(0xc2, 0x10, 0x00); // ret 16, its answer kept
        } } },
    }, w=>{
        void FRAME; void WM_TIMER;
        w.call('GetProcessHeap');
        w.keep('heap');
        for (const [name, made, args] of /** @type {const} */ ([
            ['event', 'CreateEventA', [0, 0, 0, 0]], ['manual', 'CreateEventA', [0, 1, 0, 0]],
            ['semaphore', 'CreateSemaphoreA', [0, 0, 0x7fffffff, 0]],
            ['mutex', 'CreateMutexA', [0, 0, 0]],
            ['slot', 'TlsAlloc', []], ['library', 'GetModuleHandleA', [at('user')]]]))
        {
            w.call(made, [...args]);
            w.keep(name);
        }
        w.call('InitializeCriticalSection', [at('section')]);
        w.address('procedure');
        w.keep('cls', 4);
        w.address('name');
        w.keep('cls', 36);
        w.call('RegisterClassA', [at('cls')]);
        w.call('CreateWindowExA', [0, at('name'), 0, (WS_OVERLAPPEDWINDOW | WS_VISIBLE) >>> 0,
            10, 10, 320, 240, 0, 0, 0, 0]);
        w.keep('window');
        w.label('frame');
        if (!only)
        {
            w.call('HeapAlloc', [held('heap'), HEAP_ZERO, 3000]);
            w.keep('block');
            w.call('HeapFree', [held('heap'), 0, held('block')]);
        }
        for (const [, name, args, kept] of calls)
        {
            w.call(name, args);
            if (kept === 'varied')
            {
                w.put(0x83, 0xc4, 4 * args.length); // add esp: its caller takes them back
            }
            else if (kept)
            {
                w.keep(kept);
            }
        }
        for (const [name, args] of crt)
        {
            w.call(name, args);
            w.keep('block');
            w.put(0x83, 0xc4, 4 * args.length); // add esp
            if (name === 'malloc')
            {
                w.call('free', [held('block')]);
                w.put(0x83, 0xc4, 4);
            }
        }
        w.jump('jmp', 'frame');
        w.exit();
    });
}
