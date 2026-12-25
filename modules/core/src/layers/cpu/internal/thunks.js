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
 * @param {boolean} [options.long]  An x86-64 process's stub.
 * @returns {Uint8Array}
 */
export function buildStub(options){
    const bytes = new Uint8Array(STUB_SIZE);
    putStub(bytes, 0, options.trapId, options.port, options.long ?? false, options);
    return bytes;
}

/**
 * Serialize into the owner's slot without forming a byte list for each entry.
 * @param {Uint8Array} out @param {number} at @param {number} id
 * @param {number} port @param {boolean} long
 * @param {Omit<Parameters<typeof buildStub>[0], 'trapId' | 'port'>} options
 */
function putStub(out, at, id, port, long, options){
    const { popBytes, preserveResult, forwardTo = 0, address = 0,
        saveRegisters, pushEdx, holdEip } = options;
    const end = at + STUB_SIZE;
    if (long)
    {
        if (forwardTo !== 0 || saveRegisters || pushEdx)
        {
            throw new Error('a long-mode stub neither forwards nor saves registers yet');
        }
        // The x64 convention saves the second argument, or a previous result.
        out[at++] = preserveResult ? 0x48 : 0x49;
        out[at++] = 0x89;
        out[at++] = preserveResult ? 0xc1 : 0xd3;
    }
    else
    {
        const saves = forwardTo !== 0 || saveRegisters;
        const prefix = (preserveResult ? 2 : 0) + (saves || pushEdx ? 1 : 0);
        const suffix = forwardTo ? 5 : holdEip ? 0 : popBytes > 0 ? 3 : 1;
        if (prefix + 10 + suffix > STUB_SIZE)
        {
            throw new Error('stub does not fit its slot');
        }
        if (preserveResult)
        {
            out[at++] = 0x89;
            out[at++] = 0xc1;
        }
        if (saves || pushEdx)
        {
            out[at++] = saves ? 0x60 : 0x52;
        }
        out[at++] = 0x66;
    }
    out[at++] = 0xba;
    out[at++] = port;
    out[at++] = port >>> 8;
    if (long)
    {
        out[at++] = port >>> 16;
        out[at++] = port >>> 24;
    }
    out[at++] = 0xb8;
    out[at++] = id;
    out[at++] = id >>> 8;
    out[at++] = id >>> 16;
    out[at++] = id >>> 24;
    out[at++] = 0xef;
    if (forwardTo)
    {
        // A forwarding slot uses all sixteen bytes.
        const delta = forwardTo - (address + STUB_SIZE);
        out[at++] = 0xe9;
        out[at++] = delta;
        out[at++] = delta >>> 8;
        out[at++] = delta >>> 16;
        out[at++] = delta >>> 24;
    }
    else if (!holdEip)
    {
        if (!long && popBytes > 0)
        {
            out[at++] = 0xc2;
            out[at++] = popBytes;
            out[at++] = popBytes >>> 8;
        }
        else
        {
            out[at++] = 0xc3;
        }
    }
    out.fill(0xcc, at, end);
}

/** What a stub of a table is made of, its place apart (`buildStub`).
 * @typedef {{ popBytes: number, preserveResult?: boolean, forwardTo?: number,
 *     saveRegisters?: boolean, pushEdx?: boolean, holdEip?: boolean }} StubShape */

/**
 * A table of stubs in guest memory from `base`, `capacity` bytes, x86-64 ones where `long`.
 * The `librarySlots` after the park loop are the engine's libraries', each its own (`within`),
 * so their stubs lie at the same addresses in every process.
 *
 * @param {{ base: number, port: number, capacity?: number, librarySlots?: number,
 *     long?: boolean }} options
 */
