import type { StockData } from "./finance";
import type { AnnualAssumption, Assumptions, Scenario } from "./dcf";
import { estimateMarginTrend, type MarginTrend } from "./marginForecast.ts";
import { detectStructuralDecline, estimateNormalizedGrowth, estimateRevenueTrend, generateRevenueGrowthPath, generateScenarioRevenuePath, type RevenueRegime, type RevenueTrend, type StructuralDeclineEvidence } from "./revenueForecast.ts";

export { generateRevenueGrowthPath } from "./revenueForecast.ts";

export type CompanyProfile = "turnaround" | "cyclical" | "stable" | "insufficient";
export type AssumptionBasis = {
  profile: CompanyProfile;
  currentGrowth: number;
  normalizedGrowth: number;
  sustainableGrowth: number;
  terminalGrowth: number;
  historicalGrowth: number | null;
  historicalGrowthSource: string;
  sustainableGrowthSource: string;
  maturitySource: string;
  revenueRegime: RevenueRegime;
  trend: RevenueTrend;
  structuralDecline: StructuralDeclineEvidence;
  marginTrend: MarginTrend;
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
  const annual = data.years.filter(year => year.revenue > 0).sort((a, b) => b.year - a.year).slice(0, 5);
  const latest = annual[0];
  const margins = annual.map(year => year.ebit / year.revenue);
  const growthObservations = annual.slice(0, -1).map((year, index) => {
    const older = annual[index + 1], gap = year.year - older.year;
    return { value: gap > 0 && older.revenue > 0 ? Math.pow(year.revenue / older.revenue, 1 / gap) - 1 : Number.NaN, gap, recentYear: year.year, olderYear: older.year };
  }).filter(observation => Number.isFinite(observation.value));
  const warnings: string[] = [];
  const annualGrowth = growthObservations[0]?.value ?? 0;
  const historicalGrowth = median(growthObservations.map(observation => observation.value));
  const annualGrowthSource = growthObservations[0]
    ? growthObservations[0].gap === 1 ? `${latest.year} 实际收入同比` : `${growthObservations[0].olderYear}–${growthObservations[0].recentYear} 年收入 CAGR`
    : "可用收入同比不足";
  const trend = estimateRevenueTrend(data, annualGrowth, annualGrowthSource);
  const structuralDecline = detectStructuralDecline(annual, trend);
  const revenueRegime: RevenueRegime = structuralDecline.confirmed ? "structural-decline"
    : !growthObservations.length && trend.estimatedFiscalRevenue === null ? "insufficient"
    : annualGrowth < -.05 || trend.nearTermGrowth < -.02 || (annual[0]?.ebit ?? 0) < 0 ? "recovery" : "normal";
  const normal = estimateNormalizedGrowth(historicalGrowth, trend, data.industry, structuralDecline.confirmed);
  const currentGrowth = trend.nearTermGrowth;
  const currentMargin = margins[0] ?? 0;
  const profile = detectCompanyProfile(currentMargin, margins);
  const profitableMargins = margins.filter(value => value > 0);
  const historicalMargin = median(margins);
  const normalizedMargin = profile === "turnaround"
    ? median(profitableMargins) ?? currentMargin
    : historicalMargin ?? currentMargin;
  // Keep the existing FY-based company profile and normalized margin target.
  // Only the Y1 anchor changes; revenue regime/scenarios are untouched.
  const marginTrend = estimateMarginTrend(data, trend);
  if (!growthObservations.length) warnings.push("缺少连续年度收入数据：增长率暂按 0% 保留，无法推断长期正常化水平。");
  else if (growthObservations.length < 3) warnings.push(`收入增速仅有 ${growthObservations.length} 个历史样本，长期增长判断较弱。`);
  if (growthObservations.some(observation => observation.gap > 1)) warnings.push("收入年度数据存在缺口：跨年增速已换算为年化 CAGR。");
  if (!margins.length) warnings.push("缺少可用 EBIT 利润率：暂按 0% 保留。");
  else if (margins.length < 3) warnings.push(`EBIT 利润率仅有 ${margins.length} 个历史样本，正常化判断较弱。`);
  if (profile === "turnaround" && !profitableMargins.length) warnings.push("未找到历史盈利年份：不自动假设扭亏，利润率暂保持最新实际水平。");
  else if (profile === "turnaround" && profitableMargins.length < 2) warnings.push("历史盈利年份仅有 1 年，扭亏目标的不确定性较高。");
  warnings.push(...trend.warnings);
  warnings.push(...marginTrend.warnings);
  if (historicalGrowth !== null && historicalGrowth < -.05 && !structuralDecline.confirmed) warnings.push("历史收入增速明显为负，仅作参考；中性路径假设持续经营并逐步稳定，尚不代表复苏已被证实。");
  if (structuralDecline.confirmed) warnings.push("收入、TTM、利润率和现金流四组条件同时恶化：按结构性衰退情景保留负增长，并使用负的永续增长假设。");
  return {
    profile, revenueRegime, trend, structuralDecline, marginTrend,
    currentGrowth: clamp(currentGrowth, -0.75, 1),
    normalizedGrowth: revenueRegime === "insufficient" ? clamp(currentGrowth, -.75, 1) : normal.normalizedGrowth,
    sustainableGrowth: revenueRegime === "insufficient" ? clamp(currentGrowth, -.75, 1) : normal.sustainableGrowth,
    terminalGrowth: normal.terminalGrowth, historicalGrowth, maturitySource: normal.maturitySource,
    historicalGrowthSource: growthObservations.length ? `近 ${growthObservations.length} 期收入年化增速中位数（参考）` : "历史增速不足",
    sustainableGrowthSource: structuralDecline.confirmed ? "结构性衰退持续增长假设" : "可持续增长（接近永续增长）",
    currentMargin: clamp(marginTrend.margin, -0.5, 0.7), normalizedMargin: clamp(normalizedMargin, -0.5, 0.7),
    growthSource: trend.source,
    normalizedGrowthSource: revenueRegime === "insufficient" ? "数据不足，沿用当前增长率" : "正常化增长（综合趋势及长期约束）",
    marginSource: marginTrend.source,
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
    // Capitalized leases: future ROU asset replacement proxy, NOT total rent,
    // lease interest or principal payments. Existing lease debt is bridged once.
    leaseReinvestmentRatio: clamp(ratioMedian(year => year.rouDepreciation / year.revenue), 0, 0.25),
  };
  const growthPath = generateRevenueGrowthPath(basis.currentGrowth, basis.normalizedGrowth, basis.sustainableGrowth);
  const marginPath = generateMarginPath(basis.currentMargin, basis.normalizedMargin);
  return {
    years: Array.from({ length: 5 }, (_, index) => ({ ...stable, growth: growthPath[index], margin: marginPath[index] })),
    wacc: 0.10, terminalGrowth: basis.terminalGrowth, extraCash: 0, extraDebt: 0, nonOperatingAssets: 0, normalization: "latest",
    revenueModel: { regime: basis.revenueRegime, nearTermGrowth: basis.currentGrowth, normalizedGrowth: basis.normalizedGrowth, sustainableGrowth: basis.sustainableGrowth, defaultPath: growthPath },
  };
}

