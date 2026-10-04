import type { StockData } from "./finance";
import type { RevenueTrend } from "./revenueForecast";

export type MarginTrend = {
  margin: number;
  kind: "fy-estimate" | "ttm" | "latest-fy";
  source: string;
  annualMargin: number;
  ttmEbit: number | null;
  ttmRevenue: number | null;
  estimatedFiscalEbit: number | null;
  estimatedFiscalRevenue: number | null;
  ebitSeasonalShare: number | null;
  seasonalitySamples: number;
  warnings: string[];
};

const finite = (value: number | null | undefined): value is number => value != null && Number.isFinite(value);
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const stableShares = (values: number[]) => {
  const center = median(values);
  // A conservative modelling guard, not a statistical guarantee: at least
  // three comparable FY/YTD observations within 25% of their median share.
  return values.length >= 3 && center > 0 && values.every(value => value > 0 && value <= 1 && Math.abs(value / center - 1) <= .25);
};

export function estimateMarginTrend(data: StockData, revenueTrend: RevenueTrend): MarginTrend {
  const annual = data.years.filter(year => year.revenue > 0).sort((a, b) => b.year - a.year).slice(0, 5);
  const latest = annual[0];
  const annualAvailable = latest && latest.ebitAvailable !== false && finite(latest.ebit);
  const annualMargin = annualAvailable ? latest.ebit / latest.revenue : 0;
  const result: MarginTrend = {
    margin: annualMargin, annualMargin, kind: "latest-fy",
    source: latest ? `${latest.year + 1}E EBIT Margin：基于 ${latest.year} 完整年报` : "可用 EBIT 数据不足",
    ttmEbit: null, ttmRevenue: null, estimatedFiscalEbit: null, estimatedFiscalRevenue: null,
    ebitSeasonalShare: null, seasonalitySamples: 0, warnings: [],
  };
  if (!annualAvailable) {
    result.warnings.push("最近完整年报 EBIT 缺失，无法可靠组合 TTM 或全年利润预测。");
    return result;
  }
  // Reuse the revenue generator's latest disclosed YTD period. This keeps
  // both Y1 anchors on the same reporting cutoff without changing revenue.
  const current = revenueTrend.currentInterim, previous = revenueTrend.previousInterim;
  if (!current) {
    if (data.latestReport > latest.reportDate) result.warnings.push("中期 EBIT 数据不足：Y1 利润率回退到最近完整年报。");
    return result;
  }
  const periodName = `${current.reportDate.slice(0, 4)}${current.reportDate.endsWith("03-31") ? "Q1" : current.reportDate.endsWith("06-30") ? "H1" : "Q1–Q3"}`;
  if (finite(current.ebit) && previous && finite(previous.ebit)) {
    const ttmRevenue = latest.revenue + current.revenue - previous.revenue;
    const ttmEbit = latest.ebit + current.ebit - previous.ebit;
    if (finite(ttmEbit) && finite(ttmRevenue) && ttmRevenue > 0) {
      result.ttmEbit = ttmEbit;
      result.ttmRevenue = ttmRevenue;
      result.margin = ttmEbit / ttmRevenue;
      result.kind = "ttm";
      result.source = `${latest.year + 1}E EBIT Margin：基于 TTM（截至 ${periodName}）`;
    }
  }
  const asOf = data.asOf.slice(0, 10), suffix = current.reportDate.slice(4);
  const periods = (data.operatingPeriods ?? []).filter(period => period.reportDate <= asOf && period.noticeDate <= asOf);
  const samples = annual.slice(0, 3).flatMap(year => {
    const period = periods.find(period => period.reportDate === `${year.year}${suffix}`);
    // Profit sign changes or tiny/negative FY EBIT make proportional profit
    // seasonality unreliable. Do not scale H1 profit with revenue seasonality.
    return year.ebitAvailable !== false && finite(year.ebit) && year.ebit > 0 && period && finite(period.ebit) && period.ebit > 0
      ? [{ year: year.year, ebitShare: period.ebit / year.ebit, revenueShare: period.revenue / year.revenue }] : [];
  });
  result.seasonalitySamples = samples.length;
  const reliableEstimate = finite(current.ebit) && current.ebit > 0
    && finite(revenueTrend.estimatedFiscalRevenue) && revenueTrend.estimatedFiscalRevenue > 0
    && samples.length === 3 && samples.every((sample, index) => sample.year === latest.year - index)
    && stableShares(samples.map(sample => sample.ebitShare)) && stableShares(samples.map(sample => sample.revenueShare));
  if (reliableEstimate) {
    const ebitShare = median(samples.map(sample => sample.ebitShare));
    const estimatedEbit = current.ebit! / ebitShare;
    const estimatedMargin = estimatedEbit / revenueTrend.estimatedFiscalRevenue!;
    if (finite(estimatedMargin)) {
      result.ebitSeasonalShare = ebitShare;
      result.estimatedFiscalEbit = estimatedEbit;
      result.estimatedFiscalRevenue = revenueTrend.estimatedFiscalRevenue;
      result.margin = estimatedMargin;
      result.kind = "fy-estimate";
      result.source = `${latest.year + 1}E EBIT Margin：基于 ${periodName}＋收入/EBIT各自季节性估算`;
      result.warnings.push("Y1 全年利润率为季节性模型估计，并非公司业绩指引；三年稳定性门槛不保证未来季节性不变。");
    }
  } else if (result.kind === "ttm") {
    result.warnings.push("历史 EBIT 季节性样本不足、正负转换或波动较大：不强行推算全年利润；Y1 采用 TTM 利润率，非全年业绩预测。");
  }
  if (result.kind === "latest-fy") result.warnings.push("最新中期 EBIT / 去年同期 EBIT 不完整且全年利润估计不可靠：Y1 利润率回退到最近完整年报。");
  return result;
}
