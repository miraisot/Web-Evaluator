/**
 * The student's own preview iframe shares the page's process (same-origin srcdoc), so an
 * accidental infinite loop would freeze the whole exam screen, before the work is saved
 * and again each time the exam is opened. Every `for / while / do` loop in inline scripts
 * therefore checks in on each turn. Past the limits it throws, which ends the loop and
 * shows an error in the exam console instead of hanging. Both limits are per run without
 * a pause: turns alone are not enough, since `innerHTML +=` gets slower with every turn.
 */
const LOOP_LIMIT = 300000
const LOOP_MS = 2000

/**
 * alert / confirm / prompt work in the preview, but each one blocks the whole exam
 * screen until it is closed. A loop or timer that keeps opening them would lock the
 * student out, so past this many without a click or key press the next one throws
 * (which ends the loop and shows in the exam console).
 */
const DIALOG_LIMIT = 10

// The timer only runs once the page's code pauses, so an endless loop never resets
// itself. Time spent in an open popup is the student's, not the loop's.
const GUARD = `<script>(function(){var turns=0,start=0,later=window.setTimeout.bind(window),now=performance.now.bind(performance);
window.__lg=function(){var t=now();if(!start){start=t;turns=0;later(function(){start=0},0)}
if(++turns>${LOOP_LIMIT}||t-start>${LOOP_MS})throw new Error('Infinite loop detected - check your loop condition and its update (i++).')};
var n=0,reset=function(e){if(e.isTrusted)n=0};
['pointerdown','keydown'].forEach(function(k){window.addEventListener(k,reset,true)});
['alert','confirm','prompt'].forEach(function(k){var o=window[k];window[k]=function(){
if(++n>${DIALOG_LIMIT})throw new Error('Too many popups in a row - check the loop or timer that calls '+k+'().');
var t=now();try{return o.apply(window,arguments)}finally{if(start)start+=now()-t}}})})();<\/script>`

const SKIP = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`/y
const LOOP = /(for|while)\s*(?:await\s*)?\(/y

/** Adds the check to every loop, with or without `{ }`. Line numbers stay the same. */
export function guardJs(code: string): string {
  const inserts: [number, string][] = []
  const match = (re: RegExp, at: number) => { re.lastIndex = at; return re.exec(code) }
  for (let i = 0; i < code.length; i++) {
    const skip = match(SKIP, i)
    if (skip) { i += skip[0].length - 1; continue }
    const loop = (i === 0 || !/[\w$.]/.test(code[i - 1])) && match(LOOP, i)
    if (!loop) continue
    const open = i + loop[0].length
    i = open - 1
    if (loop[1] === 'while') { inserts.push([open, 'window.__lg(),']); continue } // also ends do…while
    // for: find its closing bracket and the `;` that belong to it.
    let depth = 1, j = open
    const semis: number[] = []
    for (; j < code.length && depth; j++) {
      const s = match(SKIP, j)
      if (s) j += s[0].length - 1
      else if ('([{'.includes(code[j])) depth++
      else if (')]}'.includes(code[j])) depth--
      else if (code[j] === ';' && depth === 1) semis.push(j)
    }
    if (depth) continue // half-typed
    if (semis.length === 2) {
      const condition = code.slice(semis[0] + 1, semis[1]).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '').trim()
      inserts.push([semis[0] + 1, condition ? 'window.__lg(),' : '!window.__lg()'])
    } else if (!semis.length) { // for…of / for…in
      const body = /^\s*\{/.exec(code.slice(j))
      if (body) inserts.push([j + body[0].length, 'window.__lg();'])
    }
  }
  let out = '', from = 0
  for (const [at, text] of inserts.sort((a, b) => a[0] - b[0])) { out += code.slice(from, at) + text; from = at }
  return out + code.slice(from)
}

export function guardLoops(doc: string): string {
  const instrumented = doc.replace(
    /(<script(?![^>]*\ssrc\s*=)[^>]*>)([\s\S]*?)(<\/script>)/gi,
    (m, open: string, body: string, close: string) => (body.includes('__exam_console') ? m : open + guardJs(body) + close),
  )
  return /<head[^>]*>/i.test(instrumented)
    ? instrumented.replace(/<head[^>]*>/i, h => h + GUARD)
    : GUARD + instrumented
}
