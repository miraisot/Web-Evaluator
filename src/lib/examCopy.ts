import { supabase } from './supabase'
import type { Project, ProjectAsset } from './types'

// Copies a question into another place of an exam, with everything students
// and graders need: the text, starter code, quiz with its answer key, and its
// files. The files are copied too, not shared: removing one from the original
// must not break the copy.

/** Throws with the reason. A half-made copy is removed again. */
export async function copyQuestion(id: string, place: { exam_id: string; exam_set: string; question_no: number }): Promise<void> {
  const need = <T,>({ data, error }: { data: T; error: { message: string } | null }): T => { if (error) throw new Error(error.message); return data }
  const [from, key, assets] = await Promise.all([
    supabase.from('projects').select('*').eq('id', id).single().then(need) as Promise<Project>,
    supabase.from('quiz_answer_keys').select('answers').eq('project_id', id).maybeSingle().then(need) as Promise<{ answers: unknown } | null>,
    supabase.from('project_assets').select('*').eq('project_id', id).then(need) as Promise<ProjectAsset[]>,
  ])
  const made = need(await supabase.from('projects').insert({
    title: from.title, description: from.description, project_type: from.project_type, category: from.category,
    starter_files: from.starter_files, reference_md: from.reference_md ?? null, quiz: from.quiz ?? null, ...place,
  }).select('id').single()) as { id: string }
  const store = supabase.storage.from('project-assets')
  const copied: string[] = []
  const copyFile = async (path: string) => {
    const to = `${made.id}/${path.slice(path.indexOf('/') + 1)}`
    need(await store.copy(path, to))
    copied.push(to)
    return { path: to, url: store.getPublicUrl(to).data.publicUrl }
  }
  try {
    if (key) need(await supabase.from('quiz_answer_keys').insert({ project_id: made.id, answers: key.answers }))
    for (const a of assets) {
      const file = await copyFile(a.storage_path)
      need(await supabase.from('project_assets').insert({
        project_id: made.id, name: a.name, storage_path: file.path, public_url: file.url, content_type: a.content_type, size_bytes: a.size_bytes,
      }))
    }
    if (from.expected_output_path) {
      const file = await copyFile(from.expected_output_path)
      need(await supabase.from('projects').update({ expected_output_path: file.path, expected_output_url: file.url }).eq('id', made.id))
    } else if (from.expected_output_url) {
      need(await supabase.from('projects').update({ expected_output_url: from.expected_output_url }).eq('id', made.id))
    }
  } catch (e) {
    await supabase.from('projects').delete().eq('id', made.id)
    if (copied.length) await store.remove(copied)
    throw e
  }
}
