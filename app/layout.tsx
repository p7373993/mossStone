import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "MOSS & STONE — 브라우저 복셀 생존",
  description: "채집하고, 만들고, 첫 밤을 견디는 브라우저 복셀 생존 게임.",
  icons: {
    icon: "/favicon.svg",
    shortcut: "/favicon.svg",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="ko">
      <body>{children}</body>
    </html>
  );
}
