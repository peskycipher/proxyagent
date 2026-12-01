import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

export default defineConfig([
  {
    // A suppression that no longer suppresses anything is dead weight. Before
    // this, five `eslint-disable` comments sat in src/ with no linter installed
    // at all.
    linterOptions: { reportUnusedDisableDirectives: "error" },
  },
  ...nextVitals,
  ...nextTs,
  {
    // These components deliberately mirror a server or storage value into
    // state on mount (theme from localStorage, the balance fed by the
    // heartbeat, the chat list, the FX rate). That is the documented
    // "synchronize with an external system" case, not derived state.
    files: [
      "src/app/chat/use-account-settings.ts",
      "src/app/chat/use-chat-session.ts",
      "src/components/chat/low-balance-toast.tsx",
      "src/components/payment/purchase-card.tsx",
    ],
    rules: { "react-hooks/set-state-in-effect": "off" },
  },
  {
    // Avatars are a client-resized data URL or a third-party profile picture.
    // next/image cannot optimize either, and routing them through it would add
    // a loader for no bytes saved.
    files: ["src/components/chat/profile-panel.tsx", "src/components/chat/profile-settings-modal.tsx"],
    rules: { "@next/next/no-img-element": "off" },
  },
  globalIgnores([
    ".next/**",
    ".open-next/**",
    ".wrangler/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "data/**",
    "scripts/modal/**",
    "public/llama-ui/**",
    ".codex/**",
    ".claude/**",
    ".agents/**",
    ".openrig/**",
    "graft/**",
    "scripts/cloudflare/**",
  ]),
]);
