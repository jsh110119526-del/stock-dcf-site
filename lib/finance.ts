export type Report = Record<string, string | number | null>;

export type FinancialYear = {
  year: number; reportDate: string; noticeDate: string; revenue: number; ebit: number;
  netProfit: number; ocf: number; capex: number; da: number; rouDepreciation: number; nwc: number;
  deltaNwc: number | null; leaseReinvestment: number | null; taxRate: number | null; fcff: number | null; cash: number; debt: number; minority: number;
  ebitAvailable?: boolean; ocfAvailable?: boolean;
};

// Income and cash-flow interim values are cumulative year-to-date amounts.
export type OperatingPeriod = {
  reportDate: string; noticeDate: string; revenue: number;
  ebit: number | null; ocf: number | null;
};

export type StockData = {
  code: string; name: string; market: string; industry: string;
  asOf: string; latestReport: string; latestNotice: string;
  price: number | null; quoteTime: string | null; shares: number | null;
  sharesSource: "equity_history" | null; sharesReportDate: string | null; sharesNoticeDate: string | null; reportedShareCapital: number | null;
  years: FinancialYear[];
  operatingPeriods?: OperatingPeriod[];
  latestBalance: { reportDate: string; cash: number; debt: number; minority: number; currentMaturities: number; leaseLiability: number; financialAssets: number };
  sourceUrls: { income: string; balance: string; cashflow: string; equity: string; quote: string };
  warnings: string[]; criticalMissing: string[]; unsupported: boolean;
};

const API = "https://datacenter.eastmoney.com/securities/api/data/v1/get";
const QUOTE = "https://push2.eastmoney.com/api/qt/stock/get";
const num = (x: unknown) => typeof x === "number" && Number.isFinite(x) ? x : 0;
const nullable = (x: unknown): number | null => typeof x === "number" && Number.isFinite(x) ? x : null;
const val = (r: Report, k: string) => num(r[k]);
const date = (r: Report, k: string) => String(r[k] ?? "").slice(0, 10);
const missing = (r: Report, k: string) => r[k] === null || r[k] === undefined;

function operatingEbit(income: Report): number {
  // Capitalized lease basis: retain ROU depreciation in operating profit;
  // add financing interest back (including lease interest when disclosed in
  // FE_INTEREST_EXPENSE). Do NOT add total rents back or deduct them again.
  // Aggregated fields cannot verify lease-interest completeness: see warnings.
  return val(income, "OPERATE_PROFIT") - val(income, "INVEST_INCOME") - val(income, "OTHER_INCOME") - val(income, "ASSET_DISPOSAL_INCOME") + val(income, "FE_INTEREST_EXPENSE");
}

export function extractOperatingPeriods(incomes: Report[], cashflows: Report[], asOf: string): OperatingPeriod[] {
  const disclosed = (report: Report) => date(report, "REPORT_DATE") <= asOf && date(report, "NOTICE_DATE") <= asOf;
  const cashflowsByDate = new Map(cashflows.filter(disclosed).map(report => [date(report, "REPORT_DATE"), report]));
  return incomes.filter(report => disclosed(report) && /-(03-31|06-30|09-30)$/.test(date(report, "REPORT_DATE")) && (nullable(report.TOTAL_OPERATE_INCOME) ?? 0) > 0)
    .map(income => {
      const reportDate = date(income, "REPORT_DATE"), cashflow = cashflowsByDate.get(reportDate);
      return { reportDate, noticeDate: date(income, "NOTICE_DATE"), revenue: val(income, "TOTAL_OPERATE_INCOME"),
        ebit: missing(income, "OPERATE_PROFIT") ? null : operatingEbit(income),
        ocf: cashflow ? nullable(cashflow.NETCASH_OPERATE) : null };
    }).sort((a, b) => b.reportDate.localeCompare(a.reportDate));
}

function marketOf(code: string) {
  if (/^(60|68)/.test(code)) return { suffix: "SH", secid: "1" };
  if (/^(00|30)/.test(code)) return { suffix: "SZ", secid: "0" };
  throw new Error("目前支持沪深两市的非金融 A 股；北交所及其他代码暂不支持。请输入例如 603018。");
}

