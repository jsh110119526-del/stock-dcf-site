import type { StockData } from "./finance";
import type { AnnualAssumption, Assumptions, Scenario } from "./dcf";

export type CompanyProfile = "turnaround" | "cyclical" | "stable" | "insufficient";
export type AssumptionBasis = {
  profile: CompanyProfile;
  currentGrowth: number;
  normalizedGrowth: number;
  currentMargin: number;
  normalizedMargin: number;
  growthSource: string;
  normalizedGrowthSource: string;
  marginSource: string;
  normalizedMarginSource: string;
  warnings: string[];
};

const clamp = (value: number, minimum: number, maximum: number) => Math.max(minimum, Math.min(maximum, value));
const median = (values: number[]) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length ? (sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2 : null;
};

export function generateRevenueGrowthPath(current: number, normalized: number): number[] {
  return Array.from({ length: 5 }, (_, index) => current + (normalized - current) * index / 4);
}

export function generateMarginPath(current: number, normalized: number): number[] {
  return Array.from({ length: 5 }, (_, index) => current + (normalized - current) * index / 4);
}

export function detectCompanyProfile(currentMargin: number, historicMargins: number[]): CompanyProfile {
  if (!historicMargins.length || !Number.isFinite(currentMargin)) return "insufficient";
  if (currentMargin < 0) return "turnaround";
  const typicalMargin = median(historicMargins);
  if (typicalMargin !== null && typicalMargin > 0 && currentMargin > typicalMargin + 0.03 && currentMargin > typicalMargin * 1.25) return "cyclical";
  return "stable";
}

export function getAssumptionBasis(data: StockData): AssumptionBasis {
  const annual = data.years.filter(year => year.revenue > 0).slice(0, 5);
  const latest = annual[0];
  const margins = annual.map(year => year.ebit / year.revenue);
  const growthObservations = annual.slice(0, -1).map((year, index) => {
    const older = annual[index + 1], gap = year.year - older.year;
    return { value: gap > 0 && older.revenue > 0 ? Math.pow(year.revenue / older.revenue, 1 / gap) - 1 : Number.NaN, gap, recentYear: year.year, olderYear: older.year };
  }).filter(observation => Number.isFinite(observation.value));
  const warnings: string[] = [];
  const currentGrowth = growthObservations[0]?.value ?? 0;
  const historicalGrowth = median(growthObservations.map(observation => observation.value));
  const currentMargin = margins[0] ?? 0;
  const profile = detectCompanyProfile(currentMargin, margins);
  const profitableMargins = margins.filter(value => value > 0);
  const historicalMargin = median(margins);
  const normalizedMargin = profile === "turnaround"
    ? median(profitableMargins) ?? currentMargin
    : historicalMargin ?? currentMargin;
  if (!growthObservations.length) warnings.push("缺少连续年度收入数据：增长率暂按 0% 保留，无法推断长期正常化水平。");
  else if (growthObservations.length < 3) warnings.push(`收入增速仅有 ${growthObservations.length} 个历史样本，长期增长判断较弱。`);
  if (growthObservations.some(observation => observation.gap > 1)) warnings.push("收入年度数据存在缺口：跨年增速已换算为年化 CAGR。");
  if (!margins.length) warnings.push("缺少可用 EBIT 利润率：暂按 0% 保留。");
  else if (margins.length < 3) warnings.push(`EBIT 利润率仅有 ${margins.length} 个历史样本，正常化判断较弱。`);
  if (profile === "turnaround" && !profitableMargins.length) warnings.push("未找到历史盈利年份：不自动假设扭亏，利润率暂保持最新实际水平。");
  else if (profile === "turnaround" && profitableMargins.length < 2) warnings.push("历史盈利年份仅有 1 年，扭亏目标的不确定性较高。");
  return {
    profile,
    currentGrowth: clamp(currentGrowth, -0.75, 1), normalizedGrowth: clamp(historicalGrowth ?? currentGrowth, -0.5, 0.5),
    currentMargin: clamp(currentMargin, -0.5, 0.7), normalizedMargin: clamp(normalizedMargin, -0.5, 0.7),
    growthSource: growthObservations[0]
      ? growthObservations[0].gap === 1 ? `${latest.year} 实际收入同比` : `${growthObservations[0].olderYear}–${growthObservations[0].recentYear} 年收入 CAGR`
      : "可用收入同比不足",
    normalizedGrowthSource: growthObservations.length
      ? growthObservations.every(observation => observation.gap === 1)
        ? `近 ${growthObservations.length} 年收入增速中位数`
        : `近 ${growthObservations.length} 期收入年化增速中位数`
      : "数据不足，沿用当前增长率",
    marginSource: latest ? `${latest.year} 实际 EBIT Margin` : "可用 EBIT 数据不足",
    normalizedMarginSource: profile === "turnaround" && profitableMargins.length
      ? `近 ${profitableMargins.length} 个盈利年份 EBIT Margin 中位数`
      : margins.length ? `近 ${margins.length} 年 EBIT Margin 中位数` : "数据不足，沿用当前利润率",
    warnings,
  };
}

export function generateDefaultAssumptions(data: StockData): Assumptions {
  const basis = getAssumptionBasis(data);
  const annual = data.years.filter(year => year.revenue > 0).slice(0, 3);
  const taxRates = annual.filter(year => year.taxRate !== null).map(year => year.taxRate!);
  const ratioMedian = (selector: (year: (typeof annual)[number]) => number, fallback = 0) => median(annual.map(selector)) ?? fallback;
  const stable: Pick<AnnualAssumption, "tax" | "daRatio" | "capexRatio" | "nwcRatio" | "leaseReinvestmentRatio"> = {
    tax: clamp(median(taxRates) ?? 0.25, 0, 0.4),
    daRatio: clamp(ratioMedian(year => year.da / year.revenue), 0, 0.25),
    capexRatio: clamp(ratioMedian(year => year.capex / year.revenue), 0, 0.3),
    nwcRatio: clamp(ratioMedian(year => year.nwc / year.revenue), -2, 2),
    leaseReinvestmentRatio: clamp(ratioMedian(year => year.rouDepreciation / year.revenue), 0, 0.25),
  };
  const growthPath = generateRevenueGrowthPath(basis.currentGrowth, basis.normalizedGrowth);
  const marginPath = generateMarginPath(basis.currentMargin, basis.normalizedMargin);
  return {
    years: Array.from({ length: 5 }, (_, index) => ({ ...stable, growth: growthPath[index], margin: marginPath[index] })),
    wacc: 0.10, terminalGrowth: 0.025, extraCash: 0, extraDebt: 0, nonOperatingAssets: 0, normalization: "latest",
  };
}

export function applyAnnualAssumptionToAll(base: Assumptions, field: keyof AnnualAssumption, value: number): Assumptions {
  return { ...base, years: base.years.map(year => ({ ...year, [field]: value })) };
}

export function generateScenarioAssumptions(base: Assumptions, scenario: Scenario): Assumptions {
  if (scenario === "neutral") return structuredClone(base);
  const direction = scenario === "optimistic" ? 1 : -1;
  return {
    ...structuredClone(base),
    years: base.years.map((year, index) => {
      const progress = index / 4;
      return {
        ...year,
        growth: clamp(year.growth + direction * (0.01 + 0.015 * progress), -0.9, 1),
        margin: clamp(year.margin + direction * (0.003 + 0.012 * progress), -1, 1),
        capexRatio: Math.max(0, year.capexRatio - direction * 0.005),
      };
    }),
    wacc: base.wacc - direction * 0.01,
    terminalGrowth: base.terminalGrowth + direction * 0.005,
  };
}
