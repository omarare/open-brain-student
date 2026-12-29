// supabase/functions/call-llm/index.ts
// To switch providers, change LLM_PROVIDER in Supabase secrets.
// Add the new provider's API key. No other code changes needed.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const ANTHROPIC_API_KEY = Deno.env.get('ANTHROPIC_API_KEY')!
const LLM_PROVIDER = Deno.env.get('LLM_PROVIDER') ?? 'anthropic'
const LLM_MODEL = Deno.env.get('LLM_MODEL')!
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

// Rough published per-token pricing, in USD per token. 0 if unknown —
// better to under-report than to fail a call over a pricing guess.
const PRICING: Record<string, { in: number; out: number }> = {
  'claude-haiku-4-5': { in: 0.0000008, out: 0.000004 },
}

function estimateCost(model: string, promptTokens: number, completionTokens: number): number {
  const p = PRICING[model]
  if (!p) return 0
  return promptTokens * p.in + completionTokens * p.out
}

async function callAnthropic(prompt: string, systemPrompt: string | undefined, model: string, maxTokens: number) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system: systemPrompt,
      messages: [{ role: 'user', content: prompt }],
    }),
  })
  if (!res.ok) throw new Error(`Anthropic API error: ${await res.text()}`)
  const data = await res.json()
  const text = data.content?.[0]?.text ?? ''
  const promptTokens = data.usage?.input_tokens ?? 0
  const completionTokens = data.usage?.output_tokens ?? 0
  return { text, promptTokens, completionTokens }
}

async function logUsage(opts: {
  userId?: string
  source?: string
  model: string
  promptTokens: number
  completionTokens: number
}) {
  // Fire-and-forget. A failed log must NEVER fail the call that triggered it —
  // the AI already answered, so this is a shrug, not an error.
  try {
    if (!opts.userId) return
    const cost = estimateCost(opts.model, opts.promptTokens, opts.completionTokens)
    await fetch(`${SUPABASE_URL}/rest/v1/llm_usage`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        user_id: opts.userId,
        kind: 'chat',
        model: opts.model,
        source: opts.source ?? null,
        prompt_tokens: opts.promptTokens,
        completion_tokens: opts.completionTokens,
        cost_usd: cost,
      }),
    })
  } catch (_err) {
    // swallow — logging a cost must never break a real save
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const body = await req.json()
    const { prompt, systemPrompt, model, maxTokens, userId, source } = body ?? {}

    if (!prompt) return json({ error: 'prompt is required' }, 400)

    const chosenModel = model ?? LLM_MODEL
    const tokens = maxTokens ?? 1024

    let result: { text: string; promptTokens: number; completionTokens: number }

    if (LLM_PROVIDER === 'anthropic') {
      result = await callAnthropic(prompt, systemPrompt, chosenModel, tokens)
    } else {
      return json({ error: `Unsupported LLM_PROVIDER: ${LLM_PROVIDER}` }, 500)
    }

    // Fire-and-forget usage logging — do NOT await
    logUsage({
      userId,
      source,
      model: chosenModel,
      promptTokens: result.promptTokens,
      completionTokens: result.completionTokens,
    })

    return json({ text: result.text })
  } catch (err) {
    return json({ error: String(err) }, 500)
  }
})