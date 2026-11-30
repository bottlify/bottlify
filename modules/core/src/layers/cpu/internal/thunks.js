/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Guest-side call stubs: the only way host code gets called from the guest.
 *
 * An imported function's IAT slot points at one of these stubs. The stub raises
 * a trap on an I/O port carrying its id, the host handles it and leaves the
 * result in EAX, and the stub then returns like the real function would.
 *
 * What a stub *means* is not here: this layer emits x86 and reports which id
 * fired. The table of implementations belongs to the bridge, so a stub is
 * described by the only thing the machine needs to know about it -- how many
 * bytes it pops on return.
 */

/** Bytes each stub occupies; fixed so an id maps to an address arithmetically. */
export const STUB_SIZE = 16;

/**
 * What a forwarding stub pushes before it traps: every general register, by
 * `pushad`. The routine it stands in front of may take its arguments in any
 * register -- ECX and EDX under fastcall and thiscall, EAX under a compiler's
 * private convention -- and the trap sequence needs EAX and DX for itself. The
 * host restores the two it spends and drops the block before the stub jumps
 * on, so the caller's frame sits this many bytes above ESP while the trap is
 * being handled.
 */
export const FORWARD_SAVE = 32;

/**
 * Room for the table when nobody says otherwise. The module configures this
 * from the same number it reserves the guest region with; a table that believed
 * in more slots than the region holds would write stubs into whatever follows
 * it, which is the initial stack.
 */
export const DEFAULT_THUNK_CAPACITY = 32768 * STUB_SIZE;

/**
 * Emits one stub.
 *
 * EAX and EDX are clobbered on purpose: on stdcall and cdecl both are
 * caller-saved, and EAX is where the return value belongs anyway. A forwarding
 * stub is the exception, because what it forwards into may need either: it
 * saves everything first, and the host puts the two back (see `FORWARD_SAVE`).
 *
 * @param {Object} options
 * @param {number} options.trapId
 * @param {number} options.port      I/O port the host listens on.
 * @param {number} options.popBytes  Stack bytes the callee pops; 0 when the caller cleans up.
 * @param {boolean} [options.preserveResult]  Keep whatever EAX held on entry, in ECX.
 * @param {number} [options.forwardTo]  Guest address to jump to instead of returning.
 * @param {number} [options.address]    Where this stub will live; needed to reach it.
 * @param {boolean} [options.saveRegisters]
 *     `pushad` before the trap even when nothing forwards afterwards. Implied
 *     by `forwardTo`. Costs 32 bytes of the caller's stack, which is fine for
 *     a forwarding stub (rare, one per watched import) but too much to ask of
 *     every call a hot slot hook intercepts -- see `pushEdx`.
 * @param {boolean} [options.pushEdx]
 *     `push edx` alone before the trap: enough to protect FASTCALL's one
 *     register argument from the trap sequence's own `mov dx, port`, which
 *     would otherwise overwrite half of it before the host ever reads it.
 *     ECX needs no such protection -- nothing in the trap sequence touches
 *     it -- so this costs 4 bytes of stack rather than `saveRegisters`' 32,
 *     which matters for a hook: it runs on whatever stack depth the guest's
 *     own call already reached, and 32 extra bytes is 32 bytes a call near
 *     its thread's limit does not have to give.
 * @param {boolean} [options.holdEip]
 *     Emit neither `ret` nor a jump: the host decides where this call goes
 *     next -- back to the caller, or on into a second guest function -- by
 *     writing EIP itself while the trap is being handled, a decision a fixed
 *     byte pattern cannot make. For a slot hook, whose fallback target is not
 *     known until the handler has run.
 * @param {boolean} [options.long]  An x86-64 process's stub (`longStub`).
 * @returns {Uint8Array}
 */
