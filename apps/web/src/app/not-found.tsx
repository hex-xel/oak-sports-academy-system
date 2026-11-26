import Link from "next/link";

/**
 * App Router 404 page.
 *
 * Kept minimal and static to ensure reliable production prerendering/build output.
 */
export default function NotFound(): React.JSX.Element {
  return (
    <main style={{ padding: 24, fontFamily: "Poppins, Arial, sans-serif" }}>
      <h1>Page not found</h1>
      <p>The page you requested could not be found.</p>
      <p>
        <Link href="/login">Go to Admin login</Link>
      </p>
    </main>
  );
}
