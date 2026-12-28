import type { ProjectType } from './types'

const REACT_STARTER = {
  'App.jsx':
    `export default function App() {\n  return (\n    <div style={{ padding: 24, fontFamily: 'system-ui' }}>\n      <h1>Hello React</h1>\n      <p>Edit App.jsx to get started.</p>\n    </div>\n  )\n}\n`,
  'styles.css': `body { margin: 0; }\n`,
}

/** What an empty question of this type starts with. HTML starters come from the database's default. */
export function blankQuestion(type: ProjectType): Record<string, unknown> {
  if (type === 'react') return { project_type: type, starter_files: REACT_STARTER }
  // No code files: questions are added on the Edit page.
  if (type === 'quiz') return { project_type: type, starter_files: {}, quiz: { questions: [] } }
  return { project_type: type }
}
