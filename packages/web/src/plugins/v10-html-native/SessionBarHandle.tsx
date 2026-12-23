import { useEffect, useRef } from 'react';

// The app bar and the session header live in different grid cells. Treat them
// as one overlay, without resizing either the transcript or the side panel.
export function SessionBarHandle({attention}:{attention:boolean}) {
  const ref=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    const button=ref.current;
    const root=button?.closest<HTMLElement>('#app');
    if(!root||!button)return;
    let timer:number|undefined;
    let inside=false;
    const controls='.appbar,.session-toolbar';
    const show=()=>{
      clearTimeout(timer);
      root.dataset.revealed='true';
      button.setAttribute('aria-expanded','true');
    };
    const hide=()=>{
      clearTimeout(timer);
      root.dataset.revealed='false';
      button.setAttribute('aria-expanded','false');
    };
    const schedule=()=>{
      clearTimeout(timer);
      timer=window.setTimeout(()=>{
        if(!inside&&!root.querySelector('.appbar :focus-visible,.session-toolbar :focus-visible,.session-toolbar [aria-haspopup][aria-expanded=true]'))hide();
      },350);
    };
    const move=(e:PointerEvent)=>{
      if(e.pointerType==='touch'||e.buttons)return;
      const near=e.clientY-root.getBoundingClientRect().top<=12||!!(e.target as Element).closest(controls+',.session-handle');
      if(inside===near)return;
      inside=near;
      if(near)show();else schedule();
    };
    const leave=()=>{inside=false;schedule();};
    const blur=()=>{inside=false;hide();};
    const focus=(e:FocusEvent)=>{
      const node=e.target as Element;
      if(node.closest(controls))show();
      else if(node!==button)leave();
    };
    const key=(e:KeyboardEvent)=>{
      if(e.key!=='Escape'||e.defaultPrevented||e.isComposing||root.querySelector('dialog[open]'))return;
      if((e.target as Element).closest(controls))button.focus({preventScroll:true});
      hide();
    };
    const toggle=()=>root.dataset.revealed==='true'?hide():show();
    root.addEventListener('pointermove',move);
    root.addEventListener('pointerleave',leave);
    root.addEventListener('focusin',focus);
    root.addEventListener('focusout',schedule);
    root.addEventListener('keydown',key);
    button.addEventListener('click',toggle);
    window.addEventListener('blur',blur);
    return ()=>{
      clearTimeout(timer);
      delete root.dataset.revealed;
      root.removeEventListener('pointermove',move);
      root.removeEventListener('pointerleave',leave);
      root.removeEventListener('focusin',focus);
      root.removeEventListener('focusout',schedule);
      root.removeEventListener('keydown',key);
      button.removeEventListener('click',toggle);
      window.removeEventListener('blur',blur);
    };
  },[]);
  return <button type="button" ref={ref} className="session-handle" aria-label={attention?'展开会话工具栏，有待处理事项':'展开会话工具栏'}
    title="会话工具栏 · 移至顶边展开" data-attention={attention} aria-expanded="false" aria-controls="global-tools session-tools"><span/></button>;
}
