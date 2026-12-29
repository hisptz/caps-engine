import { parseFragment, type DefaultTreeAdapterMap, type ParserError } from "parse5";

// ============================================================
// Template checks and what a template needs.
//
// A template is HTML with <bulletin-block> elements where generated content goes. CAPS renders
// that HTML, so it checks it on every save: errors block the save, warnings are saved with the
// version and shown again at certification. It also works out, from the blocks, what the
// template needs from a programme (`requires`), which is checked when a programme links it.
// Pure: no database, no DHIS2.
// ============================================================

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

export type CheckItem = { line: number; severity: "error" | "warning"; message: string };

export type TemplateBlock = {
  type: BlockType;
  /** The block's attributes as written, e.g. { data: "Cases", compare: "previous" } */
  attributes: Record<string, string>;
  line: number;
};

export type TemplateRequires = {
  /** Has prediction blocks: the programme must link it to a prediction setup */
  prediction: boolean;
  /** Data names the programme must map (observedData, or the prediction setup for CHAP) */
  data: string[];
  /** Saved DHIS2 visualizations and maps it shows, by ID */
  visualizations: string[];
  maps: string[];
};

export type TemplateCheckResult = {
  errors: CheckItem[];
  warnings: CheckItem[];
  blocks: TemplateBlock[];
  requires: TemplateRequires;
};

export const BLOCK_TYPES = [
  "header",
  "footer",
  "summary-cards",
  "executive-summary",
  "free-text",
  "chart",
  "trend-chart",
  "table",
  "map",
  "figure",
  "forecast-chart",
  "situation-chart",
  "seasonal-outlook",
  "district-risk",
  "risk-map",
  "actions",
] as const;
export type BlockType = (typeof BLOCK_TYPES)[number];

export const REQUIRED_BLOCKS: BlockType[] = ["header", "executive-summary", "actions"];

/** Blocks that read the accepted CHAP run and its alert decisions */
const PREDICTION_BLOCKS = new Set<BlockType>([
  "forecast-chart",
  "situation-chart",
  "district-risk",
  "risk-map",
]);

/** Summary cards and what each needs */
const SUMMARY_CARDS: Record<string, { prediction?: true; data?: string }> = {
  median: { prediction: true },
  "above-alarm": { prediction: true },
  "cases-last": { data: "Cases" },
  change: { data: "Cases" },
};

/** Windows a trend chart covers, up to the bulletin period */
const TREND_PERIODS = ["LAST_12_MONTHS", "LAST_6_MONTHS"];

/** Width of the A4 content area, in CSS pixels */
export const A4_CONTENT_WIDTH_PX = 718;

const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);
/** Elements whose end tag HTML lets you leave out */
const OPTIONAL_END_TAG = new Set([
  "p",
  "li",
  "dt",
  "dd",
  "option",
  "optgroup",
  "tr",
  "td",
  "th",
  "thead",
  "tbody",
  "tfoot",
  "colgroup",
  "caption",
  "rt",
  "rp",
  "html",
  "head",
  "body",
]);

const isElement = (node: Node): node is Element => "tagName" in node;

function children(node: Node): Node[] {
  const own = "childNodes" in node ? (node.childNodes as Node[]) : [];
  // <template> keeps its children in a separate fragment
  const content =
    isElement(node) && node.tagName === "template"
      ? (node as unknown as { content: Node }).content
      : null;
  return content ? [...own, ...children(content)] : own;
}

function* elements(node: Node): Generator<Element> {
  for (const child of children(node)) {
    if (isElement(child)) {
      yield child;
      yield* elements(child);
    }
  }
}

const lineOf = (node: Element) => node.sourceCodeLocation?.startLine ?? 1;
const attr = (node: Element, name: string) => node.attrs.find((a) => a.name === name)?.value;
const textOf = (node: Node): string =>
  children(node)
    .map((child) => ("value" in child && child.nodeName === "#text" ? child.value : textOf(child)))
    .join("");

/** 1-based line of a character offset */
function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i++) if (source[i] === "\n") line++;
  return line;
}

const splitList = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

/** Widths written in px in a style attribute or a width attribute */
function widthsPx(node: Element): number[] {
  const widths: number[] = [];
  const style = attr(node, "style");
  if (style) {
    for (const match of style.matchAll(/(?:^|;)\s*(?:min-)?width\s*:\s*([\d.]+)px/gi)) {
      widths.push(Number(match[1]));
    }
  }
  const width = attr(node, "width");
  if (width && /^\d+(\.\d+)?(px)?$/.test(width.trim())) widths.push(parseFloat(width));
  return widths;
}

