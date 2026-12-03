const DEFAULT_CONTEXT_TOKENS = 8192;

function contextTokensFromEnvironment(env = process.env) {
  const value = Number.parseInt(String(env.FELTUS_AI_CONTEXT_TOKENS || ""), 10);
  return Number.isFinite(value) && value >= 1024 ? value : DEFAULT_CONTEXT_TOKENS;
}

// Finish reason across providers: Ollama `done_reason`, OpenAI-compatible `finish_reason`.
function finishReason(result) {
  const reason = result?.done_reason ?? result?.finish_reason ?? result?.raw?.choices?.[0]?.finish_reason ?? (result?.done === true ? "stop" : null);
  return reason ? String(reason) : null;
}

export function createFeltusCodeAIGateway(ai, { env = process.env } = {}) {
  if (!ai || typeof ai.generate !== "function") {
    throw new Error("Configured FELTUS AI provider is unavailable.");
  }
  const capabilityCache = new Map();

  function flatten(messages = []) {
    const systemPrompt = messages
      .filter(item => item?.role === "system")
      .map(item => String(item.content || ""))
      .join("\n\n");
    const prompt = messages
      .filter(item => item?.role !== "system")
      .map(item => `${String(item?.role || "user").toUpperCase()}:\n${String(item?.content || "")}`)
      .join("\n\n");
    return { systemPrompt, prompt };
  }

  const nativeToolCalls = result => {
    const calls = result?.tool_calls || result?.message?.tool_calls;
    return Array.isArray(calls) && calls.length ? { tool_calls: calls } : {};
  };

  const normalizedResult = (result, model) => {
    const finish = finishReason(result);
    return {
      content: String(result.response ?? result.message?.content ?? ""),
      // Providers that return native tool calls (e.g. Ollama /api/chat) pass them through
      // to the agent loop, which prefers them over text extraction.
      ...nativeToolCalls(result),
      model: result.model || model || ai.model,
      finish_reason: finish,
      // "length" means generation stopped at num_predict/max_tokens: the text is incomplete.
      truncated: finish === "length",
      usage: {
        input_tokens: Number(result.prompt_eval_count || result.raw?.usage?.prompt_tokens || 0),
        output_tokens: Number(result.eval_count || result.raw?.usage?.completion_tokens || 0)
      }
    };
  };

  const outputTokens = maxTokens => Math.min(Math.max(Number(maxTokens) || 2500, 32), 8192);

  return {
    // Provider capability detection. The effective context is the configured num_ctx capped by
    // the model's own context length when the provider reports it (Ollama /api/show).
    async capabilities({ model } = {}) {
      const selected = model || ai.model;
      if (capabilityCache.has(selected)) return capabilityCache.get(selected);
      const configured = contextTokensFromEnvironment(env);
      let modelContext = null;
      if (ai.provider === "ollama" && typeof ai.request === "function") {
        try {
          const info = await ai.request("/api/show", { method: "POST", body: { model: selected }, signal: AbortSignal.timeout(5000) });
          const entry = Object.entries(info?.model_info || {}).find(([key]) => key.endsWith(".context_length"));
          modelContext = Number(entry?.[1]) || null;
        } catch {}
      }
      const value = Object.freeze({
        provider: ai.provider || "unknown",
        model: selected,
        contextTokens: modelContext ? Math.min(configured, modelContext) : configured,
        modelContextTokens: modelContext,
        maxOutputTokens: 8192,
        jsonMode: true,
        nativeToolCalls: false,
        streaming: typeof ai.generateStream === "function"
      });
      capabilityCache.set(selected, value);
      return value;
    },

    async complete({ messages = [], model, temperature = 0.1, maxTokens = 2500, responseFormat = null, signal } = {}) {
      const { systemPrompt, prompt } = flatten(messages);
      const result = await ai.generate(prompt, {
        model: model || ai.model,
        temperature,
        numPredict: outputTokens(maxTokens),
        systemPrompt,
        format: responseFormat === "json" ? "json" : responseFormat || undefined,
        signal
      });
      return normalizedResult(result, model);
    },

    async *completeStream({ messages = [], model, temperature = 0.1, maxTokens = 2500, signal } = {}) {
      const { systemPrompt, prompt } = flatten(messages);
      const selectedModel = model || ai.model;
      const options = {
        model: selectedModel,
        temperature,
        numPredict: outputTokens(maxTokens),
        systemPrompt,
        signal
      };
      if (typeof ai.generateStream !== "function") {
        const result = normalizedResult(await ai.generate(prompt, options), selectedModel);
        yield { delta: result.content, done: false, model: result.model };
        yield { delta: "", done: true, model: result.model, usage: result.usage, finish_reason: result.finish_reason, truncated: result.truncated };
        return;
      }

      let completed = false;
      for await (const event of ai.generateStream(prompt, options)) {
        const delta = String(event?.response || "");
        if (delta) yield { delta, done: false, model: event.model || selectedModel };
        if (event?.done === true) {
          completed = true;
          const finish = finishReason(event);
          yield {
            delta: "",
            done: true,
            model: event.model || selectedModel,
            finish_reason: finish,
            truncated: finish === "length",
            usage: {
              input_tokens: Number(event.prompt_eval_count || event.usage?.prompt_tokens || 0),
              output_tokens: Number(event.eval_count || event.usage?.completion_tokens || 0)
            }
          };
        }
      }
      // A stream that ends without its terminal event was interrupted (connection drop,
      // provider restart). Surface it instead of reporting a silent, empty completion.
      if (!completed) {
        throw Object.assign(new Error("The AI provider stream ended before the response completed."), { code: "PROVIDER_STREAM_INTERRUPTED", status: 502 });
      }
    }
  };
}
