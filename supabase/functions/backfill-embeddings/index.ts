// supabase/functions/backfill-embeddings/index.ts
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
  content: string
}

async function fetchMissingEmbeddings(limit: number, offset: number): Promise<ThoughtRow[]> {
  const url = `${SUPABASE_URL}/rest/v1/thoughts?embedding=is.null&order=created_at.asc&limit=${limit}&offset=${offset}&select=id,content`
  const res = await fetch(url, {
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    },
  })
  if (!res.ok) throw new Error(`Failed to fetch thoughts: ${await res.text()}`)
  return res.json()
}

async function countMissingEmbeddings(): Promise<number> {
  const url = `${SUPABASE_URL}/rest/v1/thoughts?embedding=is.null&select=id`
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

async function generateEmbedding(text: string): Promise<number[] | null> {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/generate-embedding`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    },
    body: JSON.stringify({ text }),
  })
  if (!res.ok) return null
  const data = await res.json()
  return data?.embedding ?? null
}

async function saveEmbedding(id: string, embedding: number[]) {
  await fetch(`${SUPABASE_URL}/rest/v1/thoughts?id=eq.${id}`, {
    method: 'PATCH',
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    },
    body: JSON.stringify({ embedding }),
  })
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  try {
    const body = await req.json().catch(() => ({}))
    const batchSize: number = body?.batch_size ?? 5
    const offset: number = body?.offset ?? 0

    const thoughts = await fetchMissingEmbeddings(batchSize, offset)

    let embedded = 0
    let failed = 0

    for (const t of thoughts) {
      const embedding = await generateEmbedding(t.content)
      if (embedding) {
        await saveEmbedding(t.id, embedding)
        embedded++
      } else {
        failed++
      }
    }

    const remaining = await countMissingEmbeddings()

    return json({
      processed: thoughts.length,
      embedded,
      failed,
      offset_next: offset + thoughts.length,
      remaining: remaining < 0 ? (thoughts.length === batchSize ? 1 : 0) : remaining,
    })
  } catch (err) {
    return json({ error: String(err) }, 500)
  }
})