import { env } from "@/shared/utils/env.ts";

const TIMEOUT_MS = 60_000;

export type PageSettings = { orientation: string };

/** Renders self-contained HTML as an A4 PDF through Gotenberg (headless Chromium). */
export async function renderPdf(
  html: string,
  page: PageSettings
): Promise<{ pdf: Buffer<ArrayBuffer>; pages: number }> {
  if (!env.PDF_RENDERER_URL) throw new Error("No PDF renderer is set up (PDF_RENDERER_URL)");
  const form = new FormData();
  form.append("files", new Blob([html], { type: "text/html" }), "index.html");
  form.append("paperWidth", "210mm");
  form.append("paperHeight", "297mm");
  for (const side of ["Top", "Bottom", "Left", "Right"]) form.append(`margin${side}`, "10mm");
  form.append("landscape", String(page.orientation === "LANDSCAPE"));
  form.append("printBackground", "true");

  const response = await fetch(new URL("/forms/chromium/convert/html", env.PDF_RENDERER_URL), {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`The PDF renderer answered HTTP ${response.status}: ${await response.text()}`);
  }
  const pdf = Buffer.from(await response.arrayBuffer());
  return { pdf, pages: pdf.toString("latin1").match(/\/Type\s*\/Page\b/g)?.length ?? 0 };
}

export async function pdfRendererStatus(): Promise<"OK" | "UNAVAILABLE" | "NOT_CONFIGURED"> {
  if (!env.PDF_RENDERER_URL) return "NOT_CONFIGURED";
  const response = await fetch(new URL("/health", env.PDF_RENDERER_URL), {
    signal: AbortSignal.timeout(5_000),
  }).catch(() => null);
  return response?.ok ? "OK" : "UNAVAILABLE";
}
