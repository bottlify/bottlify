/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Writes down every module each worker thread of a node loads, one file a thread named
 * by its number, in the directory `LOADED_AT` names. Given to node as `--import`, which
 * every thread of it loads first.
 */

import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { isMainThread, threadId } from 'node:worker_threads';

if (!isMainThread)
{
    const at = join(process.env.LOADED_AT ?? '', String(threadId));
    registerHooks({ load(url, context, next){
        appendFileSync(at, `${url}\n`);
        return next(url, context);
    } });
}
