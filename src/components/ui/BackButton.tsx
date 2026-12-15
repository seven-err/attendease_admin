"use client";

import { useRouter } from "next/navigation";
import { ArrowLeft } from "lucide-react";

type BackButtonProps = {
  fallbackHref?: string;
  className?: string;
  label?: string;
};

export function BackButton({
  fallbackHref = "/dashboard",
  className = "btn btn-secondary",
  label = "Go Back",
}: BackButtonProps) {
  const router = useRouter();

  function handleClick() {
    if (typeof window !== "undefined" && window.history.length > 1) {
      router.back();
    } else {
      router.push(fallbackHref);
    }
  }

  return (
    <button type="button" onClick={handleClick} className={className}>
      <ArrowLeft className="size-4 shrink-0" aria-hidden />
      <span>{label}</span>
    </button>
  );
}
