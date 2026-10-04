import test from "node:test";
import assert from "node:assert/strict";
import { applyAnnualAssumptionToAll, detectCompanyProfile, generateRevenueGrowthPath, getAssumptionBasis } from "../lib/assumptionGenerator.ts";
import { calculateDcf, scenarioFrom, suggestAssumptions } from "../lib/dcf.ts";
import type { FinancialYear, StockData } from "../lib/finance.ts";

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

test("stable company: revenue growth moves from latest rate to historical normal", () => {
  const path = generateRevenueGrowthPath(-.025, .03);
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
  assert.ok(Math.abs(generated[4] - basis.normalizedGrowth) < 1e-12);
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
  assert.match(basis.normalizedGrowthSource, /年化增速中位数/);
});
