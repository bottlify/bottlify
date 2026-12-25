/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What `std::thread`, `std::mutex`, `std::condition_variable` and `std::call_once` call in the
 * C++ library of Visual C++ 2012 and 2013, and of 2015 on, over kernel32's threads and locks.
 * What waits or is called most runs in the guest (`inguest-threads.js`); here are the making of
 * threads, the clock, and what runs as one ends. A `_Thrd_t` is a handle and a thread's id: by
 * value two dwords in a 32-bit process, a pointer to the caller's copy in a 64-bit one.
 */

import { wholeAddress } from '../common/pointers.js';
import { borrowingFrom } from './borrowing.js';
import { answeringQuad, cdecl } from './cdecl.js';
import { codeWith, guestExport } from './guest-code.js';
import { COMPILED } from './inguest-threads.calls.js';

/** _Thrd_success, _Thrd_nomem and _Thrd_error. */
const SUCCESS = 0;
const NO_MEMORY = 1;
const FAILED = 4;
/** xtime_get's one clock, UTC. */
const TIME_UTC = 1;
const CURRENT_PROCESS = 0xffffffff;
const CURRENT_THREAD = 0xfffffffe;
const DUPLICATE_SAME_ACCESS = 2;

/** The export of kernel32's each table of the guest's holds the address of. */
const KERNEL32 = {
    ACQUIRE: 'AcquireSRWLockExclusive', TRY_ACQUIRE: 'TryAcquireSRWLockExclusive',
    RELEASE: 'ReleaseSRWLockExclusive', SLEEP: 'SleepConditionVariableSRW',
    WAKE: 'WakeConditionVariable', WAKE_ALL: 'WakeAllConditionVariable',
    ENTER: 'EnterCriticalSection', LEAVE: 'LeaveCriticalSection',
    INIT_ONCE: 'InitOnceExecuteOnce', WAIT: 'WaitForSingleObject',
    EXIT_CODE: 'GetExitCodeThread', CLOSE: 'CloseHandle',
};

/**
 * @typedef {Object} CxxThreadHost
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {import('../common/guest.js').Guest} guest
 * @property {() => Record<string, any>} kernel32  Its table.
 * @property {(name: string) => number} kernel32Address  Where an export of it is.
 * @property {(bytes: number) => number} allocateCode
 * @property {() => number} wallNow  Milliseconds since 1970.
 * @property {(values: Record<string, number>) => void} [setRegisters]
 */

/**
 * `vtable`: _Pad's, an export. `named`: a 32-bit decorated name as the process's width has it.
 * `cannotStart` throws what std::thread does where the system has no thread for it. `inPlace`:
 * a mutex and a condition variable are the program's own objects, as since Visual C++ 2015.
 *
 * @typedef {{ vtable: string, addressOf: (name: string) => number,
 *     named: (name: string) => string, cannotStart: () => unknown, inPlace?: boolean }} CxxLibrary
 */

/**
 * @param {Record<string, any>} crt  The C runtime under it: calloc, free and _beginthreadex.
 * @param {CxxThreadHost} host @param {CxxLibrary} library
 * @returns {Record<string, any>}
 */
