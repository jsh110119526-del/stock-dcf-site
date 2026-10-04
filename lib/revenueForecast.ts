import type { FinancialYear, OperatingPeriod, StockData } from "./finance";
import type { Scenario } from "./dcf";

export type RevenueRegime = "normal" | "recovery" | "structural-decline" | "insufficient";
export type RevenueModel = {
  regime: RevenueRegime;
  nearTermGrowth: number;
  normalizedGrowth: number;
  sustainableGrowth: number;
  defaultPath: number[];
};
export type RevenueTrend = {
  nearTermGrowth: number; source: string;
  currentInterim: OperatingPeriod | null; previousInterim: OperatingPeriod | null;
  estimatedFiscalRevenue: number | null; seasonalShare: number | null; seasonalitySamples: number;
  ttmRevenue: number | null; priorTtmRevenue: number | null;
  ttmGrowth: number | null; interimGrowth: number | null;
  warnings: string[];
};
export type StructuralDeclineEvidence = {
  consecutiveAnnualDecline: boolean;
  latestTtmDecline: boolean;
  profitNotImproving: boolean;
  cashflowDeteriorating: boolean;
  confirmed: boolean;
};

const clamp = (value: number, minimum: number, maximum: number) => Math.max(minimum, Math.min(maximum, value));
const median = (values: number[]) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? (sorted[Math.floor(sorted.length / 2)] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2 : null;
};
const annualYears = (data: StockData) => data.years.filter(year => Number.isFinite(year.revenue) && year.revenue > 0).sort((a, b) => b.year - a.year).slice(0, 5);
const lerp = (from: number, to: number, progress: number) => from + (to - from) * progress;
const periodName = (date: string) => `${date.slice(0, 4)}${date.endsWith("03-31") ? "Q1" : date.endsWith("06-30") ? "H1" : "Q1–Q3"}`;

export function estimateRevenueTrend(data: StockData, annualGrowth: number, annualSource: string): RevenueTrend {
  const annual = annualYears(data), latest = annual[0];
  const result: RevenueTrend = { nearTermGrowth: annualGrowth, source: annualSource,
    currentInterim: null, previousInterim: null, estimatedFiscalRevenue: null,
    seasonalShare: null, seasonalitySamples: 0, ttmRevenue: null, priorTtmRevenue: null,
    ttmGrowth: null, interimGrowth: null, warnings: [] };
  if (!latest) return result;
  const asOf = data.asOf.slice(0, 10);
  const periods = (data.operatingPeriods ?? []).filter(period => period.revenue > 0 && period.reportDate <= asOf && period.noticeDate <= asOf)
    .sort((a, b) => b.reportDate.localeCompare(a.reportDate));
  // Forecast Y1 is the year after the latest complete FY used by the DCF engine.
  const current = periods.find(period => Number(period.reportDate.slice(0, 4)) === latest.year + 1);
  if (!current) {
    if (data.latestReport > latest.reportDate) result.warnings.push("最新中期报告缺少可比经营数据，Y1 暂参考最近年报趋势。");
    return result;
  }
  const suffix = current.reportDate.slice(4);
  const previous = periods.find(period => period.reportDate === `${latest.year}${suffix}`) ?? null;
  const older = periods.find(period => period.reportDate === `${latest.year - 1}${suffix}`);
  const priorAnnual = annual.find(year => year.year === latest.year - 1);
  result.currentInterim = current;
  result.previousInterim = previous;
  if (previous) {
    result.interimGrowth = current.revenue / previous.revenue - 1;
    const ttm = latest.revenue + current.revenue - previous.revenue;
    result.ttmRevenue = ttm > 0 ? ttm : null;
    if (older && priorAnnual) {
      const priorTtm = priorAnnual.revenue + previous.revenue - older.revenue;
      if (priorTtm > 0 && ttm > 0) {
        result.priorTtmRevenue = priorTtm;
        result.ttmGrowth = ttm / priorTtm - 1;
      }
    }
  }
  const seasonalShares = annual.slice(0, 3).flatMap(year => {
    const interim = periods.find(period => period.reportDate === `${year.year}${suffix}`);
    const share = interim ? interim.revenue / year.revenue : null;
    return share !== null && share > 0 && share <= 1 ? [share] : [];
  });
  const seasonalShare = median(seasonalShares);
  if (seasonalShare !== null) {
    result.seasonalShare = seasonalShare;
    result.seasonalitySamples = seasonalShares.length;
    result.estimatedFiscalRevenue = current.revenue / seasonalShare;
    result.nearTermGrowth = result.estimatedFiscalRevenue / latest.revenue - 1;
    result.source = `${periodName(current.reportDate)}＋历史季节性 → FY${latest.year + 1}估计`;
    if (seasonalShares.length < 2) result.warnings.push("同期收入占全年比例仅有 1 个历史样本，全年收入估计不确定性较高。");
  } else if (result.ttmRevenue !== null) {
    // This is the TTM/FY bridge, not year-on-year TTM growth.
    result.nearTermGrowth = result.ttmRevenue / latest.revenue - 1;
    result.source = `${periodName(current.reportDate)} TTM 相对 FY${latest.year}`;
    result.warnings.push("历史季节性不足：Y1 暂用 TTM 相对最近年报的收入变化，不视为完整年度预测。");
  } else result.warnings.push("最新中期收入缺少去年同期与季节性样本，无法据此推断 Y1 增速。");
  if (result.ttmGrowth === null) result.warnings.push("缺少上年同期 TTM 组合，TTM 同比暂缺，不据此判定结构性衰退。");
  return result;
}

