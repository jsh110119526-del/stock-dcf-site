import test from "node:test";
import assert from "node:assert/strict";
import { applyAnnualAssumptionToAll, detectCompanyProfile, generateRevenueGrowthPath, getAssumptionBasis } from "../lib/assumptionGenerator.ts";
import { calculateDcf, scenarioFrom, suggestAssumptions } from "../lib/dcf.ts";
import { extractOperatingPeriods, type FinancialYear, type OperatingPeriod, type StockData } from "../lib/finance.ts";
import { estimateRevenueTrend, estimateNormalizedGrowth } from "../lib/revenueForecast.ts";

function year(year: number, revenue: number, margin: number): FinancialYear {
  return {
    year, reportDate: `${year}-12-31`, noticeDate: `${year + 1}-04-01`,
    revenue, ebit: revenue * margin, netProfit: revenue * margin * .75,
    ocf: revenue * .08, capex: revenue * .03, da: revenue * .02,
    rouDepreciation: 0, nwc: revenue * .1, deltaNwc: null,
    leaseReinvestment: 0, taxRate: .25, fcff: null,
    cash: 20e8, debt: 10e8, minority: 0,
  };
}

function company(rows: FinancialYear[]): StockData {
  return {
    code: "000001", name: "测试公司", market: "SZ", industry: "测试", asOf: "2026-10-03",
    latestReport: "2025-12-31", latestNotice: "2026-04-01", price: 10, quoteTime: null,
    shares: 1e9, sharesSource: "equity_history", sharesReportDate: "2025-12-31",
    sharesNoticeDate: "2026-04-01", reportedShareCapital: 1e9, years: rows,
    latestBalance: { reportDate: "2025-12-31", cash: 20e8, debt: 10e8, minority: 0, currentMaturities: 0, leaseLiability: 0, financialAssets: 0 },
    sourceUrls: { income: "", balance: "", cashflow: "", equity: "", quote: "" },
    warnings: [], criticalMissing: [], unsupported: false,
  };
}

const turnaround = () => company([
  year(2025, 100e8, -.008), year(2024, 105e8, .005), year(2023, 110e8, .02),
  year(2022, 115e8, .03), year(2021, 120e8, .04),
]);

test("turnaround: negative current EBIT margin converges toward profitable history", () => {
  const data = turnaround();
  const basis = getAssumptionBasis(data);
  const margins = suggestAssumptions(data).years.map(assumption => assumption.margin);
  assert.equal(basis.profile, "turnaround");
  assert.equal(margins.length, 5);
  assert.equal(margins[0], -.008);
  assert.ok(new Set(margins).size > 1);
  assert.ok(Math.abs(margins[4] - basis.normalizedMargin) < Math.abs(margins[0] - basis.normalizedMargin));
  assert.ok(margins[4] > 0);
  assert.match(basis.normalizedMarginSource, /盈利年份.*中位数/);
});

test("cyclical: high current EBIT margin reverts to recent historical median", () => {
  const data = company([
    year(2025, 150e8, .23), year(2024, 140e8, .11), year(2023, 130e8, .12),
    year(2022, 120e8, .10), year(2021, 110e8, .105),
  ]);
  const basis = getAssumptionBasis(data);
  const margins = suggestAssumptions(data).years.map(assumption => assumption.margin);
  assert.equal(detectCompanyProfile(basis.currentMargin, data.years.map(y => y.ebit / y.revenue)), "cyclical");
  assert.equal(basis.profile, "cyclical");
  assert.ok(margins[4] < margins[0]);
  assert.ok(Math.abs(margins[4] - basis.normalizedMargin) < 1e-12);
  assert.ok(margins.every((margin, index) => index === 0 || margin < margins[index - 1]));
});

