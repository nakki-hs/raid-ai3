const MAX_MESSAGES = 24;
const MAX_CHARS_PER_MESSAGE = 8000;

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function normalizeMessages(rawMessages) {
  const mapped = rawMessages
    .slice(-MAX_MESSAGES)
    .map((m) => ({
      role: m && (m.role === "assistant" || m.role === "model") ? "assistant" : "user",
      content: String(m?.content ?? "").trim().slice(0, MAX_CHARS_PER_MESSAGE),
    }))
    .filter((m) => m.content.length > 0);

  const merged = [];
  for (const msg of mapped) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === msg.role) {
      prev.content = `${prev.content}\n\n${msg.content}`.slice(0, MAX_CHARS_PER_MESSAGE);
    } else {
      merged.push({ ...msg });
    }
  }

  // Gemini API rejects requests where the final turn has role "model"
  while (merged.length > 0 && merged[merged.length - 1].role === "assistant") {
    merged.pop();
  }

  return merged;
}

async function handleCommand(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON request body." }, { status: 400 });
  }

  if (!body || typeof body !== "object") {
    return Response.json({ error: "Request body must be a JSON object." }, { status: 400 });
  }

  const rawMessages = Array.isArray(body.messages) && body.messages.length > 0
    ? body.messages
    : [{ role: "user", content: body.message ?? "" }];

  const messages = normalizeMessages(rawMessages);
  if (messages.length === 0) {
    return Response.json({ error: "No valid user message found in request." }, { status: 400 });
  }

  const systemPrompt = String(env.SYSTEM_PROMPT || "You are RAID, a sharp, direct AI assistant.");
  const errors = [];
  let hasProvider = false;

  // 1. Primary: Groq
  if (env.GROQ_API_KEY) {
    hasProvider = true;
    const groqModel = env.GROQ_MODEL || "openai/gpt-oss-120b";
    try {
      const res = await fetchWithTimeout("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${env.GROQ_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: groqModel,
          messages: [{ role: "system", content: systemPrompt }, ...messages],
        }),
      });
      const data = await res.json().catch(() => ({}));
      const reply = data?.choices?.[0]?.message?.content;
      if (res.ok && typeof reply === "string" && reply.trim()) {
        return Response.json({ reply: reply.trim(), provider: "groq" });
      }
      errors.push(`Groq (${res.status}): ${data?.error?.message || "no reply"}`);
    } catch (err) {
      errors.push(`Groq error: ${err?.name === "AbortError" ? "request timed out" : err.message}`);
    }
  }

  // 2. Fallback 1: Google Gemini
  if (env.GEMINI_API_KEY) {
    hasProvider = true;
    const geminiModel = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
    try {
      const contents = messages.map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
      }));

      const res = await fetchWithTimeout(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents,
          }),
        }
      );
      const data = await res.json().catch(() => ({}));
      const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (res.ok && typeof reply === "string" && reply.trim()) {
        return Response.json({ reply: reply.trim(), provider: "gemini" });
      }
      errors.push(`Gemini (${res.status}): ${data?.error?.message || "no reply"}`);
    } catch (err) {
      errors.push(`Gemini error: ${err?.name === "AbortError" ? "request timed out" : err.message}`);
    }
  }

  // 3. Fallback 2: OpenRouter
  if (env.OPENROUTER_API_KEY) {
    hasProvider = true;
    const openRouterModel = env.OPENROUTER_MODEL || "openrouter/free";
    try {
      const res = await fetchWithTimeout("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${env.OPENROUTER_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: openRouterModel,
          messages: [{ role: "system", content: systemPrompt }, ...messages],
        }),
      });
      const data = await res.json().catch(() => ({}));
      const reply = data?.choices?.[0]?.message?.content;
      if (res.ok && typeof reply === "string" && reply.trim()) {
        return Response.json({ reply: reply.trim(), provider: "openrouter" });
      }
      errors.push(`OpenRouter (${res.status}): ${data?.error?.message || "no reply"}`);
    } catch (err) {
      errors.push(`OpenRouter error: ${err?.name === "AbortError" ? "request timed out" : err.message}`);
    }
  }

  if (!hasProvider) {
    return Response.json(
      { error: "No AI provider key found in Worker environment variables." },
      { status: 502 }
    );
  }

  return Response.json(
    { error: errors.join(" | ") || "All configured providers failed." },
    { status: 502 }
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/command") {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: { "Allow": "POST, OPTIONS" },
        });
      }
      if (request.method === "POST") {
        return handleCommand(request, env);
      }
      return Response.json({ error: "Method not allowed." }, { status: 405 });
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Not found", { status: 404 });
  },
};
