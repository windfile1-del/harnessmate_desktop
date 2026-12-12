import { useState } from 'react';
import { ArrowLeft, ArrowRight, Check, Cable, Layers } from 'lucide-react';
import type { ServiceProviderDto } from '../../api/client';

type Props = {
  contracts:string[];
  providers:ServiceProviderDto[];
  bindings?:Record<string,string>;
  scope:string;
  contract:string;
  target:string;
  pending:boolean;
  onChoose:(contract:string,target:string)=>void;
};

// One focus at a time keeps large compositions usable. Nodes are keyboard
// controls, and the connector geometry is independent of label length.
export function BindingMap({contracts,providers,bindings,scope,contract,target,pending,onChoose}:Props){
  const [hover,setHover]=useState('');
  const [pageIndex,setPageIndex]=useState({key:'',offset:0});
  if(!contracts.length)return null;
  const selected=contract||contracts.find(k=>bindings?.[k]&&providers.filter(p=>p.contract===k).length>1)
    ||contracts.find(k=>bindings?.[k])||contracts[0]!;
  const at=contracts.indexOf(selected);
  const bound=bindings?.[selected]||'';
  const proposed=target.trim();
  const peers=new Map(providers.filter(p=>p.contract===selected).map(p=>[p.instanceId,p]));
  const ids=[...new Set([bound,...peers.keys(),proposed].filter(Boolean))];
  const page=(offset:number)=>setPageIndex({key:selected,offset});
  const first=pageIndex.key===selected&&pageIndex.offset<ids.length?pageIndex.offset:0;
  const shown=ids.slice(first,first+3);
  const select=(value:string)=>{page(0);setHover('');onChoose(value,'');};
  const move=(dir:number)=>select(contracts[(Math.max(at,0)+dir+contracts.length)%contracts.length]!);
  const y=(i:number)=>50+(i-(shown.length-1)/2)*33;
  const state=(key:string)=>key===bound?'bound':key===proposed?'preview':key===hover?'hover':'available';
  return <section className="binding-map" aria-label="能力连接图">
    <header>
      <strong><Cable size={16}/>能力连接图</strong>
      <span>{scope}</span>
      <div>
        <button type="button" disabled={pending} aria-label="上一个契约" onClick={()=>move(-1)}><ArrowLeft size={15}/></button>
        <small>{at<0?'自定义':(at+1)+' / '+contracts.length}</small>
        <button type="button" disabled={pending} aria-label="下一个契约" onClick={()=>move(1)}><ArrowRight size={15}/></button>
      </div>
    </header>
    <div className="binding-branches">
      <div className="binding-origin">
        <label>能力契约
          <select title={selected} aria-label="查看契约连接" disabled={pending} value={selected} onChange={e=>select(e.target.value)}>
            {at<0&&<option value={selected}>{selected}</option>}
            {contracts.map(key=><option key={key} value={key}>{key}</option>)}
          </select>
        </label>
        <small>{!bindings?'等待选择范围':bound?'已指定提供实例':'本范围未指定'}{proposed&&bound!==proposed?' · 修改待保存':''}</small>
      </div>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        {shown.map((key,i)=><g key={key} data-route={state(key)}>
          <path d={'M0 50 C48 50 52 '+y(i)+' 100 '+y(i)} vectorEffect="non-scaling-stroke"/>
          <path className="wire-flow" d={'M0 50 C48 50 52 '+y(i)+' 100 '+y(i)} vectorEffect="non-scaling-stroke"/>
        </g>)}
      </svg>
      <div className="binding-nodes">
        {shown.map(key=>{
          const peer=peers.get(key);
          const inactive=!peer||peer.state!=='ACTIVE';
          return <button type="button" key={key} data-route={state(key)} aria-pressed={key===(proposed||bound)}
            title={key} disabled={pending||!bindings||(inactive&&key!==bound&&key!==proposed)}
            onPointerEnter={()=>setHover(key)} onPointerLeave={()=>setHover('')}
            onFocus={()=>setHover(key)} onBlur={()=>setHover('')}
            onClick={()=>{onChoose(selected,key===bound||key===proposed?'':key);}}>
            {key===bound?<Check size={15}/>:<Layers size={15}/>}
            <span><b>{peer?.name||key}</b>{peer?.name&&<small>{key}</small>}</span>
            <small>{key===bound?inactive?'当前 · 不可用':'当前':inactive?'未就绪':key===proposed?'待保存':'选用'}</small>
          </button>;
        })}
        {!shown.length&&<small>没有已注册的提供实例</small>}
      </div>
    </div>
    <footer>
      <small>点击实例预览连接，保存绑定后生效。</small>
      {ids.length>3&&<button type="button" onClick={()=>page(first+3>=ids.length?0:first+3)}>
        {first+1}–{first+shown.length} / {ids.length}　换一组
      </button>}
    </footer>
  </section>;
}