test("stable company: revenue growth moves through normalized to sustainable growth", () => {
  const path = generateRevenueGrowthPath(-.025, .02, .03);
  assert.equal(path.length, 5);
  assert.equal(path[0], -.025);
  assert.equal(path[4], .03);
  assert.ok(path.every((growth, index) => index === 0 || growth > path[index - 1]));

  const data = company([
    year(2025, 100e8, .12), year(2024, 102.56e8, .119), year(2023, 94e8, .121),
    year(2022, 90e8, .118), year(2021, 88e8, .120),
  ]);
  const basis = getAssumptionBasis(data);
  const generated = suggestAssumptions(data).years.map(y => y.growth);
  assert.equal(basis.profile, "stable");
  assert.ok(generated[0] < generated[4]);
  assert.ok(new Set(generated).size > 1);
  assert.ok(Math.abs(generated[4] - basis.sustainableGrowth) < 1e-12);
});

test("apply all: only an explicit batch action makes the five cells identical", () => {
  const original = suggestAssumptions(turnaround());
  assert.ok(new Set(original.years.map(year => year.margin)).size > 1);
  const changed = applyAnnualAssumptionToAll(original, "margin", .012);
  assert.deepEqual(changed.years.map(year => year.margin), [.012, .012, .012, .012, .012]);
  assert.ok(new Set(original.years.map(year => year.margin)).size > 1);
  assert.deepEqual(changed.years.map(year => year.growth), original.years.map(year => year.growth));
});

test("scenarios change both annual paths and recovery pace without changing the base", () => {
  const base = suggestAssumptions(turnaround());
  const bear = scenarioFrom(base, "pessimistic");
  const bull = scenarioFrom(base, "optimistic");
  for (let index = 0; index < 5; index++) {
    assert.ok(bear.years[index].growth < base.years[index].growth);
    assert.ok(bull.years[index].growth > base.years[index].growth);
    assert.ok(bear.years[index].margin < base.years[index].margin);
    assert.ok(bull.years[index].margin > base.years[index].margin);
  }
  assert.ok(base.years[4].margin - bear.years[4].margin > base.years[0].margin - bear.years[0].margin);
  assert.equal(base.wacc, .1);
  assert.equal(base.years[0].margin, -.008);
});

test("negative EBIT gets zero cash tax; positive EBIT uses normalized rate", () => {
  const data = turnaround();
  const assumptions = suggestAssumptions(data);
  const projections = calculateDcf(data, assumptions).projections;
  assert.ok(projections[0].ebit < 0);
  assert.equal(projections[0].taxExpense, 0);
  const firstProfitable = projections.find(projection => projection.ebit > 0);
  assert.ok(firstProfitable);
  assert.ok(Math.abs(firstProfitable.taxExpense - firstProfitable.ebit * firstProfitable.tax) < 1e-6);
});

test("insufficient history keeps available actual margin and emits warning", () => {
  const data = company([year(2025, 100e8, -.008)]);
  const basis = getAssumptionBasis(data);
  const assumptions = suggestAssumptions(data);
  assert.equal(basis.normalizedMargin, basis.currentMargin);
  assert.deepEqual(assumptions.years.map(year => year.margin), Array(5).fill(-.008));
  assert.ok(basis.warnings.some(warning => warning.includes("未找到历史盈利年份")));
  assert.ok(basis.warnings.some(warning => warning.includes("缺少连续年度收入数据")));
});

test("a reporting-year gap is labelled CAGR rather than actual year-on-year growth", () => {
  const basis = getAssumptionBasis(company([year(2025, 100e8, .1), year(2023, 90e8, .09)]));
  assert.match(basis.growthSource, /2023–2025 年收入 CAGR/);
  assert.match(basis.historicalGrowthSource, /年化增速中位数/);
});

function interim(reportDate: string, revenue: number, margin: number, ocf: number | null): OperatingPeriod {
  return { reportDate, noticeDate: `${reportDate.slice(0, 4)}-08-25`, revenue, ebit: revenue * margin, ocf };
}

