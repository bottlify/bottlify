/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a watch of faults (`win32.faultWatch`) may look at and do: the program's memory, what lies
 * where in it, its modules, its threads and their registers. The watch is a module of the
 * embedder's own, which the engine knows nothing of.
 * cold: a diagnostic, none of it there unless asked for.
 */

const SHORT = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];

/** @param {unknown} path */
const fileOf = path=>String(path).split(/[\\/]/u).at(-1) ?? '';

/**
 * @param {{ make: (host: object, asked: object) => {
 *     mapped: (base: number, name: string) => void, fault: (fault: object) => boolean },
 *     asked: object }} watch
 * @param {{ guest: any, memory: any, pointerSize: 4 | 8, modules: any, kernel: any, registers: any,
 *     regionAt: (address: number) => object | null }} process
 */
export function createFaultWatch({ make, asked }, process){
    const { guest, memory, pointerSize, modules, kernel, registers, regionAt } = process;
    /** The name a library's export table has of it. @param {number} base */
    const exportedName = base=>{
        const nt = base + guest.u32(base + 0x3c);
        const table = guest.u32(nt + 24 + (pointerSize === 8 ? 112 : 96));
        return table === 0 ? '' : String(guest.cstr(base + guest.u32(base + table + 12)));
    };
    /** The file's name of the module at a base. @param {number} base */
    const nameAt = base=>{
        const known = modules.containing?.(base);
        return fileOf(known?.path ?? known?.name ?? exportedName(base));
    };
    const watch = make({
        word: pointerSize,
        read: guest.snapshot,
        write: memory.writeBytes,
        regionAt,
        moduleOf: (/** @type {number} */ address)=>{
            const known = modules.containing?.(address);
            return known ? { name: nameAt(known.base), base: known.base } : null;
        },
        threads: ()=>kernel.threads(),
        current: ()=>kernel.currentThread(),
        registers: ()=>(pointerSize === 8 ? registers.long().gpr
            .map((/** @type {bigint} */ each)=>BigInt.asUintN(64, each))
            : SHORT.map(name=>BigInt(registers.read(name) >>> 0))),
        decode: registers.instructionAt,
    }, asked);
    return {
        /** An image was mapped and bound. @param {number} base @param {string} [path] */
        mapped(base, path){
            watch.mapped(base, path === undefined ? nameAt(base) : fileOf(path));
        },
        /** Whether the program stands at a fault, every other thread of it stopped then.
         * @param {object} fault */
        fault(fault){
            if (!watch.fault(fault))
            {
                return false;
            }
            const own = kernel.currentThread();
            for (const thread of kernel.threads())
            {
                thread !== own && kernel.freezeThread(thread);
            }
            return true;
        },
    };
}
