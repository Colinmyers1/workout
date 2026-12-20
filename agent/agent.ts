import { defineAgent, defineDynamic } from "eve";

const DEFAULT_GATEWAY_MODEL = "anthropic/claude-sonnet-4.6";

export default defineAgent({
  // Dynamic model resolver keeps selection pure (env read only, zero I/O).
  // Dynamic agents pass modelOptions inside the returned selection object rather than as a sibling field.
  model: defineDynamic(() => ({
    model: process.env.AI_GATEWAY_MODEL?.trim() || DEFAULT_GATEWAY_MODEL,
    modelOptions: {
      providerOptions: {
        gateway: {
          caching: "auto",
        },
      },
    },
  })),
});
