import {
  INNOVATIVE_DRUG_CATALOG_META,
  matchInnovativeDrugCatalog,
} from '../config/innovativeDrugCatalog';

export type FeeCategory = 'MEDICARE_COPAY' | 'INNOVATIVE_DRUG' | 'SELF_PAY_OTHER';

export interface AdjudicationItem {
  name: string;
  category: string;
  feeCategory?: FeeCategory;
  amount: number;
}

export interface PolicyAdjudicationTerms {
  policyNo: string;
  productName: string;
  coverageLimit: number;
  deductible: number;
  payoutRatio: number;
  selfPayRatio?: number;
  innovativeDrugRatio: number;
  innovativeDrugDeductible: number;
  annualUsedDeductible: number;
  annualUsedCoverage?: number;
}

export interface AdjudicationResult {
  policyNo: string;
  productName: string;
  totalFee: number;
  medicarePaid: number;
  initialReimbursable: number;
  remainingBalance: number;
  buckets: {
    medicareCopayGross: number;
    medicareCopaySelfPay: number;
    innovativeDrugTotal: number;
    selfPayOtherTotal: number;
  };
  catalogCheck: {
    catalogEdition: string;
    issuedDate: string;
    effectiveRange: string;
    officialTotalCount: number;
    bundledReferenceCount: number;
    matchedDrugs: Array<{
      itemName: string;
      code: string;
      officialName: string;
      brandName: string;
      therapyCategory: string;
      amount: number;
    }>;
    unmatchedInnovativeItems: Array<{
      itemName: string;
      amount: number;
    }>;
  };
  selfPayRatio: number;
  annualDeductibleTotal: number;
  annualUsedDeductibleBefore: number;
  remainingAnnualDeductibleBefore: number;
  annualUsedCoverageBefore: number;
  remainingCoverageLimitBefore: number;
  deductibleApplied: number;
  innovativeDeductibleApplied: number;
  medicareCopayPayable: number;
  selfPayOtherPayable: number;
  generalPayable: number;
  innovativeDrugPayable: number;
  policyCalculatedTotal: number;
  recommendedAmount: number;
  cappedByRemainingBalance: boolean;
  cappedByCoverageLimit: boolean;
  steps: string[];
}

