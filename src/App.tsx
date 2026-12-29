import { lazy, Suspense } from 'react'
import { Routes, Route, Navigate, useParams } from 'react-router-dom'
import { AuthProvider, mustChangePassword, useAuth } from './lib/auth'
import { toast } from './lib/toast'
import { supabaseConfigured } from './lib/supabase'
import Toaster from './components/Toaster'
import ScrollMemory from './components/ScrollMemory'
import Login from './pages/Login'
import { CornerThemeToggle } from './components/ThemeToggle'
const TwoFactorPrompt = lazy(() => import('./components/TwoFactor').then(m => ({ default: m.TwoFactorPrompt })))
const NewPasswordForm = lazy(() => import('./components/NewPasswordForm'))
const ResetPassword = lazy(() => import('./pages/ResetPassword'))
const Home = lazy(() => import('./pages/Home'))
const Solve = lazy(() => import('./pages/Solve'))
const Results = lazy(() => import('./pages/Results'))
const ExamDone = lazy(() => import('./pages/ExamDone'))
const AdminLayout = lazy(() => import('./pages/admin/AdminLayout'))
const Projects = lazy(() => import('./pages/admin/Projects'))
const ProjectEdit = lazy(() => import('./pages/admin/ProjectEdit'))
const ExamEdit = lazy(() => import('./pages/admin/ExamEdit'))
const Assignments = lazy(() => import('./pages/admin/Assignments'))
const Submissions = lazy(() => import('./pages/admin/Submissions'))
const SubmissionView = lazy(() => import('./pages/admin/SubmissionView'))
const ExamSecurity = lazy(() => import('./pages/admin/ExamSecurity'))
const Students = lazy(() => import('./pages/admin/Students'))
const System = lazy(() => import('./pages/admin/System'))

function Protected({ children, admin }: { children: JSX.Element; admin?: boolean }) {
  const { session, profile, loading, unreachable, needsCode, refreshTwoFactor, signOut } = useAuth()
  if (loading) {
    return unreachable
      ? <div className="p-8 text-warn" role="alert">Can't reach the server. Trying again every few seconds; check your connection.</div>
      : <div className="p-8 text-vs-mute">Loading…</div>
  }
  if (!session) return <Navigate to="/login" replace />
  if (needsCode) return <TwoFactorPrompt onDone={refreshTwoFactor} />
  if (mustChangePassword(session)) {
    return (
      <NewPasswordForm title="Choose your own password" onDone={() => toast.success('Password changed. Use it from now on.')}>
        <p className="text-sm text-vs-mute">
          You signed in with a temporary password. Choose a new one that only you know.{' '}
          <button type="button" className="text-vs-accent hover:underline" onClick={() => void signOut()}>Sign out</button>
        </p>
      </NewPasswordForm>
    )
  }
  if (admin && profile?.role !== 'admin') return <Navigate to="/" replace />
  return children
}

// A fresh exam page for each part: moving from one part straight to another
// must never carry the first part's files, token or timers into the second.
function SolveRoute() {
  const { assignmentId } = useParams()
  return <Solve key={assignmentId} />
}

// The same for grading: the next student never starts with the last one's marks.
function SubmissionRoute() {
  const { id } = useParams()
  return <SubmissionView key={id} />
}

function SetupScreen() {
  return (
    <div className="min-h-screen grid place-items-center p-6">
      <div className="card max-w-xl space-y-3">
        <h1 className="text-lg font-semibold">Setup needed</h1>
        <p className="text-sm text-vs-mute">
          Supabase credentials aren't configured. Create a <code className="text-vs-text">.env</code> file in the project root with:
        </p>
        <pre className="bg-vs-bg border border-vs-border rounded p-3 text-xs overflow-auto">
VITE_SUPABASE_URL=https://YOUR-PROJECT.supabase.co{'\n'}VITE_SUPABASE_ANON_KEY=your-anon-key
        </pre>
        <p className="text-sm text-vs-mute">
          Get those from your Supabase dashboard → <em>Project Settings → API</em>. Then restart <code className="text-vs-text">npm run dev</code>. Full setup is in the README.
        </p>
      </div>
    </div>
  )
}

export default function App() {
  if (!supabaseConfigured) return <SetupScreen />
  return (
    <AuthProvider>
      <ScrollMemory />
      <Suspense fallback={<div className="p-8 text-vs-mute">Loading…</div>}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/reset-password" element={<ResetPassword />} />
        <Route path="/exam/done" element={<ExamDone />} />
        <Route path="/" element={<Protected><Home /></Protected>} />
        <Route path="/solve/:assignmentId" element={<Protected><SolveRoute /></Protected>} />
        <Route path="/results/:assignmentId" element={<Protected><Results /></Protected>} />
        <Route path="/admin" element={<Protected admin><AdminLayout /></Protected>}>
          <Route index element={<Navigate to="assignments" replace />} />
          <Route path="projects" element={<Projects />} />
          <Route path="projects/:id" element={<ProjectEdit />} />
          <Route path="exams/:id" element={<ExamEdit />} />
          <Route path="assignments" element={<Assignments />} />
          <Route path="submissions" element={<Submissions />} />
          <Route path="submissions/:id" element={<SubmissionRoute />} />
          <Route path="students" element={<Students />} />
          <Route path="exam-security" element={<ExamSecurity />} />
          <Route path="system" element={<System />} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      </Suspense>
      <Toaster />
      <CornerThemeToggle />
      {import.meta.env.VITE_APP_ENV === 'staging' && (
        <div className="fixed z-[90] top-0 left-1/2 -translate-x-1/2 rounded-b bg-warn px-3 py-0.5 text-xs font-bold text-vs-bg pointer-events-none">STAGING: practice data</div>
      )}
    </AuthProvider>
  )
}