export function createThunkTable(options){
    const { base, port, capacity = DEFAULT_THUNK_CAPACITY, librarySlots = 0,
        long = false } = options;
    const slots = Math.floor(capacity / STUB_SIZE);
    /**
     * By id, what a stub is made of: of a plain one, as nearly all are, the bytes it pops
     * alone. A process takes thousands at its start.
     *
     * @type {(number | StubShape)[]}
     */
    const entries = [];
    /** @param {number} id @returns {StubShape} */
    const shapeOf = id=>{
        const entry = entries[id];
        return typeof entry === 'number' ? { popBytes: entry } : entry;
    };
    /** @param {number} id */
    const addressOf = id=>base + id * STUB_SIZE;

    // Slot 0 is never dispatched: it holds the park loop. A handler that ends the
    // process cannot stop the machine from inside its own trap callback - the
    // guest would still execute the stub's `ret` and return into whatever the
    // stack happened to hold. Instead the return address is redirected here, and
    // the machine is stopped from outside the callback. `hlt` rather than a tight
    // jump so a parked guest costs nothing while it waits.
    entries.push(0);
    let next = 1 + librarySlots;
    let taken = 1;
    /** A library's own slots while its exports are made: [next, end). */
    let own = /** @type {{ next: number, end: number } | null} */ (null);

    /** @param {Uint8Array} out @param {number} at @param {number} id */
    const putSlot = (out, at, id)=>{
        if (id && entries[id] !== undefined)
        {
            putStub(out, at, id, port, long, { ...shapeOf(id), address: addressOf(id) });
            return;
        }
        // Padding and unused slots must be zero even on a recycled page.
        out.fill(0, at, at + STUB_SIZE);
        if (!id)
        {
            out[at] = 0xf4;
            out[at + 1] = 0xeb;
            out[at + 2] = 0xfd;
        }
    };

    /** @param {Uint8Array} part @param {number} offset */
    const fillSlots = (part, offset)=>{
        let id = Math.floor(offset / STUB_SIZE);
        for (let at = id * STUB_SIZE - offset; at < part.length; at += STUB_SIZE, id++)
        {
            if (at >= 0 && at + STUB_SIZE <= part.length)
            {
                putSlot(part, at, id);
                continue;
            }
            // Normal tables and frames are slot-aligned. A narrow external
            // writer can split a slot, so keep only this fragment's bytes.
            const slot = new Uint8Array(STUB_SIZE);
            putSlot(slot, 0, id);
            for (let i = Math.max(0, at); i < Math.min(part.length, at + STUB_SIZE); i++)
            {
                part[i] = slot[i - at];
            }
        }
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
            const id = own ? own.next : next;
            if (own && id >= own.end)
            {
                throw new Error(`cpu: no slot left for ${name} in its library's part of the`
                    + ' stub table (process/library-layout.js)');
            }
            if (id >= slots)
            {
                throw new Error(`cpu: the stub table is full at ${slots} slots`
                    + ` (${capacity} bytes from ${base.toString(16)}); no room to register`
                    + ` ${name}`);
            }
            if (own)
            {
                own.next++;
            }
            else
            {
                next++;
            }
            taken++;
            entries[id] = preserveResult || forwardTo !== 0 || saveRegisters || pushEdx || holdEip
                ? { popBytes, preserveResult, forwardTo, saveRegisters, pushEdx, holdEip }
                : popBytes;
            return { id, address: addressOf(id) };
        },

        /**
         * Runs `place` with the stubs it registers taken from a library's own
         * slots, [from, to) of the libraries'. `place` is given what answers
         * how many it has taken.
         *
         * @template T @param {number} from @param {number} to
         * @param {(taken: () => number) => T} place @returns {T}
         */
        within(from, to, place){
            const outer = own;
            const part = { next: 1 + from, end: 1 + to };
            own = part;
            try
            {
                return place(()=>part.next - 1 - from);
            }
            finally
            {
                own = outer;
            }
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
            if (entries[id] === undefined || id === 0)
            {
                throw new Error(`cpu: trap ${id} has no stub`);
            }
            const bytes = new Uint8Array(STUB_SIZE);
            putSlot(bytes, 0, id);
            return bytes;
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
                && !shapeOf(id).forwardTo ? this.stub(id) : null;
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

        /** @param {import('../../../system/port.js').WriteInto} write */
        writeInto(write){
            write(base, entries.length * STUB_SIZE, fillSlots);
        },

        /** @param {number} id @param {import('../../../system/port.js').WriteInto} write */
        writeSlot(id, write){
            if (entries[id] === undefined || !id)
            {
                throw new Error(`cpu: trap ${id} has no stub`);
            }
            write(addressOf(id), STUB_SIZE, (part, offset)=>
                fillSlots(part, id * STUB_SIZE + offset));
        },

        /** @returns {Uint8Array} a private image when a caller needs to keep one */
        image(){
            const bytes = new Uint8Array(entries.length * STUB_SIZE);
            fillSlots(bytes, 0);
            return bytes;
        },

        /** Slots taken, as `count`: a library's own slots may lie unused. */
        get size(){
            return taken;
        },
    };
}
