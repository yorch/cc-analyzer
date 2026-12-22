---
"cc-analyzer": minor
---

More accurate prices, and no more silent $0. Costs of past sessions change once, when the index rebuilds after this update.

- Haiku 5.5 calls with prompts above 100K tokens are priced at the published higher rates (they were counted at a fifth of their cost).
- Fast-mode calls are priced at the model's fast-mode multiple (2x for current models) instead of the standard rate.
- Older models keep their own list prices: Claude 3.5 Haiku and Sonnet, Opus 4, and ids written with a date, a Bedrock or Vertex suffix, or `[1m]` no longer borrow the newest model's price. A model with no published price borrows the nearest version, marked as estimated.
- Usage on a model with no known price is now reported in `stats`, `analyze`, `insights`, the TUI, the web app, and exports, instead of quietly counting as $0.
- When a price is published for a model that was estimated or unpriced, the next `cc-analyzer index` re-prices just those sessions, and `index --check` reports them. Sessions that were priced exactly keep their price until `index --rebuild`.
- "N% estimated" counts the dollars that were estimated, not every dollar of a session with one estimated call.
- What-if repricing compares against the current models and applies long-prompt prices.
- Being offline no longer delays every command: a failed price refresh is retried after an hour, or right away with `cc-analyzer pricing update`.
