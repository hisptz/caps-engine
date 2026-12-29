import { describe, expect, it } from "vitest";
import { checkTemplateHtml, sha256 } from "@/shared/bulletin/templateChecks.ts";
import { STARTER_HTML, STARTERS } from "@/shared/bulletin/starterTemplates.ts";

const REQUIRED = `<bulletin-block type="header"></bulletin-block>
<bulletin-block type="executive-summary"></bulletin-block>
<bulletin-block type="actions"></bulletin-block>`;

const wrap = (body: string) => `<article>\n${REQUIRED}\n${body}\n</article>`;
const messages = (items: { message: string }[]) => items.map((item) => item.message);

describe("checkTemplateHtml", () => {
  it.each(STARTERS)("accepts the %s starter layout", (starter) => {
    const result = checkTemplateHtml(STARTER_HTML[starter]);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it("works out what the prediction starter needs", () => {
    const { requires, blocks } = checkTemplateHtml(STARTER_HTML.PREDICTION);
    expect(blocks).toHaveLength(9);
    expect(requires.prediction).toBe(true);
    expect(requires.data).toEqual(["Cases"]);
  });

  it("the routine starter needs no prediction", () => {
    const { requires } = checkTemplateHtml(STARTER_HTML.ROUTINE);
    expect(requires.prediction).toBe(false);
    expect(requires.data.sort()).toEqual(["Alert threshold", "Cases"]);
  });

  it("collects saved visualizations and maps", () => {
    const { requires, errors } = checkTemplateHtml(
      wrap(`<bulletin-block type="chart" visualization="nfC2a8KqP3L" ou="children" pe="LAST_12_MONTHS"></bulletin-block>
<bulletin-block type="map" map="mApAbcdEf12"></bulletin-block>
<bulletin-block type="figure" data="Reporting rate" compare="previous"></bulletin-block>`)
    );
    expect(errors).toEqual([]);
    expect(requires).toEqual({
      prediction: false,
      data: ["Reporting rate"],
      visualizations: ["nfC2a8KqP3L"],
      maps: ["mApAbcdEf12"],
    });
  });

  it("a trend chart needs the data names it draws, not a visualization", () => {
    const { requires, errors } = checkTemplateHtml(
      wrap(
        `<bulletin-block type="trend-chart" data="Cases, Alert threshold" display="bar" pe="LAST_6_MONTHS"></bulletin-block>`
      )
    );
    expect(errors).toEqual([]);
    expect(requires).toEqual({
      prediction: false,
      data: ["Cases", "Alert threshold"],
      visualizations: [],
      maps: [],
    });
  });

  it("reports trend chart settings it cannot draw", () => {
    const { errors } = checkTemplateHtml(
      wrap(`<bulletin-block type="trend-chart" display="pie" pe="LAST_WEEK"></bulletin-block>`)
    );
    expect(messages(errors)).toEqual([
      "trend-chart block needs a data attribute",
      "trend-chart block: display must be bar or line",
      "trend-chart block: pe must be LAST_12_MONTHS or LAST_6_MONTHS",
    ]);
  });

  it("reports missing required blocks", () => {
    const { errors } = checkTemplateHtml(
      `<article><bulletin-block type="header"></bulletin-block></article>`
    );
    expect(messages(errors)).toEqual([
      "Required block missing: executive-summary",
      "Required block missing: actions",
    ]);
  });

  it("refuses scripts, event handlers, form actions, linked stylesheets and @import", () => {
    const { errors } = checkTemplateHtml(
      wrap(`<script>alert(1)</script>
<img src="data:image/png;base64,AAAA" onerror="x()">
<form action="https://example.org"></form>
<link rel="stylesheet" href="https://example.org/a.css">
<style>@import url(x.css);</style>`)
    );
    expect(messages(errors)).toEqual([
      "Script elements are not allowed",
      "Event handler onerror on <img> is not allowed",
      "Form actions are not allowed",
      "Linked stylesheets are not allowed; put styles in the style element",
      "@import is not allowed",
    ]);
  });

  it("allows one style element", () => {
    const { errors } = checkTemplateHtml(wrap(`<style>a{}</style>\n<style>b{}</style>`));
    expect(errors).toEqual([
      { line: 6, severity: "error", message: "Use one style element; this is a second one" },
    ]);
  });

  it("reports unknown block types, cards and missing attributes with their lines", () => {
    const { errors } = checkTemplateHtml(
      wrap(`<bulletin-block type="weather"></bulletin-block>
<bulletin-block type="summary-cards" cards="median,rainfall"></bulletin-block>
<bulletin-block type="figure"></bulletin-block>`)
    );
    expect(errors).toEqual([
      { line: 5, severity: "error", message: 'Unknown bulletin-block type "weather"' },
      {
        line: 6,
        severity: "error",
        message: 'Unknown summary card "rainfall" (use median, above-alarm, cases-last, change)',
      },
      { line: 7, severity: "error", message: "figure block needs a data attribute" },
    ]);
  });

  it("reports HTML that is not well formed", () => {
    const { errors } = checkTemplateHtml(wrap(`<div><p>text</span>\n<section>`));
    expect(messages(errors)).toEqual([
      "HTML not well formed: <div> is never closed",
      "HTML not well formed: </span> closes nothing",
      "HTML not well formed: <section> is never closed",
    ]);
  });

  it("does not mistake end tags inside comments and styles for stray ones", () => {
    const { errors } = checkTemplateHtml(wrap(`<!-- </div> -->\n<style>/* </p></div> */</style>`));
    expect(errors).toEqual([]);
  });

  it("warns about images from other hosts and content wider than A4", () => {
    const { warnings, errors } = checkTemplateHtml(
      wrap(`<img src="https://example.org/logo.png">\n<table style="width: 900px"></table>`)
    );
    expect(errors).toEqual([]);
    expect(warnings.map((w) => [w.line, w.message.slice(0, 30)])).toEqual([
      [5, "Image loaded from another host"],
      [6, "<table> is wider than the A4 c"],
    ]);
  });

  it("hashes html", async () => {
    expect(await sha256("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
  });
});