function reportUrl(reportName: string, secucode: string, equity = false) {
  const u = new URL(API);
  for (const [key, value] of Object.entries({ reportName, columns: "ALL", filter: `(SECUCODE="${secucode}")`, pageNumber: "1", pageSize: "24", sortColumns: equity ? "END_DATE" : "REPORT_DATE", sortTypes: "-1", source: "HSF10", client: "PC" })) u.searchParams.set(key, value);
  return u.toString();
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0", "Referer": "https://data.eastmoney.com/" }, signal: AbortSignal.timeout(12000), cache: "no-store" });
  if (!response.ok) throw new Error(`数据源返回 HTTP ${response.status}`);
  return response.json() as Promise<T>;
}

async function reports(url: string): Promise<Report[]> {
  const json = await fetchJson<{ success: boolean; result?: { data?: Report[] } }>(url);
  if (!json.success || !Array.isArray(json.result?.data)) throw new Error("财报数据源暂不可用，请稍后重试。");
  return json.result.data;
}

function debt(r: Report) {
  // The broad one-year non-current liability line can contain current lease and non-interest items.
  // Do not add it wholesale on top of the separately disclosed lease liability.
  return ["SHORT_LOAN", "LONG_LOAN", "BOND_PAYABLE", "SHORT_BOND_PAYABLE", "SHORT_FIN_PAYABLE", "LEASE_LIAB"].reduce((sum, key) => sum + val(r, key), 0);
}

function nwc(r: Report) {
  return val(r, "ACCOUNTS_RECE") + val(r, "NOTE_RECE") + val(r, "INVENTORY") + val(r, "CONTRACT_ASSET") + val(r, "PREPAYMENT")
    - val(r, "ACCOUNTS_PAYABLE") - val(r, "NOTE_PAYABLE") - val(r, "CONTRACT_LIAB") - val(r, "ADVANCE_RECEIVABLES");
}

export function latestDisclosedShares(rows: Report[], asOf: string): { shares: number; effectiveDate: string; noticeDate: string } | null {
  const eligible = rows.filter(r => (nullable(r.TOTAL_SHARES) ?? 0) > 0 && date(r, "NOTICE_DATE") <= asOf && date(r, "END_DATE") <= asOf);
  eligible.sort((a,b) => date(b, "END_DATE").localeCompare(date(a, "END_DATE")) || date(b, "NOTICE_DATE").localeCompare(date(a, "NOTICE_DATE")));
  const row = eligible[0];
  return row ? { shares: nullable(row.TOTAL_SHARES)!, effectiveDate: date(row, "END_DATE"), noticeDate: date(row, "NOTICE_DATE") } : null;
}