export function buildStub(
    {
        trapId, port, popBytes, preserveResult = false, forwardTo = 0, address = 0,
        saveRegisters = false, pushEdx = false, holdEip = false, long = false,
    })
{
    const le16 = (/** @type {number} */ v)=>[v & 0xff, v >>> 8 & 0xff];
    const le32 = (/** @type {number} */ v)=>[...le16(v), v >>> 16 & 0xff, v >>> 24 & 0xff];
    if (long)
    {
        if (forwardTo !== 0 || saveRegisters || pushEdx)
        {
            throw new Error('a long-mode stub neither forwards nor saves registers yet');
        }
        return longStub(trapId, port, preserveResult, holdEip, le32);
    }

    const saves = forwardTo !== 0 || saveRegisters;

    // A forwarding stub is a place to watch a call from, not a place to answer
    // it: it traps so the host can see the arguments and then jumps into the
    // real function, which returns straight to the original caller with the
    // stack exactly as that function expects it. Nothing else can see calls
    // between two guest modules, and by definition they are the calls a host
    // trace has no record of.
    const jump = forwardTo === 0
        ? []
        // The trap is 10 bytes and the jump 5, so the target is relative to the
        // byte after all fifteen, plus whatever came before the trap.
        : [0xe9, ...le32(forwardTo - (address + (preserveResult ? 2 : 0) + 1 + 15))];

    const bytes = [
        // A stub reached by a `ret` is being handed a return value, and EAX is
        // both where that value is and where the trap id has to go. Moving it
        // aside first costs two bytes; ECX is caller-saved under every
        // convention here, so nothing was counting on it either.
        ...preserveResult ? [0x89, 0xc1] : [], // mov ecx, eax
        ...saves ? [0x60] : pushEdx ? [0x52] : [], // pushad, or just push edx
        0x66, 0xba, ...le16(port), // mov dx, port
        0xb8, ...le32(trapId), //     mov eax, trapId
        0xef, //                     out dx, eax   -> host handles it, leaves the result in EAX
        ...jump.length > 0
            ? jump
            // Nothing follows the trap: whatever the host wrote into EIP while
            // handling it is where this resumes, not the next byte here.
            : holdEip ? [] : popBytes > 0 ? [0xc2, ...le16(popBytes)] : [0xc3], // ret popBytes / ret
    ];
    if (bytes.length > STUB_SIZE)
    {
        throw new Error('stub does not fit its slot');
    }
    return new Uint8Array([...bytes, ...new Array(STUB_SIZE - bytes.length).fill(0xcc)]);
}

/**
 * An x86-64 process's stub. Under the x64 convention the first four arguments
 * are in RCX, RDX, R8 and R9 and the caller cleans the stack, so the stub pops
 * nothing; the trap sequence needs DX for the port, so RDX goes to R11 first,
 * a register the convention leaves to the callee, where the host reads the
 * second argument. A stub reached by a `ret` has no arguments and keeps the
 * value handed to it in RCX instead, as the 32-bit one keeps it in ECX.
 *
 * @param {number} trapId @param {number} port @param {boolean} preserveResult
 * @param {boolean} holdEip @param {(value: number) => number[]} le32
 * @returns {Uint8Array}
 */
function longStub(trapId, port, preserveResult, holdEip, le32){
    const bytes = [
        // A stub reached by a `ret` is handed a value, not arguments.
        ...preserveResult ? [0x48, 0x89, 0xc1] //       mov rcx, rax
            : [0x49, 0x89, 0xd3], //                    mov r11, rdx
        0xba, ...le32(port), //                          mov edx, port
        0xb8, ...le32(trapId), //                        mov eax, trapId
        0xef, //                                        out dx, eax
        ...holdEip ? [] : [0xc3], //                    ret
    ];
    if (bytes.length > STUB_SIZE)
    {
        throw new Error('stub does not fit its slot');
    }
    return new Uint8Array([...bytes, ...new Array(STUB_SIZE - bytes.length).fill(0xcc)]);
}

/**
 * A table of stubs laid out in guest memory.
 *
 * @param {Object} options
 * @param {number} options.base  Guest address of the first stub.
 * @param {number} options.port
 * @param {number} [options.capacity]  Bytes reserved for the table in the guest.
 * @param {boolean} [options.long]  Stubs for an x86-64 process (`longStub`).
 */
