// supabase/functions/backfill-links/index.ts
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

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

interface ThoughtRow {
  id: string
  user_id: string
}

async function fetchThoughtsBatch(limit: number, offset: number): Promise<ThoughtRow[]> {
  const url = `${SUPABASE_URL}/rest/v1/thoughts?embedding=not.is.null&order=created_at.asc&limit=${limit}&offset=${offset}&select=id,user_id`
  const res = await fetch(url, {
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    },
  })
  if (!res.ok) throw new Error(`Failed to fetch thoughts: ${await res.text()}`)
  return res.json()
}

async function countThoughtsWithEmbeddings(): Promise<number> {
  const url = `${SUPABASE_URL}/rest/v1/thoughts?embedding=not.is.null&select=id`
  const res = await fetch(url, {
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      Prefer: 'count=exact',
    },
  })
  const range = res.headers.get('content-range')
  if (range && range.includes('/')) {
    const total = range.split('/')[1]
    return total === '*' ? -1 : parseInt(total, 10)
  }
  return -1
}

async function findLinks(thoughtId: string, userId: string) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/find_links_for_thought`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ p_thought_id: thoughtId, p_user_id: userId }),
  })
  if (!res.ok) return []
  return res.json()
}

async function saveLink(userId: string, a: string, b: string, similarity: number) {
  await fetch(`${SUPABASE_URL}/rest/v1/thought_links?on_conflict=user_id,thought_id_a,thought_id_b`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify({ user_id: userId, thought_id_a: a, thought_id_b: b, similarity }),
  })
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  try {
    const body = await req.json().catch(() => ({}))
    const batchSize: number = body?.batch_size ?? 3
    const offset: number = body?.offset ?? 0

    const thoughts = await fetchThoughtsBatch(batchSize, offset)

    let linksCreated = 0
    for (const t of thoughts) {
      const matches = await findLinks(t.id, t.user_id)
      for (const match of matches) {
        const a = t.id < match.linked_id ? t.id : match.linked_id
        const b = t.id < match.linked_id ? match.linked_id : t.id
        await saveLink(t.user_id, a, b, match.similarity)
        linksCreated++
      }
    }

    const total = await countThoughtsWithEmbeddings()
    const offsetNext = offset + thoughts.length

    return json({
      processed: thoughts.length,
      links_created: linksCreated,
      offset_next: offsetNext,
      remaining: total < 0 ? (thoughts.length === batchSize ? 1 : 0) : Math.max(total - offsetNext, 0),
    })
  } catch (err) {
    return json({ error: String(err) }, 500)
  }
})