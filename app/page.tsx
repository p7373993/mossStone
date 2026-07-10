import type { Metadata } from "next";
import { GameShell } from "./components/GameShell";

export const metadata: Metadata = {
  title: "MOSS & STONE — 브라우저 복셀 생존",
  description: "채집하고, 만들고, 첫 밤을 견디는 브라우저 복셀 생존 게임.",
};

export default function Home() {
  return <GameShell />;
}
