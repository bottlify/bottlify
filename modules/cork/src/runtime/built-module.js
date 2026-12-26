/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * built-module - a batch's module built by the JavaScript encoder, as `emitJobs` has one built:
 * what its regions are emitted under, each region's functions told of, and the bytes.
 */

import { finishModule, prepareModule } from '../emit/module.js';
import { ModuleBuilder } from '../wasm/encoder.js';
import { FIRST_CALL_BYTES, copiesOf } from './compiled-ahead.js';
import { RECORD_ROOM } from './cache.js';
import { exportNameOf } from './record-words.js';

/** @typedef {import('./emit-jobs.js').BatchModule} BatchModule */

/** @type {import('./emit-jobs.js').BeginModule} */
export const beginModule = (layout, features, options, jobs)=>
    new BuiltByEncoder(layout, features, options, jobs);

/** @implements {BatchModule} */
class BuiltByEncoder {
    /** @param {Parameters<typeof beginModule>[0]} layout
     * @param {Parameters<typeof beginModule>[1]} features
     * @param {Parameters<typeof beginModule>[2]} options @param {number} jobs */
    constructor(layout, features, options, jobs){
        this.m = new ModuleBuilder(options.room);
        const { memory = {}, leaveOut, trapPort } = options;
        this.context = prepareModule(this.m, layout, features, memory, {
            ...options, leaveOut: new Set(leaveOut ?? []), place: options.place === true ? jobs : 0,
            trapPort, expansion: options.expansion ?? null });
        /** Each job's function, for the dispatcher. @type {(number | null)[]} */
        this.functions = new Array(jobs).fill(null);
        this.firstCall = options.firstCallBytes ?? FIRST_CALL_BYTES;
        this.ownBytes = this.copiesBytes = 0;
    }

    /** @type {BatchModule['region']} */
    region(job, entry, own, copies){
        const { m } = this;
        const exportName = exportNameOf(job);
        m.exportFunction(exportName, own);
        this.functions[job] = own;
        const named = `r${entry.toString(16).padStart(8, '0')}`;
        this.ownBytes = m.bodyOf(own).length;
        if (copies >= 0)
        {
            m.nameFunction(copies, `${named}-copies`);
            this.copiesBytes = m.bodyOf(copies).length;
            if (this.copiesBytes >= this.firstCall)
            {
                m.exportFunction(copiesOf(exportName), copies);
            }
        }
        m.nameFunction(own, named);
    }

    end(){
        finishModule(this.context, this.functions);
        return this.m.toBytes(RECORD_ROOM);
    }
}