export function applyAnnualAssumptionToAll(base: Assumptions, field: keyof AnnualAssumption, value: number): Assumptions {
  return { ...base, years: base.years.map(year => ({ ...year, [field]: value })) };
}

export function generateScenarioAssumptions(base: Assumptions, scenario: Scenario): Assumptions {
  if (scenario === "neutral") return structuredClone(base);
  const direction = scenario === "optimistic" ? 1 : -1;
  const scenarioGrowth = base.revenueModel ? generateScenarioRevenuePath(base.revenueModel, scenario) : null;
  return {
    ...structuredClone(base),
    years: base.years.map((year, index) => {
      const progress = index / 4;
      return {
        ...year,
        // Add the scenario difference to the current user input; never regenerate
        // and replace manually edited base cells from their original defaults.
        growth: clamp(year.growth + (scenarioGrowth && base.revenueModel ? scenarioGrowth[index] - base.revenueModel.defaultPath[index] : direction * (0.01 + 0.015 * progress)), -0.9, 1),
        margin: clamp(year.margin + direction * (0.003 + 0.012 * progress), -1, 1),
        capexRatio: Math.max(0, year.capexRatio - direction * 0.005),
      };
    }),
    wacc: base.wacc - direction * 0.01,
    terminalGrowth: clamp(base.terminalGrowth + (scenarioGrowth && base.revenueModel
      ? scenarioGrowth[4] - base.revenueModel.defaultPath[4] : direction * .005), -.10, .08),
  };
}