export function createCxxThreadFunctions(crt, host,
    { vtable, addressOf, named, cannotStart, inPlace = false })
{
    const { guest, kernel32 } = host;
    const pointer = guest.pointerSize;
    const long = pointer === 8;
    const quad = answeringQuad(host);
    const borrowing = borrowingFrom(crt);
    /** The mutex's block, laid out as `inguest-threads.js` reads it. */
    const MUTEX = { OWNER: pointer * 7 + 8, SIZE: pointer * 7 + 16 };
    /** What a program's mutex has before its block, and a condition variable before kernel32's. */
    const head = inPlace ? pointer : 0;
    /** The block of a mutex, or kernel32's condition variable, by what the program passes. */
    const behind = (/** @type {number} */ at)=>(inPlace ? wholeAddress(at) + head
        : guest.ptr(wholeAddress(at)));
    /** A _Pad: its vtable, condition variable, mutex and whether the thread has taken over. */
    const PAD = { CONDITION: pointer, MUTEX: pointer * 2, LAUNCHED: pointer * 3 };
    /** A _Thrd_t's id. */
    const ID = pointer;

    /** @param {number} bytes */
    const zeroed = bytes=>wholeAddress(crt.calloc.handler([1, bytes]));
    /** @param {number} address */
    const free = address=>void crt.free.handler([address]);

    /** Nanoseconds since 1970, to the millisecond, as GetSystemTimeAsFileTime has it. */
    const now = ()=>BigInt(Math.floor(host.wallNow())) * 1000000n;
    /** An xtime's nanoseconds: seconds in a quadword, then the rest in a long. @param {number} at */
    const timeAt = at=>BigInt.asIntN(64, guest.u64(at)) * 1000000000n + BigInt(guest.i32(at + 8));
    /** Milliseconds from one moment to another rounded up, cut to an int; none for one gone by. */
    const between = (/** @type {bigint} */ from, /** @type {bigint} */ to)=>(to <= from ? 0
        : Number(BigInt.asIntN(32, (to - from + 999999n) / 1000000n)));

    /** A _Thrd_t argument's id. @param {number[]} args @param {number} index */
    const idOf = (args, index)=>(long ? guest.u32(wholeAddress(args[index]) + ID)
        : args[index * 2 + 1] >>> 0);
    const THREAD = long ? 'const _Thrd_t *' : 'unsigned __int64 ';

    /**
     * A thread started at a stdcall routine, its _Thrd_t written.
     *
     * @param {number} thread @param {number} entry @param {number} argument
     */
    const start = (thread, entry, argument)=>{
        const at = wholeAddress(thread);
        guest.set32(at + ID, 0);
        const handle = crt._beginthreadex.handler([0, 0, entry, argument, 0, at + ID]) >>> 0;
        guest.setPtr(at, handle);
        return handle === 0 ? FAILED : SUCCESS;
    };

    /**
     * What each thread asked to have done as it ends: a word set while the mutex is
     * still its own, so that who takes it next sees it, then that let go of and the
     * condition variable's sleepers woken.
     *
     * @type {{ thread: number, condition: number, mutex: number, done: number }[]}
     */
    const atExit = [];
    const doAtExit = ()=>{
        const thread = kernel32().GetCurrentThreadId.handler([]) >>> 0;
        const mine = atExit.filter(entry=>entry.thread === thread);
        for (const entry of mine)
        {
            atExit.splice(atExit.indexOf(entry), 1);
            if (entry.done !== 0)
            {
                guest.set32(entry.done, 1);
            }
            unlock(behind(entry.mutex));
            kernel32().WakeAllConditionVariable.handler([behind(entry.condition)]);
        }
        return 0;
    };

    /** A mutex let go of from here, as `_Mtx_unlock` does in the guest. @param {number} block */
    const unlock = block=>{
        const left = guest.u32(block + MUTEX.OWNER + 4) - 1;
        guest.set32(block + MUTEX.OWNER + 4, left);
        if (left === 0)
        {
            guest.set32(block + MUTEX.OWNER, -1);
            kernel32().ReleaseSRWLockExclusive.handler([block + pointer]);
        }
    };
    /** A new mutex's block, null where there is no memory. @param {number} flags */
    const makeMutex = flags=>{
        const block = zeroed(head + MUTEX.SIZE);
        if (block !== 0)
        {
            guest.set32(block, flags);
            guest.set32(block + head + MUTEX.OWNER, -1);
        }
        return block;
    };
    /** A condition variable let go of, its sleepers woken. @param {number} block */
    const dropCondition = block=>{
        kernel32().WakeAllConditionVariable.handler([block]);
        free(block);
    };

    /** What the guest's code calls here, one trap each. */
    const traps = {
        /** No memory for the call: no time left, and the wait is over. */
        TIME_LEFT: { ...cdecl('int TimeLeft(const xtime *until)',
            ([until])=>between(now(), timeAt(wholeAddress(until)))), noRoom: 0 },
        LET_GO: { ...cdecl('void LetGo(void *block)', ([block])=>{
            free(block);
            return 0;
        }), noRoom: 0 },
        /** It asks for no memory, so who waits for this thread's end is always woken. */
        AT_EXIT: { ...cdecl('void AtExit(void)', doAtExit), noRoom: 0 },
        /** Any answer but 0 is no thread, which `launchPad` looks at. */
        START_PAD: { ...cdecl('int StartPad(_Thrd_t *thread, void *pad)', ([thread, pad])=>
            (start(thread, placed?.padStart ?? 0, pad) === SUCCESS ? 0 : cannotStart())),
        noRoom: FAILED },
        CANNOT_START: { ...cdecl('void CannotStart(void)', ()=>cannotStart()), noRoom: 0 },
    };
    /**
     * The addresses the guest's tables hold, and the routines threads start in,
     * placed as the library's first export is bound.
     *
     * @type {(Record<string, number> & { threadStart: number, padStart: number }) | null}
     */
    let placed = null;
    /** @param {import('./guest-code.js').CodeBuilder} builder */
    const place = builder=>{
        if (placed === null)
        {
            const once = host.allocateCode(16);
            guest.fill(once, 0, 16);
            /** @type {Record<string, number>} */
            const addresses = { ONCE: once,
                ...Object.fromEntries(Object.entries(KERNEL32).map(([table, name])=>
                    [table, host.kernel32Address(name)])),
                ...Object.fromEntries(Object.entries(traps).map(([table, trap])=>
                    [table, builder.register(trap, `<cxx-threads-${table.toLowerCase()}>`)])) };
            const starts = COMPILED.threadStart.at(long ? 64 : 32);
            const threadStart = host.allocateCode(starts?.code.length ?? 0);
            const pad = padStartCode(addresses.AT_EXIT, long);
            const padStart = host.allocateCode(pad.length);
            const handler = codeWith(COMPILED.onceUnwound, pointer, addresses);
            const guarded = host.allocateCode(GUARD.HANDLER + handler.length);
            guest.setBytes(guarded, Uint8Array.of(...guardCode(guarded + GUARD.HANDLER, long),
                ...handler));
            if (long)
            {
                kernel32().RtlAddFunctionTable.handler([guarded + GUARD.ENTRY, 1, guarded, 0]);
            }
            placed = { ...addresses, threadStart, padStart, GUARDED: guarded };
            guest.setBytes(threadStart, codeWith(COMPILED.threadStart, pointer, placed));
            guest.setBytes(padStart, pad);
        }
        return placed;
    };
    /**
     * An export whose code is the guest's, `noRoom` what it answers where it could not run.
     *
     * @param {keyof typeof COMPILED} name @param {number} [noRoom]
     */
    const inGuest = (name, noRoom = FAILED)=>{
        const code = (/** @type {any} */ builder)=>
            codeWith(COMPILED[name], pointer, place(builder));
        return { ...guestExport(COMPILED[name]), code, long: code, noRoom };
    };

    /**
     * One over a mutex or a condition variable: the library's code for a pointer to its block,
     * or for the program's own object.
     *
     * @param {keyof typeof COMPILED} name @param {keyof typeof COMPILED} own
     * @param {number} [noRoom]
     */
    const held = (name, own, noRoom)=>({ ...inGuest(inPlace ? own : name, noRoom),
        sig: COMPILED[name].sig });

    /** A cdecl answering one of `_Thrd_result`'s: no room for the call is no memory. */
    const status = (/** @type {string} */ sig, /** @type {(args: number[]) => unknown} */ handler)=>
        ({ ...cdecl(sig, handler), noRoom: NO_MEMORY });
    /** One whose 0 is its own no: not equal, no such clock, no time left. */
    const plain = (/** @type {string} */ sig, /** @type {(args: number[]) => unknown} */ handler)=>
        ({ ...cdecl(sig, handler), noRoom: 0 });
    /** A cdecl that answers nothing. */
    const nothing = (/** @type {string} */ sig,
        /** @type {(args: number[]) => unknown} */ handler)=>plain(`void ${sig}`, handler);
    /** @param {(args: number[]) => unknown} handler */
    const thiscall = handler=>({ convention: 'thiscall', handler, noRoom: 0 });

    /** What only 2012's and 2013's headers call: call_once, a callable, and std::thread's pad. */
    const untilVisualC2013 = ()=>({
        _Call_onceEx: inGuest('_Call_onceEx'),
        _Call_once: inGuest('_Call_onceEx'),
        _Thrd_lt: plain(`int _Thrd_lt(${THREAD}one, ${THREAD}other)`, args=>
            (idOf(args, 0) < idOf(args, 1) ? 1 : 0)),
        /** Calls a callable's first virtual function. */
        _Do_call: { ...cdecl('void _Do_call(void *callable)', ()=>0),
            code: ()=>DO_CALL, long: ()=>DO_CALL_LONG },

        /**
         * _Pad: what a new std::thread's function waits in until its creator, asleep
         * in _Launch, is told by _Release that the arguments are copied.
         */
        [named('??0_Pad@std@@QAE@XZ')]: thiscall(([self])=>{
            const mutex = makeMutex(1);
            guest.setPtr(self, addressOf(vtable));
            guest.setPtr(self + PAD.CONDITION, zeroed(pointer));
            guest.setPtr(self + PAD.MUTEX, mutex);
            guest.set8(self + PAD.LAUNCHED, 0);
            kernel32().TryAcquireSRWLockExclusive.handler([mutex + pointer]);
            guest.set32(mutex + MUTEX.OWNER, kernel32().GetCurrentThreadId.handler([]));
            guest.set32(mutex + MUTEX.OWNER + 4, 1);
            return self;
        }),
        [named('??0_Pad@std@@QAE@ABV01@@Z')]: thiscall(([self, other])=>{
            guest.copy(self + pointer, wholeAddress(other) + pointer, 2 * pointer + 1);
            guest.setPtr(self, addressOf(vtable));
            return self;
        }),
        [named('??4_Pad@std@@QAEAAV01@ABV01@@Z')]: thiscall(([self, other])=>{
            guest.copy(self + pointer, wholeAddress(other) + pointer, 2 * pointer + 1);
            return self;
        }),
        [named('??1_Pad@std@@QAE@XZ')]: thiscall(([self])=>{
            const mutex = guest.ptr(self + PAD.MUTEX);
            unlock(mutex);
            free(mutex);
            dropCondition(guest.ptr(self + PAD.CONDITION));
            return 0;
        }),
        [named('?_Launch@_Pad@std@@QAEXPAU_Thrd_imp_t@@@Z')]: inGuest('launchPad'),
        [named('?_Release@_Pad@std@@QAEXXZ')]: inGuest('releasePad'),
        /** Its one function is pure: the header's class has the thread's. */
        [vtable]: { data: ()=>new Uint8Array(pointer) },
    });
    /** What the headers of 2015 on call beside, a mutex and a condition variable in place. */
    const sinceVisualC2015 = ()=>({
        /** The rest of the object is left as it was: only the lock's own words are its. */
        _Mtx_init_in_situ: nothing('_Mtx_init_in_situ(_Mtx_t *mutex, int flags)',
            ([mutex, flags])=>{
                const at = wholeAddress(mutex);
                guest.set32(at, flags);
                guest.fill(at + head, 0, 2 * pointer);
                guest.set32(at + head + MUTEX.OWNER, -1);
                guest.set32(at + head + MUTEX.OWNER + 4, 0);
                return 0;
            }),
        _Mtx_destroy_in_situ: nothing('_Mtx_destroy_in_situ(_Mtx_t *mutex)', ()=>0),
        _Cnd_init_in_situ: nothing('_Cnd_init_in_situ(_Cnd_t *condition)', ([condition])=>{
            guest.fill(wholeAddress(condition), 0, 2 * pointer);
            return 0;
        }),
        _Cnd_destroy_in_situ: nothing('_Cnd_destroy_in_situ(_Cnd_t *condition)', ()=>0),
        _Thrd_id: plain('unsigned int _Thrd_id(void)',
            ()=>kernel32().GetCurrentThreadId.handler([])),
        _Thrd_hardware_concurrency: plain('unsigned int _Thrd_hardware_concurrency(void)',
            ()=>borrowing(48, at=>{
                kernel32().GetNativeSystemInfo.handler([at]);
                return guest.u32(at + (long ? 32 : 20));
            }, 0)),
        ...long || host.setRegisters ? Object.fromEntries([
            ['_Query_perf_counter', 'QueryPerformanceCounter'],
            ['_Query_perf_frequency', 'QueryPerformanceFrequency']].map(([name, asked])=>
            [name, plain(`__int64 ${name}(void)`, ()=>quad(borrowing(8, at=>{
                kernel32()[asked].handler([at]);
                return guest.u64(at);
            }, 0n)))])) : {},
        /** InitOnceExecuteOnce, asked for no context. */
        [named('?_Execute_once@std@@YAHAAUonce_flag@1@'
            + `${long ? 'P6AHPEAX1PEAPEAX' : 'P6GHPAX1PAPAX'}@Z1@Z`)]:
            inGuest('executeOnce', 0),
    });

    return {
        _Mtx_lock: held('_Mtx_lock', 'lockInPlace'),
        _Mtx_trylock: held('_Mtx_trylock', 'tryInPlace'),
        _Mtx_unlock: held('_Mtx_unlock', 'unlockInPlace'),
        _Mtx_current_owns: held('_Mtx_current_owns', 'ownsInPlace', 0),
        _Cnd_wait: held('_Cnd_wait', 'waitInPlace'),
        _Cnd_timedwait: held('_Cnd_timedwait', 'timedInPlace'),
        _Cnd_signal: held('_Cnd_signal', 'signalInPlace'),
        _Cnd_broadcast: held('_Cnd_broadcast', 'broadcastInPlace'),
        ...inPlace ? sinceVisualC2015() : untilVisualC2013(),
        [named('?_Mtx_lock@threads@stdext@@YAXPAX@Z')]: inGuest('enterSection'),
        [named('?_Mtx_unlock@threads@stdext@@YAXPAX@Z')]: inGuest('leaveSection'),

        _Mtx_init: status('int _Mtx_init(_Mtx_t *mutex, int flags)', ([mutex, flags])=>{
            const block = makeMutex(flags);
            guest.setPtr(wholeAddress(mutex), block);
            return block === 0 ? NO_MEMORY : SUCCESS;
        }),
        _Mtx_destroy: nothing('_Mtx_destroy(_Mtx_t *mutex)', ([mutex])=>{
            free(inPlace ? wholeAddress(mutex) : guest.ptr(wholeAddress(mutex)));
            return 0;
        }),
        /** Around a wait of the Concurrency Runtime's, which lets go of the lock itself. */
        _Mtx_clear_owner: nothing('_Mtx_clear_owner(_Mtx_t *mutex)', ([mutex])=>{
            const at = behind(mutex) + MUTEX.OWNER;
            guest.set32(at, -1);
            guest.set32(at + 4, guest.u32(at + 4) - 1);
            return 0;
        }),
        _Mtx_reset_owner: nothing('_Mtx_reset_owner(_Mtx_t *mutex)', ([mutex])=>{
            const at = behind(mutex) + MUTEX.OWNER;
            guest.set32(at, kernel32().GetCurrentThreadId.handler([]));
            guest.set32(at + 4, guest.u32(at + 4) + 1);
            return 0;
        }),
        /** The mutex's lock, which the Concurrency Runtime's condition variables take. */
        _Mtx_getconcrtcs: { ...cdecl('void *_Mtx_getconcrtcs(_Mtx_t *mutex)', ([mutex])=>
            (inPlace ? behind(mutex) : behind(mutex) + pointer)), returns: 'pointer' },
        [named('?_Mtx_new@threads@stdext@@YAXAAPAX@Z')]:
            nothing('_Mtx_new(void **section)', ([out])=>{
                const section = zeroed(long ? 40 : 24);
                kernel32().InitializeCriticalSection.handler([section]);
                guest.setPtr(wholeAddress(out), section);
                return 0;
            }),
        [named('?_Mtx_delete@threads@stdext@@YAXPAX@Z')]:
            nothing('_Mtx_delete(void *section)', ([section])=>{
                kernel32().DeleteCriticalSection.handler([section]);
                free(section);
                return 0;
            }),

        _Cnd_init: status('int _Cnd_init(_Cnd_t *condition)', ([condition])=>{
            const block = zeroed(head + pointer);
            guest.setPtr(wholeAddress(condition), block);
            return block === 0 ? NO_MEMORY : SUCCESS;
        }),
        _Cnd_destroy: nothing('_Cnd_destroy(_Cnd_t *condition)', ([condition])=>{
            const at = wholeAddress(condition);
            if (at !== 0)
            {
                kernel32().WakeAllConditionVariable.handler([behind(at)]);
                free(inPlace ? at : guest.ptr(at));
            }
            return 0;
        }),
        _Cnd_register_at_thread_exit: nothing('_Cnd_register_at_thread_exit('
            + '_Cnd_t *condition, _Mtx_t *mutex, int *done)', ([condition, mutex, done])=>{
            atExit.push({ thread: kernel32().GetCurrentThreadId.handler([]) >>> 0,
                condition: wholeAddress(condition), mutex: wholeAddress(mutex),
                done: wholeAddress(done) });
            return 0;
        }),
        /** Whoever registered it. */
        _Cnd_unregister_at_thread_exit: nothing('_Cnd_unregister_at_thread_exit('
            + '_Mtx_t *mutex)', ([mutex])=>{
            const kept = atExit.filter(entry=>entry.mutex !== wholeAddress(mutex));
            atExit.splice(0, atExit.length, ...kept);
            return 0;
        }),
        _Cnd_do_broadcast_at_thread_exit: nothing('_Cnd_do_broadcast_at_thread_exit(void)',
            doAtExit),

        /** A cdecl routine, whose int is the thread's exit code. */
        _Thrd_create: status('int _Thrd_create(_Thrd_t *thread, int (*routine)(void *), '
            + 'void *argument)', ([thread, routine, argument])=>{
            const block = zeroed(2 * pointer);
            if (block === 0)
            {
                return NO_MEMORY;
            }
            guest.setPtr(block, routine);
            guest.setPtr(block + pointer, argument);
            const answer = start(thread, placed?.threadStart ?? 0, block);
            if (answer !== SUCCESS)
            {
                free(block);
            }
            return answer;
        }),
        /** _beginthreadex's own routine. */
        _Thrd_start: status('int _Thrd_start(_Thrd_t *thread, '
            + 'unsigned (__stdcall *routine)(void *), void *argument)',
        ([thread, routine, argument])=>start(thread, routine, argument)),
        /** Waits for the thread and lets go of it; its exit code where one is asked for. */
        _Thrd_join: { ...inGuest(long ? 'joinThreadAt' : 'joinThread'),
            sig: `int _Thrd_join(${THREAD}thread, int *code)` },
        _Thrd_detach: status(`int _Thrd_detach(${THREAD}thread)`, args=>
            (kernel32().CloseHandle.handler([long ? guest.u32(wholeAddress(args[0])) : args[0]])
                ? SUCCESS : FAILED)),
        _Thrd_equal: plain(`int _Thrd_equal(${THREAD}one, ${THREAD}other)`, args=>
            (idOf(args, 0) === idOf(args, 1) ? 1 : 0)),
        /**
         * The id is what the headers read. The handle is a duplicate closed before
         * it is answered: nobody owns it, and it names nothing.
         */
        ...long || host.setRegisters ? { _Thrd_current: cdecl(long
            ? '_Thrd_t *_Thrd_current(_Thrd_t *thread)'
            : 'unsigned __int64 _Thrd_current(void)', ([out])=>{
            const id = kernel32().GetCurrentThreadId.handler([]) >>> 0;
            const at = zeroed(pointer);
            kernel32().DuplicateHandle.handler([CURRENT_PROCESS, CURRENT_THREAD,
                CURRENT_PROCESS, at, 0, 0, DUPLICATE_SAME_ACCESS]);
            // Since 2015 none is answered.
            const handle = inPlace ? 0 : guest.u32(at);
            kernel32().CloseHandle.handler([guest.u32(at)]);
            free(at);
            if (!long)
            {
                host.setRegisters?.({ edx: id });
                return handle;
            }
            guest.setPtr(wholeAddress(out), handle);
            guest.setPtr(wholeAddress(out) + ID, id);
            return wholeAddress(out);
        }) } : {},
        _Thrd_sleep: nothing('_Thrd_sleep(const xtime *until)', ([until])=>
            kernel32().Sleep.handler([between(now(), timeAt(wholeAddress(until)))])),
        _Thrd_yield: nothing('_Thrd_yield(void)', ()=>kernel32().Sleep.handler([0])),

        /** The time where the clock asked for is UTC, the one there is. */
        xtime_get: plain('int xtime_get(xtime *time, int clock)', ([time, clock])=>{
            if ((clock | 0) !== TIME_UTC)
            {
                return 0;
            }
            const at = now();
            guest.set64(wholeAddress(time), at / 1000000000n);
            guest.set32(wholeAddress(time) + 8, Number(at % 1000000000n));
            return TIME_UTC;
        }),
        /** 100 ns since 1970. */
        ...long || host.setRegisters ? { _Xtime_get_ticks: plain(
            '__int64 _Xtime_get_ticks(void)', ()=>quad(now() / 100n)) } : {},
        _Xtime_diff_to_millis: plain('int _Xtime_diff_to_millis(const xtime *until)',
            traps.TIME_LEFT.handler),
        _Xtime_diff_to_millis2: plain('int _Xtime_diff_to_millis2(const xtime *until, '
            + 'const xtime *from)', ([until, from])=>
            between(timeAt(wholeAddress(from)), timeAt(wholeAddress(until)))),
    };
}