export async function getStockData(rawCode: string): Promise<StockData> {
  const code = rawCode.trim();
  if (!/^\d{6}$/.test(code)) throw new Error("请输入 6 位股票代码，例如 603018。");
  const market = marketOf(code);
  const secucode = `${code}.${market.suffix}`;
  const sourceUrls = {
    income: reportUrl("RPT_F10_FINANCE_GINCOME", secucode),
    balance: reportUrl("RPT_F10_FINANCE_GBALANCE", secucode),
    cashflow: reportUrl("RPT_F10_FINANCE_GCASHFLOW", secucode),
    equity: reportUrl("RPT_F10_EH_EQUITY", secucode, true),
    quote: `${QUOTE}?secid=${market.secid}.${code}&fields=f43,f57,f58,f59,f86,f127`,
  };
  const [incomes, balances, cashflows, equityRows, quoteResult] = await Promise.all([
    reports(sourceUrls.income), reports(sourceUrls.balance), reports(sourceUrls.cashflow),
    reports(sourceUrls.equity).catch(() => []),
    fetchJson<{ data?: { f43?: number; f58?: string; f59?: number; f86?: number; f127?: string } }>(sourceUrls.quote).catch(() => null),
  ]);
  if (!incomes.length || !balances.length || !cashflows.length) throw new Error("没有查到这只股票的完整三大报表。");
  const balancesByDate = new Map(balances.map(r => [date(r, "REPORT_DATE"), r]));
  const cashflowsByDate = new Map(cashflows.map(r => [date(r, "REPORT_DATE"), r]));
  const warnings: string[] = [];
  const years = incomes.filter(r => date(r, "REPORT_DATE").endsWith("12-31")).slice(0, 5).map((income) => {
    const reportDate = date(income, "REPORT_DATE");
    const balance = balancesByDate.get(reportDate);
    const cf = cashflowsByDate.get(reportDate);
    if (!balance || !cf) return null;
    const revenue = val(income, "TOTAL_OPERATE_INCOME");
    const ebit = operatingEbit(income);
    // ROU depreciation is non-cash. It belongs in D&A, not cash Capex/rent.
    const rouDepreciation = val(cf, "USERIGHT_ASSET_AMORTIZE");
    const da = val(cf, "FA_IR_DEPR") + val(cf, "IA_AMORTIZE") + val(cf, "LPE_AMORTIZE") + rouDepreciation;
    const capex = val(cf, "CONSTRUCT_LONG_ASSET");
    const taxRate = val(income, "TOTAL_PROFIT") > 0 && !missing(income, "INCOME_TAX") ? Math.min(0.4, Math.max(0, val(income, "INCOME_TAX") / val(income, "TOTAL_PROFIT"))) : null;
    if (missing(cf, "USERIGHT_ASSET_AMORTIZE")) warnings.push(`${reportDate.slice(0,4)} 年使用权资产折旧未披露，按 0 处理。`);
    const row: FinancialYear = { year: Number(reportDate.slice(0, 4)), reportDate, noticeDate: date(income, "NOTICE_DATE"), revenue, ebit, netProfit: val(income, "NETPROFIT"), ocf: val(cf, "NETCASH_OPERATE"), capex, da, rouDepreciation, nwc: nwc(balance), deltaNwc: null, leaseReinvestment: null, taxRate, fcff: null, cash: val(balance, "MONETARYFUNDS"), debt: debt(balance), minority: val(balance, "MINORITY_EQUITY") };
    row.ebitAvailable = !missing(income, "OPERATE_PROFIT");
    row.ocfAvailable = !missing(cf, "NETCASH_OPERATE");
    return row;
  }).filter((x): x is FinancialYear => x !== null).sort((a, b) => b.year - a.year);
  if (!years.length) throw new Error("没有找到可对齐的年度利润表、现金流量表和资产负债表。");
  if (years.length < 3) warnings.push("可用年度数据少于 3 年，增长率与利润率的历史参考较弱。");
  for (let i = 0; i < years.length - 1; i++) {
    const y = years[i], prior = years[i + 1];
    y.deltaNwc = y.nwc - prior.nwc;
    const balance = balancesByDate.get(y.reportDate), oldBalance = balancesByDate.get(prior.reportDate);
    if (balance && oldBalance && !missing(balance, "USERIGHT_ASSET") && !missing(oldBalance, "USERIGHT_ASSET")) {
      // Historical ROU additions proxy; remeasurement/impairment/disposals
      // cannot be separated from aggregate data. This is NOT lease cash paid.
      y.leaseReinvestment = Math.max(0, val(balance, "USERIGHT_ASSET") - val(oldBalance, "USERIGHT_ASSET") + y.rouDepreciation);
    }
    if ((y.taxRate !== null || y.ebit <= 0) && y.leaseReinvestment !== null) y.fcff = y.ebit - Math.max(0, y.ebit) * (y.taxRate ?? 0) + y.da - y.capex - y.leaseReinvestment - y.deltaNwc;
  }
  const latestBalance = balances[0];
  const latestIncome = incomes[0];
  const latestAnnualIncome = incomes.find(r => date(r, "REPORT_DATE") === years[0].reportDate);
  const latestAnnualCashflow = cashflowsByDate.get(years[0].reportDate);
  const criticalMissing: string[] = [];
  if (!latestAnnualIncome || missing(latestAnnualIncome, "TOTAL_OPERATE_INCOME")) criticalMissing.push("最新完整年报营业总收入");
  if (!latestAnnualIncome || missing(latestAnnualIncome, "OPERATE_PROFIT")) criticalMissing.push("最新完整年报营业利润");
  if (!latestAnnualCashflow || missing(latestAnnualCashflow, "CONSTRUCT_LONG_ASSET")) criticalMissing.push("最新完整年报现金资本开支");
  if (missing(latestBalance, "MONETARYFUNDS")) criticalMissing.push("最新资产负债表货币资金");
  if (criticalMissing.length) warnings.push(`关键字段缺失：${criticalMissing.join("、")}；停止自动估值，避免将缺失数据当作 0。`);
  const q = quoteResult?.data;
  const quotePrice = typeof q?.f43 === "number" && q.f43 > 0 && typeof q.f59 === "number" && q.f59 >= 0 && q.f59 <= 4 ? q.f43 / Math.pow(10, q.f59) : null;
  const equity = latestDisclosedShares(equityRows, new Date().toISOString().slice(0,10));
  const shares = equity?.shares ?? null;
  const sharesSource = shares ? "equity_history" : null;
  const reportedCapital = nullable(latestBalance.SHARE_CAPITAL);
  if (!quotePrice) warnings.push("行情接口暂不可用：仅显示内在价值，无法计算相对现价空间。");
  if (!shares) warnings.push("股本变动接口未返回已披露实际总股数；不会用股本金额猜测股数，暂停每股估值。");
  if (shares && reportedCapital && Math.abs(shares / reportedCapital - 1) > 0.01) warnings.push("实际总股数与财报股本金额不同：每股面值可能不是 1 元。每股估值只使用实际总股数。");
  const industry = String(q?.f127 ?? latestIncome.INDUSTRY_NAME ?? "未分类");
  const unsupported = /银行|保险|证券|多元金融|金融服务/.test(industry) || /^(000001|600000|601[0-9]{3})$/.test(code) && /金融/.test(industry);
  if (unsupported) warnings.push("金融企业的营运资本、债务和现金口径与一般企业不同，本页 FCFF 模型不适用。");
  warnings.push("货币资金可能包含受限资金；默认未加回非经营金融资产。请按公告附注在下方桥接项中手工修正。");
  warnings.push("一年内到期非流动负债未自动计入有息债务：该汇总项可含租赁及非有息负债，直接相加可能重计。请核对附注后在额外有息债务中录入应计部分。");
  warnings.push("采用租赁资本化近似：EBIT 保留使用权折旧、加回已披露融资利息；D&A 含使用权折旧。未来租赁再投资按使用权折旧/收入中位数估计资产替换，不扣全部租金或偿还本金；现有长期租赁负债仅在股权桥接扣一次。");
  warnings.push("聚合财报无法完整核实租赁利息、短期/可变租金、新增使用权资产和重估变动；租赁再投资是资产替换假设，不是已核实现金支出，租赁密集型公司需按附注校正。");
  return {
    code, name: String(latestIncome.SECURITY_NAME_ABBR ?? q?.f58 ?? code), market: market.suffix, industry,
    operatingPeriods: extractOperatingPeriods(incomes, cashflows, new Date().toISOString().slice(0, 10)),
    asOf: new Date().toISOString(), latestReport: date(latestIncome, "REPORT_DATE"), latestNotice: date(latestIncome, "NOTICE_DATE"),
    price: quotePrice, quoteTime: typeof q?.f86 === "number" ? new Date(q.f86 * 1000).toISOString() : null, shares, sharesSource, sharesReportDate: equity?.effectiveDate ?? null, sharesNoticeDate: equity?.noticeDate ?? null, reportedShareCapital: reportedCapital,
    years, latestBalance: { reportDate: date(latestBalance, "REPORT_DATE"), cash: val(latestBalance, "MONETARYFUNDS"), debt: debt(latestBalance), minority: val(latestBalance, "MINORITY_EQUITY"), currentMaturities: val(latestBalance, "NONCURRENT_LIAB_1YEAR"), leaseLiability: val(latestBalance, "LEASE_LIAB"), financialAssets: val(latestBalance, "TRADE_FINASSET_NOTFVTPL") + val(latestBalance, "TRADE_FINASSET") + val(latestBalance, "OTHER_NONCURRENT_FINASSET") },
    sourceUrls, warnings, criticalMissing, unsupported,
  };
}
