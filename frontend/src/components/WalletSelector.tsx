"use client";

import { useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { useWallet } from "@/lib/wallet-context";
import { connectWalletConnect } from "@/lib/wallet-walletconnect";
import LazyQRCodeSVG from "./LazyQRCodeSVG";
import { Spinner } from "./ui/Spinner";

interface WalletSelectorProps {
  networkPassphrase: string;
  onConnected: () => void;
}

/**
 * Inline multi-wallet connection panel (Freighter, xBull, Albedo, WalletConnect).
 *
 * Checkout and payment detail render this in place of a separate dialog, so it
 * stays in the page tab order instead of trapping focus. Connection failures are
 * mapped to localized copy — raw wallet errors and pairing URIs are never shown
 * as text. A dropped network rolls the in-progress choice back and shows a
 * localized toast; the toast never includes the raw error.
 */
export const WALLET_NETWORK_TOAST_ID = "wallet-selector-network-failure";

const NETWORK_FAILURE =
  /failed to fetch|fetch failed|network ?error|network ?request|network ?failure|socket|timeout|timed out|econn|enotfound|eai_again|\boffline\b|\bdns\b|net::|load failed|err_network|err_internet_disconnected|gateway timeout|bad gateway/;

function isRejection(message: string): boolean {
  return (
    message.includes("4001") ||
    message.includes("reject") ||
    message.includes("declin") ||
    message.includes("denied") ||
    message.includes("canceled") ||
    message.includes("cancelled")
  );
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err ?? "");
}

/** Transport failures only. A user cancellation is never reported as a network failure. */
export function isWalletNetworkFailure(err: unknown): boolean {
  const normalized = errorText(err).toLowerCase();
  if (isRejection(normalized)) return false;
  return NETWORK_FAILURE.test(normalized);
}

const SUBTITLE_KEYS: Record<string, string> = {
  freighter: "subtitleFreighter",
  xbull: "subtitleXbull",
  albedo: "subtitleAlbedo",
  walletconnect: "subtitleWalletConnect",
};

