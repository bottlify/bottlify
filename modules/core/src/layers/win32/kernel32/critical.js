/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { guestException } from '../common/raise.js';
import { imm32 } from '../../../system/x86.js';

/**
 * Critical sections that stay in the guest.
 *
 * Entering and leaving a section is the most frequent call a program makes
 * into the system, and on Windows it never leaves the process: the structure
 * the program passes is the lock, and only a contended entry or a release
 * that owes somebody a wake goes to the kernel. Crossing into the host for
 * every one of them was the largest single boundary this engine paid --
 * measured on a real title, eighty-four thousand crossings in nine seconds of
 * loading, more than all of the drawing together.
 *
 * So the fast path is a few guest instructions, written once into memory the
 * processor executes, and every export the program binds to points at them.
 * The algorithm is the one Windows itself used before Vista, on the same
 * fields of the same structure:
 *
 *   LockCount       -1 free; otherwise one less than the threads that want it
 *   RecursionCount  how many times the owner has entered
 *   OwningThread    the owner's id, which is what FS:[0x24] holds
 *
 * Entering increments LockCount atomically; a result of zero means it was
 * free and the thread owns it. Anything else means an owner exists: if that
 * is us the recursion count grows, otherwise the thread waits -- through a
 * trap, since waiting is the scheduler's. Leaving decrements RecursionCount,
 * clears the owner at zero, then decrements LockCount; a result at or above
 * zero says somebody incremented it to wait, and the wake is a trap too.
 *
 * The increment and decrement are `lock`ed single instructions and the
 * scheduler only ever preempts between instructions, which is the whole of
 * what makes the fast path safe. The owner is written *after* the increment
 * that took the lock, exactly as Windows does it, so a thread that loses the
 * race sees either no owner or a stranger and waits in both cases; the
 * hand-off writes the owner for it before it is woken.
 *
 * A hand-off is not first come, first served, as it is not on Windows since
 * Server 2003 SP1: until the thread handed the section has run, a running
 * thread that enters takes it back (`roadmap/decisions.md` A303).
 *
 * What the host keeps per section is only what a wait needs: who is queued,
 * and how many wakes arrived before their waiter did. That second number is
 * the semaphore Windows uses for the same purpose -- a thread can increment
 * LockCount, be preempted before it traps, and be woken by a release that
 * happens in between; the wake must not be lost.
 */

/**
 * Field offsets of RTL_CRITICAL_SECTION for a pointer of `size` bytes:
 * DebugInfo, LockCount, RecursionCount, OwningThread, LockSemaphore and
 * SpinCount -- 24 bytes in a 32-bit process, 40 in a 64-bit one, where
 * DebugInfo and the three handle-sized fields after the counts widen.
 *
 * @param {number} [size]  4 or 8
 */
export const criticalLayout = (size = 4)=>Object.freeze({
    LOCK_COUNT: size,
    RECURSION_COUNT: size + 4,
    OWNING_THREAD: size + 8,
    LOCK_SEMAPHORE: 2 * size + 8,
    SPIN_COUNT: 3 * size + 8,
    SIZE: 4 * size + 8,
});

/** The 32-bit layout, which the guest code below is assembled against. */
export const CS = criticalLayout(4);

/** What a wait on a section whose LockSemaphore is no handle raises, not continuable. */
const STATUS_INVALID_HANDLE = 0xc0000008;
const EXCEPTION_NONCONTINUABLE = 1;

/**
 * How long a waiter may be passed over by threads that enter before it has run:
 * past this the section it is handed is its own, or a thread that leaves and
 * enters in a loop could keep it waiting for ever.
 */
export const PASSED_OVER_MS = 100;

/** Where a thread's id lives in its environment block. */
const TEB_THREAD_ID = 0x24;

/**
 * Two counters the fast path keeps in guest memory, because nothing on the
 * host side sees a call that never crosses. Read for diagnostics.
 */
export const COUNTERS = {
    ENTERED: 0,
    LEFT: 4,
    SIZE: 8,
};


/**
 * `jmp rel32` to an absolute target, from the instruction's own position.
 *
 * @param {number} from  Where the jump instruction starts.
 * @param {number} to
 * @returns {number[]}
 */
const jump = (from, to)=>[0xe9, ...imm32((to - (from + 5)) | 0)];

