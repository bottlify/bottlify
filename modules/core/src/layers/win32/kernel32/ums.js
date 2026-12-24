/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * User-mode scheduling, kernel32's threads a program switches itself, which a
 * 64-bit Windows has from 7 to 10. The engine does not schedule so: every
 * function is here, as a program looks them up and takes a missing one for a
 * broken system, and every one refuses with the ERROR_NOT_SUPPORTED documented
 * for a machine without it (roadmap/decisions.md A329).
 */

const ERROR_NOT_SUPPORTED = 50;

/** The whole family; a 32-bit kernel32 exports none of it. */
const SIGNATURES = Object.freeze([
    'BOOL CreateUmsCompletionList(PUMS_COMPLETION_LIST *UmsCompletionList)',
    'BOOL CreateUmsThreadContext(PUMS_CONTEXT *lpUmsThread)',
    'BOOL DeleteUmsCompletionList(PUMS_COMPLETION_LIST UmsCompletionList)',
    'BOOL DeleteUmsThreadContext(PUMS_CONTEXT UmsThread)',
    'BOOL DequeueUmsCompletionListItems(PUMS_COMPLETION_LIST UmsCompletionList, '
        + 'DWORD WaitTimeOut, PUMS_CONTEXT *UmsThreadList)',
    'BOOL EnterUmsSchedulingMode(PUMS_SCHEDULER_STARTUP_INFO SchedulerStartupInfo)',
    'BOOL ExecuteUmsThread(PUMS_CONTEXT UmsThread)',
    'PUMS_CONTEXT GetCurrentUmsThread(void)',
    'PUMS_CONTEXT GetNextUmsListItem(PUMS_CONTEXT UmsContext)',
    'BOOL GetUmsCompletionListEvent(PUMS_COMPLETION_LIST UmsCompletionList, '
        + 'PHANDLE UmsCompletionEvent)',
    'BOOL QueryUmsThreadInformation(PUMS_CONTEXT UmsThread, '
        + 'UMS_THREAD_INFO_CLASS UmsThreadInfoClass, PVOID UmsThreadInformation, '
        + 'ULONG UmsThreadInformationLength, PULONG ReturnLength)',
    'BOOL SetUmsThreadInformation(PUMS_CONTEXT UmsThread, '
        + 'UMS_THREAD_INFO_CLASS UmsThreadInfoClass, PVOID UmsThreadInformation, '
        + 'ULONG UmsThreadInformationLength)',
    'BOOL UmsThreadYield(PVOID SchedulerParam)',
]);

/**
 * @param {{ pointerSize?: number, setLastError?: (code: number) => void,
 *     divergence?: (api: string, detail: string) => void }} host
 * @returns {Record<string, any>}
 */
export function createUmsFunctions(host){
    return host.pointerSize !== 8 ? {} : Object.fromEntries(SIGNATURES.map(sig=>{
        const name = /** @type {RegExpExecArray} */ (/(\w+)\(/.exec(sig))[1];
        return [name, {
            sig,
            handler: ()=>{
                host.divergence?.(name, 'user-mode scheduling is not supported here: refused');
                host.setLastError?.(ERROR_NOT_SUPPORTED);
                return 0;
            },
        }];
    }));
}
