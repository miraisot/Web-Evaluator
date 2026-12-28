import { useEffect, useRef, useState, type RefObject } from 'react'

// Console for HTML + JS projects (React projects use Sandpack's console in
// ReactPreview). Read-only: it shows what the student's page logs and the
// errors it throws; there is no input to run code. Nothing is saved: the
// entries live in memory and are cleared on every preview reload.

export type ConsoleLevel = 'log' | 'info' | 'warn' | 'error' | 'debug'
export interface ConsoleEntry { id: number; level: ConsoleLevel; text: string }

/** Most entries kept per preview run; the bridge stops sending after this. */
export const CONSOLE_MAX = 500

/**
 * Script put at the top of the preview page. It forwards console calls,
 * uncaught errors and unhandled promise rejections to the parent page as
 * plain text. `__exam_console` keeps the loop guard out of this script.
 * `run` tags every message so output from an older run is ignored.
 * `popupsInside`: the browser's own pop-ups close full screen. alert() is then
 * shown by Preview.tsx; prompt() and confirm() need an answer at once, so they
 * stay, and the exam is told that the page itself opened them.
 */
export function consoleBridge(run: number, popupsInside = false): string {
  return `<script>/*__exam_console*/(function(){
var RUN=${run},MAX=${CONSOLE_MAX},sent=0;
function fmt(v,d,seen){
  if(typeof v==='string')return d?JSON.stringify(v):v;
  if(v===null)return 'null';
  if(v===undefined)return 'undefined';
  var t=typeof v;
  if(t==='number'||t==='boolean')return String(v);
  if(t==='bigint')return String(v)+'n';
  if(t==='symbol')return v.toString();
  if(t==='function')return 'ƒ '+(v.name||'anonymous')+'()';
  if(v instanceof Error)return v.name+': '+v.message;
  if(typeof Element!=='undefined'&&v instanceof Element){
    var s='<'+v.tagName.toLowerCase();
    if(v.id)s+=' id="'+v.id+'"';
    if(typeof v.className==='string'&&v.className)s+=' class="'+v.className+'"';
    return s+'>';
  }
  if(seen.indexOf(v)>=0)return '[Circular]';
  if(d>=3)return Array.isArray(v)?'[…]':'{…}';
  seen.push(v);
  var out;
  if(Array.isArray(v)){
    var a=[];
    for(var i=0;i<v.length&&i<100;i++)a.push(fmt(v[i],d+1,seen));
    if(v.length>100)a.push('… '+(v.length-100)+' more');
    out='['+a.join(', ')+']';
  }else{
    var keys=Object.keys(v),b=[];
    for(var k=0;k<keys.length&&k<50;k++){
      var val;try{val=v[keys[k]]}catch(e){val='?'}
      b.push(keys[k]+': '+fmt(val,d+1,seen));
    }
    if(keys.length>50)b.push('…');
    var cn=v.constructor&&v.constructor.name;
    out=(cn&&cn!=='Object'?cn+' ':'')+'{'+b.join(', ')+'}';
  }
  seen.pop();
  return out.length>5000?out.slice(0,5000)+'…':out;
}
function send(msg){try{parent.postMessage(msg,'*')}catch(e){}}
var errs=0;
// Every place named in an error's stack, innermost first; the parent picks the student's.
function places(err,first){
  var out=first?[first]:[],re=/(about:srcdoc|blob:[^\\s()]+?):(\\d+):\\d+/g,m,s=String(err&&err.stack||'').slice(0,5000);
  while((m=re.exec(s)))out.push({url:m[1],line:+m[2]});
  return out;
}
function post(level,args,where){
  // Errors get their own allowance so a flood of logs never hides them.
  var isErr=level==='error'&&errs<50;
  if(sent>=MAX&&!isErr)return;
  if(isErr)errs++;else sent++;
  var parts=[];
  for(var i=0;i<args.length;i++){try{parts.push(fmt(args[i],0,[]))}catch(e){parts.push(String(args[i]))}}
  if(!isErr&&sent>=MAX){level='warn';parts=['Too many console messages: only the first '+MAX+' are shown.'];}
  send({__examConsole:RUN,level:level,text:parts.join(' '),places:where});
}
['log','info','warn','error','debug'].forEach(function(m){
  var o=console[m];
  console[m]=function(){post(m,arguments);if(o)return o.apply(console,arguments)};
});
${popupsInside ? `window.alert=function(m){send({__examConsole:RUN,level:'alert',text:m===undefined?'':String(m)})};
['confirm','prompt'].forEach(function(k){var o=window[k];window[k]=function(){send({__previewPopup:1});var r=o.apply(window,arguments);send({__previewPopup:1});return r}});` : ''}
var oc=console.clear;
console.clear=function(){sent=0;errs=0;send({__examConsole:RUN,level:'clear'});if(oc)return oc.call(console)};
window.addEventListener('error',function(e){
  if(e.target&&e.target!==window)return;
  if(/^Script error\\.?$/.test(e.message||'')){
    // The browser hid the details (Safari's engine, or a script from another site).
    var cs=document.currentScript,f=cs&&cs.getAttribute('data-src');
    post('error',[f?'There is an error in '+f+'. This browser does not show the details.'
      :'There is an error, but this browser does not show the details. Check the onclick="..." and similar attributes in index.html: is the function name spelled the same as in your script?']);
    return;
  }
  post('error',[e.message||(e.error?fmt(e.error,0,[]):'Script error')],places(e.error,{url:e.filename,line:e.lineno}));
});
// A blocked blob (src/lib/scriptLines.ts): run the code inside the page instead.
window.__previewInline=function(el){
  // The site is one step further up: the page sits inside preview.html.
  var get=parent.__previewCode||parent.parent.__previewCode,code=get&&get(el.src),f=el.getAttribute('data-src');
  if(code==null)return;
  try{new Function(code)}catch(x){
    var first=1;try{new Function('@')}catch(y){first=y.line||1}
    post('error',[x],x.line?[{url:f,line:x.line-first+1}]:[]);return;
  }
  var s=document.createElement('script');s.setAttribute('data-src',f);s.text=code;el.parentNode.insertBefore(s,el.nextSibling);
};
window.addEventListener('unhandledrejection',function(e){
  post('error',['Uncaught (in promise) '+fmt(e.reason,0,[])],places(e.reason));
});
})();<\/script>`
}