function recoveringCompany(latestInterimRevenue = 60e8): StockData {
  const data = company(Array.from({ length: 5 }, (_, index) => year(2025 - index, 100e8 / .85 ** index, index === 0 ? -.008 : .03)));
  data.latestReport = "2026-06-30";
  data.operatingPeriods = [interim("2026-06-30", latestInterimRevenue, .01, 3e8),
    interim("2025-06-30", 50e8, -.02, 2e8), interim("2024-06-30", (100e8 / .85) / 2, .03, 3e8),
    interim("2023-06-30", (100e8 / .85 ** 2) / 2, .03, 4e8)];
  return data;
}

test("negative historical median with positive latest TTM cannot dictate a negative base Y5", () => {
  const data = recoveringCompany();
  const basis = getAssumptionBasis(data), assumptions = suggestAssumptions(data);
  assert.ok(Math.abs(basis.historicalGrowth! + .15) < 1e-12);
  assert.ok(basis.trend.ttmGrowth! > 0);
  assert.ok(basis.normalizedGrowth >= 0);
  assert.ok(assumptions.years[4].growth >= 0);
  assert.ok(Math.abs(assumptions.years[4].growth + .15) > .10);
  assert.equal(assumptions.years[0].growth, basis.currentGrowth);
  assert.ok(Math.abs(assumptions.years[0].growth - basis.historicalGrowth!) > .10);
  assert.equal(assumptions.years[4].growth, basis.sustainableGrowth);
  assert.ok(scenarioFrom(assumptions, "optimistic").years[4].growth > assumptions.years[4].growth);
  assert.match(basis.growthSource, /2026H1.*FY2026/);
});

test("revenue path explicitly interpolates near-term, normalized and sustainable anchors", () => {
  const path = generateRevenueGrowthPath(-.04, .02, .03);
  const expected = [-.04, -.007, .02, .0265, .03];
  path.forEach((growth, index) => assert.ok(Math.abs(growth - expected[index]) < 1e-12));
  // An obsolete two-argument caller must fail instead of reusing a historical target.
  assert.throws(() => Reflect.apply(generateRevenueGrowthPath, undefined, [-.23, -.15]), /sustainable growth targets/);
  assert.throws(() => generateRevenueGrowthPath(-.04, .02, Number.NaN), /finite/);
});

test("synthetic turnaround exposes the exact base calculation and ordered scenario paths", context => {
  const data = recoveringCompany();
  const basis = getAssumptionBasis(data), base = suggestAssumptions(data);
  // Five annual revenues decline 15% each year, while latest H1 rises 20%.
  // Latest TTM = 100 + 60 - 50 = 110; prior TTM = 117.647 + 50 - 58.824.
  const priorTtm = 100e8 / .85 + 50e8 - (100e8 / .85) / 2;
  const ttmGrowth = 110e8 / priorTtm - 1;
  assert.ok(Math.abs(basis.trend.ttmGrowth! - ttmGrowth) < 1e-12);
  assert.ok(ttmGrowth > 0);
  const normalized = .025 * .40 + (-.03) * .20 + ttmGrowth * .25 + .15 * .15;
  const sustainable = .025 * .80 + normalized * .20;
  const expected = [.20, .20 + (normalized - .20) * .55, normalized,
    normalized + (sustainable - normalized) * .65, sustainable];
  base.years.forEach((year, index) => assert.ok(Math.abs(year.growth - expected[index]) < 1e-12));
  assert.ok(Math.abs(basis.normalizedGrowth - normalized) < 1e-12);
  assert.equal(basis.profile, "turnaround");
  const bear = scenarioFrom(base, "pessimistic"), bull = scenarioFrom(base, "optimistic");
  assert.ok(bear.years[4].growth < 0 && base.years[4].growth > 0 && bull.years[4].growth > base.years[4].growth);
  // Margin now starts at latest TTM, but retains the same interpolation and
  // profitable-history target. Revenue calculations above stay unchanged.
  const ttmMargin = (-.8e8 + .6e8 - (-1e8)) / 110e8;
  const expectedMargins = Array.from({ length: 5 }, (_, index) => ttmMargin + (.03 - ttmMargin) * index / 4);
  base.years.forEach((year, index) => assert.ok(Math.abs(year.margin - expectedMargins[index]) < 1e-12));
  const percent = (value: number) => Number((value * 100).toFixed(4));
  context.diagnostic(JSON.stringify({ historicalMedianGrowth: percent(basis.historicalGrowth!),
    ttmGrowth: percent(ttmGrowth), normalizedGrowth: percent(normalized), sustainableGrowth: percent(sustainable),
    paths: { bear: bear.years.map(y => percent(y.growth)), base: base.years.map(y => percent(y.growth)), bull: bull.years.map(y => percent(y.growth)) } }));
});

