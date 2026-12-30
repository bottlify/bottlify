/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// An open D3D9 count may span multiple WebGPU passes or overlap another count.
// Every nonempty pass contributes one counter to every open measurement.
export function queryAdapter(device, options){
    const open = new Set(), submitted = [], pool = [];
    let current, disposed = false;
    function resources(){
        return pool.pop() ?? {
            set: device.createQuerySet({ type: 'occlusion', count: 1 }),
            result: device.createBuffer({ size: 8,
                usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
            read: device.createBuffer({ size: 8,
                usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }),
        };
    }
    function destroy(slot){
        slot.set.destroy();
        slot.result.destroy();
        slot.read.destroy();
    }
    async function read(slot){
        try
        {
            await slot.read.mapAsync(GPUMapMode.READ);
            const value = Number(new BigUint64Array(slot.read.getMappedRange())[0]);
            slot.read.unmap();
            return value;
        }
        finally
        {
            if (disposed || pool.length >= 32)
            {
                destroy(slot);
            }
            else
            {
                pool.push(slot);
            }
        }
    }
    return {
        start(){
            current = open.size ? resources() : null;
            return current?.set;
        },
        begin(pass){
            if (current)
            {
                pass.beginOcclusionQuery(0);
            }
        },
        finish(pass, encoder){
            if (current)
            {
                pass.endOcclusionQuery();
            }
            pass.end();
            if (current)
            {
                encoder.resolveQuerySet(current.set, 0, 1, current.result, 0);
                encoder.copyBufferToBuffer(current.result, 0, current.read, 0, 8);
                submitted.push(current);
                current = null;
            }
        },
        counting(){ return open.size !== 0; },
        pending(){ return submitted.length > 0; },
        submitted(){
            for (const slot of submitted)
            {
                const count = read(slot);
                for (const item of open)
                {
                    item.open.push(count);
                }
            }
            submitted.length = 0;
        },
        dispose(){
            disposed = true;
            open.clear();
            for (const slot of pool)
            {
                destroy(slot);
            }
            pool.length = 0;
        },
        api: {
            createOcclusionQuery(){
                return { open: null, latest: null, block: -1, measurement: 0 };
            },
            beginOcclusion(query){
                query.open = [];
                open.add(query);
            },
            endOcclusion(query){
                open.delete(query);
                const counts = query.open ?? [];
                const { block, measurement } = query;
                query.open = null;
                query.block = -1;
                const count = { state: 'pending', value: null };
                query.latest = count;
                count.settled = Promise.all(counts).then(values=>{
                    const value = values.reduce((a, b)=>a + b, 0) >>> 0;
                    if (block !== -1)
                    {
                        options.storeCount?.(block, measurement, value);
                    }
                    count.value = value;
                    count.state = 'done';
                    options.occlusionCounted?.();
                    return value;
                });
            },
            occlusionResult(query){
                // A pass with queries submits immediately.
                return query.open ? { state: 'building' } : query.latest ?? { state: 'none' };
            },
        },
    };
}
