import type { Metadata } from "next";
import { DisplayScreen } from "@/components/display/DisplayScreen";

// Amy's Display - the full-screen ambient page the Raspberry Pi opens in a
// kiosk browser (docs/amy-display.md). Amy decides what's on it; this page
// only renders. Auth: a normal session, or the read-only display token
// (see proxy.ts).
export const metadata: Metadata = { title: "Amy · Display" };

export default function DisplayPage() {
  return <DisplayScreen />;
}
