import { memo, useEffect, useState } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Icon } from './blue-ui';
import { FileLinkChip, linkifyReactChildren, parseFileLinkTarget } from './file-links';

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [status, setStatus] = useState('');
  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(''), 2000);
    return () => window.clearTimeout(timer);
  }, [status]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setStatus('已复制');
    } catch {
      setStatus('复制失败，请手动选择');
    }
  }
  return <button type="button" className="answer-link" aria-live="polite" onClick={copy}>
    <Icon name={status === '已复制' ? 'check' : 'copy'} size={14}/>{status || label}
  </button>;
}

function tokens(line:string){
  if(line.length>1200)return line;
  const parts=line.split(/(\/\/.*$|# .*$|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\b(?:import|as|from|export|type|return|const|let|var|if|else|for|in|class|async|await|throw|function|def|try|except|catch|public|private|new|interface|case|break|true|false|null|None|void|string|number|boolean|[0-9]+)\b)/g);
  return parts.map((part,i)=>i%2?<span key={i} className={/^[#/]/.test(part)?'syntax-comment':/^['"]/.test(part)?'syntax-text':/^\d/.test(part)?'syntax-number':'syntax-key'}>{part}</span>:part);
}

export const CodePanel=memo(function CodePanel({value,language,plain=false}:{value:string;language:string;plain?:boolean}){
  const [wrap,setWrap]=useState(true);
  const [limit,setLimit]=useState(14);
  const diff=/^(patch|diff)$/i.test(language);
  const lines=value.split(/\r?\n/);
  const long=lines.length>16;
  const shown=long?lines.slice(0,limit):lines;
  return <div className="answer-code source-sheet">
    <div className="answer-code-bar">
      <span>{language}</span><small>{lines.length} 行</small>
      <CopyButton text={value} label={plain?'复制内容':'复制代码'}/>
      <button type="button" className="answer-link" aria-pressed={wrap} onClick={()=>setWrap(x=>!x)}>换行</button>
    </div>
    <pre tabIndex={0} data-wrap={wrap}><code>{shown.map((line,i)=>{
      const tone=diff?(/^@@/.test(line)?'hunk':/^\+(?!\+\+)/.test(line)?'plus':/^-(?!--)/.test(line)?'minus':''):'';
      return <span key={i} className={'source-line '+tone} data-line={i+1}>{plain||diff?line:tokens(line)}{i+1<shown.length?'\n':''}</span>;
    })}</code></pre>
    {long&&<div className="source-foot">
      {limit<lines.length&&<button type="button" onClick={()=>setLimit(n=>n+300)}>展开剩余 {Math.min(lines.length-limit,300)} 行</button>}
      {limit>14&&<button type="button" onClick={()=>setLimit(14)}>收起代码</button>}
    </div>}
  </div>;
});

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i;

function safeMarkdownUrl(url: string): string {
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed) || /^file:\/\//i.test(trimmed) || SAFE_DATA_IMAGE_RE.test(trimmed)) {
    return trimmed;
  }
  if (parseFileLinkTarget(trimmed, { allowBareFilename: true })) return trimmed;
  return '';
}

function SafeMarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const [revealed, setRevealed] = useState(false);
  const label = alt || '未加载';
  if (src && SAFE_DATA_IMAGE_RE.test(src)) {
    return <img src={src} alt={label} className="v10-inline-img" loading="lazy" />;
  }
  if (src && /^https?:\/\//i.test(src)) {
    if (revealed) {
      return (
        <span className="v10-inline-img-wrap">
          <img src={src} alt={label} className="v10-inline-img" referrerPolicy="no-referrer" loading="lazy" />
          <button type="button" className="answer-link" onClick={() => setRevealed(false)}>隐藏远程图片</button>
        </span>
      );
    }
    return (
      <span className="v10-img-placeholder">
        <span> [图片 · {label}] </span>
        <button type="button" className="answer-link" onClick={() => setRevealed(true)}>点击加载</button>
      </span>
    );
  }
  return <span> [图片 · {label}] </span>;
}

const components: Components = {
  // Keep remote media inert by default and route local file links through workbench handlers.
  img: ({ src, alt }) => <SafeMarkdownImage src={src} alt={alt} />,
  a: ({ href, children }) => {
    if (href && /^https?:\/\//i.test(href)) {
      return <a href={href} target="_blank" rel="noopener noreferrer" title={href}>{children}</a>;
    }
    const parsed = href ? parseFileLinkTarget(href, { allowBareFilename: true }) : null;
    if (parsed) {
      return <FileLinkChip target={parsed}>{children}</FileLinkChip>;
    }
    return <span>{children}</span>;
  },
  code: ({ className, children }) => {
    const isBlock = typeof className === 'string' && className.includes('language-');
    if (!isBlock && typeof children === 'string' && !children.includes('\n')) {
      const parsed = parseFileLinkTarget(children.trim(), { allowBareFilename: true });
      if (parsed) {
        return <FileLinkChip target={parsed} inlineCode>{children}</FileLinkChip>;
      }
    }
    return <code className={className}>{children}</code>;
  },
  p: ({ children }) => <p>{linkifyReactChildren(children)}</p>,
  li: ({ children }) => <li>{linkifyReactChildren(children)}</li>,
  td: ({ children }) => <td>{linkifyReactChildren(children)}</td>,
  table: ({ children }) => <div className="answer-table"><table>{children}</table></div>,
  pre: ({ node, children }) => {
    const code = node?.children[0];
    const body = code?.type === 'element' ? code.children[0] : undefined;
    const classes = code?.type === 'element' ? code.properties.className : undefined;
    const lang = Array.isArray(classes) && classes.find(c => String(c).startsWith('language-'));
    return body?.type==='text'?<CodePanel value={body.value.replace(/\n$/, '')} language={lang?String(lang).slice(9):'代码'}/>:<pre>{children}</pre>;
  },
};

// The desk also re-renders on keystrokes and polling. Parse only changed answers.
export const Answer = memo(function Answer({ text }: { text: string }) {
  return <div className="turn-text answer-body">
    <Markdown components={components} urlTransform={safeMarkdownUrl} remarkPlugins={[remarkGfm]}>{text}</Markdown>
  </div>;
});
