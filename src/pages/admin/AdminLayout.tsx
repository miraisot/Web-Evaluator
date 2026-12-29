import { Suspense, useState } from 'react'
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom'
import { useAuth } from '../../lib/auth'
import BrandLogo from '../../components/BrandLogo'
import ErrorBoundary from '../../components/ErrorBoundary'
import GradingBar from '../../components/GradingBar'
import SkipLink from '../../components/SkipLink'
import { SkeletonList } from '../../components/ListStates'
import ThemeToggle from '../../components/ThemeToggle'

const tab = ({ isActive }: { isActive: boolean }) =>
  `px-3 xl:px-2.5 py-1.5 rounded text-sm whitespace-nowrap ${isActive ? 'bg-vs-panel text-vs-text' : 'text-vs-mute hover:text-vs-text'}`

const LATER_KEY = 'web-eval:two-factor-later'

export default function AdminLayout() {
  const { profile, signOut, hasTwoFactor } = useAuth()
  const [hidden, setHidden] = useState(() => {
    try { return Number(localStorage.getItem(LATER_KEY)) > Date.now() } catch { return false }
  })
  function later() {
    setHidden(true)
    try { localStorage.setItem(LATER_KEY, String(Date.now() + 30 * 86_400_000)) } catch { /* storage off */ }
  }
  const { pathname } = useLocation()
  return (
    <div className="min-h-screen">
      <SkipLink />
      <header className="brand-header px-4 py-3 flex flex-wrap items-center justify-between gap-x-2 sm:gap-x-6 gap-y-2">
        {/* Narrower than xl the pages get a line of their own, so the switch and
            Sign out always stay at the top right. */}
        <div className="contents xl:flex xl:items-center xl:gap-5">
          <BrandLogo label="Mirai Evaluation · Admin" />
          <nav className="order-last xl:order-none w-full xl:w-auto flex items-center gap-1 overflow-x-auto">
            <NavLink to="/admin/projects" className={({ isActive }) => tab({ isActive: isActive || pathname.startsWith('/admin/exams/') })}>Projects</NavLink>
            <NavLink to="/admin/assignments" className={tab}>Assigned tests</NavLink>
            <NavLink to="/admin/submissions" className={tab}>Submissions</NavLink>
            <NavLink to="/admin/students" className={tab}>Students</NavLink>
            <NavLink to="/admin/exam-security" className={tab}>Exam security</NavLink>
            <NavLink to="/admin/system" className={tab}>System</NavLink>
          </nav>
        </div>
        <div className="ml-auto flex items-center gap-2 sm:gap-3 text-sm">
          <span className="hidden 2xl:inline max-w-[14rem] truncate text-vs-mute" title={profile?.email}>{profile?.email}</span>
          <ThemeToggle />
          <button className="btn-ghost" onClick={signOut}>Sign out</button>
        </div>
      </header>
      <main id="main" tabIndex={-1} className="max-w-6xl mx-auto p-4 sm:p-6">
        {!hasTwoFactor && !hidden && pathname !== '/admin/system' && (
          <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 rounded border border-warn/40 bg-warn/5 px-3 py-2 text-sm">
            <span className="flex-1 min-w-[14rem]">A stolen password would open every exam and grade. Add a login code from your phone.</span>
            <Link className="btn" to="/admin/system">Set up</Link>
            <button className="btn-ghost" onClick={later}>Later</button>
          </div>
        )}
        <GradingBar />
        {/* The header stays while a page's code loads; each page fades in. */}
        <Suspense fallback={<SkeletonList rows={5} />}>
          <div key={pathname} className="fade-in"><ErrorBoundary part="This page"><Outlet /></ErrorBoundary></div>
        </Suspense>
      </main>
    </div>
  )
}