/**
 * VOID EnterCriticalSection(LPCRITICAL_SECTION), as guest code.
 *
 *     mov ecx, [esp+4]
 *     mov eax, fs:[0x24]
 *     lock inc dword [counters.entered]
 *     lock inc dword [ecx+LockCount]
 *     jnz taken
 *     mov [ecx+OwningThread], eax
 *     mov dword [ecx+RecursionCount], 1
 *     ret 4
 *   taken:
 *     cmp [ecx+OwningThread], eax
 *     jne wait
 *     inc dword [ecx+RecursionCount]
 *     ret 4
 *   wait:
 *     jmp <cs-wait>          ; the trap answers the caller with the same stack
 *
 * @param {number} at        Where these bytes will live.
 * @param {number} waitTrap  The host's wait, a stdcall of one argument.
 * @param {number} counters  The counters block.
 * @returns {Uint8Array}
 */
export function enterCode(at, waitTrap, counters){
    const body = [
        0x8b, 0x4c, 0x24, 0x04,                                      // mov ecx, [esp+4]
        0x64, 0xa1, ...imm32(TEB_THREAD_ID),                         // mov eax, fs:[0x24]
        0xf0, 0xff, 0x05, ...imm32(counters + COUNTERS.ENTERED),     // lock inc [entered]
        0xf0, 0xff, 0x41, CS.LOCK_COUNT,                             // lock inc [ecx+4]
        0x75, 0x0d,                                                  // jnz taken (+13)
        0x89, 0x41, CS.OWNING_THREAD,                                // mov [ecx+12], eax
        0xc7, 0x41, CS.RECURSION_COUNT, ...imm32(1),                 // mov [ecx+8], 1
        0xc2, 0x04, 0x00,                                            // ret 4
        // taken:
        0x39, 0x41, CS.OWNING_THREAD,                                // cmp [ecx+12], eax
        0x75, 0x06,                                                  // jne wait (+6)
        0xff, 0x41, CS.RECURSION_COUNT,                              // inc [ecx+8]
        0xc2, 0x04, 0x00,                                            // ret 4
    ];
    // wait:
    return new Uint8Array([...body, ...jump(at + body.length, waitTrap)]);
}

/**
 * VOID LeaveCriticalSection(LPCRITICAL_SECTION), as guest code.
 *
 *     mov ecx, [esp+4]
 *     lock inc dword [counters.left]
 *     dec dword [ecx+RecursionCount]
 *     jnz nested
 *     mov dword [ecx+OwningThread], 0
 *     lock dec dword [ecx+LockCount]
 *     jge wake               ; somebody incremented it to wait
 *     ret 4
 *   nested:
 *     lock dec dword [ecx+LockCount]
 *     ret 4
 *   wake:
 *     jmp <cs-wake>
 *
 * @param {number} at
 * @param {number} wakeTrap
 * @param {number} counters
 * @returns {Uint8Array}
 */
export function leaveCode(at, wakeTrap, counters){
    const body = [
        0x8b, 0x4c, 0x24, 0x04,                                      // mov ecx, [esp+4]
        0xf0, 0xff, 0x05, ...imm32(counters + COUNTERS.LEFT),        // lock inc [left]
        0xff, 0x49, CS.RECURSION_COUNT,                              // dec [ecx+8]
        0x75, 0x10,                                                  // jnz nested (+16)
        0xc7, 0x41, CS.OWNING_THREAD, ...imm32(0),                   // mov [ecx+12], 0
        0xf0, 0xff, 0x49, CS.LOCK_COUNT,                             // lock dec [ecx+4]
        0x7d, 0x0a,                                                  // jge wake (+10)
        0xc2, 0x04, 0x00,                                            // ret 4
        // nested:
        0xf0, 0xff, 0x49, CS.LOCK_COUNT,                             // lock dec [ecx+4]
        0xc2, 0x04, 0x00,                                            // ret 4
    ];
    // wake:
    return new Uint8Array([...body, ...jump(at + body.length, wakeTrap)]);
}

