/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { deviceRooms, testScratch } from '../../modules/core/src/layers/cache/testing.fixture.js';
import { portOver } from '../../modules/core/src/layers/memory/pointers.fixture.js';
import { createBackend } from '../../modules/core/src/layers/graphics/webgpu/backend.js';
import { gpuLimitsOf } from '../../modules/core/src/layers/graphics/webgpu/features.js';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { D3DFMT, D3DSWAPEFFECT } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { sharedGuest } from '../../modules/core/src/layers/graphics/remote/lending.fixture.js';
import { recordedDirect3D, playedAtOnce } from '../../modules/core/src/layers/graphics/remote/direct3d.js';
import { withRecordedVertices } from '../../modules/core/src/layers/graphics/d3d9-core/live/record-vertices.mjs';
import { playRust, rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';

export async function run(batchSubmits,reference){
    const errors = [], results = [];
    addEventListener('securitypolicyviolation',e=>errors.push(e.violatedDirective));
    const binary = await (await fetch('/d3d9-record.wasm')).arrayBuffer();
    const adapter = await navigator.gpu.requestAdapter();
    const gpu = await adapter.requestDevice({ requiredLimits: gpuLimitsOf(adapter) });
    const module = await WebAssembly.compile(await (await fetch('/d3d9.wasm')).arrayBuffer());
    // Instrument actual exports, forwarding each call unchanged.
    const Native=WebAssembly.Instance;
    const calls=[];
    WebAssembly.Instance=class extends Native{
        constructor(m,imports){
            super(m,imports);
            if(m!==module)return;
            const exports={...this.exports};
            for(const name of ['texture_updates','image_part','target_pitch','target_pixels']){
                const invoke=exports[name];
                if(!invoke)continue;
                exports[name]=(...args)=>{
                    const answer=invoke(...args);
                    calls.push({name,args,answer});
                    return answer;
                };
            }
            Object.defineProperty(this,'exports',{value:exports});
        }
    };
    gpu.onuncapturederror = event=>errors.push(event.error.message);
    gpu.pushErrorScope('validation');
    const config = { swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: 640,
        backBufferHeight: 480, backBufferFormat: D3DFMT.A8R8G8B8, enableAutoDepthStencil:true, autoDepthStencilFormat:75, windowed:true };
    let cursor = 0x40000000;
    const ram = new Uint8Array(16 << 20);
    const backend = createBackend({ device:gpu,queue:gpu.queue,scratches:testScratch,
        presentTo: ()=>{}, now:()=>performance.now() });
    const options = { ...deviceRooms(), backend, gpuDevice: gpu,
        vertexShaderVersion:{ major:3,minor:0 }, pixelShaderVersion:{major:3,minor:0},
        watchWrites: ()=>({ brought: ()=>0, take: ()=>[] }),
        guest:portOver(ram,{},4,cursor), createSampler:descriptor=>gpu.createSampler(descriptor),
        allocate:size=>{const at=cursor;cursor+=size+256;return at;} };
    const reports=[];
    let probe, next=0x40800000;
    const shared=await sharedGuest({ramBytes:32<<20,base:0x40000000});
    const services={ ...options, guest:shared.guest, allocate:size=>{
        const at=next;
        next+=size+256;
        return at;
    },watchWrites:shared.watchWrites,lastWrite:shared.lastWrite,holdPages:shared.holdPages };
    const played=reference ? null : playRust({...services,writeBack:shared.raw.setBytes,borrower:shared.borrower},
        (d,w,h,settings)=>{
            probe=createProbeSync(d,module,w,h,{...settings,batchSubmits});
            probe.processVertices=()=>{throw new Error('Second vertex calculation');};
            return probe;
        },event=>{
            if (event.refusedDraw) reports.push(event.refusedDraw);
        });
    const transport=reference ? {called(){}} : playedAtOnce(played,shared);
    const factory=withRecordedVertices(createDirect3D9,binary);
    const root=reference ? null : recordedDirect3D(factory,services,transport);
    const direct=reference ? null : rustFactory(options,(d,w,h,settings)=>
        createProbeSync(d,module,w,h,{...settings,batchSubmits}),()=>{});
    const referenceRoot=reference ? createDirect3D9({...options,watchWrites:undefined}) : null;
    const tests=reference ? [['js',referenceRoot,options.guest]] :
        [['direct',direct.make(options),options.guest],['record',root,shared.guest]];
    function ok(hr){if (hr!==0) throw new Error('D3D9 HRESULT 0x'+(hr>>>0).toString(16));}
    const hex=bytes=>[...bytes].map(n=>n.toString(16).padStart(2,'0')).join('');
    const writes=[];
    const send=gpu.queue.writeTexture.bind(gpu.queue);
    gpu.queue.writeTexture=(dest,data,layout,extent)=>{
        const value=(v,k,index,fallback=0)=>v?.[index]??v?.[k]??fallback;
        writes.push({format:dest.texture.format,mip:dest.mipLevel??0,
            x:value(dest.origin,'x',0),y:value(dest.origin,'y',1),z:value(dest.origin,'z',2),
            w:value(extent,'width',0),h:value(extent,'height',1),d:value(extent,'depthOrArrayLayers',2,1),
            pitch:layout.bytesPerRow});
        return send(dest,data,layout,extent);
    };
    for(const [path,factory,guest] of tests){
        const out={},dest={},back={};
        ok(factory.CreateDevice({...config,backBufferWidth:16,backBufferHeight:16,
            enableAutoDepthStencil:false},out,0x40));
        const d=out.device;
        ok(d.GetRenderTarget(0,back));
        ok(d.CreateOffscreenPlainSurface(16,16,21,2,dest));
        ok(d.SetRenderState(137,0));ok(d.SetRenderState(7,0));
        ok(d.SetTextureStageState(0,1,2));ok(d.SetFVF(0x102));
        for(const format of [21,23]){
            const size=256;
            const source={},target={};
            ok(d.CreateTexture(size,size,1,0,format,2,source));
            ok(d.CreateTexture(size,size,1,0,format,0,target));
            const src=source.texture,dst=target.texture;
            const unit=format===21?4:2;
            function paint(rect,color){
                const lock={};
                ok(src.LockRect(0,lock,rect,0));
                const row=new Uint8Array((rect?rect.right-rect.left:size)*unit);
                const view=new DataView(row.buffer);
                for(let x=0;x<row.length;x+=unit){
                    if(unit===4)view.setUint32(x,color,true);
                    else view.setUint16(x,(color>>>8&0xf800)|(color>>>5&0x7e0)|(color>>>3&31),true);
                }
                for(let y=0;y<(rect?rect.bottom-rect.top:size);y++)guest.setBytes(lock.pBits+y*lock.Pitch,row);
                ok(src.UnlockRect(0));
            }
            const area={left:121,top:117,right:124,bottom:119};
            const second={left:127,top:118,right:128,bottom:119};
            const draw=async(x,y)=>{
                const bytes=new Uint8Array(Float32Array.from([[-1,-1],[-1,1],[1,-1],[1,1]]
                    .flatMap(([a,b])=>[a,b,0,(x+.5)/size,(y+.5)/size])).buffer);
                ok(d.BeginScene());ok(d.DrawPrimitiveUP(5,2,bytes,20));ok(d.EndScene());
                ok(await d.GetRenderTargetData(back.surface,dest.surface));
                const l={};ok(await dest.surface.LockRect(l,null,16));
                const [b,g,r]=guest.snapshot(l.pBits+8*l.Pitch+32,3);
                ok(dest.surface.UnlockRect());
                return hex([r,g,b]);
            };
            for(const phase of ['initial','partial','clean','merged']){
                const from=writes.length,start=calls.length;
                if(phase==='initial'){
                    paint(null,0xff0000ff);ok(d.UpdateTexture(src,dst));ok(d.SetTexture(0,dst));
                }else if(phase==='partial'){
                    paint(area,0xffff0000);ok(d.UpdateTexture(src,dst));
                }else if(phase==='clean')ok(d.UpdateTexture(src,dst));
                else{
                    paint(area,0xff00ff00);ok(d.UpdateTexture(src,dst));
                    paint(second,0xffff0000);ok(d.UpdateTexture(src,dst));
                }
                const actual=[await draw(122,117),await draw(127,118),await draw(125,118)];
                const want=[phase==='initial'?'0000ff':phase==='merged'?'00ff00':'ff0000',
                    phase==='merged'?'ff0000':'0000ff','0000ff'];
                results.push({path,format,phase,actual,want,writes:writes.slice(from),
                    calls:calls.slice(start).filter(e=>!e.name.startsWith('target')),
                    different:Number(String(actual)!==String(want))});
            }
        }
    }
    WebAssembly.Instance=Native;
    const stats={...probe?.stats,reports};
    played?.root.closeRust();
    direct?.closeAll();
    const error=await gpu.popErrorScope();
    if(error)errors.push(error.message);
    return {results,errors,stats,info:{architecture:gpu.adapterInfo?.architecture}};
}
