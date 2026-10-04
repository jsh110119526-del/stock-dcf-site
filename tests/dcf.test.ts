import test from "node:test";
import assert from "node:assert/strict";
import { calculateDcf, scenarioFrom, suggestAssumptions } from "../lib/dcf.ts";
import { latestDisclosedShares, type StockData } from "../lib/finance.ts";

const row = (year: number) => ({ year, reportDate: `${year}-12-31`, noticeDate: `${year+1}-04-01`, revenue: 100e8, ebit: 10e8, netProfit: 7e8, ocf: 10e8, capex: 3e8, da: 2e8, rouDepreciation: 0, nwc: 10e8, deltaNwc: 0, leaseReinvestment: 0, taxRate: .25, fcff: 6.5e8, cash: 20e8, debt: 10e8, minority: 0 });
function data(overrides: Partial<StockData> = {}): StockData {
  return { code: "603018", name: "测试公司", market: "SH", industry: "工程", asOf: "2026-10-03", latestReport: "2025-12-31", latestNotice: "2026-04-01", price: 10, quoteTime: null,
    shares: 1e9, sharesSource: "equity_history", sharesReportDate: "2026-06-30", sharesNoticeDate: "2026-08-01", reportedShareCapital: 1e9,
    years: [row(2025),row(2024),row(2023)], latestBalance: { reportDate: "2026-06-30", cash: 20e8, debt: 10e8, minority: 0, currentMaturities: 0, leaseLiability: 0, financialAssets: 0 },
    sourceUrls: { income: "", balance: "", cashflow: "", equity: "", quote: "" }, warnings: [], criticalMissing: [], unsupported: false, ...overrides };
}
const near = (actual: number, expected: number, tol = 1e-8) => assert.ok(Math.abs(actual-expected) < tol, `${actual} != ${expected}`);

test("actual shares, not share-capital currency, determine yuan/share", () => {
  const d = data({ code: "601899", shares: 26_590_798_241, reportedShareCapital: 2_659_079_824.1 });
  const v = calculateDcf(d,suggestAssumptions(d));
  near(v.valuePerShare! * d.shares!, v.equityValue, .001);
  assert.ok(v.valuePerShare! < v.equityValue / d.reportedShareCapital!);
});
test("603018 actual share count stays separate from currency amount", () => {
  const d = data({ shares: 819_147_727, reportedShareCapital: 819_147_727 });
  const v = calculateDcf(d,suggestAssumptions(d));
  near(v.valuePerShare! * 819_147_727,v.equityValue,.001);
});
test("latest disclosed shares respect both effective and notice dates", () => {
  const rows = [{ TOTAL_SHARES: 12, END_DATE: "2026-11-01", NOTICE_DATE: "2026-10-01" },{ TOTAL_SHARES: 11, END_DATE: "2026-09-30", NOTICE_DATE: "2026-10-05" },{ TOTAL_SHARES: 10, END_DATE: "2026-06-30", NOTICE_DATE: "2026-08-01" }];
  assert.equal(latestDisclosedShares(rows,"2026-10-03")?.shares,10);
  assert.equal(latestDisclosedShares(rows,"2026-10-06")?.shares,11);
});
test("first-year delta NWC uses actual balance-sheet base", () => {
  const d = data(); const a = suggestAssumptions(d); a.years[0].nwcRatio = .2; a.years[0].growth = 0; a.years[1].growth = 0;
  const v = calculateDcf(d,a);
  near(v.projections[0].deltaNwc,10e8,.001);
  near(v.projections[1].deltaNwc,-10e8,.001);
});
test("high historical NWC ratios are not forcibly capped at 20 percent", () => {
  const d = data({ years: [row(2025),row(2024),row(2023)].map(y => ({...y,nwc:80e8})) });
  const a = suggestAssumptions(d), v = calculateDcf(d,a);
  assert.equal(a.years[0].nwcRatio,.8);
  near(v.projections[0].deltaNwc,0,.001);
});
test("operating loss never creates fictitious tax refund", () => {
  const d = data(); const a = suggestAssumptions(d); a.years[0].margin = -.1;
  const v = calculateDcf(d,a);
  assert.equal(v.projections[0].taxExpense,0);
  assert.ok(v.projections[0].fcff < 0);
});
test("lease replacement investment offsets matching ROU depreciation", () => {
  const d = data(); const a = suggestAssumptions(d); a.years[0].daRatio = .05; a.years[0].leaseReinvestmentRatio = .05;
  const v = calculateDcf(d,a);
  near(v.projections[0].da-v.projections[0].leaseReinvestment,0,.001);
});
test("EV to parent equity bridge uses yuan and correct signs", () => {
  const d = data(); const a = suggestAssumptions(d); a.extraCash = -1e8; a.extraDebt = 2e8; a.nonOperatingAssets = 3e8;
  const v = calculateDcf(d,a);
  near(v.equityValue,v.enterpriseValue+19e8+3e8-12e8,.001);
});
test("WACC must exceed terminal growth", () => {
  const d = data(); const a = suggestAssumptions(d); a.wacc=.02; a.terminalGrowth=.03;
  assert.match(calculateDcf(d,a).error!,/WACC/);
});
test("missing verified shares blocks per-share valuation", () => {
  const d = data({shares:null}); const v=calculateDcf(d,suggestAssumptions(d));
  assert.equal(v.valuePerShare,null); assert.match(v.error!,/总股数/);
});
test("five year assumptions are editable independently", () => {
  const d=data(); const a=suggestAssumptions(d); a.years[2].growth=.3;
  const v=calculateDcf(d,a); assert.ok(v.projections[2].revenue>v.projections[1].revenue*1.2);
  assert.equal(v.projections[1].growth,a.years[1].growth);
});
test("scenario changes preserve neutral input and change risk assumptions", () => {
  const a=suggestAssumptions(data()), p=scenarioFrom(a,"pessimistic"), o=scenarioFrom(a,"optimistic");
  assert.ok(p.wacc>a.wacc && o.wacc<a.wacc); assert.ok(p.years[0].growth<a.years[0].growth && o.years[0].growth>a.years[0].growth);
  assert.equal(a.wacc,.10);
});
