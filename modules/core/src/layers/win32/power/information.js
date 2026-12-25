/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * @typedef {Object} PowerHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} setLastError
 * @property {number} processors  How many processors the process is told of.
 * @property {number} mhz  Their speed, as the registry's `~MHz` says it.
 * @property {(bytes: number) => number} [localAlloc]  LPTR memory the caller LocalFrees
 */

/** Winnt.h's POWER_INFORMATION_LEVEL for the processors, and one's structure. */
const PROCESSOR_INFORMATION = 11;
const PROCESSOR_POWER_INFORMATION_SIZE = 24;
const STATUS_SUCCESS = 0;
const STATUS_BUFFER_TOO_SMALL = 0xc0000023;
const STATUS_INVALID_PARAMETER = 0xc000000d;
const STATUS_NOT_IMPLEMENTED = 0xc0000002;

/**
 * powrprof's CallNtPowerInformation and ntdll's NtPowerInformation, one call
 * under two names. ProcessorInformation: one PROCESSOR_POWER_INFORMATION a
 * processor, each at its full speed and never idle. Other levels are not answered.
 *
 * @param {Pick<PowerHost, 'guest' | 'processors' | 'mhz'>} host
 */
export function powerInformation(host){
    const { guest } = host;
    return {
        sig: 'NTSTATUS CallNtPowerInformation(POWER_INFORMATION_LEVEL InformationLevel, '
            + 'PVOID InputBuffer, ULONG InputBufferLength, PVOID OutputBuffer, '
            + 'ULONG OutputBufferLength)',
        /** @param {number[]} args */
        handler: ([level, , , output, outputLength])=>{
            if (level !== PROCESSOR_INFORMATION)
            {
                return STATUS_NOT_IMPLEMENTED;
            }
            const size = host.processors * PROCESSOR_POWER_INFORMATION_SIZE;
            if ((outputLength >>> 0) < size)
            {
                return STATUS_BUFFER_TOO_SMALL;
            }
            if (!output)
            {
                return STATUS_INVALID_PARAMETER;
            }
            const bytes = new Uint8Array(size);
            const view = new DataView(bytes.buffer);
            for (let number = 0; number < host.processors; number++)
            {
                const at = number * PROCESSOR_POWER_INFORMATION_SIZE;
                view.setUint32(at, number, true);
                view.setUint32(at + 4, host.mhz, true);
                view.setUint32(at + 8, host.mhz, true);
                view.setUint32(at + 12, host.mhz, true);
            }
            guest.setBytes(output, bytes);
            return STATUS_SUCCESS;
        },
    };
}
