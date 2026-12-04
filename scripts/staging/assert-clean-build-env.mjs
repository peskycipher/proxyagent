#!/usr/bin/env node
/**
 * Refuse a staging build from a tree that would embed production secrets.
 *
 * OpenNext copies `.env*` files from the project root into
 * `.open-next/cloudflare/next-env.mjs`, which ships inside the Worker. That is
 * how the manual production build has always worked. A *staging* build from a
 * developer's tree would therefore carry production values as fallbacks, and a
 * staging Worker is reachable by more people than the production one.
 *
 * Two checks, both fail-closed:
 *  1. Before the build: no env file may sit in the project root, and the two
 *     public build inputs must come from the environment.
 *  2. After the build (`--post`): the generated bundle must contain none of the
 *     secret names this app reads.
 *
 * The secret list is by name, not value: this script never opens an env file.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const post = process.argv.includes("--post");

const FORBIDDEN_FILES = [".env", ".env.local", ".env.production", ".env.production.local"];
const FORBIDDEN_PATTERNS = [/^\.env\..+\.local$/, /^\.dev\.vars/];

const REQUIRED_ENV = ["BASE_URL", "NEXT_PUBLIC_TURNSTILE_SITE_KEY"];

/** Names a staging bundle must never contain. Matched loosely on purpose. */
const SECRET_NAMES = [
  "AUTH_SECRET",
  "LLAMA_API_KEY",
  "TURNSTILE_SECRET",
  "GATEWAY_WEBHOOK_SECRET",
  "BTCPAY_",
  "CRYPTAPI_WALLETS_",
];

const failures = [];

function listEnvFiles() {
  return readdirSync(root).filter(
    (name) => FORBIDDEN_FILES.includes(name) || FORBIDDEN_PATTERNS.some((re) => re.test(name)),
  );
}

if (!post) {
  const present = listEnvFiles();
  if (present.length > 0) {
    failures.push(
      `env files in the project root would be bundled into the Worker: ${present.join(", ")}. ` +
        `Move them outside the repo (or to a clean worktree) and retry.`,
    );
  }
  for (const name of REQUIRED_ENV) {
    if (!process.env[name]) failures.push(`${name} is not set in the environment.`);
  }
} else {
  const bundle = join(root, ".open-next", "cloudflare", "next-env.mjs");
  if (!existsSync(bundle)) {
    failures.push(`missing ${bundle}; run this after a staging build.`);
  } else {
    const text = readFileSync(bundle, "utf8");
    for (const name of SECRET_NAMES) {
      if (text.includes(name)) {
        failures.push(`staging bundle ${bundle} contains ${name}; a secret leaked into the build.`);
      }
    }
  }
}

if (failures.length > 0) {
  for (const line of failures) console.error(`staging build guard: ${line}`);
  process.exit(1);
}
console.log(post ? "staging bundle carries no secret names" : "staging build environment is clean");