/**
 * BOOL TryEnterCriticalSection(LPCRITICAL_SECTION), as guest code. Never
 * traps: a try that would wait answers FALSE instead. A try that takes the
 * section counts as an entry, so that entries and leaves still pair up for
 * a program that takes its sections this way and leaves them as any other.
 * Each way of taking it counts for itself rather than jumping back to a
 * shared tail: under the translator a jump backwards in a routine this small
 * cost the call more than all the rest of it.
 *
 *     mov ecx, [esp+4]
 *     mov edx, fs:[0x24]
 *     push ebx                           ; callee-saved, and the only register left
 *     xor ebx, ebx
 *     mov eax, -1
 *     lock cmpxchg [ecx+LockCount], ebx  ; free -> owned, in one instruction
 *     pop ebx
 *     jnz held
 *     mov [ecx+OwningThread], edx
 *     mov dword [ecx+RecursionCount], 1
 *     lock inc dword [counters.entered]
 *     mov eax, 1
 *     ret 4
 *   held:
 *     cmp [ecx+OwningThread], edx
 *     jne no
 *     lock inc dword [ecx+LockCount]
 *     inc dword [ecx+RecursionCount]
 *     lock inc dword [counters.entered]
 *     mov eax, 1
 *     ret 4
 *   no:
 *     xor eax, eax
 *     ret 4
 *
 * @param {number} counters  The counters block.
 * @returns {Uint8Array}
 */
export function tryEnterCode(counters){
    return new Uint8Array([
        0x8b, 0x4c, 0x24, 0x04,                                      // mov ecx, [esp+4]
        0x64, 0x8b, 0x15, ...imm32(TEB_THREAD_ID),                   // mov edx, fs:[0x24]
        0x53,                                                        // push ebx
        0x31, 0xdb,                                                  // xor ebx, ebx
        0xb8, ...imm32(-1),                                          // mov eax, -1
        0xf0, 0x0f, 0xb1, 0x59, CS.LOCK_COUNT,                       // lock cmpxchg [ecx+4], ebx
        0x5b,                                                        // pop ebx (flags kept)
        0x75, 0x19,                                                  // jnz held (+25)
        0x89, 0x51, CS.OWNING_THREAD,                                // mov [ecx+12], edx
        0xc7, 0x41, CS.RECURSION_COUNT, ...imm32(1),                 // mov [ecx+8], 1
        0xf0, 0xff, 0x05, ...imm32(counters + COUNTERS.ENTERED),     // lock inc [entered]
        0xb8, ...imm32(1),                                           // mov eax, 1
        0xc2, 0x04, 0x00,                                            // ret 4
        // held:
        0x39, 0x51, CS.OWNING_THREAD,                                // cmp [ecx+12], edx
        0x75, 0x16,                                                  // jne no (+22)
        0xf0, 0xff, 0x41, CS.LOCK_COUNT,                             // lock inc [ecx+4]
        0xff, 0x41, CS.RECURSION_COUNT,                              // inc [ecx+8]
        0xf0, 0xff, 0x05, ...imm32(counters + COUNTERS.ENTERED),     // lock inc [entered]
        0xb8, ...imm32(1),                                           // mov eax, 1
        0xc2, 0x04, 0x00,                                            // ret 4
        // no:
        0x31, 0xc0,                                                  // xor eax, eax
        0xc2, 0x04, 0x00,                                            // ret 4
    ]);
}

/** The 64-bit layout, which the x86-64 below is assembled against. */
const CS64 = criticalLayout(8);

/** Where a thread's id lives in its 64-bit environment block, read through GS. */
const TEB64_THREAD_ID = 0x48;

/**
 * The ModRM and SIB of an absolute `[disp32]` at 64 bits, for the operation
 * `reg` names, and the address: a counter the engine placed under 2 GiB,
 * where a disp32 sign-extends to itself.
 *
 * @param {number} reg  The ModRM reg field, or an opcode's extension.
 * @param {number} address
 * @returns {number[]}
 */
const absolute64 = (reg, address)=>{
    if (address >>> 0 >= 0x80000000)
    {
        throw new Error(`critical sections: counters at 0x${(address >>> 0).toString(16)}, `
            + 'past what a disp32 reaches at 64 bits');
    }
    return [reg << 3 | 0x04, 0x25, ...imm32(address)];
};

