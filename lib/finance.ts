export type Report = Record<string, string | number | null>;

export type FinancialYear = {
  year: number; reportDate: string; noticeDate: string; revenue: number; ebit: number;
  netProfit: number; ocf: number; capex: number; da: number; nwc: number;
  taxRate: number; fcff: number; cash: number; debt: number; minority: number;
};

export type StockData = {
  code: string; name: string; market: string; industry: string;
  asOf: string; latestReport: string; latestNotice: string;
  price: number | null; quoteTime: string | null; shares: number | null;
  sharesSource: "quote" | "share_capital" | null;
  years: FinancialYear[];
  latestBalance: { reportDate: string; cash: number; debt: number; minority: number };
  sourceUrls: { income: string; balance: string; cashflow: string; quote: string };
  warnings: string[]; unsupported: boolean;
};

const API = "https://datacenter.eastmoney.com/securities/api/data/v1/get";
const QUOTE = "https://push2.eastmoney.com/api/qt/stock/get";
const num = (x: unknown) => typeof x === "number" && Number.isFinite(x) ? x : 0;
const val = (r: Report, k: string) => num(r[k]);
const date = (r: Report, k: string) => String(r[k] ?? "").slice(0, 10);
const missing = (r: Report, k: string) => r[k] === null || r[k] === undefined;

function marketOf(code: string) {
  if (/^(60|68)/.test(code)) return { suffix: "SH", secid: "1" };
  if (/^(00|30)/.test(code)) return { suffix: "SZ", secid: "0" };
  throw new Error("目前支持沪深两市的非金融 A 股；北交所及其他代码暂不支持。请输入例如 603018。");
}

function reportUrl(reportName: string, secucode: string) {
  const u = new URL(API);
  for (const [key, value] of Object.entries({ reportName, columns: "ALL", filter: `(SECUCODE="${secucode}")`, pageNumber: "1", pageSize: "24", sortColumns: "REPORT_DATE", sortTypes: "-1", source: "HSF10", client: "PC" })) u.searchParams.set(key, value);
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
  return ["SHORT_LOAN", "LONG_LOAN", "NONCURRENT_LIAB_1YEAR", "BOND_PAYABLE", "SHORT_BOND_PAYABLE", "SHORT_FIN_PAYABLE", "LEASE_LIAB"].reduce((sum, key) => sum + val(r, key), 0);
}

function nwc(r: Report) {
  return val(r, "ACCOUNTS_RECE") + val(r, "NOTE_RECE") + val(r, "INVENTORY") + val(r, "CONTRACT_ASSET") + val(r, "PREPAYMENT")
    - val(r, "ACCOUNTS_PAYABLE") - val(r, "NOTE_PAYABLE") - val(r, "CONTRACT_LIAB") - val(r, "ADVANCE_RECEIVABLES");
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
    quote: `${QUOTE}?secid=${market.secid}.${code}&fields=f43,f57,f58,f84,f86,f116,f127`,
  };
  const [incomes, balances, cashflows, quoteResult] = await Promise.all([
    reports(sourceUrls.income), reports(sourceUrls.balance), reports(sourceUrls.cashflow),
    fetchJson<{ data?: { f43?: number; f58?: string; f84?: number; f86?: number; f127?: string } }>(sourceUrls.quote).catch(() => null),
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
    const interest = val(income, "FE_INTEREST_EXPENSE");
    const ebit = val(income, "OPERATE_PROFIT") - val(income, "INVEST_INCOME") - val(income, "OTHER_INCOME") - val(income, "ASSET_DISPOSAL_INCOME") + interest;
    const da = val(cf, "FA_IR_DEPR") + val(cf, "IA_AMORTIZE") + val(cf, "LPE_AMORTIZE") + val(cf, "USERIGHT_ASSET_AMORTIZE");
    const capex = val(cf, "CONSTRUCT_LONG_ASSET");
    const taxRate = val(income, "TOTAL_PROFIT") > 0 ? Math.min(0.4, Math.max(0, val(income, "INCOME_TAX") / val(income, "TOTAL_PROFIT"))) : 0.25;
    if (missing(cf, "USERIGHT_ASSET_AMORTIZE")) warnings.push(`${reportDate.slice(0,4)} 年使用权资产折旧未披露，按 0 处理。`);
    return { year: Number(reportDate.slice(0, 4)), reportDate, noticeDate: date(income, "NOTICE_DATE"), revenue, ebit, netProfit: val(income, "NETPROFIT"), ocf: val(cf, "NETCASH_OPERATE"), capex, da, nwc: nwc(balance), taxRate, fcff: ebit * (1 - taxRate) + da - capex, cash: val(balance, "MONETARYFUNDS"), debt: debt(balance), minority: val(balance, "MINORITY_EQUITY") };
  }).filter((x): x is FinancialYear => x !== null).sort((a, b) => b.year - a.year);
  if (!years.length) throw new Error("没有找到可对齐的年度利润表、现金流量表和资产负债表。");
  if (years.length < 3) warnings.push("可用年度数据少于 3 年，增长率与利润率的历史参考较弱。");
  const latestBalance = balances[0];
  const latestIncome = incomes[0];
  const q = quoteResult?.data;
  const quotePrice = typeof q?.f43 === "number" && q.f43 > 0 ? q.f43 / 100 : null;
  const quoteShares = typeof q?.f84 === "number" && q.f84 > 0 ? q.f84 : null;
  const reportedCapital = val(latestBalance, "SHARE_CAPITAL");
  const sharesSource = quoteShares ? "quote" : reportedCapital > 0 ? "share_capital" : null;
  const shares = quoteShares ?? (reportedCapital > 0 ? reportedCapital : null);
  if (!quotePrice) warnings.push("行情接口暂不可用：仅显示内在价值，无法计算相对现价空间。");
  if (sharesSource === "share_capital") warnings.push(`行情未返回总股本，暂用 ${date(latestBalance, "REPORT_DATE")} 财报股本按每股面值 1 元折算股数；若实际面值不同或此后增发、回购，每股估值会有误差。`);
  if (!shares) warnings.push("行情和财报均未返回可用股本，无法给出每股估值。");
  const industry = String(q?.f127 ?? latestIncome.INDUSTRY_NAME ?? "未分类");
  const unsupported = /银行|保险|证券|多元金融|金融服务/.test(industry) || /^(000001|600000|601[0-9]{3})$/.test(code) && /金融/.test(industry);
  if (unsupported) warnings.push("金融企业的营运资本、债务和现金口径与一般企业不同，本页 FCFF 模型不适用。");
  warnings.push("货币资金未扣除受限资金；有息债务按列示借款、债券、租赁负债及一年内到期非流动负债合计，可能含非有息项目。请与原始公告核对。");
  return {
    code, name: String(latestIncome.SECURITY_NAME_ABBR ?? q?.f58 ?? code), market: market.suffix, industry,
    asOf: new Date().toISOString(), latestReport: date(latestIncome, "REPORT_DATE"), latestNotice: date(latestIncome, "NOTICE_DATE"),
    price: quotePrice, quoteTime: typeof q?.f86 === "number" ? new Date(q.f86 * 1000).toISOString() : null, shares, sharesSource,
    years, latestBalance: { reportDate: date(latestBalance, "REPORT_DATE"), cash: val(latestBalance, "MONETARYFUNDS"), debt: debt(latestBalance), minority: val(latestBalance, "MINORITY_EQUITY") },
    sourceUrls, warnings, unsupported,
  };
}
