"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { jsonSafe } from "@/lib/error-body";

interface LinkedAccountInfo {
  provider: string;
  email: string | null;
  linkedAt: number;
}

/** Center-crops an image file to 128x128 and returns a JPEG data URL. */
function fileToAvatarDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      try {
        const side = Math.min(img.naturalWidth, img.naturalHeight);
        const canvas = document.createElement("canvas");
        canvas.width = 128;
        canvas.height = 128;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("canvas unavailable");
        ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 128, 128);
        resolve(canvas.toDataURL("image/jpeg", 0.85));
      } catch (err) {
        reject(err instanceof Error ? err : new Error("resize failed"));
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("unreadable image"));
    };
    img.src = url;
  });
}

/**
 * Account/profile responsibility: avatar upload/removal/fallback, the avatar
 * menu and profile settings modal, theme persistence, the linked OAuth
 * accounts (list/refresh/unlink with password confirmation), the OAuth
 * link-return banner with query cleanup, and the public username.
 *
 * Cross-cutting signals stay with the composition point: `setError` writes
 * the message-area error (avatar failures), `onBalance` feeds the shared
 * balance (seeded by this hook's mount-time /api/me fetch).
 */
export function useAccountSettings({
  setError,
  onBalance,
}: {
  setError: (message: string) => void;
  onBalance: (seconds: number | null) => void;
}) {
  /** Profile picture data URL (null = show the letter avatar). */
  const [avatar, setAvatar] = useState<string | null>(null);
  /** Linked-provider picture: avatar fallback when nothing was uploaded. */
  const [linkedAvatar, setLinkedAvatar] = useState<string | null>(null);
  /** Avatar dropdown menu + profile settings modal. */
  const [menuOpen, setMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** Linked OAuth accounts + which providers are configured on the server. */
  const [linked, setLinked] = useState<LinkedAccountInfo[]>([]);
  const [linkedAvailable, setLinkedAvailable] = useState<string[]>([]);
  const [linkedBanner, setLinkedBanner] = useState<{ ok: boolean; text: string } | null>(null);
  /** Unlink-last-method flow: which provider wants a password confirmation. */
  const [needPasswordFor, setNeedPasswordFor] = useState<string | null>(null);
  const [unlinkPassword, setUnlinkPassword] = useState("");
  /** Public username: current value, edited inside the modal. */
  const [username, setUsername] = useState<string | null>(null);

  const refreshLinked = useCallback(async () => {
    try {
      const res = await fetch("/api/me/linked");
      if (!res.ok) return;
      const body = await jsonSafe<{ accounts?: LinkedAccountInfo[]; available?: string[] }>(res);
      setLinked(body.accounts ?? []);
      setLinkedAvailable(body.available ?? []);
    } catch {
      // transient — the modal re-fetches on next open
    }
  }, []);

  // Seed profile state (and the shared balance) on mount.
  useEffect(() => {
    fetch("/api/me")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((b: { balanceSeconds?: number; avatar?: string | null; username?: string | null; linkedAvatar?: string | null }) => {
        onBalance(b.balanceSeconds ?? null);
        setAvatar(b.avatar ?? null);
        setUsername(b.username ?? null);
        setLinkedAvatar(b.linkedAvatar ?? null);
      })
      .catch(() => {});
  }, [onBalance]);

  // Theme: apply the persisted choice on mount; toggle applies it immediately.
  useEffect(() => {
    const saved = localStorage.getItem("theme") === "light" ? "light" : "dark";
    setTheme(saved);
    document.documentElement.dataset.theme = saved;
  }, []);

  function applyTheme(next: "dark" | "light") {
    setTheme(next);
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("theme", next);
    } catch {
      // private mode / storage disabled — theme still applies for this page
    }
  }

  // Close the avatar menu on outside clicks and Escape.
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest(".profile-block")) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  // Re-entry after the OAuth link round-trip (/chat?linked=1|error&reason=…):
  // surface the result in the (auto-opened) modal, then strip the query param.
  useEffect(() => {
    void refreshLinked();
    const params = new URLSearchParams(window.location.search);
    const linkedParam = params.get("linked");
    if (!linkedParam) return;
    const reason = params.get("reason") ?? "";
    const banners: Record<string, string> = {
      unverified: "Couldn't link: the provider email isn't verified.",
      "in-use": "Couldn't link: that account is already linked to another profile.",
      session: "Couldn't link: your session expired — sign in and try again.",
    };
    if (linkedParam === "1") setLinkedBanner({ ok: true, text: "Account linked." });
    else setLinkedBanner({ ok: false, text: banners[reason] ?? "Couldn't link that account." });
    setSettingsOpen(true);
    params.delete("linked");
    params.delete("reason");
    const qs = params.toString();
    window.history.replaceState(null, "", qs ? `/chat?${qs}` : "/chat");
  }, [refreshLinked]);

  async function unlinkProvider(provider: string, password?: string) {
    try {
      const res = await fetch(`/api/me/linked/${provider}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (res.ok) {
        setNeedPasswordFor(null);
        setUnlinkPassword("");
        setLinkedBanner(null);
        void refreshLinked();
      } else {
        const body = await jsonSafe<{ error?: string }>(res);
        if (res.status === 400 && /password/.test(body.error ?? "")) {
          setNeedPasswordFor(provider);
        } else {
          setLinkedBanner({ ok: false, text: body.error ?? "Failed to unlink." });
        }
      }
    } catch {
      setLinkedBanner({ ok: false, text: "Failed to unlink." });
    }
  }

  async function onAvatarFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // allow re-selecting the same file
    if (!file) return;
    setUploading(true);
    try {
      const dataUrl = await fileToAvatarDataUrl(file);
      const res = await fetch("/api/me/avatar", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ dataUrl }),
      });
      if (res.ok) {
        setAvatar(dataUrl);
        setLinkedAvatar(null); // the upload now takes precedence
      } else setError("failed to upload picture");
    } catch {
      setError("failed to upload picture");
    } finally {
      setUploading(false);
    }
  }

  async function removeAvatar() {
    try {
      const res = await fetch("/api/me/avatar", { method: "DELETE" });
      if (res.ok) {
        setAvatar(null);
        setMenuOpen(false);
        // Refresh the avatar fallback: /api/me only returns linkedAvatar when
        // no upload exists, so the mount-time value may be stale.
        const me = await fetch("/api/me");
        if (me.ok) {
          const body = await jsonSafe<{ linkedAvatar?: string | null }>(me);
          setLinkedAvatar(body.linkedAvatar ?? null);
        }
      }
    } catch {
      setError("failed to remove picture");
    }
  }

  return {
    avatar, linkedAvatar, username, setUsername,
    menuOpen, setMenuOpen, settingsOpen, setSettingsOpen,
    theme, applyTheme, uploading, fileInputRef,
    linked, linkedAvailable, linkedBanner,
    needPasswordFor, unlinkPassword, setUnlinkPassword,
    onAvatarFile, removeAvatar, unlinkProvider, refreshLinked,
  };
}