/**
 * EnterCriticalSection in a 64-bit process: the routine `enterCode` is, the
 * section in RCX and the 40-byte layout's fields, the owner written whole
 * (eight bytes, the id zero-extended, as a HANDLE is). The wait is the same
 * trap, reached by the `jmp rel32` at `jump`.
 *
 *     mov eax, gs:[0x48]
 *     lock inc dword [counters.entered]
 *     lock inc dword [rcx+LockCount]
 *     jnz taken
 *     mov [rcx+OwningThread], rax
 *     mov dword [rcx+RecursionCount], 1
 *     ret
 *   taken:
 *     cmp [rcx+OwningThread], rax
 *     jne wait
 *     inc dword [rcx+RecursionCount]
 *     ret
 *   wait:
 *     jmp <wait trap>
 *
 * @param {number} counters
 * @returns {{ code: Uint8Array, jump: number }}
 */
export function enterLongCode(counters){
    const body = [
        0x65, 0x8b, ...absolute64(0, TEB64_THREAD_ID),               // mov eax, gs:[0x48]
        0xf0, 0xff, ...absolute64(0, counters + COUNTERS.ENTERED),   // lock inc [entered]
        0xf0, 0xff, 0x41, CS64.LOCK_COUNT,                           // lock inc [rcx+8]
        0x75, 0x0c,                                                  // jnz taken (+12)
        0x48, 0x89, 0x41, CS64.OWNING_THREAD,                        // mov [rcx+16], rax
        0xc7, 0x41, CS64.RECURSION_COUNT, ...imm32(1),               // mov [rcx+12], 1
        0xc3,                                                        // ret
        // taken:
        0x48, 0x39, 0x41, CS64.OWNING_THREAD,                        // cmp [rcx+16], rax
        0x75, 0x04,                                                  // jne wait (+4)
        0xff, 0x41, CS64.RECURSION_COUNT,                            // inc [rcx+12]
        0xc3,                                                        // ret
    ];
    // wait:
    return { code: new Uint8Array([...body, 0xe9, ...imm32(0)]), jump: body.length + 1 };
}

/**
 * LeaveCriticalSection in a 64-bit process, as `leaveCode` is at 32 bits.
 *
 *     lock inc dword [counters.left]
 *     dec dword [rcx+RecursionCount]
 *     jnz nested
 *     mov qword [rcx+OwningThread], 0
 *     lock dec dword [rcx+LockCount]
 *     jge wake
 *     ret
 *   nested:
 *     lock dec dword [rcx+LockCount]
 *     ret
 *   wake:
 *     jmp <wake trap>
 *
 * @param {number} counters
 * @returns {{ code: Uint8Array, jump: number }}
 */
export function leaveLongCode(counters){
    const body = [
        0xf0, 0xff, ...absolute64(0, counters + COUNTERS.LEFT),      // lock inc [left]
        0xff, 0x49, CS64.RECURSION_COUNT,                            // dec [rcx+12]
        0x75, 0x0f,                                                  // jnz nested (+15)
        0x48, 0xc7, 0x41, CS64.OWNING_THREAD, ...imm32(0),           // mov qword [rcx+16], 0
        0xf0, 0xff, 0x49, CS64.LOCK_COUNT,                           // lock dec [rcx+8]
        0x7d, 0x06,                                                  // jge wake (+6)
        0xc3,                                                        // ret
        // nested:
        0xf0, 0xff, 0x49, CS64.LOCK_COUNT,                           // lock dec [rcx+8]
        0xc3,                                                        // ret
    ];
    // wake:
    return { code: new Uint8Array([...body, 0xe9, ...imm32(0)]), jump: body.length + 1 };
}

/**
 * TryEnterCriticalSection in a 64-bit process, as `tryEnterCode` is at 32
 * bits; R8, which the caller does not keep, holds the zero RBX held.
 *
 *     mov edx, gs:[0x48]
 *     xor r8d, r8d
 *     mov eax, -1
 *     lock cmpxchg [rcx+LockCount], r8d
 *     jnz held
 *     mov [rcx+OwningThread], rdx
 *     mov dword [rcx+RecursionCount], 1
 *     lock inc dword [counters.entered]
 *     mov eax, 1
 *     ret
 *   held:
 *     cmp [rcx+OwningThread], rdx
 *     jne no
 *     lock inc dword [rcx+LockCount]
 *     inc dword [rcx+RecursionCount]
 *     lock inc dword [counters.entered]
 *     mov eax, 1
 *     ret
 *   no:
 *     xor eax, eax
 *     ret
 *
 * @param {number} counters
 * @returns {Uint8Array}
 */
