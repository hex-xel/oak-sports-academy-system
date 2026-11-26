"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";

/** Reloads the current Admin view while preserving its filters and pagination. */
export function AdminRetryView({ label }: { label: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return <button type="button" className="secondary" disabled={pending}
    onClick={() => startTransition(() => router.refresh())}>
    {pending ? "Retrying…" : label}
  </button>;
}
