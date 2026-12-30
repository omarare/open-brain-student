// supabase/functions/enrich-thought/index.ts

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

function ok(payload: unknown = { ok: true }) {
  // Webhook functions should always return 200 — Supabase doesn't retry nicely
  // on failure, and we don't want a flaky AI call to make Supabase think the
  // whole webhook system is broken.
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

const SYSTEM_PROMPT = `You tag and summarize short personal notes. Given a note's content, respond with ONLY valid JSON, no markdown fences, no extra text, in exactly this shape:
{"tags": ["tag1", "tag2", "tag3"], "category": "idea|learning|question|reference|plan|reflection", "summary": "one sentence, max ~20 words"}
tags: 3-5 short lowercase single-or-two-word tags.
category: must be exactly one of the six listed values, the single best fit.
summary: one concise sentence capturing the core of the note.`

async function callLLM(prompt: string, userId: string) {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/call-llm`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    },
    body: JSON.stringify({
      prompt,
      systemPrompt: SYSTEM_PROMPT,
      maxTokens: 300,
      userId,
      source: 'enrich-thought',
    }),
  })
  if (!res.ok) throw new Error(`call-llm error: ${await res.text()}`)
  const data = await res.json()
  return data.text as string
}

function parseEnrichment(raw: string): { tags: string[]; category: string; summary: string } | null {
  try {
    // Strip accidental markdown fences, just in case
    const cleaned = raw.trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/i, '')
    const parsed = JSON.parse(cleaned)
    if (!Array.isArray(parsed.tags) || typeof parsed.category !== 'string' || typeof parsed.summary !== 'string') {
      return null
    }
    return { tags: parsed.tags, category: parsed.category, summary: parsed.summary }
  } catch {
    return null
  }
}

async function updateThought(id: string, enrichment: { tags: string[]; category: string; summary: string }) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/thoughts?id=eq.${id}`, {
    method: 'PATCH',
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    },
    body: JSON.stringify({
      tags: enrichment.tags,
      category: enrichment.category,
      summary: enrichment.summary,
      enriched_at: new Date().toISOString(),
    }),
  })
  if (!res.ok) throw new Error(`Failed to update thought: ${await res.text()}`)
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const body = await req.json()
    const record = body?.record

    if (!record?.id || !record?.content) {
      return ok({ skipped: true, reason: 'no record/content in payload' })
    }

    const content: string = record.content
    const userId: string = record.user_id

    if (content.trim().length < 20) {
      return ok({ skipped: true, reason: 'content too short' })
    }

    const raw = await callLLM(
      `Here is the note to tag and summarize:\n\n${content}`,
      userId
    )

    const enrichment = parseEnrichment(raw)
    if (!enrichment) {
      return ok({ skipped: true, reason: 'could not parse LLM response' })
    }

    await updateThought(record.id, enrichment)
          // Generate embedding
      // NOTE the Authorization header — it is not optional. One edge function
      // calling another must prove who it is, or Supabase rejects the call
      // with a 401 before generate-embedding runs. The symptom is that
      // embeddings silently never appear and the generate-embedding logs are
      // empty, because it never ran.
      const embResponse = await fetch(
        `${SUPABASE_URL}/functions/v1/generate-embedding`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          },
          body: JSON.stringify({ text: content }),
        }
      )
      const { embedding } = await embResponse.json()

      // Save embedding if we got one
      if (embedding) {
        await fetch(`${SUPABASE_URL}/rest/v1/thoughts?id=eq.${record.id}`, {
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

    // Find and link similar past thoughts, so your brain builds its own web of connections
    const linksRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/find_links_for_thought`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        p_thought_id: record.id,
        p_user_id: userId,
      }),
    })

    if (linksRes.ok) {
      const matches = await linksRes.json()
      for (const match of matches) {
        // Always store the pair with the smaller ID first, so we never
        // accidentally save the same link twice in reverse order
        const a = record.id < match.linked_id ? record.id : match.linked_id
        const b = record.id < match.linked_id ? match.linked_id : record.id

        await fetch(`${SUPABASE_URL}/rest/v1/thought_links?on_conflict=user_id,thought_id_a,thought_id_b`, {
          method: 'POST',
          headers: {
            apikey: SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
            'Content-Type': 'application/json',
            Prefer: 'resolution=merge-duplicates,return=minimal',
          },
          body: JSON.stringify({
            user_id: userId,
            thought_id_a: a,
            thought_id_b: b,
            similarity: match.similarity,
          }),
        })
      }
    }

    return ok({ enriched: true, id: record.id })
  } catch (err) {
    // Never fail the webhook — just log and move on
    console.error('enrich-thought error:', err)
    return ok({ error: String(err) })
  }
})