function checkWellFormed(
  html: string,
  root: Node,
  errors: CheckItem[],
  parseErrors: ParserError[]
) {
  for (const error of parseErrors) {
    errors.push({
      line: error.startLine,
      severity: "error",
      message: `HTML not well formed: ${error.code.replaceAll("-", " ")}`,
    });
  }

  const endTagOffsets = new Set<number>();
  for (const node of elements(root)) {
    const location = node.sourceCodeLocation;
    if (!location) continue; // made up by the parser, e.g. an implied <tbody>
    if (location.endTag) {
      endTagOffsets.add(location.endTag.startOffset);
    } else if (!VOID_ELEMENTS.has(node.tagName) && !OPTIONAL_END_TAG.has(node.tagName)) {
      errors.push({
        line: location.startLine,
        severity: "error",
        message: `HTML not well formed: <${node.tagName}> is never closed`,
      });
    }
  }

  // End tags that close nothing: blank out comments and raw-text contents first, keeping offsets
  const masked = html
    .replace(/<!--[\s\S]*?-->/g, (match) => " ".repeat(match.length))
    .replace(
      /(<(style|script|textarea|title)\b[^>]*>)([\s\S]*?)(?=<\/\2\s*>)/gi,
      (_m, open: string, _tag: string, body: string) => open + " ".repeat(body.length)
    );
  for (const match of masked.matchAll(/<\/([A-Za-z][\w-]*)\s*>/g)) {
    const tag = match[1]!.toLowerCase();
    if (!endTagOffsets.has(match.index) && !OPTIONAL_END_TAG.has(tag)) {
      errors.push({
        line: lineAt(html, match.index),
        severity: "error",
        message: `HTML not well formed: </${tag}> closes nothing`,
      });
    }
  }
}

function readBlock(node: Element, errors: CheckItem[], requires: Sets): TemplateBlock | null {
  const line = lineOf(node);
  const type = attr(node, "type");
  if (!type) {
    errors.push({ line, severity: "error", message: "bulletin-block without a type" });
    return null;
  }
  if (!(BLOCK_TYPES as readonly string[]).includes(type)) {
    errors.push({ line, severity: "error", message: `Unknown bulletin-block type "${type}"` });
    return null;
  }
  const blockType = type as BlockType;
  const attributes = Object.fromEntries(
    node.attrs.filter((a) => a.name !== "type").map((a) => [a.name, a.value])
  );
  const need = (name: string) => {
    const value = attributes[name]?.trim();
    if (!value) {
      errors.push({
        line,
        severity: "error",
        message: `${blockType} block needs a ${name} attribute`,
      });
    }
    return value;
  };

  if (PREDICTION_BLOCKS.has(blockType)) requires.prediction = true;

  switch (blockType) {
    case "summary-cards": {
      const cards = splitList(need("cards"));
      for (const card of cards) {
        const needs = SUMMARY_CARDS[card];
        if (!needs) {
          errors.push({
            line,
            severity: "error",
            message: `Unknown summary card "${card}" (use ${Object.keys(SUMMARY_CARDS).join(", ")})`,
          });
          continue;
        }
        if (needs.prediction) requires.prediction = true;
        if (needs.data) requires.data.add(needs.data);
      }
      break;
    }
    case "figure": {
      const data = need("data");
      if (data) requires.data.add(data);
      break;
    }
    // Draws the programme's own mapped data, unlike "chart", which shows a saved visualization
    case "trend-chart": {
      splitList(need("data")).forEach((name) => requires.data.add(name));
      const { display, pe } = attributes;
      if (display && display !== "bar" && display !== "line") {
        errors.push({
          line,
          severity: "error",
          message: "trend-chart block: display must be bar or line",
        });
      }
      if (pe && !TREND_PERIODS.includes(pe)) {
        errors.push({
          line,
          severity: "error",
          message: `trend-chart block: pe must be ${TREND_PERIODS.join(" or ")}`,
        });
      }
      break;
    }
    case "chart":
    case "table": {
      const visualization = need("visualization");
      if (visualization) requires.visualizations.add(visualization);
      const ou = attributes["ou"];
      if (ou && ou !== "bulletin" && ou !== "children") {
        errors.push({
          line,
          severity: "error",
          message: `${blockType} block: ou must be bulletin or children`,
        });
      }
      break;
    }
    case "map": {
      const map = need("map");
      if (map) requires.maps.add(map);
      break;
    }
    case "seasonal-outlook": {
      for (const climate of splitList(need("climate"))) {
        requires.data.add(`${climate} · forecast`);
        requires.data.add(`${climate} · outlook class`);
      }
      break;
    }
    case "situation-chart": {
      const bands = attributes["bands"];
      if (bands && bands !== "q25-q75" && bands !== "bounds") {
        errors.push({
          line,
          severity: "error",
          message: "situation-chart block: bands must be q25-q75 or bounds",
        });
      }
      break;
    }
    case "risk-map": {
      const unknown = splitList(attributes["show"]).filter(
        (s) => !["alert", "watch", "normal"].includes(s)
      );
      if (unknown.length > 0) {
        errors.push({
          line,
          severity: "error",
          message: `risk-map block: unknown show value ${unknown.join(", ")}`,
        });
      }
      break;
    }
    case "free-text": {
      for (const name of ["min-words", "max-words"]) {
        const value = attributes[name];
        if (value !== undefined && !/^\d+$/.test(value)) {
          errors.push({
            line,
            severity: "error",
            message: `free-text block: ${name} must be a whole number`,
          });
        }
      }
      break;
    }
    default:
      break;
  }
  return { type: blockType, attributes, line };
}

