import type { StockData } from "./finance";
import { generateDefaultAssumptions, generateScenarioAssumptions } from "./assumptionGenerator.ts";
import type { RevenueModel } from "./revenueForecast";

export type AnnualAssumption = { growth: number; margin: number; tax: number; daRatio: number; capexRatio: number; nwcRatio: number; leaseReinvestmentRatio: number };
export type Assumptions = { years: AnnualAssumption[]; wacc: number; terminalGrowth: number; extraCash: number; extraDebt: number; nonOperatingAssets: number; normalization: "latest" | "median3"; revenueModel?: RevenueModel };
export type Scenario = "pessimistic" | "neutral" | "optimistic";
export type Projection = AnnualAssumption & { year: number; revenue: number; ebit: number; taxExpense: number; da: number; capex: number; nwc: number; deltaNwc: number; leaseReinvestment: number; fcff: number; pv: number };
export type Valuation = { projections: Projection[]; pvExplicit: number; terminalValue: number; pvTerminal: number; enterpriseValue: number; equityValue: number; valuePerShare: number | null; upside: number | null; terminalShare: number; error: string | null; baseRevenue: number; baseNwc: number; cash: number; debt: number; minority: number; shares: number | null };

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const median = (v: number[]) => { const a = v.filter(finite).sort((x,y) => x-y); return a.length ? a[Math.floor(a.length / 2)] : 0; };
const empty = (error: string): Valuation => ({ projections: [], pvExplicit: 0, terminalValue: 0, pvTerminal: 0, enterpriseValue: 0, equityValue: 0, valuePerShare: null, upside: null, terminalShare: 0, error, baseRevenue: 0, baseNwc: 0, cash: 0, debt: 0, minority: 0, shares: null });

export function suggestAssumptions(data: StockData): Assumptions {
  return generateDefaultAssumptions(data);
}

export function scenarioFrom(base: Assumptions, scenario: Scenario): Assumptions {
  return generateScenarioAssumptions(base, scenario);
}

export function calculateDcf(data: StockData, a: Assumptions): Valuation {
  if (data.unsupported) return empty("金融企业不适用这套非金融企业 FCFF 模型。");
  if (data.criticalMissing?.length) return empty(`关键财报字段缺失：${data.criticalMissing.join("、")}。`);
  if (!data.years.length || data.years[0].revenue <= 0) return empty("缺少可用年度收入，无法估值。");
  if (!data.shares || data.shares <= 0) return empty("缺少已核实的实际总股数；不会用股本金额冒充股数。");
  if (!data.latestBalance || ![data.latestBalance.cash,data.latestBalance.debt,data.latestBalance.minority].every(finite)) return empty("股权价值桥接所需资产负债数据缺失。");
  if (a.years.length !== 5 || a.years.some(y => Object.values(y).some(v => !finite(v)))) return empty("五年逐年假设不完整或包含无效数值。");
  if (![a.wacc,a.terminalGrowth,a.extraCash,a.extraDebt,a.nonOperatingAssets].every(finite)) return empty("折现率或股权价值桥接项无效。");
  if (a.wacc <= 0 || a.wacc > 1 || a.terminalGrowth < -0.1 || a.terminalGrowth > 0.08 || a.wacc <= a.terminalGrowth) return empty("WACC 必须大于永续增长率，且参数需在计算范围内。");
  if (a.years.some(y => y.growth <= -1 || y.growth > 2 || y.tax < 0 || y.tax > 1 || y.daRatio < 0 || y.capexRatio < 0 || y.leaseReinvestmentRatio < 0)) return empty("增长率、税率或再投资率超出有效范围。");
  const historic = data.years.slice(0, 3);
  let revenue = a.normalization === "median3" ? median(historic.map(y => y.revenue)) : historic[0].revenue;
  let nwc = data.years[0].nwc;
  const baseRevenue = revenue, baseNwc = nwc, projections: Projection[] = [];
  for (let i = 0; i < 5; i++) {
    const y = a.years[i]; revenue *= 1 + y.growth;
    // Normalized cash tax, not an immediate refund / deferred-tax shield.
    // EBIT <= 0 therefore leaves NOPAT = EBIT (no tax benefit assumed).
    const ebit = revenue * y.margin, taxExpense = Math.max(0, ebit) * y.tax;
    const da = revenue * y.daRatio, capex = revenue * y.capexRatio;
    const nextNwc = revenue * y.nwcRatio, deltaNwc = nextNwc - nwc; nwc = nextNwc;
    // Capitalized-lease policy: EBIT includes ROU depreciation and excludes
    // lease interest; D&A adds ROU depreciation back. Reinvestment estimates
    // future ROU asset additions/replacement, NOT existing rent/principal.
    // Never subtract lease-debt repayment or full lease cash payments here.
    const leaseReinvestment = revenue * y.leaseReinvestmentRatio;
    const fcff = ebit - taxExpense + da - capex - leaseReinvestment - deltaNwc;
    projections.push({ ...y, year: data.years[0].year + i + 1, revenue, ebit, taxExpense, da, capex, nwc, deltaNwc, leaseReinvestment, fcff, pv: fcff / Math.pow(1 + a.wacc, i + 1) });
  }
  const pvExplicit = projections.reduce((sum,p) => sum + p.pv, 0);
  const terminalValue = projections[4].fcff * (1 + a.terminalGrowth) / (a.wacc - a.terminalGrowth);
  const pvTerminal = terminalValue / Math.pow(1 + a.wacc, 5), enterpriseValue = pvExplicit + pvTerminal;
  const cash = data.latestBalance.cash + a.extraCash, debt = data.latestBalance.debt + a.extraDebt, minority = data.latestBalance.minority;
  // `debt` already includes LEASE_LIAB exactly once. Do not subtract lease
  // liabilities separately again; financing repayment is excluded from FCFF.
  const equityValue = enterpriseValue + cash + a.nonOperatingAssets - debt - minority;
  const valid = terminalValue > 0 && enterpriseValue > 0 && equityValue > 0;
  const valuePerShare = valid ? equityValue / data.shares : null;
  const upside = valuePerShare !== null && data.price ? valuePerShare / data.price - 1 : null;
  return { projections, pvExplicit, terminalValue, pvTerminal, enterpriseValue, equityValue, valuePerShare, upside, terminalShare: enterpriseValue !== 0 ? pvTerminal / enterpriseValue : 0, error: valid ? null : "终值、企业价值或归母股权价值不为正；不显示易误导的每股价格。", baseRevenue, baseNwc, cash, debt, minority, shares: data.shares };
}

export function reverseDcfGrowth(data: StockData, base: Assumptions): number | null {
  if (!data.price || !data.shares) return null;
  let lo = -0.5, hi = 0.8;
  const value = (g: number) => calculateDcf(data, { ...base, years: base.years.map(y => ({ ...y, growth: g })) }).valuePerShare;
  const low = value(lo), high = value(hi);
  if (low === null || high === null || data.price < low || data.price > high) return null;
  for (let i = 0; i < 80; i++) { const mid = (lo + hi)/2; const v = value(mid); if (v === null) return null; if (v < data.price) lo = mid; else hi = mid; }
  return (lo + hi)/2;
}
