export interface ListedModel {
  id: string;
  name?: string;
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
  capabilities?: { embeddings?: boolean; reranker?: boolean };
  context_length?: number;
  meta?: {
    llamaswap?: {
      upstream?: string;
      reasoning?: { supported?: boolean; efforts?: string[] };
    };
  };
}

export interface ModelStatus {
  id: string;
  state: string;
  unlisted: boolean;
  peerID: string;
  aliases?: string[];
  loadingProgress?: number;
  loadingMessage?: string;
}

export function normalizeServerUrl(value: string): string {
  const url = new URL(value.includes("://") ? value : `http://${value}`);
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "").replace(/\/v1$/, "");
}

function isHeadersTimeout(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof Error && "code" in cause && cause.code === "UND_ERR_HEADERS_TIMEOUT";
}

export class LlamaSwapServer {
  readonly url: string;
  private readonly apiKey: string | undefined;

  constructor(url: string, apiKey?: string) {
    this.url = url;
    this.apiKey = apiKey;
  }

  async listModels(signal?: AbortSignal): Promise<ListedModel[]> {
    const response = await this.request("/v1/models", { signal });
    const body = (await response.json()) as { data?: unknown };
    if (!Array.isArray(body.data)) throw new Error(`${this.url}/v1/models did not return a model list`);
    return body.data;
  }

  /** Yields the state of every model: once on connect, then on each change. */
  async *watch(signal: AbortSignal): AsyncGenerator<ModelStatus[]> {
    const response = await this.request("/api/events", { signal });
    if (!response.body) throw new Error("llama-swap closed the event stream");
    let buffer = "";
    for await (const text of response.body.pipeThrough(new TextDecoderStream())) {
      const lines = (buffer + text).split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        // llama-swap sends each event as one line of JSON.
        if (!line.startsWith("data:")) continue;
        const event = JSON.parse(line.slice("data:".length)) as { type: string; data: string };
        if (event.type === "modelStatus") yield JSON.parse(event.data);
      }
    }
  }

  async modelStatus(signal: AbortSignal): Promise<ModelStatus[]> {
    for await (const models of this.watch(signal)) return models;
    throw new Error("llama-swap closed the event stream");
  }

  /** Resolves when the model is ready. Aborting stops the wait, not the load. */
  async load(model: string, signal: AbortSignal): Promise<void> {
    while (true) {
      try {
        const response = await this.send(`/upstream/${encodeURIComponent(model)}/`, { signal });
        // A loaded model may have no route for "/", so only llama-swap's own errors count.
        if (!response.ok) await this.throwIfOwnError(response);
        else await response.body?.cancel();
        return;
      } catch (error) {
        // fetch gives up after five minutes. The load continues, so join it again.
        if (!isHeadersTimeout(error)) throw error;
      }
    }
  }

  async unload(model: string): Promise<void> {
    await this.request(`/api/models/unload/${encodeURIComponent(model)}`, { method: "POST" });
  }

  async unloadAll(): Promise<void> {
    await this.request("/api/models/unload", { method: "POST" });
  }

  private send(path: string, init: RequestInit): Promise<Response> {
    const headers = this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : undefined;
    return fetch(`${this.url}${path}`, { ...init, headers });
  }

  private async request(path: string, init: RequestInit): Promise<Response> {
    const response = await this.send(path, init);
    if (response.ok) return response;
    await this.throwIfOwnError(response);
    throw new Error(`${path} returned HTTP ${response.status}`);
  }

  private async throwIfOwnError(response: Response): Promise<void> {
    const text = await response.text();
    let body: { src?: string; error?: { message?: string } };
    try {
      body = JSON.parse(text);
    } catch {
      return;
    }
    if (body?.src === "llama-swap") throw new Error(body.error?.message ?? `HTTP ${response.status}`);
  }
}
