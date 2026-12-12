import { memo,useId } from 'react';

// Fixed coordinates keep the shoreline and reflections aligned at every window size.
export const Landscape=memo(function Landscape(){
  const id=useId().replace(/[^a-z0-9]/gi,'')+'-lake';
  const ref=(name:string)=>'url(#'+id+name+')';
  return <svg aria-hidden="true" className="landscape" viewBox="0 0 820 240" preserveAspectRatio="xMidYMid slice">
    <defs>
      <linearGradient id={id+'sky'} x2="0" y2="1">
        <stop stopColor="#90baba"/><stop offset=".44" stopColor="#f5e9c8"/><stop offset=".67" stopColor="#f6c696"/><stop offset="1" stopColor="#e2b283"/>
      </linearGradient>
      <linearGradient id={id+'lake'} x2="0" y2="1">
        <stop stopColor="#fff1c7"/><stop offset=".31" stopColor="#a6ccc1"/><stop offset="1" stopColor="#4e9290"/>
      </linearGradient>
      <linearGradient id={id+'mist'} x2="0" y2="1">
        <stop stopColor="#548d90"/><stop offset="1" stopColor="#a4c3b3"/>
      </linearGradient>
      <radialGradient id={id+'glow'}><stop stopColor="#ffbf70"/><stop offset="1" stopColor="#ffe4a0" stopOpacity="0"/></radialGradient>
      <linearGradient id={id+'beam'} x1="1" x2="0"><stop stopColor="#ffdf84" stopOpacity=".92"/><stop offset="1" stopColor="#ffef91" stopOpacity="0"/></linearGradient>
      <path id={id+'fir'} d="M0 0l-3 14 1.5-1-3 9 2.5-1-4 9 3-1-5 11 8-2v5h2v-5l8 2-5-11 3 1-4-9 2 1-3-9 1 1Z"/>
    </defs>
    <path fill={ref('sky')} d="M0 0h820v240H0z"/>
    <g className="horizon">
    <circle cx="535" cy="87" r="157" fill={ref('glow')}/>
    <circle className="sky-orb" cx="535" cy="87" r="37" fill="#fff8d7"/>
    </g>
    <g className="sky-stars" fill="#fff8da">{Array.from({length:38},(_,i)=>
      <circle key={i} cx={155+i*59%655} cy={9+i*i*17%76} r={i%5===0?1.35:.72}/>)}</g>
    <g className="sky-wind" stroke="#fbffe7" strokeLinecap="round" fill="none">
      <path d="M144 58q42 3 92-5t99-6M262 52q44-6 90-2M549 76q32 2 77-12t105-8"/>
      <path d="M227 70q42 4 108-9t140 2M560 35q48 8 100-3"/>
    </g>
    <path fill="#fff7db" opacity=".56" d="M250 68h248l-98-3 74-2-172-1Zm296 27h189l-127-3 26-2-52 1Zm14-45h129l-69-2 16-2Z"/>
    <path fill="#98b5ad" d="M0 116L252 61 310 85 336 81 358 89 393 82 434 95 455 94 507 118 549 112 607 78 625 80 671 59 768 90 820 62V180H0Z"/>
    <path fill={ref('mist')} d="M0 50L246 83 282 76 301 88 325 85 381 111 402 109 432 118 472 121 521 139 577 121 594 119 626 103 654 98 728 63 747 66 820 37V173H0Z"/>
    <path fill="#457f7f" d="M0 69L315 104 351 120 368 119 435 141 481 150 559 151 592 134 647 123 696 104 725 106 820 75V168H0Z"/>
    <path fill={ref('lake')} d="M0 153h820v90H0z"/>
    <g className="river-glint">
    {Array.from({length:70},(_,i)=><rect key={i} x={495+(i*47)%64} y={154+i*1.25}
      width={3+(i*7)%27} height={i%4===0?1.4:.6} fill="#fff0bf" opacity={1-i/85}/>)}
    </g>
    {Array.from({length:53},(_,i)=><rect key={i} x={220+(i*103)%530} y={157+(i*37)%82}
      width={6+(i*23)%96} height=".9" fill="#e6f2dc" opacity=".48"/>)}
    <g className="lighthouse">
      <path d="M624 130 450 99 450 146Z" fill={ref('beam')} className="signal-beam"/>
      <path d="M615 157 620 132H628L633 157Z" fill="#ffebbf"/>
      <path d="M627 132 633 157H627Z" fill="#63928c"/>
      <path d="M617 133H631M619 127 624 122 629 127Z" fill="#953e2d" stroke="#7c4536" strokeWidth="1.5"/>
      <path d="M619 127h10v6h-10z" fill="#354a46"/><path d="M621 128h6v4h-6z" fill="#ffdb80"/>
      <path d="M621 141h2v5h-2zM625 121v-6" stroke="#304e4c" strokeWidth="1.3"/>
      <circle className="beacon" cx="624" cy="130" r="21" fill={ref('glow')}/>
    </g>
    <g fill="#21585b">
      <path d="M0 85L320 135 364 144 408 165 480 173H0ZM820 66L704 120 650 146 583 158H820Z"/>
      {Array.from({length:100},(_,i)=><use key={i} href={'#'+id+'fir'}
        transform={'translate('+(618+2.1*i)+' '+(153-i*.33-i*i*.004)+') scale('+(0.09+(i%9)*.015+i*.003)+') translate(0 -39)'}/>)}
    </g>
    <path fill="#103e42" d="M0 115L279 149 350 176 404 197 430 215 486 240H0ZM820 145L756 161 705 188 667 213 602 240H820Z"/>
    <g fill="#103e42">{Array.from({length:50},(_,i)=><use key={i} href={'#'+id+'fir'}
      transform={'translate('+(650+i*3.65)+' '+(228-i*1.6)+') scale('+(0.31+(i%7)*.072+i*(.016+.027*Math.sin(i)))+') translate(0 -37)'}/>)}</g>
    <g fill="#082e33">{[84,149,108,174,128,197,182].map((height,i)=><use key={i} href={'#'+id+'fir'}
      transform={'translate('+(713+i*21)+' 241) scale('+height/40+') translate(0 -40)'}/>)}</g>
    <g className="sailing"><g className="lake-boat">
    <path className="wake" d="M602 195q32 1 56-5m-54 7q24 3 42 1m-51 3q19 2 24 1" fill="none" stroke="#fff7d0" strokeWidth="1.4" strokeLinecap="round"/>
    <g fill="#164449"><path d="M573 191h35l-7 4h-22zM591 162v27h-13z"/><path fill="#fff1ce" d="M593 169l9 20h-9z"/></g>
    <path fill="#28585a" opacity=".48" d="M580 197h24l-13 3 6 4-9 8 2-6-8-3 7-2Z"/>
    </g></g>
    <g className="sun-flecks" stroke="#fff4b5" fill="none" strokeLinecap="round">
      {[0,1,2,3,4,5,6].map(i=><path key={i} style={{animationDelay:i*.18+'s'}} transform={'translate('+(432+i*29)+' '+(105-i*11%59)+')'} d="M-4 0h8M0-4v8"/>)}
    </g>
    <path className="sky-birds" stroke="#2f5956" strokeWidth="1.5" fill="none" d="M421 51q6-1 9 4 4-8 11-8m-43-7q4-1 7 3 3-5 8-5m32 29q4-2 6 1 3-5 8-5"/>
  </svg>;
});