export function createThunkTable({ base, port, capacity = DEFAULT_THUNK_CAPACITY, long = false }){
    const slots = Math.floor(capacity / STUB_SIZE);
    /**
     * @type {{
     *   id: number, name: string, popBytes: number,
     *   address: number, preserveResult?: boolean, forwardTo?: number,
     *   saveRegisters?: boolean, pushEdx?: boolean, holdEip?: boolean,
     * }[]}
     */
    const entries = [];

    // Slot 0 is never dispatched: it holds the park loop. A handler that ends the
    // process cannot stop the machine from inside its own trap callback — the
    // guest would still execute the stub's `ret` and return into whatever the
    // stack happened to hold. Instead the return address is redirected here, and
    // the machine is stopped from outside the callback. `hlt` rather than a tight
    // jump so a parked guest costs nothing while it waits.
    entries.push({ id: 0, name: '<park>', popBytes: 0, address: base });
    // The next slot taken, and the slots a layout made elsewhere gave each
    // name (`follow`): a library's traps take the ids they took where the
    // machine's layout was made, so the stubs its routines jump to lie at the
    // same addresses in every process, whatever was registered before.
    let next = 1;
    let taken = 1;
    // The layout is the runtime's, shared by every process that follows it
    // (and read only); this table keeps how far each name has gone in it.
    /** @type {Map<string, number[]>} */
    let laid = new Map();
    let laidFrom = 0;
    /** @type {Map<string, number>} */
    const laidAt = new Map();
    /** The next slot `laid` gives `name` here, or undefined. @param {string} name */
    const laidSlot = name=>{
        const ids = laid.get(name);
        if (ids === undefined)
        {
            return undefined;
        }
        let at = laidAt.get(name) ?? 0;
        // A slot taken here before the layout was followed is not given again.
        while (at < ids.length && (ids[at] < laidFrom || entries[ids[at]] !== undefined))
        {
            at++;
        }
        laidAt.set(name, at + 1);
        return ids[at];
    };

    return {
        /** Address of the park loop: where a terminating call returns to. */
        get parkAddress(){
            return base;
        },

        /**
         * Takes a slot in the table and returns both ways of naming it: the id
         * the trap carries, and the address the guest calls.
         *
         * @param {string} name       For diagnostics: which import this is.
         * @param {number} popBytes   Stack bytes the callee pops.
         * @param {Object} [options]
         * @param {boolean} [options.preserveResult]
         * @param {number} [options.forwardTo]
         * @param {boolean} [options.saveRegisters]
         * @param {boolean} [options.pushEdx]
         * @param {boolean} [options.holdEip]
         * @returns {{ id: number, address: number }}
         * @throws when the table is full: the slot after the last one is not in
         *         the region reserved for the table, and what follows it is the
         *         guest's initial stack. Handing back that address writes
         *         executable bytes over the stack and the machine corrupts
         *         itself with nothing to say why -- so this refuses instead.
         *         Every caller but one binds the address it gets into guest
         *         code and has nothing to check; the one that can act on a
         *         failure, the COM vtable publisher, catches this and answers
         *         the guest with an out-of-memory result.
         */
        register(
            name, popBytes,
            {
                preserveResult = false, forwardTo = 0, saveRegisters = false, pushEdx = false,
                holdEip = false,
            } = {})
        {
            const id = laidSlot(name) ?? next;
            if (id >= slots)
            {
                throw new Error(`cpu: the stub table is full at ${slots} slots`
                    + ` (${capacity} bytes from ${base.toString(16)}); no room to register`
                    + ` ${name}`);
            }
            if (id === next)
            {
                next++;
            }
            taken++;
            const address = base + id * STUB_SIZE;
            entries[id] = { id, name, popBytes, address, preserveResult, forwardTo,
                saveRegisters, pushEdx, holdEip };
            return { id, address };
        },

        /**
         * Every slot taken so far by name, in the order each name took them:
         * the layout another process follows (`follow`).
         *
         * @returns {{ names: Map<string, number[]>, end: number }}
         */
        laidOut(){
            /** @type {Map<string, number[]>} */
            const names = new Map();
            for (const entry of entries)
            {
                if (entry !== undefined && entry.id !== 0)
                {
                    const ids = names.get(entry.name) ?? [];
                    ids.push(entry.id);
                    names.set(entry.name, ids);
                }
            }
            return { names, end: next };
        },

        /**
         * Gives each name the slots `layout` says it took, in that order, and
         * every slot nothing names from its end on.
         *
         * @param {{ names: Map<string, number[]>, end: number }} layout
         */
        follow(layout){
            laid = layout.names;
            laidFrom = next;
            laidAt.clear();
            next = Math.max(next, layout.end);
        },

        /**
         * One slot's bytes, for a stub taken after the table was written.
         *
         * Registration goes on for the life of a process -- a COM interface
         * published when a program first asks for it takes a slot per method,
         * and so does a stub standing in for an import nothing claims. Written
         * once at assembly and never again, the table holds zeroes where those
         * later slots are, and a guest calling one of them runs the zeroes.
         *
         * @param {number} id
         * @returns {Uint8Array}
         */
        stub(id){
            const entry = entries[id];
            if (!entry || id === 0)
            {
                throw new Error(`cpu: trap ${id} has no stub`);
            }
            return buildStub({
                trapId: entry.id,
                port,
                popBytes: entry.popBytes,
                preserveResult: entry.preserveResult,
                forwardTo: entry.forwardTo,
                address: entry.address,
                saveRegisters: entry.saveRegisters,
                pushEdx: entry.pushEdx,
                holdEip: entry.holdEip,
                long,
            });
        },

        /**
         * The bytes of the stub at `address`, which run as well wherever they
         * are copied: null where no stub taken so far lives, or where the stub
         * forwards (`forwardTo`'s jump is relative to its own slot). A system
         * call's export is these bytes themselves (`app.js`).
         *
         * @param {number} address
         * @returns {Uint8Array | null}
         */
        stubAt(address){
            const id = ((address >>> 0) - base) / STUB_SIZE;
            return Number.isInteger(id) && id > 0 && entries[id] !== undefined
                && !entries[id].forwardTo ? this.stub(id) : null;
        },

        /** How many slots have been taken, park loop included. */
        get count(){
            return taken;
        },

        /**
         * How many slots there are in total.
         *
         * Every published COM interface takes one per method and none are ever
         * given back, so this is a budget a long run spends. How close it is to
         * spent decides whether a program that keeps making objects meets a
         * refusal, and nothing could see it.
         */
        get capacity(){
            return slots;
        },

        /** @returns {Uint8Array} the whole table, ready to write at `base` */
        image(){
            const bytes = new Uint8Array(entries.length * STUB_SIZE);
            // hlt; jmp back to the hlt — the park loop in slot 0.
            bytes.set([0xf4, 0xeb, 0xfd], 0);
            for (const entry of entries)
            {
                // A slot a part left unused holds nothing a guest is handed.
                if (entry === undefined || entry.id === 0)
                {
                    continue;
                }
                bytes.set(
                    buildStub({
                        trapId: entry.id,
                        port,
                        popBytes: entry.popBytes,
                        preserveResult: entry.preserveResult,
                        forwardTo: entry.forwardTo,
                        address: entry.address,
                        saveRegisters: entry.saveRegisters,
                        pushEdx: entry.pushEdx,
                        holdEip: entry.holdEip,
                        long,
                    }),
                    entry.id * STUB_SIZE);
            }
            return bytes;
        },

        /** @param {number} id */
        lookup(id){
            return entries[id];
        },

        /** Slots taken, as `count`: a layout followed leaves gaps unused. */
        get size(){
            return taken;
        },
    };
}
