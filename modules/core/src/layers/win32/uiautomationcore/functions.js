/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * UIAutomationCore - UI Automation's core, the provider side a program's
 * framework talks to (WPF's automation peers, a toolkit's accessibility).
 *
 * No UI Automation client runs beside a program here - no screen reader, no
 * test driver - so there is no one to hand a provider to: clients are never
 * listening, an event raised reaches nobody, which is what Windows does with
 * one no client subscribed to, and a window answers WM_GETOBJECT with nothing
 * for UI Automation. What a provider asks of the core itself is answered: the
 * identifiers by their GUIDs (UiaLookupId, the table `tools/generators/uia-ids.mjs`
 * writes), the two reserved values, and the provider Windows hosts a window
 * with.
 */

import { createComObject } from '../ole32/objects.js';
import { UIA_IDS } from './ids.js';
import { partsOf } from '../../../system/signature.js';
import { VARIANT } from '../common/variant.js';

const S_OK = 0;
const E_INVALIDARG = 0x80070057;
const E_POINTER = 0x80004003;
const E_OUTOFMEMORY = 0x8007000e;

/** IRawElementProviderSimple. */
const IID_RAW_ELEMENT_PROVIDER_SIMPLE = '{D6DD68D1-86FD-4332-8666-9ABEDEA2D24C}';
/** ProviderOptions_ClientSideProvider: one the system made, not the window's own. */
const PROVIDER_OPTIONS_CLIENT_SIDE = 0x1;
/** UIA_NativeWindowHandlePropertyId, the one property a window's host knows. */
const NATIVE_WINDOW_HANDLE = 30020;
/** VARIANT's types: VT_EMPTY, VT_I4. */
const VT_EMPTY = 0;
const VT_I4 = 3;

/**
 * @typedef {Object} UiaHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {{ publish: (object: any, iid: string) => number }} vtables
 * @property {(hwnd: number) => boolean} isWindow
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * The identifier's number by type and GUID, from the table.
 *
 * @type {Map<string, number>}
 */
const NUMBERS = new Map(UIA_IDS.map(([type, guid, id])=>[`${type}:${guid}`, id]));

/**
 * @param {UiaHost} host
 * @returns {Record<string, { sig: string, handler: (...args: any[]) => any }>}
 */
