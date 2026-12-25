/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { setFlagsFromString } from 'node:v8';

/**
 * Code run as a program's few calls a frame are, for one test: run ten thousand at a time it is
 * compiled at once, and V8's last compiler leaves out what nothing keeps.
 *
 * @param {import('node:test').TestContext} t
 */
export function uncompiled(t){
    setFlagsFromString('--no-opt');
    setFlagsFromString('--no-maglev');
    t.after(()=>{
        setFlagsFromString('--opt');
        setFlagsFromString('--maglev');
    });
}
