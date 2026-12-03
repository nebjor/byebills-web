import { defineConfig } from "@playwright/test";
import { API_KEY, APP_PORT, FALLBACK_MODEL, GEMINI_PORT, PASSWORD, PRIMARY_MODEL } from "./e2e/config.ts";

// Runs against the production build: `npm run build` first.
export default defineConfig({
  testDir: "./e2e",
  workers: 1, // one app and one fake Gemini server
  forbidOnly: !!process.env.CI,
  reporter: "list",
  use: { baseURL: `http://127.0.0.1:${APP_PORT}`, locale: "de-CH", trace: "retain-on-failure" },
  webServer: {
    command: `node node_modules/next/dist/bin/next start -H 127.0.0.1 -p ${APP_PORT}`,
    url: `http://127.0.0.1:${APP_PORT}/drop`,
    reuseExistingServer: false,
    // These win over .env.local, so no real key or project is ever used.
    env: {
      NODE_OPTIONS: "--import ./e2e/offline.mjs",
      E2E_GEMINI_URL: `http://127.0.0.1:${GEMINI_PORT}`,
      LLM_PROVIDER: "gemini",
      ANTHROPIC_API_KEY: "", // no last fallback to Claude
      GOOGLE_GEMINI_API_KEY: API_KEY,
      GEMINI_MODEL: PRIMARY_MODEL,
      GEMINI_FALLBACK_MODEL: FALLBACK_MODEL,
      DROP_DEMO_PASSWORD: PASSWORD,
      NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: "e2e-dummy",
      SUPABASE_SERVICE_ROLE_KEY: "e2e-dummy",
    },
  },
});
