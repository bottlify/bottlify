/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * loadperf - installing a service's performance counter names and help
 * (what `lodctr` and `unlodctr` do), which a setup calls for the counters its
 * service publishes (the .NET Framework's `aspnet_regiis -iru` for ASP.NET's).
 *
 * Nothing here publishes performance data (`HKEY_PERFORMANCE_DATA` answers no
 * counters), so the names would be read by nothing: a load or an unload is
 * taken, said once with its command line, and answers success.
 */

import { partsOf } from '../../../system/signature.js';

const ERROR_SUCCESS = 0;

/** A command line's length to read; longer than any `lodctr` takes. */
const MAX_LINE = 0x8000;

/**
 * @typedef {Object} LoadperfHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(api: string, detail: string) => void} [divergence]
 */

/** @param {LoadperfHost} host */
export function createLoadperfFunctions(host){
    let said = false;
    /** @param {string} api @param {string} line */
    const taken = (api, line)=>{
        if (!said)
        {
            said = true;
            host.divergence?.(api, `performance counter text is taken and kept nowhere (${line})`);
        }
        return ERROR_SUCCESS;
    };
    /** @param {string} sig @param {boolean} wide */
    const entry = (sig, wide)=>({
        sig,
        /** @param {number[]} args */
        handler: ([line])=>taken(partsOf(sig).name, line === 0 ? ''
            : host.guest.text(line, wide, wide ? MAX_LINE * 2 : MAX_LINE)),
    });
    return {
        LoadPerfCounterTextStringsA: entry('DWORD LoadPerfCounterTextStringsA('
            + 'LPCSTR lpCommandLine, BOOL bQuietModeArg)', false),
        LoadPerfCounterTextStringsW: entry('DWORD LoadPerfCounterTextStringsW('
            + 'LPCWSTR lpCommandLine, BOOL bQuietModeArg)', true),
        UnloadPerfCounterTextStringsA: entry('DWORD UnloadPerfCounterTextStringsA('
            + 'LPCSTR lpCommandLine, BOOL bQuietModeArg)', false),
        UnloadPerfCounterTextStringsW: entry('DWORD UnloadPerfCounterTextStringsW('
            + 'LPCWSTR lpCommandLine, BOOL bQuietModeArg)', true),
    };
}
