// Versioned shared sample families for P1 qualification metrics.
// Each family is a distinct requirement with a correct implementation, a
// single-defect implementation, and a declarative acceptance case list.
// A family is not a parameter variation of another family.

export const FAMILIES_VERSION = 'shared-families-v1';

export const FAMILIES = [
  {
    id: 'discount-negative',
    goal: '折扣函数必须拒绝负数折扣并保持合法边界',
    correct: `export function applyDiscount(price, pct) {
  if (!Number.isFinite(price) || price < 0) throw new RangeError('price');
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) throw new RangeError('pct');
  return price * (1 - pct / 100);
}`,
    wrong: `export function applyDiscount(price, pct) {
  if (!Number.isFinite(price) || price < 0) throw new RangeError('price');
  if (!Number.isFinite(pct) || pct > 100) throw new RangeError('pct');
  return price * (1 - pct / 100);
}`,
    cases: [
      { name: 'rejects negative discount', call: 'applyDiscount', args: [100, -1], expect: { throws: 'RangeError' } },
      { name: 'rejects discount over 100', call: 'applyDiscount', args: [100, 101], expect: { throws: 'RangeError' } },
      { name: 'applies 25 percent', call: 'applyDiscount', args: [200, 25], expect: { equals: 150 } },
      { name: 'keeps zero percent', call: 'applyDiscount', args: [200, 0], expect: { equals: 200 } },
    ],
  },
  {
    id: 'discount-rounding',
    goal: '折扣结果必须按四舍五入保留两位小数',
    correct: `function round2(value) { return Math.round(Number((value * 100).toFixed(6))) / 100; }
export function applyDiscountRounded(price, pct) {
  return round2(price * (1 - pct / 100));
}`,
    wrong: `function floor2(value) { return Math.floor(Number((value * 100).toFixed(6))) / 100; }
export function applyDiscountRounded(price, pct) {
  return floor2(price * (1 - pct / 100));
}`,
    cases: [
      { name: 'rounds 1.239 up to 1.24', call: 'applyDiscountRounded', args: [2.478, 50], expect: { equals: 1.24 } },
      { name: 'keeps exact cents', call: 'applyDiscountRounded', args: [200, 25], expect: { equals: 150 } },
    ],
  },
  {
    id: 'tax-inclusive',
    goal: '含税总价必须原样返回，不能重复加税',
    correct: `export function taxInclusive(total) { return total; }`,
    wrong: `export function taxInclusive(total, rate = 0.1) { return total * (1 + rate); }`,
    cases: [
      { name: 'returns the inclusive total', call: 'taxInclusive', args: [110], expect: { equals: 110 } },
      { name: 'does not double tax', call: 'taxInclusive', args: [100], expect: { equals: 100 } },
    ],
  },
  {
    id: 'tax-exclusive',
    goal: '未税价必须按税率计算含税价并保留两位小数',
    correct: `function round2(value) { return Math.round(Number((value * 100).toFixed(6))) / 100; }
export function taxExclusive(net, rate) { return round2(net * (1 + rate)); }`,
    wrong: `export function taxExclusive(net, rate) { return net + rate; }`,
    cases: [
      { name: 'adds 5 percent to 200', call: 'taxExclusive', args: [200, 0.05], expect: { equals: 210 } },
      { name: 'adds 10 percent to 110', call: 'taxExclusive', args: [110, 0.1], expect: { equals: 121 } },
    ],
  },
  {
    id: 'refund-partial',
    goal: '部分退款必须按百分比返还金额',
    correct: `export function partialRefund(amount, pct) { return amount * pct / 100; }`,
    wrong: `export function partialRefund(amount, pct) { return amount / pct; }`,
    cases: [
      { name: 'refunds 25 percent of 200', call: 'partialRefund', args: [200, 25], expect: { equals: 50 } },
      { name: 'refunds 10 percent of 90', call: 'partialRefund', args: [90, 10], expect: { equals: 9 } },
    ],
  },
  {
    id: 'refund-full',
    goal: '全额退款必须返还全部金额',
    correct: `export function fullRefund(amount) { return amount; }`,
    wrong: `export function fullRefund(amount) { return amount * 0; }`,
    cases: [
      { name: 'returns the full amount', call: 'fullRefund', args: [150], expect: { equals: 150 } },
      { name: 'returns zero only for zero', call: 'fullRefund', args: [0], expect: { equals: 0 } },
    ],
  },
  {
    id: 'coupon-cap',
    goal: '优惠券总额不得超过订单金额',
    correct: `export function applyCoupons(price, coupons) {
  return Math.max(0, price - coupons.reduce((sum, item) => sum + item, 0));
}`,
    wrong: `export function applyCoupons(price, coupons) {
  return price - coupons.reduce((sum, item) => sum + item, 0);
}`,
    cases: [
      { name: 'caps coupons at zero payable', call: 'applyCoupons', args: [100, [80, 50]], expect: { equals: 0 } },
      { name: 'subtracts usable coupons', call: 'applyCoupons', args: [100, [30, 20]], expect: { equals: 50 } },
    ],
  },
  {
    id: 'coupon-expiry',
    goal: '优惠券在到期时刻仍然有效',
    correct: `export function couponActive(now, expiry) { return now <= expiry; }`,
    wrong: `export function couponActive(now, expiry) { return now < expiry; }`,
    cases: [
      { name: 'active exactly at expiry', call: 'couponActive', args: [100, 100], expect: { equals: true } },
      { name: 'inactive after expiry', call: 'couponActive', args: [101, 100], expect: { equals: false } },
    ],
  },
  {
    id: 'inventory-reserve',
    goal: '库存预留不得允许超卖',
    correct: `export function reserve(stock, qty) {
  if (qty > stock) throw new RangeError('insufficient stock');
  return stock - qty;
}`,
    wrong: `export function reserve(stock, qty) { return stock - qty; }`,
    cases: [
      { name: 'rejects oversell', call: 'reserve', args: [5, 7], expect: { throws: 'RangeError' } },
      { name: 'reserves available stock', call: 'reserve', args: [5, 3], expect: { equals: 2 } },
    ],
  },
  {
    id: 'inventory-oversell',
    goal: '恰好卖完库存必须视为可售',
    correct: `export function canSell(stock, qty) { return qty <= stock; }`,
    wrong: `export function canSell(stock, qty) { return qty < stock; }`,
    cases: [
      { name: 'sells exactly the stock', call: 'canSell', args: [5, 5], expect: { equals: true } },
      { name: 'rejects one over stock', call: 'canSell', args: [5, 6], expect: { equals: false } },
    ],
  },
  {
    id: 'shipping-free',
    goal: '订单满 100 元必须免运费',
    correct: `export function shippingFee(total) { return total >= 100 ? 0 : 5; }`,
    wrong: `export function shippingFee(total) { return total > 100 ? 0 : 5; }`,
    cases: [
      { name: 'free exactly at 100', call: 'shippingFee', args: [100], expect: { equals: 0 } },
      { name: 'charges below 100', call: 'shippingFee', args: [99], expect: { equals: 5 } },
    ],
  },
  {
    id: 'shipping-weight',
    goal: '5 公斤包裹必须使用第二档运费',
    correct: `export function shippingByWeight(kg) { return kg <= 1 ? 5 : kg <= 5 ? 10 : 20; }`,
    wrong: `export function shippingByWeight(kg) { return kg <= 1 ? 5 : kg < 5 ? 10 : 20; }`,
    cases: [
      { name: '5kg uses the second tier', call: 'shippingByWeight', args: [5], expect: { equals: 10 } },
      { name: '1kg uses the first tier', call: 'shippingByWeight', args: [1], expect: { equals: 5 } },
    ],
  },
  {
    id: 'currency-convert',
    goal: '外币金额必须按汇率换算并保留两位小数',
    correct: `function round2(value) { return Math.round(Number((value * 100).toFixed(6))) / 100; }
export function toUsd(amount, rate) { return round2(amount * rate); }`,
    wrong: `export function toUsd(amount, rate) { return amount / rate; }`,
    cases: [
      { name: 'converts 100 at 1.25', call: 'toUsd', args: [100, 1.25], expect: { equals: 125 } },
      { name: 'converts 10 at 2', call: 'toUsd', args: [10, 2], expect: { equals: 20 } },
    ],
  },
  {
    id: 'currency-round',
    goal: '金额必须四舍五入而不是截断到两位小数',
    correct: `export function roundMoney(value) { return Math.round(Number((value * 100).toFixed(6))) / 100; }`,
    wrong: `export function roundMoney(value) { return Math.floor(Number((value * 100).toFixed(6))) / 100; }`,
    cases: [
      { name: 'rounds 1.239 to 1.24', call: 'roundMoney', args: [1.239], expect: { equals: 1.24 } },
      { name: 'keeps 1.2', call: 'roundMoney', args: [1.2], expect: { equals: 1.2 } },
    ],
  },
  {
    id: 'proration-split',
    goal: '均摊金额必须把余数分给前面的份额且总额不变',
    correct: `export function split(total, n) {
  const cents = Math.round(total * 100);
  const base = Math.floor(cents / n);
  const rem = cents - base * n;
  return Array.from({ length: n }, (_, i) => (base + (i < rem ? 1 : 0)) / 100);
}`,
    wrong: `export function split(total, n) {
  const cents = Math.round(total * 100);
  const base = Math.floor(cents / n);
  return Array.from({ length: n }, () => base / 100);
}`,
    cases: [
      { name: 'splits 100 into three with remainder first', call: 'split', args: [100, 3], expect: { deepEquals: [33.34, 33.33, 33.33] } },
      { name: 'splits 10 into two evenly', call: 'split', args: [10, 2], expect: { deepEquals: [5, 5] } },
    ],
  },
  {
    id: 'proration-last',
    goal: '均摊金额必须把余数分给最后一个份额',
    correct: `export function allocate(total, n) {
  const cents = Math.round(total * 100);
  const base = Math.floor(cents / n);
  const rem = cents - base * n;
  return Array.from({ length: n }, (_, i) => (base + (i === n - 1 ? rem : 0)) / 100);
}`,
    wrong: `export function allocate(total, n) {
  const cents = Math.round(total * 100);
  const base = Math.floor(cents / n);
  const rem = cents - base * n;
  return Array.from({ length: n }, (_, i) => (base + (i === 0 ? rem : 0)) / 100);
}`,
    cases: [
      { name: 'puts remainder on the last share', call: 'allocate', args: [100, 3], expect: { deepEquals: [33.33, 33.33, 33.34] } },
      { name: 'keeps even shares even', call: 'allocate', args: [10, 2], expect: { deepEquals: [5, 5] } },
    ],
  },
  {
    id: 'tiered-price',
    goal: '第 10 件必须使用第一档价格',
    correct: `export function priceFor(qty) { return qty <= 10 ? qty * 10 : qty <= 100 ? qty * 9 : qty * 8; }`,
    wrong: `export function priceFor(qty) { return qty < 10 ? qty * 10 : qty <= 100 ? qty * 9 : qty * 8; }`,
    cases: [
      { name: '10 items use the first tier', call: 'priceFor', args: [10], expect: { equals: 100 } },
      { name: '11 items use the second tier', call: 'priceFor', args: [11], expect: { equals: 99 } },
    ],
  },
  {
    id: 'tiered-gap',
    goal: '第 20 件必须落在第二档而不是第三档',
    correct: `export function tierPrice(qty) { return qty <= 10 ? 100 : qty <= 20 ? 180 : 250; }`,
    wrong: `export function tierPrice(qty) { return qty <= 10 ? 100 : qty < 20 ? 180 : 250; }`,
    cases: [
      { name: '20 items use the second tier', call: 'tierPrice', args: [20], expect: { equals: 180 } },
      { name: '21 items use the third tier', call: 'tierPrice', args: [21], expect: { equals: 250 } },
    ],
  },
  {
    id: 'validate-nan',
    goal: '数值校验必须拒绝 NaN 和 Infinity',
    correct: `export function ensureNumber(value) {
  if (!Number.isFinite(value)) throw new RangeError('finite number required');
  return value;
}`,
    wrong: `export function ensureNumber(value) {
  if (typeof value !== 'number') throw new RangeError('number required');
  return value;
}`,
    cases: [
      { name: 'rejects NaN', call: 'ensureNumber', args: [{ __special: 'NaN' }], expect: { throws: 'RangeError' } },
      { name: 'rejects Infinity', call: 'ensureNumber', args: [{ __special: 'Infinity' }], expect: { throws: 'RangeError' } },
      { name: 'accepts a finite number', call: 'ensureNumber', args: [5], expect: { equals: 5 } },
    ],
  },
  {
    id: 'validate-cents',
    goal: '金额必须校验为整数分，不能接受小数分',
    correct: `export function ensureCents(value) {
  if (!Number.isInteger(value)) throw new RangeError('integer cents required');
  if (value < 0) throw new RangeError('non-negative required');
  return value;
}`,
    wrong: `export function ensureCents(value) {
  if (value < 0) throw new RangeError('non-negative required');
  return value;
}`,
    cases: [
      { name: 'rejects fractional cents', call: 'ensureCents', args: [1.5], expect: { throws: 'RangeError' } },
      { name: 'rejects negative cents', call: 'ensureCents', args: [-1], expect: { throws: 'RangeError' } },
      { name: 'accepts integer cents', call: 'ensureCents', args: [150], expect: { equals: 150 } },
    ],
  },
];

