"use client";

/**
 * Global error boundary for the Admin web app.
 *
 * Required to include html/body because it replaces the root layout when active.
 * Kept minimal and dependency-free to avoid rendering issues during build/prerender.
 */
export default function GlobalError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}): React.JSX.Element {
  return (
    <html lang="en">
      <body>
        <main style={{ padding: 24, fontFamily: "Arial, sans-serif" }}>
          <h1>Something went wrong</h1>
          <p>Please try again. If the problem continues, contact the system administrator.</p>
          <button type="button" onClick={() => reset()}>
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
