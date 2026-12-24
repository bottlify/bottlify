/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Files whose bytes could not be had, part of each still in a bundle that could not be
 * fetched: a save stores what is here, and throws this once it has.
 */
export class FilesUnread extends Error {
    /** @param {{ path: string, error: any }[]} files */
    constructor(files){
        super(files.map(({ path, error })=>`${path} could not be read whole: ${
            error?.message ?? error}`).join('; '), { cause: files[0]?.error });
        this.name = 'FilesUnread';
        this.files = files;
    }
}