test("changing a deeply negative historical reference cannot turn normal long-run growth into decline", () => {
  const trend = estimateRevenueTrend(recoveringCompany(), -.15, "上一年实际同比");
  const first = estimateNormalizedGrowth(-.15, trend, "食品零售", false);
  const deeper = estimateNormalizedGrowth(-.40, trend, "食品零售", false);
  assert.equal(first.normalizedGrowth, deeper.normalizedGrowth);
  assert.equal(first.sustainableGrowth, deeper.sustainableGrowth);
  assert.ok(first.sustainableGrowth >= 0);
});

test("turnaround base grows from a negative interim-based Y1 toward sustainable growth", () => {
  const data = recoveringCompany(45e8);
  const basis = getAssumptionBasis(data), assumptions = suggestAssumptions(data);
  assert.equal(basis.profile, "turnaround");
  assert.equal(basis.revenueRegime, "recovery");
  assert.ok(Math.abs(assumptions.years[0].growth + .10) < 1e-12);
  assert.ok(assumptions.years[4].growth > 0);
  assert.ok(assumptions.years.every((year, index) => index === 0 || year.growth >= assumptions.years[index - 1].growth));
  // Revenue policy is unchanged; margin uses the independently updated TTM.
  assert.ok(Math.abs(assumptions.years[0].margin - (-.8e8 + .45e8 + 1e8) / 95e8) < 1e-12);
  assert.ok(Math.abs(assumptions.years[4].margin - .03) < 1e-12);
});

test("bull long-run growth exceeds base which exceeds bear, including recovery failure", () => {
  const base = suggestAssumptions(recoveringCompany(45e8));
  const bear = scenarioFrom(base, "pessimistic"), bull = scenarioFrom(base, "optimistic");
  assert.ok(bull.years[4].growth > base.years[4].growth);
  assert.ok(base.years[4].growth > bear.years[4].growth);
  assert.ok(bear.years[4].growth < 0);
  assert.ok(bear.terminalGrowth < 0);
  assert.ok(bull.years[4].growth > 0);
  assert.ok(bull.terminalGrowth > base.terminalGrowth);
  assert.ok(bull.years[1].growth > base.years[1].growth);
});

function structuralCompany(): StockData {
  const data = company(Array.from({ length: 5 }, (_, index) => ({
    ...year(2025 - index, 100e8 / .8 ** index, -.08 + index * .02), ocf: (-5 + index * 4) * 1e8,
  })));
  data.latestReport = "2026-06-30";
  data.operatingPeriods = [interim("2026-06-30", 35e8, -.12, -4e8),
    interim("2025-06-30", 50e8, -.08, -1e8), interim("2024-06-30", 62.5e8, -.06, 2e8),
    interim("2023-06-30", 78.125e8, -.04, 4e8)];
  return data;
}

test("multiple confirmed structural-decline signals allow negative bear and base long-run growth", () => {
  const data = structuralCompany(), basis = getAssumptionBasis(data), base = suggestAssumptions(data);
  assert.equal(basis.structuralDecline.confirmed, true);
  assert.equal(basis.revenueRegime, "structural-decline");
  assert.ok(basis.trend.ttmGrowth! < -.10);
  assert.ok(base.years[4].growth < 0);
  assert.ok(base.terminalGrowth < 0);
  assert.equal(base.years[4].growth, base.terminalGrowth);
  const bear = scenarioFrom(base, "pessimistic"), bull = scenarioFrom(base, "optimistic");
  assert.ok(bear.years[4].growth < base.years[4].growth);
  assert.ok(bull.years[4].growth > base.years[4].growth);
});

