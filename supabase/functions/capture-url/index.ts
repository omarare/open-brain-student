// supabase/functions/capture-url/index.ts
//
// Takes a URL, fetches the page ON THE SERVER (where CORS restrictions don't
// apply to us), strips it down to readable text, and saves it as a thought.
// This replaces the "paste the article text yourself" step from Level 2.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!

const MAX_BYTES = 3_000_000 // ~3MB of HTML, plenty for an article

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

function decodeEntities(text: string): string {
  const map: Record<string, string> = {
    '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'",
    '&nbsp;': ' ', '&rsquo;': '\u2019', '&lsquo;': '\u2018',
    '&rdquo;': '\u201d', '&ldquo;': '\u201c', '&mdash;': '\u2014', '&ndash;': '\u2013',
  }
  return text.replace(/&[a-zA-Z#0-9]+;/g, (m) => map[m] ?? m)
}

function htmlToText(html: string): { title: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i)
  const title = titleMatch ? decodeEntities(titleMatch[1]).trim() : ''

  let body = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|p|div|li|h[1-6])[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')

  body = decodeEntities(body)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim()

  return { title, text: body }
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    // 1. Identify the caller from their own login token. Never trust a user
    //    id sent in the request body — anyone could type any id there.
    const authHeader = req.headers.get('Authorization') ?? ''
    const userCheck = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { Authorization: authHeader, apikey: ANON_KEY },
    })
    if (!userCheck.ok) return json({ error: 'Not signed in' }, 401)
    const user = await userCheck.json()
    if (!user?.id) return json({ error: 'Not signed in' }, 401)

    // 2. Read and validate the URL.
    const { url } = await req.json()
    if (!url || typeof url !== 'string') return json({ error: 'Missing url' }, 400)
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return json({ error: 'Invalid url' }, 400)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return json({ error: 'Only http/https links are supported' }, 400)
    }

    // 3. Fetch the page ourselves — this is the part a browser can't do.
    const pageRes = await fetch(parsed.toString(), {
      redirect: 'follow',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(20000),
    })
    if (!pageRes.ok) return json({ error: `Could not fetch page (status ${pageRes.status})` }, 422)

    const contentType = pageRes.headers.get('content-type') ?? ''
    if (!contentType.includes('html') && !contentType.includes('text')) {
      return json({ error: 'That link is not a web page (not HTML)' }, 415)
    }

    const raw = await pageRes.text()
    if (raw.length > MAX_BYTES) return json({ error: 'Page is too large to capture' }, 413)

    const { title, text } = htmlToText(raw)
    if (text.length < 200) {
      return json({ error: 'Could not extract readable text — try pasting it manually instead' }, 422)
    }

    // 4. Save it. No AI summary yet — that arrives in Level 5. For now we
    //    save a trimmed preview as the thought and the full text as a source.
    const preview = text.slice(0, 4000)
    const hostname = parsed.hostname

    const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/thoughts?on_conflict=dedup_key,user_id`, {
      method: 'POST',
      headers: {
        apikey: SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=representation',
      },
      body: JSON.stringify({
        content: `🔗 URL: ${title || hostname}\n\n${preview}`,
        user_id: user.id,
        metadata: { url: parsed.toString(), hostname, title },
      }),
    })
    if (!insertRes.ok) return json({ error: `Could not save: ${await insertRes.text()}` }, 500)
    const [thought] = await insertRes.json()

    // Non-fatal: the thought is already saved even if this fails.
    try {
      await fetch(`${SUPABASE_URL}/rest/v1/thought_sources`, {
        method: 'POST',
        headers: {
          apikey: SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          thought_id: thought.id,
          user_id: user.id,
          source_text: text.slice(0, 50000),
          source_kind: 'web',
          char_count: text.length,
          truncated: text.length > 50000,
        }),
      })
    } catch (_e) {
      // ignore
    }

    return json({ ok: true, title, hostname, preview: preview.slice(0, 240) })
  } catch (err) {
    const msg = String(err)
    return json({ error: msg.includes('timeout') ? 'Timed out fetching that page' : msg }, 500)
  }
})