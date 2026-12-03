export type AiProtocol = "openai" | "anthropic" | "ollama";
export interface AiProfile { preset: string; protocol: AiProtocol; baseUrl: string; model: string }

export const aiPresets: Record<string, Omit<AiProfile, "preset">> = {
  Ollama: { protocol: "ollama", baseUrl: "http://localhost:11434", model: "qwen3.5:9b" },
  OpenAI: { protocol: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-5-mini" },
  DeepSeek: { protocol: "openai", baseUrl: "https://api.deepseek.com/v1", model: "" },
  Gemini: { protocol: "openai", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", model: "" },
  "Qwen / DashScope": { protocol: "openai", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "" },
  OpenRouter: { protocol: "openai", baseUrl: "https://openrouter.ai/api/v1", model: "" },
  Claude: { protocol: "anthropic", baseUrl: "https://api.anthropic.com/v1", model: "" },
  Custom: { protocol: "openai", baseUrl: "https://api.openai.com/v1", model: "" },
};

export const defaultAiProfile: AiProfile = { preset: "Ollama", ...aiPresets.Ollama };

export function validServiceUrl(value: string) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

export function loadAiProfile(value: Partial<AiProfile> | null | undefined): AiProfile {
  return value && typeof value.preset === "string" && Object.prototype.hasOwnProperty.call(aiPresets, value.preset)
    && ["openai", "anthropic", "ollama"].includes(value.protocol ?? "")
    && typeof value.baseUrl === "string" && validServiceUrl(value.baseUrl) && typeof value.model === "string"
    ? value as AiProfile : defaultAiProfile;
}
