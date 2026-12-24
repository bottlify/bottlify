/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The filter mapper: IFilterMapper2 and IFilterMapper3, where a filter's
 * DllRegisterServer registers it, the first IFilterMapper the SDK's base
 * classes fall back to, and EnumMatchingFilters, which finds registered filters
 * by merit, by what their pins render and by the media types they take or give.
 * One store of registrations serves both mappers and the device enumerator
 * (`devenum/devenum.js`): a filter registered either way is found either way,
 * as the documentation describes the two.
 *
 * A request matches a filter when the filter's merit reaches it, when a filter
 * asked to render has an input pin marked to render, and when an input (or
 * output) pin is asked for, the filter has one whose types meet the types
 * asked: GUID_NULL on either side matches any type.
 */

import { createComObject } from '../ole32/objects.js';
import { describe } from '../common/com-interface.js';
import { formatGuid } from '../../../system/guid.js';
import { CLSID_LEGACY_AM_FILTER_CATEGORY, encodeFilterData } from '../devenum/devenum.js';
import { utf16z } from '../common/utf16.js';
import { struct } from '../../../system/layout.js';

const S_OK = 0x00000000;
const S_FALSE = 0x00000001;
const E_POINTER = 0x80004003;
const E_INVALIDARG = 0x80070057;
/** VFW_E_NOT_FOUND: no such filter, pin or registration. */
const VFW_E_NOT_FOUND = 0x80040216;
/** HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND), what unregistering nothing answers. */
const NOT_REGISTERED = 0x80070002;

const GUID_NULL = '{00000000-0000-0000-0000-000000000000}';

/** REGFILTERPINS2::dwFlags. */
const REG_PINFLAG_B_ZERO = 0x1;
const REG_PINFLAG_B_RENDERER = 0x2;
const REG_PINFLAG_B_MANY = 0x4;
const REG_PINFLAG_B_OUTPUT = 0x8;

/** What a registration is written in (axextend.h), REGFILTER2's pins in either form. */
const REGFILTER2 = struct([['dwVersion', 'u32'], ['dwMerit', 'u32'], ['cPins', 'u32'],
    ['rgPins', 'ptr']]);
const REGFILTERPINS = struct([['strName', 'ptr'], ['bRendered', 'u32'], ['bOutput', 'u32'],
    ['bZero', 'u32'], ['bMany', 'u32'], ['clsConnectsToFilter', 'ptr'],
    ['strConnectsToPin', 'ptr'], ['nMediaTypes', 'u32'], ['lpMediaType', 'ptr']]);
const REGFILTERPINS2 = struct([['dwFlags', 'u32'], ['cInstances', 'u32'], ['nMediaTypes', 'u32'],
    ['lpMediaType', 'ptr'], ['nMediums', 'u32'], ['lpMedium', 'ptr'], ['clsPinCategory', 'ptr']]);
const REGPINTYPES = struct([['clsMajorType', 'ptr'], ['clsMinorType', 'ptr']]);

/** A name read whole, as long as a registry key name may be. */
const NAME_BYTES = 255 * 2;

const IENUM_REG_FILTERS_SLOTS = [
    'HRESULT Next(ULONG cFilters, REGFILTER **apRegFilter, ULONG *pcFetched)',
    'HRESULT Skip(ULONG celt)',
    'HRESULT Reset(void)',
    'HRESULT Clone(IEnumRegFilters **ppEnum)',
];
const IID_IENUM_REG_FILTERS = '{56A868A4-0AD4-11CE-B03A-0020AF0BA770}';
export const IID_IAM_FILTER_DATA = '{97F7C4D4-547B-4A5F-8332-536430AD2E4D}';
export const IAM_FILTER_DATA_SLOTS = [
    'HRESULT ParseFilterData(BYTE *rgbFilterData, ULONG cb, BYTE **prgbRegFilter2)',
    'HRESULT CreateFilterData(REGFILTER2 *prf2, BYTE **prgbFilterData, ULONG *pcb)',
];

/**
 * @typedef {import('../devenum/devenum.js').RegisteredFilter} RegisteredFilter
 * @typedef {import('../devenum/devenum.js').RegisteredPin} RegisteredPin
 */