/** mov ecx, [esp+4]; mov eax, [ecx]; jmp [eax] */
const DO_CALL = Uint8Array.of(0x8b, 0x4c, 0x24, 0x04, 0x8b, 0x01, 0xff, 0x20);
/** mov rax, [rcx]; jmp [rax] */
const DO_CALL_LONG = Uint8Array.of(0x48, 0x8b, 0x01, 0xff, 0x20);

/**
 * Where a thread `_Pad::_Launch` starts begins, the pad its argument: `mov ecx, [esp+4]`,
 * the pad's first virtual function, what the thread asked to have done as it ends, `ret 4`;
 * at 64 bits the same on a frame of 40 bytes, the pad in RCX already.
 *
 * @param {number} atExit @param {boolean} long
 */
const padStartCode = (atExit, long)=>{
    const [a, b, c, d] = [atExit, atExit >>> 8, atExit >>> 16, atExit >>> 24].map(x=>x & 0xff);
    return long
        ? Uint8Array.of(0x48, 0x83, 0xec, 0x28, 0x48, 0x8b, 0x01, 0xff, 0x10,
            0xb8, a, b, c, d, 0xff, 0xd0, 0x31, 0xc0, 0x48, 0x83, 0xc4, 0x28, 0xc3)
        : Uint8Array.of(0x8b, 0x4c, 0x24, 0x04, 0x8b, 0x01, 0xff, 0x10,
            0xb8, a, b, c, d, 0xff, 0xd0, 0x31, 0xc0, 0xc2, 0x04, 0x00);
};

