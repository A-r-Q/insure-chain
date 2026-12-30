/**
 * Complete 19/19 official catalog of China's first Commercial Health Insurance
 * Innovative Drug Directory (2025 Edition), issued by NHSA & MOHRSS on 2025-12-07
 * and effective 2026-01-01 through 2027-12-31 (all 19 officially included drugs:
 * 5 CAR-T cell therapies, 2 Alzheimer's DMTs, rare-disease & high-value oncology drugs).
 */

export interface InnovativeDrugCatalogEntry {
  code: string;
  officialName: string;
  brandName: string;
  therapyCategory: string;
  indicationSummary: string;
  keywords: string[];
}

export const INNOVATIVE_DRUG_CATALOG_META = {
  edition: '首版《商业健康保险创新药品目录（2025年）》',
  issuedDate: '2025-12-07',
  effectiveRange: '2026-01-01 ~ 2027-12-31',
  officialTotalCount: 19,
  bundledReferenceCount: 19,
};

export const INNOVATIVE_DRUG_CATALOG: InnovativeDrugCatalogEntry[] = [
  {
    code: 'NHSA-CI-01',
    officialName: '阿基仑赛注射液',
    brandName: '奕凯达',
    therapyCategory: 'CAR-T 细胞治疗',
    indicationSummary: '大B细胞淋巴瘤',
    keywords: ['阿基仑赛', '奕凯达'],
  },
  {
    code: 'NHSA-CI-02',
    officialName: '瑞基奥仑赛注射液',
    brandName: '倍诺达',
    therapyCategory: 'CAR-T 细胞治疗',
    indicationSummary: '大B细胞淋巴瘤 / 滤泡性淋巴瘤',
    keywords: ['瑞基奥仑赛', '倍诺达'],
  },
  {
    code: 'NHSA-CI-03',
    officialName: '纳基奥仑赛注射液',
    brandName: '源瑞达',
    therapyCategory: 'CAR-T 细胞治疗',
    indicationSummary: '急性淋巴细胞白血病',
    keywords: ['纳基奥仑赛', '源瑞达'],
  },
  {
    code: 'NHSA-CI-04',
    officialName: '伊基奥仑赛注射液',
    brandName: '福可苏',
    therapyCategory: 'CAR-T 细胞治疗',
    indicationSummary: '复发或难治性多发性骨髓瘤',
    keywords: ['伊基奥仑赛', '福可苏'],
  },
  {
    code: 'NHSA-CI-05',
    officialName: '泽沃基奥仑赛注射液',
    brandName: '赛恺泽',
    therapyCategory: 'CAR-T 细胞治疗',
    indicationSummary: '复发或难治性多发性骨髓瘤',
    keywords: ['泽沃基奥仑赛', '赛恺泽'],
  },
  {
    code: 'NHSA-CI-06',
    officialName: '注射用维拉苷酶β',
    brandName: '戈芮宁',
    therapyCategory: '罕见病用药',
    indicationSummary: '戈谢病',
    keywords: ['维拉苷酶', '戈芮宁'],
  },
  {
    code: 'NHSA-CI-07',
    officialName: '盐酸沙丙蝶呤片',
    brandName: '海普益',
    therapyCategory: '罕见病用药',
    indicationSummary: '高苯丙氨酸血症',
    keywords: ['沙丙蝶呤', '海普益'],
  },
  {
    code: 'NHSA-CI-08',
    officialName: '注射用替度格鲁肽',
    brandName: '瑞唯抒',
    therapyCategory: '罕见病用药',
    indicationSummary: '短肠综合征',
    keywords: ['替度格鲁肽', '瑞唯抒'],
  },
  {
    code: 'NHSA-CI-09',
    officialName: '注射用泽尼达妥单抗',
    brandName: '百赫安',
    therapyCategory: '抗肿瘤创新药',
    indicationSummary: 'HER2 高表达胆道癌',
    keywords: ['泽尼达妥单抗', '百赫安'],
  },
  {
    code: 'NHSA-CI-10',
    officialName: '埃纳妥单抗注射液',
    brandName: '易瑞欧',
    therapyCategory: '抗肿瘤创新药',
    indicationSummary: '多发性骨髓瘤',
    keywords: ['埃纳妥单抗', '易瑞欧'],
  },
  {
    code: 'NHSA-CI-11',
    officialName: '达妥昔单抗β注射液',
    brandName: '凯泽百',
    therapyCategory: '抗肿瘤创新药',
    indicationSummary: '高危神经母细胞瘤',
    keywords: ['达妥昔单抗', '凯泽百'],
  },
  {
    code: 'NHSA-CI-12',
    officialName: '氢溴酸他泽司他片',
    brandName: '达唯珂',
    therapyCategory: '抗肿瘤创新药',
    indicationSummary: '滤泡性淋巴瘤',
    keywords: ['他泽司他', '达唯珂'],
  },
  {
    code: 'NHSA-CI-13',
    officialName: '多奈单抗注射液',
    brandName: '记能达',
    therapyCategory: '阿尔茨海默病对因治疗',
    indicationSummary: '阿尔茨海默病源性轻度认知障碍/轻度痴呆',
    keywords: ['多奈单抗', '记能达'],
  },
  {
    code: 'NHSA-CI-14',
    officialName: '仑卡奈单抗注射液',
    brandName: '乐意保',
    therapyCategory: '阿尔茨海默病对因治疗',
    indicationSummary: '阿尔茨海默病源性轻度认知障碍/轻度痴呆',
    keywords: ['仑卡奈单抗', '乐意保'],
  },
  {
    code: 'NHSA-CI-15',
    officialName: '甲苯磺酰胺注射液',
    brandName: '普罗仙安',
    therapyCategory: '抗肿瘤创新药',
    indicationSummary: '中央型非小细胞肺癌重度气道阻塞',
    keywords: ['甲苯磺酰胺', '普罗仙安'],
  },
  {
    code: 'NHSA-CI-16',
    officialName: '注射用芦比替定',
    brandName: '赞必佳',
    therapyCategory: '抗肿瘤创新药',
    indicationSummary: '转移性小细胞肺癌',
    keywords: ['芦比替定', '赞必佳'],
  },
  {
    code: 'NHSA-CI-17',
    officialName: '伊匹木单抗注射液',
    brandName: '逸沃',
    therapyCategory: '抗肿瘤免疫治疗',
    indicationSummary: '晚期黑色素瘤 / 非小细胞肺癌 / 胸膜间皮瘤',
    keywords: ['伊匹木单抗', '逸沃'],
  },
  {
    code: 'NHSA-CI-18',
    officialName: '那西妥单抗注射液',
    brandName: '达佑泽',
    therapyCategory: '罕见病 / 抗肿瘤创新药',
    indicationSummary: '复发或难治性高危神经母细胞瘤',
    keywords: ['那西妥单抗', '达佑泽'],
  },
  {
    code: 'NHSA-CI-19',
    officialName: '塔奎妥单抗注射液',
    brandName: '拓立斯',
    therapyCategory: '抗肿瘤创新药（TCE双抗）',
    indicationSummary: '复发或难治性多发性骨髓瘤',
    keywords: ['塔奎妥单抗', '拓立斯'],
  },
];

export function matchInnovativeDrugCatalog(itemName: string): {
  matched: boolean;
  entry?: InnovativeDrugCatalogEntry;
} {
  const normalized = (itemName || '').trim();
  if (!normalized) return { matched: false };
  for (const entry of INNOVATIVE_DRUG_CATALOG) {
    if (entry.keywords.some((kw) => normalized.includes(kw))) {
      return { matched: true, entry };
    }
  }
  return { matched: false };
}
