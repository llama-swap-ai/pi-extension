# llama-swap for Pi

Use the models of a [llama-swap](https://github.com/mostlygeek/llama-swap) server in [Pi](https://github.com/earendil-works/pi).

- Lists the chat models from `/v1/models`, with context length, image input and reasoning levels.
- Shows load progress in the status line while llama-swap starts a model.
- Loads and unloads models with `/llama-swap`.

## Install

```sh
pi install git:github.com/llama-swap-ai/pi-extension
```

## Connect

Run `/login llama-swap` in Pi and enter the server URL. The API key is optional.

You can also set environment variables:

```sh
export LLAMA_SWAP_BASE_URL=http://localhost:8080
export LLAMA_SWAP_API_KEY=your-key
```

A stored login has priority over the environment.

Then select a model with `/model`. Pi reads the model list in the background and stores it. Open Pi once before you use `pi --model` or `pi -p` with a llama-swap model.

## Notes

- llama-swap learns the capabilities of a model when the model first loads. Until then, Pi uses a context length of 128000 and no reasoning. To set them earlier, add `capabilities` to the model in the llama-swap config.
- Load progress and `/llama-swap` need an API key with operator access. Chat works without it.
- `/llama-swap` does not list peer models, because the peer controls them.

## Development

Node.js 22.19 or newer is required.

```sh
npm install
npm run check
LLAMA_SWAP_BIN=/path/to/llama-swap FAKE_MODEL_BIN=/path/to/fake-model npm test
```

`fake-model` is in `cmd/fake-model` of the llama-swap repository. Without the two variables, the server tests are skipped.
