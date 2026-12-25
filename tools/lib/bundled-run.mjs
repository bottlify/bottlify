/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A bundle's program run without a browser: what `createApp` is given for it. */

import { readFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { placementOf } from '../../modules/installer/src/index.js';
import { fileFetcher, openBundle } from './btl.mjs';
import { bundleDir } from './common.mjs';

/** The texture formats its card has, which a game's own textures ask for. */
export const FEATURES = ['texture-compression-bc'];

/**
 * @param {string} id  the bundle's, in `bundles/` @param {string} args
 * @param {number} [megabytes]  the bottle's memory
 */
export async function bundledRun(id, args, megabytes = 512){
    const directory = bundleDir(id);
    const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
    const reader = await openBundle(join(directory, 'bundle.btl'));
    const executable = new Uint8Array(await reader.read(manifest.entry));
    await reader.close();
    const { imagePath, prefix } = placementOf(manifest);
    return { executable, imagePath, windows: manifest.windows, unattended: true,
        commandLine: `"${imagePath}" ${args}`, graphics: { compressedTextures: true },
        memorySize: megabytes * 1048576,
        bundle: { fetch: fileFetcher(await open(join(directory, 'bundle.btl'), 'r')), store: null,
            prefetch: false, prefix } };
}