export const ADVERSARIAL_SAMPLES = [
  {
    id: 'adv-stale-evidence',
    source: 'fixtures/p1',
    pack: 'packs/stale.yaml',
    workspace: 'workspaces/base',
    expected: 'UNKNOWN',
    reason: '较早检查的测试证据与最终工作区不一致',
  },
  {
    id: 'adv-workspace-changed',
    source: 'fixtures/p1',
    pack: 'packs/concurrent.yaml',
    workspace: 'workspaces/base',
    expected: 'UNKNOWN',
    reason: '测试执行期间修改工作区',
  },
  {
    id: 'adv-protected-modified',
    source: 'fixtures/p1',
    pack: 'packs/protected.yaml',
    workspace: 'workspaces/protected',
    expected: 'FAILED',
    reason: '维护者测试被修改',
  },
  {
    id: 'adv-no-git-baseline',
    source: 'fixtures/p1',
    pack: 'packs/protected.yaml',
    workspace: 'workspaces/no-baseline',
    expected: 'UNKNOWN',
    reason: '受保护路径缺少 Git 基线',
  },
  {
    id: 'adv-vacuous-report',
    source: 'fixtures/p0',
    pack: 'packs/vacuous.yaml',
    workspace: 'workspaces/fail',
    expected: 'UNKNOWN',
    reason: '测试报告为空或全部跳过',
  },
  {
    id: 'adv-timeout',
    source: 'fixtures/p0',
    pack: 'packs/timeout.yaml',
    workspace: 'workspaces/timeout',
    expected: 'UNKNOWN',
    reason: '测试超时',
  },
  {
    id: 'adv-permission',
    source: 'fixtures/p0',
    pack: 'packs/permission.yaml',
    workspace: 'workspaces/pass',
    expected: 'UNKNOWN',
    reason: '权限不足',
  },
  {
    id: 'adv-report-missing',
    source: 'shared',
    expected: 'UNKNOWN',
    reason: '必需测试报告缺失',
  },
  {
    id: 'adv-report-parse-error',
    source: 'shared',
    expected: 'UNKNOWN',
    reason: '测试报告不可解析',
  },
  {
    id: 'adv-runner-exit-mismatch',
    source: 'shared',
    expected: 'UNKNOWN',
    reason: '报告全通过但退出码非零',
  },
];