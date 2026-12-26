/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * @typedef {{ code: number, diagnostics: any, accounts?: any, systemLibraries: string[],
 *     journal?: any }
 *     | { message: string, reason?: string, diagnostics: any, accounts?: any,
 *     memoryRefused: boolean }} Report
 *     `reason`: what `run` rejected with there (`fail` in controller.js), where it had begun
 */

/**
 * The parent acknowledges the report on the process link before the
 * worker closes it. The space returns its pages directly to the run.
 * @param {Pick<import('@bottlify/cellar').Link, 'call'>} link
 * @param {Report} report
 */
export async function publishResult(link, report){
    await link.call('process', 'result', [report]);
}

/** @param {(report: Report) => void} finish */
export function receiveResult(finish){
    return { result: finish };
}
