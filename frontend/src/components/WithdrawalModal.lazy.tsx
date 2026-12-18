/**
 * Lazy-loaded WithdrawalModal
 * Issue #1674: Optimize bundle footprint and code splitting via dynamic imports for Withdrawal Request Modal
 *
 * Provides dynamic import wrapper to reduce the initial bundle size
 * when the withdrawal modal is not immediately needed.
 */

"use client";

import dynamic from "next/dynamic";
import type { ComponentType } from "react";

export function WithdrawalModalSkeleton() {
  return (
    <div
      data-testid="withdrawal-modal-skeleton"
      className="fixed inset-0 z-[100] flex items-end sm:items-center justify-center p-0 sm:p-4"
      role="status"
      aria-label="Loading withdrawal modal…"
    >
      <div className="absolute inset-0 bg-black/80" />
      <div className="relative w-full max-w-2xl rounded-t-3xl sm:rounded-3xl border-t sm:border border-white/10 bg-black/90 p-8">
        <div className="animate-pulse space-y-4">
          <div className="h-6 w-40 rounded bg-white/10" />
          <div className="h-4 w-64 rounded bg-white/5" />
          <div className="h-20 rounded bg-white/5" />
          <div className="h-12 rounded bg-white/5" />
        </div>
      </div>
    </div>
  );
}

const WithdrawalModalComponent = dynamic(
  () => import("./WithdrawalModal"),
  {
    loading: () => <WithdrawalModalSkeleton />,
    ssr: false,
  }
) as ComponentType<{ isOpen: boolean; onClose: () => void }>;

export default WithdrawalModalComponent;