export function tryEnterLongCode(counters){
    const entered = absolute64(0, counters + COUNTERS.ENTERED);
    return new Uint8Array([
        0x65, 0x8b, ...absolute64(2, TEB64_THREAD_ID),               // mov edx, gs:[0x48]
        0x45, 0x31, 0xc0,                                            // xor r8d, r8d
        0xb8, ...imm32(-1),                                          // mov eax, -1
        0xf0, 0x44, 0x0f, 0xb1, 0x41, CS64.LOCK_COUNT,               // lock cmpxchg [rcx+8], r8d
        0x75, 0x19,                                                  // jnz held (+25)
        0x48, 0x89, 0x51, CS64.OWNING_THREAD,                        // mov [rcx+16], rdx
        0xc7, 0x41, CS64.RECURSION_COUNT, ...imm32(1),               // mov [rcx+12], 1
        0xf0, 0xff, ...entered,                                      // lock inc [entered]
        0xb8, ...imm32(1),                                           // mov eax, 1
        0xc3,                                                        // ret
        // held:
        0x48, 0x39, 0x51, CS64.OWNING_THREAD,                        // cmp [rcx+16], rdx
        0x75, 0x15,                                                  // jne no (+21)
        0xf0, 0xff, 0x41, CS64.LOCK_COUNT,                           // lock inc [rcx+8]
        0xff, 0x41, CS64.RECURSION_COUNT,                            // inc [rcx+12]
        0xf0, 0xff, ...entered,                                      // lock inc [entered]
        0xb8, ...imm32(1),                                           // mov eax, 1
        0xc3,                                                        // ret
        // no:
        0x31, 0xc0,                                                  // xor eax, eax
        0xc3,                                                        // ret
    ]);
}

/**
 * @typedef {Object} CriticalHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {() => any} currentThread
 * @property {(thread: any, reason: string) => void} block
 * @property {(thread: any, result?: number) => boolean} wake
 * @property {(thread: any, reason: string) => boolean} rewait  Takes the wake from the wait
 *           `reason` names back from a thread that has not run since; false where it has.
 * @property {() => number} now  The guest's clock, for how long a waiter has been passed over.
 * @property {(thread?: any) => any} park
 * @property {(bytes: number) => number} allocate
 *           Guest memory for the two counters the fast paths keep.
 * @property {number} [pointerSize]  8 in a 64-bit process; absent, 4.
 * @property {(handle: number) => boolean} [isHandle]  Whether a handle names an
 *           object; without it a section's LockSemaphore is not looked at.
 */

/**
 * The host's half: the queue behind a contended section, and the wake that
 * hands it over.
 *
 * @param {CriticalHost} host
 */