export function detectStructuralDecline(annual: FinancialYear[], trend: RevenueTrend): StructuralDeclineEvidence {
  const consecutiveAnnualDecline = annual.length >= 4 && annual.slice(0, 3).every((year, index) =>
    year.year - annual[index + 1].year === 1 && year.revenue < annual[index + 1].revenue);
  const latestTtmDecline = trend.ttmGrowth !== null && trend.ttmGrowth <= -.10 && trend.interimGrowth !== null && trend.interimGrowth < 0;
  const current = trend.currentInterim, previous = trend.previousInterim;
  // Require both annual and comparable interim margins, allowing only 0.2pp noise.
  const profitNotImproving = annual.length >= 2 && annual[0].ebitAvailable !== false && annual[1].ebitAvailable !== false && current?.ebit != null && previous?.ebit != null
    && annual[0].ebit / annual[0].revenue <= annual[1].ebit / annual[1].revenue + .002
    && current.ebit / current.revenue <= previous.ebit / previous.revenue + .002;
  const cashflowDeteriorating = annual.length >= 3 && annual.slice(0, 2).every((year, index) =>
    year.ocfAvailable !== false && annual[index + 1].ocfAvailable !== false && Number.isFinite(year.ocf) && Number.isFinite(annual[index + 1].ocf) && year.ocf < annual[index + 1].ocf)
    && current?.ocf != null && previous?.ocf != null && current.ocf < previous.ocf;
  return { consecutiveAnnualDecline, latestTtmDecline, profitNotImproving, cashflowDeteriorating,
    confirmed: consecutiveAnnualDecline && latestTtmDecline && profitNotImproving && cashflowDeteriorating };
}

