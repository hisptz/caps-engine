// ============================================================
// Starter layouts a new template can begin from. Each passes the template checks and needs only
// data a new programme has: PREDICTION needs "Cases" (from the CHAP setup), ROUTINE needs "Cases"
// and "Alert threshold" (its status items). Climate blocks such as seasonal-outlook are added in
// the builder once the programme maps that climate data.
// ============================================================

export const STARTERS = ["PREDICTION", "ROUTINE", "BLANK"] as const;
export type Starter = (typeof STARTERS)[number];

const STYLE = `<style>
  .bulletin { font-family: Roboto, Arial, sans-serif; color: #212934; max-width: 718px; }
  .bulletin section { margin: 0 0 16px; }
  .bulletin h2 { font-size: 16px; margin: 0 0 8px; }
</style>`;

const PREDICTION = `<article class="bulletin">
${STYLE}
<bulletin-block type="header"></bulletin-block>
<bulletin-block type="summary-cards" cards="median,above-alarm,cases-last,change"></bulletin-block>
<section>
  <h2>Summary</h2>
  <bulletin-block type="executive-summary" editable="true"></bulletin-block>
</section>
<section>
  <h2>Forecast</h2>
  <bulletin-block type="forecast-chart"></bulletin-block>
</section>
<section>
  <h2>Situation</h2>
  <bulletin-block type="situation-chart" bands="q25-q75"></bulletin-block>
</section>
<section>
  <h2>Districts at risk</h2>
  <bulletin-block type="district-risk"></bulletin-block>
  <bulletin-block type="risk-map" show="alert,watch"></bulletin-block>
</section>
<section>
  <h2>Recommended actions</h2>
  <bulletin-block type="actions" editable="true"></bulletin-block>
</section>
<bulletin-block type="footer"></bulletin-block>
</article>`;

const ROUTINE = `<article class="bulletin">
${STYLE}
<bulletin-block type="header"></bulletin-block>
<bulletin-block type="summary-cards" cards="cases-last,change"></bulletin-block>
<section>
  <h2>Summary</h2>
  <bulletin-block type="executive-summary" editable="true"></bulletin-block>
</section>
<section>
  <h2>Situation</h2>
  <bulletin-block type="figure" data="Cases" compare="previous"></bulletin-block>
  <bulletin-block type="figure" data="Alert threshold"></bulletin-block>
</section>
<section>
  <h2>Notes</h2>
  <bulletin-block type="free-text" editable="true" max-words="300"></bulletin-block>
</section>
<section>
  <h2>Recommended actions</h2>
  <bulletin-block type="actions" editable="true"></bulletin-block>
</section>
<bulletin-block type="footer"></bulletin-block>
</article>`;

const BLANK = `<article class="bulletin">
${STYLE}
<bulletin-block type="header"></bulletin-block>
<bulletin-block type="executive-summary" editable="true"></bulletin-block>
<bulletin-block type="actions" editable="true"></bulletin-block>
<bulletin-block type="footer"></bulletin-block>
</article>`;

export const STARTER_HTML: Record<Starter, string> = { PREDICTION, ROUTINE, BLANK };
