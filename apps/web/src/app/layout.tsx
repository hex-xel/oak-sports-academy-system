import type { Metadata } from "next";
import { Poppins } from "next/font/google";
import "./globals.css";

/**
 * Configure Poppins typeface from Google Fonts matching docs/design/web/sticker-sheet/.
 * Weights 400 (Regular), 500 (Medium), 600 (SemiBold), 700 (Bold), and 800 (ExtraBold).
 */
const poppins = Poppins({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700", "800"],
  display: "swap",
  variable: "--font-poppins",
});

/** Global metadata applied to every page in the Admin web shell. */
export const metadata: Metadata = {
  title: "Oak Sports Academy — Admin",
  description: "Administrator portal for Oak Sports Academy registration management.",
};

/**
 * Root layout wrapping all pages in the Admin web shell.
 * Provides baseline HTML structure, Poppins font loading, and approved design tokens.
 */
export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <html lang="en" className={poppins.variable}>
      <head>
        {process.env["OAK_OFFLINE"] !== "1" && <>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600;700;800&display=swap"
          rel="stylesheet"
        />
        </>}
      </head>
      <body className={poppins.className}>{children}</body>
    </html>
  );
}
