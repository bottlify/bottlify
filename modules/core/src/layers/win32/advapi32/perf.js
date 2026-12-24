/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { wholeAddress } from '../common/pointers.js';
import { struct } from '../../../system/layout.js';

/**
 * Performance counters, version 2: a provider registers its counter sets and
 * publishes instances whose counters it writes in place, and a consumer opens
 * a query and reads the counters it added. Every answer is a Win32 error code.
 *
 * A provider here publishes to nobody -- no other process reads this
 * machine's counters -- so its instances are memory the provider writes and
 * nothing else reads; the calls check what Windows checks, so a provider's
 * mistakes show as they would. A consumer's query finds no counter set but
 * what it is told of, and answers its header with the clocks the program
 * itself reads.
 */

const ERROR_SUCCESS = 0;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_NOT_ENOUGH_MEMORY = 8;
const ERROR_ALREADY_EXISTS = 183;
const ERROR_NOT_FOUND = 1168;
const ERROR_WMI_GUID_NOT_FOUND = 4200;

/** PERF_COUNTERSET_INFO and the PERF_COUNTER_INFOs after it. */
const COUNTERSET_INFO_SIZE = 40;
const COUNTER_INFO_SIZE = 32;
/** PERF_COUNTERSET_INSTANCE: the set's GUID, its size, id, name offset and size. */
const INSTANCE_HEADER = 32;
/** PERF_PROVIDER_CONTEXT: its size, a reserved word, the callback and the memory routines. */
const PROVIDER_CONTEXT = struct([['SIZE_GIVEN', 'u32'], ['RESERVED', 'u32'],
    ['CONTROL', 'ptr'], ['ALLOCATE', 'ptr'], ['RELEASE', 'ptr'], ['CONTEXT', 'ptr']]);
/** PERF_COUNTER_IDENTIFIER. */
const COUNTER_IDENTIFIER_SIZE = 40;
/** PERF_DATA_HEADER: sizes, three clocks and a SYSTEMTIME. */
const DATA_HEADER_SIZE = 48;

/** A counter's size bits, and the attribute that makes it a pointer. */
const PERF_SIZE_LARGE = 0x100;
const PERF_SIZE_MASK = 0x300;
const PERF_ATTRIB_BY_REFERENCE = 1;

/**
 * @typedef {Object} PerfHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => void} [release]
 * @property {(code: number) => void} [setLastError]
 * @property {(library: string, name: string, args: number[]) => unknown} [system]
 *           Another library's export, called as the program would call it:
 *           the clocks a query's header is read from.
 */

/**
 * @typedef {Object} CounterSet
 * @property {{ id: number, type: number, byReference: boolean }[]} counters
 */

/**
 * Builds the function table: name -> { sig, handler }.
 *
 * @param {PerfHost} host
 */
