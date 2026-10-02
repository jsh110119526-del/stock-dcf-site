import type { StockData } from "./finance";

export type Assumptions = { growth: number; margin: number; tax: number; daRatio: number; capexRatio: number; nwcRatio: number; wacc: number; terminalGrowth: number; };
export type Projection = { year: number; revenue: number; ebit: number; tax: number; da: number; capex: number; deltaNwc: number; fcff: number; pv: number };
export type Valuation = { projections: Projection[]; pvExplicit: number; terminalValue: number; pvTerminal: number; enterpriseValue: number; equityValue: number; valuePerShare: number | null; upside: number | null; terminalShare: number; error: string | null };

const median = (values: number[]) => { const sorted = [...values].sort((a,b)=>a-b); return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0; };
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function suggestAssumptions(data: StockData): Assumptions {
  const y = data.years.slice(0, 3);
  const newest = y[0];
  const oldest = y[y.length - 1];
  const growth = oldest && newest.revenue > 0 && oldest.revenue > 0 && newest.year > oldest.year
    ? Math.pow(newest.revenue / oldest.revenue, 1 / (newest.year - oldest.year)) - 1 : 0.03;
  return {
    growth: clamp(growth, -0.05, 0.12),
    margin: clamp(newest.revenue > 0 ? newest.ebit / newest.revenue : 0, -0.2, 0.4),
    tax: clamp(median(y.map(v => v.taxRate)), 0, 0.4),
    daRatio: clamp(median(y.filter(v => v.revenue > 0).map(v => v.da / v.revenue)), 0, 0.25),
    capexRatio: clamp(median(y.filter(v => v.revenue > 0).map(v => v.capex / v.revenue)), 0, 0.3),
    nwcRatio: clamp(median(y.filter(v => v.revenue > 0).map(v => v.nwc / v.revenue)), -0.2, 0.2),
    wacc: 0.10,
    terminalGrowth: 0.025,
  };
}

export function calculateDcf(data: StockData, a: Assumptions): Valuation {
  const blank: Valuation = { projections: [], pvExplicit: 0, terminalValue: 0, pvTerminal: 0, enterpriseValue: 0, equityValue: 0, valuePerShare: null, upside: null, terminalShare: 0, error: null };
  if (data.unsupported) return { ...blank, error: "金融企业不适用这套非金融企业 FCFF 模型。" };
  if (!data.years.length || data.years[0].revenue <= 0) return { ...blank, error: "缺少可用年度收入，无法估值。" };
  if (a.wacc <= a.terminalGrowth) return { ...blank, error: "WACC 必须高于永续增长率。" };
  if (a.wacc <= 0 || a.terminalGrowth < -0.1 || a.terminalGrowth > 0.08) return { ...blank, error: "折现率或永续增长率超出合理计算区间。" };
  let revenue = data.years[0].revenue;
  const projections: Projection[] = [];
  for (let i = 1; i <= 5; i++) {
    const previousRevenue = revenue;
    revenue *= 1 + a.growth;
    const ebit = revenue * a.margin;
    const tax = Math.max(0, ebit) * a.tax;
    const da = revenue * a.daRatio;
    const capex = revenue * a.capexRatio;
    const deltaNwc = (revenue - previousRevenue) * a.nwcRatio;
    const fcff = ebit - tax + da - capex - deltaNwc;
    projections.push({ year: data.years[0].year + i, revenue, ebit, tax, da, capex, deltaNwc, fcff, pv: fcff / Math.pow(1 + a.wacc, i) });
  }
  const pvExplicit = projections.reduce((sum, p) => sum + p.pv, 0);
  const terminalValue = projections[4].fcff * (1 + a.terminalGrowth) / (a.wacc - a.terminalGrowth);
  const pvTerminal = terminalValue / Math.pow(1 + a.wacc, 5);
  const enterpriseValue = pvExplicit + pvTerminal;
  const equityValue = enterpriseValue - data.latestBalance.debt + data.latestBalance.cash - data.latestBalance.minority;
  const valuePerShare = data.shares && equityValue > 0 ? equityValue / data.shares : null;
  const upside = valuePerShare !== null && data.price ? valuePerShare / data.price - 1 : null;
  return { projections, pvExplicit, terminalValue, pvTerminal, enterpriseValue, equityValue, valuePerShare, upside, terminalShare: enterpriseValue !== 0 ? pvTerminal / enterpriseValue : 0, error: terminalValue <= 0 || enterpriseValue <= 0 ? "预测现金流或终值为负，模型结果不具备通常意义；请检查利润率、投资强度和增长假设。" : null };
}
