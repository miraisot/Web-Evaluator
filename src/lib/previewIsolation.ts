// Runs a student's page without access to the app (admin review only).
//
// A preview iframe with `allow-same-origin` runs on the app's own origin, so
// its scripts can read the login token in localStorage. That is harmless when
// a student previews their own code, but when an admin opens a submission the
// student's script would run with the admin's login within reach. In review the
// iframe therefore has no `allow-same-origin`: it gets a throw-away origin.
//
// The browser then also refuses localStorage, sessionStorage and cookies to
// the page, and a to-do list that saves its items would look broken to the
// grader. ISOLATION_SHIM gives the page private in-memory versions instead.
// They start empty and disappear with the preview.

export const STUDENT_SANDBOX = 'allow-scripts allow-forms allow-same-origin allow-modals'
export const REVIEW_SANDBOX = 'allow-scripts allow-forms allow-modals'

/** `__exam_console` keeps the preview's loop guard out of this script. */
export const ISOLATION_SHIM = `<script>/*__exam_console*/(function(){
function store(){
  var m=new Map(),LIMIT=5000000;
  function size(){var n=0;m.forEach(function(v,k){n+=k.length+v.length});return n}
  var api={
    getItem:function(k){k=String(k);return m.has(k)?m.get(k):null},
    setItem:function(k,v){k=String(k);v=String(v);
      if(size()+k.length+v.length>LIMIT)throw new DOMException('The quota has been exceeded.','QuotaExceededError');
      m.set(k,v)},
    removeItem:function(k){m.delete(String(k))},
    clear:function(){m.clear()},
    key:function(i){var k=Array.from(m.keys())[i];return k===undefined?null:k}
  };
  return new Proxy({}, {
    get:function(t,p){
      if(p==='length')return m.size;
      if(typeof p==='symbol')return undefined;
      if(Object.prototype.hasOwnProperty.call(api,p))return api[p];
      return m.has(p)?m.get(p):undefined},
    set:function(t,p,v){api.setItem(p,v);return true},
    has:function(t,p){return p==='length'||Object.prototype.hasOwnProperty.call(api,p)||m.has(p)},
    deleteProperty:function(t,p){m.delete(String(p));return true},
    ownKeys:function(){return Array.from(m.keys())},
    getOwnPropertyDescriptor:function(t,p){
      return m.has(p)?{value:m.get(p),writable:true,enumerable:true,configurable:true}:undefined}
  });
}
['localStorage','sessionStorage'].forEach(function(name){
  try{Object.defineProperty(window,name,{value:store(),configurable:true})}catch(e){}
});
var jar=new Map();
try{Object.defineProperty(document,'cookie',{configurable:true,
  get:function(){return Array.from(jar).map(function(p){return p[0]+'='+p[1]}).join('; ')},
  set:function(c){
    var parts=String(c).split(';'),i=parts[0].indexOf('=');
    if(i<1)return;
    var k=parts[0].slice(0,i).trim(),gone=parts.slice(1).some(function(a){
      a=a.trim();
      return /^max-age=(0|-\\d+)$/i.test(a)||(/^expires=/i.test(a)&&new Date(a.slice(8))<new Date())});
    if(gone)jar.delete(k);else jar.set(k,parts[0].slice(i+1).trim())}
})}catch(e){}
// Safari (and some other browsers) ignore popups from an isolated page. Say so
// in the console, or a working prompt() would look like the student's bug.
var told=false;
['alert','confirm','prompt'].forEach(function(k){
  var o=window[k];
  window[k]=function(){
    var t=performance.now(),r=o.apply(window,arguments);
    if(!told&&performance.now()-t<4){told=true;
      console.warn('Review note: this browser did not show '+k+'(). Popups are blocked here because the preview is kept apart from your login. Open the submission in Chrome or Edge to test it.')}
    return r}
});
})();<\/script>`
