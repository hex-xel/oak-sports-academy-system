import { LoginForm } from "@/components/admin/LoginForm";

/**
 * Administrator Login Page.
 *
 * Layout: centred card on a plain paper background.
 * The card has a solid forest header (the brand colour), the official
 * shield crest, the academy name, and the login form below.
 *
 * Design decisions deliberately kept restrained:
 * - No gradient background — plain var(--paper) lets the card read clearly.
 * - No glow or drop-shadow filters on the crest — it is a logo, not an ornament.
 * - No decorative dot badges — "Administrator Portal" is a plain text label.
 * - Card shadow is small and muted so the page doesn't feel theatrical.
 */
export default function LoginPage(): React.JSX.Element {
  return (
    <div
      style={{
        minHeight: "100vh",
        display: "flex",
        flexDirection: "column",
        justifyContent: "center",
        alignItems: "center",
        padding: "32px 16px",
        background: "var(--paper)",
      }}
    >
      {/* ── Login card ── */}
      <div
        style={{
          width: "100%",
          maxWidth: "440px",
          borderRadius: "16px",
          /* One modest shadow — enough to lift the card off the page */
          boxShadow: "0 1px 3px rgba(0,0,0,0.08), 0 8px 24px rgba(11, 48, 38, 0.1)",
          overflow: "hidden",
          background: "var(--card)",
          border: "1px solid var(--line)",
        }}
      >
        {/* ── Forest header with crest + name ── */}
        {/*
         * Solid forest colour, not a gradient — gradients on a header this small
         * just add noise. The gold border-bottom provides the accent beat.
         */}
        <div
          style={{
            textAlign: "center",
            background: "var(--forest)",
            color: "white",
            padding: "32px 28px 24px",
            borderBottom: "2px solid var(--gold)",
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- static public asset */}
          <img
            src="/images/oak-sports-academy-logo.png"
            alt="Oak Sports Academy crest"
            style={{
              width: "80px",
              height: "80px",
              objectFit: "contain",
              display: "block",
              margin: "0 auto 14px",
            }}
          />
          <p
            style={{
              margin: "0 0 4px",
              fontSize: "18px",
              fontWeight: 700,
              color: "white",
              letterSpacing: "-0.01em",
            }}
          >
            Oak Sports Academy
          </p>
          {/* Plain text label — no pill, no dot */}
          <p
            style={{
              margin: 0,
              fontSize: "12px",
              fontWeight: 600,
              letterSpacing: "0.08em",
              textTransform: "uppercase",
              color: "rgba(212, 175, 55, 0.85)",
            }}
          >
            Administrator Portal
          </p>
        </div>

        {/* ── Form area ── */}
        <div style={{ padding: "28px" }}>
          <LoginForm />
        </div>
      </div>

      {/* ── Below-card attribution ── */}
      <p
        style={{
          marginTop: "20px",
          fontSize: "12px",
          color: "var(--muted)",
          textAlign: "center",
        }}
      >
        Oak Sports Academy · McKinley, Taguig City
      </p>
    </div>
  );
}
