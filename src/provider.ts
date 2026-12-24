import type { ApiKeyCredential, Model, Provider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { LlamaSwapServer, normalizeServerUrl, type ListedModel } from "./server.ts";

export const PROVIDER_ID = "llama-swap";

const DEFAULT_URL = "http://localhost:8080";
const DEFAULT_CONTEXT_WINDOW = 128_000;
const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

type ChatModel = Model<"openai-completions">;

function serverUrl(credential: ApiKeyCredential | undefined, envUrl: string | undefined): string | undefined {
  const url = credential?.env?.LLAMA_SWAP_BASE_URL || envUrl;
  return url ? normalizeServerUrl(url) : undefined;
}

function isChatModel(model: ListedModel): boolean {
  const { input_modalities: input, output_modalities: output } = model.architecture ?? {};
  if (model.capabilities?.embeddings || model.capabilities?.reranker) return false;
  return (input?.includes("text") ?? true) && (output?.includes("text") ?? true);
}

function thinking(model: ListedModel): Pick<ChatModel, "reasoning" | "thinkingLevelMap"> {
  const { upstream, reasoning } = model.meta?.llamaswap ?? {};
  if (!reasoning?.supported) return { reasoning: false };
  const efforts = reasoning.efforts?.length ? reasoning.efforts : ["low", "medium", "high"];
  const map: NonNullable<ChatModel["thinkingLevelMap"]> = {};
  for (const level of LEVELS) map[level] = efforts.includes(level) ? level : null;
  // llama-server turns thinking off for "none" even when the template does not list it.
  if (efforts.includes("none") || upstream === "llama-server") map.off = "none";
  return { reasoning: true, thinkingLevelMap: map };
}

export function toPiModel(model: ListedModel, url: string): ChatModel {
  const contextWindow = model.context_length || DEFAULT_CONTEXT_WINDOW;
  return {
    id: model.id,
    name: model.name || model.id,
    api: "openai-completions",
    provider: PROVIDER_ID,
    baseUrl: `${url}/v1`,
    ...thinking(model),
    input: model.architecture?.input_modalities?.includes("image") ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: contextWindow,
    compat: {
      supportsStore: false,
      supportsStrictMode: false,
      supportsReasoningEffort: true,
      maxTokensField: "max_tokens",
    },
  };
}

export function createProvider(): Provider<"openai-completions"> {
  let models: ChatModel[] = [];

  return {
    id: PROVIDER_ID,
    name: "llama-swap",
    baseUrl: `${DEFAULT_URL}/v1`,
    auth: {
      apiKey: {
        name: "llama-swap server",
        login: async (interaction) => {
          const fallback = process.env.LLAMA_SWAP_BASE_URL || DEFAULT_URL;
          const entered = await interaction.prompt({
            type: "text",
            message: "llama-swap server URL",
            placeholder: fallback,
          });
          const url = normalizeServerUrl(entered.trim() || fallback);
          const key = (await interaction.prompt({ type: "secret", message: "API key (optional)" })).trim() || undefined;
          await new LlamaSwapServer(url, key).listModels(interaction.signal);
          return { type: "api_key", key, env: { LLAMA_SWAP_BASE_URL: url } };
        },
        check: async ({ ctx, credential }) => {
          if (!serverUrl(credential, await ctx.env("LLAMA_SWAP_BASE_URL"))) return undefined;
          return { type: "api_key", source: credential ? "stored credential" : "LLAMA_SWAP_BASE_URL" };
        },
        resolve: async ({ ctx, credential }) => {
          const url = serverUrl(credential, await ctx.env("LLAMA_SWAP_BASE_URL"));
          if (!url) return undefined;
          // The OpenAI client needs a key, even for a server that does not check it.
          const apiKey = credential?.key ?? (await ctx.env("LLAMA_SWAP_API_KEY")) ?? "none";
          return {
            auth: { apiKey, baseUrl: `${url}/v1` },
            env: { LLAMA_SWAP_BASE_URL: url },
            source: credential ? "stored credential" : "LLAMA_SWAP_BASE_URL",
          };
        },
      },
    },
    getModels: () => models,
    refreshModels: async (context) => {
      if (context.stored) {
        const stored = context.stored.models as ChatModel[];
        await context.publish({ update: () => void (models = stored) });
      }
      if (!context.allowNetwork || context.signal.aborted) return;

      const credential = context.credential?.type === "api_key" ? context.credential : undefined;
      const url = serverUrl(credential, process.env.LLAMA_SWAP_BASE_URL);
      if (!url) return;
      const server = new LlamaSwapServer(url, credential?.key ?? process.env.LLAMA_SWAP_API_KEY);
      const listed = await server.listModels(context.signal);
      const fresh = listed.filter(isChatModel).map((model) => toPiModel(model, url));
      await context.publish({
        persist: { models: fresh, checkedAt: Date.now() },
        update: () => void (models = fresh),
      });
    },
    chatApis: ["openai-completions"],
    ...openAICompletionsApi(),
  };
}
