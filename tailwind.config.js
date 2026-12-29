// The colours themselves are the --c-… variables at the top of src/index.css,
// the one place to change them. Pages use these names, never raw shades
// (text-red-400); tests/look.test.ts checks that and the contrast.
const c = name => `rgb(var(--c-${name}) / <alpha-value>)`

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        vs: {
          bg: c('bg'), sidebar: c('sidebar'), panel: c('panel'),
          border: c('border'), // hairlines and boxes
          line: c('line'),     // the edge of something to type in or press
          text: c('text'), mute: c('mute'),
          strong: c('strong'), // headings and big numbers; white only goes on a filled button
          shade: c('shade'),   // over the page, behind a window
          accent: c('accent'), // links and highlights on the dark surfaces
          fill: c('fill'),     // a chosen button, with white text on it
        },
        mirai: { navy: c('navy'), blue: c('blue'), teal: c('teal') },
        // What something means, as text, border or a light tint behind text.
        ok: c('ok'), warn: c('warn'), bad: c('bad'), info: c('info'), quiz: c('quiz'),
      },
      fontFamily: {
        sans: ['"Outfit Variable"', 'Outfit', 'ui-sans-serif', 'system-ui', 'Segoe UI', 'Arial', 'sans-serif'],
        mono: ['Menlo', 'Monaco', 'Consolas', 'monospace'],
      },
    },
  },
  plugins: [],
}
