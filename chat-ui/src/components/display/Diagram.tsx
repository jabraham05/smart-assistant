"use client";

import { useEffect, useId, useState } from "react";

// Mermaid diagram component for Amy's Display. Mermaid is loaded only when
// a diagram is actually on screen (it's large - no reason for the ambient
// page to carry it otherwise). securityLevel "strict" means no click
// handlers or HTML labels execute - event-bus also strips such directives
// before they're stored (display/schema.ts), so this is belt and braces.

let initialized: Promise<typeof import("mermaid").default> | null = null;

function loadMermaid() {
  if (!initialized) {
    initialized = import("mermaid").then(({ default: mermaid }) => {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: "base",
        fontFamily: "var(--font-geist-sans), ui-sans-serif, system-ui, sans-serif",
        themeVariables: {
          darkMode: true,
          background: "#121216",
          primaryColor: "#1e1e26",
          primaryBorderColor: "#4f46e5",
          primaryTextColor: "#f4f4f5",
          secondaryColor: "#18181b",
          tertiaryColor: "#18181b",
          lineColor: "#a1a1aa",
          textColor: "#e4e4e7",
          edgeLabelBackground: "#121216",
          clusterBkg: "#16161c",
          clusterBorder: "#3f3f46",
          fontSize: "18px",
        },
        flowchart: { curve: "basis", padding: 16, nodeSpacing: 40, rankSpacing: 56 },
      });
      return mermaid;
    });
  }
  return initialized;
}

export function Diagram({ source }: { source: string }) {
  const id = `amy-diagram-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    loadMermaid()
      .then((mermaid) => mermaid.render(id, source))
      .then(({ svg: out }) => {
        if (!cancelled) {
          setSvg(out);
          setFailed(false);
        }
      })
      .catch(() => {
        // Mermaid leaves an error element in <body> on a parse failure.
        document.getElementById(`d${id}`)?.remove();
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [id, source]);

  if (failed) {
    return <pre className="whitespace-pre-wrap font-mono text-base text-zinc-400">{source}</pre>;
  }
  if (!svg) return <p className="text-lg text-zinc-600">Drawing…</p>;
  return (
    <div
      className="flex min-h-0 flex-1 items-center justify-center [&_svg]:h-auto [&_svg]:max-h-[68vh] [&_svg]:w-full [&_svg]:!max-w-full"
      // Output of mermaid.render with securityLevel "strict" (sanitized SVG).
      // Mermaid pins an inline max-width at its natural size - overridden so
      // the diagram scales up to fill the card on a wall screen.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
