import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import "./globals.css";

const TITLE = "MOSS & STONE — 브라우저 복셀 생존";
const DESCRIPTION =
  "채집하고, 만들고, 첫 밤을 견디는 오리지널 브라우저 복셀 생존 게임.";
const SOCIAL_ALT = "새벽 숲을 탐험하는 MOSS & STONE 복셀 생존 게임 장면";
const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?$/i;
const FALLBACK_ORIGIN = "http://localhost";

export const viewport: Viewport = {
  themeColor: "#18221b",
  colorScheme: "dark",
};

function firstHeaderValue(value: string | null): string {
  return value?.split(",", 1)[0]?.trim() ?? "";
}

function requestOrigin(requestHeaders: Awaited<ReturnType<typeof headers>>): string {
  const host =
    firstHeaderValue(requestHeaders.get("x-forwarded-host")) ||
    firstHeaderValue(requestHeaders.get("host"));

  if (!host) return FALLBACK_ORIGIN;

  const forwardedProtocol = firstHeaderValue(
    requestHeaders.get("x-forwarded-proto"),
  ).toLowerCase();
  const fallbackProtocol = LOCAL_HOST.test(host) ? "http" : "https";
  const protocol =
    forwardedProtocol === "http" || forwardedProtocol === "https"
      ? forwardedProtocol
      : fallbackProtocol;

  try {
    const url = new URL(`${protocol}://${host}`);
    const hasUnexpectedParts =
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash;

    return hasUnexpectedParts ? FALLBACK_ORIGIN : url.origin;
  } catch {
    return FALLBACK_ORIGIN;
  }
}

export async function generateMetadata(): Promise<Metadata> {
  const metadataBase = new URL(requestOrigin(await headers()));

  return {
    metadataBase,
    title: TITLE,
    description: DESCRIPTION,
    alternates: { canonical: "/" },
    openGraph: {
      type: "website",
      locale: "ko_KR",
      siteName: "MOSS & STONE",
      url: "/",
      title: TITLE,
      description: DESCRIPTION,
      images: [
        {
          url: "/og.png",
          width: 1672,
          height: 941,
          alt: SOCIAL_ALT,
        },
      ],
    },
    twitter: {
      card: "summary_large_image",
      title: TITLE,
      description: DESCRIPTION,
      images: [{ url: "/og.png", alt: SOCIAL_ALT }],
    },
  };
}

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
