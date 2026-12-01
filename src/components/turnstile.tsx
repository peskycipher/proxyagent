"use client";

import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";

/**
 * Cloudflare Turnstile widget (explicit rendering, managed mode).
 * Renders nothing when siteKey is empty — captcha is opt-in via env:
 *   NEXT_PUBLIC_TURNSTILE_SITE_KEY  (public, safe to inline at build time)
 */

/** The subset of the Turnstile browser API this module drives. */
export type CaptchaApi = {
  render: (el: HTMLElement, opts: Record<string, unknown>) => string;
  remove: (id: string) => void;
  reset: (id?: string) => void;
};

/** The handle a caller holds to ask the live widget for a token. */
export type CaptchaTokenSource = {
  /**
   * Reset the live widget and resolve with the token the API delivers next.
   * Rejects if no token arrives within `timeoutMs`; the widget stays usable.
   */
  requestToken: (timeoutMs?: number) => Promise<string>;
};

/** A rendered widget; `destroy` is the only way to tear it down. */
export type CaptchaWidget = CaptchaTokenSource & {
  /** Remove the widget. A pending token request rejects. */
  destroy: () => void;
};

const DEFAULT_TOKEN_TIMEOUT_MS = 10_000;
const SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js";

declare global {
  interface Window {
    turnstile?: CaptchaApi;
    onTurnstileLoad?: () => void;
  }
}

function loadScript(): Promise<boolean> {
  if (typeof window === "undefined") return Promise.resolve(false);
  if (window.turnstile) return Promise.resolve(true);
  return new Promise((resolve) => {
    const prev = window.onTurnstileLoad;
    // api.js?render=explicit&onload=onTurnstileLoad calls this when ready
    window.onTurnstileLoad = () => {
      prev?.();
      resolve(true);
    };
    if (!document.querySelector(`script[src^="${SCRIPT_URL}"]`)) {
      const s = document.createElement("script");
      s.src = `${SCRIPT_URL}?render=explicit&onload=onTurnstileLoad`;
      s.async = true;
      s.onerror = () => resolve(false);
      document.head.appendChild(s);
    }
  });
}

type Pending = {
  promise: Promise<string>;
  settle: (token: string) => void;
  fail: (reason: Error) => void;
};

/**
 * Render one widget into `container` and return the handle that asks it for
 * tokens. Rendering happens once: a token request resets the live widget
 * instead of re-rendering or removing it.
 */
function createCaptchaWidget({
  api,
  container,
  siteKey,
  action,
  onToken,
  onFailed,
}: {
  api: CaptchaApi;
  container: HTMLElement;
  siteKey: string;
  action?: string;
  /** Receives each solved token, and "" on expiry/error. */
  onToken: (token: string) => void;
  /** Called when the API reports an unrecoverable error. */
  onFailed?: () => void;
}): CaptchaWidget {
  let destroyed = false;
  let pending: Pending | null = null;

  const id = api.render(container, {
    sitekey: siteKey,
    ...(action ? { action } : {}),
    callback: (token: string) => {
      onToken(token);
      pending?.settle(token);
    },
    "expired-callback": () => onToken(""),
    "error-callback": () => {
      onFailed?.();
      onToken("");
    },
    theme: "auto",
  });

  return {
    requestToken(timeoutMs = DEFAULT_TOKEN_TIMEOUT_MS) {
      if (destroyed) return Promise.reject(new Error("captcha widget was destroyed"));
      if (pending) return pending.promise;

      const { promise, resolve: resolveToken, reject: rejectToken } =
        Promise.withResolvers<string>();
      const timer = setTimeout(() => {
        pending = null;
        rejectToken(new Error("captcha token request timed out"));
      }, timeoutMs);
      pending = {
        promise,
        settle: (token) => {
          pending = null;
          clearTimeout(timer);
          resolveToken(token);
        },
        fail: (reason) => {
          pending = null;
          clearTimeout(timer);
          rejectToken(reason);
        },
      };
      try {
        api.reset(id);
      } catch {
        // The widget is already gone; the timeout still answers the caller.
      }
      return promise;
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      pending?.fail(new Error("captcha widget was destroyed"));
      try {
        api.remove(id);
      } catch {
        // Widget already gone.
      }
    },
  };
}

/**
 * Load the captcha API, render the widget into `container`, and return the
 * teardown that removes it. The teardown is the effect cleanup: a token request
 * never tears the widget down, so a reset cannot remove it.
 */
export function mountCaptchaWidget({
  load,
  api,
  container,
  siteKey,
  action,
  onToken,
  onFailed,
  onWidget,
}: {
  /** Resolves true once the captcha API is available. */
  load: () => Promise<boolean>;
  /** Reads the API at creation time, after `load` resolves. */
  api: () => CaptchaApi | undefined;
  container: HTMLElement;
  siteKey: string;
  action?: string;
  onToken: (token: string) => void;
  onFailed?: () => void;
  /** Receives the widget once rendered, and null at teardown. */
  onWidget?: (widget: CaptchaWidget | null) => void;
}): () => void {
  let cancelled = false;
  let widget: CaptchaWidget | null = null;

  load().then((loaded) => {
    if (cancelled) return;
    const captchaApi = api();
    if (!loaded || !captchaApi) {
      onFailed?.();
      return;
    }
    widget = createCaptchaWidget({
      api: captchaApi,
      container,
      siteKey,
      action,
      onToken,
      onFailed,
    });
    onWidget?.(widget);
  });

  return () => {
    cancelled = true;
    widget?.destroy();
    widget = null;
    onWidget?.(null);
  };
}

export default function Turnstile({
  siteKey,
  action,
  onToken,
  ref,
}: {
  siteKey: string;
  /** Canonical action bound into the token; the server checks it at siteverify. */
  action?: string;
  /** Called with the token on success, and with "" on expiry/error. */
  onToken: (token: string) => void;
  /** Handle for requesting fresh tokens from the live widget. */
  ref?: Ref<CaptchaTokenSource>;
}) {
  const host = useRef<HTMLDivElement>(null);
  const widget = useRef<CaptchaWidget | null>(null);
  const onTokenRef = useRef(onToken);
  // Latest-callback ref: the widget is created once and its callbacks must see
  // the current prop. Writing the ref in an effect keeps render pure.
  useEffect(() => {
    onTokenRef.current = onToken;
  }, [onToken]);
  const [failed, setFailed] = useState(false);

  useImperativeHandle(
    ref,
    () => ({
      requestToken: (timeoutMs?: number) =>
        widget.current
          ? widget.current.requestToken(timeoutMs)
          : Promise.reject(new Error("captcha widget is not ready")),
    }),
    [],
  );

  useEffect(() => {
    if (!siteKey || !host.current) return;
    return mountCaptchaWidget({
      load: loadScript,
      api: () => window.turnstile,
      container: host.current,
      siteKey,
      action,
      onToken: (token) => onTokenRef.current(token),
      onFailed: () => setFailed(true),
      onWidget: (created) => {
        widget.current = created;
      },
    });
  }, [siteKey, action]);

  if (!siteKey) return null;

  return (
    <div>
      <div ref={host} />
      {failed && (
        <div className="muted" style={{ fontSize: 13 }}>
          Captcha failed to load — refresh the page and try again.
        </div>
      )}
    </div>
  );
}
