"use client";

import { useEffect, useRef, useState } from "react";
import Composer from "@/components/chat/composer";
import BuyCreditsModal from "@/components/chat/buy-credits-modal";
import MyGpuModal from "@/components/chat/my-gpu-modal";
import LowBalanceToast from "@/components/chat/low-balance-toast";
import MessageList from "@/components/chat/message-list";
import ProfilePanel from "@/components/chat/profile-panel";
import ProfileSettingsModal from "@/components/chat/profile-settings-modal";
import BackendPill from "@/components/chat/backend-pill";
import { LOW_BALANCE_SECONDS } from "@/components/chat/types";
import type { Tier } from "@/lib/payment-display";
import { useChatSession } from "@/app/chat/use-chat-session";
import { useAccountSettings } from "@/app/chat/use-account-settings";
import { usePresence } from "@/app/chat/use-presence";

/**
 * The chat page: composes session (chats, SSE streaming, compose), account
 * (avatar/theme/OAuth settings), and presence metering hooks.
 *
 * `balance` and `error` are the page's cross-cutting signals, so they stay
 * here: balance is fed by the mount fetch, presence heartbeat, stream `done`
 * events, and the buy-credits modal; `error` is the message-area error the
 * session and account flows both write. See the hooks beside this file.
 */
export default function ChatClient({
  userEmail,
  tiers,
  coins,
}: {
  userEmail: string;
  /** Server-computed pricing (same source as the portal). */
  tiers: Tier[];
  coins: string[];
}) {
  const [error, setError] = useState("");
  /** Sidebar countdown balance; set by the account mount fetch, presence
   *  heartbeat, stream `done` events, and the buy-credits modal. */
  const [balance, setBalance] = useState<number | null>(null);
  /** Mobile only: whether the chat-list sidebar is slid in (CSS ≤768px). */
  const [sidebarOpen, setSidebarOpen] = useState(false);
  /** Low-balance toast: shown once per session until dismissed. */
  const [lowToastDismissed, setLowToastDismissed] = useState(false);
  /** Buy-credits modal (opens from the countdown section). */
  const [buyOpen, setBuyOpen] = useState(false);
  /** My-GPU modal: rent/destroy a personal vast.ai instance. */
  const [gpuOpen, setGpuOpen] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  const {
    chats, chatId, messages, input, setInput, streaming, status,
    openChat, newChat, deleteChat, send,
  } = useChatSession({
    setError,
    onBalance: setBalance,
    closeSidebar: () => setSidebarOpen(false),
  });

  const {
    avatar, linkedAvatar, username, setUsername,
    menuOpen, setMenuOpen, settingsOpen, setSettingsOpen,
    theme, applyTheme, uploading, fileInputRef,
    linked, linkedAvailable, linkedBanner,
    needPasswordFor, unlinkPassword, setUnlinkPassword,
    onAvatarFile, removeAvatar, unlinkProvider,
  } = useAccountSettings({ setError, onBalance: setBalance });

  const { backend } = usePresence({ onBalance: setBalance });

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, status]);

  /** Which picture to render: uploaded one wins, then the linked provider's. */
  const avatarSrc = avatar ?? linkedAvatar;

  return (
    <div className={`chat-shell${sidebarOpen ? " sidebar-open" : ""}`}>
      {/* Backdrop (mobile only): tap to dismiss the slid-in sidebar. */}
      <div className="chat-backdrop" aria-hidden="true" onClick={() => setSidebarOpen(false)} />
      {/* Sidebar */}
      <aside className="chat-sidebar">
        <div className="sidebar-head">
          <button className="btn btn-primary btn-block" onClick={newChat}>+ New chat</button>
        </div>
        <nav className="chat-list">
          {chats.map((c) => (
            <div key={c.id} className={`chat-row${chatId === c.id ? " active" : ""}`} onClick={() => openChat(c.id)}>
              <span className="ellipsis">{c.title}</span>
              <button
                type="button"
                className="chat-row-del"
                title="Delete chat"
                aria-label={`Delete chat ${c.title}`}
                disabled={streaming}
                onClick={(e) => {
                  e.stopPropagation();
                  void deleteChat(c.id);
                }}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
                  {/* nerd-fonts symbol: cod-trash (ea81) — SVG asset: public/icons/nf-cod-trash.svg */}
                  <path d="M14 2H10C10 0.897 9.103 0 8 0C6.897 0 6 0.897 6 2H2C1.724 2 1.5 2.224 1.5 2.5C1.5 2.776 1.724 3 2 3H2.54L3.349 12.708C3.456 13.994 4.55 15 5.84 15H10.159C11.449 15 12.543 13.993 12.65 12.708L13.459 3H13.999C14.275 3 14.499 2.776 14.499 2.5C14.499 2.224 14.275 2 13.999 2H14ZM8 1C8.551 1 9 1.449 9 2H7C7 1.449 7.449 1 8 1ZM11.655 12.625C11.591 13.396 10.934 14 10.16 14H5.841C5.067 14 4.41 13.396 4.346 12.625L3.544 3H12.458L11.656 12.625H11.655ZM7 5.5V11.5C7 11.776 6.776 12 6.5 12C6.224 12 6 11.776 6 11.5V5.5C6 5.224 6.224 6 6.5 5C6.776 5 7 5.224 7 5.5ZM10 5.5V11.5C10 11.776 9.776 12 9.5 12C9.224 12 9 11.776 9 11.5V5.5C9 5.224 9.224 5 9.5 5C9.776 5 10 5.224 9.5 5C9.776 5 10 5.224 9.5 5C9.776 5 10 5.224 9.5 5C9.224 5 9 5.224 9 5.5Z" />
                </svg>
              </button>
            </div>
          ))}
        </nav>
        <ProfilePanel
          userEmail={userEmail}
          avatar={avatar}
          avatarSrc={avatarSrc}
          balance={balance}
          menuOpen={menuOpen}
          setMenuOpen={setMenuOpen}
          theme={theme}
          applyTheme={applyTheme}
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenBuy={() => setBuyOpen(true)}
          fileInputRef={fileInputRef}
          onUploadFile={(e) => void onAvatarFile(e)}
          onRemoveAvatar={() => void removeAvatar()}
        />
      </aside>

      {/* Chat column */}
      <section className="chat-main">
        <div className="chat-topbar">
          <button
            type="button"
            className="chat-toggle"
            aria-label="Toggle chat list"
            aria-expanded={sidebarOpen}
            onClick={() => setSidebarOpen((o) => !o)}
          >
            {/* nerd-fonts symbol: cod-menu — SVG asset: public/icons/nf-cod-menu.svg */}
            <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
              <path d="M1.5 3h13a.5.5 0 0 1 0 1h-13a.5.5 0 0 1 0-1Zm0 4.5h13a.5.5 0 0 1 0 1h-13a.5.5 0 0 1 0-1Zm0 4.5h13a.5.5 0 0 1 0 1h-13a.5.5 0 0 1 0-1Z" />
            </svg>
          </button>
          <div className="chat-topbar-title">Chat</div>
          <button
            type="button"
            className="btn"
            style={{ marginLeft: "auto" }}
            onClick={() => setGpuOpen(true)}
            aria-haspopup="dialog"
          >
            My GPU
          </button>
        </div>
        {/* Low-balance banner: top of the chat container, full width. */}
        {balance !== null && balance < LOW_BALANCE_SECONDS && !lowToastDismissed && (
          <LowBalanceToast balance={balance} onBuy={() => setBuyOpen(true)} onDismiss={() => setLowToastDismissed(true)} />
        )}
        {backend && <BackendPill backend={backend} />}
        <MessageList messages={messages} status={status} error={error} streaming={streaming} bottomRef={bottomRef} />
        <Composer input={input} setInput={setInput} streaming={streaming} onSend={send} />
      </section>

      {/* My-GPU modal: model + recommended cluster, per-GPU packs, rent/destroy. */}
      {gpuOpen && <MyGpuModal onClose={() => setGpuOpen(false)} />}

      {/* Buy-credits modal: purchase without leaving the chat thread. */}
      {buyOpen && (
        <BuyCreditsModal
          tiers={tiers}
          coins={coins}
          onBalanceUpdate={(s) => setBalance(s)}
          onClose={() => setBuyOpen(false)}
        />
      )}

      {/* Profile settings modal */}
      {settingsOpen && (
        <ProfileSettingsModal
          userEmail={userEmail}
          username={username}
          avatar={avatar}
          avatarSrc={avatarSrc}
          uploading={uploading}
          onClose={() => setSettingsOpen(false)}
          onUploadClick={() => fileInputRef.current?.click()}
          onSaved={(u) => setUsername(u)}
          theme={theme}
          applyTheme={applyTheme}
          linked={linked}
          linkedAvailable={linkedAvailable}
          linkedBanner={linkedBanner}
          needPasswordFor={needPasswordFor}
          unlinkPassword={unlinkPassword}
          setUnlinkPassword={setUnlinkPassword}
          onUnlink={unlinkProvider}
        />
      )}
    </div>
  );
}