type Sets = {
  prediction: boolean;
  data: Set<string>;
  visualizations: Set<string>;
  maps: Set<string>;
};

/** Checks a template's HTML and works out its blocks and what it needs. */
export function checkTemplateHtml(html: string): TemplateCheckResult {
  const errors: CheckItem[] = [];
  const warnings: CheckItem[] = [];
  const parseErrors: ParserError[] = [];
  const root = parseFragment(html, {
    sourceCodeLocationInfo: true,
    onParseError: (error) => parseErrors.push(error),
  }) as unknown as Node;

  checkWellFormed(html, root, errors, parseErrors);

  const sets: Sets = {
    prediction: false,
    data: new Set(),
    visualizations: new Set(),
    maps: new Set(),
  };
  const blocks: TemplateBlock[] = [];
  let styles = 0;

  for (const node of elements(root)) {
    const line = lineOf(node);
    const tag = node.tagName;

    for (const { name } of node.attrs) {
      if (/^on/i.test(name)) {
        errors.push({
          line,
          severity: "error",
          message: `Event handler ${name} on <${tag}> is not allowed`,
        });
      }
      if (name === "formaction") {
        errors.push({ line, severity: "error", message: "Form actions are not allowed" });
      }
    }
    const style = attr(node, "style");
    if (style && /@import/i.test(style)) {
      errors.push({ line, severity: "error", message: "@import is not allowed" });
    }

    switch (tag) {
      case "script":
        errors.push({ line, severity: "error", message: "Script elements are not allowed" });
        break;
      case "style":
        styles += 1;
        if (styles === 2) {
          errors.push({
            line,
            severity: "error",
            message: "Use one style element; this is a second one",
          });
        }
        if (/@import/i.test(textOf(node))) {
          errors.push({ line, severity: "error", message: "@import is not allowed" });
        }
        break;
      case "link":
        if (/stylesheet/i.test(attr(node, "rel") ?? "")) {
          errors.push({
            line,
            severity: "error",
            message: "Linked stylesheets are not allowed; put styles in the style element",
          });
        }
        break;
      case "form":
        if (attr(node, "action") !== undefined) {
          errors.push({ line, severity: "error", message: "Form actions are not allowed" });
        }
        break;
      case "img": {
        const src = attr(node, "src") ?? "";
        if (src && !src.startsWith("data:")) {
          warnings.push({
            line,
            severity: "warning",
            message:
              "Image loaded from another host; embed it in the HTML (data URI) so the PDF does not depend on that host",
          });
        }
        break;
      }
      case "bulletin-block": {
        const block = readBlock(node, errors, sets);
        if (block) blocks.push(block);
        break;
      }
      default:
        break;
    }

    if (widthsPx(node).some((width) => width > A4_CONTENT_WIDTH_PX)) {
      warnings.push({
        line,
        severity: "warning",
        message: `<${tag}> is wider than the A4 content width (${A4_CONTENT_WIDTH_PX} px)`,
      });
    }
  }

  for (const required of REQUIRED_BLOCKS) {
    if (!blocks.some((block) => block.type === required)) {
      errors.push({ line: 1, severity: "error", message: `Required block missing: ${required}` });
    }
  }

  const byLine = (a: CheckItem, b: CheckItem) => a.line - b.line;
  return {
    errors: errors.sort(byLine),
    warnings: warnings.sort(byLine),
    blocks,
    requires: {
      prediction: sets.prediction,
      data: [...sets.data],
      visualizations: [...sets.visualizations],
      maps: [...sets.maps],
    },
  };
}

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