test("missing or improving interim profitability does not qualify as structural decline", () => {
  const missing = structuralCompany();
  missing.operatingPeriods![0].ocf = null;
  assert.equal(getAssumptionBasis(missing).structuralDecline.confirmed, false);
  assert.ok(suggestAssumptions(missing).years[4].growth >= 0);
  const annualMissing = structuralCompany();
  annualMissing.years[0].ocfAvailable = false;
  assert.equal(getAssumptionBasis(annualMissing).structuralDecline.confirmed, false);
  const improving = structuralCompany();
  improving.operatingPeriods![0].ebit = improving.operatingPeriods![0].revenue * .01;
  assert.equal(getAssumptionBasis(improving).structuralDecline.confirmed, false);
});

test("Y1 seasonal FY estimate and YoY TTM growth use distinct matched denominators", () => {
  const data = company([year(2025, 100e8, .1), year(2024, 120e8, .1), year(2023, 150e8, .1)]);
  data.operatingPeriods = [interim("2026-06-30", 45e8, .1, 1e8), interim("2025-06-30", 40e8, .1, 1e8),
    interim("2024-06-30", 60e8, .1, 1e8), interim("2023-06-30", 90e8, .1, 1e8)];
  const trend = estimateRevenueTrend(data, -1 / 6, "2025 实际收入同比");
  assert.equal(trend.seasonalShare, .5);
  assert.equal(trend.estimatedFiscalRevenue, 90e8);
  assert.ok(Math.abs(trend.nearTermGrowth + .10) < 1e-12);
  assert.equal(trend.ttmRevenue, 105e8);
  assert.equal(trend.priorTtmRevenue, 100e8);
  assert.ok(Math.abs(trend.ttmGrowth! - .05) < 1e-12);
});

test("manual annual input remains additive to scenario differences, without overwriting base", () => {
  const base = suggestAssumptions(recoveringCompany());
  const originalBull = scenarioFrom(base, "optimistic");
  base.years[2].growth += .07;
  const editedBull = scenarioFrom(base, "optimistic");
  assert.ok(Math.abs(editedBull.years[2].growth - originalBull.years[2].growth - .07) < 1e-12);
  assert.equal(base.years[2].growth, base.revenueModel!.defaultPath[2] + .07);
});

test("interim extraction excludes not-yet-disclosed reports and preserves missing operating data", () => {
  const periods = extractOperatingPeriods([
    { REPORT_DATE: "2026-09-30", NOTICE_DATE: "2026-10-30", TOTAL_OPERATE_INCOME: 80e8 },
    { REPORT_DATE: "2026-06-30", NOTICE_DATE: "2026-08-25", TOTAL_OPERATE_INCOME: 50e8 },
  ], [], "2026-10-03");
  assert.equal(periods.length, 1);
  assert.equal(periods[0].reportDate, "2026-06-30");
  assert.equal(periods[0].ebit, null);
  assert.equal(periods[0].ocf, null);
});

test("Test A: latest H1 changes the Y1 margin anchor without changing revenue or the normalized target", () => {
  const data = recoveringCompany();
  const basis = getAssumptionBasis(data), base = suggestAssumptions(data);
  assert.notEqual(base.years[0].margin, data.years[0].ebit / data.years[0].revenue);
  assert.equal(basis.marginTrend.kind, "ttm");
  assert.match(basis.marginSource, /2026E EBIT Margin.*TTM.*2026H1/);
  assert.equal(basis.profile, "turnaround");
  assert.equal(basis.normalizedMargin, .03);
  base.years.forEach((year, index) => {
    assert.ok(Math.abs(year.margin - (basis.currentMargin + (.03 - basis.currentMargin) * index / 4)) < 1e-12);
  });
  const originalRevenuePath = generateRevenueGrowthPath(basis.currentGrowth, basis.normalizedGrowth, basis.sustainableGrowth);
  assert.deepEqual(base.years.map(year => year.growth), originalRevenuePath);
});