function FreighterIcon() {
  return (
    <svg viewBox="0 0 32 32" className="h-5 w-5" fill="none" aria-hidden="true" focusable="false">
      <rect width="32" height="32" rx="8" fill="#7B61FF" />
      <path
        d="M8 16h16M16 8l8 8-8 8"
        stroke="white"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function XBullIcon() {
  return (
    <svg viewBox="0 0 32 32" className="h-5 w-5" fill="none" aria-hidden="true" focusable="false">
      <rect width="32" height="32" rx="8" fill="#F5A623" />
      <path
        d="M9 22 L16 8 L23 22"
        stroke="#0A0A0A"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M12.2 16.5h7.6" stroke="#0A0A0A" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}

function AlbedoIcon() {
  return (
    <svg viewBox="0 0 32 32" className="h-5 w-5" fill="none" aria-hidden="true" focusable="false">
      <rect width="32" height="32" rx="8" fill="#111827" />
      <circle cx="16" cy="16" r="6.5" stroke="white" strokeWidth="2" />
      <circle cx="16" cy="16" r="2" fill="white" />
    </svg>
  );
}

function WalletConnectIcon() {
  return (
    <svg viewBox="0 0 32 32" className="h-5 w-5" fill="none" aria-hidden="true" focusable="false">
      <rect width="32" height="32" rx="8" fill="#3B99FC" />
      <path
        d="M9.5 13.5c3.6-3.5 9.4-3.5 13 0l.4.4a.4.4 0 010 .6l-1.5 1.4a.2.2 0 01-.3 0l-.6-.6c-2.5-2.4-6.5-2.4-9 0l-.6.6a.2.2 0 01-.3 0L9 14.5a.4.4 0 010-.6l.5-.4zm16 3 1.3 1.3a.4.4 0 010 .6l-6 5.8a.4.4 0 01-.6 0l-4.2-4.1a.1.1 0 00-.2 0l-4.2 4.1a.4.4 0 01-.6 0l-6-5.8a.4.4 0 010-.6L6.5 16.5a.4.4 0 01.6 0l4.2 4.1c.1.1.1.1.2 0l4.2-4.1a.4.4 0 01.6 0l4.2 4.1c.1.1.1.1.2 0l4.2-4.1a.4.4 0 01.6 0z"
        fill="white"
      />
    </svg>
  );
}

const ICONS: Record<string, ReactNode> = {
  freighter: <FreighterIcon />,
  xbull: <XBullIcon />,
  albedo: <AlbedoIcon />,
  walletconnect: <WalletConnectIcon />,
};

function GenericWalletIcon() {
  return (
    <svg
      className="h-5 w-5 text-slate-500"
      fill="none"
      stroke="currentColor"
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z"
      />
    </svg>
  );
}

function ConnectingSpinner() {
  return (
    <svg
      className="h-4 w-4 shrink-0 animate-spin text-[var(--pluto-500)] motion-reduce:animate-none"
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" fill="none" />
      <path
        className="opacity-75"
        fill="currentColor"
        d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
      />
    </svg>
  );
}

function useCompactViewport() {
  const [compact, setCompact] = useState(false);

  useEffect(() => {
    const query = window.matchMedia("(max-width: 639px)");
    const update = () => setCompact(query.matches);
    update();
    query.addEventListener?.("change", update);
    return () => query.removeEventListener?.("change", update);
  }, []);

  return compact;
}

export default function WalletSelector({
  networkPassphrase,
  onConnected,
}: WalletSelectorProps) {
  const t = useTranslations("walletSelector");
  const { providers, activeProvider, selectProvider } = useWallet();
  // Stable ids: checkout mounts one panel, and snapshot output stays deterministic.
  const headingId = "wallet-selector-title";
  const descriptionId = "wallet-selector-description";
  const listRef = useRef<HTMLUListElement>(null);
  const mountedRef = useRef(true);
  const connectingRef = useRef<string | null>(null);
  const compact = useCompactViewport();

  const [installed, setInstalled] = useState<Record<string, boolean>>({});
  const [connecting, setConnecting] = useState<string | null>(null);
  const [optimisticId, setOptimisticId] = useState<string | null>(null);
  const [rolledBackId, setRolledBackId] = useState<string | null>(null);
  const [wcUri, setWcUri] = useState<string | null>(null);
  const [wcError, setWcError] = useState<string | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const headingId = useId();
  const descriptionId = useId();
  const optionIdPrefix = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.all(
      providers.map(async (provider) => {
        try {
          const ok = await provider.isAvailable();
          return [provider.id, ok] as const;
        } catch {
          return [provider.id, false] as const;
        }
      }),
    ).then((entries) => {
      if (!cancelled && mountedRef.current) {
        setInstalled(Object.fromEntries(entries));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [providers]);

  if (activeProvider) return null;

  function getFriendlyErrorMessage(id: string, err: unknown) {
    const message = err instanceof Error ? err.message : String(err ?? "");
    const normalized = message.toLowerCase();

    if (
      normalized.includes("4001") ||
      normalized.includes("reject") ||
      normalized.includes("declin") ||
      normalized.includes("denied") ||
      normalized.includes("canceled") ||
      normalized.includes("cancelled")
    ) {
      return t("userRejected");
    }

    if (
      normalized.includes("project_id") ||
      normalized.includes("project id") ||
      normalized.includes("walletconnect is disabled") ||
      normalized.includes("pairing uri")
    ) {
      return t("walletConnectUnavailable");
    }

    if (
      normalized.includes("not installed") ||
      normalized.includes("not found") ||
      normalized.includes("extension")
    ) {
      return t("extensionNotFound");
    }

    if (
      normalized.includes("no stellar accounts") ||
      normalized.includes("public key") ||
      normalized.includes("session not established")
    ) {
      return t("noAccountFound");
    }

    return id === "walletconnect" ? t("walletConnectFailed") : t("connectionFailed");
  }

  function statusCopy(id: string, isWalletConnect: boolean, isInstalled: boolean, isChecking: boolean) {
    if (rolledBackId === id) return t("reverted");
    if (isChecking) return t("checkingAvailability");
    if (!isInstalled) return isWalletConnect ? t("noProjectId") : t("notInstalled");
    const subtitleKey = SUBTITLE_KEYS[id];
    return subtitleKey ? t(subtitleKey) : t("tapToConnect");
  }

  function publishError(id: string, message: string) {
    if (id === "walletconnect") {
      setWcError(message);
      setConnectError(null);
      setWcUri(null);
      return;
    }
    setConnectError(message);
    setWcError(null);
  }

  async function handleSelect(id: string) {
    if (!mountedRef.current || connectingRef.current) return;
    if (installed[id] !== true) return;

    connectingRef.current = id;
    toast.dismiss(WALLET_NETWORK_TOAST_ID);
    setConnectError(null);
    setWcError(null);
    setWcUri(null);
    setRolledBackId(null);
    setOptimisticId(id);
    setConnecting(id);

    try {
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        await Promise.resolve();
        throw new Error("offline");
      }

      if (id === "walletconnect") {
        const { uri, approval } = await connectWalletConnect(networkPassphrase);
        if (!mountedRef.current) return;
        setWcUri(uri);
        await approval;
        if (!mountedRef.current) return;
        setWcUri(null);
        setRolledBackId(null);
        selectProvider("walletconnect");
        onConnected();
        return;
      }

      const provider = providers.find((candidate) => candidate.id === id);
      if (!provider) throw new Error("Wallet provider not found");
      await provider.getPublicKey();
      if (!mountedRef.current) return;
      setRolledBackId(null);
      selectProvider(id);
      onConnected();
    } catch (err) {
      if (!mountedRef.current) return;
      if (isWalletNetworkFailure(err)) {
        setOptimisticId((current) => (current === id ? null : current));
        setConnecting((current) => (current === id ? null : current));
        setWcUri(null);
        setRolledBackId(id);
        const message = t("networkFailure");
        publishError(id, message);
        toast.error(message, {
          id: WALLET_NETWORK_TOAST_ID,
          description: t("networkFailureHint"),
        });
        return;
      }

      setOptimisticId((current) => (current === id ? null : current));
      setRolledBackId(null);
      publishError(id, getFriendlyErrorMessage(id, err));
    } finally {
      connectingRef.current = null;
      if (mountedRef.current) {
        setConnecting((current) => (current === id ? null : current));
        setOptimisticId((current) => (current === id ? null : current));
      }
    }
  }

  // What a screen reader is told while a connection is in progress. The Spinner inside the
  // button is hidden from assistive technology, so this live region carries the progress.
  const connectingProvider = providers.find((p) => p.id === connecting);
  const progressMessage = connectingProvider
    ? `${connectingProvider.id === "walletconnect" ? t("walletConnectWaiting") : t("connecting")} ${connectingProvider.name}`
    : "";

  return (
    <section
      aria-labelledby={headingId}
      aria-describedby={descriptionId}
      aria-busy={connecting !== null ? true : undefined}
      data-testid="wallet-selector"
      data-viewport={compact ? "compact" : "regular"}
      className="flex w-full max-w-full flex-col gap-4"
    >
      <div>
        <p id={headingId} className="text-sm font-bold text-[#0A0A0A]">{t("chooseWallet")}</p>
        <p id={descriptionId} className="mt-0.5 text-xs text-[#6B6B6B]">{t("description")}</p>
      </div>

      <div
        role="group"
        aria-labelledby={headingId}
        aria-describedby={descriptionId}
        className="flex flex-col gap-3"
      >
        {providers.map((p) => {
          const isWc = p.id === "walletconnect";
          const isConnecting = connecting === p.id;
          const isInstalled = installed[p.id] ?? false;
          const isDisabled = !isInstalled;
          const nameId = `${optionIdPrefix}-${p.id}-name`;
          const statusId = `${optionIdPrefix}-${p.id}-status`;

          return (
            <button
              key={p.id}
              type="button"
              // A wallet that is not installed stays focusable and says why it cannot be
              // used, instead of being skipped silently by keyboard and screen reader users.
              // It is inert, and the real `disabled` is kept for "another wallet is connecting".
              disabled={connecting !== null}
              aria-disabled={isDisabled ? true : undefined}
              onClick={isDisabled ? undefined : () => handleSelect(p.id)}
              aria-busy={isConnecting}
              aria-labelledby={nameId}
              aria-describedby={statusId}
              className="group relative flex h-16 w-full items-center gap-4 rounded-2xl border border-[#E8E8E8] bg-white px-5 text-left shadow-sm transition-[border-color,box-shadow,transform] duration-200 hover:-translate-y-px hover:border-[var(--pluto-400)] hover:shadow-[0_6px_22px_rgba(74,111,165,0.12)] active:translate-y-0 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pluto-300)] disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:pointer-events-none aria-disabled:opacity-40"
            >
              {/* Icon */}
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#E8E8E8] bg-[#F9F9F9] transition-colors duration-200 group-hover:border-[var(--pluto-200)] group-hover:bg-[var(--pluto-50)]">
                {ICONS[p.id] ?? (
                  <svg
                    className="h-4 w-4 shrink-0 text-[#C0C0C0] transition-colors duration-200 group-hover:text-[var(--pluto-500)] motion-reduce:transition-none"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                    focusable="false"
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                  </svg>
                )}
              </div>

              {/* Label */}
              <div className="flex flex-1 flex-col gap-0.5">
                {isConnecting ? (
                  <>
                    {/* The wallet's name stays available as the button's name while the
                        progress text is shown in its place. */}
                    <span id={nameId} className="sr-only">
                      {p.name}
                    </span>
                    <span
                      id={statusId}
                      className="flex items-center gap-2 text-sm font-bold text-[#0A0A0A]"
                    >
                      {/* Decorative: the Spinner has its own status role, which inside a
                          button would be read as part of the button's name. */}
                      <span aria-hidden="true">
                        <Spinner size="sm" />
                      </span>
                      {isWc ? t("walletConnectWaiting") : t("connecting")}
                    </span>
                  </>
                ) : (
                  <>
                    <span
                      id={nameId}
                      className="text-sm font-bold text-[#0A0A0A] transition-colors group-hover:text-[var(--pluto-600)]"
                    >
                      {p.name}
                    </span>
                    <span id={statusId} className="text-[10px] font-medium text-[#6B6B6B]">
                      {isDisabled
                        ? isWc
                          ? t("noProjectId")
                          : t("notInstalled")
                        : (SUBTITLES[p.id] ?? t("tapToConnect"))}
                    </span>
                  </>
                )}
              </div>

              {/* Arrow */}
              {!isConnecting && !isDisabled && (
                <svg
                  className="h-4 w-4 shrink-0 text-[#C0C0C0] transition-colors duration-200 group-hover:text-[var(--pluto-500)]"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                  focusable="false"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M9 5l7 7-7 7"
                  />
                </svg>
              )}
            </button>
          );
        })}
      </ul>

      {/* Tells screen reader users that a connection is in progress; the buttons'
          visible spinner is hidden from them. */}
      <p role="status" aria-live="polite" className="sr-only">
        {progressMessage}
      </p>

      {/* WalletConnect QR */}
      {wcUri && (
        <div
          className="flex flex-col items-center gap-3 rounded-2xl border border-[#E8E8E8] bg-[#F9F9F9] p-6"
          role="group"
          aria-label={t("scanTitle")}
        >
          <p className="text-center text-xs font-bold uppercase tracking-widest text-[#6B6B6B]">
            {t("scanTitle")}
          </p>
          <div className="rounded-xl bg-white p-3 shadow-[0_4px_20px_rgba(0,0,0,0.05)] border border-[#E8E8E8]">
            <LazyQRCodeSVG
              value={wcUri}
              size={qrSize}
              level="M"
              fgColor="#0A0A0A"
              bgColor="#ffffff"
              title={t("scanTitle")}
            />
          </div>
          <p className="max-w-xs text-center text-xs font-medium leading-relaxed text-[#6B6B6B]">
            {t("scanDescription")}
          </p>
        </div>
      )}

      {errorMessage && (
        <div
          className="rounded-xl border border-red-200 bg-red-50 p-3 text-center text-sm font-medium leading-relaxed text-red-800"
          role="alert"
        >
          {errorMessage}
        </div>
      )}

      {installed.freighter === false && (
        <a
          href="https://freighter.app"
          target="_blank"
          rel="noopener noreferrer"
          className="text-center text-[10px] font-bold uppercase tracking-widest text-[var(--pluto-500)] transition-colors duration-150 hover:text-[var(--pluto-700)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pluto-300)]"
        >
          Don&apos;t have Freighter? Install it →{" "}
          <span className="sr-only">(opens in a new tab)</span>
        </a>
      )}
    </section>
  );
}
