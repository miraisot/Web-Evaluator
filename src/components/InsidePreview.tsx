/**
 * Shown instead of the app when it is opened inside the preview: a link, form
 * or script in a student's page that leaves the page (`<a href="script.js">`)
 * gets this site as the answer. Without this the whole app started a second
 * time inside the preview, logged in as the student.
 */
export default function InsidePreview() {
  return (
    <div className="min-h-screen bg-white text-black p-6 space-y-3 text-sm" role="alert">
      <h1 className="text-lg font-semibold">Your page tried to open another page</h1>
      <p>A link, form or script in your code leads away from this page. The preview can only show index.html.</p>
      <p>Your code is safe. For a form, call event.preventDefault() in its submit handler.</p>
      {/* Preview.tsx answers by showing the student's page again. */}
      <button className="btn" onClick={() => window.parent.postMessage({ __previewReload: true }, '*')}>Show my page again</button>
    </div>
  )
}
