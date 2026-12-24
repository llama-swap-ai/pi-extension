import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createProvider, PROVIDER_ID } from "./provider.ts";
import { LlamaSwapServer, type ModelStatus } from "./server.ts";

const REFRESH_DELAY_MS = 500;

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}

function loadingText(model: ModelStatus): string {
  const percent = model.loadingProgress === undefined ? "" : ` ${Math.round(model.loadingProgress * 100)}%`;
  const step = model.loadingMessage ? ` (${model.loadingMessage})` : "";
  return `loading ${model.id}${percent}${step}`;
}

async function configuredServer(ctx: ExtensionContext): Promise<LlamaSwapServer | undefined> {
  const result = await ctx.modelRegistry.getProviderAuth(PROVIDER_ID);
  const url = result?.env?.LLAMA_SWAP_BASE_URL;
  return url ? new LlamaSwapServer(url, result.auth.apiKey) : undefined;
}

export default function llamaSwapExtension(pi: ExtensionAPI) {
  pi.registerProvider(createProvider());

  const session = new AbortController();
  let watching = false;
  let refreshTimer: NodeJS.Timeout | undefined;

  const refreshCatalog = async (ctx: ExtensionContext) => {
    if (session.signal.aborted) return;
    const signal = AbortSignal.any([session.signal, AbortSignal.timeout(15_000)]);
    // A failed refresh keeps the previous list, and the next request reports a server that is down.
    await ctx.modelRegistry.refresh({ providers: [PROVIDER_ID], allowNetwork: true, signal });
  };

  /**
   * Shows load progress in the status line and keeps the model list current. llama-swap learns
   * context length, image input and reasoning levels shortly after a model first becomes ready.
   */
  const watchServer = async (ctx: ExtensionContext, server: LlamaSwapServer) => {
    if (watching) return;
    watching = true;
    let connected = false;
    try {
      for await (const models of server.watch(session.signal)) {
        const starting = models.filter((model) => model.state === "starting");
        ctx.ui.setStatus(PROVIDER_ID, starting.length ? starting.map(loadingText).join(", ") : undefined);
        if (connected && !starting.length) {
          clearTimeout(refreshTimer);
          refreshTimer = setTimeout(() => void refreshCatalog(ctx), REFRESH_DELAY_MS);
        }
        connected = true;
      }
    } catch {
      // An API key may allow chat but not the event feed. Chat must work without it.
    } finally {
      watching = false;
      if (!session.signal.aborted) ctx.ui.setStatus(PROVIDER_ID, undefined);
    }
  };

  const loadModel = async (ctx: ExtensionContext, server: LlamaSwapServer, id: string) => {
    try {
      await server.load(id, session.signal);
      ctx.ui.notify(`Loaded ${id}`);
    } catch (error) {
      if (!session.signal.aborted) ctx.ui.notify(`Could not load ${id}: ${errorMessage(error)}`, "error");
    }
  };

  pi.on("before_provider_request", async (_event, ctx) => {
    if (!ctx.hasUI || ctx.model?.provider !== PROVIDER_ID) return;
    const server = await configuredServer(ctx);
    if (server) void watchServer(ctx, server);
  });

  pi.on("session_shutdown", () => {
    clearTimeout(refreshTimer);
    session.abort();
  });

  pi.registerCommand("llama-swap", {
    description: "Load and unload llama-swap models",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      const server = await configuredServer(ctx);
      if (!server) {
        ctx.ui.notify(`Set LLAMA_SWAP_BASE_URL or run /login ${PROVIDER_ID}`, "warning");
        return;
      }
      try {
        const signal = AbortSignal.any([session.signal, AbortSignal.timeout(15_000)]);
        void watchServer(ctx, server);
        const models = (await server.modelStatus(signal)).filter((model) => !model.peerID && !model.unlisted);
        if (!models.length) {
          ctx.ui.notify(`${server.url} has no local models`, "warning");
          return;
        }
        const actions = new Map<string, () => Promise<void>>();
        for (const { id, state } of models) {
          if (state === "ready" || state === "starting") {
            actions.set(`Unload ${id} (${state})`, async () => {
              await server.unload(id);
              ctx.ui.notify(`Unloaded ${id}`);
            });
          } else {
            actions.set(`Load ${id} (${state})`, async () => void loadModel(ctx, server, id));
          }
        }
        if (models.some((model) => model.state === "ready" || model.state === "starting")) {
          actions.set("Unload all models", async () => {
            await server.unloadAll();
            ctx.ui.notify("Unloaded all models");
          });
        }
        const choice = await ctx.ui.select(`llama-swap at ${server.url}`, [...actions.keys()]);
        if (choice) await actions.get(choice)?.();
      } catch (error) {
        ctx.ui.notify(`llama-swap: ${errorMessage(error)}`, "error");
      }
    },
  });
}
