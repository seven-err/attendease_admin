"use client";

import { Button } from "@/components/ui/Button";

export default function ErrorPage({
  unstable_retry,
}: {
  error: Error & { digest?: string };
  unstable_retry: () => void;
}) {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-background px-6">
      <div className="card w-full max-w-md space-y-4 p-8" role="alert">
        <h1 className="text-xl font-bold">Unable to load this page</h1>
        <p className="text-sm text-text-secondary">
          We couldn&apos;t load the page data. Check your connection and try again.
        </p>
        <Button onClick={() => unstable_retry()}>Try again</Button>
      </div>
    </main>
  );
}
