import type { Metadata, Viewport } from "next";
import {
  Bricolage_Grotesque,
  DM_Sans,
  JetBrains_Mono,
} from "next/font/google";
import "./globals.css";

const bricolage = Bricolage_Grotesque({
  variable: "--font-bricolage",
  subsets: ["latin"],
  weight: ["500", "600", "700", "800"],
  display: "swap",
});

const dmSans = DM_Sans({
  variable: "--font-dm-sans",
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  variable: "--font-jetbrains-mono",
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  display: "swap",
});

export const metadata: Metadata = {
  title: "TapYeti | Tap. Authorize. Pay.",
  description:
    "Contactless NFC and QR merchant payments built on Celo. Review every payment clearly and authorize directly from your wallet.",
  applicationName: "TapYeti",
  openGraph: {
    title: "TapYeti | Tap. Authorize. Pay.",
    description:
      "The art of the tap. NFC-powered merchant payments with explicit customer wallet authorization on Celo.",
    type: "website",
  },
};

export const viewport: Viewport = {
  themeColor: "#0B162C",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${bricolage.variable} ${dmSans.variable} ${jetbrainsMono.variable} min-h-full antialiased`}
    >
      <body className="min-h-full bg-ivory text-navy selection:bg-citron selection:text-navy">
        {children}
      </body>
    </html>
  );
}