test("Test B: complete matched TTM EBIT/revenue outrank the latest FY when profit seasonality is unreliable", () => {
  const basis = getAssumptionBasis(recoveringCompany());
  const expectedEbit = -.8e8 + .6e8 - (-1e8), expectedRevenue = 100e8 + 60e8 - 50e8;
  assert.equal(basis.marginTrend.kind, "ttm");
  assert.equal(basis.marginTrend.ttmEbit, expectedEbit);
  assert.equal(basis.marginTrend.ttmRevenue, expectedRevenue);
  assert.equal(basis.currentMargin, expectedEbit / expectedRevenue);
  assert.equal(basis.marginTrend.estimatedFiscalEbit, null);
  assert.ok(basis.marginTrend.warnings.some(warning => warning.includes("不强行推算全年")));
});

test("reliable FY EBIT estimate outranks TTM and uses EBIT's own seasonality, not revenue's", () => {
  const data = company([year(2025, 100e8, .1), year(2024, 100e8, .1), year(2023, 100e8, .1)]);
  data.latestReport = "2026-06-30";
  // Revenue H1 share is 50%, but EBIT H1 share is 40%: separate denominators.
  data.operatingPeriods = [interim("2026-06-30", 60e8, .10, 3e8),
    interim("2025-06-30", 50e8, .08, 2e8), interim("2024-06-30", 50e8, .08, 2e8),
    interim("2023-06-30", 50e8, .08, 2e8)];
  const basis = getAssumptionBasis(data);
  assert.equal(basis.marginTrend.kind, "fy-estimate");
  assert.equal(basis.marginTrend.ebitSeasonalShare, .4);
  assert.equal(basis.marginTrend.estimatedFiscalEbit, 15e8);
  assert.equal(basis.marginTrend.estimatedFiscalRevenue, 120e8);
  assert.equal(basis.currentMargin, .125);
  assert.notEqual(basis.currentMargin, basis.marginTrend.ttmEbit! / basis.marginTrend.ttmRevenue!);
  assert.match(basis.marginSource, /2026H1.*季节性估算/);
});

test("missing current or matched-prior EBIT falls back to FY with an explicit data warning", () => {
  for (const index of [0, 1]) {
    const data = recoveringCompany();
    data.operatingPeriods![index].ebit = null;
    const basis = getAssumptionBasis(data);
    assert.equal(basis.marginTrend.kind, "latest-fy");
    assert.equal(basis.currentMargin, -.008);
    assert.equal(basis.marginTrend.ttmEbit, null);
    assert.match(basis.marginSource, /2025 完整年报/);
    assert.ok(basis.warnings.some(warning => warning.includes("利润率回退")));
  }
});

test("zero interim EBIT is valid data, not a missing-value fallback", () => {
  const data = recoveringCompany();
  data.operatingPeriods![0].ebit = 0;
  const basis = getAssumptionBasis(data);
  assert.equal(basis.marginTrend.kind, "ttm");
  assert.ok(Math.abs(basis.currentMargin - (.2e8 / 110e8)) < 1e-12);
});

test("undisclosed newer quarters cannot replace the disclosed H1 margin anchor", () => {
  const data = recoveringCompany();
  data.operatingPeriods!.unshift({ reportDate: "2026-09-30", noticeDate: "2026-10-30", revenue: 90e8, ebit: 9e8, ocf: 9e8 });
  const basis = getAssumptionBasis(data);
  assert.match(basis.marginSource, /2026H1/);
  assert.equal(basis.marginTrend.ttmRevenue, 110e8);
});
