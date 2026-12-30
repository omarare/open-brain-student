// supabase/functions/weekly-digest/index.ts

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const OWNER_USER_ID = Deno.env.get('OWNER_USER_ID')!

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

interface Thought {
  id: string
  content: string
  category: string | null
  created_at: string
}

async function fetchLastWeekThoughts(): Promise<Thought[]> {
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
  const url = `${SUPABASE_URL}/rest/v1/thoughts?user_id=eq.${OWNER_USER_ID}&created_at=gte.${sevenDaysAgo}&category=neq.digest&order=created_at.asc&select=id,content,category,created_at`
  const res = await fetch(url, {
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    },
  })
  if (!res.ok) throw new Error(`Failed to fetch thoughts: ${await res.text()}`)
  return res.json()
}

function groupByCategory(thoughts: Thought[]): Record<string, Thought[]> {
  const groups: Record<string, Thought[]> = {}
  for (const t of thoughts) {
    const cat = t.category ?? 'uncategorized'
    if (!groups[cat]) groups[cat] = []
    groups[cat].push(t)
  }
  return groups
}

function buildPrompt(thoughts: Thought[], grouped: Record<string, Thought[]>): string {
  let text = `Here are the notes someone captured over the last 7 days, grouped by category:\n\n`
  for (const [category, items] of Object.entries(grouped)) {
    text += `--- ${category} (${items.length}) ---\n`
    for (const item of items) {
      text += `- ${item.content}\n`
    }
    text += `\n`
  }
  text += `Write a weekly digest for this person. Organize it around: what they were learning this week, the key themes that came up across these notes, and one open question they seem to be exploring. Write it as warm, readable prose addressed to them directly ("you"), not a bulleted report. Keep it concise — a few short paragraphs.`
  return text
}

async function callLLM(prompt: string): Promise<string> {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/call-llm`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    },
    body: JSON.stringify({
      prompt,
      maxTokens: 600,
      userId: OWNER_USER_ID,
      source: 'weekly-digest',
    }),
  })
  if (!res.ok) throw new Error(`call-llm error: ${await res.text()}`)
  const data = await res.json()
  return data.text as string
}

async function saveDigest(content: string) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/thoughts?on_conflict=dedup_key,user_id`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=representation',
    },
    body: JSON.stringify({
      content: `📊 Weekly Digest\n\n${content}`,
      user_id: OWNER_USER_ID,
      category: 'digest',
      enriched_at: new Date().toISOString(),
    }),
  })
  if (!res.ok) throw new Error(`Failed to save digest: ${await res.text()}`)
  const [row] = await res.json()
  return row
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const thoughts = await fetchLastWeekThoughts()

    if (thoughts.length < 5) {
      console.log(`weekly-digest: only ${thoughts.length} thoughts in the last 7 days, skipping (need at least 5)`)
      return json({ skipped: true, reason: 'not enough content', count: thoughts.length })
    }

    const grouped = groupByCategory(thoughts)
    const prompt = buildPrompt(thoughts, grouped)
    const digestText = await callLLM(prompt)
    const saved = await saveDigest(digestText)

    // Optional: if you want email delivery too, this is where you'd call
    // an email API (e.g. Resend.com's free tier) with `digestText`.

    return json({ ok: true, digestId: saved.id, thoughtCount: thoughts.length })
  } catch (err) {
    console.error('weekly-digest error:', err)
    return json({ error: String(err) }, 500)
  }
})