export function createPerfFunctions(host){
    const { guest } = host;
    /**
     * Each provider, by the address its handle is: its counter sets by GUID.
     *
     * @type {Map<number, Map<string, CounterSet>>}
     */
    const providers = new Map();
    /** Each instance a provider made, by its address: the set it is of. @type {Map<number, CounterSet>} */
    const instances = new Map();
    /** The queries open. */
    const queries = new Set();


    /** @param {number} guid @param {number} out */
    const startProvider = (guid, out)=>{
        if (wholeAddress(guid) === 0 || wholeAddress(out) === 0)
        {
            return ERROR_INVALID_PARAMETER;
        }
        // A pointer to memory of the provider's, not a kernel handle.
        const handle = host.allocate(16);
        guest.copy(handle, guid, 16);
        providers.set(handle, new Map());
        guest.setPtr(out, handle);
        return ERROR_SUCCESS;
    };

    /**
     * The counter of an instance a value is written to, and why not.
     *
     * @param {number} provider @param {number} instance @param {number} id
     * @returns {{ at: number, counter: { type: number, byReference: boolean } } | number}
     */
    const counterOf = (provider, instance, id)=>{
        const base = wholeAddress(instance);
        const set = providers.has(provider) ? instances.get(base) : undefined;
        if (!set)
        {
            return ERROR_INVALID_PARAMETER;
        }
        const index = set.counters.findIndex(counter=>counter.id === (id >>> 0));
        return index < 0 ? ERROR_NOT_FOUND
            : { at: base + INSTANCE_HEADER + index * 8, counter: set.counters[index] };
    };

    /**
     * PerfSetULongCounterValue and PerfSetULongLongCounterValue: the value,
     * in place, for a counter of that size held by value.
     *
     * @param {string} sig @param {boolean} large
     */
    const setValue = (sig, large)=>({
        sig,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [provider, instance, id, low, high])=>{
            const found = counterOf(provider, instance, id);
            if (typeof found === 'number')
            {
                return found;
            }
            if (found.counter.byReference
                || ((found.counter.type & PERF_SIZE_MASK) === PERF_SIZE_LARGE) !== large)
            {
                return ERROR_INVALID_PARAMETER;
            }
            guest.set32(found.at, low);
            if (large)
            {
                guest.set32(found.at + 4, high);
            }
            return ERROR_SUCCESS;
        },
    });

    return {
        PerfStartProvider: {
            sig: 'ULONG PerfStartProvider(LPGUID ProviderGuid, PERFLIBREQUEST ControlCallback, '
                + 'HANDLE *phProvider)',
            /** @param {number[]} args */
            handler: ([guid, , out])=>startProvider(guid, out),
        },

        /** The context has to say it is at least as large as it is. */
        PerfStartProviderEx: {
            sig: 'ULONG PerfStartProviderEx(LPGUID ProviderGuid, '
                + 'PPERF_PROVIDER_CONTEXT ProviderContext, HANDLE *Provider)',
            /** @param {number[]} args */
            handler: ([guid, context, out])=>(wholeAddress(context) === 0
                || guest.u32(context) < PROVIDER_CONTEXT.sizeOf(guest.pointerSize)
                ? ERROR_INVALID_PARAMETER : startProvider(guid, out)),
        },

        PerfStopProvider: {
            sig: 'ULONG PerfStopProvider(HANDLE ProviderHandle)',
            /** @param {number[]} args */
            handler: ([provider])=>{
                if (!providers.delete(provider))
                {
                    return ERROR_INVALID_PARAMETER;
                }
                host.release?.(provider);
                return ERROR_SUCCESS;
            },
        },

        /**
         * A set of at least one counter, its counters after it in the
         * template, registered once per provider.
         */
        PerfSetCounterSetInfo: {
            sig: 'ULONG PerfSetCounterSetInfo(HANDLE ProviderHandle, '
                + 'PPERF_COUNTERSET_INFO Template, ULONG TemplateSize)',
            /** @param {number[]} args */
            handler: ([provider, template, size])=>{
                const sets = providers.get(provider);
                if (!sets || wholeAddress(template) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const count = guest.u32(template + 32);
                if (count === 0 || (size >>> 0) < COUNTERSET_INFO_SIZE + count * COUNTER_INFO_SIZE)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const key = guest.guid(template);
                if (sets.has(key))
                {
                    return ERROR_ALREADY_EXISTS;
                }
                const counters = [];
                for (let index = 0; index < count; index++)
                {
                    const at =
                        wholeAddress(template) + COUNTERSET_INFO_SIZE + index * COUNTER_INFO_SIZE;
                    counters.push({ id: guest.u32(at), type: guest.u32(at + 4),
                        byReference: (guest.u32(at + 8) & PERF_ATTRIB_BY_REFERENCE) !== 0 });
                }
                sets.set(key, { counters });
                return ERROR_SUCCESS;
            },
        },

        /**
         * The instance's header, eight bytes per counter, then its name, the
         * whole rounded to eight. A success leaves the last error alone.
         */
        PerfCreateInstance: {
            sig: 'PPERF_COUNTERSET_INSTANCE PerfCreateInstance(HANDLE ProviderHandle, '
                + 'LPCGUID CounterSetGuid, PCWSTR Name, ULONG Id)',
            /** @param {number[]} args */
            handler: ([provider, guid, namePointer, id])=>{
                const sets = providers.get(provider);
                const name = wholeAddress(namePointer);
                if (!sets || wholeAddress(guid) === 0 || name === 0)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const set = sets.get(guest.guid(guid));
                if (!set)
                {
                    host.setLastError?.(ERROR_NOT_FOUND);
                    return 0;
                }
                const nameAt = INSTANCE_HEADER + set.counters.length * 8;
                const nameSize = guest.stringByteLength(name, true, 0x400 * 2) + 2;
                const size = nameAt + nameSize + 7 & ~7;
                const instance = host.allocate(size);
                if (!instance)
                {
                    host.setLastError?.(ERROR_NOT_ENOUGH_MEMORY);
                    return 0;
                }
                try
                {
                    guest.copy(instance, wholeAddress(guid), 16, true);
                    guest.set32(instance + 16, size);
                    guest.set32(instance + 20, id);
                    guest.set32(instance + 24, nameAt);
                    guest.set32(instance + 28, nameSize);
                    guest.fill(instance + INSTANCE_HEADER, 0, nameAt - INSTANCE_HEADER);
                    guest.copy(instance + nameAt, name, nameSize - 2, true);
                    const end = nameAt + nameSize - 2;
                    guest.fill(instance + end, 0, size - end);
                }
                catch (e){
                    host.release?.(instance);
                    throw e;
                }
                instances.set(wholeAddress(instance), set);
                return instance;
            },
        },

        PerfDeleteInstance: {
            sig: 'ULONG PerfDeleteInstance(HANDLE Provider, '
                + 'PPERF_COUNTERSET_INSTANCE InstanceBlock)',
            /** @param {number[]} args */
            handler: ([provider, instance])=>{
                if (!providers.has(provider)
                    || !instances.delete(wholeAddress(instance)))
                {
                    return ERROR_INVALID_PARAMETER;
                }
                host.release?.(wholeAddress(instance));
                return ERROR_SUCCESS;
            },
        },

        /** Where a counter held by reference is read from. */
        PerfSetCounterRefValue: {
            sig: 'ULONG PerfSetCounterRefValue(HANDLE Provider, PPERF_COUNTERSET_INSTANCE, '
                + 'ULONG CounterId, PVOID Address)',
            /** @param {number[]} args */
            handler: ([provider, instance, id, address])=>{
                const found = counterOf(provider, instance, id);
                if (typeof found === 'number')
                {
                    return found;
                }
                if (!found.counter.byReference)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                guest.set32(found.at, address);
                guest.set32(found.at + 4, 0);
                return ERROR_SUCCESS;
            },
        },

        PerfSetULongCounterValue: setValue('ULONG PerfSetULongCounterValue(HANDLE Provider, '
            + 'PPERF_COUNTERSET_INSTANCE Instance, ULONG CounterId, ULONG Value)', false),
        PerfSetULongLongCounterValue: setValue('ULONG PerfSetULongLongCounterValue('
            + 'HANDLE Provider, PPERF_COUNTERSET_INSTANCE Instance, ULONG CounterId, '
            + 'ULONGLONG Value)', true),

        PerfOpenQueryHandle: {
            sig: 'ULONG PerfOpenQueryHandle(LPCWSTR szMachine, HANDLE *hQuery)',
            /** @param {number[]} args */
            handler: ([, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const query = host.allocate(8);
                queries.add(query >>> 0);
                guest.setPtr(out, query);
                return ERROR_SUCCESS;
            },
        },

        PerfCloseQueryHandle: {
            sig: 'ULONG PerfCloseQueryHandle(HANDLE hQuery)',
            /** @param {number[]} args */
            handler: ([query])=>{
                if (!queries.delete(query >>> 0))
                {
                    return ERROR_INVALID_PARAMETER;
                }
                host.release?.(query >>> 0);
                return ERROR_SUCCESS;
            },
        },

        /**
         * Each identifier, as long as it says it is, gets its status: no
         * provider here publishes any set, so every one is a GUID not found.
         */
        PerfAddCounters: {
            sig: 'ULONG PerfAddCounters(HANDLE hQuery, PPERF_COUNTER_IDENTIFIER pCounters, '
                + 'DWORD cbCounters)',
            /** @param {number[]} args */
            handler: ([query, counters, size])=>{
                if (!queries.has(query >>> 0) || wholeAddress(counters) === 0
                    || (size >>> 0) < COUNTER_IDENTIFIER_SIZE)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                for (let at = 0; at < (size >>> 0);)
                {
                    const length = guest.u32(counters + at + 20);
                    if (length < COUNTER_IDENTIFIER_SIZE || at + length > (size >>> 0))
                    {
                        return ERROR_INVALID_PARAMETER;
                    }
                    guest.set32(counters + at + 16, ERROR_WMI_GUID_NOT_FOUND);
                    at += length;
                }
                return ERROR_SUCCESS;
            },
        },

        /**
         * The header alone -- no counter was found -- stamped with the
         * performance counter, the system time and its frequency, read as
         * the program reads them.
         */
        PerfQueryCounterData: {
            sig: 'ULONG PerfQueryCounterData(HANDLE hQuery, PPERF_DATA_HEADER pCounterBlock, '
                + 'DWORD cbCounterBlock, DWORD *pcbCounterBlockActual)',
            /** @param {number[]} args */
            handler: ([query, block, size, actual])=>{
                if (!queries.has(query >>> 0) || wholeAddress(actual) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                guest.set32(actual, DATA_HEADER_SIZE);
                if (wholeAddress(block) === 0 || (size >>> 0) < DATA_HEADER_SIZE)
                {
                    return ERROR_NOT_ENOUGH_MEMORY;
                }
                const at = wholeAddress(block);
                guest.fill(at, 0, DATA_HEADER_SIZE);
                guest.set32(at, DATA_HEADER_SIZE);
                host.system?.('KERNEL32.dll', 'QueryPerformanceCounter', [at + 8]);
                host.system?.('KERNEL32.dll', 'GetSystemTimeAsFileTime', [at + 16]);
                host.system?.('KERNEL32.dll', 'QueryPerformanceFrequency', [at + 24]);
                host.system?.('KERNEL32.dll', 'FileTimeToSystemTime', [at + 16, at + 32]);
                return ERROR_SUCCESS;
            },
        },
    };
}