export function estimateNormalizedGrowth(historicalMedianGrowth: number | null, trend: RevenueTrend, industry: string, structural: boolean, terminalGrowth = .025) {
  const knownMatureIndustry = /食品|饮料|零售|商贸|工程|建筑|公用|电力|交通|运输|采掘|有色|煤炭|钢铁|石油|化工/.test(industry);
  const growthStage = !knownMatureIndustry && historicalMedianGrowth !== null && historicalMedianGrowth > .15 && trend.nearTermGrowth > .10;
  const maturitySource = knownMatureIndustry ? "成熟型行业参考" : growthStage ? "持续高增长历史参考" : industry === "未分类" ? "行业信息不足，按成熟企业参考" : "成熟企业参考";
  if (structural) {
    const normalizedGrowth = clamp(.5 * (historicalMedianGrowth ?? trend.nearTermGrowth) + .5 * (trend.ttmGrowth ?? trend.nearTermGrowth), -.20, -.02);
    const sustainableGrowth = clamp(normalizedGrowth * .5, -.08, -.01);
    return { normalizedGrowth, sustainableGrowth, terminalGrowth: sustainableGrowth, maturitySource };
  }
  // History is a bounded reference; negative observations cannot become an
  // unqualified permanent-decline assumption for an ongoing business.
  const signals = [{ value: terminalGrowth, weight: .40 }];
  if (historicalMedianGrowth !== null) signals.push({ value: clamp(historicalMedianGrowth, -.03, .10), weight: .20 });
  if (trend.ttmGrowth !== null) signals.push({ value: clamp(trend.ttmGrowth, -.05, .15), weight: .25 });
  if (trend.interimGrowth !== null) signals.push({ value: clamp(trend.interimGrowth, -.05, .15), weight: .15 });
  const normalizedGrowth = clamp(signals.reduce((sum, signal) => sum + signal.value * signal.weight, 0) / signals.reduce((sum, signal) => sum + signal.weight, 0), 0, growthStage ? .12 : .06);
  const sustainableGrowth = clamp(lerp(terminalGrowth, normalizedGrowth, .20), 0, growthStage ? .08 : .06);
  return { normalizedGrowth, sustainableGrowth, terminalGrowth, maturitySource };
}

export function generateRevenueGrowthPath(nearTermGrowth: number, normalizedGrowth: number, sustainableGrowth: number, pace: "slow" | "base" | "fast" = "base"): number[] {
  // Y5 must be supplied explicitly. Never silently use the intermediate target
  // (or a historical median passed by an outdated caller) as long-run growth.
  if (![nearTermGrowth, normalizedGrowth, sustainableGrowth].every(Number.isFinite)) {
    throw new RangeError("Revenue path requires finite near-term, normalized and sustainable growth targets.");
  }
  const y1 = nearTermGrowth;
  const y2 = lerp(nearTermGrowth, normalizedGrowth, pace === "fast" ? .85 : pace === "slow" ? .30 : .55);
  const y3 = pace === "slow" ? lerp(nearTermGrowth, normalizedGrowth, .75) : normalizedGrowth;
  const y4 = lerp(normalizedGrowth, sustainableGrowth, pace === "fast" ? .85 : .65);
  const y5 = sustainableGrowth;
  return [y1, y2, y3, y4, y5];
}

export function generateScenarioRevenuePath(model: RevenueModel, scenario: Exclude<Scenario, "neutral">): number[] {
  const bull = scenario === "optimistic", recovery = model.regime === "recovery", structural = model.regime === "structural-decline";
  const near = model.nearTermGrowth + (bull ? .015 : -.015);
  const normalized = bull ? structural ? Math.max(0, model.normalizedGrowth + .06) : model.normalizedGrowth + .025
    : recovery ? Math.min(-.01, model.normalizedGrowth - .05) : model.normalizedGrowth - (structural ? .03 : .02);
  const sustainable = bull ? structural ? Math.max(0, model.sustainableGrowth + .04) : model.sustainableGrowth + (recovery ? .02 : .015)
    : recovery ? clamp(Math.min(-.02, model.nearTermGrowth * .25), -.12, -.02) : model.sustainableGrowth - (structural ? .03 : .015);
  const candidate = generateRevenueGrowthPath(near, normalized, sustainable, bull ? "fast" : "slow");
  // Preserve pointwise ordering even when a positive near-term spike is fading.
  return candidate.map((growth, index) => bull ? Math.max(growth, model.defaultPath[index] + .005) : Math.min(growth, model.defaultPath[index] - .005));
}
