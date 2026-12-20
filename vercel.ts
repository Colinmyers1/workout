import { withEve } from "eve/vercel";

const GARMIN_BINDING = {
  type: "service",
  service: "garmin",
  format: "url",
  env: "GARMIN_INTERNAL_URL",
} as const;

const composed = await withEve({
  services: {
    web: {
      framework: "nextjs",
      root: "apps/web",
      buildCommand: "node ../../node_modules/next/dist/bin/next build",
      bindings: [GARMIN_BINDING],
    },
    garmin: {
      root: "services/garmin",
      entrypoint: "main:app",
    },
  },
  routes: [
    {
      src: "^(.*)$",
      destination: { type: "service", service: "web" },
    },
  ],
});

const services = Object.fromEntries(
  Object.entries(composed.services).map(([name, service]) => {
    if (service.framework !== "eve") {
      return [name, service];
    }
    const existingBindings = Array.isArray(service.bindings)
      ? service.bindings
      : [];
    const hasGarminBinding = existingBindings.some(
      (b) =>
        typeof b === "object" &&
        b !== null &&
        "env" in b &&
        b.env === GARMIN_BINDING.env
    );
    return [
      name,
      {
        ...service,
        bindings: hasGarminBinding
          ? existingBindings
          : [...existingBindings, GARMIN_BINDING],
      },
    ];
  })
);

export default {
  ...composed,
  services,
};