function fmtYuan(cents: number): string {
  return `¥${(cents / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * 2026 Commercial Health Insurance Smart Auto-Adjudication Engine.
 * Splits Medicare in-directory self-pay vs 2026 Commercial Innovative Drug Directory
 * (CAR-T / high-value targeted therapy under "三除外" policy) vs other self-pay,
 * applies policy deductibles & payout ratios, and caps strictly by on-chain indemnity remainingBalance.
 */
export function computeAutoAdjudication(input: {
  items: AdjudicationItem[];
  totalFee: number;
  medicarePaid: number;
  remainingBalance: number;
  policy: PolicyAdjudicationTerms;
}): AdjudicationResult {
  const { items, totalFee, medicarePaid, remainingBalance, policy } = input;
  const initialReimbursable = Math.max(0, totalFee - medicarePaid);

  let medicareCopayGross = 0;
  let innovativeDrugTotal = 0;
  let selfPayOtherTotal = 0;
  const matchedDrugs: AdjudicationResult['catalogCheck']['matchedDrugs'] = [];
  const unmatchedInnovativeItems: AdjudicationResult['catalogCheck']['unmatchedInnovativeItems'] = [];

  for (const item of items || []) {
    const amt = Math.max(0, Math.round(Number(item.amount) || 0));
    const cat: FeeCategory =
      item.feeCategory === 'INNOVATIVE_DRUG' || item.feeCategory === 'SELF_PAY_OTHER'
        ? item.feeCategory
        : 'MEDICARE_COPAY';
    if (cat === 'INNOVATIVE_DRUG') {
      const m = matchInnovativeDrugCatalog(item.name);
      if (m.matched && m.entry) {
        innovativeDrugTotal += amt;
        matchedDrugs.push({
          itemName: item.name,
          code: m.entry.code,
          officialName: m.entry.officialName,
          brandName: m.entry.brandName,
          therapyCategory: m.entry.therapyCategory,
          amount: amt,
        });
      } else {
        // v1.7: Complete 19/19 official NHSA directory loaded -> demote unlisted items to SELF_PAY_OTHER
        selfPayOtherTotal += amt;
        unmatchedInnovativeItems.push({ itemName: item.name, amount: amt });
      }
    } else if (cat === 'SELF_PAY_OTHER') {
      selfPayOtherTotal += amt;
    } else {
      medicareCopayGross += amt;
    }
  }

  // Fallback if items were not provided or do not sum to totalFee
  const itemsSum = medicareCopayGross + innovativeDrugTotal + selfPayOtherTotal;
  if (itemsSum === 0) {
    medicareCopayGross = totalFee;
  } else if (itemsSum < totalFee) {
    medicareCopayGross += totalFee - itemsSum;
  }

  // Under 2026 "三除外" policy, basic Medicare pays against in-directory items first;
  // excess medicarePaid (if any) reduces general self-pay while keeping innovative drugs intact.
  const medicareAgainstDirectory = Math.min(medicareCopayGross, medicarePaid);
  let medicareCopaySelfPay = medicareCopayGross - medicareAgainstDirectory;
  let overflowMedicare = medicarePaid - medicareAgainstDirectory;
  if (overflowMedicare > 0) {
    const reduceOther = Math.min(selfPayOtherTotal, overflowMedicare);
    selfPayOtherTotal -= reduceOther;
    overflowMedicare -= reduceOther;
  }
  if (overflowMedicare > 0) {
    innovativeDrugTotal = Math.max(0, innovativeDrugTotal - overflowMedicare);
  }

  // Normalize bucket sum to never exceed initialReimbursable
  const bucketSum = medicareCopaySelfPay + innovativeDrugTotal + selfPayOtherTotal;
  if (bucketSum > initialReimbursable && bucketSum > 0) {
    const diff = bucketSum - initialReimbursable;
    const cutDir = Math.min(medicareCopaySelfPay, diff);
    medicareCopaySelfPay -= cutDir;
    const remainDiff = diff - cutDir;
    if (remainDiff > 0) {
      selfPayOtherTotal = Math.max(0, selfPayOtherTotal - remainDiff);
    }
  }

  const steps: string[] = [];
  steps.push(
    `费用拆解：总医疗费 ${fmtYuan(totalFee)} − 基本医保统筹 ${fmtYuan(medicarePaid)} = 可补偿基数 ${fmtYuan(initialReimbursable)}`
  );
  steps.push(
    `目录分类：医保目录内自付 ${fmtYuan(medicareCopaySelfPay)} ｜ 2026 商保创新药目录 ${fmtYuan(innovativeDrugTotal)} ｜ 一般自费 ${fmtYuan(selfPayOtherTotal)}`
  );

  // 1. Differentiated 3-bucket adjudication:
  //    (a) Medicare in-directory copay at policy.payoutRatio
  //    (b) General non-catalog self-pay (SELF_PAY_OTHER) at independent policy.selfPayRatio (may be 0% excluded)
  const selfPayRatio = Math.max(0, Math.min(100, policy.selfPayRatio ?? 60));
  const annualUsedDeductibleBefore = Math.max(0, policy.annualUsedDeductible || 0);
  const remainingAnnualDeductibleBefore = Math.max(0, policy.deductible - annualUsedDeductibleBefore);

  const deductibleOnCopay = Math.min(medicareCopaySelfPay, remainingAnnualDeductibleBefore);
  const copayAfterDeductible = Math.max(0, medicareCopaySelfPay - deductibleOnCopay);
  const medicareCopayPayable = Math.round((copayAfterDeductible * policy.payoutRatio) / 100);

  const remainingDeductibleAfterCopay = Math.max(0, remainingAnnualDeductibleBefore - deductibleOnCopay);
  const deductibleOnSelfPay = selfPayRatio > 0 ? Math.min(selfPayOtherTotal, remainingDeductibleAfterCopay) : 0;
  const selfPayAfterDeductible = Math.max(0, selfPayOtherTotal - deductibleOnSelfPay);
  const selfPayOtherPayable = selfPayRatio > 0 ? Math.round((selfPayAfterDeductible * selfPayRatio) / 100) : 0;

  const deductibleApplied = deductibleOnCopay + deductibleOnSelfPay;
  const generalPayable = medicareCopayPayable + selfPayOtherPayable;

  steps.push(
    `医保目录内自付理算：(${fmtYuan(medicareCopaySelfPay)} − 扣免赔 ${fmtYuan(deductibleOnCopay)} [年度免赔 ${fmtYuan(policy.deductible)} / 此前已用 ${fmtYuan(annualUsedDeductibleBefore)}]) × ${policy.payoutRatio}% = ${fmtYuan(medicareCopayPayable)}`
  );
  if (selfPayOtherTotal > 0) {
    if (selfPayRatio === 0) {
      steps.push(`一般自费项目 ${fmtYuan(selfPayOtherTotal)}：按保单条款除外不赔（一般自费赔付比例 0%）→ ¥0.00`);
    } else {
      steps.push(
        `一般自费差异化理算：(${fmtYuan(selfPayOtherTotal)} − 剩余免赔 ${fmtYuan(deductibleOnSelfPay)}) × ${selfPayRatio}% = ${fmtYuan(selfPayOtherPayable)}`
      );
    }
  }

  // 2. 2025/2026 Commercial Innovative Drug Directory special benefit + catalog match audit
  const innovativeDeductibleApplied = Math.min(innovativeDrugTotal, policy.innovativeDrugDeductible || 0);
  const innovativeAfterDeductible = Math.max(0, innovativeDrugTotal - innovativeDeductibleApplied);
  const innovativeDrugPayable = Math.round((innovativeAfterDeductible * policy.innovativeDrugRatio) / 100);

  if (unmatchedInnovativeItems.length > 0) {
    steps.push(
      `商保创新药目录拦截：${unmatchedInnovativeItems.map((u) => `「${u.itemName}」(${fmtYuan(u.amount)})`).join('、')} 未命中首版 ${INNOVATIVE_DRUG_CATALOG_META.officialTotalCount}/${INNOVATIVE_DRUG_CATALOG_META.officialTotalCount} 官方完整目录，已自动降级归入一般自费桶（按 ${selfPayRatio}% 理算）`
    );
  }
  if (innovativeDrugTotal > 0) {
    if (matchedDrugs.length > 0) {
      steps.push(
        `商保创新药目录校验：命中${INNOVATIVE_DRUG_CATALOG_META.edition}官方完整目录 → ${matchedDrugs.map((d) => `${d.officialName}（${d.brandName} · ${d.therapyCategory}）`).join('、')}`
      );
    }
    steps.push(
      `商保创新药专项理算：(${fmtYuan(innovativeDrugTotal)} − 专项免赔 ${fmtYuan(innovativeDeductibleApplied)}) × ${policy.innovativeDrugRatio}% = ${fmtYuan(innovativeDrugPayable)}`
    );
  }

  // 3. Annual remaining coverage limit cap + on-chain indemnity remainingBalance cap
  const annualUsedCoverageBefore = Math.max(0, policy.annualUsedCoverage || 0);
  const remainingCoverageLimitBefore = Math.max(0, policy.coverageLimit - annualUsedCoverageBefore);
  const rawTotal = generalPayable + innovativeDrugPayable;
  const cappedByCoverageLimit = rawTotal > remainingCoverageLimitBefore;
  const policyCalculatedTotal = Math.min(remainingCoverageLimitBefore, rawTotal);
  const cappedByRemainingBalance = policyCalculatedTotal > remainingBalance;
  const recommendedAmount = Math.max(0, Math.min(remainingBalance, policyCalculatedTotal));

  if (cappedByCoverageLimit) {
    steps.push(
      `受保单年度剩余保额 ${fmtYuan(remainingCoverageLimitBefore)}（总额 ${fmtYuan(policy.coverageLimit)} / 此前已用 ${fmtYuan(annualUsedCoverageBefore)}）约束，封顶为 ${fmtYuan(policyCalculatedTotal)}`
    );
  }
  if (cappedByRemainingBalance) {
    steps.push(
      `遵循《保险法》费用补偿原则，受链上票据剩余可赔余额 ${fmtYuan(remainingBalance)} 刚性封顶 → 建议核赔 ${fmtYuan(recommendedAmount)}`
    );
  } else {
    steps.push(`自动理算建议核赔金额：${fmtYuan(recommendedAmount)}（未超链上剩余余额 ${fmtYuan(remainingBalance)}）`);
  }

  return {
    policyNo: policy.policyNo,
    productName: policy.productName,
    totalFee,
    medicarePaid,
    initialReimbursable,
    remainingBalance,
    buckets: {
      medicareCopayGross,
      medicareCopaySelfPay,
      innovativeDrugTotal,
      selfPayOtherTotal,
    },
    catalogCheck: {
      catalogEdition: INNOVATIVE_DRUG_CATALOG_META.edition,
      issuedDate: INNOVATIVE_DRUG_CATALOG_META.issuedDate,
      effectiveRange: INNOVATIVE_DRUG_CATALOG_META.effectiveRange,
      officialTotalCount: INNOVATIVE_DRUG_CATALOG_META.officialTotalCount,
      bundledReferenceCount: INNOVATIVE_DRUG_CATALOG_META.bundledReferenceCount,
      matchedDrugs,
      unmatchedInnovativeItems,
    },
    selfPayRatio,
    annualDeductibleTotal: policy.deductible,
    annualUsedDeductibleBefore,
    remainingAnnualDeductibleBefore,
    annualUsedCoverageBefore,
    remainingCoverageLimitBefore,
    deductibleApplied,
    innovativeDeductibleApplied,
    medicareCopayPayable,
    selfPayOtherPayable,
    generalPayable,
    innovativeDrugPayable,
    policyCalculatedTotal,
    recommendedAmount,
    cappedByRemainingBalance,
    cappedByCoverageLimit,
    steps,
  };
}
