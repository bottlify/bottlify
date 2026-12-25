/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interfaces COM marshals itself, without a library to describe them: their names, how many
 * methods each has, IUnknown's with them, and the class of its proxies. marshal.js knows how
 * their calls travel; the registry names them under HKCR\Interface, as Windows' does.
 */

export const IID_IUNKNOWN = '{00000000-0000-0000-C000-000000000046}';
export const IID_IDISPATCH = '{00020400-0000-0000-C000-000000000046}';
export const IID_ICLASSFACTORY = '{00000001-0000-0000-C000-000000000046}';
export const IID_IOLEWINDOW = '{00000114-0000-0000-C000-000000000046}';
export const IID_IOLECLIENTSITE = '{00000118-0000-0000-C000-000000000046}';

/** The class of oleaut32's proxies of IDispatch, and of ole32's own. */
export const PSDISPATCH = '{00020420-0000-0000-C000-000000000046}';
const PSFACTORY = '{00000320-0000-0000-C000-000000000046}';

/** @type {readonly { iid: string, name: string, methods: number, proxy: string }[]} */
export const PROXIED_INTERFACES = Object.freeze([
    { iid: IID_IUNKNOWN, name: 'IUnknown', methods: 3, proxy: PSFACTORY },
    { iid: IID_ICLASSFACTORY, name: 'IClassFactory', methods: 5, proxy: PSFACTORY },
    { iid: IID_IOLEWINDOW, name: 'IOleWindow', methods: 5, proxy: PSFACTORY },
    { iid: IID_IOLECLIENTSITE, name: 'IOleClientSite', methods: 9, proxy: PSFACTORY },
    { iid: IID_IDISPATCH, name: 'IDispatch', methods: 7, proxy: PSDISPATCH },
]);
