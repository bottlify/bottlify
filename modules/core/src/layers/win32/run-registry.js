/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { DIRECTX_RELEASES, createHive } from './advapi32/registry.js';
import { createRegistryService } from './advapi32/registry-service.js';
import { windowsVersion } from './kernel32/versions.js';

/**
 * The DirectX a bottle's graphics choice names, by major version; undefined
 * for the default 9.0c, which a setup may still overwrite.
 *
 * @param {unknown} choice
 */
export function directxOf(choice){
    if (choice === undefined)
    {
        return undefined;
    }
    const release = DIRECTX_RELEASES[/** @type {'7' | '8' | '9'} */ (String(choice))];
    if (!release)
    {
        throw new Error(`unknown DirectX ${JSON.stringify(choice)}: `
            + `the choices are ${Object.keys(DIRECTX_RELEASES).join(', ')}`);
    }
    return release;
}

/**
 * The registry a run starts from: the keys of the Windows and the DirectX the machine is,
 * and its processors, `processors` of them (one unless said), at the speed the engine's
 * counter runs. Where a run's processes all stand in workers, the system makes it first.
 *
 * @param {{ windows?: string, directx?: unknown, processorMhz?: number,
 *     processorName?: string, processors?: number, machine?: string, bits?: number }} [config]
 */
export function createRunRegistry(config){
    return createRegistryService(createHive({ processorMhz: config?.processorMhz,
        processorName: config?.processorName, processors: config?.processors,
        windows: windowsVersion(config?.windows), directx: directxOf(config?.directx),
        machine64: config?.machine === 'amd64' || config?.bits === 64 }));
}