const CONSOLE_PREFS_KEY = 'web-eval:console'
const CONSOLE_MIN_H = 80
const CONSOLE_DEFAULT_H = 160
// Space the preview keeps above the console when it is dragged taller.
const PREVIEW_MIN_H = 120

const LEVEL_STYLE: Record<ConsoleLevel, string> = {
  log: 'text-vs-text',
  info: 'text-info',
  debug: 'text-vs-mute',
  warn: 'text-warn bg-warn/10',
  error: 'text-bad bg-bad/10',
}

/** The messages themselves, the newest in view. */
export function ConsoleList({ entries }: { entries: ConsoleEntry[] }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => { if (ref.current) ref.current.scrollTop = ref.current.scrollHeight }, [entries.length])
  return (
    <div ref={ref} className="flex-1 min-h-0 h-full overflow-auto font-mono text-xs bg-vs-bg">
      {entries.length === 0 ? (
        <div className="h-full grid place-items-center px-4 text-center font-sans text-vs-mute">
          No output yet. console.log() messages and errors from your code show up here.
        </div>
      ) : entries.map(e => (
        <div key={e.id} className={`px-3 py-1 border-b border-vs-border/40 whitespace-pre-wrap break-words ${LEVEL_STYLE[e.level]}`}>
          {e.text}
        </div>
      ))}
    </div>
  )
}

/**
 * Same look and behaviour as the React preview's console: click the bar to
 * collapse or expand, drag its top edge to resize. Opens by itself on the
 * first output and on every new error; once the student collapses it while
 * it has output, only errors reopen it. Open state and height persist.
 */
export default function HtmlConsole({
  entries, onClear, containerRef,
}: {
  entries: ConsoleEntry[]
  onClear: () => void
  containerRef: RefObject<HTMLDivElement>
}) {
  const saved = (() => {
    try { return JSON.parse(localStorage.getItem(CONSOLE_PREFS_KEY) || '{}') } catch { return {} }
  })()
  const [open, setOpen] = useState<boolean>(saved.open ?? false)
  const [height, setHeight] = useState<number>(saved.height ?? CONSOLE_DEFAULT_H)
  const dismissed = useRef(false)
  const prev = useRef({ total: 0, errors: 0 })

  const total = entries.length
  const errors = entries.filter(e => e.level === 'error').length

  useEffect(() => {
    try { localStorage.setItem(CONSOLE_PREFS_KEY, JSON.stringify({ open, height })) } catch {}
  }, [open, height])

  useEffect(() => {
    if (errors > prev.current.errors) setOpen(true)
    else if (total > prev.current.total && !dismissed.current) setOpen(true)
    prev.current = { total, errors }
  }, [total, errors])

  function toggle() {
    if (open && total > 0) dismissed.current = true
    if (!open) dismissed.current = false
    setOpen(!open)
  }

  // A full-page shield keeps pointer moves in this document while dragging
  // over the preview iframe.
  function startResize(e: React.PointerEvent) {
    e.preventDefault()
    const startY = e.clientY
    const startH = height
    const max = Math.max(CONSOLE_MIN_H, (containerRef.current?.clientHeight ?? 600) - PREVIEW_MIN_H)
    const shield = document.createElement('div')
    shield.style.cssText = 'position:fixed;inset:0;z-index:9999;cursor:row-resize'
    document.body.appendChild(shield)
    const onMove = (ev: PointerEvent) =>
      setHeight(Math.min(max, Math.max(CONSOLE_MIN_H, startH + startY - ev.clientY)))
    const onUp = () => {
      shield.remove()
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  return (
    <div
      className="shrink-0 relative flex flex-col border-t border-vs-border bg-vs-bg"
      style={open ? { height } : undefined}
    >
      {open && (
        <div
          onPointerDown={startResize}
          className="absolute -top-1 left-0 right-0 h-2 z-10 cursor-row-resize hover:bg-vs-accent/60 transition-colors"
          title="Drag to resize"
        />
      )}
      <div className="h-7 shrink-0 flex items-center justify-between bg-vs-sidebar text-xs text-vs-mute select-none">
        <button
          onClick={toggle}
          className="flex-1 h-full flex items-center gap-2 px-3 text-left hover:text-vs-text"
          title={open ? 'Collapse console' : 'Expand console'}
        >
          <span>{open ? '▾' : '▸'}</span>
          <span className="uppercase tracking-wide">Console</span>
          {errors > 0 ? (
            <span className="px-1.5 rounded bg-bad/15 text-bad">
              {errors} error{errors === 1 ? '' : 's'}
            </span>
          ) : total > 0 ? (
            <span className="px-1.5 rounded bg-vs-panel text-vs-text">{total}</span>
          ) : null}
        </button>
        {open && total > 0 && (
          <button onClick={onClear} className="px-3 h-full hover:text-vs-text" title="Clear console">Clear</button>
        )}
      </div>
      {open && (
        <ConsoleList entries={entries} />
      )}
    </div>
  )
}
