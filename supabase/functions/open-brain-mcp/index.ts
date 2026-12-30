// supabase/functions/open-brain-mcp/index.ts
//
// An MCP (Model Context Protocol) server for your Open Brain. Any
// MCP-compatible AI — Claude Desktop today, others later — connects here
// and can search, list, or add thoughts in your database.
//
// The AI never talks to your database directly. It talks to this function
// using JSON-RPC 2.0 (the message format MCP uses), and this function is
// the only thing that holds your real database credentials.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const MCP_ACCESS_KEY = Deno.env.get('MCP_ACCESS_KEY')!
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

// The tools this server offers, described in the format MCP expects.
const TOOLS = [
  {
    name: 'search_thoughts',
    description:
      "Search the user's captured thoughts (notes, YouTube transcripts, PDFs, voice memos, web articles) for a keyword or phrase.",
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Word or phrase to search for' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_recent',
    description: "List the user's most recently captured thoughts.",
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'How many to return (default 10)' },
      },
    },
  },
  {
    name: 'add_thought',
    description: "Save a new thought to the user's brain.",
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'The text to save' },
      },
      required: ['content'],
    },
  },

  {
    name: 'get_related_thoughts',
    description: "Find thoughts linked by meaning to a given thought (the thought graph). Use the 'id' field from a thought returned by search_thoughts, list_recent, or add_thought.",
    inputSchema: {
      type: 'object',
      properties: {
        thought_id: { type: 'string', description: 'The id of the thought to find links for' },
      },
      required: ['thought_id'],
    },
  },]

function rpcResult(id: unknown, result: unknown) {
  return { jsonrpc: '2.0', id, result }
}
function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

// MCP tool results are returned as "content" blocks — this is the standard
// shape a tool's output takes.
function textResult(text: string) {
  return { content: [{ type: 'text', text }] }
}

async function searchThoughts(query: string) {
  // Turn the search text into an embedding, the same way we do for new thoughts
  const embResponse = await fetch(`${SUPABASE_URL}/functions/v1/generate-embedding`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
    },
    body: JSON.stringify({ text: query }),
  })
  const { embedding } = await embResponse.json()

  if (!embedding) {
    throw new Error('Could not generate an embedding for the search query')
  }

  // Ask the database for the closest thoughts by meaning, not by exact words
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/search_thoughts`, {
    method: 'POST',
    headers: {
      apikey: SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query_embedding: embedding,
      match_user_id: OWNER_USER_ID,
      match_threshold: 0.3,
      match_count: 10,
    }),
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

async function listRecent(limit: number) {
  const url = `${SUPABASE_URL}/rest/v1/thoughts?user_id=eq.${OWNER_USER_ID}&order=created_at.desc&limit=${limit}&select=id,content,created_at`
  const res = await fetch(url, {
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
  })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}

async function addThought(content: string) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/thoughts?on_conflict=dedup_key,user_id`, {
    method: 'POST',
    headers: {
      apikey: SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=representation',
    },
    body: JSON.stringify({ content, user_id: OWNER_USER_ID }),
  })
  if (!res.ok) throw new Error(await res.text())
  const [row] = await res.json()
  return row
}

async function getRelatedThoughts(thoughtId: string) {
  const url = `${SUPABASE_URL}/rest/v1/thought_links?or=(thought_id_a.eq.${thoughtId},thought_id_b.eq.${thoughtId})&user_id=eq.${OWNER_USER_ID}&order=similarity.desc&select=thought_id_a,thought_id_b,similarity`
  const res = await fetch(url, {
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
  })
  if (!res.ok) throw new Error(await res.text())
  const links = await res.json()

  if (links.length === 0) return []

  // Each link row stores two thought IDs - figure out which one is "the other thought"
  const otherIds = links.map((l: any) => (l.thought_id_a === thoughtId ? l.thought_id_b : l.thought_id_a))
  const idsParam = otherIds.map((id: string) => `"${id}"`).join(',')

  const thoughtsRes = await fetch(`${SUPABASE_URL}/rest/v1/thoughts?id=in.(${idsParam})&select=id,content`, {
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
  })
  const thoughts = await thoughtsRes.json()

  return links.map((l: any) => {
    const otherId = l.thought_id_a === thoughtId ? l.thought_id_b : l.thought_id_a
    const match = thoughts.find((t: any) => t.id === otherId)
    return { id: otherId, content: match?.content ?? null, similarity: l.similarity }
  })
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  // Check the access key before doing anything else — this is what stands
  // in for Supabase's normal login check, which we switched off for this
  // function (see --no-verify-jwt below).
  const authHeader = req.headers.get('Authorization') ?? ''
  const providedKey = authHeader.replace(/^Bearer\s+/i, '')
  if (!MCP_ACCESS_KEY || providedKey !== MCP_ACCESS_KEY) {
    return json(rpcError(null, -32001, 'Unauthorized'), 401)
  }

  let body: any
  try {
    body = await req.json()
  } catch {
    return json(rpcError(null, -32700, 'Parse error'), 400)
  }

  const { id, method, params } = body ?? {}

  try {
    if (method === 'initialize') {
      return json(
        rpcResult(id, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'open-brain-mcp', version: '1.0.0' },
        })
      )
    }

    if (method === 'tools/list') {
      return json(rpcResult(id, { tools: TOOLS }))
    }

    if (method === 'tools/call') {
      const toolName = params?.name
      const args = params?.arguments ?? {}

      if (toolName === 'search_thoughts') {
        const rows = await searchThoughts(args.query ?? '')
        return json(rpcResult(id, textResult(JSON.stringify(rows, null, 2))))
      }
      if (toolName === 'list_recent') {
        const rows = await listRecent(args.limit ?? 10)
        return json(rpcResult(id, textResult(JSON.stringify(rows, null, 2))))
      }
      if (toolName === 'add_thought') {
        const row = await addThought(args.content ?? '')
        return json(rpcResult(id, textResult(JSON.stringify(row, null, 2))))
      }      if (toolName === 'get_related_thoughts') {
        const rows = await getRelatedThoughts(args.thought_id ?? '')
        return json(rpcResult(id, textResult(JSON.stringify(rows, null, 2))))
      }
      return json(rpcError(id, -32601, `Unknown tool: ${toolName}`))
    }

    // Any other MCP method (like notifications) we don't need to act on —
    // respond politely rather than error out.
    return json(rpcResult(id, {}))
  } catch (err) {
    return json(rpcError(id, -32000, String(err)))
  }
})