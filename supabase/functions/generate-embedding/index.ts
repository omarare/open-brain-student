// supabase/functions/generate-embedding/index.ts
// To switch embedding providers, change the model string below. The vector
// dimension must stay 1536 or you need a new migration.

const OPENROUTER_API_KEY = Deno.env.get('OPENROUTER_API_KEY')!
const EMBEDDING_MODEL = 'openai/text-embedding-3-small'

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

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const body = await req.json()
    const text: string = body?.text
    if (!text) return json({ error: 'text is required' }, 400)

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 15000)

    try {
      const res = await fetch('https://openrouter.ai/api/v1/embeddings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${OPENROUTER_API_KEY}`,
        },
        body: JSON.stringify({
          model: EMBEDDING_MODEL,
          input: text,
        }),
        signal: controller.signal,
      })

      clearTimeout(timeout)

      if (!res.ok) {
        console.error('generate-embedding: OpenRouter error', await res.text())
        return json({ embedding: null })
      }

      const data = await res.json()
      const embedding = data?.data?.[0]?.embedding ?? null
      return json({ embedding })
    } catch (fetchErr) {
      clearTimeout(timeout)
      console.error('generate-embedding: fetch failed', fetchErr)
      return json({ embedding: null })
    }
  } catch (err) {
    console.error('generate-embedding error:', err)
    return json({ embedding: null })
  }
})