export function createCriticalSections(host){
    const { guest } = host;
    const cs = criticalLayout(host.pointerSize);
    /** @typedef {{ thread: any, since: number, reason: string }} Waiter */
    /**
     * @typedef {Object} Queue
     * @property {Waiter[]} waiters
     * @property {number} owed
     *           Wakes that arrived before their waiter did. A thread that has
     *           incremented LockCount and not yet trapped is owed exactly one.
     * @property {Waiter | null} handed  The waiter handed the section last.
     */
    /** @type {Map<number, Queue>} */
    const queues = new Map();
    let takenBack = 0;
    let waits = 0;
    let wakes = 0;
    let handoffs = 0;
    /**
     * The counters block, zeroed once made: the fast paths only ever
     * increment it. Made on first use rather than here, because this is
     * built before the memory it would come from is mapped.
     */
    let counters = 0;
    const countersBlock = ()=>{
        if (counters === 0)
        {
            counters = host.allocate(COUNTERS.SIZE);
            guest.fill(counters, 0, COUNTERS.SIZE);
        }
        return counters;
    };

    /** @param {number} address */
    const queueAt = address=>{
        let queue = queues.get(address);
        if (!queue)
        {
            queue = { waiters: [], owed: 0, handed: null };
            queues.set(address, queue);
        }
        return queue;
    };

    /**
     * Makes `thread` the owner in the structure, the way the fast path would
     * have for itself. Written by whoever hands over, because the thread
     * receiving it is not running.
     *
     * @param {number} address @param {any} thread
     */
    const handOver = (address, thread)=>{
        guest.set32(address + cs.OWNING_THREAD, thread.id);
        guest.set32(address + cs.RECURSION_COUNT, 1);
        handoffs++;
    };

    return {
        /** Where the fast paths count themselves; theirs to increment, ours to read. */
        counters: countersBlock,

        /**
         * The fast path found an owner that was not the caller. LockCount
         * already counts the caller; nothing here touches it.
         *
         * @param {number} address
         */
        wait(address){
            waits++;
            // The semaphore a contended entry waits on is made when first
            // needed, and one there that names nothing fails the wait, which
            // Windows raises (Wine's kernel32 sync.c test_crit_section).
            const semaphore = guest.u32(address + cs.LOCK_SEMAPHORE);
            if (semaphore !== 0 && host.isHandle && !host.isHandle(semaphore))
            {
                throw guestException(STATUS_INVALID_HANDLE, EXCEPTION_NONCONTINUABLE);
            }
            const thread = host.currentThread();
            const queue = queueAt(address);
            if (queue.owed > 0)
            {
                // The owner left between the caller's increment and this
                // trap, and its wake found nobody: it is ours.
                queue.owed--;
                handOver(address, thread);
                return 0;
            }
            // Handed to a waiter that has not run since: the running thread takes it.
            const { handed } = queue;
            if (handed && guest.u32(address + cs.OWNING_THREAD) === handed.thread.id
                && host.now() - handed.since < PASSED_OVER_MS
                && host.rewait(handed.thread, handed.reason))
            {
                queue.handed = null;
                queue.waiters.unshift(handed);
                takenBack++;
                handOver(address, thread);
                return 0;
            }
            // The structure as the waiter saw it, for the report's blocked-thread
            // line: a wait with no owner names a lost release, not contention.
            const reason = `critical section 0x${address.toString(16)}`
                + ` (lock ${guest.u32(address + cs.LOCK_COUNT) | 0},`
                + ` owner ${guest.u32(address + cs.OWNING_THREAD)},`
                + ` recursion ${guest.u32(address + cs.RECURSION_COUNT) | 0}, me ${thread.id})`;
            queue.waiters.push({ thread, since: host.now(), reason });
            host.block(thread, reason);
            return host.park(thread);
        },

        /**
         * The fast path's decrement found LockCount at or above zero: at least
         * one thread has incremented it to wait, whether or not it has reached
         * `wait` yet.
         *
         * @param {number} address
         */
        wake(address){
            wakes++;
            const queue = queueAt(address);
            // A suspended waiter is not waiting while it is suspended, so the
            // section goes to the first that can run. With none, the release
            // is owed, as a wake that came before its waiter is.
            const at = queue.waiters.findIndex(({ thread })=>!(thread.suspendCount > 0));
            if (at >= 0)
            {
                const [next] = queue.waiters.splice(at, 1);
                queue.handed = next;
                handOver(address, next.thread);
                host.wake(next.thread, 0);
                return 0;
            }
            queue.owed++;
            return 0;
        },

        /**
         * A thread has been resumed: if it is queued behind a section whose
         * release was owed while nobody could take it, the section is its own.
         *
         * @param {any} thread
         */
        resumed(thread){
            for (const [address, queue] of queues)
            {
                const at = queue.waiters.findIndex(waiter=>waiter.thread === thread);
                if (at >= 0 && queue.owed > 0)
                {
                    queue.owed--;
                    queue.waiters.splice(at, 1);
                    handOver(address, thread);
                    host.wake(thread, 0);
                    return;
                }
            }
        },

        /**
         * A section being deleted or reinitialised takes its queue with it.
         *
         * @param {number} address
         */
        forget(address){
            queues.delete(address);
        },

        /** @returns {string[]} one line per thread queued behind a section */
        waiting: ()=>[...queues].flatMap(([address, queue])=>
            queue.waiters.map(({ thread })=>
                `${thread.name}: critical section 0x${address.toString(16)}`)),

        diagnostics: ()=>({
            // What never crossed into the host, which is the point of all this.
            entered: counters === 0 ? 0 : guest.u32(counters + COUNTERS.ENTERED),
            left: counters === 0 ? 0 : guest.u32(counters + COUNTERS.LEFT),
            waits,
            wakes,
            handoffs,
            takenBack,
            queued: [...queues.values()].reduce((total, queue)=>total + queue.waiters.length, 0),
            owed: [...queues.values()].reduce((total, queue)=>total + queue.owed, 0),
        }),
    };
}