/** Where `guardCode`'s unwind information, its function's entry and the handler lie. */
const GUARD = { UNWIND: 32, ENTRY: 48, HANDLER: 64 };
/**
 * routine(argument) under a frame whose handler is told of an exception going past, the
 * once kept where `onceUnwound` reads it. At 32 bits a registration at FS:[0], the once
 * after it; at 64 a frame of 56 bytes the function table describes, the once 40 in.
 *
 * @param {number} handler @param {boolean} long
 */
const guardCode = (handler, long)=>{
    const code = new Uint8Array(GUARD.HANDLER).fill(0xcc);
    const bytesOf = (/** @type {number} */ x)=>[x & 0xff, x >>> 8 & 0xff, x >>> 16 & 0xff, x >>> 24];
    // sub rsp, 56; mov [rsp+40], r8; mov rax, rcx; mov rcx, rdx; call rax; nop; add rsp, 56;
    // ret: a return address in the epilogue would be past the handler.
    const own = long ? [0x48, 0x83, 0xec, 0x38, 0x4c, 0x89, 0x44, 0x24, 0x28, 0x48, 0x89, 0xc8,
        0x48, 0x89, 0xd1, 0xff, 0xd0, 0x90, 0x48, 0x83, 0xc4, 0x38, 0xc3]
        // push [esp+12]; push handler; push fs:[0]; mov fs:[0], esp
        : [0xff, 0x74, 0x24, 0x0c, 0x68, ...bytesOf(handler), 0x64, 0xff, 0x35, 0, 0, 0, 0,
            0x64, 0x89, 0x25, 0, 0, 0, 0,
            // push [esp+20]; call [esp+20]; add esp, 4; pop fs:[0]; add esp, 8; ret
            0xff, 0x74, 0x24, 0x14, 0xff, 0x54, 0x24, 0x14, 0x83, 0xc4, 0x04,
            0x64, 0x8f, 0x05, 0, 0, 0, 0, 0x83, 0xc4, 0x08, 0xc3];
    code.set(own);
    if (long)
    {
        // Version 1 with a handler of both kinds, a prologue of four bytes, one code: 56 off RSP.
        code.set([0x19, 4, 1, 0, 4, 0x62, 0, 0, ...bytesOf(GUARD.HANDLER)], GUARD.UNWIND);
        code.set([...bytesOf(0), ...bytesOf(own.length), ...bytesOf(GUARD.UNWIND)], GUARD.ENTRY);
    }
    return code;
};