/**
 * @typedef {Object} MapperHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} allocate  Task memory.
 * @property {(object: import('../ole32/objects.js').ComObject, iid: string) => number} publish
 * @property {() => import('../devenum/devenum.js').RegisteredFilter[]} [dmos]
 *     The DMOs registered, enumerated beside the filters as Windows 7 and later do.
 */

/**
 * The mappers' methods over the store.
 *
 * @param {MapperHost} host
 * @param {import('../devenum/devenum.js').FilterStore} store
 * @param {ReturnType<typeof import('../devenum/devenum.js').createDeviceEnumeration>} devices
 */
export function createFilterMapper(host, store, devices){
    const { guest } = host;
    const RF = REGFILTER2.at(guest.pointerSize);
    const PINS1 = REGFILTERPINS.at(guest.pointerSize);
    const PINS2 = REGFILTERPINS2.at(guest.pointerSize);
    const PT = REGPINTYPES.at(guest.pointerSize);
    /** A pointer to a GUID, GUID_NULL for none. @param {number} address */
    const guidAt = address=>(address === 0 ? GUID_NULL : guest.guid(address));
    /** A GUID passed by value as four dwords. @param {number[]} words */
    const guidOf = words=>formatGuid(new Uint8Array(Uint32Array.from(words).buffer));

    /** @param {number} array @param {number} count @returns {[string, string][]} */
    const readTypes = (array, count)=>Array.from({ length: count >>> 0 }, (_, i)=>{
        const at = array + i * PT.SIZE;
        return [guidAt(guest.ptr(at + PT.clsMajorType)),
            guidAt(guest.ptr(at + PT.clsMinorType))];
    });

    /**
     * The pins a REGFILTER2 describes, in its first form or its second.
     *
     * @param {number} description
     * @returns {{ merit: number, pins: RegisteredPin[] } | null}
     */
    const readRegistration = description=>{
        const version = guest.u32(description + RF.dwVersion);
        const merit = guest.u32(description + RF.dwMerit);
        const count = guest.u32(description + RF.cPins);
        const array = guest.ptr(description + RF.rgPins);
        if (version === 1)
        {
            return { merit, pins: Array.from({ length: count }, (_, i)=>{
                const at = array + i * PINS1.SIZE;
                const name = guest.ptr(at + PINS1.strName);
                return {
                    name: name === 0 ? '' : guest.wstr(name, NAME_BYTES),
                    renderer: guest.u32(at + PINS1.bRendered) !== 0,
                    output: guest.u32(at + PINS1.bOutput) !== 0,
                    zero: guest.u32(at + PINS1.bZero) !== 0,
                    many: guest.u32(at + PINS1.bMany) !== 0,
                    types: readTypes(guest.ptr(at + PINS1.lpMediaType),
                        guest.u32(at + PINS1.nMediaTypes)),
                };
            }) };
        }
        if (version === 2)
        {
            return { merit, pins: Array.from({ length: count }, (_, i)=>{
                const at = array + i * PINS2.SIZE;
                const flags = guest.u32(at + PINS2.dwFlags);
                return {
                    name: `${i}`,
                    renderer: (flags & REG_PINFLAG_B_RENDERER) !== 0,
                    output: (flags & REG_PINFLAG_B_OUTPUT) !== 0,
                    zero: (flags & REG_PINFLAG_B_ZERO) !== 0,
                    many: (flags & REG_PINFLAG_B_MANY) !== 0,
                    instances: guest.u32(at + PINS2.cInstances),
                    types: readTypes(guest.ptr(at + PINS2.lpMediaType),
                        guest.u32(at + PINS2.nMediaTypes)),
                };
            }) };
        }
        return null;
    };

    /** A category asked for by pointer; none is the legacy filters'. @param {number} address */
    const categoryOf = address=>(guidAt(address) === GUID_NULL
        ? CLSID_LEGACY_AM_FILTER_CATEGORY : guidAt(address));

    /** @param {string} a @param {string} b */
    const meets = (a, b)=>a === GUID_NULL || b === GUID_NULL || a === b;

    /**
     * Whether a pin of the filter, of the direction asked, takes one of the types
     * asked; any pin of that direction where no type is asked.
     *
     * @param {RegisteredFilter} filter @param {boolean} output @param {[string, string][]} wanted
     */
    const hasPin = (filter, output, wanted)=>filter.pins.some(pin=>pin.output === output
        && (wanted.length === 0 || wanted.some(([major, minor])=>pin.types.some(([m, s])=>
            meets(major, m) && meets(minor, s)))));

    /**
     * The registered filters a request matches, highest merit first, each class once.
     *
     * @param {{ merit: number, render: boolean, inputNeeded: boolean, inputs: [string, string][],
     *     outputNeeded: boolean, outputs: [string, string][] }} request
     */
    const matching = request=>{
        /** @type {Map<string, RegisteredFilter>} */
        const found = new Map();
        for (const filter of [...store.list(), ...host.dmos?.() ?? []])
        {
            if ((filter.merit >>> 0) < (request.merit >>> 0) || found.has(filter.clsid))
            {
                continue;
            }
            if (request.render && !filter.pins.some(pin=>!pin.output && pin.renderer))
            {
                continue;
            }
            if (request.inputNeeded && !hasPin(filter, false, request.inputs))
            {
                continue;
            }
            if (request.outputNeeded && !hasPin(filter, true, request.outputs))
            {
                continue;
            }
            found.set(filter.clsid, filter);
        }
        return [...found.values()].sort((a, b)=>(b.merit >>> 0) - (a.merit >>> 0));
    };

    /** @param {number} array @param {number} count @returns {[string, string][]} */
    const readTypePairs = (array, count)=>Array.from(
        { length: array === 0 ? 0 : count >>> 0 },
        (_, i)=>[guidAt(array + i * 32), guidAt(array + i * 32 + 16)]);

    /** @type {Record<string, (state: any, args: number[]) => number>} */
    const mapper2 = {
        /** HRESULT CreateCategory(REFCLSID clsidCategory, DWORD dwCategoryMerit, LPCWSTR Description) */
        CreateCategory: (state, [category])=>(category === 0 ? E_POINTER : S_OK),
        /** HRESULT UnregisterFilter(const CLSID *pclsidCategory, LPCOLESTR szInstance, REFCLSID Filter) */
        UnregisterFilter: (state, [category, instance, clsid])=>{
            if (clsid === 0)
            {
                return E_POINTER;
            }
            const filter = guest.guid(clsid);
            const name = instance === 0 ? filter
                : guest.wstr(instance, NAME_BYTES);
            return store.unregister(categoryOf(category), name) ? S_OK : NOT_REGISTERED;
        },
        /**
         * HRESULT RegisterFilter(REFCLSID clsidFilter, LPCWSTR Name, IMoniker **ppMoniker,
         *     const CLSID *pclsidCategory, LPCOLESTR szInstance, const REGFILTER2 *prf2)
         */
        RegisterFilter: (state, [clsid, name, moniker, category, instance, description])=>{
            if (clsid === 0 || name === 0 || description === 0)
            {
                return E_POINTER;
            }
            const registration = readRegistration(description);
            if (!registration)
            {
                return E_INVALIDARG;
            }
            const filterClass = guest.guid(clsid);
            /** @type {RegisteredFilter} */
            const filter = {
                category: categoryOf(category),
                instance: instance === 0 ? filterClass
                    : guest.wstr(instance, NAME_BYTES),
                clsid: filterClass,
                name: guest.wstr(name, NAME_BYTES),
                merit: registration.merit,
                pins: registration.pins,
                properties: new Map(),
            };
            store.register(filter);
            if (moniker !== 0)
            {
                guest.setPtr(moniker, devices.monikerFor(filter));
            }
            return S_OK;
        },
        /**
         * HRESULT EnumMatchingFilters(IEnumMoniker **ppEnum, DWORD dwFlags, BOOL bExactMatch,
         *     DWORD dwMerit, BOOL bInputNeeded, DWORD cInputTypes, const GUID *pInputTypes,
         *     const REGPINMEDIUM *pMedIn, const CLSID *pPinCategoryIn, BOOL bRender,
         *     BOOL bOutputNeeded, DWORD cOutputTypes, const GUID *pOutputTypes,
         *     const REGPINMEDIUM *pMedOut, const CLSID *pPinCategoryOut)
         */
        EnumMatchingFilters: (state, args)=>{
            const [out, , , merit, inputNeeded, inputCount, inputs, , ,
                render, outputNeeded, outputCount, outputs] = args;
            if (out === 0)
            {
                return E_POINTER;
            }
            const filters = matching({
                merit, render: render !== 0,
                inputNeeded: inputNeeded !== 0, inputs: readTypePairs(inputs, inputCount),
                outputNeeded: outputNeeded !== 0, outputs: readTypePairs(outputs, outputCount),
            });
            guest.setPtr(out, devices.enumerate(filters));
            return S_OK;
        },
        /** HRESULT GetICreateDevEnum(ICreateDevEnum **ppEnum) */
        GetICreateDevEnum: (state, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            const object = createComObject('{62BE5D10-60EB-11D0-BD3B-00A0C911CE86}',
                devices.systemDeviceEnum());
            guest.setPtr(out, host.publish(object,
                '{29840822-5B84-11D0-BD3B-00A0C911CE86}'));
            return S_OK;
        },
    };

    /** @param {string} clsid */
    const legacy = clsid=>store.find(CLSID_LEGACY_AM_FILTER_CATEGORY, clsid);

    /** @type {Record<string, (state: { reg: RegisteredFilter[], at: number }, args: number[]) => number>} */
    const enumRegFilters = {
        /** HRESULT Next(ULONG cFilters, REGFILTER **apRegFilter, ULONG *pcFetched) */
        Next: (state, [count, out, fetched])=>{
            if (out === 0 || (fetched === 0 && (count >>> 0) > 1))
            {
                return E_POINTER;
            }
            let given = 0;
            while (given < (count >>> 0) && state.at < state.reg.length)
            {
                const filter = state.reg[state.at++];
                const name = utf16z(filter.name);
                // REGFILTER: its CLSID, then the name's pointer, the name past it.
                const nameAt = 16 + guest.pointerSize;
                const block = host.allocate(nameAt + name.length);
                guest.setGuid(block, filter.clsid);
                guest.setPtr(block + 16, block + nameAt);
                guest.setBytes(block + nameAt, name);
                guest.setPtr(out + given * guest.pointerSize, block);
                given++;
            }
            if (fetched !== 0)
            {
                guest.set32(fetched, given);
            }
            return given === (count >>> 0) ? S_OK : S_FALSE;
        },
        Skip: (state, [count])=>{
            const left = state.reg.length - state.at;
            state.at += Math.min(count >>> 0, left);
            return (count >>> 0) <= left ? S_OK : S_FALSE;
        },
        Reset: state=>{
            state.at = 0;
            return S_OK;
        },
        Clone: (state, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            guest.setPtr(out, regEnumerator(state.reg, state.at));
            return S_OK;
        },
    };

    /** @param {RegisteredFilter[]} reg @param {number} at */
    const regEnumerator = (reg, at)=>host.publish(createComObject(IID_IENUM_REG_FILTERS, {
        state: { reg: [...reg], at },
        interfaces: [describe(IID_IENUM_REG_FILTERS, IENUM_REG_FILTERS_SLOTS, enumRegFilters)],
    }), IID_IENUM_REG_FILTERS);

    /** @type {Record<string, (state: any, args: number[]) => number>} */
    const mapper1 = {
        /** HRESULT RegisterFilter(CLSID clsid, LPCWSTR Name, DWORD dwMerit) */
        RegisterFilter: (state, [a, b, c, d, name, merit])=>{
            if (name === 0)
            {
                return E_POINTER;
            }
            const clsid = guidOf([a, b, c, d]);
            store.register({
                category: CLSID_LEGACY_AM_FILTER_CATEGORY, instance: clsid, clsid,
                name: guest.wstr(name, NAME_BYTES), merit: merit >>> 0,
                pins: legacy(clsid)?.pins ?? [], properties: new Map(),
            });
            return S_OK;
        },
        /**
         * HRESULT RegisterPin(CLSID Filter, LPCWSTR Name, BOOL bRendered, BOOL bOutput,
         *     BOOL bZero, BOOL bMany, CLSID ConnectsToFilter, LPCWSTR ConnectsToPin)
         */
        RegisterPin: (state, [a, b, c, d, name, rendered, output, zero, many])=>{
            const filter = legacy(guidOf([a, b, c, d]));
            if (!filter)
            {
                return VFW_E_NOT_FOUND;
            }
            const pinName = name === 0 ? '' : guest.wstr(name,
                NAME_BYTES);
            filter.pins = filter.pins.filter(pin=>pin.name !== pinName);
            filter.pins.push({ name: pinName, renderer: rendered !== 0, output: output !== 0,
                zero: zero !== 0, many: many !== 0, types: [] });
            return S_OK;
        },
        /** HRESULT RegisterPinType(CLSID clsFilter, LPCWSTR strName, CLSID clsMajorType, CLSID clsSubType) */
        RegisterPinType: (state, [a, b, c, d, name, ...types])=>{
            const filter = legacy(guidOf([a, b, c, d]));
            const pinName = name === 0 ? '' : guest.wstr(name,
                NAME_BYTES);
            const pin = filter?.pins.find(one=>one.name === pinName);
            if (!pin)
            {
                return VFW_E_NOT_FOUND;
            }
            pin.types.push([guidOf(types.slice(0, 4)), guidOf(types.slice(4, 8))]);
            return S_OK;
        },
        /** HRESULT UnregisterFilter(CLSID Filter) */
        UnregisterFilter: (state, [a, b, c, d])=>{
            store.unregister(CLSID_LEGACY_AM_FILTER_CATEGORY, guidOf([a, b, c, d]));
            return S_OK;
        },
        /** HRESULT UnregisterPin(CLSID Filter, LPCWSTR Name) */
        UnregisterPin: (state, [a, b, c, d, name])=>{
            const filter = legacy(guidOf([a, b, c, d]));
            if (!filter)
            {
                return VFW_E_NOT_FOUND;
            }
            const pinName = name === 0 ? '' : guest.wstr(name,
                NAME_BYTES);
            filter.pins = filter.pins.filter(pin=>pin.name !== pinName);
            return S_OK;
        },
        /**
         * HRESULT EnumMatchingFilters(IEnumRegFilters **ppEnum, DWORD dwMerit,
         *     BOOL bInputNeeded, CLSID clsInMaj, CLSID clsInSub, BOOL bRender,
         *     BOOL bOutputNeeded, CLSID clsOutMaj, CLSID clsOutSub)
         */
        EnumMatchingFilters: (state, [out, merit, inputNeeded, ...rest])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            const inputs = /** @type {[string, string][]} */ (
                [[guidOf(rest.slice(0, 4)), guidOf(rest.slice(4, 8))]]);
            const outputs = /** @type {[string, string][]} */ (
                [[guidOf(rest.slice(10, 14)), guidOf(rest.slice(14, 18))]]);
            const filters = matching({
                merit, render: rest[8] !== 0, inputNeeded: inputNeeded !== 0, inputs,
                outputNeeded: rest[9] !== 0, outputs,
            });
            guest.setPtr(out, regEnumerator(filters, 0));
            return S_OK;
        },
    };

    /**
     * The cell ParseFilterData answers through: a pointer to the REGFILTER2 it
     * made, kept by the mapper as Windows keeps it in quartz's data section.
     */
    let parsedCell = 0;

    /**
     * IAMFilterData: the registry's binary FilterData, version 2 - a header
     * (version, merit, pin count, a reserved word), then per pin its signature
     * ("0pi3" with the pin's index in its first byte), flags, instances, type
     * and medium counts and its category's offset, each type after it as
     * "0ty3", a reserved word and the offsets of its major and minor type; the
     * GUIDs come at the end, where the offsets point.
     */
    const filterData = {
        /** HRESULT ParseFilterData(BYTE *rgbFilterData, ULONG cb, BYTE **prgbRegFilter2) */
        ParseFilterData: (/** @type {any} */ state, /** @type {number[]} */ [data, bytes, out])=>{
            if (data === 0 || out === 0)
            {
                return E_POINTER;
            }
            const dataDword = (/** @type {number} */ offset)=>(offset + 4 <= (bytes >>> 0)
                ? guest.u32(data + offset) : 0);
            if (dataDword(0) !== 2 || (bytes >>> 0) < 16)
            {
                return E_INVALIDARG;
            }
            const guid = (/** @type {number} */ offset)=>(offset === 0 || offset + 16 > (bytes >>> 0)
                ? GUID_NULL : guest.guid(data + offset));
            /** @type {{ flags: number, instances: number, types: [string, string][] }[]} */
            const pins = [];
            let at = 16;
            for (let pin = 0; pin < dataDword(8); pin++)
            {
                const typeCount = dataDword(at + 12);
                const mediums = dataDword(at + 16);
                const entry = { flags: dataDword(at + 4), instances: dataDword(at + 8),
                    /** @type {[string, string][]} */ types: [] };
                at += 24;
                for (let type = 0; type < typeCount; type++)
                {
                    entry.types.push([guid(dataDword(at + 8)), guid(dataDword(at + 12))]);
                    at += 16;
                }
                // A medium is a GUID and two words, by offset.
                at += mediums * 4;
                pins.push(entry);
            }
            // REGFILTER2, its pins, their types and the types' GUIDs: one block,
            // which the caller frees with CoTaskMemFree.
            const typeTotal = pins.reduce((sum, pin)=>sum + pin.types.length, 0);
            const pinsAt = RF.SIZE;
            const typesAt = pinsAt + pins.length * PINS2.SIZE;
            const guidsAt = typesAt + typeTotal * PT.SIZE;
            const base = host.allocate(guidsAt + typeTotal * 32);
            guest.fill(base, 0, guidsAt);
            guest.set32(base + RF.dwVersion, 2);
            guest.set32(base + RF.dwMerit, dataDword(4));
            guest.set32(base + RF.cPins, pins.length);
            guest.setPtr(base + RF.rgPins, base + pinsAt);
            let type = 0;
            pins.forEach((pin, index)=>{
                const pinAt = base + pinsAt + index * PINS2.SIZE;
                guest.set32(pinAt + PINS2.dwFlags, pin.flags);
                guest.set32(pinAt + PINS2.cInstances, pin.instances);
                guest.set32(pinAt + PINS2.nMediaTypes, pin.types.length);
                guest.setPtr(pinAt + PINS2.lpMediaType, base + typesAt + type * PT.SIZE);
                for (const [major, minor] of pin.types)
                {
                    const typeAt = base + typesAt + type * PT.SIZE;
                    const pair = base + guidsAt + type * 32;
                    guest.setGuid(pair, major);
                    guest.setGuid(pair + 16, minor);
                    guest.setPtr(typeAt + PT.clsMajorType, pair);
                    guest.setPtr(typeAt + PT.clsMinorType, pair + 16);
                    type++;
                }
            });
            parsedCell ||= host.allocate(guest.pointerSize);
            guest.setPtr(parsedCell, base);
            guest.setPtr(out, parsedCell);
            return S_OK;
        },
        /** HRESULT CreateFilterData(REGFILTER2 *prf2, BYTE **prgbFilterData, ULONG *pcb) */
        CreateFilterData: (/** @type {any} */ state, /** @type {number[]} */ [description, out, size])=>{
            if (description === 0 || out === 0 || size === 0)
            {
                return E_POINTER;
            }
            const registration = readRegistration(description);
            if (!registration)
            {
                return E_INVALIDARG;
            }
            const block = encodeFilterData(registration);
            const copy = host.allocate(block.length);
            guest.setBytes(copy, block);
            guest.setPtr(out, copy);
            guest.set32(size, block.length);
            return S_OK;
        },
    };

    return { mapper1, mapper2, filterData };
}