export function createUiaFunctions(host){
    const { guest } = host;

    /** The kinds UiaLookupId was asked a GUID of that the table does not hold. */
    const unknownTypes = new Set();

    /**
     * The two reserved values, each one object for the process: a provider
     * answers them for an attribute that is mixed over a range, or one it
     * does not support, and a client compares the pointer.
     *
     * @type {Record<'mixed' | 'notSupported', any>}
     */
    const reserved = {
        mixed: createComObject('{00000000-0000-0000-C000-000000000046}', { interfaces: [] }),
        notSupported: createComObject('{00000000-0000-0000-C000-000000000046}',
            { interfaces: [] }),
    };
    // The process holds both for good: a program's last release leaves them.
    reserved.mixed.addRef();
    reserved.notSupported.addRef();

    /** @param {string} sig @param {'mixed' | 'notSupported'} which */
    const reservedValue = (sig, which)=>({
        sig,
        /** @param {number[]} args */
        handler: ([out])=>{
            if (!out)
            {
                return E_POINTER;
            }
            const object = reserved[which];
            const pointer = host.vtables.publish(object, '{00000000-0000-0000-C000-000000000046}');
            if (pointer === 0)
            {
                guest.setPtr(out, 0);
                return E_OUTOFMEMORY;
            }
            object.addRef();
            guest.setPtr(out, pointer);
            return S_OK;
        },
    });

    /** The provider Windows hosts a window with: its handle, and nothing else known. */
    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const hostDescriptor = { id: IID_RAW_ELEMENT_PROVIDER_SIMPLE, methods: [
        { sig: 'HRESULT get_ProviderOptions(enum ProviderOptions *pRetVal)',
            name: 'get_ProviderOptions', invoke: (object, [out])=>{
                void object;
                if (!out)
                {
                    return E_POINTER;
                }
                guest.set32(out, PROVIDER_OPTIONS_CLIENT_SIDE);
                return S_OK;
            } },
        /** None. */
        { sig: 'HRESULT GetPatternProvider(PATTERNID patternId, IUnknown **pRetVal)',
            name: 'GetPatternProvider', invoke: (object, [, out])=>{
                void object;
                if (!out)
                {
                    return E_POINTER;
                }
                guest.setPtr(out, 0);
                return S_OK;
            } },
        { sig: 'HRESULT GetPropertyValue(PROPERTYID propertyId, VARIANT *pRetVal)',
            name: 'GetPropertyValue', invoke: (object, [property, out])=>{
                if (!out)
                {
                    return E_POINTER;
                }
                const handle = (property >>> 0) === NATIVE_WINDOW_HANDLE;
                guest.fill(out, 0, VARIANT.sizeOf(guest.pointerSize));
                guest.set16(out, handle ? VT_I4 : VT_EMPTY);
                if (handle)
                {
                    guest.set32(out + 8, /** @type {any} */ (object).state.hwnd);
                }
                return S_OK;
            } },
        /** None above. */
        { sig: 'HRESULT get_HostRawElementProvider(IRawElementProviderSimple **pRetVal)',
            name: 'get_HostRawElementProvider', invoke: (object, [out])=>{
                void object;
                if (!out)
                {
                    return E_POINTER;
                }
                guest.setPtr(out, 0);
                return S_OK;
            } },
    ] };

    /**
     * Events raised, each S_OK, as no client listens.
     *
     * @param {string[]} sigs
     * @returns {Record<string, { sig: string, handler: (args: number[]) => number }>}
     */
    const raised = sigs=>Object.fromEntries(sigs.map(sig=>[partsOf(sig).name, { sig,
        /** @param {number[]} args */
        handler: ([provider])=>(!provider ? E_INVALIDARG : S_OK) }]));

    return {
        UiaLookupId: {
            sig: 'int UiaLookupId(enum AutomationIdentifierType type, const GUID *pGuid)',
            /** @param {number[]} args */
            handler: ([type, guid])=>{
                if (!guid)
                {
                    return 0;
                }
                const found = NUMBERS.get(`${type >>> 0}:${guest.guid(guid)}`);
                if (found === undefined && !unknownTypes.has(type >>> 0))
                {
                    unknownTypes.add(type >>> 0);
                    host.divergence?.('UiaLookupId', `identifiers of type ${type >>> 0} are not`
                        + ' known past the properties, patterns, events and control types');
                }
                return found ?? 0;
            },
        },

        /** None ever is. */
        UiaClientsAreListening: { sig: 'BOOL UiaClientsAreListening(void)', handler: ()=>0 },

        UiaGetReservedMixedAttributeValue: reservedValue(
            'HRESULT UiaGetReservedMixedAttributeValue(IUnknown **punkMixedAttributeValue)',
            'mixed'),
        UiaGetReservedNotSupportedValue: reservedValue(
            'HRESULT UiaGetReservedNotSupportedValue(IUnknown **punkNotSupportedValue)',
            'notSupported'),

        /**
         * A provider of the window's own: its handle as NativeWindowHandle,
         * nothing else. No window is E_INVALIDARG.
         */
        UiaHostProviderFromHwnd: {
            sig: 'HRESULT UiaHostProviderFromHwnd(HWND hwnd, '
                + 'IRawElementProviderSimple **ppProvider)',
            /** @param {number[]} args */
            handler: ([hwnd, out])=>{
                if (!out)
                {
                    return E_INVALIDARG;
                }
                guest.setPtr(out, 0);
                if (!host.isWindow(hwnd >>> 0))
                {
                    return E_INVALIDARG;
                }
                const object = createComObject(IID_RAW_ELEMENT_PROVIDER_SIMPLE, {
                    interfaces: [hostDescriptor], state: { hwnd: hwnd >>> 0 } });
                const pointer = host.vtables.publish(object, IID_RAW_ELEMENT_PROVIDER_SIMPLE);
                if (pointer === 0)
                {
                    return E_OUTOFMEMORY;
                }
                guest.setPtr(out, pointer);
                return S_OK;
            },
        },

        /** What a window answers WM_GETOBJECT with: nothing, as no client asked. */
        UiaReturnRawElementProvider: {
            sig: 'LRESULT UiaReturnRawElementProvider(HWND hwnd, WPARAM wParam, LPARAM lParam, '
                + 'IRawElementProviderSimple *el)',
            /** @param {number[]} args */
            handler: args=>(void args, 0),
        },

        ...raised([
            'HRESULT UiaRaiseAutomationEvent(IRawElementProviderSimple *provider, EVENTID id)',
            'HRESULT UiaRaiseAutomationPropertyChangedEvent(IRawElementProviderSimple *provider, '
                + 'PROPERTYID id, VARIANT oldValue, VARIANT newValue)',
            'HRESULT UiaRaiseStructureChangedEvent(IRawElementProviderSimple *provider, '
                + 'StructureChangeType structureChangeType, int *pRuntimeId, int cRuntimeIdLen)',
            'HRESULT UiaRaiseAsyncContentLoadedEvent(IRawElementProviderSimple *provider, '
                + 'AsyncContentLoadedState asyncContentLoadedState, double percentComplete)',
            'HRESULT UiaRaiseNotificationEvent(IRawElementProviderSimple *provider, '
                + 'NotificationKind notificationKind, '
                + 'NotificationProcessing notificationProcessing, BSTR displayString, '
                + 'BSTR activityId)',
            'HRESULT UiaRaiseTextEditTextChangedEvent(IRawElementProviderSimple *provider, '
                + 'TextEditChangeType textEditChangeType, SAFEARRAY *pChangedData)',
            'HRESULT UiaRaiseChangesEvent(IRawElementProviderSimple *provider, '
                + 'int eventIdCount, UiaChangeInfo *pUiaChanges)',
            'HRESULT UiaRaiseActiveTextPositionChangedEvent(IRawElementProviderSimple *provider, '
                + 'ITextRangeProvider *textRange)',
            // None is connected.
            'HRESULT UiaDisconnectProvider(IRawElementProviderSimple *pProvider)',
        ]),
        UiaDisconnectAllProviders: {
            sig: 'HRESULT UiaDisconnectAllProviders(void)',
            handler: ()=>S_OK,
        },

        /** The core keeps none. */
        UiaHasServerSideProvider: {
            sig: 'BOOL UiaHasServerSideProvider(HWND hwnd)',
            handler: ()=>0,
        },

        /** No error has one. */
        UiaGetErrorDescription: {
            sig: 'BOOL UiaGetErrorDescription(BSTR *pDescription)',
            /** @param {number[]} args */
            handler: ([out])=>{
                if (out !== 0)
                {
                    guest.setPtr(out, 0);
                }
                return 0;
            },
        },
    };
}
