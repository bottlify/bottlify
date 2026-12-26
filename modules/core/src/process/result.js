/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How a process in a worker of its own tells the run it is over.
 *
 * cold: once a process.
 */

import { errorText } from '../system/error-text.js';
import { wholeOf } from '../system/answer-parts.js';

/**
 * @typedef {{ code: number, diagnostics: any, accounts?: any, systemLibraries: string[],
 *     journal?: any }
 *     | { message: string, reason?: string, diagnostics: any, accounts?: any,
 *     memoryRefused: boolean }} Report
 *     `reason`: what `run` rejected with there (`fail` in controller.js), where it had begun
 */

/** What of a report has no bound, and crosses in parts. */
const LONG = /** @type {const} */ (['diagnostics', 'accounts', 'journal', 'systemLibraries']);

/**
 * The parent acknowledges the report on the process link before the
 * worker closes it. The space returns its pages directly to the run.
 * @param {Pick<import('@bottlify/cellar').Link, 'call'>} link
 * @param {Report} report
 * @param {ReturnType<typeof import('../system/answer-parts.js').answersInParts>} inParts
 */
export async function publishResult(link, report, inParts){
    const short = Object.fromEntries(Object.entries(report)
        .filter(([name])=>!LONG.includes(/** @type {any} */ (name))));
    const long = Object.fromEntries(LONG.filter(name=>name in report)
        .map(name=>[name, /** @type {any} */ (report)[name]]));
    await link.call('process', 'result', [short, inParts.answer(long)]);
}

/**
 * The parent's end of it. The exit is the process's whatever comes of the rest: what broke off
 * is said in the place of its diagnostics.
 *
 * @param {() => Pick<import('@bottlify/cellar').Link, 'call'> | null} link  the process's
 * @param {(report: any) => void} finish
 */
export function receiveResult(link, finish){
    return { finish,
        /** @param {any} short @param {import('../system/answer-parts.js').FirstPart} long */
        async result(short, long){
            let rest;
            try
            {
                rest = await wholeOf(/** @type {any} */ (link()), long);
            }
            catch (e){
                rest = { diagnostics: [{ name: 'diagnostics', status: 'error',
                    metrics: { error: errorText(e) } }] };
            }
            finish({ ...short, ...rest });
        } };
}
