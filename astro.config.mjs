// @ts-check
import { defineConfig, envField, passthroughImageService } from "astro/config";

import react from "@astrojs/react";
import sitemap from "@astrojs/sitemap";
import tailwindcss from "@tailwindcss/vite";
import node from "@astrojs/node";

// Production builds bundle every server dependency into dist/server, so a release on the VPS (`npm run deploy:vps`
// copies dist/ only) carries no node_modules. Dev keeps Vite's defaults.
function bundleServerDependencies() {
  /** @type {import("astro").AstroIntegration} */
  const integration = {
    name: "bundle-server-dependencies",
    hooks: {
      "astro:config:setup": ({ command, updateConfig }) => {
        if (command === "build") {
          updateConfig({ vite: { ssr: { noExternal: true } } });
        }
      },
    },
  };
  return integration;
}

// https://astro.build/config
export default defineConfig({
  output: "server",
  integrations: [react(), sitemap(), bundleServerDependencies()],
  vite: {
    plugins: [tailwindcss()],
  },
  // Node standalone server: `npm run preview` locally, a systemd service behind Caddy (or nginx) on the VPS in production.
  adapter: node({ mode: "standalone" }),
  // No Astro sessions: staff logins (staff-accounts) live in Postgres (`staff_session`, cookie kp-session), and the
  // adapter's default filesystem session store would point at a build-time path.
  session: false,
  // No image optimisation (the venue plan is served as uploaded), so no native `sharp` in the server bundle.
  image: { service: passthroughImageService() },
  security: {
    // Trust X-Forwarded-Proto: https (and X-Forwarded-Host) from the proxy in front of the server. On the VPS Caddy (or
    // nginx) terminates TLS and forwards to http://127.0.0.1:4321, setting Host, X-Forwarded-Host and X-Forwarded-Proto:
    // https itself (a client's own values are overwritten; ops/vps/), so Astro.url (guest links, QR cards) and Astro's origin check (CSRF guard for
    // body-less POST/DELETE) see the public https URL. Locally nothing sends these headers and Astro.url stays as
    // requested (http://localhost:4321, http://<LAN IP>:4321). The Host header itself is used as sent either way.
    allowedDomains: [{ protocol: "https" }],
  },
  env: {
    schema: {
      // The Postgres connection of the app's role kp_app for postgres.js (own-postgres), e.g.
      // postgres://kp_app:password@127.0.0.1:5432/kp_prod. Holds the password and writes past RLS, so it must never
      // reach the browser: all DB access goes through the server. Read only by getDb() in src/lib/db.ts.
      DATABASE_URL: envField.string({ context: "server", access: "secret", optional: true }),
      // AI conversation topics (S-08). `mock` (default) answers from a built-in catalog without network or cost;
      // `anthropic` calls Claude and needs ANTHROPIC_API_KEY. A plain string, parsed in src/lib/ai-topics/config.ts,
      // so an unknown value shows as a hint for the organizer instead of breaking pages.
      AI_PROVIDER: envField.string({ context: "server", access: "secret", optional: true }),
      // Anthropic API key: a secret that must never reach the browser (only src/lib/ai.ts reads it).
      ANTHROPIC_API_KEY: envField.string({ context: "server", access: "secret", optional: true }),
      // Claude model id; default claude-haiku-5-5.
      AI_MODEL: envField.string({ context: "server", access: "secret", optional: true }),
      // The daily guest data clean-up's secret (retention-schedule): the systemd timer on the VPS (ops/vps/
      // retention-call.sh) sends it to POST /api/jobs/retention on 127.0.0.1. Unset or shorter than 32
      // characters = the route answers 404 to everyone. Only src/lib/retention-token.ts reads it.
      RETENTION_TOKEN: envField.string({ context: "server", access: "secret", optional: true }),
    },
  },
});
